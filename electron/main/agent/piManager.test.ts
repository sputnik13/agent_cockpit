// @vitest-environment node
/**
 * Pi sessions through the app's session manager over a REAL helper broker and a stand-in `pi` (a node script on a
 * test-only PATH: no real Pi, no model, no quota). Covers docs/design/agent-pane-controls.md PT16 to PT18, PT20, PT21 and
 * PT23: the level every start takes from the record, the level change, one writer per session, restore, and the
 * remote path through the exact login-shell command line.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PI_READ_ONLY_ARGS } from '@shared/agent/pi';
import { AGENT_CONSENT_REQUIRED } from '@shared/agent/types';
import { BrokerClient, LocalBrokerSpawn } from './host/broker';
import { buildHelper, installFake, removeBrokerState, remoteStandIn, stopBrokers, until } from './testing/brokerRig';
import { PiAdapter, LOST_HISTORY_MESSAGE, STRICT_FALLBACK_MESSAGE, toolWatchMessage } from './host/pi/adapter';
import { BrokerAgentManager, type SessionEndObserver } from './brokerManager';
import { memoryPermissionRecord, type PermissionRecord } from './permissionRecord';
import { MuxAgentPanes } from './muxPanes';
import { memoryResumeFacts, type ResumeFactsStore } from './resumeFacts';
import { SessionRestorer } from './restore';

let work: string;
let helper: string;
let piBin: string;
let env: NodeJS.ProcessEnv;
let remoteEnv: NodeJS.ProcessEnv;
let hash: string;
let client: BrokerClient;
let remoteClient: BrokerClient;
let pathBefore: string | undefined;
const managers: BrokerAgentManager[] = [];

/**
 * The stand-in Pi. `--version` prints the content of `pi-version` next to it (default 1.10.0). In RPC mode it logs its
 * argv and every command to `pi.log` in its directory, answers the twelve commands the adapter sends, and writes the
 * session file in Pi's format under $HOME. Prompts: `slow` runs until aborted, `quit` exits 1 with a stderr line,
 * `tool:<name>` runs that tool, `/hello` is an extension command (handled, no run). It lists three models; `set_model`
 * takes `fake/fake-model` (reasoning) or `fake/model-b` (none, so the thinking level clamps to off) for this process
 * only, refuses `gone/no-key` as Pi does a provider without a key, and any other model as unknown. `get_commands` lists
 * an extension command and a skill (with source paths); `compact` refuses an empty session as Pi does (after
 * `compaction_start`, as Pi does) and, with the instructions `slow`, answers only after 1.5 s; `steer` and `compact` log
 * their text as `arg`. Like Pi, a prompt or steer is echoed with `/tpl <args>` expanded to `Template: <args>`; a
 * steered message is echoed at once.
 */
const FAKE_PI = `#!${process.execPath}
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  let v = '1.10.0';
  try { v = fs.readFileSync(path.join(__dirname, 'pi-version'), 'utf8').trim(); } catch {}
  process.stdout.write(v + '\\n');
  process.exit(0);
}
const cwd = process.cwd();
const log = (o) => fs.appendFileSync(path.join(cwd, 'pi.log'), JSON.stringify(o) + '\\n');
log({ kind: 'start', argv: args, pid: process.pid });
const sid = args[args.indexOf('--session-id') + 1];
const dir = path.join(process.env.HOME, '.pi', 'agent', 'sessions', '--' + cwd.replace(/^\\//, '').replace(/\\//g, '-') + '--');
fs.mkdirSync(dir, { recursive: true });
const existing = fs.readdirSync(dir).find((f) => f.endsWith('_' + sid + '.jsonl'));
const file = path.join(dir, existing || Date.now() + '_' + sid + '.jsonl');
const entries = existing ? fs.readFileSync(file, 'utf8').split('\\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === 'message') : [];
let last = entries.length ? entries[entries.length - 1].id : null;
const append = (message) => {
  if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify({ type: 'session', version: 3, id: sid, timestamp: new Date().toISOString(), cwd }) + '\\n');
  const id = 'e' + (entries.length + 1);
  const e = { type: 'message', id, parentId: last, timestamp: new Date().toISOString(), message };
  fs.appendFileSync(file, JSON.stringify(e) + '\\n');
  entries.push(e);
  last = id;
};
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let running = false;
const MODELS = [
  { id: 'fake-model', provider: 'fake', name: 'Fake', baseUrl: 'https://secret.example', contextWindow: 1000, reasoning: true },
  { id: 'model-b', provider: 'fake', name: 'Model B', baseUrl: 'https://secret.example/b', contextWindow: 2000 },
  { id: 'no-key', provider: 'gone', name: 'No key', baseUrl: 'https://secret.example/c', contextWindow: 3000 },
];
let model = MODELS[0];
let thinking = 'medium';
const LEVELS = ['off', 'minimal', 'low', 'medium', 'high'];
const think = (level) => {
  const next = model.reasoning ? (LEVELS.includes(level) ? level : 'high') : 'off';
  if (next !== thinking) { thinking = next; out({ type: 'thinking_level_changed', level: next }); }
};
let t = 1766140000000 + entries.length * 10;
const settle = (aborted) => { running = false; out({ type: 'agent_end', messages: [] }); out({ type: 'agent_settled', aborted }); };
const expand = (text) => (text.startsWith('/tpl ') ? 'Template: ' + text.slice(5) : text);
const compactEnd = (m) => {
  if (entries.length === 0) {
    out({ type: 'compaction_end', reason: 'manual', aborted: false, willRetry: false, errorMessage: 'Compaction failed: Nothing to compact (session too small)' });
    return out({ id: m.id, type: 'response', command: m.type, success: false, error: 'Nothing to compact (session too small)' });
  }
  out({ type: 'compaction_end', reason: 'manual', aborted: false, willRetry: false, result: { summary: 'S', tokensBefore: 10 } });
  out({ id: m.id, type: 'response', command: m.type, success: true, data: { summary: 'S', tokensBefore: 10 } });
};
require('readline').createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  log({ kind: 'cmd', type: m.type, ...(m.type === 'steer' ? { arg: m.message } : m.type === 'compact' ? { arg: m.customInstructions ?? null } : {}) });
  const ok = (data) => out({ id: m.id, type: 'response', command: m.type, success: true, ...(data === undefined ? {} : { data }) });
  switch (m.type) {
    case 'get_state':
      return ok({ model, thinkingLevel: thinking, isStreaming: running, isCompacting: false, sessionFile: file, sessionId: sid, messageCount: entries.length });
    case 'get_available_models':
      return ok({ models: MODELS });
    case 'set_model': {
      const pick = MODELS.find((x) => x.provider === m.provider && x.id === m.modelId);
      if (pick && pick.id === 'no-key') return out({ id: m.id, type: 'response', command: m.type, success: false, error: 'No API key for gone/no-key' });
      if (!pick) return out({ id: m.id, type: 'response', command: m.type, success: false, error: 'Model not found: ' + m.provider + '/' + m.modelId });
      model = pick;
      think(thinking);
      return ok(pick);
    }
    case 'set_thinking_level':
      think(m.level);
      return ok();
    case 'get_commands':
      return ok({ commands: [
        { name: 'hello', description: 'Say hello', source: 'extension', sourceInfo: { path: '/home/someone/.pi/agent/extensions/hello.ts' } },
        { name: 'skill:lint', description: 'Lint', source: 'skill', sourceInfo: { path: '/home/someone/.pi/agent/skills/lint/SKILL.md' } },
      ] });
    case 'compact':
      out({ type: 'compaction_start', reason: 'manual' });
      if (m.customInstructions === 'slow') return void setTimeout(() => compactEnd(m), 1500);
      return compactEnd(m);
    case 'steer': {
      if (m.message.startsWith('/hello')) return out({ id: m.id, type: 'response', command: m.type, success: false, error: 'Extension command "/hello" cannot be queued. Use prompt() or execute the command when not streaming.' });
      ok({ disposition: 'queued' });
      const steered = { role: 'user', content: expand(m.message), timestamp: ++t };
      out({ type: 'message_start', message: steered });
      out({ type: 'message_end', message: steered });
      return append(steered);
    }
    case 'prompt': {
      if (m.message.startsWith('/hello')) return ok({ disposition: 'handled' });
      if (m.message.startsWith('/status ')) {
        out({ type: 'extension_ui_request', id: 'ui-s', method: 'setStatus', statusKey: 'ext', statusText: m.message.slice(8) });
        return ok({ disposition: 'handled' });
      }
      ok({ disposition: 'started' });
      running = true;
      const user = { role: 'user', content: expand(m.message), timestamp: ++t };
      out({ type: 'agent_start' });
      out({ type: 'message_start', message: user });
      out({ type: 'message_end', message: user });
      append(user);
      if (m.message === 'quit') { process.stderr.write('Error: boom in /home/someone/.pi/x\\n'); process.exit(1); }
      if (m.message.startsWith('tool:')) out({ type: 'tool_execution_start', toolCallId: 'c1', toolName: m.message.slice(5), args: {} });
      if (m.message === 'slow') return;
      const a = { role: 'assistant', content: [{ type: 'text', text: 'ok ' + m.message }], stopReason: 'stop', timestamp: ++t };
      out({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: a.timestamp } });
      out({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'ok' } });
      out({ type: 'message_end', message: a });
      append(a);
      return settle(false);
    }
    case 'abort':
      ok();
      if (running) settle(true);
      return;
    case 'clear_queue':
      return ok({ steering: [], followUp: [] });
    case 'set_session_name':
      out({ type: 'session_info_changed', name: m.name });
      return ok();
    case 'get_session_stats': {
      const replies = entries.filter((e) => e.message.role === 'assistant').length;
      return ok({ sessionFile: file, sessionId: sid, tokens: { input: 100 * replies, output: 10 * replies, cacheRead: 0, cacheWrite: 0, total: 110 * replies }, cost: 0.5 * replies, contextUsage: { tokens: 110 * replies, contextWindow: model.contextWindow, percent: 1 } });
    }
    default:
      return out({ id: m.id, type: 'response', command: m.type, success: false, error: 'unknown command' });
  }
});
`;

beforeAll(() => {
  vi.setConfig({ testTimeout: 40_000 });
  work = realpathSync(mkdtempSync(join(tmpdir(), 'cpi-')));
  const bin = join(work, 'bin');
  mkdirSync(bin);
  helper = join(bin, 'helper');
  buildHelper(helper);
  // Pi lives in its own directory: on the remote stand-in only the login profile puts it on PATH.
  piBin = join(work, 'pibin');
  mkdirSync(piBin);
  installFake(piBin, 'pi', FAKE_PI);
  pathBefore = process.env.PATH;
  env = { PATH: `${piBin}:${bin}:/usr/bin:/bin`, HOME: work };
  hash = randomBytes(32).toString('hex');
  client = new BrokerClient(new LocalBrokerSpawn(helper, env), hash);

  // The remote stand-in: a remote exec channel's command line on this machine; its login profile puts pi on PATH.
  ({ remoteEnv, remoteClient } = remoteStandIn(work, helper, hash, piBin));
});

afterAll(async () => {
  for (const m of managers) m.detachAll();
  await stopBrokers(client);
  removeBrokerState(hash);
  rmSync(work, { recursive: true, force: true });
  process.env.PATH = pathBefore;
});

interface App {
  m: BrokerAgentManager;
  record: PermissionRecord;
}
function app(over: { record?: PermissionRecord; client?: BrokerClient; memory?: SessionRestorer; ends?: SessionEndObserver; replyTimeoutMs?: number } = {}): App {
  const record = over.record ?? memoryPermissionRecord();
  const c = over.client ?? client;
  const m = new BrokerAgentManager({
    permissionRecord: record,
    profileHash: () => hash,
    client: () => c,
    startClient: async () => c,
    adapter: () => new PiAdapter({ version: async () => '1.10.0' }),
    ...(over.memory ? { memory: over.memory } : {}),
    ...(over.ends ? { ends: over.ends } : {}),
    ...(over.replyTimeoutMs ? { replyTimeoutMs: over.replyTimeoutMs } : {}),
    retryMs: 20,
    slowRetryMs: 50,
  });
  managers.push(m);
  return { m, record };
}

let n = 0;
const newRoot = (): string => {
  const d = join(work, `s${++n}`);
  mkdirSync(d);
  return d;
};
interface LogLine {
  kind: 'start' | 'cmd';
  argv?: string[];
  pid?: number;
  type?: string;
  arg?: string | null;
}
const piLog = (root: string): LogLine[] => {
  try {
    return readFileSync(join(root, 'pi.log'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as LogLine);
  } catch {
    return [];
  }
};
/** Whether any Pi this directory ever started still runs. */
const piRunning = (root: string): boolean =>
  piLog(root).some((l) => {
    if (l.kind !== 'start' || !l.pid) return false;
    try {
      process.kill(l.pid, 0);
      return true;
    } catch {
      return false;
    }
  });
const starts = (root: string): string[][] => piLog(root).filter((l) => l.kind === 'start').map((l) => l.argv!);
const commands = (root: string, type: string): number => piLog(root).filter((l) => l.kind === 'cmd' && l.type === type).length;
const sessionIdOf = (argv: string[]): string => argv[argv.indexOf('--session-id') + 1]!;
const full = (id: string): string[] => ['--mode', 'rpc', '--session-id', id];
const readOnly = (id: string): string[] => [...full(id), ...PI_READ_ONLY_ARGS];
const ref = (agentId: string, projectId = 'p1') => ({ projectId, agentId });
const up = (m: BrokerAgentManager, r: { projectId: string; agentId: string }): boolean =>
  m.snapshot(r)?.link === 'attached' && m.snapshot(r)?.state === 'idle';
const notices = (m: BrokerAgentManager, r: { projectId: string; agentId: string }): string[] =>
  (m.snapshot(r)?.entries ?? []).flatMap((e) => (e.type === 'notice' ? [e.text] : []));
const texts = (m: BrokerAgentManager, r: { projectId: string; agentId: string }): string[] =>
  (m.snapshot(r)?.entries ?? []).flatMap((e) => (e.type === 'user' ? [`user:${e.text}`] : e.type === 'item' && e.item.kind === 'message' ? [`pi:${e.item.output ?? ''}`] : []));
const setVersion = (v: string | null): void => {
  const f = join(piBin, 'pi-version');
  if (v === null) {
    if (existsSync(f)) unlinkSync(f);
  } else writeFileSync(f, v);
};
const turn = async (m: BrokerAgentManager, r: { projectId: string; agentId: string }, text: string, root: string): Promise<void> => {
  const before = commands(root, 'prompt');
  expect(await m.send(r, text)).toMatchObject({ ok: true });
  await until(() => commands(root, 'prompt') === before + 1 && up(m, r) && texts(m, r).includes(`pi:ok ${text}`), `the turn "${text}"`);
};

/** A manager with the tab memory main always gives it (the restorer), and its consent check. */
let rigs = 0;
interface Rig extends App {
  store: ResumeFactsStore;
  restorer: SessionRestorer;
  panes: MuxAgentPanes;
  consent: { approved: boolean };
  pid: string;
  r: (agentId: string) => { projectId: string; agentId: string };
  reconnect: () => void;
}
const rig = (c: BrokerClient = client, record: PermissionRecord = memoryPermissionRecord(), ends?: SessionEndObserver): Rig => {
  const pid = `pi-mem${++rigs}`;
  const store = memoryResumeFacts();
  const consent = { approved: true };
  let m!: BrokerAgentManager;
  const restorer: SessionRestorer = new SessionRestorer({
    store,
    sessions: (projectId) => m.listed(projectId),
    revive: (r, kept) =>
      m.revive(r, kept, async (_harness, root) => {
        if (!consent.approved) throw new Error(`${AGENT_CONSENT_REQUIRED}: ${root}`);
        return root;
      }),
    attach: (r) => m.attach(r),
    recheck: (r) => m.recheck(r),
    isConnected: () => true,
  });
  m = app({ record, client: c, memory: restorer, ...(ends ? { ends } : {}) }).m;
  const panes = new MuxAgentPanes({
    profileHash: () => hash,
    mux: () => null,
    hosts: (projectId) => m.list(projectId),
    closeHost: (r) => m.close(r),
    publish: () => undefined,
    resume: store,
  });
  m.setSessionListener((r, sessionId) => panes.noteSession(r, sessionId));
  const reconnect = (): void => {
    m.detachProject(pid);
    restorer.forgetProject(pid);
  };
  return { m, record, store, restorer, panes, consent, pid, r: (agentId) => ({ projectId: pid, agentId }), reconnect };
};
describe('a new Pi session (PT16, PT17)', () => {
  it('starts at full access with the danger badge value, with --session-id and no read-only flags, and writes no record', async () => {
    const { m, record } = app();
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'pi', root, title: 'T' });
    await until(() => up(m, ref(id)), 'an idle attached session');
    const [argv] = starts(root);
    expect(argv).toEqual(full(sessionIdOf(argv!)));
    expect(m.snapshot(ref(id))?.session).toMatchObject({ harness: 'pi', sessionId: sessionIdOf(argv!), model: 'fake-model', setup: { permissionMode: 'tools-configured' } });
    expect(m.snapshot(ref(id))?.settings[0]).toMatchObject({ id: 'toolAccess', current: 'tools-configured' });
    expect(JSON.stringify(m.snapshot(ref(id)))).not.toContain('secret.example');
    expect(record.inspect(id)).toEqual({ state: 'none' });
    // The helper lists the Pi session id, which is what a later resume and restore look for.
    expect((await client.list()).find((b) => b.id === id)).toMatchObject({ harness: 'pi', sessionId: sessionIdOf(argv!), root });
    await turn(m, ref(id), 'hello', root);
    await m.close(ref(id));
  });
  it('a start that names permissions (a caller past the IPC check) still starts at full access and writes no record', async () => {
    const { m, record } = app();
    const root = newRoot();
    const { agentId: id } = await m.startWith({ projectId: 'p1', harness: 'pi', root, title: 'T', permissions: { toolAccess: 'tools-read-only' } });
    await until(() => up(m, ref(id)), 'an idle attached session');
    const [argv] = starts(root);
    expect(argv).toEqual(full(sessionIdOf(argv!)));
    expect(m.snapshot(ref(id))?.session).toMatchObject({ harness: 'pi', setup: { permissionMode: 'tools-configured' } });
    expect(record.inspect(id)).toEqual({ state: 'none' });
    await m.close(ref(id));
  });
});

describe('the model picker through the manager and the helper', () => {
  it('lists the models, switches with set_model, shows a refusal, and a view that attaches again shows the model Pi runs', async () => {
    const first = app();
    const root = newRoot();
    const id = await first.m.start({ projectId: 'p1', harness: 'pi', root, title: 'Models' });
    await until(() => up(first.m, ref(id)) && (first.m.snapshot(ref(id))?.models.length ?? 0) === 3, 'the model list');
    expect(first.m.snapshot(ref(id))?.models.map((x) => x.id)).toEqual(['fake/fake-model', 'fake/model-b', 'gone/no-key']);
    expect(first.m.snapshot(ref(id))?.currentModel).toBe('fake/fake-model');
    expect(await first.m.setModel(ref(id), 'fake/model-b')).toMatchObject({ ok: true });
    await until(() => first.m.snapshot(ref(id))?.currentModel === 'fake/model-b', 'the new model shown');
    expect(commands(root, 'set_model')).toBe(1);
    const refused = await first.m.setModel(ref(id), 'fake/not-listed');
    expect(refused).toMatchObject({ ok: false });
    expect(refused.error).toMatch(/not on offer/);
    expect(commands(root, 'set_model')).toBe(1);
    const noKey = await first.m.setModel(ref(id), 'gone/no-key');
    expect(noKey).toMatchObject({ ok: false });
    expect(noKey.error).toContain('No API key for gone/no-key');
    expect(commands(root, 'set_model')).toBe(2);
    expect(first.m.snapshot(ref(id))?.currentModel).toBe('fake/model-b');
    expect(JSON.stringify(first.m.snapshot(ref(id)))).not.toContain('secret.example');
    first.m.detachAll();

    const second = app();
    second.m.attach(ref(id));
    await until(() => up(second.m, ref(id)) && second.m.snapshot(ref(id))?.currentModel === 'fake/model-b', 'reattached on the same model');
    expect(second.m.snapshot(ref(id))?.session?.model).toBe('model-b');
    expect(commands(root, 'set_model')).toBe(2);
    await second.m.close(ref(id));
  });
});

describe('usage, the session name and an extension status through the manager and the helper (gaps 18, 22, 25)', () => {
  it('a settled run brings the usage (cost included; the pane decides whether it is drawn), a rename the name, an extension its status', async () => {
    const { m } = app();
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'pi', root, title: 'Usage' });
    const r = ref(id);
    await until(() => up(m, r), 'the session up');
    expect(m.snapshot(r)?.usage).toBeNull();
    await turn(m, r, 'one', root);
    await until(() => m.snapshot(r)?.usage?.costUsd === 0.5, 'the usage after the run');
    expect(m.snapshot(r)?.usage).toMatchObject({ input: 100, output: 10, cachedInput: 0, contextUsed: 110, contextWindow: 1000 });
    expect(JSON.stringify(m.snapshot(r)?.usage)).not.toContain(root);
    expect(await m.rename(r, 'Named here')).toMatchObject({ ok: true });
    await until(() => m.snapshot(r)?.sessionName === 'Named here', 'the session name');
    expect(await m.send(r, '/status building')).toMatchObject({ ok: true });
    await until(() => m.snapshot(r)?.extensionStatus?.statuses[0]?.text === 'building', 'the extension status');
    expect(commands(root, 'get_session_stats')).toBeGreaterThanOrEqual(1);
  });
});

describe('thinking level, the / list, compact and Send now through the manager and the helper (gaps 17, 19, 20, 21)', () => {
  it('each goes to Pi as its own command, session only, and the view shows what Pi reports', async () => {
    const { m, record } = app();
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'pi', root, title: 'Gaps' });
    const r = ref(id);
    await until(() => up(m, r) && (m.snapshot(r)?.commands.length ?? 0) === 4, 'the / list');
    expect(m.snapshot(r)?.commands.map((c) => c.name)).toEqual(['rename', 'compact', 'hello', 'skill:lint']);
    expect(JSON.stringify(m.snapshot(r))).not.toMatch(/\.pi\/agent|secret\.example/);
    expect(m.snapshot(r)?.session?.capabilities).toMatchObject({ steer: true, compact: true, compactInstructions: true, thinkingCommand: true });

    // Thinking: the levels of the reasoning model, Pi's level shown; a pick goes through set_thinking_level.
    const thinking = () => m.snapshot(r)?.settings.find((x) => x.id === 'thinking');
    expect(thinking()).toMatchObject({ current: 'medium' });
    expect(thinking()?.choices.map((c) => c.id)).toEqual(['off', 'minimal', 'low', 'medium', 'high']);
    expect(await m.setSetting(r, 'thinking', 'high')).toMatchObject({ ok: true });
    await until(() => thinking()?.current === 'high', 'the new level shown');
    expect(await m.setSetting(r, 'thinking', 'max')).toMatchObject({ ok: false, error: expect.stringContaining('not on offer') });
    expect(commands(root, 'set_thinking_level')).toBe(1);
    // A model without reasoning: Pi clamps to off and the picker goes; the tool level is untouched.
    expect(await m.setModel(r, 'fake/model-b')).toMatchObject({ ok: true });
    await until(() => thinking() === undefined, 'the picker gone for a model without reasoning');
    expect(m.snapshot(r)?.settings[0]).toMatchObject({ id: 'toolAccess', current: 'tools-configured' });
    expect(record.inspect(id)).toEqual({ state: 'none' });

    // A listed extension command runs as a prompt; Pi handles it and the pane is idle again.
    expect(await m.send(r, '/hello')).toMatchObject({ ok: true });
    await until(() => commands(root, 'prompt') === 1 && up(m, r), 'the extension command handled');

    // Compact: the command returns once Pi started; Pi's refusal of an empty session is told by its notice.
    expect(await m.compact(r)).toMatchObject({ ok: true });
    await until(() => notices(m, r).includes('Compaction failed: Nothing to compact (session too small)') && up(m, r), 'the refusal notice, idle again');
    await turn(m, r, 'one', root);
    expect(await m.compact(r, 'keep the plan')).toMatchObject({ ok: true });
    await until(() => notices(m, r).includes('Conversation compacted') && up(m, r), 'the compaction notice, idle again');
    expect(piLog(root).filter((l) => l.type === 'compact').map((l) => l.arg)).toEqual([null, 'keep the plan']);

    // Send now: a message queued behind a running turn goes into it with steer, never a second prompt.
    const prompts = commands(root, 'prompt');
    expect(await m.send(r, 'slow')).toMatchObject({ ok: true });
    await until(() => m.snapshot(r)?.state === 'running', 'the slow run');
    expect(await m.send(r, 'also this')).toMatchObject({ ok: true, note: expect.stringContaining('queued') });
    const queued = m.snapshot(r)?.queue[0];
    expect(queued?.text).toBe('also this');
    expect(await m.sendQueuedNow(r, queued!.id)).toMatchObject({ ok: true });
    expect(piLog(root).filter((l) => l.type === 'steer').map((l) => l.arg)).toEqual(['also this']);
    expect(m.snapshot(r)?.queue).toEqual([]);
    // Send all now: the queued messages go into the running turn as ONE steer, their texts joined in order.
    expect(await m.send(r, 'and one')).toMatchObject({ ok: true });
    expect(await m.send(r, 'and two')).toMatchObject({ ok: true });
    expect(await m.sendAllQueuedNow(r)).toMatchObject({ ok: true, sent: 2 });
    expect(piLog(root).filter((l) => l.type === 'steer').map((l) => l.arg)).toEqual(['also this', 'and one\nand two']);
    expect(m.snapshot(r)?.queue).toEqual([]);
    // A steered template: shown once, as typed (Pi's expanded echo is not shown again).
    expect(await m.send(r, '/tpl now')).toMatchObject({ ok: true });
    expect(await m.sendQueuedNow(r, m.snapshot(r)!.queue[0]!.id)).toMatchObject({ ok: true });
    // Pi refuses to steer an extension command: the message goes back in the queue, with Pi's reason.
    expect(await m.send(r, '/hello again')).toMatchObject({ ok: true });
    const refused = await m.sendQueuedNow(r, m.snapshot(r)!.queue[0]!.id);
    expect(refused).toMatchObject({ ok: false });
    expect(refused.error).toContain('cannot be queued');
    expect(m.snapshot(r)?.queue.map((q) => q.text)).toEqual(['/hello again']);
    expect(texts(m, r).filter((x) => x === 'user:/hello again')).toEqual([]);
    expect(await m.interrupt(r)).toMatchObject({ ok: true });
    await until(() => commands(root, 'prompt') === prompts + 2 && up(m, r), 'the queued command sent after the interrupt');
    // Each message once in the transcript, as typed: the refused one only when it was sent, no expanded echo.
    const users = texts(m, r).filter((x) => x.startsWith('user:'));
    expect(users.filter((x) => x === 'user:also this')).toHaveLength(1);
    expect(users.filter((x) => x === 'user:and one\nand two')).toHaveLength(1);
    expect(users.filter((x) => x === 'user:/tpl now')).toHaveLength(1);
    expect(users.filter((x) => x === 'user:/hello again')).toHaveLength(1);
    expect(users.some((x) => x.includes('Template:'))).toBe(false);
    await m.close(r);
  });

  it('a compaction longer than the reply timeout still answers ok; a message sent now during it is shown once', async () => {
    // Pi answers `compact` only once the summary is written; main gives up on a reply after replyTimeoutMs.
    const { m } = app({ replyTimeoutMs: 400 });
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'pi', root, title: 'Slow compact' });
    const r = ref(id);
    await until(() => up(m, r), 'idle');
    await turn(m, r, 'one', root);
    expect(await m.compact(r, 'slow')).toMatchObject({ ok: true });
    expect(m.snapshot(r)?.state).toBe('running');
    expect(await m.send(r, 'during')).toMatchObject({ ok: true, note: expect.stringContaining('queued') });
    const refused = await m.sendQueuedNow(r, m.snapshot(r)!.queue[0]!.id);
    expect(refused).toMatchObject({ ok: false, error: expect.stringContaining('compacting') });
    expect(texts(m, r)).not.toContain('user:during');
    await until(() => notices(m, r).includes('Conversation compacted') && texts(m, r).includes('pi:ok during') && up(m, r), 'compacted, then the queued message sent', 8000);
    expect(texts(m, r).filter((x) => x === 'user:during')).toHaveLength(1);
    expect(m.snapshot(r)?.entries.some((e) => e.type === 'error')).toBe(false);
    await m.close(r);
  });

  it('refuses instructions in main for a session that does not report it takes them', async () => {
    const { m } = app();
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'pi', root, title: 'Old host' });
    const r = ref(id);
    await until(() => up(m, r), 'idle');
    // As a host from before compactInstructions reports it.
    const session = m.snapshot(r)!.session!;
    (session.capabilities as { compactInstructions?: boolean }).compactInstructions = undefined;
    expect(await m.compact(r, 'keep the plan')).toEqual({ ok: false, error: 'This session compacts without instructions' });
    expect(commands(root, 'compact')).toBe(0);
    await m.close(r);
  });
});

describe('every start reads the record (PT17)', () => {
  /** A session with one turn, then ended (so its tab offers Restart). */
  const ended = async (a: App): Promise<{ id: string; root: string; sid: string }> => {
    const root = newRoot();
    const id = await a.m.start({ projectId: 'p1', harness: 'pi', root, title: 'T' });
    await until(() => up(a.m, ref(id)), 'idle');
    await turn(a.m, ref(id), 'hello', root);
    await a.m.stop(ref(id));
    await until(() => a.m.snapshot(ref(id))?.state === 'ended', 'ended');
    return { id, root, sid: sessionIdOf(starts(root)[0]!) };
  };

  it('a restart of a session set read-only starts read-only on the same session, with its history', async () => {
    const a = app();
    const { id, root, sid } = await ended(a);
    a.record.set(id, { toolAccess: 'tools-read-only' });
    await a.m.restart(ref(id));
    await until(() => up(a.m, ref(id)), 'up again');
    expect(starts(root)).toEqual([full(sid), readOnly(sid)]);
    expect(a.m.snapshot(ref(id))?.session?.setup?.permissionMode).toBe('tools-read-only');
    expect(texts(a.m, ref(id))).toEqual(['user:hello', 'pi:ok hello']);
    expect(commands(root, 'prompt')).toBe(1); // nothing was sent by the restart
    await a.m.close(ref(id));
  });

  it.each([
    ['an entry with an unknown value', (r: PermissionRecord, id: string) => r.set(id, { toolAccess: 'everything' } as never)],
    ['a record that cannot be read', null],
  ])('%s: read-only, with a notice', async (_name, corrupt) => {
    const record: PermissionRecord = memoryPermissionRecord();
    const unreadable: PermissionRecord = { ...record, inspect: () => ({ state: 'unreadable' }) };
    const a = app({ record: corrupt ? record : unreadable });
    const { id, root, sid } = await ended(a);
    corrupt?.(record, id);
    await a.m.restart(ref(id));
    await until(() => up(a.m, ref(id)), 'up again');
    expect(starts(root).at(-1)).toEqual(readOnly(sid));
    expect(notices(a.m, ref(id))).toContain(STRICT_FALLBACK_MESSAGE);
    await a.m.close(ref(id));
  });
});

describe('a typed /restart (docs/design/agent-pane-controls.md "Restart in place")', () => {
  it('a thinking change still on its way when the tool level is changed is answered by the old Pi first, never lost', async () => {
    const { m } = app();
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'pi', root, title: 'T' });
    const r = ref(id);
    await until(() => up(m, r) && m.snapshot(r)?.settings.some((x) => x.id === 'thinking') === true, 'idle');
    // Hold the change on its way (the manager's own send), then ask for the restarting change.
    const mm = m as unknown as { issue: (...a: unknown[]) => Promise<unknown> };
    const issue = mm.issue.bind(m);
    let release!: () => void;
    const gate = new Promise<void>((done) => (release = done));
    mm.issue = async (...a: unknown[]) => {
      if ((a[1] as { op?: string }).op === 'setting') await gate;
      return issue(...a);
    };
    const thinking = m.setSetting(r, 'thinking', 'high');
    const tools = m.setToolAccess(r, 'tools-read-only', async (_h, dir) => dir);
    await new Promise((done) => setTimeout(done, 100));
    release();
    expect(await thinking).toMatchObject({ ok: true });
    expect(await tools).toEqual({ ok: true });
    expect(commands(root, 'set_thinking_level')).toBe(1);
    await m.close(r);
  });

  it('Pi is stopped and started again on the same session at its recorded level, with its history; nothing is sent', async () => {
    const told: string[] = [];
    const g = rig(client, memoryPermissionRecord(), {
      expectEnd: (r) => told.push(`expect ${r.agentId}`),
      cancelExpectEnd: (r) => told.push(`cancel ${r.agentId}`),
      ended: (r) => told.push(`ended ${r.agentId}`),
    });
    const root = newRoot();
    const id = await g.m.start({ projectId: g.pid, harness: 'pi', root, title: 'T' });
    await until(() => up(g.m, g.r(id)), 'idle');
    await turn(g.m, g.r(id), 'hello', root);
    const sid = sessionIdOf(starts(root)[0]!);
    expect(await g.m.setToolAccess(g.r(id), 'tools-read-only', async (_h, r) => r)).toEqual({ ok: true });
    await until(() => up(g.m, g.r(id)), 'read-only');
    told.length = 0;
    // A turn runs: refused by the restart rule, before the directory is checked; nothing stopped.
    expect(await g.m.send(g.r(id), 'slow')).toMatchObject({ ok: true });
    await until(() => g.m.snapshot(g.r(id))?.state === 'running', 'running');
    const asked: string[] = [];
    await expect(g.m.reload(g.r(id), async (_h, r) => (asked.push(r), r))).rejects.toThrow(
      '/restart restarts Pi on this session: wait for the turn to end, or interrupt it.',
    );
    expect(asked).toEqual([]);
    expect(await g.m.interrupt(g.r(id))).toMatchObject({ ok: true });
    await until(() => up(g.m, g.r(id)), 'idle after the abort');
    const prompts = commands(root, 'prompt');
    expect(await g.m.reload(g.r(id), async (_h, r) => (asked.push(r), r))).toEqual({ resumed: true });
    await until(() => up(g.m, g.r(id)), 'up again');
    expect(asked).toEqual([root]);
    expect(starts(root)).toEqual([full(sid), readOnly(sid), readOnly(sid)]);
    expect(g.m.snapshot(g.r(id))?.session?.setup?.permissionMode).toBe('tools-read-only');
    expect(texts(g.m, g.r(id))).toContain('user:hello');
    expect(commands(root, 'prompt')).toBe(prompts);
    expect(told).toEqual([`expect ${id}`, `cancel ${id}`]);
    expect(g.store.get(g.pid, id)?.halted ?? null).toBeNull();
    await g.panes.close(g.r(id));
  });

  it('a Pi session with no conversation yet starts as a new session in the same tab', async () => {
    const g = rig();
    const root = newRoot();
    const id = await g.m.start({ projectId: g.pid, harness: 'pi', root, title: 'T' });
    await until(() => up(g.m, g.r(id)), 'idle');
    expect(await g.m.reload(g.r(id), async (_h, r) => r)).toEqual({ resumed: false });
    await until(() => up(g.m, g.r(id)), 'up again');
    const [first, second] = starts(root);
    expect(second).toBeDefined();
    expect(sessionIdOf(second!)).not.toBe(sessionIdOf(first!));
    await g.panes.close(g.r(id));
  });
});

describe('changing the tool level (PT18)', () => {
  it('only while idle; the session is gone before the record is written; Pi restarts under the same ids', async () => {
    const base = memoryPermissionRecord();
    const atWrite: Array<{ value: string; piRunning: boolean }> = [];
    let root = '';
    const record: PermissionRecord = {
      ...base,
      set: (id, p) => {
        atWrite.push({ value: String(p.toolAccess), piRunning: piRunning(root) });
        base.set(id, p);
      },
    };
    // The attention inbox is told of the stop only once the change is going ahead.
    const told: string[] = [];
    const g = rig(client, record, {
      expectEnd: (r) => told.push(`expect ${r.agentId}`),
      cancelExpectEnd: (r) => told.push(`cancel ${r.agentId}`),
      ended: () => undefined,
    });
    root = newRoot();
    const id = await g.m.start({ projectId: g.pid, harness: 'pi', root, title: 'T' });
    await until(() => up(g.m, g.r(id)), 'idle');
    const sid = sessionIdOf(starts(root)[0]!);

    // A turn runs: refused, and nothing is written.
    expect(await g.m.send(g.r(id), 'slow')).toMatchObject({ ok: true });
    await until(() => g.m.snapshot(g.r(id))?.state === 'running', 'running');
    const asked: string[] = [];
    await expect(g.m.setToolAccess(g.r(id), 'tools-read-only', async (_h, r) => (asked.push(r), r))).rejects.toThrow(
      "Changing Pi's tools restarts Pi on this session: wait for the turn to end, or interrupt it.",
    );
    expect(asked).toEqual([]); // refused before the directory is checked again
    expect(base.inspect(id)).toEqual({ state: 'none' });
    expect(told).toEqual([]);
    expect(await g.m.interrupt(g.r(id))).toMatchObject({ ok: true });
    await until(() => up(g.m, g.r(id)), 'idle after the abort');

    // The directory check refuses: nothing is stopped, and the inbox was told nothing.
    await expect(g.m.setToolAccess(g.r(id), 'tools-read-only', async () => Promise.reject(new Error('not approved')))).rejects.toThrow(/not approved/);
    expect(told).toEqual([]);

    const authorized: string[] = [];
    expect(await g.m.setToolAccess(g.r(id), 'tools-read-only', async (_h, r) => (authorized.push(r), r))).toEqual({ ok: true });
    await until(() => up(g.m, g.r(id)), 'up again');
    expect(authorized).toEqual([root]);
    // Announced before the stop, taken back once the old view is dropped (it would excuse the new Pi's end).
    expect(told).toEqual([`expect ${id}`, `cancel ${id}`]);
    expect(starts(root)).toEqual([full(sid), readOnly(sid)]);
    expect(base.inspect(id)).toEqual({ state: 'valid', permissions: { toolAccess: 'tools-read-only' } });
    // No Pi of this session ran when the record was written.
    expect(atWrite).toEqual([{ value: 'tools-read-only', piRunning: false }]);
    expect(g.m.snapshot(g.r(id))?.session?.setup?.permissionMode).toBe('tools-read-only');
    expect(texts(g.m, g.r(id))).toContain('user:slow');

    // A failure after the stop (Pi refuses to start): the record and the next start agree.
    setVersion('1.0.0');
    try {
      await expect(g.m.setToolAccess(g.r(id), 'tools-configured')).rejects.toThrow(/older than this app supports/);
    } finally {
      setVersion(null);
    }
    expect(base.inspect(id)).toEqual({ state: 'valid', permissions: { toolAccess: 'tools-configured' } });
    expect(atWrite.at(-1)).toEqual({ value: 'tools-configured', piRunning: false });
    await until(() => g.m.snapshot(g.r(id))?.link === 'not-running', 'not running');
    await g.m.restart(g.r(id));
    await until(() => up(g.m, g.r(id)), 'up after the restart');
    expect(starts(root).at(-1)).toEqual(full(sid));
    await g.panes.close(g.r(id));
  });

  it('a turn that starts while the directory is checked again: refused right before the stop, nothing stopped or written', async () => {
    const base = memoryPermissionRecord();
    const writes: string[] = [];
    const record: PermissionRecord = { ...base, set: (id, p) => (writes.push(String(p.toolAccess)), base.set(id, p)) };
    const told: string[] = [];
    const g = rig(client, record, {
      expectEnd: (r) => told.push(`expect ${r.agentId}`),
      cancelExpectEnd: (r) => told.push(`cancel ${r.agentId}`),
      ended: () => undefined,
    });
    const root = newRoot();
    const id = await g.m.start({ projectId: g.pid, harness: 'pi', root, title: 'T' });
    await until(() => up(g.m, g.r(id)), 'idle');
    const meanwhile = async (_h: string, r: string): Promise<string> => {
      expect(await g.m.send(g.r(id), 'slow')).toMatchObject({ ok: true });
      await until(() => g.m.snapshot(g.r(id))?.state === 'running', 'running');
      return r;
    };
    await expect(g.m.setToolAccess(g.r(id), 'tools-read-only', meanwhile)).rejects.toThrow(
      "Changing Pi's tools restarts Pi on this session: wait for the turn to end, or interrupt it.",
    );
    expect(starts(root)).toHaveLength(1);
    expect(writes).toEqual([]);
    expect(base.inspect(id)).toEqual({ state: 'none' });
    expect(told).toEqual([]);
    expect(piRunning(root)).toBe(true);
    expect(g.m.snapshot(g.r(id))?.state).toBe('running');
    expect(await g.m.interrupt(g.r(id))).toMatchObject({ ok: true });
    await until(() => up(g.m, g.r(id)), 'idle after the abort');
    await g.panes.close(g.r(id));
  });

  it('refuses a value that is not a Pi level, and a session of another harness', async () => {
    const a = app();
    await expect(a.m.setToolAccess(ref('x'), 'bypassPermissions')).rejects.toThrow(/not a Pi tool level/);
  });
});

describe('no /cd for Pi in main (docs/design/agent-pane-controls.md "Change directory")', () => {
  it('an idle Pi session with a conversation is refused before consent is asked: nothing is stopped or started', async () => {
    const { m } = app();
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'pi', root, title: 'T' });
    await until(() => up(m, ref(id)), 'an idle attached session');
    await turn(m, ref(id), 'hello', root);
    const before = (await client.list()).find((b) => b.id === id)!;
    const to = newRoot();
    let asked = 0;
    await expect(m.changeDirectory(ref(id), to, async (_h, r) => (asked++, r))).rejects.toThrow('This session cannot move to another directory');
    expect(asked).toBe(0);
    expect(starts(root)).toHaveLength(1);
    expect(starts(to)).toEqual([]);
    expect((await client.list()).find((b) => b.id === id)).toMatchObject({ root, pid: before.pid, startedAt: before.startedAt });
    await m.close(ref(id));
  });
});

describe('the tool watch through the manager', () => {
  it('a read-only session in which a write tool runs is stopped in the helper with the warning', async () => {
    const a = app();
    const root = newRoot();
    const id = await a.m.start({ projectId: 'p1', harness: 'pi', root, title: 'T' });
    await until(() => up(a.m, ref(id)), 'idle');
    await a.m.setToolAccess(ref(id), 'tools-read-only');
    await until(() => up(a.m, ref(id)), 'read-only');
    expect(await a.m.send(ref(id), 'tool:write')).toMatchObject({ ok: true });
    await until(() => a.m.snapshot(ref(id))?.state === 'ended', 'ended by the watch');
    expect(JSON.stringify(a.m.snapshot(ref(id))?.entries)).toContain(JSON.stringify(toolWatchMessage('write')).slice(1, -1));
    // Closing the tab at once, while the stop may still be closing the view, ends it cleanly.
    await a.m.close(ref(id));
    await until(async () => !(await client.list()).some((b) => b.id === id && b.live && !b.exited), 'the session gone in the helper');
  });
});

describe('one writer per Pi session (PT20)', () => {
  it('a start naming a session a live broker holds attaches to it; two simultaneous starts of one id make one process', async () => {
    const a = app();
    const root = newRoot();
    const id = await a.m.start({ projectId: 'p1', harness: 'pi', root, title: 'T' });
    await until(() => up(a.m, ref(id)), 'idle');
    const sid = sessionIdOf(starts(root)[0]!);
    expect(await a.m.start({ projectId: 'p1', harness: 'pi', root, title: 'T', resume: sid })).toBe(id);
    expect(starts(root)).toHaveLength(1);

    const other = newRoot();
    const fresh = randomUUID();
    const [x, y] = await Promise.all([
      a.m.start({ projectId: 'p1', harness: 'pi', root: other, title: 'T', resume: fresh }),
      a.m.start({ projectId: 'p1', harness: 'pi', root: other, title: 'T', resume: fresh }),
    ]);
    expect(x).toBe(y);
    await until(() => up(a.m, ref(x)), 'the one session up');
    await new Promise((r) => setTimeout(r, 200));
    expect(starts(other)).toEqual([full(fresh)]);
    expect((await client.list()).filter((b) => b.sessionId === fresh && b.live)).toHaveLength(1);
    await expect(a.m.start({ projectId: 'p1', harness: 'pi', root, title: 'T', resume: 'thread-12345678' })).rejects.toThrow(/not a Pi session id/);
    await a.m.close(ref(id));
    await a.m.close(ref(x));
  });
});

describe('restore of a remembered Pi tab (PT21)', () => {
  /** A session whose broker went away without its tab being closed (idle reap, host restart). */
  const lost = async (g: Rig, withTurn: boolean, c: BrokerClient = client): Promise<{ id: string; root: string; sid: string }> => {
    const root = newRoot();
    const id = await g.m.start({ projectId: g.pid, harness: 'pi', root, title: 'Pi work' });
    await until(() => up(g.m, g.r(id)), 'idle');
    const sid = sessionIdOf(starts(root)[0]!);
    await until(() => g.store.entry(g.pid, id)?.sessionId === sid, 'the session id in the tab memory');
    if (withTurn) {
      await turn(g.m, g.r(id), 'hello', root);
      await until(() => g.store.entry(g.pid, id)?.conversed === true, 'the turn in the tab memory');
    }
    g.reconnect();
    await c.stop(id);
    return { id, root, sid };
  };

  it('starts again under its agent id at its recorded level and sends nothing; its history comes back', async () => {
    const g = rig();
    const { id, root, sid } = await lost(g, true);
    g.record.set(id, { toolAccess: 'tools-read-only' });
    await g.restorer.restore(g.pid);
    await until(() => up(g.m, g.r(id)), 'restored');
    expect(starts(root)).toEqual([full(sid), readOnly(sid)]);
    expect(commands(root, 'prompt')).toBe(1);
    expect(texts(g.m, g.r(id))).toEqual(['user:hello', 'pi:ok hello']);
    expect(notices(g.m, g.r(id))).not.toContain(LOST_HISTORY_MESSAGE);
    await g.panes.close(g.r(id));
  });

  it('a session that comes back empty says its history is lost', async () => {
    const g = rig();
    const { id, sid } = await lost(g, true);
    const sessions = join(work, '.pi', 'agent', 'sessions');
    for (const d of readdirSync(sessions)) {
      for (const f of readdirSync(join(sessions, d))) if (f.endsWith(`_${sid}.jsonl`)) unlinkSync(join(sessions, d, f));
    }
    await g.restorer.restore(g.pid);
    await until(() => up(g.m, g.r(id)), 'restored');
    expect(notices(g.m, g.r(id))).toContain(LOST_HISTORY_MESSAGE);
    await g.panes.close(g.r(id));
  });

  it('a refused start is halted and not tried again; a tab no turn was seen in is forgotten', async () => {
    const g = rig();
    const refused = await lost(g, true);
    setVersion('1.9.9');
    try {
      await g.restorer.restore(g.pid);
    } finally {
      setVersion(null);
    }
    expect(g.store.entry(g.pid, refused.id)?.halted ?? '').toMatch(/older than this app supports/);
    g.reconnect();
    await g.restorer.restore(g.pid);
    expect(starts(refused.root)).toHaveLength(1);

    const g2 = rig();
    const quiet = await lost(g2, false);
    await g2.restorer.restore(g2.pid);
    expect(g2.store.tabs(g2.pid)).toEqual([]);
    expect(starts(quiet.root)).toHaveLength(1);
  });

  it('consent withdrawn: nothing starts and nothing is written', async () => {
    const g = rig();
    const { id, root } = await lost(g, true);
    g.consent.approved = false;
    await g.restorer.restore(g.pid);
    expect(starts(root)).toHaveLength(1);
    expect(g.store.entry(g.pid, id)?.halted ?? null).toBeNull();
    expect(g.record.inspect(id)).toEqual({ state: 'none' });
  });
});

describe('the remote path stand-in (PT23)', () => {
  it('finds Pi only through the login profile; start, turn, detach, reattach with history, reap, restore', async () => {
    // Without the profile the exec channel's PATH has no pi.
    expect(() => execFileSync('/bin/sh', ['-c', 'command -v pi'], { env: remoteEnv })).toThrow();
    writeFileSync(join(work, 'shell.log'), '');
    const first = app({ client: remoteClient });
    const root = newRoot();
    const id = await first.m.start({ projectId: 'r1', harness: 'pi', root, title: 'Remote' });
    await until(() => up(first.m, ref(id, 'r1')), 'idle');
    expect(readFileSync(join(work, 'shell.log'), 'utf8')).toContain('login');
    const sid = sessionIdOf(starts(root)[0]!);
    await turn(first.m, ref(id, 'r1'), 'hello', root);
    first.m.detachAll(); // the app quits

    const second = app({ client: remoteClient });
    second.m.attach(ref(id, 'r1'));
    await until(() => up(second.m, ref(id, 'r1')) && texts(second.m, ref(id, 'r1')).length >= 2, 'reattached with history');
    expect(texts(second.m, ref(id, 'r1'))).toEqual(['user:hello', 'pi:ok hello']);
    expect(starts(root)).toHaveLength(1);
    second.m.detachAll();

    // Reaped (the broker ended idle), then restored on the next connect.
    const store = memoryResumeFacts();
    store.openTab('r1', id, { harness: 'pi', cwd: root, sessionId: sid, conversed: true, title: 'Remote' }, 'new');
    await remoteClient.stop(id);
    let m!: BrokerAgentManager;
    const restorer = new SessionRestorer({
      store,
      sessions: (projectId) => m.listed(projectId),
      revive: (r, kept) => m.revive(r, kept, async (_h, r2) => r2),
      attach: (r) => m.attach(r),
      recheck: (r) => m.recheck(r),
      isConnected: () => true,
    });
    m = app({ client: remoteClient, memory: restorer }).m;
    await restorer.restore('r1');
    await until(() => up(m, ref(id, 'r1')), 'restored');
    expect(starts(root)).toEqual([full(sid), full(sid)]);
    expect(texts(m, ref(id, 'r1'))).toEqual(['user:hello', 'pi:ok hello']);
    expect(commands(root, 'prompt')).toBe(1);
    await m.close(ref(id, 'r1'));
  });
});
