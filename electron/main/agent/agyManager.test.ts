// @vitest-environment node
/**
 * Antigravity (agy) sessions through the app's session manager over a REAL helper broker (its ACP proxy) and a
 * stand-in `agy` (a node script on a test-only PATH: no real agy, no model, no account, no quota). Covers
 * docs/design/agent-pane-controls.md AT12, AT13, AT15, AT16, AT24, AT26 and AT28 end to end: the level every start
 * takes, the Skip permissions restart, one writer per session, restore under the same agent id, and Skip shown from
 * the live process's flag.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AGENT_CONSENT_REQUIRED } from '@shared/agent/types';
import { ASK_PERMISSIONS, DEFAULT_AGENT_PERMISSIONS, type AgentPermissions } from '@shared/agent/permissions';
import { BrokerClient, LocalBrokerSpawn, type AttachHandlers } from './host/broker';
import { buildHelper, installFake, removeBrokerState, remoteStandIn, stopBrokers, until } from './testing/brokerRig';
import { AgyAdapter, SESSION_GONE_MESSAGE, STRICT_FALLBACK_MESSAGE } from './host/agy/adapter';
import { memoryAgyChoices } from './host/agy/choices';
import { THINKING_SETTING } from '@shared/agent/types';
import { AGY_HELD_OTHER_ROOT, AGY_LIST_FAILED } from './host/agy/singleWriter';
import { AGY_HELPER_TOO_OLD, AGY_STOP_KILLED_CODE, BrokerAgentManager, HELD_ELSEWHERE, HELD_ELSEWHERE_TAB, viewPermissions } from './brokerManager';
import { emptyAgentView } from '@shared/agent/fold';
import { PERMISSION_SETTING } from '@shared/agent/permissions';
import { memoryPermissionRecord, type PermissionRecord } from './permissionRecord';
import { MuxAgentPanes } from './muxPanes';
import { memoryResumeFacts, type ResumeFactsStore } from './resumeFacts';
import { SessionRestorer } from './restore';

let work: string;
let helper: string;
let env: NodeJS.ProcessEnv;
let hash: string;
let client: BrokerClient;
let remoteClient: BrokerClient;
let remoteEnv: NodeJS.ProcessEnv;
const managers: BrokerAgentManager[] = [];

/**
 * The stand-in agy (`agy acp`), from the shapes P0 recorded (agy 1.6.1) with placeholder content. It logs its argv and
 * pid, and every method it reads, to `agy.log` in its working directory. A session is kept under
 * `$HOME/agy-sessions/<id>.json`: `session/load` replays it, and refuses an id it does not have with -32002 as agy
 * does (and fails it with -32603, its text naming the session-gone code, when `<id>.json.broken` exists). A prompt `hang` waits for `session/cancel`; `ask` raises a permission request for a command and ends once it
 * is answered (or cancelled); `deaf` is answered and makes this agy ignore SIGTERM from then on (a stop then has to
 * SIGKILL it); `go-plan` reports agy's own switch to Plan before it answers; `fail-gone` is answered with a JSON-RPC error whose text names the adapter's session-gone code; any
 * other prompt is answered `ok <text>`. SIGTERM is logged. Wave A3: `session/list` lists the kept sessions of the asked
 * directory (each session's directory is kept beside it), `session/fork` copies one under a new id (logging the
 * params' names; with `break-fork` in the directory the copy is not kept, so its load fails -32002), and
 * `agy usage --json` prints placeholder figures without reading stdin, counting its runs in `$HOME/usage.log`.
 */
const FAKE_AGY = `#!${process.execPath}
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const args = process.argv.slice(2);
if (args[0] === 'usage') {
  fs.appendFileSync(path.join(process.env.HOME, 'usage.log'), 'run\\n');
  process.stdout.write(JSON.stringify({ groups: [{ name: 'Gemini', models: ['model-a'], weekly: { remaining_fraction: 0.5 }, '5h': { remaining_fraction: 0.75 } }] }));
  process.exit(0);
}
const cwd = process.cwd();
const log = (o) => fs.appendFileSync(path.join(cwd, 'agy.log'), JSON.stringify(o) + '\\n');
log({ kind: 'start', argv: args, pid: process.pid });
const store = path.join(process.env.HOME, 'agy-sessions');
fs.mkdirSync(store, { recursive: true });
const out = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
// Each process starts at agy's default model and thinking level (a load in a new process forgets a pick, as agy does).
let cfg = { model: 'model-a', thought_level: 'low' };
const config = () => [
  { id: 'model', type: 'select', currentValue: cfg.model, options: [{ value: 'model-a', name: 'Model A' }, { value: 'model-b', name: 'Model B' }] },
  { id: 'thought_level', type: 'select', currentValue: cfg.thought_level, options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
  { id: 'mode', type: 'select', currentValue: 'default', options: [] },
];
const body = () => ({
  models: { currentModelId: 'model-a', availableModels: [{ modelId: 'model-a', name: 'Model A' }] },
  modes: { currentModeId: 'default', availableModes: [{ id: 'plan', name: 'Plan' }, { id: 'default', name: 'Default' }, { id: 'accept-edits', name: 'Accept edits' }, { id: 'auto', name: 'Auto' }] },
  configOptions: config(),
});
let sid = null;
let messages = [];
const save = () => fs.writeFileSync(path.join(store, sid + '.json'), JSON.stringify(messages));
const update = (u) => out({ method: 'session/update', params: { sessionId: sid, update: u } });
const parked = [];
let asking = null;
let step = 0;
let deaf = false;
process.on('SIGTERM', () => { log({ kind: 'cmd', method: 'SIGTERM' }); if (!deaf) process.exit(0); });
require('readline').createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  log({ kind: 'cmd', method: m.method ?? null, ...(m.method === 'session/set_mode' ? { arg: m.params.modeId } : m.method === 'session/load' ? { arg: m.params.sessionId } : m.method === 'session/set_config_option' ? { arg: m.params.configId + '=' + m.params.value } : {}) });
  switch (m.method) {
    case 'initialize':
      return out({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, fork: {} } }, agentInfo: { name: 'Antigravity ACP Server', version: '1.6.1' } } });
    case 'session/new':
      sid = crypto.randomUUID();
      messages = [];
      save();
      fs.writeFileSync(path.join(store, sid + '.cwd'), m.params.cwd);
      return out({ id: m.id, result: { sessionId: sid, ...body() } });
    case 'session/list': {
      const sessions = fs.readdirSync(store).filter((f) => f.endsWith('.cwd')).map((f) => f.slice(0, -4))
        .filter((id) => fs.existsSync(path.join(store, id + '.json')) && fs.readFileSync(path.join(store, id + '.cwd'), 'utf8') === m.params.cwd)
        .map((id) => ({ sessionId: id, cwd: m.params.cwd, title: (JSON.parse(fs.readFileSync(path.join(store, id + '.json'), 'utf8'))[0] || {}).text || '', updatedAt: '2026-12-01T00:00:00Z' }));
      return out({ id: m.id, result: { sessions } });
    }
    case 'session/fork': {
      log({ kind: 'cmd', method: 'fork-params', arg: Object.keys(m.params).sort().join(',') });
      const f = path.join(store, m.params.sessionId + '.json');
      if (!fs.existsSync(f)) return out({ id: m.id, error: { code: -32002, message: 'conversation not found' } });
      const forkId = crypto.randomUUID();
      if (!fs.existsSync(path.join(cwd, 'break-fork'))) {
        fs.copyFileSync(f, path.join(store, forkId + '.json'));
        fs.writeFileSync(path.join(store, forkId + '.cwd'), m.params.cwd);
      }
      return out({ id: m.id, result: { sessionId: forkId, ...body() } });
    }
    case 'session/load': {
      const f = path.join(store, m.params.sessionId + '.json');
      if (!fs.existsSync(f)) return out({ id: m.id, error: { code: -32002, message: 'conversation not found' } });
      if (fs.existsSync(f + '.broken')) return out({ id: m.id, error: { code: -32603, message: 'agy-session-gone: another failure, not -32002' } });
      sid = m.params.sessionId;
      messages = JSON.parse(fs.readFileSync(f, 'utf8'));
      for (const x of messages) update({ sessionUpdate: x.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk', content: { type: 'text', text: x.text }, ...(x.role === 'user' ? {} : { messageId: x.id }) });
      return out({ id: m.id, result: body() });
    }
    case 'session/set_mode':
      update({ sessionUpdate: 'current_mode_update', currentModeId: m.params.modeId });
      return out({ id: m.id, result: {} });
    case 'session/set_config_option':
      cfg = { ...cfg, [m.params.configId]: m.params.value, ...(m.params.configId === 'model' ? { thought_level: 'low' } : {}) };
      update({ sessionUpdate: 'config_option_update', configOptions: config() });
      return out({ id: m.id, result: { configOptions: config() } });
    case 'session/prompt': {
      const text = m.params.prompt[0].text;
      messages.push({ role: 'user', text });
      save();
      if (text === 'hang') return void parked.push(m.id);
      if (text === 'deaf') deaf = true;
      if (text === 'go-plan') update({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' });
      if (text === 'fail-gone') return out({ id: m.id, error: { code: -32603, message: 'agy-session-gone: only text in a turn error' } });
      if (text === 'ask') {
        const call = { toolCallId: 'tc-1', name: 'run_command', kind: 'execute', title: 'echo placeholder', rawInput: { CommandLine: 'echo placeholder', Cwd: cwd } };
        update({ sessionUpdate: 'tool_call', ...call, status: 'in_progress' });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'pending' });
        asking = m.id;
        return out({ id: 'perm-1', method: 'session/request_permission', params: { sessionId: sid, toolCall: { ...call, status: 'pending' }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } });
      }
      const id = 'step-' + ++step;
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok ' + text }, messageId: id });
      messages.push({ role: 'agent', text: 'ok ' + text, id });
      save();
      return out({ id: m.id, result: { stopReason: 'end_turn' } });
    }
    case 'session/cancel':
      while (parked.length) out({ id: parked.shift(), result: { stopReason: 'cancelled' } });
      if (asking !== null) out({ id: asking, result: { stopReason: 'cancelled' } });
      asking = null;
      return;
    case undefined:
      // The answer to the permission request: the command runs (allow) or not, and the prompt ends.
      if (m.id === 'perm-1' && asking !== null) {
        const outcome = m.result && m.result.outcome;
        log({ kind: 'cmd', method: 'answer', arg: outcome && outcome.optionId ? outcome.optionId : outcome && outcome.outcome });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: outcome && outcome.optionId === 'allow' ? 'completed' : 'failed' });
        out({ id: asking, result: { stopReason: 'end_turn' } });
        asking = null;
      }
      return;
    default:
      if (m.id !== undefined && m.method) out({ id: m.id, error: { code: -32601, message: 'Method not found' } });
  }
});
`;

beforeAll(() => {
  vi.setConfig({ testTimeout: 40_000 });
  work = realpathSync(mkdtempSync(join(tmpdir(), 'cagy-')));
  const bin = join(work, 'bin');
  mkdirSync(bin);
  helper = join(bin, 'helper');
  buildHelper(helper);
  const agyBin = join(work, 'agybin');
  mkdirSync(agyBin);
  installFake(agyBin, 'agy', FAKE_AGY);
  env = { PATH: `${agyBin}:${bin}:/usr/bin:/bin`, HOME: work };
  hash = randomBytes(32).toString('hex');
  client = new BrokerClient(new LocalBrokerSpawn(helper, env), hash);

  // The remote stand-in: a remote exec channel's command line on this machine; its login profile puts agy on PATH.
  ({ remoteEnv, remoteClient } = remoteStandIn(work, helper, hash, agyBin));
});

afterAll(async () => {
  for (const m of managers) m.detachAll();
  await stopBrokers(client);
  removeBrokerState(hash);
  rmSync(work, { recursive: true, force: true });
});

interface App {
  m: BrokerAgentManager;
  record: PermissionRecord;
}
function app(
  over: {
    record?: PermissionRecord;
    client?: BrokerClient;
    /** Main's client factory instead of one shared object (production builds a new BrokerClient on every call). */
    clients?: (projectId: string) => BrokerClient;
    hostOf?: (projectId: string) => string;
    limitsMinMs?: number;
    memory?: SessionRestorer;
    prefs?: AgentPermissions;
    windows?: { owner(hostId: string, agentId: string): string | null };
  } = {},
): App {
  const record = over.record ?? memoryPermissionRecord();
  const c = over.client ?? client;
  const choices = memoryAgyChoices();
  const m = new BrokerAgentManager({
    permissionRecord: record,
    profileHash: () => hash,
    client: over.clients ?? (() => c),
    ...(over.hostOf ? { hostOf: over.hostOf } : {}),
    ...(over.limitsMinMs !== undefined ? { agyLimitsMinMs: over.limitsMinMs } : {}),
    startClient: async () => c,
    adapter: () => new AgyAdapter({ version: async () => '1.6.1', choices }),
    // A profile that stored Ask, unless the test names another default (the shipped one, Auto, has its own tests).
    permissions: () => over.prefs ?? ASK_PERMISSIONS,
    ...(over.memory ? { memory: over.memory } : {}),
    ...(over.windows ? { windows: over.windows } : {}),
    retryMs: 20,
    slowRetryMs: 50,
  });
  managers.push(m);
  return { m, record };
}
const SKIP_PREFS: AgentPermissions = { ...ASK_PERMISSIONS, agy: { agyLevel: 'skip-permissions' } };

/** A client whose listing cannot be read while `down` is set (the helper is unreachable, or answers what cannot be parsed). */
const unlisting = (c: BrokerClient): { client: BrokerClient; down: { on: boolean } } => {
  const down = { on: true };
  const proxy = new Proxy(c, {
    get(t, p) {
      if (p === 'list' && down.on) return async () => Promise.reject(new Error('helper unreachable'));
      const v = Reflect.get(t, p) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
  return { client: proxy, down };
};

/**
 * A client whose view channels the test can drop (the helper channel lost) while the broker and agy run on, and whose
 * `start` can be made to fail with a given helper refusal.
 */
const droppable = (c: BrokerClient): { client: BrokerClient; drop: () => void; refuseStart: { text: string | null }; attaches: () => number } => {
  const open: Array<() => void> = [];
  let attaches = 0;
  const refuseStart = { text: null as string | null };
  const proxy = new Proxy(c, {
    get(t, p) {
      if (p === 'start' && refuseStart.text !== null) return async () => Promise.reject(new Error(refuseStart.text!));
      if (p === 'attach') {
        return async (id: string, from: number, h: AttachHandlers) => {
          let dead = false;
          attaches += 1;
          const a = await t.attach(id, from, {
            onEvent: (e) => !dead && h.onEvent(e),
            onClose: (r) => {
              if (dead) return;
              dead = true;
              h.onClose(r);
            },
          });
          open.push(() => {
            if (dead) return;
            dead = true;
            h.onClose('the helper channel was lost');
            a.close();
          });
          return a;
        };
      }
      const v = Reflect.get(t, p) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
  return { client: proxy, drop: () => open.splice(0).forEach((d) => d()), refuseStart, attaches: () => attaches };
};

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
  method?: string | null;
  arg?: string;
}
const agyLog = (root: string): LogLine[] => {
  try {
    return readFileSync(join(root, 'agy.log'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as LogLine);
  } catch {
    return [];
  }
};
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** Whether any agy this directory ever started still runs. */
const agyRunning = (root: string): boolean => agyLog(root).some((l) => l.kind === 'start' && !!l.pid && alive(l.pid));
const starts = (root: string): string[][] => agyLog(root).filter((l) => l.kind === 'start').map((l) => l.argv!);
const calls = (root: string, method: string): LogLine[] => agyLog(root).filter((l) => l.kind === 'cmd' && l.method === method);
const ASK = ['acp'];
const SKIP = ['acp', '--dangerously-skip-permissions'];
const ref = (agentId: string, projectId = 'p1') => ({ projectId, agentId });
type Ref = ReturnType<typeof ref>;
const up = (m: BrokerAgentManager, r: Ref): boolean => m.snapshot(r)?.link === 'attached' && m.snapshot(r)?.state === 'idle';
const level = (m: BrokerAgentManager, r: Ref): string | undefined => m.snapshot(r)?.settings.find((s) => s.id === 'agyLevel')?.current;
const notices = (m: BrokerAgentManager, r: Ref): string[] => (m.snapshot(r)?.entries ?? []).flatMap((e) => (e.type === 'notice' ? [e.text] : []));
const errors = (m: BrokerAgentManager, r: Ref): string[] => (m.snapshot(r)?.entries ?? []).flatMap((e) => (e.type === 'error' ? [e.message] : []));
const texts = (m: BrokerAgentManager, r: Ref): string[] =>
  (m.snapshot(r)?.entries ?? []).flatMap((e) => (e.type === 'user' ? [`user:${e.text}`] : e.type === 'item' && e.item.kind === 'message' ? [`agy:${e.item.output ?? ''}`] : []));
const sessionOf = (m: BrokerAgentManager, r: Ref): string => m.snapshot(r)?.session?.sessionId ?? '';
const turn = async (m: BrokerAgentManager, r: Ref, text: string): Promise<void> => {
  expect(await m.send(r, text)).toMatchObject({ ok: true });
  await until(() => up(m, r) && texts(m, r).includes(`agy:ok ${text}`), `the turn "${text}"`);
};
/** A new session, up and idle, with agy's own session id recorded in the helper. */
const started = async (a: App, root: string, projectId = 'p1'): Promise<{ id: string; sid: string }> => {
  const id = await a.m.start({ projectId, harness: 'agy', root, title: 'T' });
  await until(() => up(a.m, ref(id, projectId)) && sessionOf(a.m, ref(id, projectId)) !== '', 'an idle attached session');
  const sid = sessionOf(a.m, ref(id, projectId));
  await until(async () => (await client.list()).some((b) => b.id === id && b.sessionId === sid), 'the session id in the helper');
  return { id, sid };
};

/** A manager with the tab memory main always gives it (the restorer), and its consent check. */
let rigs = 0;
interface Rig extends App {
  store: ResumeFactsStore;
  restorer: SessionRestorer;
  panes: MuxAgentPanes;
  consent: { approved: boolean };
  pid: string;
  r: (agentId: string) => Ref;
  reconnect: () => void;
}
const rig = (record: PermissionRecord = memoryPermissionRecord(), prefs?: AgentPermissions, over: { client?: BrokerClient } = {}): Rig => {
  const pid = `agy-mem${++rigs}`;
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
  m = app({ record, memory: restorer, ...(prefs ? { prefs } : {}), ...(over.client ? { client: over.client } : {}) }).m;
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

describe('a new agy session (AT12)', () => {
  it('with nothing stored in Preferences (the shipped default) it starts at Auto: set by session/set_mode through the helper, recorded, and a turn runs', async () => {
    const a = app({ prefs: DEFAULT_AGENT_PERMISSIONS });
    const root = newRoot();
    const { id } = await started(a, root);
    // Auto is a mode, not the launch flag: agy starts without it, and the mode goes through the helper's allowlist.
    expect(starts(root)).toEqual([ASK]);
    expect(calls(root, 'session/set_mode').map((c) => c.arg)).toEqual(['auto']);
    expect(calls(root, 'session/set_config_option')).toHaveLength(0);
    expect(level(a.m, ref(id))).toBe('auto');
    expect(a.record.inspect(id)).toEqual({ state: 'valid', permissions: { agyLevel: 'auto' } });
    expect(notices(a.m, ref(id)).filter((t) => /Auto|Ask/.test(t))).toEqual([]);
    await turn(a.m, ref(id), 'hello');
    // A reattach (the app restarted) reads the session's record: still Auto, whatever Preferences say now.
    a.m.detachAll();
    const b = app({ record: a.record, prefs: ASK_PERMISSIONS });
    b.m.attach(ref(id));
    await until(() => up(b.m, ref(id)), 'reattached');
    expect(level(b.m, ref(id))).toBe('auto');
    await b.m.close(ref(id));
  });

  it('a session started before the default changed keeps its own recorded Ask, whatever the Preferences default is now', async () => {
    const a = app({ prefs: ASK_PERMISSIONS });
    const root = newRoot();
    const { id } = await started(a, root);
    expect(a.record.inspect(id)).toEqual({ state: 'valid', permissions: { agyLevel: 'default' } });
    a.m.detachAll();
    const b = app({ record: a.record, prefs: DEFAULT_AGENT_PERMISSIONS });
    b.m.attach(ref(id));
    await until(() => up(b.m, ref(id)), 'reattached');
    expect(level(b.m, ref(id))).toBe('default');
    expect(calls(root, 'session/set_mode').map((c) => c.arg)).not.toContain('auto');
    expect(b.record.inspect(id)).toEqual({ state: 'valid', permissions: { agyLevel: 'default' } });
    await b.m.close(ref(id));
  });

  it('starts `agy acp` in the directory at the Preferences level (Ask), records it, and a turn runs', async () => {
    const a = app();
    const root = newRoot();
    const { id, sid } = await started(a, root);
    expect(starts(root)).toEqual([ASK]);
    expect(calls(root, 'session/new')).toHaveLength(1);
    expect(calls(root, 'session/load')).toHaveLength(0);
    expect(level(a.m, ref(id))).toBe('default');
    expect(a.record.inspect(id)).toEqual({ state: 'valid', permissions: { agyLevel: 'default' } });
    expect((await client.list()).find((b) => b.id === id)).toMatchObject({ harness: 'agy', sessionId: sid, root, live: true });
    await turn(a.m, ref(id), 'hello');
    await a.m.close(ref(id));
  });

  it('a Preferences default of Skip permissions launches with the flag and shows it', async () => {
    const a = app({ prefs: SKIP_PREFS });
    const root = newRoot();
    const { id } = await started(a, root);
    expect(starts(root)).toEqual([SKIP]);
    expect(level(a.m, ref(id))).toBe('skip-permissions');
    // Under the flag the cockpit sets agy's own mode to default (its "always proceed" comes from the flag).
    expect(calls(root, 'session/set_mode').map((c) => c.arg)).toEqual(['default']);
    expect((await client.list()).find((b) => b.id === id)?.allowBypass).toBe(true);
    await a.m.close(ref(id));
  });

  it('a plain mode change is agy`s own set_mode: no restart, the record follows the pick', async () => {
    const a = app();
    const root = newRoot();
    const { id } = await started(a, root);
    expect(await a.m.setAgyLevel(ref(id), 'plan')).toMatchObject({ ok: true });
    await until(() => level(a.m, ref(id)) === 'plan', 'Plan shown');
    expect(starts(root)).toEqual([ASK]);
    expect(calls(root, 'session/set_mode').map((c) => c.arg).at(-1)).toBe('plan');
    expect(a.record.inspect(id)).toEqual({ state: 'valid', permissions: { agyLevel: 'plan' } });
    await a.m.close(ref(id));
  });
});

describe('a resume from `start` under a new agent id (the picker, an ended pane) (AT28)', () => {
  /** A session with a turn, made at Ask, whose tab was closed: no broker holds it, agy still has it. */
  const closed = async (): Promise<{ root: string; sid: string }> => {
    const a = app();
    const root = newRoot();
    const { id, sid } = await started(a, root);
    await turn(a.m, ref(id), 'hello');
    await a.m.close(ref(id));
    await until(async () => !(await client.list()).some((b) => b.sessionId === sid && b.live && !b.exited), 'no holder');
    return { root, sid };
  };
  const PLAN_PREFS: AgentPermissions = { ...ASK_PERMISSIONS, agy: { agyLevel: 'plan' } };

  it.each([
    ['Skip permissions', SKIP_PREFS],
    ['Plan', PLAN_PREFS],
    ['Auto (the shipped default)', DEFAULT_AGENT_PERMISSIONS],
  ])('with no live holder and a Preferences default of %s: Ask, recorded for the new agent id, never the default', async (_name, prefs) => {
    const { root, sid } = await closed();
    const b = app({ prefs });
    const id = await b.m.start({ projectId: 'p1', harness: 'agy', root, title: 'T', resume: sid });
    await until(() => up(b.m, ref(id)) && texts(b.m, ref(id)).includes('agy:ok hello'), 'resumed with its history');
    expect(starts(root)).toEqual([ASK, ASK]);
    expect(calls(root, 'session/load').map((c) => c.arg)).toEqual([sid]);
    expect(level(b.m, ref(id))).toBe('default');
    expect((await client.list()).find((x) => x.id === id)?.allowBypass ?? false).toBe(false);
    expect(b.record.inspect(id)).toEqual({ state: 'valid', permissions: { agyLevel: 'default' } });
    // A later reattach (the app restarted) reads that record: still Ask, nothing changed silently.
    b.m.detachAll();
    const c = app({ record: b.record, prefs });
    c.m.attach(ref(id));
    await until(() => up(c.m, ref(id)), 'reattached');
    expect(level(c.m, ref(id))).toBe('default');
    expect(starts(root)).toEqual([ASK, ASK]);
    await c.m.close(ref(id));
  });

  it('a holder of the session in another directory refuses the resume: never a second writer', async () => {
    const { sid } = await closed();
    const a = app();
    const there = newRoot();
    const held = await a.m.start({ projectId: 'p1', harness: 'agy', root: there, title: 'T', resume: sid });
    await until(() => up(a.m, ref(held)), 'held in the other directory');
    const here = newRoot();
    await expect(a.m.start({ projectId: 'p1', harness: 'agy', root: here, title: 'T', resume: sid })).rejects.toThrow(AGY_HELD_OTHER_ROOT);
    expect(starts(here)).toEqual([]);
    expect((await client.list()).filter((b) => b.sessionId === sid && b.live && !b.exited).map((b) => b.id)).toEqual([held]);
    await a.m.close(ref(held));
  });

  it('a helper older than agy: the start says to reconnect, and nothing runs', async () => {
    const d = droppable(client);
    d.refuseStart.text = 'agent-start: invalid spec: harness "agy" is not supported';
    const a = app({ client: d.client });
    const root = newRoot();
    await expect(a.m.start({ projectId: 'p1', harness: 'agy', root, title: 'T' })).rejects.toThrow(AGY_HELPER_TOO_OLD);
    expect(starts(root)).toEqual([]);
  });
});

describe('Skip permissions is a restart on the same session (AT13)', () => {
  it('only while idle; consent again; agy is gone before the record is written; started again under the same ids', async () => {
    const base = memoryPermissionRecord();
    const atWrite: Array<{ value: string; agyRunning: boolean }> = [];
    let root = '';
    const record: PermissionRecord = {
      ...base,
      set: (id, p) => {
        atWrite.push({ value: String(p.agyLevel), agyRunning: agyRunning(root) });
        base.set(id, p);
      },
    };
    const a = app({ record });
    root = newRoot();
    const { id, sid } = await started(a, root);
    await turn(a.m, ref(id), 'hello');
    atWrite.length = 0;

    // A turn runs: refused, nothing stopped or written.
    expect(await a.m.send(ref(id), 'hang')).toMatchObject({ ok: true });
    await until(() => a.m.snapshot(ref(id))?.state === 'running', 'running');
    await expect(a.m.setAgyLevel(ref(id), 'skip-permissions', async (_h, r) => r)).rejects.toThrow(
      'Switching to Skip permissions restarts agy on this session: wait for the turn to end, or interrupt it.',
    );
    expect(atWrite).toEqual([]);
    expect(await a.m.interrupt(ref(id))).toMatchObject({ ok: true });
    await until(() => up(a.m, ref(id)), 'idle after the cancel');

    // Consent refused: nothing is stopped and nothing is written.
    await expect(a.m.setAgyLevel(ref(id), 'skip-permissions', async () => Promise.reject(new Error('not approved')))).rejects.toThrow(/not approved/);
    expect(starts(root)).toHaveLength(1);
    expect(atWrite).toEqual([]);

    const authorized: string[] = [];
    expect(await a.m.setAgyLevel(ref(id), 'skip-permissions', async (_h, r) => (authorized.push(r), r))).toEqual({ ok: true });
    await until(() => up(a.m, ref(id)) && level(a.m, ref(id)) === 'skip-permissions', 'up again under the flag');
    expect(authorized).toEqual([root]);
    expect(starts(root)).toEqual([ASK, SKIP]);
    // The same agy session, loaded by the new process; the same agent id in the helper.
    expect(calls(root, 'session/load').map((c) => c.arg)).toEqual([sid]);
    expect(sessionOf(a.m, ref(id))).toBe(sid);
    expect((await client.list()).filter((b) => b.sessionId === sid && b.live).map((b) => [b.id, b.allowBypass])).toEqual([[id, true]]);
    // No agy of this session ran when the record was written.
    expect(atWrite).toEqual([{ value: 'skip-permissions', agyRunning: false }]);
    expect(texts(a.m, ref(id))).toContain('agy:ok hello');

    // Leaving Skip permissions is a restart too: without the flag, at the picked mode.
    expect(await a.m.setAgyLevel(ref(id), 'plan', async (_h, r) => r)).toEqual({ ok: true });
    await until(() => up(a.m, ref(id)) && level(a.m, ref(id)) === 'plan', 'up again at Plan');
    expect(starts(root)).toEqual([ASK, SKIP, ASK]);
    expect(base.inspect(id)).toEqual({ state: 'valid', permissions: { agyLevel: 'plan' } });
    // Auto is a mode like Plan: between modes a plain set_mode (no restart), the record following the pick.
    expect(await a.m.setAgyLevel(ref(id), 'auto')).toMatchObject({ ok: true });
    await until(() => level(a.m, ref(id)) === 'auto', 'Auto shown');
    expect(starts(root)).toEqual([ASK, SKIP, ASK]);
    expect(calls(root, 'session/set_mode').map((c) => c.arg).at(-1)).toBe('auto');
    await until(() => base.inspect(id).state === 'valid' && JSON.stringify(base.inspect(id)).includes('auto'), 'the record follows');
    expect(base.inspect(id)).toEqual({ state: 'valid', permissions: { agyLevel: 'auto' } });
    expect(await a.m.setAgyLevel(ref(id), 'skip-permissions', async (_h, r) => r)).toEqual({ ok: true });
    await until(() => up(a.m, ref(id)) && level(a.m, ref(id)) === 'skip-permissions', 'Skip again');
    // An unknown level is never set, from a mode or from Skip permissions.
    await expect(a.m.setAgyLevel(ref(id), 'yolo', async (_h, r) => r)).rejects.toThrow(/not an Antigravity level/);
    expect(starts(root)).toEqual([ASK, SKIP, ASK, SKIP]);
    // Leaving Skip permissions for Auto is a restart without the flag, at Auto.
    expect(await a.m.setAgyLevel(ref(id), 'auto', async (_h, r) => r)).toEqual({ ok: true });
    await until(() => up(a.m, ref(id)) && level(a.m, ref(id)) === 'auto', 'up again at Auto');
    expect(starts(root)).toEqual([ASK, SKIP, ASK, SKIP, ASK]);
    expect(base.inspect(id)).toEqual({ state: 'valid', permissions: { agyLevel: 'auto' } });
    await a.m.close(ref(id));
  });
});

describe('a level change waits for the helper, not for its stop`s answer (AT13)', () => {
  it('a helper whose stop answers before agy is gone: the record is still written only once agy is gone', async () => {
    const base = memoryPermissionRecord();
    const atWrite: Array<{ value: string; agyRunning: boolean }> = [];
    let root = '';
    const record: PermissionRecord = {
      ...base,
      set: (id, p) => {
        atWrite.push({ value: String(p.agyLevel), agyRunning: agyRunning(root) });
        base.set(id, p);
      },
    };
    // `agent-stop` answered at once, the stop itself still going on in the helper.
    const early = new Proxy(client, {
      get(t, p) {
        if (p === 'stop') return async (id: string) => void t.stop(id).catch(() => undefined);
        const v = Reflect.get(t, p) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
    const a = app({ record, client: early });
    root = newRoot();
    const { id } = await started(a, root);
    await turn(a.m, ref(id), 'deaf'); // agy takes the stop wait to go, so an early answer is visibly early
    atWrite.length = 0;
    expect(await a.m.setAgyLevel(ref(id), 'skip-permissions', async (_h, r) => r)).toEqual({ ok: true });
    await until(() => up(a.m, ref(id)) && level(a.m, ref(id)) === 'skip-permissions', 'up again under the flag');
    expect(atWrite[0]).toEqual({ value: 'skip-permissions', agyRunning: false });
    await a.m.close(ref(id));
  });
});

describe('every start that is not a new session reads the record (AT28)', () => {
  /** A session with one turn, then ended (its tab offers Restart). */
  const ended = async (a: App): Promise<{ id: string; root: string; sid: string }> => {
    const root = newRoot();
    const { id, sid } = await started(a, root);
    await turn(a.m, ref(id), 'hello');
    await a.m.stop(ref(id));
    await until(() => a.m.snapshot(ref(id))?.state === 'ended', 'ended');
    return { id, root, sid };
  };

  it('a restart takes the recorded level, loads the same session and sends nothing', async () => {
    const a = app();
    const { id, root, sid } = await ended(a);
    a.record.set(id, { agyLevel: 'skip-permissions' });
    await a.m.restart(ref(id));
    await until(() => up(a.m, ref(id)), 'up again');
    expect(starts(root)).toEqual([ASK, SKIP]);
    expect(calls(root, 'session/load').map((c) => c.arg)).toEqual([sid]);
    expect(calls(root, 'session/prompt')).toHaveLength(1);
    expect(texts(a.m, ref(id))).toEqual(['user:hello', 'agy:ok hello']);
    await a.m.close(ref(id));
  });

  it('the model and thinking picked go through the real helper, and a restart in a new agy process sets them again (AT-A1-4)', async () => {
    const a = app();
    const { id, root } = await ended(a);
    await a.m.restart(ref(id));
    await until(() => up(a.m, ref(id)), 'up again');
    expect(await a.m.setModel(ref(id), 'model-b')).toMatchObject({ ok: true });
    expect(await a.m.setSetting(ref(id), THINKING_SETTING, 'high')).toMatchObject({ ok: true });
    await until(() => a.m.snapshot(ref(id))?.currentModel === 'model-b', 'model-b in use');
    await a.m.stop(ref(id));
    await until(() => a.m.snapshot(ref(id))?.state === 'ended', 'ended again');
    await a.m.restart(ref(id));
    await until(() => up(a.m, ref(id)), 'up a third time');
    // The third process started at agy's defaults; the view set the recorded pick again, model first.
    expect(calls(root, 'session/set_config_option').map((c) => c.arg)).toEqual(['model=model-b', 'thought_level=high', 'model=model-b', 'thought_level=high']);
    expect(a.m.snapshot(ref(id))?.currentModel).toBe('model-b');
    expect(a.m.snapshot(ref(id))?.settings.find((x) => x.id === THINKING_SETTING)?.current).toBe('high');
    await a.m.close(ref(id));
  });

  it.each([
    ['no record', (r: PermissionRecord, id: string) => r.delete(id), false],
    ['an entry with an unknown value', (r: PermissionRecord, id: string) => r.set(id, { agyLevel: 'everything' } as never), true],
    ['an entry of another harness', (r: PermissionRecord, id: string) => r.set(id, { permissionMode: 'bypassPermissions' }), true],
  ])('%s: Ask, never the Preferences Skip permissions', async (_name, corrupt, strict) => {
    const a = app({ prefs: SKIP_PREFS });
    const { id, root } = await ended(a);
    corrupt(a.record, id);
    await a.m.restart(ref(id));
    await until(() => up(a.m, ref(id)), 'up again');
    expect(starts(root)).toEqual([SKIP, ASK]);
    expect(level(a.m, ref(id))).toBe('default');
    expect(notices(a.m, ref(id)).includes(STRICT_FALLBACK_MESSAGE)).toBe(strict);
    await a.m.close(ref(id));
  });

  it('a restart whose second listing (the holder check) cannot be read is refused, and nothing is stopped or started', async () => {
    const u = unlisting(client);
    u.down.on = false;
    const a = app({ client: u.client });
    const { id, root } = await ended(a);
    // The first listing (the session itself) answers; the one-writer check after consent does not.
    await expect(a.m.restart(ref(id), async (_h, r) => ((u.down.on = true), r))).rejects.toThrow(AGY_LIST_FAILED);
    expect(starts(root)).toHaveLength(1);
    u.down.on = false;
    await a.m.restart(ref(id));
    await until(() => up(a.m, ref(id)), 'up once the helper answers');
    expect(starts(root)).toHaveLength(2);
    await a.m.close(ref(id));
  });

  it('a record that cannot be read: Ask with a notice', async () => {
    const base = memoryPermissionRecord();
    const unreadable: PermissionRecord = { ...base, inspect: () => ({ state: 'unreadable' }) };
    const a = app({ record: unreadable, prefs: SKIP_PREFS });
    const { id, root } = await ended(a);
    await a.m.restart(ref(id));
    await until(() => up(a.m, ref(id)), 'up again');
    expect(starts(root).at(-1)).toEqual(ASK);
    expect(notices(a.m, ref(id))).toContain(STRICT_FALLBACK_MESSAGE);
    await a.m.close(ref(id));
  });
});

describe('a typed /restart (docs/design/agent-pane-controls.md "Restart in place")', () => {
  it('agy is stopped and started again loading the same session at its recorded level, the model picked set again; nothing is sent', async () => {
    const a = app();
    const root = newRoot();
    const { id, sid } = await started(a, root);
    await turn(a.m, ref(id), 'hello');
    expect(await a.m.setModel(ref(id), 'model-b')).toMatchObject({ ok: true });
    await until(() => a.m.snapshot(ref(id))?.currentModel === 'model-b', 'model-b in use');
    const pid = agyLog(root).find((l) => l.kind === 'start')!.pid!;
    expect(await a.m.reload(ref(id), async (_h, r) => r)).toEqual({ resumed: true });
    await until(() => up(a.m, ref(id)) && a.m.snapshot(ref(id))?.currentModel === 'model-b', 'up again on model-b');
    expect(alive(pid)).toBe(false);
    expect(starts(root)).toEqual([ASK, ASK]);
    expect(calls(root, 'session/load').map((c) => c.arg)).toEqual([sid]);
    expect(calls(root, 'session/prompt')).toHaveLength(1);
    expect(calls(root, 'session/set_config_option').map((c) => c.arg)).toEqual(['model=model-b', 'model=model-b']);
    expect(texts(a.m, ref(id))).toEqual(['user:hello', 'agy:ok hello']);
    await a.m.close(ref(id));
  });

  it('a model change still on its way when Skip permissions is picked is answered by the old agy first, never lost', async () => {
    const a = app();
    const root = newRoot();
    const { id } = await started(a, root);
    await turn(a.m, ref(id), 'hello');
    const mm = a.m as unknown as { issue: (...x: unknown[]) => Promise<unknown> };
    const issue = mm.issue.bind(a.m);
    let release!: () => void;
    const gate = new Promise<void>((done) => (release = done));
    mm.issue = async (...x: unknown[]) => {
      if ((x[1] as { op?: string }).op === 'model') await gate;
      return issue(...x);
    };
    const model = a.m.setModel(ref(id), 'model-b');
    const skip = a.m.setAgyLevel(ref(id), 'skip-permissions', async (_h, r) => r);
    await new Promise((done) => setTimeout(done, 100));
    release();
    expect(await model).toMatchObject({ ok: true });
    expect(await skip).toEqual({ ok: true });
    await until(() => up(a.m, ref(id)) && a.m.snapshot(ref(id))?.currentModel === 'model-b', 'up again on model-b');
    await a.m.close(ref(id));
  });

  it('the one-writer check after consent cannot be read: refused, and nothing is stopped or started', async () => {
    const u = unlisting(client);
    u.down.on = false;
    const a = app({ client: u.client });
    const root = newRoot();
    const { id } = await started(a, root);
    await turn(a.m, ref(id), 'hello');
    await expect(a.m.reload(ref(id), async (_h, r) => ((u.down.on = true), r))).rejects.toThrow(AGY_LIST_FAILED);
    u.down.on = false;
    expect(starts(root)).toHaveLength(1);
    expect(agyRunning(root)).toBe(true);
    await a.m.close(ref(id));
  });
});

describe('Skip permissions of a live process comes from the helper (AT24)', () => {
  it.each([
    ['says Ask', (r: PermissionRecord, id: string) => r.set(id, { agyLevel: 'default' })],
    ['is missing', (r: PermissionRecord, id: string) => r.delete(id)],
    ['cannot be read', (r: PermissionRecord, id: string) => r.set(id, { agyLevel: 'everything' } as never)],
  ])('a reattach to a broker started with the flag shows Skip permissions when the record %s', async (_name, corrupt) => {
    const first = app({ prefs: SKIP_PREFS });
    const root = newRoot();
    const { id } = await started(first, root);
    await turn(first.m, ref(id), 'hello');
    first.m.detachAll(); // the app quits
    const record = memoryPermissionRecord();
    corrupt(record, id);
    const before = record.inspect(id);
    const second = app({ record });
    second.m.attach(ref(id));
    await until(() => up(second.m, ref(id)), 'reattached');
    expect(level(second.m, ref(id))).toBe('skip-permissions');
    expect(starts(root)).toEqual([SKIP]);
    // What the view shows from the helper's flag is never written to the record (a restart must not enter Skip from it).
    await new Promise((r) => setTimeout(r, 100));
    expect(record.inspect(id)).toEqual(before);
    // An agy view attaches from the ring's start: the turn before the reattach is there, and nothing was loaded again.
    expect(texts(second.m, ref(id))).toEqual(['user:hello', 'agy:ok hello']);
    expect(calls(root, 'session/load')).toHaveLength(0);
    await second.m.close(ref(id));
  });
});

describe('Skip permissions is never shown from the record (AT24)', () => {
  it('a reattach to a broker started WITHOUT the flag, whose record says Skip permissions: Ask, with a notice', async () => {
    const first = app();
    const root = newRoot();
    const { id } = await started(first, root);
    first.m.detachAll();
    const record = memoryPermissionRecord();
    record.set(id, { agyLevel: 'skip-permissions' });
    const second = app({ record });
    second.m.attach(ref(id));
    await until(() => up(second.m, ref(id)), 'reattached');
    expect(level(second.m, ref(id))).toBe('default');
    expect(notices(second.m, ref(id)).some((t) => /recorded as Skip permissions/.test(t))).toBe(true);
    expect(starts(root)).toEqual([ASK]);
    // The level it runs at is Ask, not the record's Skip: agy's own switch to Plan is judged against Ask.
    await turn(second.m, ref(id), 'go-plan');
    await until(() => notices(second.m, ref(id)).some((t) => /stricter than Ask/.test(t)), 'the stricter-mode notice');
    await second.m.close(ref(id));
  });

  it('a view`s level is never start values for agy (nothing the view shows is written back)', () => {
    for (const current of ['skip-permissions', 'auto', 'plan', 'default']) {
      const view = { ...emptyAgentView(), settings: [{ id: PERMISSION_SETTING.agy, current, choices: [] }] } as never;
      expect(viewPermissions(view, 'agy')).toBeNull();
    }
  });
});

describe('one writer per agy session (AT16, AT26)', () => {
  it('a resume of a session a live broker holds attaches to it; two simultaneous resumes make one process', async () => {
    const a = app();
    const root = newRoot();
    const { id, sid } = await started(a, root);
    expect(await a.m.start({ projectId: 'p1', harness: 'agy', root, title: 'T', resume: sid })).toBe(id);
    expect(starts(root)).toHaveLength(1);
    await a.m.close(ref(id));
    await until(async () => !(await client.list()).some((b) => b.id === id && b.live && !b.exited), 'the first session gone');

    const [x, y] = await Promise.all([
      a.m.start({ projectId: 'p1', harness: 'agy', root, title: 'T', resume: sid }),
      a.m.start({ projectId: 'p1', harness: 'agy', root, title: 'T', resume: sid }),
    ]);
    expect(x).toBe(y);
    await until(() => up(a.m, ref(x)), 'the one session up');
    await new Promise((r) => setTimeout(r, 200));
    expect(starts(root)).toEqual([ASK, ASK]);
    expect((await client.list()).filter((b) => b.sessionId === sid && b.live && !b.exited)).toHaveLength(1);
    await expect(a.m.start({ projectId: 'p1', harness: 'agy', root, title: 'T', resume: 'pending-' + randomUUID() })).rejects.toThrow(/not an Antigravity session id/);
    await a.m.close(ref(x));
  });

  it('another project`s broker on the host holds it: refused, never a second writer, also for a restart', async () => {
    const owners = new Map<string, string>();
    const windows = { owner: (_h: string, agentId: string) => owners.get(agentId) ?? null };
    const a = app({ windows });
    const root = newRoot();
    const { id, sid } = await started(a, root, 'p2');
    owners.set(id, 'p2');
    await expect(a.m.start({ projectId: 'p1', harness: 'agy', root, title: 'T', resume: sid })).rejects.toThrow(HELD_ELSEWHERE);
    expect(starts(root)).toHaveLength(1);

    // A p1 tab whose session p2 now runs: its restart is refused before anything is stopped or started.
    const b = app({ windows });
    const root2 = newRoot();
    const mine = await started(b, root2);
    owners.set(mine.id, 'p1');
    await b.m.stop(ref(mine.id));
    await until(() => b.m.snapshot(ref(mine.id))?.state === 'ended', 'ended');
    const theirs = await a.m.start({ projectId: 'p2', harness: 'agy', root: root2, title: 'T', resume: mine.sid });
    owners.set(theirs, 'p2');
    const before = starts(root2).length;
    await expect(b.m.restart(ref(mine.id))).rejects.toThrow(HELD_ELSEWHERE_TAB);
    expect(starts(root2)).toHaveLength(before);
    await a.m.close(ref(id, 'p2'));
    await a.m.close(ref(theirs, 'p2'));
    await b.m.close(ref(mine.id));
  });

  it('no listing: a resume is refused (retryable) and nothing starts; a new session starts', async () => {
    const u = unlisting(client);
    const a = app({ client: u.client });
    const root = newRoot();
    await expect(a.m.start({ projectId: 'p1', harness: 'agy', root, title: 'T', resume: randomUUID() })).rejects.toThrow(AGY_LIST_FAILED);
    expect(starts(root)).toEqual([]);
    // A new session names no conversation, so there is no writer to find: it starts (its view attaches once the
    // helper answers again).
    const id = await a.m.start({ projectId: 'p1', harness: 'agy', root, title: 'T' });
    await until(() => starts(root).length === 1, 'agy started');
    u.down.on = false;
    await until(() => up(a.m, ref(id)), 'a new session up');
    expect(starts(root)).toEqual([ASK]);
    await a.m.close(ref(id));
  });
});

describe('restore of a remembered agy tab (AT15)', () => {
  /** A session whose broker went away without its tab being closed (idle reap, host restart). */
  const lost = async (g: Rig): Promise<{ id: string; root: string; sid: string }> => {
    const root = newRoot();
    const id = await g.m.start({ projectId: g.pid, harness: 'agy', root, title: 'Agy work' });
    await until(() => up(g.m, g.r(id)) && sessionOf(g.m, g.r(id)) !== '', 'idle');
    const sid = sessionOf(g.m, g.r(id));
    await until(() => g.store.entry(g.pid, id)?.sessionId === sid, 'the session id in the tab memory');
    await turn(g.m, g.r(id), 'hello');
    g.reconnect();
    await client.stop(id);
    return { id, root, sid };
  };

  it('starts again under its agent id at its recorded level, loads its session and sends nothing', async () => {
    const g = rig();
    const { id, root, sid } = await lost(g);
    g.record.set(id, { agyLevel: 'accept-edits' });
    await g.restorer.restore(g.pid);
    await until(() => up(g.m, g.r(id)) && level(g.m, g.r(id)) === 'accept-edits', 'restored');
    expect(starts(root)).toEqual([ASK, ASK]);
    expect(calls(root, 'session/load').map((c) => c.arg)).toEqual([sid]);
    expect(calls(root, 'session/prompt')).toHaveLength(1);
    expect(texts(g.m, g.r(id))).toEqual(['user:hello', 'agy:ok hello']);
    await g.panes.close(g.r(id));
  });

  it('with no record: Ask, never the Preferences Skip permissions', async () => {
    const g = rig(memoryPermissionRecord(), SKIP_PREFS);
    const { id, root } = await lost(g);
    g.record.delete(id);
    await g.restorer.restore(g.pid);
    await until(() => up(g.m, g.r(id)), 'restored');
    expect(starts(root)).toEqual([SKIP, ASK]);
    expect(level(g.m, g.r(id))).toBe('default');
    await g.panes.close(g.r(id));
  });

  it('agy no longer has the conversation (-32002): the tab is halted and not tried again', async () => {
    const g = rig();
    const { id, root, sid } = await lost(g);
    unlinkSync(join(work, 'agy-sessions', `${sid}.json`));
    await g.restorer.restore(g.pid);
    await until(() => (g.store.entry(g.pid, id)?.halted ?? null) !== null, 'halted');
    expect(errors(g.m, g.r(id)).some((e) => e.includes(SESSION_GONE_MESSAGE))).toBe(true);
    g.reconnect();
    await g.restorer.restore(g.pid);
    await new Promise((r) => setTimeout(r, 200));
    expect(starts(root)).toHaveLength(2);
    expect(existsSync(join(work, 'agy-sessions', `${sid}.json`))).toBe(false);
  });

  it('another project`s tab on the host now runs its session: not started a second time', async () => {
    const g = rig();
    const { id, root, sid } = await lost(g);
    const other = app();
    const theirs = await other.m.start({ projectId: 'p-other', harness: 'agy', root, title: 'T', resume: sid });
    await until(() => up(other.m, ref(theirs, 'p-other')), 'the other tab up');
    await g.restorer.restore(g.pid);
    await new Promise((r) => setTimeout(r, 300));
    expect(starts(root)).toHaveLength(2);
    expect((await client.list()).filter((b) => b.sessionId === sid && b.live && !b.exited).map((b) => b.id)).toEqual([theirs]);
    // Its tab is forgotten: that conversation is shown in the tab that runs it.
    expect(g.store.tabs(g.pid).map((t) => t.agentId)).not.toContain(id);
    await other.m.close(ref(theirs, 'p-other'));
  });

  it('consent withdrawn: nothing starts and nothing is written', async () => {
    const g = rig();
    const { id, root } = await lost(g);
    const before = g.record.inspect(id);
    g.consent.approved = false;
    await g.restorer.restore(g.pid);
    expect(starts(root)).toHaveLength(1);
    expect(g.store.entry(g.pid, id)?.halted ?? null).toBeNull();
    expect(g.record.inspect(id)).toEqual(before);
  });
});

describe('restore and halting: the typed signal, the root rule (AT15)', () => {
  const lostIn = async (g: Rig): Promise<{ id: string; root: string; sid: string }> => {
    const root = newRoot();
    const id = await g.m.start({ projectId: g.pid, harness: 'agy', root, title: 'Agy work' });
    await until(() => up(g.m, g.r(id)) && sessionOf(g.m, g.r(id)) !== '', 'idle');
    const sid = sessionOf(g.m, g.r(id));
    await until(() => g.store.entry(g.pid, id)?.sessionId === sid, 'the session id in the tab memory');
    await turn(g.m, g.r(id), 'hello');
    g.reconnect();
    await client.stop(id);
    return { id, root, sid };
  };

  it('a holder of its session in another directory: refused (halted with the reason), never a second writer', async () => {
    const g = rig();
    const { id, root, sid } = await lostIn(g);
    const other = app();
    const there = newRoot();
    const theirs = await other.m.start({ projectId: 'p-other', harness: 'agy', root: there, title: 'T', resume: sid });
    await until(() => up(other.m, ref(theirs, 'p-other')), 'the other tab up');
    await g.restorer.restore(g.pid);
    await until(() => (g.store.entry(g.pid, id)?.halted ?? null) !== null, 'halted');
    expect(g.store.entry(g.pid, id)?.halted).toContain(AGY_HELD_OTHER_ROOT);
    expect(starts(root)).toHaveLength(1);
    expect((await client.list()).filter((b) => b.sessionId === sid && b.live && !b.exited).map((b) => b.id)).toEqual([theirs]);
    await other.m.close(ref(theirs, 'p-other'));
  });

  it('a load that fails with another error, whose text merely names the session-gone code: not halted', async () => {
    const g = rig();
    const { id, root, sid } = await lostIn(g);
    writeFileSync(join(work, 'agy-sessions', `${sid}.json.broken`), '');
    try {
      await g.restorer.restore(g.pid);
      await until(() => starts(root).length === 2 && calls(root, 'session/load').length === 1 && !agyRunning(root), 'the failed load and its stop');
      await until(() => errors(g.m, g.r(id)).some((e) => e.includes('agy-session-gone')), 'the error shown');
      await new Promise((r) => setTimeout(r, 300));
      // Only agy's -32002 to the load halts (the adapter's typed signal); this tab may be started again.
      expect(g.store.entry(g.pid, id)?.halted ?? null).toBeNull();
    } finally {
      unlinkSync(join(work, 'agy-sessions', `${sid}.json.broken`));
    }
  });

  it('a lost helper channel after a turn error naming the session-gone code does not halt the tab', { timeout: 40_000 }, async () => {
    const d = droppable(client);
    const g = rig(memoryPermissionRecord(), undefined, { client: d.client });
    const root = newRoot();
    const id = await g.m.start({ projectId: g.pid, harness: 'agy', root, title: 'Agy work' });
    await until(() => up(g.m, g.r(id)), 'idle');
    expect(await g.m.send(g.r(id), 'fail-gone')).toMatchObject({ ok: true });
    await until(() => errors(g.m, g.r(id)).some((e) => e.includes('agy-session-gone')) && up(g.m, g.r(id)), 'the turn error');
    const before = d.attaches();
    d.drop(); // the helper channel is lost; agy and its broker run on
    await until(() => d.attaches() > before && up(g.m, g.r(id)), 'the view ended and attached again');
    expect(g.store.entry(g.pid, id)?.halted ?? null).toBeNull();
    expect(starts(root)).toEqual([ASK]);
    await g.panes.close(g.r(id));
  });

  it('agy`s -32002 while the helper cannot be asked when the view ends: not halted (no verdict without the helper)', async () => {
    const u = unlisting(client);
    u.down.on = false;
    // The list goes down the moment the adapter stops the broker after agy refused the load.
    const stopping = new Proxy(u.client, {
      get(t, p) {
        if (p === 'stop') return async (id: string) => ((u.down.on = true), t.stop(id));
        const v = Reflect.get(t, p) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
    const g = rig(memoryPermissionRecord(), undefined, { client: stopping });
    const root = newRoot();
    const id = await g.m.start({ projectId: g.pid, harness: 'agy', root, title: 'Agy work' });
    await until(() => up(g.m, g.r(id)) && sessionOf(g.m, g.r(id)) !== '', 'idle');
    const sid = sessionOf(g.m, g.r(id));
    await until(() => g.store.entry(g.pid, id)?.sessionId === sid, 'the session id in the tab memory');
    g.reconnect();
    await client.stop(id);
    unlinkSync(join(work, 'agy-sessions', `${sid}.json`));
    await g.restorer.restore(g.pid);
    await until(() => u.down.on && starts(root).length === 2 && !agyRunning(root), 'the refused load and its stop');
    await new Promise((r) => setTimeout(r, 300));
    expect(g.store.entry(g.pid, id)?.halted ?? null).toBeNull();
    u.down.on = false;
  });
});

describe('a stop that had to kill agy is told (contract point 9, AT25)', () => {
  it('a level change whose stop reached SIGKILL tells the tab once, from the helper`s stop record', async () => {
    const a = app();
    const root = newRoot();
    const { id } = await started(a, root);
    await turn(a.m, ref(id), 'deaf'); // this agy now ignores SIGTERM
    expect(await a.m.setAgyLevel(ref(id), 'skip-permissions', async (_h, r) => r)).toEqual({ ok: true });
    await until(() => up(a.m, ref(id)) && level(a.m, ref(id)) === 'skip-permissions', 'up again under the flag');
    expect((await client.listing()).stopRecords.filter((r) => r.id === id)).toHaveLength(1);
    const told = (): number => (a.m.snapshot(ref(id))?.entries ?? []).filter((e) => e.type === 'notice' && e.code === AGY_STOP_KILLED_CODE).length;
    await until(() => told() === 1, 'the notice');
    // A warning, never an info line (the stop notices also carry a `/cd`'s info notice).
    expect((a.m.snapshot(ref(id))?.entries ?? []).find((e) => e.type === 'notice' && e.code === AGY_STOP_KILLED_CODE)).toMatchObject({ level: 'warn' });
    // Another level change (this agy stops on SIGTERM): the old record is not told again.
    expect(await a.m.setAgyLevel(ref(id), 'plan', async (_h, r) => r)).toEqual({ ok: true });
    await until(() => up(a.m, ref(id)) && level(a.m, ref(id)) === 'plan', 'up again at Plan');
    await new Promise((r) => setTimeout(r, 200));
    expect(told()).toBe(0); // a new view: the notice went with the old one, and nothing new was told
    expect(notices(a.m, ref(id)).some((t) => /was killed/.test(t))).toBe(false);
    await a.m.close(ref(id));
  });
});

describe('no /cd for agy in main (docs/design/agent-pane-controls.md "Change directory")', () => {
  it('an idle agy session with a conversation is refused before consent is asked: nothing is stopped or started', async () => {
    const a = app();
    const root = newRoot();
    const { id } = await started(a, root);
    await turn(a.m, ref(id), 'hello');
    const before = (await client.list()).find((b) => b.id === id)!;
    const to = newRoot();
    let asked = 0;
    await expect(a.m.changeDirectory(ref(id), to, async (_h, r) => (asked++, r))).rejects.toThrow('This session cannot move to another directory');
    expect(asked).toBe(0);
    expect(starts(root)).toHaveLength(1);
    expect(starts(to)).toEqual([]);
    expect((await client.list()).find((b) => b.id === id)).toMatchObject({ root, pid: before.pid, startedAt: before.startedAt });
    await a.m.close(ref(id));
  });
});

describe('reattach and stop (AT14, AT25)', () => {
  it('a view that attaches while a turn runs shows it running, and its interrupt ends it; the history is kept', async () => {
    const first = app();
    const root = newRoot();
    const { id } = await started(first, root);
    await turn(first.m, ref(id), 'hello');
    expect(await first.m.send(ref(id), 'hang')).toMatchObject({ ok: true });
    await until(() => first.m.snapshot(ref(id))?.state === 'running', 'running');
    first.m.detachAll();
    const second = app();
    second.m.attach(ref(id));
    await until(() => second.m.snapshot(ref(id))?.link === 'attached' && second.m.snapshot(ref(id))?.state === 'running', 'reattached, running');
    expect(texts(second.m, ref(id))).toEqual(['user:hello', 'agy:ok hello', 'user:hang']);
    expect(await second.m.interrupt(ref(id))).toMatchObject({ ok: true });
    await until(() => up(second.m, ref(id)), 'idle after the interrupt');
    expect(calls(root, 'session/cancel').length).toBeGreaterThanOrEqual(1);
    expect(calls(root, 'session/load')).toHaveLength(0);
    await second.m.close(ref(id));
  });

  it('an approval raised before a reattach is shown to the new view and answered from it', async () => {
    const first = app();
    const root = newRoot();
    const { id } = await started(first, root);
    expect(await first.m.send(ref(id), 'ask')).toMatchObject({ ok: true });
    await until(() => (first.m.snapshot(ref(id))?.pending.length ?? 0) === 1, 'the approval card');
    first.m.detachAll();
    const second = app();
    second.m.attach(ref(id));
    await until(() => (second.m.snapshot(ref(id))?.pending.length ?? 0) === 1, 'the card in the new view');
    const card = second.m.snapshot(ref(id))!.pending[0]!;
    expect(await second.m.approve(ref(id), card.requestId, 'allow')).toMatchObject({ ok: true });
    await until(() => up(second.m, ref(id)) && second.m.snapshot(ref(id))!.pending.length === 0, 'answered, idle');
    expect(calls(root, 'answer').map((c) => c.arg)).toEqual(['allow']);
    await second.m.close(ref(id));
  });

  it('closing a tab with a prompt open cancels it before agy is stopped', async () => {
    const a = app();
    const root = newRoot();
    const { id } = await started(a, root);
    expect(await a.m.send(ref(id), 'hang')).toMatchObject({ ok: true });
    await until(() => a.m.snapshot(ref(id))?.state === 'running', 'running');
    await a.m.close(ref(id));
    await until(() => !agyRunning(root), 'agy gone');
    const methods = agyLog(root).filter((l) => l.kind === 'cmd').map((l) => l.method);
    const cancel = methods.indexOf('session/cancel');
    expect(cancel).toBeGreaterThanOrEqual(0);
    const term = methods.indexOf('SIGTERM');
    if (term >= 0) expect(term).toBeGreaterThan(cancel);
  });
});

describe('the remote path stand-in (AT17)', () => {
  it('finds agy only through the login profile; start, turn, approval, detach, reattach, reap, restore', async () => {
    // Without the profile the exec channel's PATH has no agy.
    expect(() => execFileSync('/bin/sh', ['-c', 'command -v agy'], { env: remoteEnv })).toThrow();
    writeFileSync(join(work, 'shell.log'), '');
    const first = app({ client: remoteClient });
    const root = newRoot();
    const id = await first.m.start({ projectId: 'r1', harness: 'agy', root, title: 'Remote' });
    await until(() => up(first.m, ref(id, 'r1')) && sessionOf(first.m, ref(id, 'r1')) !== '', 'idle');
    expect(readFileSync(join(work, 'shell.log'), 'utf8')).toContain('login');
    const sid = sessionOf(first.m, ref(id, 'r1'));
    await turn(first.m, ref(id, 'r1'), 'hello');
    expect(await first.m.send(ref(id, 'r1'), 'ask')).toMatchObject({ ok: true });
    await until(() => (first.m.snapshot(ref(id, 'r1'))?.pending.length ?? 0) === 1, 'the approval card');
    expect(await first.m.approve(ref(id, 'r1'), first.m.snapshot(ref(id, 'r1'))!.pending[0]!.requestId, 'deny')).toMatchObject({ ok: true });
    await until(() => up(first.m, ref(id, 'r1')), 'idle after the answer');
    expect(calls(root, 'answer').map((c) => c.arg)).toEqual(['deny']);
    await until(async () => (await remoteClient.list()).some((b) => b.id === id && b.sessionId === sid), 'the session id in the helper');
    first.m.detachAll(); // the app quits

    const second = app({ client: remoteClient });
    second.m.attach(ref(id, 'r1'));
    await until(() => up(second.m, ref(id, 'r1')) && texts(second.m, ref(id, 'r1')).includes('agy:ok hello'), 'reattached with history');
    expect(starts(root)).toHaveLength(1);
    second.m.detachAll();

    // Reaped (the broker ended idle), then restored on the next connect.
    const store = memoryResumeFacts();
    store.openTab('r1', id, { harness: 'agy', cwd: root, sessionId: sid, conversed: true, title: 'Remote' }, 'new');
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
    expect(starts(root)).toEqual([ASK, ASK]);
    expect(calls(root, 'session/load').map((c) => c.arg)).toEqual([sid]);
    expect(texts(m, ref(id, 'r1'))).toContain('agy:ok hello');
    expect(calls(root, 'session/prompt')).toHaveLength(2);
    await m.close(ref(id, 'r1'));
  });
});

describe('earlier sessions, plan limits and fork through the real helper (wave A3)', () => {
  const sameRoot = async (_h: string, r: string): Promise<string> => r;
  /** A client whose `agyFork` runs `before` first (a turn in the source meanwhile) or refuses as an older helper. */
  const forking = (c: BrokerClient, o: { before?: () => Promise<void>; refuse?: string }): BrokerClient =>
    new Proxy(c, {
      get(t, p) {
        if (p === 'agyFork') {
          return async (dir: string, sid: string) => {
            if (o.refuse) throw new Error(o.refuse);
            await o.before?.();
            return t.agyFork(dir, sid);
          };
        }
        const v = Reflect.get(t, p) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });

  it("lists the directory's agy sessions through the helper's own short `agy acp` (session/list), never a broker", async () => {
    const a = app();
    const root = newRoot();
    const other = newRoot();
    const { id, sid } = await started(a, root);
    await turn(a.m, ref(id), 'list me');
    const { id: id2 } = await started(a, other);
    const listed = await client.threads('agy', root);
    expect(listed.map((s) => s.id)).toEqual([sid]);
    expect(listed[0]).toMatchObject({ title: 'list me', updatedAt: Date.parse('2026-12-01T00:00:00Z') });
    // The one-shot is a process of its own: initialize and session/list only, and it is gone.
    const oneShot = agyLog(root).filter((l) => l.kind === 'cmd' && (l.method === 'session/list' || l.method === 'initialize'));
    expect(oneShot.map((l) => l.method)).toContain('session/list');
    expect(calls(root, 'session/new')).toHaveLength(1);
    await a.m.close(ref(id));
    await a.m.close(ref(id2));
  });

  /** The helper's harness.yaml on this "host" (`$HOME/.config/agent-cockpit/harness.yaml`, HOME is the work dir). */
  const writeHarnessYaml = (text: string): void => {
    mkdirSync(join(work, '.config', 'agent-cockpit'), { recursive: true });
    writeFileSync(join(work, '.config', 'agent-cockpit', 'harness.yaml'), text);
  };
  const usageRuns = (): number => (existsSync(join(work, 'usage.log')) ? readFileSync(join(work, 'usage.log'), 'utf8').split('\n').filter(Boolean).length : 0);
  /** Main's client factory as production has it: a new BrokerClient over the helper on every call. */
  const production = (): BrokerClient => new BrokerClient(new LocalBrokerSpawn(helper, env), hash);

  it("reads no plan limits while the host's harness.yaml names no agy limit (D2: `agy usage` never runs by default)", async () => {
    const before = usageRuns();
    const a = app({ clients: production });
    const root = newRoot();
    const { id } = await started(a, root);
    await turn(a.m, ref(id), 'hello');
    // A section for agy that names no limit, and a limit named only for Claude: still none.
    writeHarnessYaml('version: 1\nagy:\n  lines:\n    - [context-used]\nclaude:\n  lines:\n    - [five-hour-limit]\n');
    try {
      const { id: id2 } = await started(a, newRoot(), 'p2');
      await turn(a.m, ref(id2, 'p2'), 'hello');
      await new Promise((r) => setTimeout(r, 300));
      expect(usageRuns()).toBe(before);
      expect(a.m.snapshot(ref(id))?.limits ?? null).toBeNull();
      await a.m.close(ref(id2, 'p2'));
    } finally {
      rmSync(join(work, '.config'), { recursive: true, force: true });
    }
    await a.m.close(ref(id));
  });

  it("shows the plan limits of the model in use from `agy usage --json` once harness.yaml names one: one read per host for every view (the production client factory), within the 60 s bound, never a /usage prompt", async () => {
    writeHarnessYaml('version: 1\nagy:\n  lines:\n    - [five-hour-limit, weekly-limit]\n');
    try {
      const before = usageRuns();
      // ONE manager: p1 and p2 on one host, p3 on another; every client a new object (as main builds them).
      const a = app({ clients: production, hostOf: (p) => (p === 'p3' ? 'host-b' : 'host-a') });
      const root = newRoot();
      const { id } = await started(a, root);
      await until(() => a.m.snapshot(ref(id))?.limits != null, 'the plan limits');
      expect(a.m.snapshot(ref(id))?.limits).toEqual({ type: 'limits', fiveHour: { used: 25 }, sevenDay: { used: 50 } });
      const { id: id2 } = await started(a, newRoot(), 'p2');
      await until(() => a.m.snapshot(ref(id2, 'p2'))?.limits != null, 'the second view shows them');
      // A turn in each asks again: inside the bound it waits; nothing more runs now.
      await turn(a.m, ref(id), 'one');
      await turn(a.m, ref(id2, 'p2'), 'two');
      await new Promise((r) => setTimeout(r, 300));
      expect(usageRuns() - before).toBe(1);
      // The one prompt is the user's turn: the limits never went as a prompt.
      expect(calls(root, 'session/prompt')).toHaveLength(1);
      // The same manager keeps another host apart: p3's view (inside p1's bound) runs a read of its own, while p1 and
      // p2 still share theirs.
      const { id: id3 } = await started(a, newRoot(), 'p3');
      await until(() => a.m.snapshot(ref(id3, 'p3'))?.limits != null, "the other host's read");
      await turn(a.m, ref(id3, 'p3'), 'three');
      await turn(a.m, ref(id), 'four');
      await new Promise((r) => setTimeout(r, 300));
      expect(usageRuns() - before).toBe(2);
      await a.m.close(ref(id3, 'p3'));
      await a.m.close(ref(id2, 'p2'));
      await a.m.close(ref(id));
    } finally {
      rmSync(join(work, '.config'), { recursive: true, force: true });
    }
  });

  it("a harness config that cannot be read fails the read: the figures shown stay (never read as \"not wanted\")", async () => {
    writeHarnessYaml('version: 1\nagy:\n  lines:\n    - [five-hour-limit, weekly-limit]\n');
    try {
      const broken = { on: false };
      const clients = (): BrokerClient => {
        const c = production();
        return new Proxy(c, {
          get(t, p) {
            if (p === 'harnessConfig' && broken.on) return async () => Promise.reject(new Error('the helper did not answer'));
            const v = Reflect.get(t, p) as unknown;
            return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
          },
        });
      };
      const a = app({ clients, limitsMinMs: 50 });
      const { id } = await started(a, newRoot());
      await until(() => a.m.snapshot(ref(id))?.limits?.fiveHour != null, 'the plan limits');
      const runs = usageRuns();
      broken.on = true;
      await new Promise((r) => setTimeout(r, 80));
      await turn(a.m, ref(id), 'after the bound');
      await new Promise((r) => setTimeout(r, 300));
      // The read after the turn failed on the config: nothing ran and what was shown is still shown.
      expect(usageRuns()).toBe(runs);
      expect(a.m.snapshot(ref(id))?.limits).toEqual({ type: 'limits', fiveHour: { used: 25 }, sevenDay: { used: 50 } });
      await a.m.close(ref(id));
    } finally {
      rmSync(join(work, '.config'), { recursive: true, force: true });
    }
  });

  it('a fork is a new agent id that loads the fork agy made of the source, at Ask (never the source`s level); the source is untouched', async () => {
    const a = app();
    const root = newRoot();
    const { id, sid } = await started(a, root);
    expect(await a.m.setAgyLevel(ref(id), 'plan')).toMatchObject({ ok: true });
    await until(() => level(a.m, ref(id)) === 'plan', 'Plan shown');
    await turn(a.m, ref(id), 'hello');
    const authorized: string[] = [];
    const forked = await a.m.fork(ref(id), 'T (fork)', async (h, r) => {
      authorized.push(`${h} ${r}`);
      return r;
    });
    expect(authorized).toEqual([`agy ${root}`]);
    expect(forked).toMatchObject({ harness: 'agy', root });
    expect(forked.agentId).not.toBe(id);
    const fid = sessionOf(a.m, ref(forked.agentId));
    expect(fid).not.toBe(sid);
    expect(fid).toMatch(/^[0-9a-f-]{36}$/);
    // agy was asked for the fork by the helper's own process, with nothing but the session, the directory and no MCP
    // servers (never a mode); the new tab then loaded it by id, showing the source's conversation.
    expect(calls(root, 'session/fork')).toHaveLength(1);
    expect(calls(root, 'fork-params').map((c) => c.arg)).toEqual(['cwd,mcpServers,sessionId']);
    expect(calls(root, 'session/load').map((c) => c.arg)).toEqual([fid]);
    await until(() => up(a.m, ref(forked.agentId)) && texts(a.m, ref(forked.agentId)).includes('agy:ok hello'), 'the fork with its history');
    expect(level(a.m, ref(forked.agentId))).toBe('default');
    expect(a.record.inspect(forked.agentId)).toEqual({ state: 'valid', permissions: { agyLevel: 'default' } });
    expect((await client.list()).find((b) => b.id === forked.agentId)).toMatchObject({ harness: 'agy', sessionId: fid, root, live: true });
    // The source keeps its agent id, session and level.
    expect(sessionOf(a.m, ref(id))).toBe(sid);
    expect(level(a.m, ref(id))).toBe('plan');
    // Before a turn of its own, a restart loads the fork again: it is never forked again from the source.
    await a.m.stop(ref(forked.agentId));
    await until(() => a.m.snapshot(ref(forked.agentId))?.state === 'ended', 'the fork ended');
    await a.m.restart(ref(forked.agentId), sameRoot);
    await until(() => up(a.m, ref(forked.agentId)), 'the fork restarted');
    expect(sessionOf(a.m, ref(forked.agentId))).toBe(fid);
    expect(calls(root, 'session/fork')).toHaveLength(1);
    expect(calls(root, 'session/load').map((c) => c.arg)).toEqual([fid, fid]);
    // A turn of the fork goes to the fork.
    await turn(a.m, ref(forked.agentId), 'in the fork');
    expect(texts(a.m, ref(id))).not.toContain('agy:ok in the fork');
    await a.m.close(ref(forked.agentId));
    await a.m.close(ref(id));
  });

  it('an agy fork counts as conversed at once in the tab memory, and restarts while its source runs a turn (never forked again)', async () => {
    const g = rig();
    const root = newRoot();
    const { id } = await started(g, root, g.pid);
    await turn(g.m, g.r(id), 'hello');
    const forked = await g.m.fork(g.r(id), 'T (fork)', sameRoot);
    const fr = g.r(forked.agentId);
    await until(() => up(g.m, fr), 'the fork');
    // Its own session holds the conversation: remembered as conversed before any turn of its own.
    await until(() => g.store.entry(g.pid, forked.agentId)?.conversed === true, 'the fork remembered as conversed');
    // A restart while the source is busy: an agy fork is never forked again, so the busy source does not refuse it.
    void g.m.send(g.r(id), 'hang');
    await until(() => g.m.snapshot(g.r(id))?.state === 'running', 'the source running');
    await g.m.stop(fr);
    await until(() => g.m.snapshot(fr)?.state === 'ended', 'the fork ended');
    await g.m.restart(fr, sameRoot);
    await until(() => up(g.m, fr), 'the fork restarted');
    expect(calls(root, 'session/fork')).toHaveLength(1);
    await g.m.interrupt(g.r(id));
    await g.m.close(fr);
    await g.m.close(g.r(id));
  });

  it('a source at Skip permissions forks at Ask, without the flag (D1: never carried over)', async () => {
    const a = app({ prefs: SKIP_PREFS });
    const root = newRoot();
    const { id } = await started(a, root);
    await turn(a.m, ref(id), 'hello');
    const forked = await a.m.fork(ref(id), 'T (fork)', sameRoot);
    await until(() => up(a.m, ref(forked.agentId)), 'the fork');
    expect(level(a.m, ref(id))).toBe('skip-permissions');
    expect(level(a.m, ref(forked.agentId))).toBe('default');
    expect((await client.list()).find((b) => b.id === forked.agentId)?.allowBypass ?? false).toBe(false);
    expect(starts(root).at(-1)).toEqual(ASK);
    expect(a.record.inspect(forked.agentId)).toEqual({ state: 'valid', permissions: { agyLevel: 'default' } });
    await a.m.close(ref(forked.agentId));
    await a.m.close(ref(id));
  });

  it('is refused before agy is asked: no conversation yet, a running turn, another directory', async () => {
    const a = app();
    const root = newRoot();
    const { id } = await started(a, root);
    await expect(a.m.fork(ref(id), 'T (fork)', sameRoot)).rejects.toThrow(/no conversation/);
    await turn(a.m, ref(id), 'hello');
    await expect(a.m.fork(ref(id), 'T (fork)', async () => `${root}-elsewhere`)).rejects.toThrow(/resolves to another path/);
    void a.m.send(ref(id), 'hang');
    await until(() => a.m.snapshot(ref(id))?.state === 'running', 'the turn running');
    await expect(a.m.fork(ref(id), 'T (fork)', sameRoot)).rejects.toThrow(/a turn is running/);
    expect(calls(root, 'session/fork')).toHaveLength(0);
    await a.m.interrupt(ref(id));
    await a.m.close(ref(id));
  });

  it('a turn that ran in the source while agy made the fork: refused, and no tab is started', async () => {
    // ONE manager per broker (a broker serves one client at a time): the turn meanwhile goes through the same manager,
    // from inside the helper fork, and has ended by the time agy answers, so only the conversation mark tells.
    const root = newRoot();
    let a!: App;
    let id = '';
    a = app({ client: forking(client, { before: () => turn(a.m, ref(id), 'meanwhile') }) });
    ({ id } = await started(a, root));
    await turn(a.m, ref(id), 'hello');
    const before = (await client.list()).map((b) => b.id);
    await expect(a.m.fork(ref(id), 'T (fork)', sameRoot)).rejects.toThrow(/a turn ran in the session while it was being forked/);
    expect(calls(root, 'session/fork')).toHaveLength(1);
    expect((await client.list()).map((b) => b.id)).toEqual(before);
    expect(up(a.m, ref(id))).toBe(true);
    await a.m.close(ref(id));
  });

  it('a fork agy cannot load leaves no tab and nothing recorded', async () => {
    const a = app();
    const root = newRoot();
    const { id, sid } = await started(a, root);
    await turn(a.m, ref(id), 'hello');
    writeFileSync(join(root, 'break-fork'), '');
    const before = (await client.list()).map((b) => b.id);
    const err = (await a.m.fork(ref(id), 'T (fork)', sameRoot).catch((e: unknown) => e)) as Error & { agentId: string };
    expect(err.name).toBe('ForkFailed');
    expect(err.message).toMatch(/^Could not fork the session: /);
    await until(async () => (await client.list()).every((b) => before.includes(b.id)), 'the failed fork to be stopped');
    expect(a.record.inspect(err.agentId).state).toBe('none');
    expect(a.m.snapshot(ref(err.agentId))).toBeNull();
    expect(sessionOf(a.m, ref(id))).toBe(sid);
    expect(calls(root, 'session/new')).toHaveLength(1);
    await a.m.close(ref(id));
  });

  it('a helper older than agy forks: its message, and nothing is started', async () => {
    const root = newRoot();
    const a = app({ client: forking(client, { refuse: "This host's helper is older than this app and cannot fork an Antigravity session. Reconnect the project to update it." }) });
    const { id } = await started(a, root);
    await turn(a.m, ref(id), 'hello');
    const before = (await client.list()).map((b) => b.id);
    await expect(a.m.fork(ref(id), 'T (fork)', sameRoot)).rejects.toThrow(/cannot fork an Antigravity session/);
    expect((await client.list()).map((b) => b.id)).toEqual(before);
    expect(calls(root, 'session/fork')).toHaveLength(0);
    await a.m.close(ref(id));
  });
});


describe('a Skip permissions restart is refused while anything would be cut, with what blocks it (AT13)', () => {
  /** Records every write, and whether any agy of `root` was running then. */
  const watched = (): { record: PermissionRecord; writes: string[] } => {
    const base = memoryPermissionRecord();
    const writes: string[] = [];
    return { record: { ...base, set: (id, p) => (writes.push(String(p.agyLevel)), base.set(id, p)) }, writes };
  };

  it('agy asking for an approval: refused before consent, nothing stopped or written; once answered it restarts', async () => {
    const { record, writes } = watched();
    const a = app({ record });
    const root = newRoot();
    const { id } = await started(a, root);
    writes.length = 0;
    expect(await a.m.send(ref(id), 'ask')).toMatchObject({ ok: true });
    await until(() => (a.m.snapshot(ref(id))?.pending.length ?? 0) === 1, 'the approval card');
    expect(a.m.snapshot(ref(id))?.state).toBe('waiting');
    const asked: string[] = [];
    await expect(a.m.setAgyLevel(ref(id), 'skip-permissions', async (_h, r) => (asked.push(r), r))).rejects.toThrow(
      'Switching to Skip permissions restarts agy on this session: answer or stop the pending request first.',
    );
    expect(asked).toEqual([]);
    expect(starts(root)).toEqual([ASK]);
    expect(writes).toEqual([]);
    expect(calls(root, 'session/cancel')).toHaveLength(0);
    // The request is still there to answer, and once it is, the restart goes.
    const card = a.m.snapshot(ref(id))!.pending[0]!;
    expect(await a.m.approve(ref(id), card.requestId, 'deny')).toMatchObject({ ok: true });
    await until(() => up(a.m, ref(id)) && a.m.snapshot(ref(id))!.pending.length === 0, 'answered, idle');
    expect(await a.m.setAgyLevel(ref(id), 'skip-permissions', async (_h, r) => r)).toEqual({ ok: true });
    await until(() => up(a.m, ref(id)) && level(a.m, ref(id)) === 'skip-permissions', 'up again under the flag');
    expect(starts(root)).toEqual([ASK, SKIP]);
    await a.m.close(ref(id));
  });

  it("a view still starting (its picker already shown): refused, nothing restarted; idle once agy's start ends", async () => {
    const a = app();
    const root = newRoot();
    let at: Ref | null = null;
    const tried: Array<Promise<string>> = [];
    a.m.setListener((push) => {
      if (!at || !('event' in push) || tried.length > 0) return;
      const s = a.m.snapshot(at);
      if (s?.state === 'starting' && s.settings.some((x) => x.id === 'agyLevel')) {
        tried.push(a.m.setAgyLevel(at, 'skip-permissions', async (_h, r) => r).then(() => 'restarted', (e: Error) => e.message));
      }
    });
    const id = await a.m.start({ projectId: 'p1', harness: 'agy', root, title: 'T' });
    at = ref(id);
    await until(() => up(a.m, ref(id)), 'idle');
    // The start resolves the agent id before its view attaches; a reattach shows the same window.
    if (tried.length === 0) {
      a.m.detachAll();
      a.m.attach(ref(id));
      await until(() => up(a.m, ref(id)), 'idle again');
    }
    expect(tried).toHaveLength(1);
    expect(await tried[0]).toBe('Switching to Skip permissions restarts agy on this session: wait until agy has finished starting.');
    expect(starts(root)).toEqual([ASK]);
    await a.m.close(ref(id));
  });

  it('a turn that starts while consent is checked: refused right before the stop, nothing stopped or written', async () => {
    const { record, writes } = watched();
    const a = app({ record });
    const root = newRoot();
    const { id } = await started(a, root);
    writes.length = 0;
    const meanwhile = async (_h: string, r: string): Promise<string> => {
      expect(await a.m.send(ref(id), 'hang')).toMatchObject({ ok: true });
      await until(() => a.m.snapshot(ref(id))?.state === 'running', 'running');
      return r;
    };
    await expect(a.m.setAgyLevel(ref(id), 'skip-permissions', meanwhile)).rejects.toThrow(
      'Switching to Skip permissions restarts agy on this session: wait for the turn to end, or interrupt it.',
    );
    expect(starts(root)).toEqual([ASK]);
    expect(writes).toEqual([]);
    expect(agyRunning(root)).toBe(true);
    expect(a.m.snapshot(ref(id))?.state).toBe('running');
    expect(await a.m.interrupt(ref(id))).toMatchObject({ ok: true });
    await until(() => up(a.m, ref(id)), 'idle after the cancel');
    await a.m.close(ref(id));
  });

  it('leaving Skip permissions during a turn: refused with its own words', async () => {
    const a = app({ prefs: SKIP_PREFS });
    const root = newRoot();
    const { id } = await started(a, root);
    expect(level(a.m, ref(id))).toBe('skip-permissions');
    expect(await a.m.send(ref(id), 'hang')).toMatchObject({ ok: true });
    await until(() => a.m.snapshot(ref(id))?.state === 'running', 'running');
    await expect(a.m.setAgyLevel(ref(id), 'plan', async (_h, r) => r)).rejects.toThrow(
      'Leaving Skip permissions restarts agy on this session: wait for the turn to end, or interrupt it.',
    );
    expect(starts(root)).toEqual([SKIP]);
    expect(await a.m.interrupt(ref(id))).toMatchObject({ ok: true });
    await until(() => up(a.m, ref(id)), 'idle after the cancel');
    await a.m.close(ref(id));
  });
});
