// @vitest-environment node
/**
 * Grok Build sessions through the app's session manager over a REAL helper broker (its ACP proxy) and a stand-in
 * `grok` (a node script on a test-only PATH: no real grok, no model, no account, no quota). Covers
 * docs/proposals/_active_grok-harness.md GT16, GT17, GT19, GT20, GT24, GT28 and GT29 end to end, and what P4 added
 * to the one-writer rule: a terminal tab that holds a session, an earlier-session pick grok does not list, and the
 * stop record of a session the helper ended with background work running.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AGENT_CONSENT_REQUIRED } from '@shared/agent/types';
import { ASK_PERMISSIONS, type AgentPermissions } from '@shared/agent/permissions';
import { restartCommandBlockedText } from '@shared/agent/restartGate';
import { BrokerClient, LocalBrokerSpawn, STOP_REASON_BACKGROUND_BOUND, type AttachHandlers, type BrokerStopRecord } from './host/broker';
import { buildHelper, installFake, removeBrokerState, remoteStandIn, stopBrokers, until } from './testing/brokerRig';
import { GrokAdapter, GROK_SESSION_GONE_MESSAGE } from './host/grok/adapter';
import { memoryAgyChoices } from './host/agy/choices';
import { GROK_HELD_OTHER_ROOT, GROK_LIST_FAILED, GROK_NOT_LISTED } from './host/grok/singleWriter';
import {
  BrokerAgentManager,
  GROK_BOUND_CODE,
  GROK_HELD_ELSEWHERE_TAB,
  GROK_HELPER_TOO_OLD,
  GROK_IN_TERMINAL,
  GROK_SESSIONS_UNREADABLE,
  GROK_TERMINALS_UNREADABLE,
  HELD_ELSEWHERE,
} from './brokerManager';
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
/** Every line a manager of this file logged (`deps.warn`): GT29 reads them all at the end. */
const warns: string[] = [];

/** A prompt text no log line, notice or warning may ever hold (GT29). */
const SECRET = 'placeholder-prompt-text-7f3a';
/** What the stand-in grok names as its host and directory in `initialize` (GT29: never logged). */
const FAKE_HOSTNAME = 'placeholder-host-5c1d';

/**
 * The stand-in grok (`grok agent stdio`), from the shapes P0 and P1 recorded (grok 2.0.31) with
 * placeholder content. It logs its argv, pid and Ask variable, and every method it reads with the names of its
 * params, to `grok.log` in its working directory. A session is kept under `$HOME/fake-grok-sessions/<id>.json` with
 * its directory beside it; `session/list` lists the kept sessions of the asked directory. `session/load` replays a
 * kept session, refuses an id it does not have with -32002, and refuses one another LIVE stand-in process holds with
 * grok's own `held_by_other_process` (a lock file naming the holder's pid). A prompt `hang` waits for
 * `session/cancel`; `ask` raises a permission request for a shell command and ends once it is answered (or
 * cancelled); `sub` keeps a subagent in the session's history, whose command was cut short and another that finished,
 * which a load replays as grok 2.0.31 did on a remote host: the spawn (its finish, cancelled, in \`_meta\`) inside the
 * replay, the child session's calls, marked \`_meta.isReplay\`, only after the load's answer. Any other prompt is answered
 * `ok <text>`. SIGTERM is logged.
 */
const FAKE_GROK = `#!${process.execPath}
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const args = process.argv.slice(2);
if (args.join(' ') === '--version') {
  console.log('grok 2.0.31 [unified]');
  process.exit(0);
}
if (args.join(' ') === 'whoami --format json') {
  console.log(JSON.stringify({ isAuthenticated: fs.existsSync(path.join(process.env.GROK_HOME, 'account-fixture')) }));
  process.exit(0);
}
const cwd = process.cwd();
const me = process.pid;
const log = (o) => fs.appendFileSync(path.join(cwd, 'grok.log'), JSON.stringify({ pid: me, ...o }) + '\\n');
log({ kind: 'start', argv: args, scoped: !!process.env.GROK_HOME, ask: process.env.GROK_AUTO_PERMISSION_MODE === undefined ? null : process.env.GROK_AUTO_PERMISSION_MODE });
const store = path.join(process.env.HOME, 'fake-grok-sessions');
fs.mkdirSync(store, { recursive: true });
const out = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
let model = 'model-one';
const config = () => [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: [{ value: 'model-one', name: 'Model One' }, { value: 'model-two', name: 'Model Two' }] }];
let mode = 'default';
const body = () => ({
  modes: { currentModeId: mode, availableModes: [{ id: 'default', name: 'Agent' }, { id: 'plan', name: 'Plan' }, { id: 'ask', name: 'Ask' }] },
  models: { currentModelId: model, availableModels: [] },
  configOptions: config(),
});
let sid = null;
let messages = [];
const file = (id, ext) => path.join(store, id + ext);
const save = () => fs.writeFileSync(file(sid, '.json'), JSON.stringify(messages));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const heldByOther = (id) => {
  try {
    const pid = Number(fs.readFileSync(file(id, '.lock'), 'utf8'));
    return pid !== me && alive(pid);
  } catch { return false; }
};
const hold = () => fs.writeFileSync(file(sid, '.lock'), String(me));
const update = (u) => out({ method: 'session/update', params: { sessionId: sid, update: u } });
const note = (u) => out({ method: '_x.ai/session_notification', params: { sessionId: sid, update: u } });
const queue = (running) => out({ method: '_x.ai/queue/changed', params: { sessionId: sid, entries: [], runningPromptId: running, runningKind: running ? 'prompt' : null } });
const endTurn = (id, stopReason) => {
  note({ sessionUpdate: 'turn_completed', prompt_id: 'client-' + id, stop_reason: stopReason });
  queue(null);
  out({ id, result: { stopReason } });
};
const parked = [];
let asking = null;
let step = 0;
process.on('SIGTERM', () => { log({ kind: 'cmd', method: 'SIGTERM' }); process.exit(0); });
require('readline').createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  const p = m.params || {};
  log({
    kind: 'cmd',
    method: m.method === undefined ? null : m.method,
    keys: Object.keys(p).sort().join(','),
    ...(m.method === 'session/set_mode' ? { arg: p.modeId } : m.method === 'session/load' ? { arg: p.sessionId } : m.method === 'session/set_config_option' ? { arg: p.configId + '=' + p.value } : m.method === 'session/cancel' ? { arg: JSON.stringify(p._meta) } : {}),
  });
  switch (m.method) {
    case 'initialize':
      return out({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: false, audio: false, embeddedContext: true }, sessionCapabilities: { list: {} } }, _meta: { agentVersion: '2.0.31', hostname: '${FAKE_HOSTNAME}', currentWorkingDirectory: cwd } } });
    case 'session/new':
      sid = crypto.randomUUID();
      messages = [];
      save();
      fs.writeFileSync(file(sid, '.cwd'), p.cwd);
      hold();
      return out({ id: m.id, result: { sessionId: sid, ...body() } });
    case 'session/list': {
      const sessions = fs.readdirSync(store).filter((f) => f.endsWith('.cwd')).map((f) => f.slice(0, -4))
        .filter((id) => fs.existsSync(file(id, '.json')) && fs.readFileSync(file(id, '.cwd'), 'utf8') === p.cwd)
        .map((id) => ({ sessionId: id, cwd: p.cwd, title: 'a kept session', updatedAt: '2026-12-01T00:00:00Z' }));
      return out({ id: m.id, result: { sessions } });
    }
    case 'session/load': {
      if (!fs.existsSync(file(p.sessionId, '.json'))) return out({ id: m.id, error: { code: -32002, message: 'Resource not found' } });
      if (heldByOther(p.sessionId)) return out({ id: m.id, error: { code: -32600, message: 'Invalid request', data: { code: 'held_by_other_process', heldBy: 'other_window', message: 'open elsewhere' } } });
      sid = p.sessionId;
      hold();
      messages = JSON.parse(fs.readFileSync(file(sid, '.json'), 'utf8'));
      const subs = [];
      for (const x of messages) {
        if (x.role === 'sub') {
          const finish = { sessionId: sid, update: { sessionUpdate: 'subagent_finished', subagent_id: x.child, child_session_id: x.child, status: 'cancelled' }, _meta: { isReplay: true } };
          out({ method: '_x.ai/session/update', params: { sessionId: sid, update: { sessionUpdate: 'subagent_spawned', subagent_id: x.child, parent_session_id: sid, child_session_id: x.child, description: 'run a job' }, _meta: { 'x.ai/replaySubagentFinish': finish, isReplay: true } } });
          subs.push(x.child);
          continue;
        }
        update({ sessionUpdate: x.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk', content: { type: 'text', text: x.text } });
      }
      out({ id: m.id, result: body() });
      const child = (c, u) => out({ method: 'session/update', params: { sessionId: c, update: u, _meta: { isReplay: true } } });
      const xai = { 'x.ai/tool': { version: 1, name: 'run_terminal_command', kind: 'execute', namespace: 'grok_build', read_only: false } };
      for (const c of subs) {
        child(c, { sessionUpdate: 'tool_call', toolCallId: 'kc-1', title: 'Execute \`sh job.sh\`', kind: 'execute', rawInput: { command: 'sh job.sh' }, _meta: xai });
        child(c, { sessionUpdate: 'tool_call_update', toolCallId: 'kc-1', status: 'failed' });
        child(c, { sessionUpdate: 'tool_call', toolCallId: 'kc-2', title: 'Execute \`sh done.sh\`', kind: 'execute', rawInput: { command: 'sh done.sh' }, _meta: xai });
        child(c, { sessionUpdate: 'tool_call_update', toolCallId: 'kc-2', status: 'completed' });
      }
      return;
    }
    case 'session/set_mode':
      mode = p.modeId;
      update({ sessionUpdate: 'current_mode_update', currentModeId: mode });
      return out({ id: m.id, result: {} });
    case 'session/set_config_option':
      model = p.value;
      update({ sessionUpdate: 'config_option_update', configOptions: config() });
      return out({ id: m.id, result: { configOptions: config() } });
    case 'session/prompt': {
      const text = p.prompt[0].text;
      messages.push({ role: 'user', text });
      save();
      queue('client-' + m.id);
      if (text === 'hang') return void parked.push(m.id);
      if (text === 'sub') messages.push({ role: 'sub', child: crypto.randomUUID() });
      if (text === 'bg') out({ method: '_x.ai/task_backgrounded', params: { sessionId: sid, update: { sessionUpdate: 'task_backgrounded', task_id: 'task\\nbg', command: 'sleep 9' } } });
      if (text === 'ask') {
        const call = { toolCallId: 'tc-1', title: 'echo placeholder', kind: 'execute', rawInput: { command: 'echo placeholder' }, _meta: { 'x.ai/tool': { name: 'run_terminal_command', kind: 'shell', namespace: 'grok_build', read_only: false } } };
        update({ sessionUpdate: 'tool_call', ...call, status: 'pending' });
        asking = m.id;
        return out({ id: 'perm-1', method: 'session/request_permission', params: { sessionId: sid, toolCall: call, options: [{ optionId: 'always-allow', name: 'always allow', kind: 'allow_always' }, { optionId: 'allow-once', name: 'allow once', kind: 'allow_once' }, { optionId: 'reject-once', name: 'reject once', kind: 'reject_once' }, { optionId: 'reject-always', name: 'reject always', kind: 'reject_always' }], _meta: { approvalId: 'approval-1' } } });
      }
      step += 1;
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok ' + text } });
      messages.push({ role: 'agent', text: 'ok ' + text });
      save();
      return endTurn(m.id, 'end_turn');
    }
    case 'session/cancel':
      while (parked.length) endTurn(parked.shift(), 'cancelled');
      if (asking !== null) endTurn(asking, 'cancelled');
      asking = null;
      return;
    case '_x.ai/task/list':
      return out({ id: m.id, result: { result: { tasks: [] } } });
    case '_x.ai/subagent/list_running':
      return out({ id: m.id, result: { result: { subagents: [] } } });
    case '_x.ai/session/background_work/kill':
      return out({ id: m.id, result: { killedCount: 0, stopped: {} } });
    case '_x.ai/task/kill':
      out({ id: m.id, result: { result: {} } });
      return out({ method: '_x.ai/task_completed', params: { sessionId: sid, update: { sessionUpdate: 'task_completed', task_snapshot: { task_id: p.taskId, exit_code: 0 } } } });
    case '_x.ai/interject':
      return out({ id: m.id, result: { result: { status: 'queued' } } });
    case '_x.ai/interject/withdraw':
      out({ id: m.id, result: { result: { status: 'withdrawing' } } });
      return out({ method: '_x.ai/session/steer_settled', params: { sessionId: sid, interjectionId: p.interjectionId, state: 'cancelled' } });
    case undefined:
      // The answer to the permission request: the command runs (allowed) or not, and the prompt ends.
      if (m.id === 'perm-1' && asking !== null) {
        const outcome = m.result && m.result.outcome;
        log({ kind: 'cmd', method: 'answer', arg: outcome && outcome.optionId ? outcome.optionId : outcome && outcome.outcome });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: outcome && outcome.optionId === 'allow-once' ? 'completed' : 'failed' });
        const id = asking;
        asking = null;
        endTurn(id, 'end_turn');
      }
      return;
    default:
      if (m.id !== undefined && m.method) out({ id: m.id, error: { code: -32601, message: 'Method not found' } });
  }
});
`;

beforeAll(() => {
  vi.setConfig({ testTimeout: 40_000 });
  work = realpathSync(mkdtempSync(join(tmpdir(), 'cgrok-')));
  const bin = join(work, 'bin');
  mkdirSync(bin);
  helper = join(bin, 'helper');
  buildHelper(helper);
  const grokBin = join(work, 'grokbin');
  mkdirSync(grokBin);
  installFake(grokBin, 'grok', FAKE_GROK);
  // The user's own values of grok's variables: the helper removes them and sets its own (GT20).
  env = { PATH: `${grokBin}:${bin}:/usr/bin:/bin`, HOME: work, GROK_AUTO_PERMISSION_MODE: 'true' };
  hash = randomBytes(32).toString('hex');
  client = new BrokerClient(new LocalBrokerSpawn(helper, env), hash);

  // The remote stand-in: a remote exec channel's command line on this machine; its login profile puts grok on PATH.
  ({ remoteEnv, remoteClient } = remoteStandIn(work, helper, hash, grokBin));
});

afterAll(async () => {
  for (const m of managers) m.detachAll();
  await stopBrokers(client);
  removeBrokerState(hash);
  rmSync(work, { recursive: true, force: true });
});

type Terminals = (projectId: string, hostId: string) => Promise<Array<{ harness: string; sessionId: string }>>;
interface App {
  m: BrokerAgentManager;
  record: PermissionRecord;
}
function app(
  over: {
    record?: PermissionRecord;
    client?: BrokerClient;
    memory?: SessionRestorer;
    prefs?: AgentPermissions;
    windows?: { owner(hostId: string, agentId: string): string | null };
    terminals?: Terminals;
  } = {},
): App {
  const record = over.record ?? memoryPermissionRecord();
  const c = over.client ?? client;
  const choices = memoryAgyChoices();
  const m = new BrokerAgentManager({
    permissionRecord: record,
    profileHash: () => hash,
    client: () => c,
    startClient: async () => c,
    adapter: () => new GrokAdapter({ choices }),
    permissions: () => over.prefs ?? ASK_PERMISSIONS,
    ...(over.memory ? { memory: over.memory } : {}),
    ...(over.windows ? { windows: over.windows } : {}),
    ...(over.terminals ? { grokTerminals: over.terminals } : {}),
    warn: (text) => warns.push(text),
    retryMs: 20,
    slowRetryMs: 50,
  });
  managers.push(m);
  return { m, record };
}

/** The loosest value every other harness can store: none of it may reach a grok start. */
const LOOSE_PREFS: AgentPermissions = {
  claude: { permissionMode: 'bypassPermissions' },
  codex: { approvalPolicy: 'never', sandbox: 'danger-full-access' },
  agy: { agyLevel: 'skip-permissions' },
};

/** A client whose listing cannot be read while `down` is set. */
const unlisting = (c: BrokerClient): { client: BrokerClient; down: { on: boolean } } => {
  const down = { on: true };
  const proxy = new Proxy(c, {
    get(t, p) {
      if ((p === 'list' || p === 'listing') && down.on) return async () => Promise.reject(new Error('helper unreachable'));
      const v = Reflect.get(t, p) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
  return { client: proxy, down };
};

/**
 * A client the test can bend: drop its view channels (the helper channel lost) while the broker and grok run on,
 * make `start` fail with a helper refusal, make grok's own session list unreadable, count the reads of that list,
 * and add stop records to what the helper lists.
 */
const bendable = (c: BrokerClient) => {
  const open: Array<() => void> = [];
  const state = { refuseStart: null as string | null, threadsDown: false, threadReads: 0, stopRecords: [] as BrokerStopRecord[] };
  const proxy = new Proxy(c, {
    get(t, p) {
      if (p === 'start' && state.refuseStart !== null) return async () => Promise.reject(new Error(state.refuseStart!));
      if (p === 'threads') {
        return async (...a: Parameters<BrokerClient['threads']>) => {
          state.threadReads += 1;
          if (state.threadsDown) throw new Error('agent-threads: timed out');
          return t.threads(...a);
        };
      }
      if (p === 'listing') {
        return async () => {
          const l = await t.listing();
          return { ...l, stopRecords: [...l.stopRecords, ...state.stopRecords] };
        };
      }
      if (p === 'attach') {
        return async (id: string, from: number, h: AttachHandlers) => {
          let dead = false;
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
  return { client: proxy, drop: () => open.splice(0).forEach((d) => d()), state };
};

let n = 0;
const newRoot = (): string => {
  const d = join(work, `s${++n}`);
  mkdirSync(d);
  return d;
};
interface LogLine {
  pid: number;
  kind: 'start' | 'cmd';
  argv?: string[];
  scoped?: boolean;
  ask?: string | null;
  method?: string | null;
  keys?: string;
  arg?: string;
}
const grokLog = (root: string): LogLine[] => {
  try {
    return readFileSync(join(root, 'grok.log'), 'utf8')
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
const calls = (root: string, method: string): LogLine[] => grokLog(root).filter((l) => l.kind === 'cmd' && l.method === method);
/**
 * The grok processes that opened a session in this directory (a `session/new` or `session/load`), in start order:
 * the helper's own short run for the earlier-sessions list sends neither, so it is not one of them.
 */
const sessionPids = (root: string): number[] => {
  const opened = new Set(grokLog(root).filter((l) => l.method === 'session/new' || l.method === 'session/load').map((l) => l.pid));
  return grokLog(root).filter((l) => l.kind === 'start' && opened.has(l.pid)).map((l) => l.pid);
};
const startLines = (root: string): LogLine[] => grokLog(root).filter((l) => l.kind === 'start');
const grokRunning = (root: string): boolean => sessionPids(root).some(alive);
const ARGV = ['agent', 'stdio'];
const ref = (agentId: string, projectId = 'p1') => ({ projectId, agentId });
type Ref = ReturnType<typeof ref>;
const up = (m: BrokerAgentManager, r: Ref): boolean => m.snapshot(r)?.link === 'attached' && m.snapshot(r)?.state === 'idle';
const level = (m: BrokerAgentManager, r: Ref): string | undefined => m.snapshot(r)?.settings.find((s) => s.id === 'grokLevel')?.current;
const notices = (m: BrokerAgentManager, r: Ref): string[] => (m.snapshot(r)?.entries ?? []).flatMap((e) => (e.type === 'notice' ? [e.text] : []));
const errors = (m: BrokerAgentManager, r: Ref): string[] => (m.snapshot(r)?.entries ?? []).flatMap((e) => (e.type === 'error' ? [e.message] : []));
const texts = (m: BrokerAgentManager, r: Ref): string[] =>
  (m.snapshot(r)?.entries ?? []).flatMap((e) => (e.type === 'user' ? [`user:${e.text}`] : e.type === 'item' && e.item.kind === 'message' ? [`grok:${e.item.output ?? ''}`] : []));
const sessionOf = (m: BrokerAgentManager, r: Ref): string => m.snapshot(r)?.session?.sessionId ?? '';
const turn = async (m: BrokerAgentManager, r: Ref, text: string): Promise<void> => {
  expect(await m.send(r, text)).toMatchObject({ ok: true });
  await until(() => up(m, r) && texts(m, r).includes(`grok:ok ${text}`), `the turn "${text}"`);
};
const holders = async (sid: string, c: BrokerClient = client): Promise<string[]> =>
  (await c.list()).filter((b) => b.sessionId === sid && b.live && !b.exited).map((b) => b.id);
/** A new session, up and idle, with grok's own session id recorded in the helper. */
const started = async (a: App, root: string, projectId = 'p1'): Promise<{ id: string; sid: string }> => {
  const id = await a.m.start({ projectId, harness: 'grok', root, title: 'T' });
  await until(() => up(a.m, ref(id, projectId)) && sessionOf(a.m, ref(id, projectId)) !== '', 'an idle attached session');
  const sid = sessionOf(a.m, ref(id, projectId));
  await until(async () => (await client.list()).some((b) => b.id === id && b.sessionId === sid), 'the session id in the helper');
  return { id, sid };
};
/** A session with a turn whose tab was closed: no broker holds it, grok still has it. */
const closed = async (): Promise<{ root: string; sid: string }> => {
  const a = app();
  const root = newRoot();
  const { id, sid } = await started(a, root);
  await turn(a.m, ref(id), 'hello');
  await a.m.close(ref(id));
  await until(async () => (await holders(sid)).length === 0 && !grokRunning(root), 'no holder');
  return { root, sid };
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
const rig = (over: { record?: PermissionRecord; prefs?: AgentPermissions; client?: BrokerClient; terminals?: Terminals } = {}): Rig => {
  const pid = `grok-mem${++rigs}`;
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
  const a = app({ ...over, memory: restorer });
  m = a.m;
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
  return { m, record: a.record, store, restorer, panes, consent, pid, r: (agentId) => ({ projectId: pid, agentId }), reconnect };
};
/** A remembered session whose broker went away without its tab being closed (idle reap, host restart). */
const lost = async (g: Rig): Promise<{ id: string; root: string; sid: string }> => {
  const root = newRoot();
  const id = await g.m.start({ projectId: g.pid, harness: 'grok', root, title: 'Grok work' });
  await until(() => up(g.m, g.r(id)) && sessionOf(g.m, g.r(id)) !== '', 'idle');
  const sid = sessionOf(g.m, g.r(id));
  await until(() => g.store.entry(g.pid, id)?.sessionId === sid, 'the session id in the tab memory');
  await turn(g.m, g.r(id), 'hello');
  g.reconnect();
  await client.stop(id);
  await until(() => !grokRunning(root), 'grok gone');
  return { id, root, sid };
};

describe('a new grok session (GT20)', () => {
  it('starts grok in the directory at Ask (the environment variable), whatever any harness stores as its default; records it; a turn runs', async () => {
    const a = app({ prefs: LOOSE_PREFS });
    const root = newRoot();
    const { id, sid } = await started(a, root);
    // The whole argument list is the fixed one, and Ask is the process's environment: the user's own value is gone.
    expect(startLines(root).map((l) => [l.argv, l.ask])).toEqual([[ARGV, 'false']]);
    expect(level(a.m, ref(id))).toBe('ask');
    expect(a.record.inspect(id)).toEqual({ state: 'valid', permissions: { grokLevel: 'ask' } });
    // A new session is made by grok (`session/new`), never loaded, and the helper lists the id grok gave it.
    expect(calls(root, 'session/new').map((c) => c.keys)).toEqual(['cwd,mcpServers']);
    expect(calls(root, 'session/load')).toHaveLength(0);
    expect(await holders(sid)).toEqual([id]);
    await turn(a.m, ref(id), 'hello');
    expect(texts(a.m, ref(id))).toEqual(['user:hello', 'grok:ok hello']);
    await a.m.close(ref(id));
    await until(() => !grokRunning(root), 'grok gone');
  });

  it('a restart with no record, and one whose record holds another harness`s level or cannot be read, starts at Ask (GT20)', async () => {
    for (const entry of [undefined, { agyLevel: 'skip-permissions' as const }, { permissionMode: 'bypassPermissions' as const }, 'unreadable' as const]) {
      const base = memoryPermissionRecord();
      const record: PermissionRecord =
        entry === 'unreadable' ? { ...base, get: () => undefined, inspect: () => ({ state: 'unreadable' as const }), set: () => undefined, delete: () => undefined } : base;
      const a = app({ record, prefs: LOOSE_PREFS });
      const root = newRoot();
      const { id, sid } = await started(a, root);
      await turn(a.m, ref(id), 'hello');
      if (entry === undefined) base.delete(id);
      else if (entry !== 'unreadable') base.set(id, entry);
      await a.m.stop(ref(id));
      await until(() => a.m.snapshot(ref(id))?.state === 'ended' && !grokRunning(root), 'ended');
      await a.m.restart(ref(id));
      await until(() => up(a.m, ref(id)) && texts(a.m, ref(id)).includes('grok:ok hello'), 'restarted with its history');
      // A second process, at Ask again, that loaded the same session and was sent no prompt.
      expect(startLines(root).map((l) => [l.argv, l.ask])).toEqual([[ARGV, 'false'], [ARGV, 'false']]);
      expect(calls(root, 'session/load').map((c) => c.arg)).toEqual([sid]);
      expect(calls(root, 'session/prompt')).toHaveLength(1);
      expect(level(a.m, ref(id))).toBe('ask');
      // Another harness's entry is never rewritten as grok's by the restart, and never read as a grok level.
      if (entry !== undefined && entry !== 'unreadable') expect(base.inspect(id)).toEqual({ state: 'valid', permissions: entry });
      await a.m.close(ref(id));
      await until(() => !grokRunning(root), 'grok gone');
    }
  });

  it('a conversation mode is grok`s own set_mode: no restart, and never the level', async () => {
    const a = app();
    const root = newRoot();
    const { id } = await started(a, root);
    expect(await a.m.setSetting(ref(id), 'grokMode', 'plan')).toMatchObject({ ok: true });
    await until(() => a.m.snapshot(ref(id))?.settings.find((s) => s.id === 'grokMode')?.current === 'plan', 'Plan shown');
    expect(calls(root, 'session/set_mode').map((c) => c.arg)).toEqual(['plan']);
    expect(sessionPids(root)).toHaveLength(1);
    expect(level(a.m, ref(id))).toBe('ask');
    expect(a.record.inspect(id)).toEqual({ state: 'valid', permissions: { grokLevel: 'ask' } });
    // A level grok is not offered is refused, and nothing is written for it.
    expect(await a.m.setSetting(ref(id), 'grokLevel', 'always-approve')).toMatchObject({ ok: false });
    expect(a.record.inspect(id)).toEqual({ state: 'valid', permissions: { grokLevel: 'ask' } });
    await a.m.close(ref(id));
  });

  it('a helper older than grok: the start says to reconnect, and nothing runs', async () => {
    const b = bendable(client);
    b.state.refuseStart = 'agent-start: invalid spec: harness "grok" is not supported';
    const a = app({ client: b.client });
    const root = newRoot();
    await expect(a.m.start({ projectId: 'p1', harness: 'grok', root, title: 'T' })).rejects.toThrow(GROK_HELPER_TOO_OLD);
    expect(startLines(root)).toEqual([]);
  });
});

describe('an earlier session from `start` under a new agent id (the picker, an ended pane)', () => {
  it('resumes named Grok through its scoped listing and ignores terminal holds from the ordinary home', async () => {
    const root = newRoot();
    const home = join(work, 'named-grok');
    const state = join(home, '.grok');
    const transcripts = join(home, 'fake-grok-sessions');
    mkdirSync(state, { mode: 0o700, recursive: true });
    mkdirSync(transcripts, { mode: 0o700 });
    writeFileSync(join(state, 'account-fixture'), '');
    const sid = randomUUID();
    writeFileSync(join(transcripts, `${sid}.cwd`), root);
    writeFileSync(join(transcripts, `${sid}.json`), JSON.stringify([{ role: 'agent', text: 'named Grok history' }]));
    const binding = await client.resolveLaunchProfile('CONTENT', home);
    const scoped = client.forLaunchProfile(binding);
    const grokTerminals = vi.fn().mockResolvedValue([{ harness: 'grok', sessionId: sid }]);
    const launch = { revalidate: vi.fn(), named: { client: scoped, reserve: vi.fn() } };
    const m = new BrokerAgentManager({
      profileHash: () => hash, client: () => client, startClient: async () => client,
      adapter: () => new GrokAdapter(),
      scopeClient: (_ref, base) => base.forLaunchProfile(binding),
      namespaceOf: () => scoped.namespace,
      namedOwner: (_host, broker) => broker.launchProfile ? 'p1' : undefined,
      verifyScopedWindow: async () => () => undefined,
      grokTerminals,
    });
    managers.push(m);
    try {
      const id = await m.start({ projectId: 'p1', harness: 'grok', root, title: 'Named Grok', resume: sid, launchSelection: launch });
      await until(() => up(m, ref(id)) && texts(m, ref(id)).includes('grok:named Grok history'), 'scoped transcript replay');
      expect(grokTerminals).not.toHaveBeenCalled();
      expect(await scoped.list()).toMatchObject([{ id, sessionId: sid, launchProfile: binding }]);
      expect((await client.list()).find((item) => item.id === id)).toBeUndefined();
      expect(startLines(root).every(({ argv }) => JSON.stringify(argv) === JSON.stringify(['agent', '--no-leader', 'stdio']))).toBe(true);
      unlinkSync(join(state, 'account-fixture'));
      await expect(m.reload(ref(id), async (_harness, cwd) => cwd)).rejects.toThrow(/sign in with Grok Build/i);
      expect((await scoped.list()).find((item) => item.id === id)?.live).toBe(true);
      await m.close(ref(id));
    } finally {
      await stopBrokers(scoped);
      removeBrokerState(scoped.namespace);
    }
  });

  it('with no holder: grok lists it for the directory, so it is loaded at Ask under the new agent id, with its history', async () => {
    const { root, sid } = await closed();
    const b = app({ prefs: LOOSE_PREFS });
    const id = await b.m.start({ projectId: 'p1', harness: 'grok', root, title: 'T', resume: sid });
    await until(() => up(b.m, ref(id)) && texts(b.m, ref(id)).includes('grok:ok hello'), 'resumed with its history');
    const opened = sessionPids(root);
    expect(opened).toHaveLength(2);
    expect(startLines(root).every((l) => l.ask === 'false' && JSON.stringify(l.argv) === JSON.stringify(ARGV))).toBe(true);
    expect(calls(root, 'session/load').map((c) => [c.arg, c.keys])).toEqual([[sid, 'cwd,mcpServers,sessionId']]);
    // The helper never takes grok's session as a `resume`: the broker names it, the view loads it.
    expect((await client.list()).find((x) => x.id === id)).toMatchObject({ sessionId: sid, harness: 'grok' });
    expect(b.record.inspect(id)).toEqual({ state: 'valid', permissions: { grokLevel: 'ask' } });
    await b.m.close(ref(id));
  });

  it('an id grok does not list for the directory is refused and nothing is launched (GT50 in main)', async () => {
    const { root, sid } = await closed();
    const a = app();
    // An id grok never made, and a real session of ANOTHER directory: neither is this directory's.
    const elsewhere = newRoot();
    await expect(a.m.start({ projectId: 'p1', harness: 'grok', root, title: 'T', resume: randomUUID() })).rejects.toThrow(GROK_NOT_LISTED);
    await expect(a.m.start({ projectId: 'p1', harness: 'grok', root: elsewhere, title: 'T', resume: sid })).rejects.toThrow(GROK_NOT_LISTED);
    expect(sessionPids(elsewhere)).toEqual([]);
    expect(sessionPids(root)).toHaveLength(1);
    expect(await holders(sid)).toEqual([]);
    // What is not a grok session id is refused before anything is read.
    await expect(a.m.start({ projectId: 'p1', harness: 'grok', root, title: 'T', resume: 'pending-' + randomUUID() })).rejects.toThrow(/not a grok session id/);
    await expect(a.m.start({ projectId: 'p1', harness: 'grok', root, title: 'T', resume: 'thread-12345678' })).rejects.toThrow(/not a grok session id/);
  });

  it('grok`s list of the directory cannot be read: refused (retryable), nothing launched', async () => {
    const { root, sid } = await closed();
    const b = bendable(client);
    b.state.threadsDown = true;
    const a = app({ client: b.client });
    await expect(a.m.start({ projectId: 'p1', harness: 'grok', root, title: 'T', resume: sid })).rejects.toThrow(GROK_SESSIONS_UNREADABLE);
    expect(sessionPids(root)).toHaveLength(1);
    b.state.threadsDown = false;
    const id = await a.m.start({ projectId: 'p1', harness: 'grok', root, title: 'T', resume: sid });
    await until(() => up(a.m, ref(id)), 'resumed once the list answers');
    await a.m.close(ref(id));
  });
});

describe('one writer per grok session (GT16)', () => {
  it('a resume of a session a live broker holds attaches to it, without asking grok for its list; two simultaneous resumes make one process', async () => {
    const b = bendable(client);
    const a = app({ client: b.client });
    const root = newRoot();
    const { id, sid } = await started(a, root);
    expect(await a.m.startWith({ projectId: 'p1', harness: 'grok', root, title: 'T', resume: sid })).toMatchObject({ agentId: id, attached: true });
    expect(sessionPids(root)).toHaveLength(1);
    // The holder answers the question: grok is not started a second time just to list the directory.
    expect(b.state.threadReads).toBe(0);
    await a.m.close(ref(id));
    await until(async () => (await holders(sid)).length === 0 && !grokRunning(root), 'the first session gone');

    const [x, y] = await Promise.all([
      a.m.start({ projectId: 'p1', harness: 'grok', root, title: 'T', resume: sid }),
      a.m.start({ projectId: 'p1', harness: 'grok', root, title: 'T', resume: sid }),
    ]);
    expect(x).toBe(y);
    await until(() => up(a.m, ref(x)), 'the one session up');
    await new Promise((r) => setTimeout(r, 200));
    expect(sessionPids(root)).toHaveLength(2);
    expect(await holders(sid)).toEqual([x]);
    await a.m.close(ref(x));
  });

  it('a holder in another directory refuses the resume: never a second writer', async () => {
    const { root, sid } = await closed();
    const a = app();
    const held = await a.m.start({ projectId: 'p1', harness: 'grok', root, title: 'T', resume: sid });
    await until(() => up(a.m, ref(held)), 'held in its directory');
    const here = newRoot();
    await expect(a.m.start({ projectId: 'p1', harness: 'grok', root: here, title: 'T', resume: sid })).rejects.toThrow(GROK_HELD_OTHER_ROOT);
    expect(startLines(here)).toEqual([]);
    expect(await holders(sid)).toEqual([held]);
    await a.m.close(ref(held));
  });

  it('another project`s broker on the host holds it: refused, never a second writer, also for a restart', async () => {
    const owners = new Map<string, string>();
    const windows = { owner: (_h: string, agentId: string) => owners.get(agentId) ?? null };
    const a = app({ windows });
    const root = newRoot();
    const { id, sid } = await started(a, root, 'p2');
    owners.set(id, 'p2');
    await expect(a.m.start({ projectId: 'p1', harness: 'grok', root, title: 'T', resume: sid })).rejects.toThrow(HELD_ELSEWHERE);
    expect(sessionPids(root)).toHaveLength(1);

    // A p1 tab whose session p2 now runs: its restart is refused before anything is stopped or started.
    const b = app({ windows });
    const root2 = newRoot();
    const mine = await started(b, root2);
    owners.set(mine.id, 'p1');
    await b.m.stop(ref(mine.id));
    await until(() => b.m.snapshot(ref(mine.id))?.state === 'ended' && !grokRunning(root2), 'ended');
    const theirs = await a.m.start({ projectId: 'p2', harness: 'grok', root: root2, title: 'T', resume: mine.sid });
    owners.set(theirs, 'p2');
    await until(() => up(a.m, ref(theirs, 'p2')), 'their tab up');
    const before = sessionPids(root2).length;
    await expect(b.m.restart(ref(mine.id))).rejects.toThrow(GROK_HELD_ELSEWHERE_TAB);
    expect(sessionPids(root2)).toHaveLength(before);
    expect(await holders(mine.sid)).toEqual([theirs]);
    await a.m.close(ref(id, 'p2'));
    await a.m.close(ref(theirs, 'p2'));
    await b.m.close(ref(mine.id));
  });

  it('no listing: a resume is refused (retryable) and nothing starts; a new session starts', async () => {
    const { root, sid } = await closed();
    const u = unlisting(client);
    const a = app({ client: u.client });
    await expect(a.m.start({ projectId: 'p1', harness: 'grok', root, title: 'T', resume: sid })).rejects.toThrow(GROK_LIST_FAILED);
    expect(sessionPids(root)).toHaveLength(1);
    // A new session names no conversation, so there is no writer to find: it starts.
    const fresh = newRoot();
    const id = await a.m.start({ projectId: 'p1', harness: 'grok', root: fresh, title: 'T' });
    await until(() => startLines(fresh).length === 1, 'grok started');
    u.down.on = false;
    await until(() => up(a.m, ref(id)), 'a new session up');
    await a.m.close(ref(id));
  });

  it('grok itself refuses a session another grok process holds: the tab says so, and the broker it launched is stopped, not left listed as the holder', async () => {
    // A grok outside the cockpit holds the session: nothing the helper lists, so the start launches and grok refuses.
    const { root, sid } = await closed();
    writeFileSync(join(work, 'fake-grok-sessions', `${sid}.lock`), String(process.pid));
    const a = app();
    const id = await a.m.start({ projectId: 'p1', harness: 'grok', root, title: 'T', resume: sid });
    await until(() => errors(a.m, ref(id)).some((e) => /another grok|open in|held/i.test(e)), 'the held refusal on the tab');
    // Its own session-less broker is gone: a later start is not sent to a broker that holds nothing.
    await until(async () => (await holders(sid)).length === 0 && !grokRunning(root), 'the refused broker stopped');
    expect(errors(a.m, ref(id)).join('\n')).not.toContain(GROK_SESSION_GONE_MESSAGE);
    unlinkSync(join(work, 'fake-grok-sessions', `${sid}.lock`));
    await a.m.close(ref(id)).catch(() => undefined);
  });
});

describe('one writer between the native pane and a grok terminal tab (the one-writer rule, native side)', () => {
  it('a terminal tab that holds the session refuses a resume, a restart and a restore; another harness`s pane with the same id, and another grok session`s pane, do not', async () => {
    const held = { panes: [] as Array<{ harness: string; sessionId: string }>, asked: [] as string[] };
    const terminals: Terminals = async (projectId, hostId) => {
      held.asked.push(`${projectId} ${hostId}`);
      return held.panes;
    };
    const { root, sid } = await closed();
    const a = app({ terminals });
    held.panes = [{ harness: 'grok', sessionId: sid }];
    await expect(a.m.start({ projectId: 'p1', harness: 'grok', root, title: 'T', resume: sid })).rejects.toThrow(GROK_IN_TERMINAL);
    expect(sessionPids(root)).toHaveLength(1);
    expect(held.asked.length).toBeGreaterThan(0);

    // Not this session's pane: it starts.
    held.panes = [{ harness: 'claude', sessionId: sid }, { harness: 'grok', sessionId: randomUUID() }];
    const id = await a.m.start({ projectId: 'p1', harness: 'grok', root, title: 'T', resume: sid });
    await until(() => up(a.m, ref(id)), 'resumed');
    // A new session names no conversation: no terminal tab can hold it, and none is asked about.
    const asked = held.asked.length;
    const fresh = await started(a, newRoot());
    expect(held.asked).toHaveLength(asked);
    await a.m.close(ref(fresh.id));

    // The tab ends; a terminal tab opens its session meanwhile: the restart is refused with nothing started.
    await a.m.stop(ref(id));
    await until(() => a.m.snapshot(ref(id))?.state === 'ended' && !grokRunning(root), 'ended');
    held.panes = [{ harness: 'grok', sessionId: sid }];
    const before = sessionPids(root).length;
    await expect(a.m.restart(ref(id))).rejects.toThrow(GROK_IN_TERMINAL);
    expect(sessionPids(root)).toHaveLength(before);
    held.panes = [];
    await a.m.restart(ref(id));
    await until(() => up(a.m, ref(id)), 'restarted once the terminal tab is gone');
    await a.m.close(ref(id));
  });

  it('the terminal panes cannot be read: a resume is refused (fail closed) with why, nothing launched', async () => {
    const { root, sid } = await closed();
    const a = app({
      terminals: async () => {
        throw new Error('mux unreachable');
      },
    });
    const refused = a.m.start({ projectId: 'p1', harness: 'grok', root, title: 'T', resume: sid });
    await expect(refused).rejects.toThrow(GROK_TERMINALS_UNREADABLE);
    // The cause is named: some causes do not pass by trying again, and the user must be able to tell which.
    await expect(refused).rejects.toThrow(`${GROK_TERMINALS_UNREADABLE} (mux unreachable)`);
    expect(sessionPids(root)).toHaveLength(1);
    expect(await holders(sid)).toEqual([]);
  });

  it('a remembered tab whose session a terminal tab holds is not started and not halted: it says why, and a later connect starts it once the terminal tab is gone', async () => {
    const held = { panes: [] as Array<{ harness: string; sessionId: string }> };
    const g = rig({ terminals: async () => held.panes });
    const { id, root, sid } = await lost(g);
    held.panes = [{ harness: 'grok', sessionId: sid }];
    await g.restorer.restore(g.pid);
    await new Promise((r) => setTimeout(r, 300));
    expect(sessionPids(root)).toHaveLength(1);
    expect(await holders(sid)).toEqual([]);
    expect(g.store.tabs(g.pid).map((t) => t.agentId)).toContain(id);
    // Nothing written: neither a halt (never tried again by itself) nor a try (three would leave it to the user).
    expect(g.store.entry(g.pid, id)?.halted ?? null).toBeNull();
    expect(g.store.entry(g.pid, id)?.tries ?? 0).toBe(0);
    expect(g.restorer.recall(g.r(id))?.reason).toBe(GROK_IN_TERMINAL);

    // Still held at the next connect: still nothing started, still nothing written.
    g.reconnect();
    await g.restorer.restore(g.pid);
    await new Promise((r) => setTimeout(r, 200));
    expect(sessionPids(root)).toHaveLength(1);
    expect(g.store.entry(g.pid, id)?.halted ?? null).toBeNull();

    // The terminal tab is closed: the next connect starts the tab, under its own agent id.
    held.panes = [];
    g.reconnect();
    await g.restorer.restore(g.pid);
    await until(() => up(g.m, g.r(id)), 'restored once the terminal tab is gone');
    expect(await holders(sid)).toEqual([id]);
    expect(calls(root, 'session/load').map((c) => c.arg)).toEqual([sid]);
    expect(g.restorer.recall(g.r(id))?.reason ?? null).toBeNull();
    await g.panes.close(g.r(id));
  });

  it('the terminal panes cannot be read at a restore: nothing starts and nothing is written, the tab names the cause, and the next connect starts it', async () => {
    const state = { fail: false, asked: 0 };
    const g = rig({
      terminals: async () => {
        state.asked += 1;
        if (state.fail) throw new Error('mux unreachable');
        return [];
      },
    });
    const { id, root, sid } = await lost(g);
    state.fail = true;
    await g.restorer.restore(g.pid);
    await new Promise((r) => setTimeout(r, 300));
    expect(state.asked).toBeGreaterThan(0);
    expect(sessionPids(root)).toHaveLength(1);
    expect(await holders(sid)).toEqual([]);
    expect(g.store.entry(g.pid, id)?.halted ?? null).toBeNull();
    expect(g.store.entry(g.pid, id)?.tries ?? 0).toBe(0);
    expect(g.restorer.recall(g.r(id))?.reason).toBe(`${GROK_TERMINALS_UNREADABLE} (mux unreachable)`);

    state.fail = false;
    g.reconnect();
    await g.restorer.restore(g.pid);
    await until(() => up(g.m, g.r(id)), 'restored once the panes can be read');
    expect(await holders(sid)).toEqual([id]);
    await g.panes.close(g.r(id));
  });
});

describe('a typed /restart (docs/design/agent-pane-controls.md "Restart in place")', () => {
  const backgroundRow = (m: BrokerAgentManager, r: Ref) =>
    (m.snapshot(r)?.entries ?? []).flatMap((e) => (e.type === 'item' && e.item.meta?.['background'] === true ? [e.item] : [])).at(-1);

  it('grok is stopped and started again at Ask loading the same session, under the same agent id; nothing is sent', async () => {
    const a = app();
    const root = newRoot();
    const { id, sid } = await started(a, root);
    await turn(a.m, ref(id), 'hello');
    const [first] = sessionPids(root);
    expect(await a.m.reload(ref(id), async (_h, r) => r)).toEqual({ resumed: true });
    await until(() => up(a.m, ref(id)), 'up again');
    expect(alive(first!)).toBe(false);
    expect(sessionPids(root)).toHaveLength(2);
    expect(calls(root, 'session/load').map((c) => c.arg)).toContain(sid);
    expect(calls(root, 'session/prompt')).toHaveLength(1);
    expect(await holders(sid)).toEqual([id]);
    expect(level(a.m, ref(id))).toBe('ask');
    await a.m.close(ref(id));
  });

  it('refused while background work runs or a terminal tab holds the session: nothing stopped or started', async () => {
    const held = { panes: [] as Array<{ harness: string; sessionId: string }> };
    const a = app({ terminals: async () => held.panes });
    const root = newRoot();
    const { id, sid } = await started(a, root);
    await turn(a.m, ref(id), 'bg');
    await until(() => backgroundRow(a.m, ref(id))?.status === 'running', 'a background row');
    await expect(a.m.reload(ref(id), async (_h, r) => r)).rejects.toThrow(restartCommandBlockedText('Grok', 'background'));
    expect(await a.m.stopBackgroundTask(ref(id), backgroundRow(a.m, ref(id))!.id)).toMatchObject({ ok: true });
    await until(() => backgroundRow(a.m, ref(id))?.status === 'completed', 'the background command ended');
    held.panes = [{ harness: 'grok', sessionId: sid }];
    await expect(a.m.reload(ref(id), async (_h, r) => r)).rejects.toThrow(GROK_IN_TERMINAL);
    expect(sessionPids(root)).toHaveLength(1);
    expect(grokRunning(root)).toBe(true);
    held.panes = [];
    await a.m.close(ref(id));
  });
});

describe('restore of a remembered grok tab (GT19)', () => {
  it('starts again under its agent id at Ask, loads its session and sends nothing', async () => {
    const g = rig({ prefs: LOOSE_PREFS });
    const { id, root, sid } = await lost(g);
    await g.restorer.restore(g.pid);
    await until(() => up(g.m, g.r(id)), 'restored');
    expect(startLines(root).map((l) => [l.argv, l.ask])).toEqual([[ARGV, 'false'], [ARGV, 'false']]);
    expect(calls(root, 'session/load').map((c) => c.arg)).toEqual([sid]);
    expect(calls(root, 'session/prompt')).toHaveLength(1);
    expect(calls(root, 'session/new')).toHaveLength(1);
    expect(texts(g.m, g.r(id))).toEqual(['user:hello', 'grok:ok hello']);
    expect(await holders(sid)).toEqual([id]);
    expect(level(g.m, g.r(id))).toBe('ask');
    await g.panes.close(g.r(id));
  });

  it('grok no longer has the conversation (-32002): the tab is halted and not tried again', async () => {
    const g = rig();
    const { id, root, sid } = await lost(g);
    unlinkSync(join(work, 'fake-grok-sessions', `${sid}.json`));
    await g.restorer.restore(g.pid);
    await until(() => (g.store.entry(g.pid, id)?.halted ?? null) !== null, 'halted');
    expect(errors(g.m, g.r(id)).some((e) => e.includes(GROK_SESSION_GONE_MESSAGE))).toBe(true);
    await until(() => !grokRunning(root), 'the refused grok gone');
    g.reconnect();
    await g.restorer.restore(g.pid);
    await new Promise((r) => setTimeout(r, 200));
    expect(sessionPids(root)).toHaveLength(2);
    // Nothing was made in its place: a load of an id grok does not have is never turned into a new session.
    expect(calls(root, 'session/new')).toHaveLength(1);
    expect(existsSync(join(work, 'fake-grok-sessions', `${sid}.json`))).toBe(false);
  });

  it('a start the helper refuses is halted with the reason and not tried again', async () => {
    const b = bendable(client);
    const g = rig({ client: b.client });
    const { id, root } = await lost(g);
    b.state.refuseStart = 'agent-start: grok was not found on this host';
    await g.restorer.restore(g.pid);
    await until(() => (g.store.entry(g.pid, id)?.halted ?? null) !== null, 'halted');
    expect(g.store.entry(g.pid, id)?.halted).toContain('grok was not found');
    expect(sessionPids(root)).toHaveLength(1);
    b.state.refuseStart = null;
    g.reconnect();
    await g.restorer.restore(g.pid);
    await new Promise((r) => setTimeout(r, 200));
    expect(sessionPids(root)).toHaveLength(1);
  });

  it('another project`s tab on the host now runs its session: not started a second time', async () => {
    const g = rig();
    const { id, root, sid } = await lost(g);
    const other = app();
    const theirs = await other.m.start({ projectId: 'p-other', harness: 'grok', root, title: 'T', resume: sid });
    await until(() => up(other.m, ref(theirs, 'p-other')), 'the other tab up');
    await g.restorer.restore(g.pid);
    await new Promise((r) => setTimeout(r, 300));
    expect(sessionPids(root)).toHaveLength(2);
    expect(await holders(sid)).toEqual([theirs]);
    expect(g.store.tabs(g.pid).map((t) => t.agentId)).not.toContain(id);
    await other.m.close(ref(theirs, 'p-other'));
  });

  it('consent withdrawn: nothing starts and nothing is written', async () => {
    const g = rig();
    const { id, root } = await lost(g);
    const before = g.record.inspect(id);
    g.consent.approved = false;
    await g.restorer.restore(g.pid);
    expect(sessionPids(root)).toHaveLength(1);
    expect(g.store.entry(g.pid, id)?.halted ?? null).toBeNull();
    expect(g.record.inspect(id)).toEqual(before);
  });

  it('a lost helper channel does not halt the tab: only grok`s own answer does', async () => {
    const b = bendable(client);
    const g = rig({ client: b.client });
    const root = newRoot();
    const id = await g.m.start({ projectId: g.pid, harness: 'grok', root, title: 'T' });
    await until(() => up(g.m, g.r(id)) && sessionOf(g.m, g.r(id)) !== '', 'idle');
    await turn(g.m, g.r(id), 'hello');
    b.drop();
    await until(() => up(g.m, g.r(id)), 'attached again by itself');
    expect(g.store.entry(g.pid, id)?.halted ?? null).toBeNull();
    expect(sessionPids(root)).toHaveLength(1);
    await g.panes.close(g.r(id));
  });
});

describe("a load whose history holds a subagent's commands (the child's replay after the load's answer)", () => {
  it('a restart and a restore keep the session: the replayed commands are history, the subagent reads stopped', async () => {
    const g = rig();
    const root = newRoot();
    const id = await g.m.start({ projectId: g.pid, harness: 'grok', root, title: 'Grok work' });
    await until(() => up(g.m, g.r(id)) && sessionOf(g.m, g.r(id)) !== '', 'idle');
    const sid = sessionOf(g.m, g.r(id));
    await until(() => g.store.entry(g.pid, id)?.sessionId === sid, 'the session id in the tab memory');
    await turn(g.m, g.r(id), 'sub');
    // A restart: a new grok loads the session and replays the subagent's calls after its answer.
    await g.m.stop(g.r(id));
    await until(() => g.m.snapshot(g.r(id))?.state === 'ended' && !grokRunning(root), 'ended');
    await g.m.restart(g.r(id));
    const subRow = () => (g.m.snapshot(g.r(id))?.entries ?? []).flatMap((e) => (e.type === 'item' && e.item.kind === 'subagent' ? [e.item] : []));
    const nested = () => {
      const row = subRow()[0];
      return (g.m.snapshot(g.r(id))?.entries ?? []).flatMap((e) => (e.type === 'item' && row && e.item.parentId === row.id ? [e.item.status] : []));
    };
    await until(() => up(g.m, g.r(id)) && nested().length === 2, 'restarted with the subagent replayed');
    await new Promise((r) => setTimeout(r, 300));
    expect(notices(g.m, g.r(id)).some((t) => /without asking/.test(t))).toBe(false);
    expect(up(g.m, g.r(id))).toBe(true);
    expect(nested()).toEqual(['failed', 'completed']);
    expect(subRow().map((i) => i.status)).toEqual(['interrupted']);
    expect(calls(root, 'session/load').map((c) => c.arg)).toEqual([sid]);
    // A restore after the broker went: the same.
    g.reconnect();
    await client.stop(id);
    await until(() => !grokRunning(root), 'grok gone');
    await g.restorer.restore(g.pid);
    await until(() => up(g.m, g.r(id)) && nested().length === 2, 'restored with the subagent replayed');
    expect(calls(root, 'session/load').map((c) => c.arg)).toEqual([sid, sid]);
    await new Promise((r) => setTimeout(r, 300));
    expect(notices(g.m, g.r(id)).some((t) => /without asking/.test(t))).toBe(false);
    expect(up(g.m, g.r(id))).toBe(true);
    await g.m.close(g.r(id));
    await until(() => !grokRunning(root), 'grok gone');
  });
});

describe('reattach and stop (GT17)', () => {
  it('a view that attaches while a turn runs shows it running, and its interrupt ends it; the history is kept and nothing is loaded', async () => {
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
    expect(texts(second.m, ref(id))).toEqual(['user:hello', 'grok:ok hello', 'user:hang']);
    expect(await second.m.interrupt(ref(id))).toMatchObject({ ok: true });
    await until(() => up(second.m, ref(id)), 'idle after the interrupt');
    // A plain Interrupt never cancels background work.
    expect(calls(root, 'session/cancel').map((c) => c.arg)).toContain(JSON.stringify({ cancelSubagents: false }));
    expect(calls(root, 'session/load')).toHaveLength(0);
    expect(sessionPids(root)).toHaveLength(1);
    await second.m.close(ref(id));
  });

  it('a view that attaches with no turn running is idle with the history, and takes the next turn', async () => {
    const first = app();
    const root = newRoot();
    const { id } = await started(first, root);
    await turn(first.m, ref(id), 'hello');
    first.m.detachAll();
    const second = app();
    second.m.attach(ref(id));
    await until(() => up(second.m, ref(id)) && texts(second.m, ref(id)).includes('grok:ok hello'), 'reattached, idle, with history');
    expect(level(second.m, ref(id))).toBe('ask');
    await turn(second.m, ref(id), 'again');
    expect(texts(second.m, ref(id))).toEqual(['user:hello', 'grok:ok hello', 'user:again', 'grok:ok again']);
    expect(sessionPids(root)).toHaveLength(1);
    expect(calls(root, 'session/load')).toHaveLength(0);
    await second.m.close(ref(id));
  });

  it('a view channel lost while a turn runs: the next view shows it running, then its end (the gap)', async () => {
    const b = bendable(client);
    const a = app({ client: b.client });
    const root = newRoot();
    const { id } = await started(a, root);
    expect(await a.m.send(ref(id), 'hang')).toMatchObject({ ok: true });
    await until(() => a.m.snapshot(ref(id))?.state === 'running', 'running');
    b.drop();
    await until(() => a.m.snapshot(ref(id))?.link === 'attached' && a.m.snapshot(ref(id))?.state === 'running', 'attached again, still running');
    expect(await a.m.interrupt(ref(id))).toMatchObject({ ok: true });
    await until(() => up(a.m, ref(id)), 'idle');
    expect(sessionPids(root)).toHaveLength(1);
    await a.m.close(ref(id));
  });

  it('an approval raised before a reattach is shown to the new view with only the one-time answers, and answered from it', async () => {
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
    // grok's "always" answers are kept by grok beyond the request: never offered.
    expect(card.type === 'approval' ? card.choices.map((c) => c.id) : []).toEqual(['allow-once', 'reject-once']);
    expect(await second.m.approve(ref(id), card.requestId, 'always-allow')).toMatchObject({ ok: false });
    expect(await second.m.approve(ref(id), card.requestId, 'allow-once')).toMatchObject({ ok: true });
    await until(() => up(second.m, ref(id)) && second.m.snapshot(ref(id))!.pending.length === 0, 'answered, idle');
    expect(calls(root, 'answer').map((c) => c.arg)).toEqual(['allow-once']);
    await second.m.close(ref(id));
  });

  it('closing a tab with a prompt open stops everything first (cancel with its subagents, then the background kill), then grok', async () => {
    const a = app();
    const root = newRoot();
    const { id } = await started(a, root);
    expect(await a.m.send(ref(id), 'hang')).toMatchObject({ ok: true });
    await until(() => a.m.snapshot(ref(id))?.state === 'running', 'running');
    await a.m.close(ref(id));
    await until(() => !grokRunning(root), 'grok gone');
    const lines = grokLog(root).filter((l) => l.kind === 'cmd');
    const cancel = lines.findIndex((l) => l.method === 'session/cancel' && l.arg === JSON.stringify({ cancelSubagents: true }));
    expect(cancel).toBeGreaterThanOrEqual(0);
    const term = lines.findIndex((l) => l.method === 'SIGTERM');
    if (term >= 0) expect(term).toBeGreaterThan(cancel);
  });
});

describe('the pane controls, through the manager and the real helper (P4b, GT46)', () => {
  const backgroundRow = (m: BrokerAgentManager, r: Ref) =>
    (m.snapshot(r)?.entries ?? []).flatMap((e) => (e.type === 'item' && e.item.meta?.['background'] === true ? [e.item] : [])).at(-1);
  const stops = (root: string): string[] =>
    grokLog(root).flatMap((l) => (l.kind === 'cmd' && ['_x.ai/task/kill', '_x.ai/session/background_work/kill', '_x.ai/interject/withdraw', 'session/cancel'].includes(String(l.method)) ? [String(l.method)] : []));

  it('another project`s pane or a row the pane does not hold sends grok nothing; the right ones reach grok with their exact keys', async () => {
    const a = app();
    const root = newRoot();
    const { id } = await started(a, root);
    await turn(a.m, ref(id), 'bg');
    await until(() => backgroundRow(a.m, ref(id))?.status === 'running', 'a background row');
    const row = backgroundRow(a.m, ref(id))!;
    const other = ref(id, 'p2');
    for (const call of [() => a.m.stopBackgroundTask(other, row.id), () => a.m.stopBackground(other), () => a.m.withdrawSendNow(other, 'x')]) {
      await expect(call()).rejects.toThrow(/not found/);
    }
    expect(await a.m.stopBackgroundTask(ref(id), 'no-such-row')).toMatchObject({ ok: false });
    expect(await a.m.withdrawSendNow(ref(id), 'no-such-id')).toMatchObject({ ok: false });
    expect(stops(root)).toEqual([]);

    expect(await a.m.send(ref(id), 'hang')).toMatchObject({ ok: true });
    await until(() => a.m.snapshot(ref(id))?.state === 'running', 'running');
    await until(async () => (await a.m.send(ref(id), 'later')).ok, 'queued');
    const queued = a.m.snapshot(ref(id))!.queue[0]!;
    await until(async () => (await a.m.sendQueuedNow(ref(id), queued.id)).ok, 'sent now');
    await until(() => a.m.snapshot(ref(id))!.sendNow.length === 1, 'listed as not read');
    expect(await a.m.withdrawSendNow(ref(id), a.m.snapshot(ref(id))!.sendNow[0]!.id)).toMatchObject({ ok: true });
    await until(() => a.m.snapshot(ref(id))!.sendNow.length === 0, 'withdrawn');
    expect(await a.m.stopBackground(ref(id))).toMatchObject({ ok: true });
    await until(() => up(a.m, ref(id)), 'idle');
    expect(backgroundRow(a.m, ref(id))!.status).toBe('running');
    expect(await a.m.stopBackgroundTask(ref(id), row.id)).toMatchObject({ ok: true });
    await until(() => backgroundRow(a.m, ref(id))!.status === 'completed', 'the command ended');
    expect(stops(root)).toEqual(['_x.ai/interject/withdraw', 'session/cancel', '_x.ai/session/background_work/kill', '_x.ai/task/kill']);
    await a.m.close(ref(id));
  });
});

describe('a listed grok broker the app did not start in this run (the connect loop)', () => {
  it('is attached like any session: its view opens, and a broker whose grok is gone ends the tab instead of retrying for ever', async () => {
    const first = app();
    const root = newRoot();
    const { id } = await started(first, root);
    await turn(first.m, ref(id), 'hello');
    first.m.detachAll();
    // The app starts again: the helper lists the broker, and the tab's view is attached from the listing alone.
    const second = app();
    second.m.attach(ref(id));
    await until(() => up(second.m, ref(id)), 'attached');
    const pid = sessionPids(root)[0]!;
    // grok dies under its broker (killed from outside): the view ends, and the tab says so.
    process.kill(pid, 'SIGKILL');
    await until(() => second.m.snapshot(ref(id))?.state === 'ended', 'ended');
    const attachesAfter = warns.length;
    await new Promise((r) => setTimeout(r, 600));
    expect(second.m.snapshot(ref(id))?.state).toBe('ended');
    // Nothing was started in its place by the loop, and it did not spin.
    expect(sessionPids(root)).toHaveLength(1);
    expect(warns.length - attachesAfter).toBeLessThan(5);
    await second.m.close(ref(id)).catch(() => undefined);
  });
});

describe('the helper`s stop records (a session ended with background work running, a stop that had to kill)', () => {
  const record = (id: string, over: Partial<BrokerStopRecord>): BrokerStopRecord =>
    ({ id, harness: 'grok', stoppedAt: '2026-12-01T00:00:00Z', killed: false, reason: '', ...over }) as BrokerStopRecord;

  it('a tab whose grok the helper ended at its background bound says so once, on its next view; another harness`s record and an unknown reason say nothing', async () => {
    const b = bendable(client);
    const g = rig({ client: b.client });
    const { id } = await lost(g);
    b.state.stopRecords = [
      record(id, { reason: STOP_REASON_BACKGROUND_BOUND }),
      record(id, { harness: 'agy', reason: STOP_REASON_BACKGROUND_BOUND, stoppedAt: '2026-12-01T00:00:01Z' }),
      record(id, { reason: 'something-newer', stoppedAt: '2026-12-01T00:00:02Z' }),
      record('another-agent-id', { reason: STOP_REASON_BACKGROUND_BOUND, stoppedAt: '2026-12-01T00:00:03Z' }),
    ];
    await g.restorer.restore(g.pid);
    await until(() => up(g.m, g.r(id)), 'restored');
    await until(() => notices(g.m, g.r(id)).some((t) => t.includes('background work still running')), 'the notice');
    const told = (): number => (g.m.snapshot(g.r(id))?.entries ?? []).filter((e) => e.type === 'notice' && e.code === GROK_BOUND_CODE).length;
    expect(told()).toBe(1);
    // Only grok's own record was read: the notice and the log name its time, never the other harness's or the unknown reason's.
    expect(notices(g.m, g.r(id)).filter((t) => t.includes('background work still running'))).toEqual([expect.stringContaining('2026-12-01T00:00:00Z')]);
    expect(warns.filter((w) => w.includes(`grok session ${id} was stopped by the helper`))).toEqual([expect.stringContaining('2026-12-01T00:00:00Z')]);
    // The same record again (the helper keeps it for days): not told a second time in this run.
    await g.m.stop(g.r(id));
    await until(() => g.m.snapshot(g.r(id))?.state === 'ended', 'ended');
    await g.m.restart(g.r(id));
    await until(() => up(g.m, g.r(id)), 'restarted');
    await new Promise((r) => setTimeout(r, 200));
    expect(told()).toBe(0);
    await g.panes.close(g.r(id));
  });
});

describe('the remote path stand-in (GT24)', () => {
  it('finds grok only through the login profile; start, turn, approval, detach, reattach, reap, restore', async () => {
    // Without the profile the exec channel's PATH has no grok.
    expect(() => execFileSync('/bin/sh', ['-c', 'command -v grok'], { env: remoteEnv })).toThrow();
    writeFileSync(join(work, 'shell.log'), '');
    const first = app({ client: remoteClient });
    const root = newRoot();
    const id = await first.m.start({ projectId: 'r1', harness: 'grok', root, title: 'Remote' });
    await until(() => up(first.m, ref(id, 'r1')) && sessionOf(first.m, ref(id, 'r1')) !== '', 'idle');
    expect(readFileSync(join(work, 'shell.log'), 'utf8')).toContain('login');
    expect(startLines(root).map((l) => [l.argv, l.ask])).toEqual([[ARGV, 'false']]);
    const sid = sessionOf(first.m, ref(id, 'r1'));
    await turn(first.m, ref(id, 'r1'), 'hello');
    expect(await first.m.send(ref(id, 'r1'), 'ask')).toMatchObject({ ok: true });
    await until(() => (first.m.snapshot(ref(id, 'r1'))?.pending.length ?? 0) === 1, 'the approval card');
    expect(await first.m.approve(ref(id, 'r1'), first.m.snapshot(ref(id, 'r1'))!.pending[0]!.requestId, 'reject-once')).toMatchObject({ ok: true });
    await until(() => up(first.m, ref(id, 'r1')), 'idle after the answer');
    expect(calls(root, 'answer').map((c) => c.arg)).toEqual(['reject-once']);
    await until(async () => (await remoteClient.list()).some((b) => b.id === id && b.sessionId === sid), 'the session id in the helper');
    first.m.detachAll(); // the app quits

    const second = app({ client: remoteClient });
    second.m.attach(ref(id, 'r1'));
    await until(() => up(second.m, ref(id, 'r1')) && texts(second.m, ref(id, 'r1')).includes('grok:ok hello'), 'reattached with history');
    expect(sessionPids(root)).toHaveLength(1);
    second.m.detachAll();

    // Reaped (the broker ended idle), then restored on the next connect.
    const store = memoryResumeFacts();
    store.openTab('r1', id, { harness: 'grok', cwd: root, sessionId: sid, conversed: true, title: 'Remote' }, 'new');
    await remoteClient.stop(id);
    await until(() => !grokRunning(root), 'grok gone');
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
    expect(startLines(root).map((l) => [l.argv, l.ask])).toEqual([[ARGV, 'false'], [ARGV, 'false']]);
    expect(calls(root, 'session/load').map((c) => c.arg)).toEqual([sid]);
    expect(texts(m, ref(id, 'r1'))).toContain('grok:ok hello');
    expect(calls(root, 'session/prompt')).toHaveLength(2);
    await m.close(ref(id, 'r1'));
  });
});

/**
 * GT28 and GT29, over everything this file ran (every start, turn, approval, mode change, restart, restore and stop
 * above). They run last.
 */
describe('what grok was sent, and what was written and logged, over every test above (GT28, GT29)', () => {
  /** Every method the cockpit sends grok, with the exact names of its params (the helper's table and the adapter's). */
  const SENT: Record<string, string[]> = {
    initialize: ['clientCapabilities,clientInfo,protocolVersion'],
    'session/new': ['cwd,mcpServers'],
    'session/load': ['cwd,mcpServers,sessionId'],
    'session/list': ['cwd', 'cursor,cwd'],
    'session/prompt': ['prompt,sessionId'],
    'session/cancel': ['_meta,sessionId'],
    'session/set_mode': ['modeId,sessionId'],
    'session/set_config_option': ['configId,sessionId,value'],
    '_x.ai/task/list': ['sessionId'],
    '_x.ai/subagent/list_running': ['sessionId'],
    '_x.ai/session/background_work/kill': ['sessionId'],
    '_x.ai/task/kill': ['sessionId,taskId'],
    '_x.ai/interject': ['interjectionId,sessionId,text'],
    '_x.ai/interject/withdraw': ['interjectionId,sessionId'],
  };
  const roots = (): string[] => Array.from({ length: n }, (_, i) => join(work, `s${i + 1}`));

  it('grok was sent only allowlisted methods with exactly their params, and every process was started with the fixed arguments at Ask', () => {
    const lines = roots().flatMap(grokLog);
    expect(lines.filter((l) => l.kind === 'start').length).toBeGreaterThan(20);
    for (const l of lines) {
      if (l.kind === 'start') {
        expect(l.argv).toEqual(l.scoped ? ['agent', '--no-leader', 'stdio'] : ARGV);
        expect(l.ask).toBe('false');
        continue;
      }
      // An answer to grok's own request (no method), and the stand-in's own notes of a signal or an answer.
      if (l.method === null || l.method === 'SIGTERM' || l.method === 'answer') continue;
      expect(Object.keys(SENT), `method ${l.method}`).toContain(l.method);
      expect(SENT[l.method!], `params of ${l.method}`).toContain(l.keys);
    }
    // The mode goes only through session/set_mode; the one config option ever set is the model.
    expect(lines.filter((l) => l.method === 'session/set_config_option').every((l) => l.arg?.startsWith('model='))).toBe(true);
  });

  it('nothing was written to grok`s own files: the home holds no grok directory and no file the cockpit made for grok (GT28)', () => {
    expect(existsSync(join(work, '.grok'))).toBe(false);
    expect(existsSync(join(work, '.config', 'grok'))).toBe(false);
    for (const root of roots()) {
      expect(existsSync(join(root, '.grok'))).toBe(false);
      expect(existsSync(join(root, 'AGENTS.md'))).toBe(false);
    }
  });

  it('no log line or notice holds a prompt`s text, grok`s host name or a raw frame (GT29)', async () => {
    const a = app();
    const root = newRoot();
    const { id } = await started(a, root);
    await turn(a.m, ref(id), SECRET);
    // An error path too: the view channel is not the place a payload leaks from.
    await a.m.stop(ref(id));
    await until(() => a.m.snapshot(ref(id))?.state === 'ended', 'ended');
    const shown = [...notices(a.m, ref(id)), ...errors(a.m, ref(id))];
    await a.m.close(ref(id));
    for (const line of [...warns, ...shown]) {
      expect(line).not.toContain(SECRET);
      expect(line).not.toContain(FAKE_HOSTNAME);
      expect(line).not.toMatch(/"jsonrpc"|"sessionUpdate"|"params"/);
      expect(line.length).toBeLessThan(600);
    }
    // The helper's own records of the broker name the session and directory, never the prompt or grok's host name.
    const listed = JSON.stringify(await client.listing());
    expect(listed).not.toContain(SECRET);
    expect(listed).not.toContain(FAKE_HOSTNAME);
  });
});
