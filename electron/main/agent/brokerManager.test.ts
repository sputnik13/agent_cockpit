// @vitest-environment node
/**
 * The app's session manager over a REAL helper broker and a stand-in `codex app-server` (a node
 * script on PATH: no real codex, no quota). The manager keeps only a view of each session; a
 * second manager instance (an app restart) must find the same sessions in the helper, and only
 * closing a tab, a restart or an isolated run's quit may end one.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AgentStatusPush } from '@shared/agent/attention';
import type { AgentPushEvent } from '@shared/agent/types';
import type { AgentApproval } from '@shared/agent/fold';
import { DEFAULT_AGENT_PERMISSIONS, type AgentPermissions } from '@shared/agent/permissions';
import { CLAUDE_MIN_VERSION } from '@shared/agent/claude';
import { BrokerClient, LocalBrokerSpawn, type AttachHandlers, type BrokerListing } from './host/broker';
import { buildHelper, FAKE_CLAUDE_VERSION_NODE, installFake, removeBrokerState, stopBrokers, until } from './testing/brokerRig';
import { CodexAdapter } from './host/codex/adapter';
import {
  BrokerAgentManager,
  CD_NOT_IDLE,
  cdNotRestarted,
  cdUnanswered,
  CLOSE_WHILE_RESTARTING,
  clipTitle,
  HELD_ELSEWHERE,
  SETTING_WHILE_RESTARTING,
  RESUME_RECORD_UNREADABLE,
  EFFORT_NOT_RESTORED_CODE,
  effortNotRestoredText,
  movedText,
  restartedText,
  NAMED_THREAD_HELD,
  resumeWithheldText,
  type SessionEndObserver,
  type SessionMemory,
} from './brokerManager';
import { MOVING } from './host/session';
import { ClaudeAdapter, needsTrustText } from './host/claude/adapter';
import { ForkFailed } from './fork';
import { memoryPermissionRecord, sessionRecordKey, type PermissionRecord } from './permissionRecord';
import { LOCAL_HOST_ID } from '@shared/hosts';
import { MuxAgentPanes } from './muxPanes';
import { memoryResumeFacts, type ResumeFactsStore } from './resumeFacts';
import { fileEffortRecord, memoryEffortRecord, type EffortRecord } from './effortRecord';
import { planRestore, REASON_ENDED, SessionRestorer } from './restore';
import { AttentionLedger } from './attentionLedger';
import { AGENT_CONSENT_REQUIRED } from '@shared/agent/types';
import { restartCommandBlockedText } from '@shared/agent/restartGate';

let work: string;
let real: string;
let helper: string;
let env: NodeJS.ProcessEnv;
let hash: string;
let client: SpyClient;
let pathBefore: string | undefined;
const managers: BrokerAgentManager[] = [];
let trustPlans = 0;

/** Remembers where each attach started, to tell a first attach (the whole ring) from a restore (the tail). */
/** Hold every `op` the manager sends until the gate opens: a change on its way when something else is asked for. */
const holdOp = (m: BrokerAgentManager, op: string): (() => void) => {
  const mm = m as unknown as { issue: (...a: unknown[]) => Promise<unknown> };
  const issue = mm.issue.bind(m);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  mm.issue = async (...a: unknown[]) => {
    if ((a[1] as { op?: string }).op === op) await gate;
    return issue(...a);
  };
  return release;
};

class SpyClient extends BrokerClient {
  readonly froms = new Map<string, number[]>();
  /** The next this many stops fail, as a helper that cannot stop a broker now does. */
  failStops = 0;
  /** The next this many starts fail, as a helper that cannot start a broker now does. */
  failStarts = 0;
  /** Called once a stop the helper took returned (a test's look into the moment after a stop). */
  onStop: ((id: string) => void) | null = null;
  /** Called at the start of every listing. */
  onList: (() => void) | null = null;
  override async stop(id: string): Promise<void> {
    if (this.failStops > 0) {
      this.failStops--;
      throw new Error('the helper could not stop it now');
    }
    await super.stop(id);
    this.onStop?.(id);
  }
  override list(): ReturnType<BrokerClient['list']> {
    this.onList?.();
    return super.list();
  }
  override start(id: string, spec: Parameters<BrokerClient['start']>[1], beforeWrite?: () => void): ReturnType<BrokerClient['start']> {
    if (this.failStarts > 0) {
      this.failStarts--;
      return Promise.reject(new Error('the helper could not start it now'));
    }
    return super.start(id, spec, beforeWrite);
  }
  override trustPlan(root: string): ReturnType<BrokerClient['trustPlan']> {
    trustPlans++;
    return super.trustPlan(root);
  }
  override attach(id: string, from: number, handlers: AttachHandlers): ReturnType<BrokerClient['attach']> {
    this.froms.set(id, [...(this.froms.get(id) ?? []), from]);
    return super.attach(id, from, handlers);
  }
}

const FAKE = `#!/usr/bin/env node
const fs = require('fs');
const rl = require('readline').createInterface({ input: process.stdin });
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const projects = {};
for (const m of process.argv.join(' ').matchAll(/("(?:[^"\\\\]|\\\\.)*")=\\{trust_level="(trusted|untrusted)"\\}/g)) projects[JSON.parse(m[1])] = { trust_level: m[2] };
const kinds = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' };
const thread = (p = {}) => ({ thread: { id: 'thread-1' }, cwd: process.cwd(), model: fs.existsSync('only-c') ? 'gpt-c' : fs.existsSync('with-models') ? 'gpt-a' : 'm', approvalPolicy: p.approvalPolicy || 'on-request', approvalsReviewer: p.approvalsReviewer || 'user', sandbox: { type: kinds[p.sandbox] || 'workspaceWrite', writableRoots: [], networkAccess: false } });
let turn = 0;
rl.on('line', (l) => {
  fs.appendFileSync('fake.log', l + '\\n');
  const m = JSON.parse(l);
  if (m.method === undefined && m.id === 9001) {
    out({ method: 'serverRequest/resolved', params: { threadId: 'thread-1', requestId: 9001 } });
    out({ method: 'turn/completed', params: { turn: { id: 'U' + turn, status: 'completed' } } });
    return;
  }
  if (m.method === undefined || m.id === undefined) return;
  const ok = (result) => out({ id: m.id, result });
  switch (m.method) {
    case 'initialize': return ok({ userAgent: 'fake' });
    case 'config/read': return ok({ config: { projects }, layers: [] });
    case 'thread/start': case 'thread/resume': return ok(thread(m.params));
    case 'thread/fork':
      // A thread codex cannot fork (as for a rollout it cannot read): the directory holds a 'refuse-fork' file.
      // A fork codex has not answered yet: the directory holds a 'park-fork' file.
      if (fs.existsSync('park-fork')) return;
      if (fs.existsSync('refuse-fork')) return out({ id: m.id, error: { code: -32600, message: 'no rollout found for thread ' + m.params.threadId } });
      return ok({ ...thread(m.params), thread: { id: 'thread-fork' } });
    case 'thread/read': return ok({ thread: { id: 'thread-1', turns: [] } });
    case 'park': return; // never answered
    case 'model/list':
      // A codex that lists its models: the directory holds a 'with-models' file (else it lists nothing, as before).
      // 'with-model-c' adds gpt-c, which offers only low; 'only-c' lists gpt-c alone (and the thread runs it);
      // 'slow-models' (the milliseconds) answers that much later.
      if (!fs.existsSync('with-models') && !fs.existsSync('only-c')) return out({ id: m.id, error: { code: -32601, message: 'no ' + m.method } });
      {
        const row = (id, efforts) => ({ model: id, displayName: id.toUpperCase(), description: '', hidden: false,
          supportedReasoningEfforts: efforts.map((e) => ({ reasoningEffort: e, description: '' })) });
        const data = fs.existsSync('only-c') ? [row('gpt-c', ['low'])]
          : [row('gpt-a', ['low', 'high']), row('gpt-b', ['low', 'high']), ...(fs.existsSync('with-model-c') ? [row('gpt-c', ['low'])] : [])];
        const later = fs.existsSync('slow-models') ? Number(fs.readFileSync('slow-models', 'utf8')) : 0;
        return setTimeout(() => ok({ nextCursor: null, data }), later);
      }
    case 'turn/start': {
      turn++;
      ok({ turn: { id: 'U' + turn } });
      out({ method: 'turn/started', params: { turn: { id: 'U' + turn } } });
      const text = JSON.stringify(m.params.input);
      if (text.includes('quit')) process.exit(0);
      if (text.includes('narrow')) out({ method: 'thread/settings/updated', params: { threadId: 'thread-1', threadSettings: { approvalPolicy: 'untrusted', approvalsReviewer: 'user' } } });
      if (text.includes('approve')) out({ id: 9001, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-1', turnId: 'U' + turn, itemId: 'i1', command: 'rm x' } });
      else out({ method: 'turn/completed', params: { turn: { id: 'U' + turn, status: 'completed' } } });
      return;
    }
    default: return out({ id: m.id, error: { code: -32601, message: 'no ' + m.method } });
  }
});
`;

/**
 * A stand-in `claude` (no real claude, no quota): logs its argv to `claude-argv.log` in its directory, answers the
 * SDK's control requests (`set_cwd` logged to `claude-cd.log` and answered as the binary does; a target holding
 * `untrusted` needs trust, one holding `vanish` is removed after the answer, one holding `slow-cd` is answered late),
 * and answers each message as the session its argv names (`--session-id`, else `--resume`). A directory holding
 * `with-models` offers 'haiku' with three efforts (run at `high` unless its flag layer names another) and 'plain'
 * with none; a model set is the conversation's, so a resume runs it again.
 */
const FAKE_CLAUDE = `#!/usr/bin/env node
${FAKE_CLAUDE_VERSION_NODE}
const fs = require('fs');
if (process.argv.slice(2).join(' ') === 'auth status --json') {
  const configDirectory = process.env.CLAUDE_CONFIG_DIR;
  const loggedIn = fs.existsSync(configDirectory + '/subscription-fixture');
  console.log(JSON.stringify({ loggedIn, authMethod: loggedIn ? 'claude.ai' : 'none', configDirectory }));
  process.exit(loggedIn ? 0 : 1);
}
fs.appendFileSync('claude-argv.log', JSON.stringify(process.argv.slice(2)) + '\\n');
const arg = (name) => (process.argv.find((a) => a.startsWith(name + '=')) || '').slice(name.length + 1);
const sid = arg('--session-id') || arg('--resume');
const rl = require('readline').createInterface({ input: process.stdin });
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let at = process.cwd();
let flag = null;
let model = fs.existsSync('claude-model') ? fs.readFileSync('claude-model', 'utf8') : 'haiku';
rl.on('line', (l) => {
  const m = JSON.parse(l);
  if (m.type === 'control_request' && m.request.subtype === 'set_cwd') {
    // The binary's move of its session (\`/cd\`): logged where it ran; a directory holding 'untrusted' needs trust;
    // the directory it is in already answers changed: false. It moves at once; a directory holding 'slow-cd' (the
    // milliseconds) is answered that much later.
    fs.appendFileSync('claude-cd.log', JSON.stringify(m.request) + '\\n');
    const p = m.request.path;
    const response = fs.existsSync(p + '/untrusted') ? { status: 'needs_trust', directory: p }
      : p === at ? { status: 'ok', cwd: p, changed: false }
      : { status: 'ok', cwd: p, changed: true, transcript_relocated: true };
    if (response.status === 'ok') at = p;
    const later = fs.existsSync(p + '/slow-cd') ? Number(fs.readFileSync(p + '/slow-cd', 'utf8')) : 0;
    setTimeout(() => {
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } });
      // A directory holding 'vanish' is gone right after the move (the restart there then fails).
      if (fs.existsSync(p + '/vanish')) fs.rmSync(p, { recursive: true, force: true });
    }, later);
  } else if (m.type === 'control_request' && fs.existsSync('with-models') && ['apply_flag_settings', 'get_settings', 'get_context_usage', 'set_model'].includes(m.request.subtype)) {
    // A directory holding 'with-models': 'haiku' offering three efforts, run at 'high' unless this binary's flag layer
    // names another (as the binary keeps a chosen effort: in its own process only), and 'plain' with none. The model
    // is the conversation's (kept in claude-model, so a resume runs it again). Flags logged to claude-flags.log.
    if (m.request.subtype === 'set_model') {
      model = m.request.model;
      fs.writeFileSync('claude-model', model);
    }
    if (m.request.subtype === 'apply_flag_settings') {
      fs.appendFileSync('claude-flags.log', JSON.stringify(m.request.settings) + '\\n');
      if ('effortLevel' in m.request.settings) flag = m.request.settings.effortLevel || null;
    }
    const response = m.request.subtype === 'get_settings'
      ? { applied: { ...(model === 'haiku' ? { effort: flag || 'high' } : {}), model }, sources: flag ? [{ source: 'flagSettings', settings: { effortLevel: flag } }] : [] }
      : m.request.subtype === 'get_context_usage' ? { model } : {};
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } });
  } else if (m.type === 'control_request') {
    const models = fs.existsSync('with-models')
      ? [{ value: 'haiku', displayName: 'Haiku', description: '', supportedEffortLevels: ['low', 'medium', 'high'] }, { value: 'plain', displayName: 'Plain', description: '', supportsEffort: false }]
      : [];
    const response = m.request.subtype === 'mcp_status' ? { mcpServers: [] }
      : { commands: [], models, output_style: 'default', available_output_styles: [], account: {}, current_permission_mode: 'default' };
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } });
  } else if (m.type === 'user') {
    // A message with "slow" in it is answered a while later (a turn still running when its view goes).
    setTimeout(() => answer(), JSON.stringify(m).includes('slow') ? 1500 : 0);
  }
});
const answer = () => {
  out({ type: 'assistant', session_id: sid, parent_tool_use_id: null, uuid: 'a' + Math.random(),
    message: { id: 'm' + Math.random(), type: 'message', role: 'assistant', model: 'x', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } } });
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: 'r' + Math.random(), result: 'done', duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, permission_denials: [] });
};
`;

beforeAll(() => {
  vi.setConfig({ testTimeout: 40_000 });
  work = mkdtempSync(join(tmpdir(), 'cbm-'));
  real = realpathSync(work);
  const bin = join(work, 'bin');
  mkdirSync(bin);
  helper = join(bin, 'helper');
  buildHelper(helper);
  installFake(bin, 'codex', FAKE);
  installFake(bin, 'claude', FAKE_CLAUDE);
  // The adapters run in this process (the app's main), the helper's binaries run from its own env.
  pathBefore = process.env.PATH;
  process.env.PATH = `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`;
  env = { PATH: process.env.PATH, HOME: work };
  hash = randomBytes(32).toString('hex');
  client = new SpyClient(new LocalBrokerSpawn(helper, env), hash);
});

afterAll(async () => {
  for (const m of managers) m.detachAll();
  await stopBrokers(client);
  removeBrokerState(hash);
  rmSync(work, { recursive: true, force: true });
  process.env.PATH = pathBefore;
});

/** A manager as an app run would have: the same profile and helper, no memory of earlier runs. */
function app(
  permissions?: () => AgentPermissions,
  permissionRecord?: PermissionRecord,
  ends?: SessionEndObserver,
  forkStartMs?: number,
  startOptionsMs?: number,
): { m: BrokerAgentManager; pushes: AgentPushEvent[] } {
  const pushes: AgentPushEvent[] = [];
  const m = new BrokerAgentManager({
    ...(forkStartMs ? { forkStartMs } : {}),
    ...(startOptionsMs ? { startOptionsMs } : {}),
    ...(permissions ? { permissions } : {}),
    ...(permissionRecord ? { permissionRecord } : {}),
    ...(ends ? { ends } : {}),
    profileHash: () => hash,
    client: () => client,
    startClient: async () => client,
    adapter: () => new CodexAdapter({ version: async () => '0.173.0' }),
    retryMs: 20,
    slowRetryMs: 50,
  });
  m.setListener((p) => pushes.push(p));
  managers.push(m);
  return { m, pushes };
}

let n = 0;
const newRoot = (): string => {
  const d = join(real, `s${++n}`);
  mkdirSync(d);
  return d;
};
/** The manager's forks of this run (what a test cannot see through its surface). */
const forksOf = (m: BrokerAgentManager): Map<string, unknown> => (m as unknown as { forks: Map<string, unknown> }).forks;
const fakeLog = (root: string): string[] => {
  try {
    return readFileSync(join(root, 'fake.log'), 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
};
const ref = (agentId: string) => ({ projectId: 'p1', agentId });

describe('BrokerAgentManager (sessions in the helper, a view in the app)', () => {
  it('reserves a new scoped window before spawn and forks into the same namespace', async () => {
    const root = newRoot();
    const location = join(work, 'fresh-content');
    mkdirSync(location, { mode: 0o700 });
    const binding = await client.resolveLaunchProfile('CONTENT', location);
    const scoped = client.forLaunchProfile(binding);
    const ids = new Set<string>();
    let selected = true;
    const revalidate = () => { if (!selected) throw new Error('stale displayed profile'); };
    const reserve = vi.fn(({ agentId }: { agentId: string }) => {
      ids.add(agentId);
      return async () => { ids.delete(agentId); };
    });
    const selection = { revalidate, named: { client: scoped, reserve } };
    const m = new BrokerAgentManager({
      profileHash: () => hash, client: () => client, startClient: async () => client,
      adapter: () => new CodexAdapter({ version: async () => '0.173.0' }),
      scopeClient: (pane, base) => ids.has(pane.agentId) ? base.forLaunchProfile(binding) : base,
      namespaceOf: (pane) => ids.has(pane.agentId) ? scoped.namespace : undefined,
      namedOwner: (_host, broker) => ids.has(broker.id) && broker.launchProfile ? 'p1' : undefined,
      forkLaunchSelection: async () => selection,
    });
    managers.push(m);
    const req = { projectId: 'p1', harness: 'codex' as const, root, title: 'Content', launchSelection: selection };
    try {
      selected = false;
      await expect(m.startWith(req)).rejects.toThrow('stale displayed profile');
      expect(reserve).not.toHaveBeenCalled();
      selected = true;
      const id = await m.start(req);
      await until(() => m.snapshot(ref(id))?.state === 'idle', 'the named window to attach');
      expect((await scoped.list()).map((b) => b.id)).toEqual([id]);
      const joining = m.startWith({ ...req, resume: 'thread-1' });
      expect(m.resumeStarting('codex', 'thread-1', scoped.namespace)).toBe(true);
      expect(m.resumeStarting('codex', 'thread-1')).toBe(false);
      await expect(joining).resolves.toMatchObject({ agentId: id, attached: true });
      expect(m.resumeStarting('codex', 'thread-1', scoped.namespace)).toBe(false);
      await m.send(ref(id), 'fork source');
      await until(() => m.snapshot(ref(id))?.state === 'idle' && (m.snapshot(ref(id))?.entries.length ?? 0) > 0, 'the source turn to finish');
      const forked = await m.fork(ref(id), 'Fork', async (_h, cwd) => cwd);
      expect(reserve).toHaveBeenCalledTimes(2);
      expect((await scoped.list()).map((b) => b.id)).toEqual(expect.arrayContaining([id, forked.agentId]));
      expect(await client.list()).toEqual([]);
    } finally {
      await stopBrokers(scoped);
      removeBrokerState(scoped.namespace);
    }
  });

  it('restores a saved window through its named broker while an ordinary broker holds the same session ID', async () => {
    const root = newRoot();
    const location = join(work, 'restore-content');
    mkdirSync(location, { mode: 0o700 });
    const binding = await client.resolveLaunchProfile('CONTENT', location);
    const savedBinding = { ...binding, key: 'CONTENT', generation: 'fixture-generation' };
    const scoped = client.forLaunchProfile(savedBinding);
    const namedId = 'named-restore-1';
    const namedRef = ref(namedId);
    let current = false;
    const approvals = memoryPermissionRecord();
    const m = new BrokerAgentManager({
      profileHash: () => hash, client: () => client, startClient: async () => client,
      adapter: () => new CodexAdapter({ version: async () => '0.173.0' }),
      sessionPermissionRecord: approvals,
      scopeClient: (pane, base) => pane.agentId === namedId ? base.forLaunchProfile(savedBinding) : base,
      namespaceOf: (pane) => pane.agentId === namedId ? scoped.namespace : undefined,
      verifyScopedWindow: async () => () => {
        if (!current) throw new Error('The saved launch profile changed');
      },
      namedOwner: (hostId, broker) => broker.id !== namedId ? undefined : hostId === LOCAL_HOST_ID && broker.launchProfile ? 'p1' : null,
    });
    managers.push(m);
    const ordinaryId = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'Ordinary' });
    try {
      await until(async () => (await client.list()).some((b) => b.id === ordinaryId && b.sessionId === 'thread-1'), 'ordinary thread');
      const kept = { harness: 'codex' as const, root, sessionId: 'thread-1', title: 'Named' };
      const other = 'named-other-project';
      await scoped.start(other, { harness: 'codex', projectRoot: root, dir: root, sessionId: 'pending-other', resume: false, projectId: 'p2', profileHash: hash });
      await scoped.setSession(other, kept.sessionId);
      await expect(m.otherHolders(namedRef, kept.harness, kept.sessionId)).resolves.toBe(1);
      await expect(m.revive(namedRef, kept)).rejects.toThrow(NAMED_THREAD_HELD);
      expect((await scoped.list()).map(({ id }) => id)).toEqual([other]);
      await scoped.stop(other);
      await expect(m.revive(namedRef, kept)).rejects.toThrow('saved launch profile changed');
      expect(await scoped.list()).toEqual([]);
      current = true;
      writeFileSync(join(root, 'only-c'), '');
      await expect(m.revive(namedRef, kept)).resolves.toBe('started');
      await until(() => m.snapshot(namedRef)?.state === 'idle', 'the named window to attach');
      await until(() => m.startChoices('p1', 'codex', LOCAL_HOST_ID, scoped.namespace).models.some(({ id }) => id === 'gpt-c'), 'named model choices');
      expect(m.startChoices('p1', 'codex').models).toEqual([]);
      expect(await scoped.list()).toMatchObject([{ id: namedId, launchProfile: binding, sessionId: 'thread-1' }]);
      await until(() => m.snapshot(ref(ordinaryId))?.state === 'idle', 'ordinary view to attach');
      await expect(m.otherHolders(namedRef, kept.harness, kept.sessionId)).resolves.toBe(0);
      await expect(m.otherHolders(ref(ordinaryId), kept.harness, kept.sessionId)).resolves.toBe(0);
      const namedApproval = sessionRecordKey(LOCAL_HOST_ID, 'codex', 'thread-1', scoped.namespace);
      const ordinaryApproval = sessionRecordKey(LOCAL_HOST_ID, 'codex', 'thread-1');
      const ordinary = approvals.get(ordinaryApproval);
      expect(ordinary).toBeDefined();
      expect(await m.setSetting(namedRef, 'permissions', 'read-only')).toMatchObject({ ok: true });
      await until(() => approvals.get(namedApproval)?.sandbox === 'read-only', 'the named permission record');
      expect(approvals.get(ordinaryApproval)).toEqual(ordinary);
      expect((await client.list()).map(({ id }) => id)).toContain(ordinaryId);
      expect((await client.list()).map(({ id }) => id)).not.toContain(namedId);
      const checkRewindConnection = m.pinRewindConnection(namedRef);
      expect(checkRewindConnection).not.toThrow();
      m.detach(namedRef);
      m.attach(namedRef);
      await until(() => m.snapshot(namedRef)?.link === 'attached', 'the named window to reattach');
      expect(checkRewindConnection).toThrow(/session reconnected/u);
      await m.close(namedRef);
      expect(await scoped.list()).toEqual([]);
    } finally {
      await m.close(ref(ordinaryId)).catch(() => undefined);
      await stopBrokers(scoped);
      removeBrokerState(scoped.namespace);
    }
  });

  it('revives a named Claude window and replays only its profile transcript while the ordinary session runs', async () => {
    const root = newRoot();
    const home = join(work, 'claude-restore-profile');
    const config = join(home, '.claude');
    const project = join(config, 'projects', root.replace(/[^a-zA-Z0-9]/gu, '-'));
    mkdirSync(project, { recursive: true, mode: 0o700 });
    const binding = await client.resolveLaunchProfile('CLAUDE', home);
    const scoped = client.forLaunchProfile(binding);
    const namedRef = ref('claude-restore-named');
    const ordinaryId = 'claude-restore-ordinary';
    const sid = randomUUID();
    const ordinaryHistory = vi.fn(async () => []);
    const m = new BrokerAgentManager({
      profileHash: () => hash, client: () => client, startClient: async () => client,
      adapter: () => new ClaudeAdapter({ auth: async () => null, statusDelayMs: 0,
        sessions: { list: async () => [], history: ordinaryHistory, rename: async () => true },
      }),
      scopeClient: (pane, base) => pane.agentId === namedRef.agentId ? base.forLaunchProfile(binding) : base,
      namespaceOf: (pane) => pane.agentId === namedRef.agentId ? scoped.namespace : undefined,
      verifyScopedWindow: async () => () => undefined,
      namedOwner: (_host, broker) => broker.id === namedRef.agentId && broker.launchProfile ? 'p1' : undefined,
    });
    managers.push(m);
    const kept = { harness: 'claude' as const, root, sessionId: sid, title: 'Named Claude' };
    writeFileSync(join(project, `${sid}.jsonl`), JSON.stringify({
      type: 'user', uuid: randomUUID(), parentUuid: null, message: { role: 'user', content: 'Profile-only restored message' },
    }) + '\n');
    try {
      await client.start(ordinaryId, {
        harness: 'claude', projectRoot: root, dir: root, sessionId: sid, resume: true,
        projectId: 'p1', profileHash: hash, minVersion: CLAUDE_MIN_VERSION,
      });
      await expect(m.revive(namedRef, kept)).rejects.toThrow(/sign in with Claude/u);
      expect(await scoped.list()).toEqual([]);
      writeFileSync(join(config, 'subscription-fixture'), '');
      await expect(m.revive(namedRef, kept)).resolves.toBe('started');
      await until(() => JSON.stringify(m.snapshot(namedRef)?.entries ?? []).includes('Profile-only restored message'), 'scoped Claude history');
      expect(ordinaryHistory).not.toHaveBeenCalled();
      expect(await scoped.list()).toMatchObject([{ id: namedRef.agentId, sessionId: sid, launchProfile: binding }]);
      expect(await client.list()).toMatchObject([{ id: ordinaryId, sessionId: sid }]);
    } finally {
      await m.close(namedRef).catch(() => undefined);
      await client.stop(ordinaryId).catch(() => undefined);
      await stopBrokers(scoped);
      removeBrokerState(scoped.namespace);
    }
  });

  it('uses the named broker trust record on first attach even when the prepared plan differs', async () => {
    const root = newRoot();
    const adapter = new CodexAdapter({ version: async () => '0.173.0' });
    const attach = vi.spyOn(adapter, 'start');
    const normalList = client.list.bind(client);
    const list = vi.spyOn(client, 'list').mockImplementation(async () => (await normalList()).map((broker) =>
      broker.root === root
        ? { ...broker, launchProfile: { home: '/profiles/content', identity: '1:2' }, trustKeys: null, trustLevel: '' }
        : broker,
    ));
    const m = new BrokerAgentManager({
      profileHash: () => hash, client: () => client, startClient: async () => client, adapter: () => adapter,
      namedOwner: (hostId, broker) => broker.launchProfile === undefined ? undefined : hostId === LOCAL_HOST_ID && broker.root === root ? 'p1' : null,
    });
    managers.push(m);
    try {
      const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'Named broker fixture' });
      await until(() => attach.mock.calls.length > 0, 'the attached view to start');
      expect(attach.mock.calls[0]?.[0].broker?.override).toBeNull();
      await m.close(ref(id));
    } finally {
      list.mockRestore();
    }
  });

  it('starts a session, runs a turn, lists it with its root and title, and records the thread id in the helper', async () => {
    const { m } = app();
    // The thread id, known only once the thread exists, also reaches the agent pane's resume facts.
    const sessions: Array<[string, string]> = [];
    m.setSessionListener((r, sessionId) => sessions.push([r.agentId, sessionId]));
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'Fix the build' });
    await until(() => m.snapshot(ref(id))?.link === 'attached' && m.snapshot(ref(id))?.state === 'idle', 'an idle attached session');
    expect(await m.send(ref(id), 'hello')).toMatchObject({ ok: true });
    await until(() => (m.snapshot(ref(id))?.entries.length ?? 0) > 0, 'the turn');
    const hosts = await m.list('p1');
    expect(hosts.find((h) => h.agentId === id)).toMatchObject({ harness: 'codex', root, title: 'Fix the build' });
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id in the helper');
    expect(sessions).toContainEqual([id, 'thread-1']);
    expect(await m.list('p2')).toEqual([]);
    await m.close(ref(id));
    expect((await client.list()).find((b) => b.id === id)).toBeUndefined();
  });

  it('a new app run finds the session again, shows the waiting approval, and answers it once', async () => {
    const first = app();
    const root = newRoot();
    const id = await first.m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => first.m.snapshot(ref(id))?.state === 'idle', 'idle');
    await first.m.send(ref(id), 'approve');
    await until(() => (first.m.snapshot(ref(id))?.pending.length ?? 0) === 1, 'the approval');
    first.m.detachAll(); // the app quits: nothing here is needed to find the session again
    await until(async () => (await client.list()).find((b) => b.id === id)?.live === true, 'the session to stay');

    const plansBefore = trustPlans;
    const second = app();
    expect((await second.m.list('p1')).map((h) => h.agentId)).toContain(id);
    second.m.attach(ref(id));
    await until(() => (second.m.snapshot(ref(id))?.pending.length ?? 0) === 1, 'the approval to come back');
    const pending = second.m.snapshot(ref(id))!.pending[0]! as AgentApproval;
    expect(await second.m.approve(ref(id), pending.requestId, pending.choices[0]!.id)).toMatchObject({ ok: true });
    await new Promise((r) => setTimeout(r, 250));
    expect(fakeLog(root).filter((l) => /^\{"id":9001,"result"/.test(l))).toHaveLength(1);
    // A restore uses the trust decision the helper recorded; nothing is worked out (or spawned) again.
    expect(trustPlans).toBe(plansBefore);
    // The first attach read the whole ring; the restore starts at its tail, so nothing is replayed.
    const froms = client.froms.get(id)!;
    expect(froms[0]).toBe(0);
    expect(froms[froms.length - 1]).toBeGreaterThan(0);
    await second.m.close(ref(id));
  });

  it('closing a tab that was never shown stops its session in the helper, and one that is gone is closed', async () => {
    const first = app();
    const id = await first.m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 'T' });
    await until(() => first.m.snapshot(ref(id))?.state === 'idle', 'idle');
    first.m.detachAll();
    const second = app();
    await second.m.close(ref(id)); // no view: stopped through the helper
    expect((await client.list()).find((b) => b.id === id)).toBeUndefined();
    await expect(second.m.close(ref(id))).resolves.toBeUndefined();
  });

  it("another project's tab never stops a session", async () => {
    const { m } = app();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    m.detachAll();
    const other = app();
    await expect(other.m.close({ projectId: 'p2', agentId: id })).rejects.toThrow('another project');
    expect((await client.list()).find((b) => b.id === id)).toMatchObject({ live: true });
    await client.stop(id);
  });

  it('a Codex resume records the thread to resume with the helper at once, so a retried attach cannot start a new thread', async () => {
    const { m } = app();
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'Earlier', resume: 'thread-0' });
    // Before the adapter reports a thread, the helper already holds the one to resume (never a placeholder).
    const held = (await client.list()).find((b) => b.id === id)?.sessionId ?? '';
    expect(held).not.toMatch(/^pending-/);
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'the resumed session');
    const log = fakeLog(root);
    expect(log.some((l) => l.includes('"method":"thread/resume"') && l.includes('thread-0'))).toBe(true);
    expect(log.some((l) => l.includes('"method":"thread/start"'))).toBe(false);
    await m.close(ref(id));
  });

  describe('a Codex resume of a thread a live session already runs (codex lets one app-server write a thread)', () => {
    /** A detached session of an earlier app run that holds `thread-1` in its own root. */
    const holder = async (): Promise<{ root: string; id: string }> => {
      const first = app();
      const root = newRoot();
      const id = await first.m.start({ projectId: 'p1', harness: 'codex', root, title: 'Earlier' });
      await until(() => first.m.snapshot(ref(id))?.state === 'idle', 'idle');
      await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
      first.m.detachAll(); // the pane was left (a detach): the broker keeps running
      return { root, id };
    };
    const brokersIn = async (root: string): Promise<string[]> => (await client.list()).filter((b) => b.root === root).map((b) => b.id);
    const stopAll = async (root: string): Promise<void> => {
      for (const id of await brokersIn(root)) await client.stop(id).catch(() => undefined);
    };

    it('attaches to the live session instead of starting a second one', async () => {
      const { root, id } = await holder();
      const plansBefore = trustPlans;
      const { m } = app();
      expect(await m.start({ projectId: 'p1', harness: 'codex', root, title: 'Earlier', resume: 'thread-1' })).toBe(id);
      // Nothing was launched: no trust decision, no second broker, and the earlier session is shown.
      expect(trustPlans).toBe(plansBefore);
      expect(await brokersIn(root)).toEqual([id]);
      await until(() => m.snapshot(ref(id))?.link === 'attached' && m.snapshot(ref(id))?.state === 'idle', 'the attached session');
      expect(await m.send(ref(id), 'hello')).toMatchObject({ ok: true });
      await m.close(ref(id));
    });

    it('attaches to a live session whose broker stores another project when its window is this one (a moved or imported tab)', async () => {
      const first = app();
      const root = newRoot();
      const id = await first.m.start({ projectId: 'p-origin', harness: 'codex', root, title: 'Earlier' });
      await until(() => first.m.snapshot({ projectId: 'p-origin', agentId: id })?.state === 'idle', 'idle');
      await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
      first.m.detachAll();
      expect((await client.list()).find((b) => b.id === id)?.projectId).toBe('p-origin');
      const plansBefore = trustPlans;
      const m = new BrokerAgentManager({
        profileHash: () => hash,
        client: () => client,
        startClient: async () => client,
        adapter: () => new CodexAdapter({ version: async () => '0.173.0' }),
        windows: { owner: (_hostId, agentId) => (agentId === id ? 'p1' : null) },
        retryMs: 20,
        slowRetryMs: 50,
      });
      managers.push(m);
      expect(await m.start({ projectId: 'p1', harness: 'codex', root, title: 'Earlier', resume: 'thread-1' })).toBe(id);
      expect(trustPlans).toBe(plansBefore);
      expect(await brokersIn(root)).toEqual([id]);
      await m.close(ref(id));
      expect(await brokersIn(root)).toEqual([]);
    });

    it('starts a new session when the session that ran the thread has ended', async () => {
      const first = app();
      const root = newRoot();
      const id = await first.m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
      await until(() => first.m.snapshot(ref(id))?.state === 'idle', 'idle');
      await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
      await first.m.send(ref(id), 'quit');
      await until(async () => (await client.list()).find((b) => b.id === id)?.exited === true, 'the helper to see the exit');
      first.m.detachAll();
      const { m } = app();
      const next = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T', resume: 'thread-1' });
      expect(next).not.toBe(id);
      expect((await brokersIn(root)).sort()).toEqual([id, next].sort());
      await m.close(ref(next));
      await stopAll(root);
    });

    it('starts a new session when the helper cannot be asked (as before), and a later resume reaches the oldest of two live brokers', async () => {
      const { root, id } = await holder();
      let refuse = 1;
      const m = new BrokerAgentManager({
        profileHash: () => hash,
        // The first ask (the resume check) finds no helper; later ones (the attach) do.
        client: () => {
          if (refuse > 0) {
            refuse--;
            throw new Error('the helper cannot be reached now');
          }
          return client;
        },
        startClient: async () => client,
        adapter: () => new CodexAdapter({ version: async () => '0.173.0' }),
        retryMs: 20,
        slowRetryMs: 50,
      });
      managers.push(m);
      const next = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T', resume: 'thread-1' });
      expect(refuse).toBe(0);
      expect(next).not.toBe(id);
      m.detachAll();
      // Two live brokers of the thread now (as after a refused resume, which records the thread at once): the
      // oldest is the one that holds it, so that is the one a later resume reaches.
      await until(async () => (await client.list()).find((b) => b.id === next)?.sessionId === 'thread-1', 'the second broker');
      const later = app();
      expect(await later.m.start({ projectId: 'p1', harness: 'codex', root, title: 'T', resume: 'thread-1' })).toBe(id);
      later.m.detachAll();
      await stopAll(root);
    });

    it('starts a new session for another thread, and attaches to the holder of the thread from any directory', async () => {
      const { root, id } = await holder();
      const { m } = app();
      const other = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T', resume: 'thread-9' });
      expect(other).not.toBe(id);
      // The thread's one writer runs in `root`; a resume naming another directory (the session's directory before or
      // after a `/cd`) reaches it, never a second app-server.
      const elsewhere = newRoot();
      expect(await m.start({ projectId: 'p1', harness: 'codex', root: elsewhere, title: 'T', resume: 'thread-1' })).toBe(id);
      expect(await brokersIn(elsewhere)).toEqual([]);
      m.detachAll();
      await stopAll(root);
    });
  });

  describe('a Claude resume of a session a live session already runs (two processes would interleave its transcript)', () => {
    const SID = '5f0c1e2a-0000-4000-8000-000000000001';
    const listing = (o: Partial<BrokerListing>): BrokerListing => ({
      id: 'broker-claude-1',
      sessionId: SID,
      projectId: 'p1',
      root: '/w/app',
      title: 'T',
      trustKeys: null,
      trustLevel: '',
      harness: 'claude',
      startedAt: '2026-12-17T00:00:00Z',
      pid: 1,
      live: true,
      reachable: true,
      attached: false,
      exited: false,
      exitCode: 0,
      nextSeq: 0,
      ...o,
    });
    /** A helper that lists `brokers` and records every start (refused, so nothing runs). */
    const rig = (brokers: () => Promise<BrokerListing[]>, owners: Record<string, string> = {}) => {
      const starts: Array<Record<string, unknown>> = [];
      const stub = {
        list: brokers,
        start: async (_id: string, spec: Record<string, unknown>) => {
          starts.push(spec);
          throw new Error('stub helper: not started');
        },
        attach: async () => {
          throw new Error('stub helper: no attach');
        },
      } as unknown as BrokerClient;
      const m = new BrokerAgentManager({
        profileHash: () => hash,
        client: () => stub,
        startClient: async () => stub,
        isDirectory: async () => true,
        adapter: () => new CodexAdapter(),
        // The window records: which project each agent's tab is (a moved or imported window keeps its origin label).
        windows: { owner: (_hostId, agentId) => owners[agentId] ?? null },
        retryMs: 20,
        slowRetryMs: 50,
      });
      managers.push(m);
      return { m, starts };
    };

    it('attaches to the oldest live, not-ended broker of that session instead of launching', async () => {
      const { m, starts } = rig(async () => [
        listing({ id: 'broker-claude-0', exited: true }), // its harness ended: not a holder
        listing({ id: 'broker-claude-1' }),
        listing({ id: 'broker-claude-2' }),
      ]);
      expect(await m.start({ projectId: 'p1', harness: 'claude', root: '/w/app', title: 'T', resume: SID })).toBe('broker-claude-1');
      expect(starts).toEqual([]);
      m.detachAll();
    });

    it('a resume that joins the running session says so and names the options it did not apply', async () => {
      const { m, starts } = rig(async () => [listing({ id: 'broker-claude-1' })]);
      const base = { projectId: 'p1', harness: 'claude' as const, root: '/w/app', title: 'T', resume: SID };
      expect(await m.startWith(base)).toEqual({ agentId: 'broker-claude-1', unapplied: [], attached: true });
      expect(await m.startWith({ ...base, permissions: { permissionMode: 'default' } })).toEqual({
        agentId: 'broker-claude-1',
        unapplied: ['approval'],
        attached: true,
      });
      // A model and an effort the harness reported on this host: named, and told back as not applied.
      vi.spyOn(m, 'startChoices').mockReturnValue({ models: [{ id: 'opus', label: 'Opus' }], efforts: [{ id: 'high', label: 'High' }] });
      expect(await m.startWith({ ...base, model: 'opus', effort: 'high' })).toEqual({
        agentId: 'broker-claude-1',
        unapplied: ['model', 'effort'],
        attached: true,
      });
      expect(starts).toEqual([]);
      m.detachAll();
    });

    it('attaches to a holder in another directory: the session id is the one writer, whatever the root (a /cd)', async () => {
      const { m, starts } = rig(async () => [listing({ id: 'broker-claude-a', root: '/w/other' })]);
      expect(await m.start({ projectId: 'p1', harness: 'claude', root: '/w/app', title: 'T', resume: SID })).toBe('broker-claude-a');
      expect(starts).toEqual([]);
      m.detachAll();
    });

    it('Pi still matches its directory: the same id in another directory is another session', async () => {
      const { m, starts } = rig(async () => [listing({ id: 'broker-pi-a', harness: 'pi', root: '/w/other' })]);
      await expect(m.start({ projectId: 'p1', harness: 'pi', root: '/w/app', title: 'T', resume: SID })).rejects.toThrow('not started');
      expect(starts).toHaveLength(1);
      expect(starts[0]).toMatchObject({ harness: 'pi', projectRoot: '/w/app' });
      m.detachAll();
    });

    it('launches when nothing matches (another harness or session, or not live) or the helper cannot list', async () => {
      const others = [
        listing({ id: 'broker-claude-c', harness: 'codex' }),
        listing({ id: 'broker-claude-d', sessionId: '5f0c1e2a-0000-4000-8000-000000000002' }),
        listing({ id: 'broker-claude-e', live: false }),
      ];
      const { m, starts } = rig(async () => others);
      await expect(m.start({ projectId: 'p1', harness: 'claude', root: '/w/app', title: 'T', resume: SID })).rejects.toThrow('not started');
      expect(starts).toHaveLength(1);
      expect(starts[0]).toMatchObject({ harness: 'claude', sessionId: SID, resume: true });
      const failing = rig(async () => {
        throw new Error('the helper cannot be reached now');
      });
      await expect(failing.m.start({ projectId: 'p1', harness: 'claude', root: '/w/app', title: 'T', resume: SID })).rejects.toThrow('not started');
      expect(failing.starts).toHaveLength(1);
    });

    // The lookup is per HOST: the project a broker stores is only where it was started. A broker whose
    // stored project differs is still the one writer of its session.
    for (const harness of ['claude', 'codex'] as const) {
      it(`${harness}: a broker started under another project whose window is this project's is attached, never a second writer`, async () => {
        const { m, starts } = rig(async () => [listing({ id: 'broker-moved', projectId: 'p-origin', harness })], { 'broker-moved': 'p1' });
        expect(await m.start({ projectId: 'p1', harness, root: '/w/app', title: 'T', resume: SID })).toBe('broker-moved');
        expect(starts).toEqual([]);
        // It is one of p1's sessions, and not its origin's.
        expect((await m.list('p1')).map((h) => h.agentId)).toEqual(['broker-moved']);
        expect(await m.list('p-origin')).toEqual([]);
        m.detachAll();
      });

      it(`${harness}: a session another project's tab runs on the host is refused, never started a second time`, async () => {
        const { m, starts } = rig(async () => [listing({ id: 'broker-theirs', projectId: 'p2', harness })]);
        await expect(m.start({ projectId: 'p1', harness, root: '/w/app', title: 'T', resume: SID })).rejects.toThrow(HELD_ELSEWHERE);
        expect(starts).toEqual([]);
      });
    }
  });

  it('the harness ending leaves the session shown as ended, and a restart resumes the thread under the same id', async () => {
    const { m } = app();
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    await m.send(ref(id), 'hello');
    await until(() => (m.snapshot(ref(id))?.entries.length ?? 0) > 0, 'a turn');
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
    await m.send(ref(id), 'quit');
    await until(() => m.snapshot(ref(id))?.state === 'ended', 'the ended state');
    await until(async () => (await client.list()).find((b) => b.id === id)?.exited === true, 'the helper to see the exit');
    // The view does not attach again to a harness that ended.
    await new Promise((r) => setTimeout(r, 300));
    expect(m.snapshot(ref(id))?.state).toBe('ended');
    await m.restart(ref(id));
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'the restarted session');
    expect(fakeLog(root).some((l) => l.includes('"method":"thread/resume"') && l.includes('thread-1'))).toBe(true);
    expect((await m.list('p1')).filter((h) => h.agentId === id)).toHaveLength(1);
    await m.close(ref(id));
  });

  it('an isolated run stops the sessions it started, and no other', async () => {
    const { m } = app();
    const mine = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 'mine' });
    await until(() => m.snapshot(ref(mine))?.state === 'idle', 'idle');
    const earlier = app();
    const theirs = await earlier.m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 'theirs' });
    await until(() => earlier.m.snapshot(ref(theirs))?.state === 'idle', 'idle');
    earlier.m.detachAll();
    expect(m.ownCount()).toBe(1);
    await m.stopAllOwn();
    const left = (await client.list()).map((b) => b.id);
    expect(left).toContain(theirs);
    expect(left).not.toContain(mine);
    await client.stop(theirs);
  });

  it('a view that another attach replaced is rebuilt from the helper, and the session carries on', async () => {
    const { m } = app();
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    // The helper serves one attach at a time: this one ends the app's.
    const listed = (await client.list()).find((b) => b.id === id)!;
    const intruder = await client.attach(id, Math.max(0, listed.nextSeq - 1), { onEvent: () => undefined, onClose: () => undefined, onGap: () => undefined } as unknown as AttachHandlers);
    const intruded = client.froms.get(id)!.length; // the intruder's own attach is the last one so far
    await until(() => client.froms.get(id)!.length > intruded, 'the app to attach again');
    intruder.close();
    await until(() => m.snapshot(ref(id))?.link === 'attached' && m.snapshot(ref(id))?.state === 'idle', 'the rebuilt view');
    expect(await m.send(ref(id), 'hello')).toMatchObject({ ok: true });
    await until(() => (m.snapshot(ref(id))?.entries.length ?? 0) > 0, 'a turn on the rebuilt view');
    await m.close(ref(id));
  });

  it('queues a message behind a waiting turn, shows it in the view and takes it back through the view', async () => {
    const { m, pushes } = app();
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'q' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'an idle session');
    expect(await m.send(ref(id), 'approve this')).toMatchObject({ ok: true });
    await until(() => m.snapshot(ref(id))?.state === 'waiting', 'the waiting approval');
    expect(await m.send(ref(id), 'second')).toMatchObject({ ok: true, note: expect.stringContaining('queued') });
    expect(await m.send(ref(id), 'third')).toMatchObject({ ok: true });
    const queued = m.snapshot(ref(id))!.queue;
    expect(queued.map((q) => q.text)).toEqual(['second', 'third']);
    const reply = await m.cancelQueued(ref(id), queued[0]!.id);
    expect(reply).toEqual({ ok: true, text: 'second' });
    expect(m.snapshot(ref(id))!.queue).toEqual([queued[1]]);
    // The renderer is told through the same push stream as every other event.
    const last = pushes.filter((p) => 'event' in p && p.agentId === id && p.event.type === 'queue').at(-1);
    expect(last && 'event' in last ? last.event : null).toEqual({ type: 'queue', items: [queued[1]] });
    expect(await m.cancelQueued(ref(id), queued[0]!.id)).toMatchObject({ ok: false });
    await m.close(ref(id));
  });

  it('a long or odd title is clipped to what the helper takes, and the session still starts', async () => {
    const odd = `${'界'.repeat(150)}\u001b[31m\n${'😀'.repeat(40)}`;
    expect(Buffer.byteLength(clipTitle(odd))).toBeLessThanOrEqual(200);
    expect([...clipTitle(odd)].every((c) => c.codePointAt(0)! >= 0x20)).toBe(true);
    expect(clipTitle('a\u0085b')).toBe('a b');
    const { m } = app();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: odd });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    expect((await m.list('p1')).find((h) => h.agentId === id)?.title).toBe(clipTitle(odd));
    await m.close(ref(id));
  });

  it('a restart that cannot start leaves the session as it was', async () => {
    const { m } = app();
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    await m.send(ref(id), 'quit');
    await until(() => m.snapshot(ref(id))?.state === 'ended', 'ended');
    const broken = new BrokerAgentManager({
      profileHash: () => hash, client: () => client,
      startClient: async () => { throw new Error('no helper to start in'); },
      adapter: () => new CodexAdapter({ version: async () => '0.173.0' }),
    });
    managers.push(broken);
    broken.attach(ref(id));
    await until(() => broken.snapshot(ref(id))?.state === 'ended', 'the ended view');
    await expect(broken.restart(ref(id))).rejects.toThrow('no helper');
    expect((await client.list()).find((b) => b.id === id)).toMatchObject({ exited: true }); // not stopped
    await m.restart(ref(id));
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'restarted');
    await m.close(ref(id));
  });

  it('the attention inbox hears an end only from the helper; main announces its own stops (close, restart)', async () => {
    const log: string[] = [];
    const ends: SessionEndObserver = {
      expectEnd: (r) => log.push(`expect ${r.agentId}`),
      cancelExpectEnd: (r) => log.push(`cancel ${r.agentId}`),
      ended: (r, why) => log.push(`ended ${r.agentId} ${why}`),
    };
    const { m } = app(undefined, undefined, ends);
    const id = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    // A lost channel: the view ends while the session lives on, and main attaches again. No end is reported.
    const listed = (await client.list()).find((b) => b.id === id)!;
    const intruder = await client.attach(id, Math.max(0, listed.nextSeq - 1), { onEvent: () => undefined, onClose: () => undefined, onGap: () => undefined } as unknown as AttachHandlers);
    const intruded = client.froms.get(id)!.length;
    await until(() => client.froms.get(id)!.length > intruded, 'the app to attach again');
    intruder.close();
    await until(() => m.snapshot(ref(id))?.link === 'attached' && m.snapshot(ref(id))?.state === 'idle', 'the rebuilt view');
    expect(log).toEqual([]);
    // The harness exits: the helper's listing says so, and that is reported once.
    await m.send(ref(id), 'quit');
    await until(() => log.length > 0, 'the end to be reported');
    expect(log).toEqual([`ended ${id} The session ended`]);
    // A restart and a close are main's own stops: announced before the stop. A restart drops the old view, which
    // never reports that end, so the announcement is taken back (it must not excuse the new session's end).
    log.length = 0;
    await m.restart(ref(id));
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'restarted');
    expect(log).toEqual([`expect ${id}`, `cancel ${id}`]);
    log.length = 0;
    await m.close(ref(id));
    expect(log[0]).toBe(`expect ${id}`);
    expect(log.some((l) => l.startsWith('ended') || l.startsWith('cancel'))).toBe(false);
    // A session the helper no longer has is reported as not running.
    m.attach(ref('nosuchsession02'));
    await until(() => m.snapshot(ref('nosuchsession02'))?.link === 'not-running', 'not-running');
    expect(log).toContain('ended nosuchsession02 The session is no longer running');
  });

  it('a restarted session that ends soon after is a problem in the inbox (the restart excuses only its own stop)', async () => {
    const ledger = new AttentionLedger({ isWindowFocused: () => false });
    const { m } = app(undefined, undefined, {
      expectEnd: (r) => ledger.expectEnd(r),
      cancelExpectEnd: (r) => ledger.cancelExpectEnd(r),
      ended: (r, why) => ledger.sessionEnded(r, why),
    });
    m.setStatusListener((p) => ledger.apply(p));
    const id = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    // The first run's harness exits: a problem, which the user dismisses and answers with Restart.
    await m.send(ref(id), 'quit');
    await until(() => ledger.snapshot().items.length > 0, 'the first problem');
    ledger.dismiss(ledger.snapshot().items[0]!.id);
    await m.restart(ref(id));
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'restarted');
    expect(ledger.snapshot().items).toEqual([]);
    // Well within the 30 s an announced end is excused for: the new session's harness exits.
    await m.send(ref(id), 'quit');
    await until(() => ledger.snapshot().items.length > 0, 'the problem');
    expect(ledger.snapshot().items).toMatchObject([{ kind: 'problem', reason: 'stopped', agentId: id }]);
    await m.close(ref(id));
  });

  it('a close whose stop is refused or fails through the view takes back the end it announced', async () => {
    const log: string[] = [];
    const { m } = app(undefined, undefined, {
      expectEnd: (r) => log.push(`expect ${r.agentId}`),
      cancelExpectEnd: (r) => log.push(`cancel ${r.agentId}`),
      ended: (r) => log.push(`ended ${r.agentId}`),
    });
    const id = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 'T' });
    await until(() => m.snapshot(ref(id))?.link === 'attached' && m.snapshot(ref(id))?.state === 'idle', 'attached');
    const issue = vi.spyOn(m as unknown as { issue: (...a: unknown[]) => Promise<unknown> }, 'issue');
    issue.mockResolvedValueOnce({ ok: false, error: 'the harness refused' });
    await expect(m.close(ref(id))).rejects.toThrow(/refused/);
    expect(log).toEqual([`expect ${id}`, `cancel ${id}`]);
    log.length = 0;
    issue.mockRejectedValueOnce(new Error('the view broke'));
    await expect(m.close(ref(id))).rejects.toThrow(/view broke/);
    expect(log).toEqual([`expect ${id}`, `cancel ${id}`]);
    issue.mockRestore();
    await m.close(ref(id));
  });

  it('a stop the helper refuses takes back the end it announced to the inbox', async () => {
    const log: string[] = [];
    const refusing = {
      list: async () => [{ id: 'refusestop01', projectId: 'p1', harness: 'codex', live: true }],
      stop: async () => Promise.reject(new Error('permission denied')),
    };
    const m = new BrokerAgentManager({
      profileHash: () => hash,
      client: () => refusing as never,
      startClient: async () => refusing as never,
      adapter: () => new CodexAdapter({ version: async () => '0.173.0' }),
      ends: {
        expectEnd: (r) => log.push(`expect ${r.agentId}`),
        cancelExpectEnd: (r) => log.push(`cancel ${r.agentId}`),
        ended: (r) => log.push(`ended ${r.agentId}`),
      },
    });
    await expect(m.close(ref('refusestop01'))).rejects.toThrow(/permission denied/);
    expect(log).toEqual(['expect refusestop01', 'cancel refusestop01']);
  });

  it('a session the helper does not have is not running, and attaching to it does not loop', async () => {
    const { m } = app();
    m.attach(ref('nosuchsession01'));
    await until(() => m.snapshot(ref('nosuchsession01'))?.link === 'not-running', 'not-running');
  });

  it("a rewind's holder count includes a second view of the same harness session in this run, besides the helper's brokers", async () => {
    // The stand-in codex names every thread `thread-1`: two tabs, one harness session.
    const { m } = app();
    const a = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 'A' });
    const b = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 'B' });
    for (const id of [a, b]) await until(() => m.snapshot(ref(id))?.session?.sessionId === 'thread-1', `the thread of ${id}`);
    await until(async () => (await client.list()).find((x) => x.id === b)?.sessionId === 'thread-1', 'the thread id in the helper');
    // Live brokers of that session other than A's, of any test run on this helper.
    const brokers = (await client.list()).filter((x) => x.harness === 'codex' && x.sessionId === 'thread-1' && x.live && !x.exited && x.id !== a).length;
    expect(brokers).toBeGreaterThan(0);
    // This run also holds B's view of it.
    expect(await m.otherHolders(ref(a), 'codex', 'thread-1')).toBe(brokers + 1);
    // Another app run holds no view: the helper's brokers only.
    expect(await app().m.otherHolders(ref(a), 'codex', 'thread-1')).toBe(brokers);
    await m.close(ref(a));
    await m.close(ref(b));
  });
});

describe('restart authorizer', () => {
  it('changes nothing when the authorizer refuses (consent withdrawn)', async () => {
    const { m } = app();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    await m.send(ref(id), 'quit');
    await until(() => m.snapshot(ref(id))?.state === 'ended', 'ended');
    await expect(
      m.restart(ref(id), async () => {
        throw new Error('agent-consent-required: x');
      }),
    ).rejects.toThrow(/agent-consent-required/);
    expect(m.snapshot(ref(id))?.state).toBe('ended');
    await m.close(ref(id));
  });

  it('starts the new session in the root the authorizer resolved', async () => {
    const { m } = app();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    await m.send(ref(id), 'quit');
    await until(() => m.snapshot(ref(id))?.state === 'ended', 'ended');
    const resolved = newRoot();
    let asked: unknown[] = [];
    await m.restart(ref(id), async (h, r) => {
      asked = [h, r];
      return resolved;
    });
    expect(asked[0]).toBe('codex');
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'restarted');
    expect((await client.list()).find((b) => b.id === id)?.root).toBe(resolved);
    await m.close(ref(id));
  });
});

describe('the per-host status feed', () => {
  const statusOf = (m: BrokerAgentManager, id: string) => m.statuses('p1').find((e) => e.agentId === id)?.attention;
  const feed = (m: BrokerAgentManager) => {
    const out: AgentStatusPush[] = [];
    m.setStatusListener((p) => out.push(p));
    return out;
  };

  it('publishes running, needs-you, idle and ended with the project on the wire, without a repeat', async () => {
    const { m } = app();
    const out = feed(m);
    const id = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 't' });
    await until(() => statusOf(m, id)?.state === 'idle', 'idle');
    await m.send(ref(id), 'approve');
    await until(() => statusOf(m, id)?.state === 'needs-you', 'needs you');
    expect(statusOf(m, id)).toMatchObject({ pending: 1 });
    const pending = m.snapshot(ref(id))!.pending[0]! as AgentApproval;
    await m.approve(ref(id), pending.requestId, pending.choices[0]!.id);
    await until(() => statusOf(m, id)?.state !== 'needs-you', 'answered');
    await m.send(ref(id), 'quit');
    await until(() => statusOf(m, id)?.state === 'ended', 'ended');
    expect(out.every((p) => p.projectId === 'p1' && p.agentId === id)).toBe(true);
    const revs = out.map((p) => p.attention!.rev);
    expect(revs).toEqual([...revs].sort((x, y) => x - y));
    expect(new Set(revs).size).toBe(revs.length);
    const keys = out.map((p) => `${p.attention!.state}/${p.attention!.pending}/${p.attention!.link}`);
    expect(keys.every((k, i) => i === 0 || k !== keys[i - 1])).toBe(true);
    await m.close(ref(id));
  });

  it('watchProject attaches every listed session with no view mounted, and a restart of the app sees the approval', async () => {
    const first = app();
    const id = await first.m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 't' });
    await until(() => first.m.snapshot(ref(id))?.state === 'idle', 'idle');
    await first.m.send(ref(id), 'approve');
    await until(() => (first.m.snapshot(ref(id))?.pending.length ?? 0) === 1, 'the approval');
    first.m.detachAll();
    const { m } = app();
    expect(m.statuses('p1')).toEqual([]);
    const entries = await m.watchProject('p1');
    expect(entries.map((e) => e.agentId)).toContain(id);
    await until(() => statusOf(m, id)?.state === 'needs-you', 'needs you again');
    const out = feed(m);
    await m.watchProject('p1'); // idempotent
    expect(out).toEqual([]);
    expect(await m.watchProject('p2')).toEqual([]);
    await m.close(ref(id));
  });

  it('tells the feed when a tab was closed for good, and not on a plain detach', async () => {
    const { m } = app();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 't' });
    await until(() => statusOf(m, id)?.state === 'idle', 'idle');
    const out = feed(m);
    m.detachProject('p1');
    expect(out).toEqual([]);
    m.attach(ref(id));
    await until(() => statusOf(m, id)?.link === 'attached', 'attached');
    out.length = 0;
    await m.close(ref(id));
    expect(out.at(-1)).toEqual({ projectId: 'p1', agentId: id, attention: null });
  });

  it('keeps revisions rising across a detach and reattach of the same session', async () => {
    const { m } = app();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 't' });
    await until(() => statusOf(m, id)?.state === 'idle', 'idle');
    const before = statusOf(m, id)!.rev;
    m.detachProject('p1');
    m.attach(ref(id));
    await until(() => statusOf(m, id)?.link === 'attached', 'reattached');
    expect(statusOf(m, id)!.rev).toBeGreaterThan(before);
    await m.close(ref(id));
  });
});

describe('a project on another host', () => {
  it("uses that project's helper for everything and its host's directory check, and does not mix projects", async () => {
    const asked: string[] = [];
    const dirs: Array<[string, string]> = [];
    const m = new BrokerAgentManager({
      profileHash: () => hash,
      client: (projectId) => {
        asked.push(projectId);
        return client;
      },
      startClient: async (projectId) => {
        asked.push(`start:${projectId}`);
        return client;
      },
      isDirectory: async (projectId, root) => {
        dirs.push([projectId, root]);
        return projectId !== 'r-missing';
      },
      adapter: () => new CodexAdapter({ version: async () => '0.173.0' }),
      retryMs: 20,
      slowRetryMs: 50,
    });
    managers.push(m);
    // The directory is the host's: the local file system is never asked.
    await expect(m.start({ projectId: 'r-missing', harness: 'codex', root: '/host/only', title: 't' })).rejects.toThrow('not a directory');
    expect(dirs).toEqual([['r-missing', '/host/only']]);
    const root = newRoot();
    const id = await m.start({ projectId: 'r1', harness: 'codex', root, title: 'T' });
    const at = (): { projectId: string; agentId: string } => ({ projectId: 'r1', agentId: id });
    await until(() => m.snapshot(at())?.state === 'idle', 'idle');
    expect(asked).toContain('start:r1');
    expect(asked.filter((a) => a === 'r1').length).toBeGreaterThan(0);
    expect(asked.every((a) => a === 'r1' || a === 'start:r1')).toBe(true);
    expect((await m.list('r1')).map((h) => h.agentId)).toContain(id);
    // Another project of the same profile does not list it, and cannot close it.
    expect(await m.list('r2')).toEqual([]);
    await expect(m.close({ projectId: 'r2', agentId: id })).rejects.toThrow('another project');
    await m.close(at());
  });

  it("reads a project's harness status config through that project's helper, and answers none when it cannot", async () => {
    const asked: string[] = [];
    let reply: () => Promise<{ found: boolean; text: string }> = async () => ({ found: true, text: 'version: 1\nclaude:\n  lines: [[model, bogus]]\n' });
    const m = new BrokerAgentManager({
      profileHash: () => hash,
      client: (projectId) => {
        asked.push(projectId);
        return { harnessConfig: () => reply() } as never;
      },
      startClient: async () => client,
      adapter: () => new CodexAdapter({ version: async () => '0.173.0' }),
    });
    managers.push(m);
    const got = await m.harnessStatus('r1');
    expect(got.config?.claude?.lines).toEqual([['model']]);
    expect(got.notices.join()).toContain('bogus');
    expect(asked).toEqual(['r1']);
    reply = async () => ({ found: false, text: '' });
    expect(await m.harnessStatus('r1')).toEqual({ config: null, notices: [] });
    // A helper too old to know the command, or an unreachable host: no config, no error.
    reply = async () => {
      throw new Error('invalid command');
    };
    expect(await m.harnessStatus('r1')).toEqual({ config: null, notices: [] });
  });

  it("lists a project's earlier sessions through that project's helper only", async () => {
    const asked: string[] = [];
    const threads = vi.fn(async (harness: string, cwd: string) => [{ id: `${harness}-1`, title: cwd, updatedAt: 9 }]);
    const m = new BrokerAgentManager({
      profileHash: () => hash,
      client: (projectId) => {
        asked.push(projectId);
        return { threads } as never;
      },
      startClient: async () => client,
      adapter: () => new CodexAdapter({ version: async () => '0.173.0' }),
    });
    managers.push(m);
    await expect(m.hostSessions('r1', 'codex', '/srv/app')).resolves.toEqual([{ id: 'codex-1', title: '/srv/app', updatedAt: 9 }]);
    expect(threads).toHaveBeenCalledWith('codex', '/srv/app', undefined);
    expect(asked).toEqual(['r1']);
    // Pi's session files are read by the helper too (Pi has no listing command), and the archived list is asked as such.
    await m.hostSessions('r1', 'pi', '/srv/app');
    expect(threads).toHaveBeenLastCalledWith('pi', '/srv/app', undefined);
    await m.hostSessions('r1', 'codex', '/srv/app', { archived: true });
    expect(threads).toHaveBeenLastCalledWith('codex', '/srv/app', { archived: true });
  });

  it('a project whose helper cannot be reached now stays connecting with the reason, and attaches once it can', async () => {
    let reachable = false;
    const m = new BrokerAgentManager({
      profileHash: () => hash,
      client: () => {
        if (!reachable) throw new Error('the project is not connected');
        return client;
      },
      startClient: async () => client,
      adapter: () => new CodexAdapter({ version: async () => '0.173.0' }),
      retryMs: 20,
      slowRetryMs: 30,
    });
    managers.push(m);
    const id = await (async () => {
      reachable = true;
      const agentId = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 'T' });
      await until(() => m.snapshot({ projectId: 'p1', agentId })?.state === 'idle', 'idle');
      m.detachAll();
      return agentId;
    })();
    reachable = false;
    m.attach({ projectId: 'p1', agentId: id });
    await until(() => m.snapshot({ projectId: 'p1', agentId: id })?.linkDetail === 'the project is not connected', 'the reason');
    expect(m.snapshot({ projectId: 'p1', agentId: id })?.link).toBe('connecting');
    reachable = true;
    await until(() => m.snapshot({ projectId: 'p1', agentId: id })?.link === 'attached', 'attached once reachable');
    await m.close({ projectId: 'p1', agentId: id });
  });
});

/**
 * The New agent dialog's start (`startWith`; main's IPC checked the approval first): the chosen approval takes the
 * Preferences default's place and is the session's permission record; a model and an effort are taken only from what
 * a session of the harness reported on this host in this run, and are set on the started session only.
 */
describe("a start with the dialog's options (real helper, stand-in codex)", () => {
  /** A directory whose codex lists its models. */
  const rootWithModels = (): string => {
    const root = newRoot();
    writeFileSync(join(root, 'with-models'), '');
    return root;
  };
  const threadStart = (root: string) => JSON.parse(fakeLog(root).find((l) => l.includes('"method":"thread/start"'))!).params as Record<string, unknown>;
  const turnStarts = (root: string) =>
    fakeLog(root)
      .filter((l) => l.includes('"method":"turn/start"'))
      .map((l) => (JSON.parse(l) as { params: Record<string, unknown> }).params);

  it('the chosen approval starts the session and is its permission record, in place of the Preferences default', async () => {
    const record = memoryPermissionRecord();
    const { m } = app(() => DEFAULT_AGENT_PERMISSIONS, record);
    const root = newRoot();
    const started = await m.startWith({ projectId: 'p1', harness: 'codex', root, title: 'T', permissions: { approvalPolicy: 'on-request', sandbox: 'read-only' } });
    const id = started.agentId;
    expect(started.unapplied).toEqual([]);
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    expect(threadStart(root)).toMatchObject({ approvalPolicy: 'on-request', sandbox: 'read-only', approvalsReviewer: 'user' });
    expect(m.snapshot(ref(id))?.settings.find((st) => st.id === 'permissions')?.current).toBe('read-only');
    expect(record.get(id)).toEqual({ approvalPolicy: 'on-request', sandbox: 'read-only', approvalsReviewer: 'user' });
    await m.close(ref(id));
  });

  it('a model or effort no session reported on this host is refused before anything is started', async () => {
    const { m } = app();
    const root = newRoot();
    const before = (await client.list()).length;
    expect(m.startChoices('p1', 'codex')).toEqual({ models: [], efforts: [] });
    await expect(m.startWith({ projectId: 'p1', harness: 'codex', root, title: 'T', model: 'gpt-b' })).rejects.toThrow(/model is not one/);
    await expect(m.startWith({ projectId: 'p1', harness: 'codex', root, title: 'T', effort: 'high' })).rejects.toThrow(/effort is not one/);
    expect((await client.list()).length).toBe(before);
    expect(fakeLog(root)).toEqual([]);
  });

  it('a reported model and effort are set on the started session only, and what a session never reports is answered as unapplied', async () => {
    const { m } = app(undefined, undefined, undefined, undefined, 400);
    // A first session reports what Codex offers on this host: only then can a start name one.
    const first = await m.start({ projectId: 'p1', harness: 'codex', root: rootWithModels(), title: 'T' });
    const opened = [first];
    await until(() => m.startChoices('p1', 'codex').efforts.length > 0, 'the reported models and efforts');
    expect(m.startChoices('p1', 'codex')).toEqual({
      models: [
        { id: 'gpt-a', label: 'GPT-A' },
        { id: 'gpt-b', label: 'GPT-B' },
      ],
      efforts: [
        { id: 'low', label: expect.any(String) },
        { id: 'high', label: expect.any(String) },
      ],
    });
    // Another harness on the same host reported nothing.
    expect(m.startChoices('p1', 'claude')).toEqual({ models: [], efforts: [] });
    await expect(m.startWith({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 'T', model: 'gpt-z' })).rejects.toThrow(/model is not one/);

    const root = rootWithModels();
    const started = await m.startWith({ projectId: 'p1', harness: 'codex', root, title: 'T', model: 'gpt-b', effort: 'high' });
    expect(started.unapplied).toEqual([]);
    const id = started.agentId;
    opened.push(id);
    expect(m.snapshot(ref(id))?.session?.setup.model).toBe('gpt-b');
    expect(m.snapshot(ref(id))?.settings.find((st) => st.id === 'effort')?.current).toBe('high');
    // The first session keeps its own: the choice is the started session's only.
    expect(m.snapshot(ref(first))?.session?.setup.model).not.toBe('gpt-b');
    await m.send(ref(id), 'hello');
    await until(() => turnStarts(root).length > 0, 'the turn');
    expect(turnStarts(root)[0]).toMatchObject({ model: 'gpt-b', effort: 'high' });

    // A session whose codex lists no model never reports the named one: it runs with its own, and the start says so.
    const bare = newRoot();
    const plain = await m.startWith({ projectId: 'p1', harness: 'codex', root: bare, title: 'T', model: 'gpt-b', effort: 'high' });
    opened.push(plain.agentId);
    expect(plain.unapplied).toEqual(['model', 'effort']);
    await until(() => m.snapshot(ref(plain.agentId))?.state === 'idle', 'idle');
    await m.send(ref(plain.agentId), 'hello');
    await until(() => turnStarts(bare).length > 0, 'the turn');
    expect(turnStarts(bare)[0]).not.toHaveProperty('model');
    for (const a of opened) await m.close(ref(a));
  });
});

describe('permission mode at start', () => {
  const prefs = (codex: AgentPermissions['codex']): (() => AgentPermissions) => () => ({ ...DEFAULT_AGENT_PERMISSIONS, codex });

  it('a new session starts with the Preferences default, and a restart keeps the mode the pane chose', async () => {
    const { m } = app(prefs({ approvalPolicy: 'untrusted', sandbox: 'read-only' }));
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    const start = fakeLog(root).find((l) => l.includes('"method":"thread/start"'))!;
    expect(JSON.parse(start).params).toMatchObject({ approvalPolicy: 'untrusted', sandbox: 'read-only', approvalsReviewer: 'user' });
    expect(m.snapshot(ref(id))?.session?.setup).toMatchObject({ permissionMode: 'untrusted', sandbox: 'readOnly' });
    // The Preferences pair is no preset: the one picker names it by its values.
    expect(m.snapshot(ref(id))?.settings.find((st) => st.id === 'permissions')?.current).toBe('custom:untrusted:read-only:user');
    // Chosen in the pane for this session (main's IPC gate confirmed it), then the harness ends: the restart starts with the choice.
    expect(await m.setSetting(ref(id), 'permissions', 'full-access')).toMatchObject({ ok: true });
    await until(() => m.snapshot(ref(id))?.settings.find((st) => st.id === 'permissions')?.current === 'full-access', 'the choice');
    await m.send(ref(id), 'hello');
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
    await m.send(ref(id), 'quit');
    await until(() => m.snapshot(ref(id))?.state === 'ended', 'ended');
    await until(async () => (await client.list()).find((b) => b.id === id)?.exited === true, 'the exit');
    await m.restart(ref(id));
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'restarted');
    const resume = fakeLog(root).find((l) => l.includes('"method":"thread/resume"'))!;
    expect(JSON.parse(resume).params).toMatchObject({ approvalPolicy: 'never', sandbox: 'danger-full-access', approvalsReviewer: 'user' });
    await m.close(ref(id));
  });

  const resumes = (root: string) =>
    fakeLog(root)
      .filter((l) => l.includes('"method":"thread/resume"'))
      .map((l) => (JSON.parse(l) as { params: Record<string, unknown> }).params);

  it('a manager given no Preferences reader starts a new session at Ask, never the shipped Auto-review', async () => {
    const record = memoryPermissionRecord();
    const { m } = app(undefined, record);
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    const start = fakeLog(root).find((l) => l.includes('"method":"thread/start"'))!;
    expect(JSON.parse(start).params).toMatchObject({ approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'user' });
    expect(record.get(id)).toEqual({ approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'user' });
    await m.close(ref(id));
  });

  it('with the shipped default in force (a fresh profile, or a converted one) a new Codex session starts with Auto-review, recorded; a session with no record never gets it', async () => {
    const record = memoryPermissionRecord();
    const shipped = (): AgentPermissions => DEFAULT_AGENT_PERMISSIONS;
    const { m } = app(shipped, record);
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    const start = fakeLog(root).find((l) => l.includes('"method":"thread/start"'))!;
    expect(JSON.parse(start).params).toMatchObject({ approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' });
    expect(m.snapshot(ref(id))?.settings.find((st) => st.id === 'permissions')?.current).toBe('auto-review');
    expect(m.snapshot(ref(id))?.session?.setup.reviewer).toBe('auto_review');
    expect(record.get(id)).toEqual({ approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' });
    await m.send(ref(id), 'hello');
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
    m.detachAll();
    // A later app run that has no record of the session (and the same shipped default): the strictest values with
    // the user answering, never the shipped Auto-review. A fallback is never the default.
    const { m: next } = app(shipped, memoryPermissionRecord());
    next.attach(ref(id));
    await until(() => next.snapshot(ref(id))?.state === 'idle', 'the reattached session');
    expect(resumes(root).at(-1)).toMatchObject({ threadId: 'thread-1', approvalPolicy: 'untrusted', sandbox: 'read-only', approvalsReviewer: 'user' });
    expect(JSON.stringify(next.snapshot(ref(id))?.entries)).toContain('were not known');
    await next.close(ref(id));
  });

  it('a session started under a stored Ask keeps its own record when the Preferences default is the shipped Auto-review', async () => {
    const record = memoryPermissionRecord();
    const { m } = app(prefs({ approvalPolicy: 'on-request', sandbox: 'workspace-write' }), record);
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    expect(JSON.parse(fakeLog(root).find((l) => l.includes('"method":"thread/start"'))!).params).toMatchObject({ approvalsReviewer: 'user' });
    const stored = record.get(id);
    await m.send(ref(id), 'hello');
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
    m.detachAll();
    const { m: next } = app(() => DEFAULT_AGENT_PERMISSIONS, record);
    next.attach(ref(id));
    await until(() => next.snapshot(ref(id))?.state === 'idle', 'the reattached session');
    expect(resumes(root).at(-1)).toMatchObject({ threadId: 'thread-1', approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'user' });
    expect(next.snapshot(ref(id))?.settings.find((st) => st.id === 'permissions')?.current).toBe('ask');
    // The record is not rewritten by the reattach.
    expect(record.get(id)).toEqual(stored);
    await next.close(ref(id));
  });

  it('an app restart resumes a found session with its confirmed mode, never the Preferences default', async () => {
    const record = memoryPermissionRecord();
    const { m } = app(prefs({ approvalPolicy: 'on-request', sandbox: 'workspace-write' }), record);
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    expect(await m.setSetting(ref(id), 'permissions', 'read-only')).toMatchObject({ ok: true });
    expect(record.get(id)).toEqual({ approvalPolicy: 'on-request', sandbox: 'read-only', approvalsReviewer: 'user' });
    await m.send(ref(id), 'hello');
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
    m.detachAll();
    // A new app run whose Preferences now say "never ask".
    const { m: next } = app(prefs({ approvalPolicy: 'never', sandbox: 'danger-full-access' }), record);
    next.attach(ref(id));
    await until(() => next.snapshot(ref(id))?.state === 'idle', 'the reattached session');
    expect(resumes(root).at(-1)).toMatchObject({ threadId: 'thread-1', approvalPolicy: 'on-request', sandbox: 'read-only' });
    expect(next.snapshot(ref(id))?.session?.setup.sandbox).toBe('readOnly');
    expect(next.snapshot(ref(id))?.settings.find((st) => st.id === 'permissions')?.current).toBe('read-only');
    await next.close(ref(id));
    expect(record.get(id)).toBeUndefined();
  });

  it('with no view and no record, an app restart resumes with the strictest values and says so', async () => {
    const { m } = app(prefs({ approvalPolicy: 'never', sandbox: 'workspace-write' }), memoryPermissionRecord());
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    await m.send(ref(id), 'hello');
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
    m.detachAll();
    const { m: next } = app(prefs({ approvalPolicy: 'never', sandbox: 'danger-full-access' }), memoryPermissionRecord());
    next.attach(ref(id));
    await until(() => next.snapshot(ref(id))?.state === 'idle', 'the reattached session');
    expect(resumes(root).at(-1)).toMatchObject({ approvalPolicy: 'untrusted', sandbox: 'read-only' });
    const view = next.snapshot(ref(id))!;
    expect(view.session?.setup.permissionMode).toBe('untrusted');
    expect(JSON.stringify(view.entries)).toContain('were not known');
    await next.close(ref(id));
  });

  it('a confirmed Codex Auto-review preset is recorded and a later app run resumes with it', async () => {
    const record = memoryPermissionRecord();
    const { m } = app(prefs({ approvalPolicy: 'on-request', sandbox: 'workspace-write' }), record);
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    // A new session never starts with it: the user is asked.
    expect(JSON.parse(fakeLog(root).find((l) => l.includes('"method":"thread/start"'))!).params).toMatchObject({ approvalsReviewer: 'user' });
    expect(record.get(id)?.approvalsReviewer ?? 'user').toBe('user');
    // (main's IPC gate confirmed it before this call)
    expect(await m.setSetting(ref(id), 'permissions', 'auto-review')).toMatchObject({ ok: true });
    expect(record.get(id)).toEqual({ approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' });
    await m.send(ref(id), 'hello');
    await until(() => m.snapshot(ref(id))?.session?.setup.reviewer === 'auto_review', 'the applied reviewer');
    const turn = fakeLog(root).find((l) => l.includes('"method":"turn/start"'))!;
    expect(JSON.parse(turn).params).toMatchObject({ approvalsReviewer: 'auto_review' });
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
    m.detachAll();
    const { m: next } = app(prefs({ approvalPolicy: 'on-request', sandbox: 'workspace-write' }), record);
    next.attach(ref(id));
    await until(() => next.snapshot(ref(id))?.state === 'idle', 'the reattached session');
    expect(resumes(root).at(-1)).toMatchObject({ threadId: 'thread-1', approvalsReviewer: 'auto_review' });
    expect(next.snapshot(ref(id))?.settings.find((st) => st.id === 'permissions')?.current).toBe('auto-review');
    await next.close(ref(id));
  });

  it('a Preferences Auto-review default starts a new Codex session with auto_review, and a reattach keeps each session its own record', async () => {
    const record = memoryPermissionRecord();
    const autoReview = prefs({ approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' });
    // A session started under the old default (no reviewer in Preferences: the user answers).
    const { m: before } = app(prefs({ approvalPolicy: 'on-request', sandbox: 'workspace-write' }), record);
    const rootOld = newRoot();
    const old = await before.start({ projectId: 'p1', harness: 'codex', root: rootOld, title: 'T' });
    await until(() => before.snapshot(ref(old))?.state === 'idle', 'idle');
    expect(JSON.parse(fakeLog(rootOld).find((l) => l.includes('"method":"thread/start"'))!).params).toMatchObject({ approvalsReviewer: 'user' });
    await before.send(ref(old), 'hello');
    await until(async () => (await client.list()).find((b) => b.id === old)?.sessionId === 'thread-1', 'the thread id');
    before.detachAll();
    // Preferences now say Auto-review: a new session launches with it and records it.
    const { m } = app(autoReview, record);
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    expect(JSON.parse(fakeLog(root).find((l) => l.includes('"method":"thread/start"'))!).params).toMatchObject({
      approvalPolicy: 'on-request',
      sandbox: 'workspace-write',
      approvalsReviewer: 'auto_review',
    });
    expect(m.snapshot(ref(id))?.session?.setup.reviewer).toBe('auto_review');
    expect(m.snapshot(ref(id))?.settings.find((st) => st.id === 'permissions')?.current).toBe('auto-review');
    expect(record.get(id)).toEqual({ approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' });
    // The older session reattaches with its own record (the user answering), never the new default.
    m.attach(ref(old));
    await until(() => m.snapshot(ref(old))?.state === 'idle', 'the reattached older session');
    expect(resumes(rootOld).at(-1)).toMatchObject({ threadId: 'thread-1', approvalsReviewer: 'user' });
    expect(m.snapshot(ref(old))?.settings.find((st) => st.id === 'permissions')?.current).toBe('ask');
    await m.close(ref(old));
    await m.close(ref(id));
  });

  describe('an Auto-review Preferences default never upgrades a session record', () => {
    const autoReview = prefs({ approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' });
    /** A record from before the reviewer existed: two keys, meaning the user answers. */
    const twoKey = { approvalPolicy: 'on-request', sandbox: 'workspace-write' } as const;
    /** A host that reports no permission settings: only the record knows the session's values. */
    const noSettings = () => {
      const a = new CodexAdapter({ version: async () => '0.173.0' });
      const start = a.start.bind(a);
      a.start = (opts, emit) => start(opts, (e) => (e.type === 'settings' ? undefined : emit(e)));
      return a;
    };
    const make = (permissionRecord: PermissionRecord, adapter: () => CodexAdapter = () => new CodexAdapter({ version: async () => '0.173.0' })) => {
      const m = new BrokerAgentManager({
        profileHash: () => hash,
        client: () => client,
        startClient: async () => client,
        adapter,
        permissions: autoReview,
        permissionRecord,
        retryMs: 20,
        slowRetryMs: 50,
      });
      managers.push(m);
      return m;
    };
    /** A session that has its thread, started under the earlier default (its own record is replaced by the caller). */
    const withThread = async (): Promise<{ id: string; root: string }> => {
      const { m } = app(prefs({ approvalPolicy: 'on-request', sandbox: 'workspace-write' }), memoryPermissionRecord());
      const root = newRoot();
      const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
      left.push([m, id]);
      await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
      await m.send(ref(id), 'hello');
      await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
      m.detachAll();
      return { id, root };
    };
    /** Every session a test leaves, closed even when an assertion failed: a live broker of thread-1 left behind would
     * make a later revive in this project answer 'elsewhere'. */
    const left: Array<[BrokerAgentManager, string]> = [];
    afterEach(async () => {
      for (const [m, id] of left.splice(0)) await m.close(ref(id)).catch(() => undefined);
    });
    const lastOpen = (root: string) =>
      fakeLog(root)
        .filter((l) => l.includes('"method":"thread/resume"') || l.includes('"method":"thread/start"'))
        .map((l) => (JSON.parse(l) as { params: Record<string, unknown> }).params)
        .at(-1);

    it('a reattach of a two-key record resumes with the user answering', async () => {
      const { id, root } = await withThread();
      const record = memoryPermissionRecord();
      record.set(id, { ...twoKey });
      const m = make(record);
      left.push([m, id]);
      m.attach(ref(id));
      await until(() => m.snapshot(ref(id))?.state === 'idle', 'the reattached session');
      expect(resumes(root).at(-1)).toMatchObject({ threadId: 'thread-1', ...twoKey, approvalsReviewer: 'user' });
      await m.close(ref(id));
    });

    it('a restart of a two-key record (no permission settings in the view) resumes with the user answering', async () => {
      const record = memoryPermissionRecord();
      const first = make(memoryPermissionRecord(), noSettings);
      const root = newRoot();
      const id = await first.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
      left.push([first, id]);
      await until(() => first.snapshot(ref(id))?.state === 'idle', 'idle');
      await first.send(ref(id), 'hello');
      await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
      await first.send(ref(id), 'quit');
      await until(() => first.snapshot(ref(id))?.state === 'ended', 'ended');
      await until(async () => (await client.list()).find((b) => b.id === id)?.exited === true, 'the exit');
      first.detachAll();
      record.set(id, { ...twoKey });
      const m = make(record, noSettings);
      left.push([m, id]);
      m.attach(ref(id));
      await until(() => m.snapshot(ref(id))?.state === 'ended' || m.snapshot(ref(id))?.link === 'not-running', 'the ended session');
      await m.restart(ref(id));
      await until(() => m.snapshot(ref(id))?.state === 'idle', 'restarted');
      expect(lastOpen(root)).toMatchObject({ ...twoKey, approvalsReviewer: 'user' });
      await m.close(ref(id));
    });

    it.each([
      ['a two-key record', { ...twoKey }, { ...twoKey, approvalsReviewer: 'user' }],
      [
        'a three-key record that is not the default',
        { approvalPolicy: 'untrusted', sandbox: 'read-only', approvalsReviewer: 'user' },
        { approvalPolicy: 'untrusted', sandbox: 'read-only', approvalsReviewer: 'user' },
      ],
    ] as const)('a start-again (revive) of %s resumes with its record, never the default', async (_what, kept, want) => {
      const { id, root } = await withThread();
      await client.stop(id); // the broker is gone: revive starts it again under the same id
      const record = memoryPermissionRecord();
      record.set(id, { ...kept });
      const m = make(record);
      left.push([m, id]);
      expect(await m.revive(ref(id), { harness: 'codex', root, sessionId: 'thread-1', title: 'T' })).toBe('started');
      await until(() => m.snapshot(ref(id))?.state === 'idle', 'the revived session');
      expect(resumes(root).at(-1)).toMatchObject({ threadId: 'thread-1', ...want });
      await m.close(ref(id));
    });

    it('a resume from the picker is a new session (a new agent id) and takes the Preferences default', async () => {
      const { id, root } = await withThread();
      await client.stop(id); // nothing holds the thread
      const m = make(memoryPermissionRecord());
      const fresh = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T', resume: 'thread-1' });
      left.push([m, fresh]);
      expect(fresh).not.toBe(id);
      await until(() => m.snapshot(ref(fresh))?.state === 'idle', 'the resumed session');
      expect(resumes(root).at(-1)).toMatchObject({ threadId: 'thread-1', ...twoKey, approvalsReviewer: 'auto_review' });
      await m.close(ref(fresh));
    });
  });

  it('a value codex narrows on its own is what a later app run resumes with', async () => {
    const record = memoryPermissionRecord();
    const { m } = app(prefs({ approvalPolicy: 'on-request', sandbox: 'workspace-write' }), record);
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    await m.send(ref(id), 'narrow');
    await until(() => m.snapshot(ref(id))?.session?.setup.permissionMode === 'untrusted', 'the narrowed policy');
    expect(record.get(id)).toEqual({ approvalPolicy: 'untrusted', sandbox: 'workspace-write', approvalsReviewer: 'user' });
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
    m.detachAll();
    const { m: next } = app(prefs({ approvalPolicy: 'on-request', sandbox: 'workspace-write' }), record);
    next.attach(ref(id));
    await until(() => next.snapshot(ref(id))?.state === 'idle', 'the reattached session');
    expect(resumes(root).at(-1)).toMatchObject({ approvalPolicy: 'untrusted' });
    await next.close(ref(id));
  });

  it('passes the launch marker: fresh for the first view of a launch, not for a reattach', async () => {
    const seen: Array<boolean | undefined> = [];
    const spy = () => {
      const a = new CodexAdapter({ version: async () => '0.173.0' });
      const start = a.start.bind(a);
      a.start = (opts, emit) => {
        seen.push(opts.broker?.fresh);
        return start(opts, emit);
      };
      return a;
    };
    const make = () =>
      new BrokerAgentManager({ profileHash: () => hash, client: () => client, startClient: async () => client, adapter: spy, retryMs: 20, slowRetryMs: 50 });
    const m = make();
    managers.push(m);
    const id = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    m.detachAll();
    const next = make();
    managers.push(next);
    next.attach(ref(id));
    await until(() => next.snapshot(ref(id))?.state === 'idle', 'the reattached session');
    expect(seen).toEqual([true, false]);
    await next.close(ref(id));
  });

  it('a user restart of a session whose view shows no mode uses its record, else the strictest values, never the Preferences default', async () => {
    // A host that reports no permission settings (an older view): only the record knows the mode.
    const noSettings = () => {
      const a = new CodexAdapter({ version: async () => '0.173.0' });
      const start = a.start.bind(a);
      a.start = (opts, emit) => start(opts, (e) => (e.type === 'settings' ? undefined : emit(e)));
      return a;
    };
    const make = (p: () => AgentPermissions, permissionRecord: PermissionRecord) => {
      const m = new BrokerAgentManager({
        profileHash: () => hash,
        client: () => client,
        startClient: async () => client,
        adapter: noSettings,
        permissions: p,
        permissionRecord,
        retryMs: 20,
        slowRetryMs: 50,
      });
      managers.push(m);
      return m;
    };
    const record = memoryPermissionRecord();
    const m = make(prefs({ approvalPolicy: 'untrusted', sandbox: 'workspace-write' }), record);
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    await m.send(ref(id), 'hello');
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
    await m.send(ref(id), 'quit');
    await until(() => m.snapshot(ref(id))?.state === 'ended', 'ended');
    await until(async () => (await client.list()).find((b) => b.id === id)?.exited === true, 'the exit');
    // The Preferences default changed since: the session's own record wins; with none, the strictest values.
    const rerun = async (r: PermissionRecord, want: Record<string, string>) => {
      const next = make(prefs({ approvalPolicy: 'never', sandbox: 'danger-full-access' }), r);
      for (const other of managers) if (other !== next) other.detachAll();
      next.attach(ref(id));
      await until(() => next.snapshot(ref(id))?.state === 'ended' || next.snapshot(ref(id))?.link === 'not-running', 'the ended session');
      await next.restart(ref(id));
      await until(() => next.snapshot(ref(id))?.state === 'idle', 'restarted');
      // A restart resumes the thread (or starts one when none was recorded yet): either way, these values.
      const opened = fakeLog(root)
        .filter((l) => l.includes('"method":"thread/resume"') || l.includes('"method":"thread/start"'))
        .map((l) => (JSON.parse(l) as { params: Record<string, unknown> }).params);
      expect(opened.at(-1)).toMatchObject(want);
      await next.send(ref(id), 'quit');
      await until(() => next.snapshot(ref(id))?.state === 'ended', 'ended again');
      await until(async () => (await client.list()).find((b) => b.id === id)?.exited === true, 'the exit');
      return next;
    };
    await rerun(record, { approvalPolicy: 'untrusted', sandbox: 'workspace-write' });
    const last = await rerun(memoryPermissionRecord(), { approvalPolicy: 'untrusted', sandbox: 'read-only' });
    await last.close(ref(id));
  });

  it('a Claude bypass start asks the helper to allow it, and an older helper gets an honest error', async () => {
    const specs: unknown[] = [];
    const old = {
      start: async (_id: string, spec: Record<string, unknown>) => {
        specs.push(spec);
        throw new Error('agent spec: unknown field "allowBypass"');
      },
      list: async () => [],
    } as unknown as BrokerClient;
    const perms = (mode: AgentPermissions['claude']['permissionMode']) => () => ({ ...DEFAULT_AGENT_PERMISSIONS, claude: { permissionMode: mode } });
    const make = (p: () => AgentPermissions) =>
      new BrokerAgentManager({
        profileHash: () => hash,
        client: () => old,
        startClient: async () => old,
        adapter: () => new CodexAdapter(),
        permissions: p,
      });
    const root = newRoot();
    await expect(make(perms('bypassPermissions')).start({ projectId: 'p1', harness: 'claude', root, title: 'T' })).rejects.toThrow(
      /older and cannot start Claude in bypass mode/,
    );
    expect(specs[0]).toMatchObject({ harness: 'claude', allowBypass: true });
    // Any other mode names no new field, so an older helper starts it as before.
    await expect(make(perms('auto')).start({ projectId: 'p1', harness: 'claude', root, title: 'T' })).rejects.toThrow(/unknown field/);
    expect(specs[1]).not.toHaveProperty('allowBypass');
  });
});

/**
 * The project remembers its sessions (docs/design/unified-tabs.md "Remembered sessions"): the app's tab memory, the
 * restorer and the manager wired as in main, over the real helper. A broker that is gone (here stopped behind the
 * app's back, as when it ended idle) is started again under its own agent id on the project's next connect.
 */
describe("a resume of an earlier conversation starts at the session's own recorded level (real helper, stand-in codex)", () => {
  const prefs = (codex: AgentPermissions['codex']): (() => AgentPermissions) => () => ({ ...DEFAULT_AGENT_PERMISSIONS, codex });
  /** The stand-in codex names every thread `thread-1`. */
  const THREAD = 'thread-1';
  const KEY = sessionRecordKey(LOCAL_HOST_ID, 'codex', THREAD);
  const ASK = { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'user' } as const;
  const READ_ONLY = { approvalPolicy: 'on-request', sandbox: 'read-only', approvalsReviewer: 'user' } as const;
  const AUTO_REVIEW = { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' } as const;
  const FULL_ACCESS = { approvalPolicy: 'never', sandbox: 'danger-full-access', approvalsReviewer: 'user' } as const;
  const make = (permissions: () => AgentPermissions, sessionPermissionRecord: PermissionRecord, permissionRecord = memoryPermissionRecord()) => {
    const m = new BrokerAgentManager({
      profileHash: () => hash,
      client: () => client,
      startClient: async () => client,
      adapter: () => new CodexAdapter({ version: async () => '0.173.0' }),
      permissions,
      permissionRecord,
      sessionPermissionRecord,
      retryMs: 20,
      slowRetryMs: 50,
    });
    managers.push(m);
    return { m, record: permissionRecord };
  };
  const lastResume = (root: string) =>
    fakeLog(root)
      .filter((l) => l.includes('"method":"thread/resume"'))
      .map((l) => (JSON.parse(l) as { params: Record<string, unknown> }).params)
      .at(-1);
  const idle = (m: BrokerAgentManager, id: string) => until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
  const said = (m: BrokerAgentManager, id: string): string => JSON.stringify(m.snapshot(ref(id))?.entries ?? []);
  const picker = (m: BrokerAgentManager, id: string) => m.snapshot(ref(id))?.settings.find((st) => st.id === 'permissions')?.current;

  it('what a session ran with is kept under its harness session id, outlives its closed tab, and is what a resume under a new agent id starts with', async () => {
    const sessions = memoryPermissionRecord();
    // The Preferences default is the shipped Auto-review throughout: the resume must not start with it.
    const { m, record } = make(() => DEFAULT_AGENT_PERMISSIONS, sessions);
    const root = newRoot();
    const first = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await idle(m, first);
    // Kept as soon as the harness names its session, with what it was started with.
    await until(() => JSON.stringify(sessions.get(KEY)) === JSON.stringify(AUTO_REVIEW), 'the start values by session');
    // (main's IPC gate ran before this call)
    expect(await m.setSetting(ref(first), 'permissions', 'read-only')).toMatchObject({ ok: true });
    await until(() => JSON.stringify(sessions.get(KEY)) === JSON.stringify(READ_ONLY), 'the changed values by session');
    await m.close(ref(first));
    // The tab's own record left with the tab; the session's stays.
    expect(record.get(first)).toBeUndefined();
    expect(sessions.get(KEY)).toEqual(READ_ONLY);

    const second = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T', resume: THREAD });
    expect(second).not.toBe(first);
    await idle(m, second);
    expect(lastResume(root)).toMatchObject({ threadId: THREAD, ...READ_ONLY });
    expect(picker(m, second)).toBe('read-only');
    // It is the new tab's record too, and nothing is said: the level was restored as it was.
    expect(record.get(second)).toEqual(READ_ONLY);
    expect(said(m, second)).not.toContain('last ran at');
    await m.close(ref(second));
  });

  it('a session main has no record of resumes at the Preferences default, as before', async () => {
    const sessions = memoryPermissionRecord();
    const { m } = make(() => DEFAULT_AGENT_PERMISSIONS, sessions);
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T', resume: THREAD });
    await idle(m, id);
    expect(lastResume(root)).toMatchObject({ threadId: THREAD, ...AUTO_REVIEW });
    expect(said(m, id)).not.toContain('last ran at');
    await m.close(ref(id));
    // A record of the same session on another host, or of another harness, is not this session's.
    const other = memoryPermissionRecord();
    other.set(sessionRecordKey('host-a', 'codex', THREAD), READ_ONLY);
    other.set(sessionRecordKey(LOCAL_HOST_ID, 'claude', THREAD), { permissionMode: 'plan' });
    const { m: next } = make(prefs({ approvalPolicy: 'untrusted', sandbox: 'workspace-write' }), other);
    const rootB = newRoot();
    const idB = await next.start({ projectId: 'p1', harness: 'codex', root: rootB, title: 'T', resume: THREAD });
    await idle(next, idB);
    expect(lastResume(rootB)).toMatchObject({ approvalPolicy: 'untrusted', sandbox: 'workspace-write', approvalsReviewer: 'user' });
    await next.close(ref(idB));
  });

  it('a recorded dangerous level that is not the Preferences default is not restored: the session asks, says so, and that is its record from then on', async () => {
    const sessions = memoryPermissionRecord();
    sessions.set(KEY, FULL_ACCESS);
    const { m, record } = make(() => DEFAULT_AGENT_PERMISSIONS, sessions);
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T', resume: THREAD });
    await idle(m, id);
    expect(lastResume(root)).toMatchObject({ threadId: THREAD, ...ASK });
    expect(picker(m, id)).toBe('ask');
    expect(record.get(id)).toEqual(ASK);
    await until(() => said(m, id).includes('last ran at'), 'the notice');
    expect(said(m, id)).toContain(resumeWithheldText('Full Access', 'Ask for approval'));
    // What it runs at now is what the session is recorded with: a later resume restores Ask, and says nothing.
    await until(() => JSON.stringify(sessions.get(KEY)) === JSON.stringify(ASK), 'the record of what it runs at');
    await m.close(ref(id));
    const again = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T', resume: THREAD });
    await idle(m, again);
    expect(lastResume(root)).toMatchObject(ASK);
    expect(said(m, again)).not.toContain('last ran at');
    await m.close(ref(again));
  });

  it('a recorded dangerous level that is the Preferences default is restored, with no notice', async () => {
    const sessions = memoryPermissionRecord();
    sessions.set(KEY, AUTO_REVIEW);
    const { m } = make(() => DEFAULT_AGENT_PERMISSIONS, sessions);
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T', resume: THREAD });
    await idle(m, id);
    expect(lastResume(root)).toMatchObject(AUTO_REVIEW);
    expect(said(m, id)).not.toContain('last ran at');
    await m.close(ref(id));
    // The same record under a Preferences default of Ask: Auto-review is no longer the default, so it is withheld.
    const { m: next } = make(prefs({ approvalPolicy: 'on-request', sandbox: 'workspace-write' }), sessions);
    const rootB = newRoot();
    const idB = await next.start({ projectId: 'p1', harness: 'codex', root: rootB, title: 'T', resume: THREAD });
    await idle(next, idB);
    expect(lastResume(rootB)).toMatchObject(ASK);
    await until(() => said(next, idB).includes(resumeWithheldText('Auto-review', 'Ask for approval')), 'the notice');
    await next.close(ref(idB));
  });

  it("an approval the start names wins over the session's record", async () => {
    const sessions = memoryPermissionRecord();
    sessions.set(KEY, READ_ONLY);
    const { m } = make(() => DEFAULT_AGENT_PERMISSIONS, sessions);
    const root = newRoot();
    const started = await m.startWith({ projectId: 'p1', harness: 'codex', root, title: 'T', resume: THREAD, permissions: { approvalPolicy: 'untrusted', sandbox: 'workspace-write' } });
    await idle(m, started.agentId);
    expect(lastResume(root)).toMatchObject({ approvalPolicy: 'untrusted', sandbox: 'workspace-write', approvalsReviewer: 'user' });
    await m.close(ref(started.agentId));
  });

  it('a record that cannot be read is Ask with a notice, never the Preferences default', async () => {
    // An entry that holds no Codex values, and a record file that could not be read at all.
    const wrong = memoryPermissionRecord();
    wrong.set(KEY, { permissionMode: 'bypassPermissions' });
    const lost: PermissionRecord = { ...memoryPermissionRecord(), inspect: () => ({ state: 'unreadable' }) };
    for (const sessions of [wrong, lost]) {
      const { m } = make(() => DEFAULT_AGENT_PERMISSIONS, sessions);
      const root = newRoot();
      const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T', resume: THREAD });
      await idle(m, id);
      expect(lastResume(root)).toMatchObject(ASK);
      await until(() => said(m, id).includes(RESUME_RECORD_UNREADABLE), 'the notice');
      await m.close(ref(id));
    }
  });

  it('a new session never reads the record, and Pi and agy never keep or read one', async () => {
    const sessions = memoryPermissionRecord();
    sessions.set(KEY, READ_ONLY);
    const { m } = make(() => DEFAULT_AGENT_PERMISSIONS, sessions);
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await idle(m, id);
    expect(JSON.parse(fakeLog(root).find((l) => l.includes('"method":"thread/start"'))!).params).toMatchObject(AUTO_REVIEW);
    await m.close(ref(id));
    const read = (m as unknown as { resumePermissions(hostId: string, harness: string, sessionId: string): unknown }).resumePermissions.bind(m);
    sessions.set(sessionRecordKey(LOCAL_HOST_ID, 'pi', THREAD), { toolAccess: 'tools-read-only' });
    sessions.set(sessionRecordKey(LOCAL_HOST_ID, 'agy', THREAD), { agyLevel: 'skip-permissions' });
    expect(read(LOCAL_HOST_ID, 'pi', THREAD)).toBeNull();
    expect(read(LOCAL_HOST_ID, 'agy', THREAD)).toBeNull();
  });

  describe('Claude, and a start that fails (stub helper)', () => {
    const SID = '5f0c1e2a-0000-4000-8000-0000000000aa';
    const CLAUDE_KEY = sessionRecordKey(LOCAL_HOST_ID, 'claude', SID);
    /** A helper that lists nothing, records every start, and attaches nothing. */
    const rig = (permissions: () => AgentPermissions, sessions: PermissionRecord, startFails = false) => {
      const starts: Array<Record<string, unknown>> = [];
      const stub = {
        list: async () => [],
        start: async (_id: string, spec: Record<string, unknown>) => {
          starts.push(spec);
          if (startFails) throw new Error('stub helper: not started');
        },
        attach: async () => {
          throw new Error('stub helper: no attach');
        },
      } as unknown as BrokerClient;
      const record = memoryPermissionRecord();
      const m = new BrokerAgentManager({
        profileHash: () => hash,
        client: () => stub,
        startClient: async () => stub,
        isDirectory: async () => true,
        adapter: () => new CodexAdapter(),
        permissions,
        permissionRecord: record,
        sessionPermissionRecord: sessions,
        retryMs: 20,
        slowRetryMs: 50,
      });
      managers.push(m);
      return { m, starts, record };
    };
    const notices = (m: BrokerAgentManager): Map<string, { text: string }> => (m as unknown as { stopNotices: Map<string, { text: string }> }).stopNotices;
    const resumeOf = { projectId: 'p1', harness: 'claude' as const, root: '/w/app', title: 'T', resume: SID };

    it("a Claude resume starts in the session's recorded mode, never the Preferences default", async () => {
      const sessions = memoryPermissionRecord();
      sessions.set(CLAUDE_KEY, { permissionMode: 'plan' });
      const { m, record, starts } = rig(() => DEFAULT_AGENT_PERMISSIONS, sessions);
      const id = await m.start(resumeOf);
      expect(record.get(id)).toEqual({ permissionMode: 'plan' });
      expect(starts[0]).toMatchObject({ harness: 'claude', sessionId: SID, resume: true });
      expect(notices(m).size).toBe(0);
      m.detachAll();
      // With no record: the Preferences default (Auto as shipped).
      const bare = rig(() => DEFAULT_AGENT_PERMISSIONS, memoryPermissionRecord());
      expect(bare.record.get(await bare.m.start(resumeOf))).toEqual({ permissionMode: 'auto' });
      bare.m.detachAll();
    });

    it('a recorded bypass is restored only under a bypass default; otherwise the binary is started without it, at Ask, with the notice', async () => {
      const sessions = memoryPermissionRecord();
      sessions.set(CLAUDE_KEY, { permissionMode: 'bypassPermissions' });
      const { m, record, starts } = rig(() => DEFAULT_AGENT_PERMISSIONS, sessions);
      const id = await m.start(resumeOf);
      expect(record.get(id)).toEqual({ permissionMode: 'default' });
      expect(starts[0]).not.toHaveProperty('allowBypass');
      expect([...notices(m).values()].map((n) => n.text)).toEqual([resumeWithheldText('Bypass permissions', 'Ask')]);
      m.detachAll();
      const bypass = rig(() => ({ ...DEFAULT_AGENT_PERMISSIONS, claude: { permissionMode: 'bypassPermissions' } }), sessions);
      const kept = await bypass.m.start(resumeOf);
      expect(bypass.record.get(kept)).toEqual({ permissionMode: 'bypassPermissions' });
      expect(bypass.starts[0]).toMatchObject({ allowBypass: true });
      expect(notices(bypass.m).size).toBe(0);
      bypass.m.detachAll();
    });

    it("an approval the start names wins over a recorded dangerous level, and nothing is said about the record it never read", async () => {
      const sessions = memoryPermissionRecord();
      sessions.set(CLAUDE_KEY, { permissionMode: 'bypassPermissions' });
      const { m, record, starts } = rig(() => DEFAULT_AGENT_PERMISSIONS, sessions);
      const started = await m.startWith({ ...resumeOf, permissions: { permissionMode: 'plan' } });
      expect(record.get(started.agentId)).toEqual({ permissionMode: 'plan' });
      expect(starts[0]).not.toHaveProperty('allowBypass');
      expect(notices(m).size).toBe(0);
      m.detachAll();
    });

    it('a session is recorded once the harness names it, also when its level was known before that and is not reported again', async () => {
      const sessions = memoryPermissionRecord();
      const { m, record } = rig(() => ({ ...DEFAULT_AGENT_PERMISSIONS, claude: { permissionMode: 'plan' } }), sessions);
      const id = await m.start({ projectId: 'p1', harness: 'claude', root: '/w/app', title: 'T' });
      expect(record.get(id)).toEqual({ permissionMode: 'plan' });
      expect(sessions.inspect(CLAUDE_KEY)).toEqual({ state: 'none' });
      // The live stream names the session and carries no `settings` event after it.
      interface Held {
        view: { epoch: string };
        seen: number;
        harness: string | null;
      }
      const inner = m as unknown as { sessions: Map<string, Held>; receive(session: Held, frame: Record<string, unknown>): void };
      const [held] = [...inner.sessions.values()];
      expect(held).toBeDefined();
      // The stub helper attaches nothing: the view is given the harness its attach would have named.
      held!.harness = 'claude';
      inner.receive(held!, {
        type: 'event',
        epoch: held!.view.epoch,
        seq: held!.seen + 1,
        at: 0,
        event: { type: 'session', sessionId: SID, harness: 'claude', capabilities: {}, setup: {} },
      });
      expect(sessions.get(CLAUDE_KEY)).toEqual({ permissionMode: 'plan' });
      m.detachAll();
    });

    it('a resume whose start fails leaves no notice behind for a later session', async () => {
      const sessions = memoryPermissionRecord();
      sessions.set(CLAUDE_KEY, { permissionMode: 'bypassPermissions' });
      const { m, starts } = rig(() => DEFAULT_AGENT_PERMISSIONS, sessions, true);
      await expect(m.start(resumeOf)).rejects.toThrow('stub helper: not started');
      expect(starts).toHaveLength(1);
      expect(notices(m).size).toBe(0);
    });
  });
});

describe('a remembered session whose broker is gone (real helper, stand-in codex)', () => {
  interface Rig {
    m: BrokerAgentManager;
    store: ResumeFactsStore;
    restorer: SessionRestorer;
    /** Main's close of a tab goes through the panes seam (it stops the session and forgets the tab). */
    panes: MuxAgentPanes;
    warns: string[];
    /** The project's connection ends and comes back, as the IPC layer does it on a status edge. */
    reconnect: () => void;
    /** `hold`: a start-again waits here (in its consent check) until released: the in-flight window. */
    consent: { approved: boolean; asked: string[]; hold?: Promise<void> };
    /** Each rig is its own project: the helper is shared by every test of this file. */
    pid: string;
    ref: (agentId: string) => { projectId: string; agentId: string };
  }
  let rigs = 0;
  const rig = (
    store: ResumeFactsStore = memoryResumeFacts(),
    over: { idleMinutes?: () => number; client?: () => BrokerClient; pid?: string; efforts?: EffortRecord; startOptionsMs?: number } = {},
  ): Rig => {
    const warns: string[] = [];
    const pid = over.pid ?? `mem${++rigs}`;
    const ref = (agentId: string) => ({ projectId: pid, agentId });
    const consent: Rig['consent'] = { approved: true, asked: [] };
    const pick = over.client ?? (() => client);
    const restorer: SessionRestorer = new SessionRestorer({
      store,
      sessions: (projectId) => m.listed(projectId),
      revive: (r, kept) =>
        m.revive(r, kept, async (_harness, root) => {
          consent.asked.push(root);
          await consent.hold;
          if (!consent.approved) throw new Error(`${AGENT_CONSENT_REQUIRED}: ${root}`);
          return root;
        }),
      attach: (r) => m.attach(r),
      recheck: (r) => m.recheck(r),
      isConnected: () => true,
      warn: (w) => warns.push(w),
    });
    const m: BrokerAgentManager = new BrokerAgentManager({
      profileHash: () => hash,
      client: pick,
      startClient: async () => pick(),
      adapter: (h) =>
        h === 'claude'
          ? new ClaudeAdapter({ auth: async () => null, statusDelayMs: 0, sessions: { list: async () => [], history: async () => [], rename: async () => true } })
          : new CodexAdapter({ version: async () => '0.173.0' }),
      memory: restorer,
      ...(over.idleMinutes ? { idleMinutes: over.idleMinutes } : {}),
      ...(over.efforts ? { effortRecord: over.efforts } : {}),
      ...(over.startOptionsMs ? { startOptionsMs: over.startOptionsMs } : {}),
      warn: (w) => warns.push(w),
      retryMs: 20,
      slowRetryMs: 50,
    });
    // The thread id reaches the memory as in main: through the panes seam (no mux here).
    const panes = new MuxAgentPanes({
      profileHash: () => hash,
      mux: () => null,
      hosts: (projectId) => m.list(projectId),
      closeHost: (r) => m.close(r),
      publish: () => undefined,
      resume: store,
    });
    m.setSessionListener((r, sessionId) => panes.noteSession(r, sessionId));
    managers.push(m);
    const reconnect = (): void => {
      m.detachProject(pid);
      restorer.forgetProject(pid);
    };
    return { m, store, restorer, panes, warns, reconnect, consent, pid, ref };
  };
  const broker = async (id: string) => (await client.list()).find((b) => b.id === id);
  const count = (root: string, method: string): number => fakeLog(root).filter((l) => l.includes(`"method":"${method}"`)).length;
  const up = (r: Rig, id: string): boolean => r.m.snapshot(r.ref(id))?.link === 'attached' && r.m.snapshot(r.ref(id))?.state === 'idle';
  const tabsOf = async (r: Rig) => r.restorer.tabs(r.pid, await r.m.listed(r.pid));
  /** A session that ran a turn, then lost its broker without its tab being closed. */
  const lost = async (r: Rig, title = 'Fix the build'): Promise<{ id: string; root: string }> => {
    const root = newRoot();
    const id = await r.m.start({ projectId: r.pid, harness: 'codex', root, title });
    await until(() => up(r, id), 'idle');
    expect(await r.m.send(r.ref(id), 'hello')).toMatchObject({ ok: true });
    await until(() => r.store.entry(r.pid, id)?.sessionId === 'thread-1', 'the thread id in the tab memory');
    await until(() => count(root, 'turn/start') === 1 && up(r, id), 'the turn to end');
    r.reconnect();
    await client.stop(id); // the broker is gone and the helper kept nothing of it
    expect(await broker(id)).toBeUndefined();
    return { id, root };
  };

  it('is started again under its own id on the next connect, resuming its thread, and nothing is sent to the harness', async () => {
    const r = rig();
    const { id, root } = await lost(r);
    expect(r.store.tabs(r.pid).map((t) => t.agentId)).toEqual([id]);

    await r.restorer.restore(r.pid);
    // One tab, the same agent id (so its place in the strip, its name and its permission record apply again).
    expect(await tabsOf(r)).toMatchObject([{ agentId: id, harness: 'codex', root, title: 'Fix the build' }]);
    await until(() => up(r, id), 'the session back up');
    const log = fakeLog(root);
    expect(log.some((l) => l.includes('"method":"thread/resume"') && l.includes('thread-1'))).toBe(true);
    expect(count(root, 'thread/start')).toBe(1); // only the first start: the restore resumed
    expect(count(root, 'turn/start')).toBe(1); // no message was sent: nothing is spent
    expect(r.consent.asked).toEqual([root]);
    await until(() => r.store.entry(r.pid, id)?.tries === 0, 'the session seen up');

    // A second call of the same connection, and a reconnect while the broker lives: never a second broker.
    const started = (await broker(id))?.startedAt;
    await r.restorer.restore(r.pid);
    r.reconnect();
    await r.restorer.restore(r.pid);
    await r.m.watchProject(r.pid); // the status watch attaches to what the helper runs, as on every connect
    await until(() => up(r, id), 'attached again');
    expect((await client.list()).filter((b) => b.root === root).map((b) => [b.id, b.startedAt])).toEqual([[id, started]]);
    expect(r.consent.asked).toEqual([root]);
    expect(count(root, 'turn/start')).toBe(1);

    // The user closes the tab: the session is forgotten and no later connect brings it back.
    await r.panes.close(r.ref(id));
    expect(r.store.tabs(r.pid)).toEqual([]);
    r.reconnect();
    await r.restorer.restore(r.pid);
    expect(await broker(id)).toBeUndefined();
    expect(await tabsOf(r)).toEqual([]);
  });

  it('while its start is in flight its tab is restoring: listed at once, no Restart, no Close, no second resume; then it is up', async () => {
    const r = rig();
    const statuses: AgentStatusPush[] = [];
    r.m.setStatusListener((p) => statuses.push(p));
    const { id, root } = await lost(r);
    let release!: () => void;
    r.consent.hold = new Promise<void>((res) => (release = res));
    const pass = r.restorer.restore(r.pid);
    // The listing does not wait for the pass: the tab is there at once.
    expect(await tabsOf(r)).toMatchObject([{ agentId: id, root, startedAt: null }]);
    await until(() => r.consent.asked.length === 1, 'the start in flight');
    await until(() => r.m.snapshot(r.ref(id))?.restoring === true, 'the restoring tab');
    // Never not running meanwhile, so the pane offers no Restart; the feed says restoring.
    expect(r.m.snapshot(r.ref(id))).toMatchObject({ link: 'connecting', restoring: true });
    expect(statuses.filter((p) => p.agentId === id).at(-1)?.attention).toMatchObject({ state: 'unknown', link: 'connecting', restoring: true });
    // Main refuses what would race the start (single-flight per agent id and per harness session).
    await expect(r.m.restart(r.ref(id), async (_h, dir) => dir)).rejects.toThrow(/being started again/);
    await expect(r.m.close(r.ref(id))).rejects.toThrow(/being started again/);
    await expect(r.m.start({ projectId: r.pid, harness: 'codex', root, title: 'T', resume: 'thread-1' })).rejects.toThrow(/being started again/);
    expect((await client.list()).filter((b) => b.root === root)).toEqual([]);
    release();
    await pass;
    await until(() => up(r, id), 'the session back up');
    expect(r.m.snapshot(r.ref(id))?.restoring).toBeUndefined();
    expect(statuses.filter((p) => p.agentId === id).at(-1)?.attention?.restoring).toBeUndefined();
    expect((await client.list()).filter((b) => b.root === root).map((b) => b.id)).toEqual([id]);
    expect(count(root, 'turn/start')).toBe(1);
    await r.panes.close(r.ref(id));
  });

  it('a start that fails in flight turns its restoring tab not running with the reason, and Restart is offered again', async () => {
    const r = rig();
    const { id, root } = await lost(r);
    let release!: () => void;
    r.consent.hold = new Promise<void>((res) => (release = res));
    const pass = r.restorer.restore(r.pid);
    await until(() => r.m.snapshot(r.ref(id))?.restoring === true, 'the restoring tab');
    rmSync(root, { recursive: true, force: true }); // the directory goes while the start waits
    release();
    await pass;
    await until(() => r.m.snapshot(r.ref(id))?.link === 'not-running', 'the not-running tab');
    expect(r.m.snapshot(r.ref(id))?.restoring).toBeUndefined();
    expect(r.m.snapshot(r.ref(id))?.linkDetail).toMatch(/could not be started again: not a directory/);
    mkdirSync(root);
    r.consent.hold = undefined;
    await r.m.restart(r.ref(id), async (_h, dir) => dir);
    await until(() => up(r, id), 'restarted');
    await r.panes.close(r.ref(id));
  });

  it('survives an app restart: a new manager with the same memory starts it again', async () => {
    const first = rig();
    const { id, root } = await lost(first);
    first.m.detachAll();
    const second = rig(first.store, { pid: first.pid });
    await second.restorer.restore(second.pid);
    await until(() => up(second, id), 'the session back up');
    expect(count(root, 'thread/resume')).toBeGreaterThan(0);
    expect(count(root, 'turn/start')).toBe(1);
    await second.panes.close(second.ref(id));
  });

  it('starts nothing in a directory that is not approved: its tab is listed not running and asks, and a restart from it resumes once approved', async () => {
    const r = rig();
    const { id, root } = await lost(r);
    r.consent.approved = false;
    await r.restorer.restore(r.pid);
    expect(await broker(id)).toBeUndefined();
    expect(count(root, 'thread/resume')).toBe(0);
    // The tab is there although the helper lists nothing, and its pane knows what it was and why it is not running.
    expect(await r.m.list(r.pid)).toEqual([]);
    expect(await tabsOf(r)).toMatchObject([{ agentId: id, harness: 'codex', root, startedAt: null }]);
    await until(() => r.m.snapshot(r.ref(id))?.link === 'not-running', 'the not-running tab');
    expect(r.m.snapshot(r.ref(id))).toMatchObject({ harness: 'codex', cwd: root });
    expect(r.m.snapshot(r.ref(id))?.linkDetail).toMatch(/not approved/);
    // Refused is not failed: nothing was written about it, so the next connect asks again.
    expect(r.store.entry(r.pid, id)).toMatchObject({ halted: null, tries: 0 });
    r.reconnect();
    await r.restorer.restore(r.pid);
    expect(r.consent.asked).toEqual([root, root]);

    // The user approves from the tab and restarts: the session resumes from what the app remembered.
    r.m.attach(r.ref(id));
    await until(() => r.m.snapshot(r.ref(id))?.link === 'not-running', 'the not-running tab');
    await r.m.restart(r.ref(id), async (_h, dir) => dir);
    await until(() => up(r, id), 'restarted');
    expect(fakeLog(root).some((l) => l.includes('"method":"thread/resume"') && l.includes('thread-1'))).toBe(true);
    expect(count(root, 'thread/start')).toBe(1);
    await r.panes.close(r.ref(id));
  });

  it('a start that fails leaves the tab not running with the reason and is not tried again by itself', async () => {
    const r = rig();
    const { id, root } = await lost(r);
    rmSync(root, { recursive: true, force: true }); // the directory is gone
    await r.restorer.restore(r.pid);
    expect(await broker(id)).toBeUndefined();
    const halted = r.store.entry(r.pid, id)?.halted ?? '';
    expect(halted).toMatch(/could not be started again/);
    await until(() => r.m.snapshot(r.ref(id))?.link === 'not-running', 'the not-running tab');
    expect(r.m.snapshot(r.ref(id))?.linkDetail).toBe(halted);
    mkdirSync(root);
    r.reconnect();
    await r.restorer.restore(r.pid);
    // The directory is back, but a failed session is the user's to restart: nothing was even asked.
    expect(r.consent.asked).toEqual([root]);
    expect(await broker(id)).toBeUndefined();
    expect(await tabsOf(r)).toMatchObject([{ agentId: id }]);
  });

  it('a session the helper still runs is attached to, never started a second time', async () => {
    const r = rig();
    const root = newRoot();
    const id = await r.m.start({ projectId: r.pid, harness: 'codex', root, title: 'T' });
    await until(() => up(r, id), 'idle');
    const started = (await broker(id))?.startedAt;
    r.reconnect();
    expect(await r.m.revive(r.ref(id), { harness: 'codex', root, sessionId: 'thread-1', title: 'T' })).toBe('held');
    await r.restorer.restore(r.pid);
    await until(() => up(r, id), 'attached again');
    expect((await client.list()).filter((b) => b.root === root).map((b) => [b.id, b.startedAt])).toEqual([[id, started]]);
    expect(count(root, 'thread/start')).toBe(1);
    expect(r.consent.asked).toEqual([]);
    await r.panes.close(r.ref(id));
  });

  it('a session whose harness ended (the helper says so) is not started again by itself; a restart from its tab clears that', async () => {
    const r = rig();
    const root = newRoot();
    const id = await r.m.start({ projectId: r.pid, harness: 'codex', root, title: 'T' });
    await until(() => up(r, id), 'idle');
    await r.m.send(r.ref(id), 'hello');
    await until(() => r.store.entry(r.pid, id)?.sessionId === 'thread-1', 'the thread id in the tab memory');
    await r.m.send(r.ref(id), 'quit');
    await until(() => r.store.entry(r.pid, id)?.halted === REASON_ENDED, 'the ended harness in the tab memory');
    // The helper drops the ended session (as its collection does): the tab stays, not running, and is not started.
    r.reconnect();
    await client.stop(id);
    await r.restorer.restore(r.pid);
    expect(await broker(id)).toBeUndefined();
    expect(r.consent.asked).toEqual([]);
    expect(await tabsOf(r)).toMatchObject([{ agentId: id, startedAt: null }]);
    await until(() => r.m.snapshot(r.ref(id))?.link === 'not-running', 'the not-running tab');
    expect(r.m.snapshot(r.ref(id))?.linkDetail).toBe(REASON_ENDED);
    // The user restarts it: it resumes, and is an ordinary remembered session again.
    await r.m.restart(r.ref(id), async (_h, dir) => dir);
    await until(() => up(r, id), 'restarted');
    await until(() => r.store.entry(r.pid, id)?.halted === null, 'the tab memory cleared');
    expect(fakeLog(root).some((l) => l.includes('"method":"thread/resume"') && l.includes('thread-1'))).toBe(true);
    await r.panes.close(r.ref(id));
  });

  it('a view that ended for another reason than its harness (its attach was replaced) is never taken for an ended harness', async () => {
    const r = rig();
    const seen = vi.spyOn(r.restorer, 'seen');
    const id = await r.m.start({ projectId: r.pid, harness: 'codex', root: newRoot(), title: 'T' });
    await until(() => up(r, id), 'idle');
    // The helper serves one attach at a time: this one ends the app's view, while the harness runs on.
    const listed = (await broker(id))!;
    const intruder = await client.attach(id, Math.max(0, listed.nextSeq - 1), { onEvent: () => undefined, onClose: () => undefined, onGap: () => undefined } as unknown as AttachHandlers);
    const intruded = client.froms.get(id)!.length;
    await until(() => client.froms.get(id)!.length > intruded, 'the app to attach again');
    intruder.close();
    await until(() => up(r, id), 'the rebuilt view');
    expect(seen.mock.calls.filter((c) => c[1] === 'ended')).toEqual([]);
    expect(r.store.entry(r.pid, id)).toMatchObject({ tab: true, halted: null });
    await r.panes.close(r.ref(id));
  });

  it('a new broker is started with the idle setting, and an older helper starts it without (never a failed start)', async () => {
    // The real helper accepts "never" and a duration, and refuses a value out of bounds.
    let idle = -1;
    const r = rig(memoryResumeFacts(), { idleMinutes: () => idle });
    const id = await r.m.start({ projectId: r.pid, harness: 'codex', root: newRoot(), title: 'T' });
    await until(() => up(r, id), 'idle');
    await r.m.close(r.ref(id));
    idle = 120;
    const timed = await r.m.start({ projectId: r.pid, harness: 'codex', root: newRoot(), title: 'T' });
    await r.m.close(r.ref(timed));
    idle = 99_999_999;
    await expect(r.m.start({ projectId: r.pid, harness: 'codex', root: newRoot(), title: 'T' })).rejects.toThrow(/idle minutes must be/);

    // An older helper does not know the field: the start is sent again without it.
    const specs: Array<Record<string, unknown>> = [];
    const old = {
      trustPlan: async () => ({ override: null, keys: [], level: 'untrusted' }),
      start: async (_id: string, spec: Record<string, unknown>) => {
        specs.push(spec);
        if ('idleMinutes' in spec) throw new Error('agent-start: agent spec: unknown field "idleMinutes"');
      },
      list: async () => [],
    } as unknown as BrokerClient;
    idle = -1;
    const o = rig(memoryResumeFacts(), { idleMinutes: () => idle, client: () => old });
    await expect(o.m.start({ projectId: o.pid, harness: 'codex', root: newRoot(), title: 'T' })).resolves.toEqual(expect.any(String));
    expect(specs.map((s) => s.idleMinutes)).toEqual([-1, undefined]);
    expect(o.warns.join('\n')).toMatch(/older and ignores the agent idle setting/);
    // At the default the field is never sent at all.
    specs.length = 0;
    idle = 0;
    await o.m.start({ projectId: o.pid, harness: 'codex', root: newRoot(), title: 'T' });
    expect(specs).toHaveLength(1);
    expect(specs[0]).not.toHaveProperty('idleMinutes');
    o.m.detachAll();
  });

  describe('the effort it was started with or last took is set again (Claude keeps it only in the binary that took it)', { timeout: 40_000 }, () => {
    /** A directory whose stand-in lists models with efforts (codex: low, high; claude: low, medium, high at high). */
    const withModels = (): string => {
      const root = newRoot();
      writeFileSync(join(root, 'with-models'), '');
      return root;
    };
    const turnStarts = (root: string) =>
      fakeLog(root)
        .filter((l) => l.includes('"method":"turn/start"'))
        .map((l) => (JSON.parse(l) as { params: Record<string, unknown> }).params);
    const flags = (root: string): Array<Record<string, unknown>> => {
      try {
        return readFileSync(join(root, 'claude-flags.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
      } catch {
        return [];
      }
    };
    const effortOf = (r: Rig, id: string) => r.m.snapshot(r.ref(id))?.settings.find((st) => st.id === 'effort')?.current;
    /** The picker names `effort` as the level in use, plainly (never a guess such as "low (not reported)"). */
    const runs = (r: Rig, id: string, effort: string): boolean => {
      const setting = r.m.snapshot(r.ref(id))?.settings.find((st) => st.id === 'effort');
      return setting?.current === effort && setting.choices.find((c) => c.id === effort)?.label === effort;
    };
    /** A first session of the harness on this host reports its efforts: only then can a start name one. */
    const reported = async (r: Rig, harness: 'claude' | 'codex'): Promise<void> => {
      const first = await r.m.start({ projectId: r.pid, harness, root: withModels(), title: 'T' });
      await until(() => r.m.startChoices(r.pid, harness).efforts.length > 0, 'the reported efforts');
      await r.panes.close(r.ref(first));
    };
    /** A session started with `effort` that ran a turn, then lost its broker without its tab being closed. */
    const lostWith = async (r: Rig, harness: 'claude' | 'codex', effort: string): Promise<{ id: string; root: string }> => {
      await reported(r, harness);
      const root = withModels();
      const started = await r.m.startWith({ projectId: r.pid, harness, root, title: 'T', effort });
      expect(started.unapplied).toEqual([]);
      const id = started.agentId;
      await until(() => up(r, id) && runs(r, id, effort), 'the started effort');
      expect(await r.m.send(r.ref(id), 'hello')).toMatchObject({ ok: true });
      await until(() => !!r.store.entry(r.pid, id)?.sessionId, 'the session id in the tab memory');
      await until(() => (r.m.snapshot(r.ref(id))?.entries.some((e) => e.type === (harness === 'claude' ? 'item' : 'user')) ?? false) && up(r, id), 'the turn');
      r.reconnect();
      await client.stop(id);
      expect(await broker(id)).toBeUndefined();
      return { id, root };
    };

    it('Codex: restored under its own id, its next turn runs the effort it was started with; a close forgets it', async () => {
      const efforts = memoryEffortRecord();
      const r = rig(memoryResumeFacts(), { efforts });
      const { id, root } = await lostWith(r, 'codex', 'high');
      expect(turnStarts(root)[0]).toMatchObject({ effort: 'high' });
      expect(efforts.get(id)).toBe('high');
      await r.restorer.restore(r.pid);
      await until(() => up(r, id) && runs(r, id, 'high'), 'the effort set again');
      expect(count(root, 'thread/resume')).toBe(1);
      expect(count(root, 'turn/start')).toBe(1); // setting it sends nothing to the harness by itself
      expect(await r.m.send(r.ref(id), 'again')).toMatchObject({ ok: true });
      await until(() => turnStarts(root).length === 2, 'the turn after the restore');
      expect(turnStarts(root)[1]).toMatchObject({ effort: 'high' });
      await r.panes.close(r.ref(id));
      expect(efforts.get(id)).toBeUndefined();
    });

    it('Claude, across an app restart: the new binary runs the effort the session was started with, not its own level', async () => {
      const file = join(work, `efforts-${randomBytes(4).toString('hex')}.json`);
      const first = rig(memoryResumeFacts(), { efforts: fileEffortRecord(() => file) });
      const { id, root } = await lostWith(first, 'claude', 'medium');
      expect(flags(root)).toEqual([{ effortLevel: 'medium' }]);
      first.m.detachAll();
      // A new run of the app reads the profile's file.
      const second = rig(first.store, { pid: first.pid, efforts: fileEffortRecord(() => file) });
      await second.restorer.restore(second.pid);
      await until(() => up(second, id), 'the session back up');
      await until(() => runs(second, id, 'medium'), 'the effort set again');
      // Sent to the new binary (resuming the session), and that binary reports it runs it.
      const argv = readFileSync(join(root, 'claude-argv.log'), 'utf8').split('\n').filter(Boolean);
      expect(argv).toHaveLength(2);
      expect(argv[1]).toContain('--resume=');
      expect(flags(root)).toEqual([{ effortLevel: 'medium' }, { effortLevel: 'medium' }]);
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ [id]: { effort: 'medium' } });
      await second.panes.close(second.ref(id));
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({});
    });

    it('a pick in the pane is what a restart of the ended session sets again', async () => {
      const r = rig(memoryResumeFacts(), { efforts: memoryEffortRecord() });
      const root = withModels();
      const id = await r.m.start({ projectId: r.pid, harness: 'codex', root, title: 'T' });
      await until(() => up(r, id) && effortOf(r, id) !== undefined, 'the effort picker');
      expect(await r.m.setSetting(r.ref(id), 'effort', 'low')).toMatchObject({ ok: true });
      await r.m.send(r.ref(id), 'quit'); // the harness ends; the tab offers its restart
      await until(() => r.m.snapshot(r.ref(id))?.state === 'ended', 'the ended harness');
      await r.m.restart(r.ref(id), async (_h, dir) => dir);
      await until(() => up(r, id) && runs(r, id, 'low'), 'the effort set again');
      await r.m.send(r.ref(id), 'hello');
      await until(() => turnStarts(root).length === 2, 'the turn after the restart');
      expect(turnStarts(root)[1]).toMatchObject({ effort: 'low' });
      await r.panes.close(r.ref(id));
    });

    it('an effort the restored session does not offer is not claimed: the pane says so and shows what it runs', async () => {
      const r = rig(memoryResumeFacts(), { efforts: memoryEffortRecord(), startOptionsMs: 400 });
      const { id, root } = await lostWith(r, 'codex', 'high');
      rmSync(join(root, 'with-models')); // codex lists no model there any more: no effort is offered
      await r.restorer.restore(r.pid);
      await until(() => up(r, id), 'the session back up');
      await until(() => r.m.snapshot(r.ref(id))?.entries.some((e) => e.type === 'notice' && e.code === EFFORT_NOT_RESTORED_CODE) ?? false, 'the notice');
      expect(JSON.stringify(r.m.snapshot(r.ref(id))?.entries)).toContain(JSON.stringify(effortNotRestoredText('codex', 'high')).slice(1, -1));
      expect(effortOf(r, id)).toBeUndefined();
      expect(r.warns.join('\n')).toMatch(/effort of agent session .* was not set again/);
      await r.m.send(r.ref(id), 'again');
      await until(() => turnStarts(root).length === 2, 'the turn after the restore');
      expect(turnStarts(root)[1]).not.toHaveProperty('effort');
      await r.panes.close(r.ref(id));
    });

    const noticed = (r: Rig, id: string): boolean =>
      r.m.snapshot(r.ref(id))?.entries.some((e) => e.type === 'notice' && e.code === EFFORT_NOT_RESTORED_CODE) ?? false;
    const settle = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));

    it('waits until the new view lists the level: nothing is sent before (a model list that answers late)', async () => {
      const r = rig(memoryResumeFacts(), { efforts: memoryEffortRecord() });
      const { id, root } = await lostWith(r, 'codex', 'high');
      writeFileSync(join(root, 'slow-models'), '800');
      await r.restorer.restore(r.pid);
      await until(() => up(r, id) && runs(r, id, 'high'), 'the effort set again');
      expect(noticed(r, id)).toBe(false);
      expect(r.warns.join('\n')).not.toMatch(/was not set again/);
      await r.m.send(r.ref(id), 'again');
      await until(() => turnStarts(root).length === 2, 'the turn after the restore');
      expect(turnStarts(root)[1]).toMatchObject({ effort: 'high' });
      await r.panes.close(r.ref(id));
    });

    it('a pick made while it waits is what is sent, never the level read before the wait', async () => {
      const efforts = memoryEffortRecord();
      const r = rig(memoryResumeFacts(), { efforts, startOptionsMs: 5000 });
      const { id, root } = await lostWith(r, 'codex', 'high');
      // The restored thread runs gpt-c, which offers only low: high is not listed, so the re-apply waits.
      writeFileSync(join(root, 'only-c'), '');
      await r.restorer.restore(r.pid);
      await until(() => up(r, id) && effortOf(r, id) !== undefined, 'the effort picker');
      expect(await r.m.setSetting(r.ref(id), 'effort', 'low')).toMatchObject({ ok: true });
      expect(efforts.get(id)).toBe('low');
      await settle(600); // past the re-apply's next look
      expect(noticed(r, id)).toBe(false);
      expect(r.warns.join('\n')).not.toMatch(/was not set again/);
      await r.m.send(r.ref(id), 'again');
      await until(() => turnStarts(root).length === 2, 'the turn after the restore');
      expect(turnStarts(root)[1]).toMatchObject({ effort: 'low' });
      await r.panes.close(r.ref(id));
    });

    it('a level dropped while it waits (a model change) is neither sent nor told; a close while it waits sends nothing', async () => {
      const efforts = memoryEffortRecord();
      const r = rig(memoryResumeFacts(), { efforts, startOptionsMs: 1200 });
      const { id, root } = await lostWith(r, 'codex', 'high');
      writeFileSync(join(root, 'only-c'), '');
      await r.restorer.restore(r.pid);
      await until(() => up(r, id) && effortOf(r, id) !== undefined, 'the effort picker');
      // The model the session runs does not offer high: a model change there drops the recorded level.
      expect(await r.m.setModel(r.ref(id), 'gpt-c')).toMatchObject({ ok: true });
      expect(efforts.get(id)).toBeUndefined();
      await settle(1800); // past the re-apply's bound
      expect(noticed(r, id)).toBe(false);
      expect(r.warns.join('\n')).not.toMatch(/was not set again/);
      await r.panes.close(r.ref(id));

      // A close while the re-apply waits: nothing is sent, nothing is told.
      const second = rig(memoryResumeFacts(), { efforts: memoryEffortRecord(), startOptionsMs: 1200 });
      const lost2 = await lostWith(second, 'codex', 'high');
      writeFileSync(join(lost2.root, 'only-c'), '');
      await second.restorer.restore(second.pid);
      await until(() => up(second, lost2.id), 'the session back up');
      await second.panes.close(second.ref(lost2.id));
      await settle(1800);
      expect(second.warns.join('\n')).not.toMatch(/was not set again/);
    });

    it('a refused set is not recorded: the level the session took stays', async () => {
      const efforts = memoryEffortRecord();
      const r = rig(memoryResumeFacts(), { efforts });
      const id = await r.m.start({ projectId: r.pid, harness: 'codex', root: withModels(), title: 'T' });
      await until(() => up(r, id) && effortOf(r, id) !== undefined, 'the effort picker');
      expect(await r.m.setSetting(r.ref(id), 'effort', 'low')).toMatchObject({ ok: true });
      const refused = await r.m.setSetting(r.ref(id), 'effort', 'xhigh'); // not offered by this model
      expect(refused.ok).toBe(false);
      expect(efforts.get(id)).toBe('low');
      await r.panes.close(r.ref(id));
    });

    it('Claude: a model change to one with no effort levels drops the record, so a later start tells nothing false', async () => {
      const efforts = memoryEffortRecord();
      const r = rig(memoryResumeFacts(), { efforts, startOptionsMs: 1200 });
      await reported(r, 'claude');
      const root = withModels();
      const started = await r.m.startWith({ projectId: r.pid, harness: 'claude', root, title: 'T', effort: 'medium' });
      const id = started.agentId;
      await until(() => up(r, id) && runs(r, id, 'medium'), 'the started effort');
      expect(efforts.get(id)).toBe('medium');
      expect(await r.m.setModel(r.ref(id), 'plain')).toMatchObject({ ok: true });
      expect(efforts.get(id)).toBeUndefined();
      expect(await r.m.send(r.ref(id), 'hello')).toMatchObject({ ok: true });
      await until(() => !!r.store.entry(r.pid, id)?.sessionId, 'the session id in the tab memory');
      await until(() => (r.m.snapshot(r.ref(id))?.entries.some((e) => e.type === 'item') ?? false) && up(r, id), 'the turn');
      r.reconnect();
      await client.stop(id);
      await r.restorer.restore(r.pid);
      await until(() => up(r, id) && r.m.snapshot(r.ref(id))?.session?.setup.model === 'plain', 'the session back up on its model');
      await settle(1800); // past the re-apply's bound
      expect(noticed(r, id)).toBe(false);
      expect(flags(root)).toEqual([{ effortLevel: 'medium' }]); // nothing sent to the new binary
      await r.panes.close(r.ref(id));
    });

    it('Codex: a level the next model drops is forgotten, and not set again after switching back without a pick', async () => {
      const efforts = memoryEffortRecord();
      const r = rig(memoryResumeFacts(), { efforts });
      const root = withModels();
      writeFileSync(join(root, 'with-model-c'), '');
      const id = await r.m.start({ projectId: r.pid, harness: 'codex', root, title: 'T' });
      await until(() => up(r, id) && effortOf(r, id) !== undefined, 'the effort picker');
      expect(await r.m.setSetting(r.ref(id), 'effort', 'high')).toMatchObject({ ok: true });
      // A model that offers it too keeps it; one that does not drops it, as the adapter drops its choice.
      expect(await r.m.setModel(r.ref(id), 'gpt-b')).toMatchObject({ ok: true });
      expect(efforts.get(id)).toBe('high');
      expect(await r.m.setModel(r.ref(id), 'gpt-c')).toMatchObject({ ok: true });
      expect(efforts.get(id)).toBeUndefined();
      expect(await r.m.setModel(r.ref(id), 'gpt-a')).toMatchObject({ ok: true });
      expect(efforts.get(id)).toBeUndefined();
      expect(await r.m.send(r.ref(id), 'hello')).toMatchObject({ ok: true });
      await until(() => r.store.entry(r.pid, id)?.sessionId === 'thread-1', 'the thread id in the tab memory');
      await until(() => turnStarts(root).length === 1 && up(r, id), 'the turn');
      expect(turnStarts(root)[0]).not.toHaveProperty('effort'); // the session itself no longer holds high
      r.reconnect();
      await client.stop(id);
      await r.restorer.restore(r.pid);
      await until(() => up(r, id) && effortOf(r, id) !== undefined, 'the session back up');
      await settle(400);
      await r.m.send(r.ref(id), 'again');
      await until(() => turnStarts(root).length === 2, 'the turn after the restore');
      expect(turnStarts(root)[1]).not.toHaveProperty('effort');
      await r.panes.close(r.ref(id));
    });
  });
});

describe('fork into a new tab', () => {
  const sameRoot = async (_h: string, root: string): Promise<string> => root;

  it('a Codex fork is a new agent id in the same directory, from the source thread, with the source permissions; the source is untouched', async () => {
    const record = memoryPermissionRecord();
    const { m } = app(undefined, record);
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'Fix the build' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    expect(await m.setSetting(ref(id), 'permissions', 'read-only')).toMatchObject({ ok: true });
    await m.send(ref(id), 'hello');
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'the turn to end');
    const authorized: Array<[string, string]> = [];
    const forked = await m.fork(ref(id), 'Fix the build (fork)', async (h, r) => {
      authorized.push([h, r]);
      return r;
    });
    expect(forked.agentId).not.toBe(id);
    expect(forked).toMatchObject({ harness: 'codex', root });
    expect(authorized).toEqual([['codex', root]]);
    await until(() => m.snapshot(ref(forked.agentId))?.state === 'idle', 'the fork to run');
    const forks = fakeLog(root).filter((l) => l.includes('"method":"thread/fork"')).map((l) => (JSON.parse(l) as { params: Record<string, unknown> }).params);
    expect(forks).toEqual([expect.objectContaining({ threadId: 'thread-1', cwd: root, approvalPolicy: 'on-request', sandbox: 'read-only' })]);
    expect(record.get(forked.agentId)).toEqual(record.get(id));
    expect(m.snapshot(ref(forked.agentId))?.session?.sessionId).toBe('thread-fork');
    expect(m.snapshot(ref(id))?.session?.sessionId).toBe('thread-1');
    const listed = await client.list();
    expect(listed.find((b) => b.id === forked.agentId)).toMatchObject({ root, title: 'Fix the build (fork)', harness: 'codex' });
    expect(listed.find((b) => b.id === id)).toMatchObject({ sessionId: 'thread-1', live: true });
    await m.close(ref(forked.agentId));
    await m.close(ref(id));
  });

  it('starts nothing when the directory now resolves elsewhere, or there is no conversation yet', async () => {
    const { m } = app();
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    await expect(m.fork(ref(id), 'T (fork)', sameRoot)).rejects.toThrow(/no conversation/);
    await m.send(ref(id), 'hello');
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'the turn to end');
    const before = (await client.list()).length;
    await expect(m.fork(ref(id), 'T (fork)', async () => `${root}-elsewhere`)).rejects.toThrow(/resolves to another path/);
    expect((await client.list()).length).toBe(before);
    expect(fakeLog(root).some((l) => l.includes('"method":"thread/fork"'))).toBe(false);
    await m.close(ref(id));
  });

  it('a Codex fork codex refuses leaves no tab and never becomes a fresh thread', async () => {
    const record = memoryPermissionRecord();
    const { m } = app(undefined, record);
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    await m.send(ref(id), 'hello');
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'the turn to end');
    writeFileSync(join(root, 'refuse-fork'), '');
    const before = (await client.list()).map((b) => b.id);
    const err = (await m.fork(ref(id), 'T (fork)', sameRoot).catch((e: unknown) => e)) as ForkFailed;
    expect(err).toBeInstanceOf(ForkFailed);
    expect(err.message).toBe('Could not fork the session: no rollout found for thread thread-1');
    // Nothing of the fork is left: no broker, no record, no view.
    await until(async () => (await client.list()).every((b) => before.includes(b.id)), 'the failed fork to be stopped');
    expect(record.get(err.agentId)).toBeUndefined();
    expect(m.snapshot(ref(err.agentId))).toBeNull();
    expect(forksOf(m).size).toBe(0); // the close dropped the fork's intent
    // Give a view that attached again the time to start a thread: none may.
    await new Promise((r) => setTimeout(r, 500));
    const methods = fakeLog(root).map((l) => (JSON.parse(l) as { method?: string }).method);
    expect(methods.filter((x) => x === 'thread/start')).toHaveLength(1); // the source's own
    expect(methods.filter((x) => x === 'thread/fork').length).toBeGreaterThanOrEqual(1);
    expect(m.snapshot(ref(id))?.session?.sessionId).toBe('thread-1');
    await m.close(ref(id));
  });

  it('a failed fork keeps its intent until its close completed, and keeps it when the close fails', async () => {
    const { m } = app();
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    await m.send(ref(id), 'hello');
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'the turn to end');
    writeFileSync(join(root, 'refuse-fork'), '');
    const realClose = m.close.bind(m);
    const atClose: number[] = [];
    m.close = async (r) => {
      atClose.push(forksOf(m).size);
      return realClose(r);
    };
    await expect(m.fork(ref(id), 'T (fork)', sameRoot)).rejects.toBeInstanceOf(ForkFailed);
    expect(atClose).toEqual([1]); // still there while it is closed
    expect(forksOf(m).size).toBe(0);
    // A close that fails leaves a session that must never start as a fresh thread: its intent stays.
    m.close = async () => {
      throw new Error('the helper did not answer');
    };
    const err = (await m.fork(ref(id), 'T (fork)', sameRoot).catch((e: unknown) => e)) as ForkFailed;
    expect(err).toBeInstanceOf(ForkFailed);
    expect(forksOf(m).size).toBe(1);
    await realClose(ref(err.agentId));
    expect(forksOf(m).size).toBe(0);
    await realClose(ref(id));
  });

  it('a fork that does not run within its start time is closed with that reason', async () => {
    const { m } = app(undefined, undefined, undefined, 400);
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    await m.send(ref(id), 'hello');
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'the turn to end');
    writeFileSync(join(root, 'park-fork'), '');
    const before = (await client.list()).map((b) => b.id);
    const late = new Promise((r) => setTimeout(() => r('no answer'), 8000));
    const err = await Promise.race([m.fork(ref(id), 'T (fork)', sameRoot).catch((e: unknown) => e), late]);
    expect(err).toBeInstanceOf(ForkFailed);
    expect((err as ForkFailed).message).toBe('Could not fork the session: the fork did not start in time');
    await until(async () => (await client.list()).every((b) => before.includes(b.id)), 'the late fork to be stopped');
    unlinkSync(join(root, 'park-fork'));
    await m.close(ref(id));
  });

  it('a Codex fork whose view is lost before it runs is forked again by the next view, never started fresh', async () => {
    const { m } = app();
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    await m.send(ref(id), 'hello');
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'the turn to end');
    writeFileSync(join(root, 'park-fork'), '');
    const before = (await client.list()).map((b) => b.id);
    const forking = m.fork(ref(id), 'T (fork)', sameRoot);
    const forks = () => fakeLog(root).filter((l) => (JSON.parse(l) as { method?: string }).method === 'thread/fork').length;
    let next = '';
    await until(async () => {
      next = (await client.list()).find((b) => !before.includes(b.id))?.id ?? '';
      return next !== '' && forks() === 1;
    }, 'the fork asked of codex');
    // The view goes (a detach, as a disconnect does) before codex answers; the next view must fork, not start.
    m.detach(ref(next));
    unlinkSync(join(root, 'park-fork'));
    m.attach(ref(next));
    const forked = await forking;
    expect(forked.agentId).toBe(next);
    expect(m.snapshot(ref(next))?.session?.sessionId).toBe('thread-fork');
    const methods = fakeLog(root).map((l) => (JSON.parse(l) as { method?: string }).method);
    expect(methods.filter((x) => x === 'thread/start')).toHaveLength(1); // the source's own
    expect(forks()).toBe(2);
    await m.close(ref(next));
    await m.close(ref(id));
  });

  describe('a Claude fork over the real helper (stand-in claude)', () => {
    const argvs = (root: string): string[][] => {
      try {
        return readFileSync(join(root, 'claude-argv.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]);
      } catch {
        return [];
      }
    };
    /** The sessions whose transcript holds a conversation (what the history reader finds). */
    const withHistory = new Set<string>();
    const claudeApp = () => {
      const read: string[] = [];
      const seen: Array<{ agentId: string; conversed: boolean }> = [];
      // The app's memory of its tabs, as main keeps it (what a restore plans from once the broker is gone).
      const store = memoryResumeFacts();
      const restorer = new SessionRestorer({
        store,
        sessions: async () => [],
        revive: async () => 'started',
        attach: () => undefined,
        isConnected: () => true,
      });
      const memory: SessionMemory = {
        recall: (r) => restorer.recall(r),
        started: (r, facts) => restorer.started(r, facts),
        seen: (r, state, conversed) => {
          seen.push({ agentId: r.agentId, conversed });
          restorer.seen(r, state, conversed);
        },
      };
      /** What a restore would do with the tab once its broker is gone. */
      const plan = (agentId: string) => planRestore(store.tabs('p1'), []).find((step) => step.agentId === agentId);
      const record = memoryPermissionRecord();
      const m = new BrokerAgentManager({
        profileHash: () => hash,
        client: () => client,
        startClient: async () => client,
        permissionRecord: record,
        memory,
        adapter: (h) =>
          h === 'claude'
            ? new ClaudeAdapter({
                auth: async () => null,
                statusDelayMs: 0,
                sessions: {
                  list: async () => [],
                  // The source's transcript has its turn; the fork has none until its own (as the probe showed).
                  history: async (id: string) => {
                    read.push(id);
                    if (!withHistory.has(id)) return [];
                    return [{ type: 'user', uuid: 'u1', parent_tool_use_id: null, message: { role: 'user', content: 'hello' } }];
                  },
                  rename: async () => true,
                },
              })
            : new CodexAdapter({ version: async () => '0.173.0' }),
        retryMs: 20,
        slowRetryMs: 50,
      });
      managers.push(m);
      return { m, seen, record, read, plan };
    };
    /** A Claude source with a turn, and its fork up. */
    const forked = async () => {
      const app = claudeApp();
      const root = newRoot();
      const src = await app.m.start({ projectId: 'p1', harness: 'claude', root, title: 'Source' });
      await until(idle(app.m, src), 'the source');
      await turn(app.m, src);
      const srcSession = app.m.snapshot(ref(src))!.session!.sessionId;
      withHistory.add(srcSession);
      const { agentId } = await app.m.fork(ref(src), 'Source (fork)', async (_h, r) => r);
      await until(idle(app.m, agentId), 'the fork');
      const own = app.m.snapshot(ref(agentId))!.session!.sessionId;
      return { ...app, root, src, srcSession, fork: agentId, own };
    };
    const idle = (m: BrokerAgentManager, id: string) => () => m.snapshot(ref(id))?.link === 'attached' && m.snapshot(ref(id))?.state === 'idle';
    const turn = async (m: BrokerAgentManager, id: string): Promise<void> => {
      const n = m.snapshot(ref(id))!.entries.filter((e) => e.type === 'item').length;
      expect(await m.send(ref(id), 'hello')).toMatchObject({ ok: true });
      await until(() => (m.snapshot(ref(id))?.entries.filter((e) => e.type === 'item').length ?? 0) > n && m.snapshot(ref(id))?.state === 'idle', 'the turn');
    };
    const stopped = async (m: BrokerAgentManager, id: string): Promise<void> => {
      await m.stop(ref(id));
      await until(() => m.snapshot(ref(id))?.state === 'ended' || m.snapshot(ref(id))?.link === 'not-running', 'the end');
    };

    it('launches the binary as a fork of the source; until its own turn a restart forks again, never resumes', async () => {
      const { m, seen, record, read, plan } = claudeApp();
      const root = newRoot();
      const src = await m.start({ projectId: 'p1', harness: 'claude', root, title: 'Source' });
      await until(idle(m, src), 'the source');
      await turn(m, src);
      const srcSession = m.snapshot(ref(src))!.session!.sessionId;
      withHistory.add(srcSession);
      const forked = await m.fork(ref(src), 'Source (fork)', async (_h, r) => r);
      await until(idle(m, forked.agentId), 'the fork');
      const forkSession = m.snapshot(ref(forked.agentId))!.session!.sessionId;
      expect(forkSession).not.toBe(srcSession);
      // Its first view shows the source's conversation (the fork has no transcript of its own yet).
      expect(read).toContain(srcSession);
      await until(() => m.snapshot(ref(forked.agentId))!.entries.some((e) => e.type === 'user'), "the source's history in the fork");
      const launch = argvs(root).at(-1)!;
      expect(launch).toEqual(expect.arrayContaining([`--resume=${srcSession}`, '--fork-session', `--session-id=${forkSession}`]));
      expect(launch.indexOf('--fork-session')).toBeLessThan(launch.indexOf(`--session-id=${forkSession}`));
      expect(record.get(forked.agentId)).toEqual(record.get(src));
      // The fork shows the source's conversation, but has had no turn: never told as conversed.
      expect(seen.filter((x) => x.agentId === forked.agentId).every((x) => !x.conversed)).toBe(true);
      // Once its broker is gone there is nothing to resume: a restore forgets it, as a new tab with no turn.
      expect(plan(forked.agentId)).toEqual({ agentId: forked.agentId, kind: 'forget', why: 'nothing-to-resume' });
      await stopped(m, forked.agentId);
      const reads = read.filter((x) => x === srcSession).length;
      await m.restart(ref(forked.agentId));
      // Its view goes before it is up and another opens: that one shows the fork too (the source's history).
      m.detach(ref(forked.agentId));
      m.attach(ref(forked.agentId));
      await until(idle(m, forked.agentId), 'the restarted fork');
      await until(() => read.filter((x) => x === srcSession).length > reads, "the source's history again");
      expect(read.at(-1)).toBe(srcSession);
      const again = argvs(root).at(-1)!;
      expect(again).toEqual(expect.arrayContaining([`--resume=${srcSession}`, '--fork-session']));
      expect(again).not.toContain(`--resume=${forkSession}`);
      // Its own turn: from then on it is a conversation of its own, resumed as itself.
      const ownSession = m.snapshot(ref(forked.agentId))!.session!.sessionId;
      await turn(m, forked.agentId);
      await until(() => seen.some((x) => x.agentId === forked.agentId && x.conversed), 'told conversed');
      await stopped(m, forked.agentId);
      await m.restart(ref(forked.agentId));
      await until(idle(m, forked.agentId), 'the resumed fork');
      const resumed = argvs(root).at(-1)!;
      expect(resumed).toContain(`--resume=${ownSession}`);
      expect(resumed).not.toContain('--fork-session');
      await m.close(ref(forked.agentId));
      await m.close(ref(src));
    });

    it('counts its own turn from the start: a view lost while that turn runs still leaves it resumable as itself', async () => {
      const { m, seen, plan, root, fork, own } = await forked();
      expect(await m.send(ref(fork), 'a slow one')).toMatchObject({ ok: true });
      // The turn has started and not ended yet: the fork is a conversation of its own already.
      expect(seen.filter((x) => x.agentId === fork).at(-1)?.conversed).toBe(true);
      m.detach(ref(fork));
      await new Promise((r) => setTimeout(r, 2000)); // the turn ends while nothing watches
      m.attach(ref(fork));
      await until(idle(m, fork), 'the fork again');
      expect(seen.filter((x) => x.agentId === fork).at(-1)?.conversed).toBe(true);
      expect(plan(fork)).toEqual({ agentId: fork, kind: 'resume', sessionId: own });
      await stopped(m, fork);
      await m.restart(ref(fork));
      await until(idle(m, fork), 'the resumed fork');
      const resumed = argvs(root).at(-1)!;
      expect(resumed).toContain(`--resume=${own}`);
      expect(resumed).not.toContain('--fork-session');
      await m.close(ref(fork));
    });

    it('a view opened on the fork\'s own session that shows a conversation counts it, though this run saw no turn', async () => {
      const { m, seen, plan, fork, own } = await forked();
      m.detach(ref(fork));
      // A turn this run never saw (another app attached meanwhile): the fork's own transcript holds it.
      withHistory.add(own);
      m.attach(ref(fork));
      await until(() => seen.some((x) => x.agentId === fork && x.conversed), 'told conversed');
      expect(plan(fork)).toEqual({ agentId: fork, kind: 'resume', sessionId: own });
      await m.close(ref(fork));
    });

    it('forks again on a restart only while the source is idle', async () => {
      const { m, root, src, srcSession, fork } = await forked();
      await stopped(m, fork);
      const launches = argvs(root).length;
      expect(await m.send(ref(src), 'a slow one')).toMatchObject({ ok: true });
      await expect(m.restart(ref(fork))).rejects.toThrow(/forked again from its source, which is busy now/);
      expect(argvs(root)).toHaveLength(launches);
      await until(idle(m, src), 'the source idle again');
      await m.restart(ref(fork));
      await until(idle(m, fork), 'the fork again');
      expect(argvs(root).at(-1)).toEqual(expect.arrayContaining([`--resume=${srcSession}`, '--fork-session']));
      await m.close(ref(fork));
      await m.close(ref(src));
    });
  });

  describe('a Claude fork (stub helper)', () => {
    const SRC = '5f0c1e2a-0000-4000-8000-0000000000aa';
    /** A manager whose source tab is an attached, idle Claude session in `/w/app` (no real Claude). */
    const rig = (start: (spec: Record<string, unknown>) => Promise<void>, restoring: () => boolean = () => false) => {
      const starts: Array<Record<string, unknown>> = [];
      const record = memoryPermissionRecord();
      const stub = {
        list: async () => [],
        start: async (_id: string, spec: Record<string, unknown>) => {
          starts.push(spec);
          await start(spec);
        },
        attach: async () => {
          throw new Error('stub helper: no attach');
        },
      } as unknown as BrokerClient;
      const m = new BrokerAgentManager({
        profileHash: () => hash,
        client: () => stub,
        startClient: async () => stub,
        isDirectory: async () => true,
        permissionRecord: record,
        memory: { recall: () => null, started: () => undefined, seen: () => undefined, restoring },
        adapter: () => new CodexAdapter(),
        retryMs: 20,
        slowRetryMs: 50,
      });
      managers.push(m);
      const source = {
        projectId: 'p1',
        agentId: 'src',
        harness: 'claude',
        root: '/w/app',
        link: 'attached',
        view: {
          state: 'idle',
          session: { type: 'session', sessionId: SRC, capabilities: { fork: true } },
          entries: [{ type: 'user', text: 'hi' }],
          settings: [{ id: 'permissionMode', current: 'acceptEdits' }],
        },
      };
      (m as unknown as { of: () => unknown }).of = () => source;
      return { m, starts, record, source };
    };

    it('checks the source again after consent: a turn that started meanwhile forks nothing', async () => {
      const { m, starts, source } = rig(async () => undefined);
      const turnStarts = async (_h: string, root: string): Promise<string> => {
        source.view.state = 'running';
        return root;
      };
      await expect(m.fork(ref('src'), 'T (fork)', turnStarts)).rejects.toThrow();
      expect(starts).toEqual([]);
      m.detachAll();
    });

    it('refuses a source that is being started again, before consent and again after it, starting nothing', async () => {
      const asked: string[] = [];
      const consent = async (_h: string, root: string): Promise<string> => (asked.push(root), root);
      const { m, starts } = rig(async () => undefined, () => true);
      await expect(m.fork(ref('src'), 'T (fork)', consent)).rejects.toThrow(/being started again/);
      expect(asked).toEqual([]);
      // A start again that begins while consent is asked.
      let restoring = false;
      const late = rig(async () => undefined, () => restoring);
      const meanwhile = async (_h: string, root: string): Promise<string> => ((restoring = true), root);
      await expect(late.m.fork(ref('src'), 'T (fork)', meanwhile)).rejects.toThrow(/being started again/);
      expect([...starts, ...late.starts]).toEqual([]);
      m.detachAll();
      late.m.detachAll();
    });

    it('says to update the helper when an older one refuses the fork field (its own text, through the real client)', async () => {
      // What a helper from before `forkFrom` prints for it (captured from main's helper built before this change).
      const old = join(work, 'bin', 'old-helper');
      writeFileSync(old, `#!/bin/sh\ncat >/dev/null\necho 'agent-start: agent spec: unknown field "forkFrom"' >&2\nexit 2\n`);
      chmodSync(old, 0o755);
      const oldClient = new BrokerClient(new LocalBrokerSpawn(old, env), hash);
      const { m, record } = rig(async (spec) => {
        await oldClient.start('oldfork001', spec as never);
      });
      await expect(m.fork(ref('src'), 'T (fork)', sameRoot)).rejects.toThrow(
        "This host's helper is older than this app and cannot fork a Claude session. Reconnect the project to update it.",
      );
      expect(record.get('src')).toBeUndefined();
      m.detachAll();
    });
  });
});

describe('/cd: a session moved to another directory (real helper, stand-in claude and codex)', () => {
  afterEach(() => {
    client.failStops = 0;
  });
  const lines = (root: string, file: string): string[] => {
    try {
      return readFileSync(join(root, file), 'utf8').split('\n').filter(Boolean);
    } catch {
      return [];
    }
  };
  const cdPaths = (root: string): string[] => lines(root, 'claude-cd.log').map((l) => (JSON.parse(l) as { path: string }).path);
  /** A manager with the app's tab memory, as main wires it (the restorer is the session memory and lists through it). */
  const movingApp = (
    o: { cdReplyTimeoutMs?: number; replyTimeoutMs?: number; permissions?: () => AgentPermissions; permissionRecord?: PermissionRecord } = {},
  ) => {
    const store = memoryResumeFacts();
    let manager: BrokerAgentManager | null = null;
    const restorer = new SessionRestorer({
      store,
      sessions: (projectId) => manager!.listed(projectId),
      revive: async () => 'started',
      attach: () => undefined,
      isConnected: () => true,
    });
    const m = new BrokerAgentManager({
      profileHash: () => hash,
      client: () => client,
      startClient: async () => client,
      memory: restorer,
      adapter: (h) =>
        h === 'claude'
          ? new ClaudeAdapter({ auth: async () => null, statusDelayMs: 0, sessions: { list: async () => [], history: async () => [], rename: async () => true } })
          : new CodexAdapter({ version: async () => '0.173.0' }),
      retryMs: 20,
      slowRetryMs: 50,
      ...o,
    });
    manager = m;
    managers.push(m);
    return { m, store, restorer };
  };
  const idle = (m: BrokerAgentManager, id: string) => () => m.snapshot(ref(id))?.link === 'attached' && m.snapshot(ref(id))?.state === 'idle';
  /** A session of `harness` in a new directory, with one turn of its own. */
  const conversed = async (harness: 'claude' | 'codex', o: Parameters<typeof movingApp>[0] = {}) => {
    const app = movingApp(o);
    const from = newRoot();
    const id = await app.m.start({ projectId: 'p1', harness, root: from, title: 'Work' });
    await until(idle(app.m, id), 'the session');
    expect(await app.m.send(ref(id), 'hello')).toMatchObject({ ok: true });
    // Its turn ended (the stand-in codex answers with no item, the stand-in claude with one).
    const done = harness === 'claude' ? 'item' : 'user';
    await until(() => (app.m.snapshot(ref(id))?.entries.some((e) => e.type === done) ?? false) && idle(app.m, id)(), 'the turn');
    const sessionId = app.m.snapshot(ref(id))!.session!.sessionId;
    return { ...app, from, id, sessionId };
  };
  const listed = async (id: string) => (await client.list()).find((b) => b.id === id && b.live && !b.exited);
  /** Live brokers of the harness session on the host (one writer: never more than one). */
  const holders = async (sessionId: string) => (await client.list()).filter((b) => b.sessionId === sessionId && b.live && !b.exited);
  /** The manager's own session (what a test cannot reach through its surface). */
  const held = (m: BrokerAgentManager, id: string) =>
    [
      ...(m as unknown as { sessions: Map<string, { agentId: string; key: string; link: string; view: Record<string, unknown> }> }).sessions.values(),
    ].find((x) => x.agentId === id)!;

  it('Claude: the binary moves to the RESOLVED directory first, then it is restarted there under the same agent id, resuming it', async () => {
    const { m, store, from, id, sessionId } = await conversed('claude');
    // `authorize` resolves what was asked for (a link, on the session's host) to another path: that path is used.
    const asked = newRoot();
    const to = newRoot();
    const authorized: Array<[string, string]> = [];
    expect(await m.changeDirectory(ref(id), asked, async (h, r) => (authorized.push([h, r]), to))).toEqual({ root: to, changed: true });
    expect(authorized).toEqual([['claude', asked]]);
    // The move went to the running binary with the resolved path alone (never a trust field), before it was stopped.
    expect(lines(from, 'claude-cd.log').map((l) => JSON.parse(l) as Record<string, unknown>)).toEqual([
      expect.objectContaining({ subtype: 'set_cwd', path: to }),
    ]);
    expect(lines(from, 'claude-cd.log')[0]).not.toMatch(/trust/);
    await until(idle(m, id), 'the session in its new directory');
    // The broker runs there under the same agent id, resuming the same session.
    expect(await listed(id)).toMatchObject({ root: to, sessionId, harness: 'claude' });
    expect(lines(to, 'claude-argv.log').map((l) => JSON.parse(l) as string[]).at(-1)).toContain(`--resume=${sessionId}`);
    expect(lines(asked, 'claude-argv.log')).toEqual([]);
    expect(m.snapshot(ref(id))!.cwd).toBe(to);
    expect(store.get('p1', id)).toMatchObject({ cwd: to, sessionId });
    await until(() => JSON.stringify(m.snapshot(ref(id))!.entries).includes(movedText('claude', to, true)), 'the notice');
    // A resume that names the session's earlier directory reaches its one writer, never a second Claude.
    expect(await m.start({ projectId: 'p1', harness: 'claude', root: from, title: 'Work', resume: sessionId })).toBe(id);
    expect((await holders(sessionId)).map((b) => b.id)).toEqual([id]);
    await m.close(ref(id));
  });

  it('Codex: restarted in the resolved directory resuming the thread there (no move of its own first)', async () => {
    const { m, store, from, id, sessionId } = await conversed('codex');
    const asked = newRoot();
    const to = newRoot();
    expect(await m.changeDirectory(ref(id), asked, async () => to)).toEqual({ root: to, changed: true });
    await until(idle(m, id), 'the session in its new directory');
    expect(await listed(id)).toMatchObject({ root: to, sessionId, harness: 'codex' });
    const resumed = fakeLog(to).map((l) => JSON.parse(l) as { method?: string; params?: { threadId?: string; cwd?: string } }).filter((x) => x.method === 'thread/resume');
    expect(resumed).toEqual([expect.objectContaining({ params: expect.objectContaining({ threadId: sessionId, cwd: to }) })]);
    expect(fakeLog(from).some((l) => l.includes('"method":"thread/resume"'))).toBe(false);
    expect(fakeLog(asked)).toEqual([]);
    expect(store.get('p1', id)).toMatchObject({ cwd: to });
    await until(() => JSON.stringify(m.snapshot(ref(id))!.entries).includes(movedText('codex', to, true)), 'the notice');
    // A resume naming the thread's earlier directory reaches its holder (codex would refuse a second writer).
    expect(await m.start({ projectId: 'p1', harness: 'codex', root: from, title: 'Work', resume: sessionId })).toBe(id);
    expect((await holders(sessionId)).map((b) => b.id)).toEqual([id]);
    await m.close(ref(id));
  });

  it('Codex: the effort the pane picked is set again on the session restarted in its new directory', async () => {
    const app = movingApp();
    const withModels = (): string => {
      const d = newRoot();
      writeFileSync(join(d, 'with-models'), '');
      return d;
    };
    const from = withModels();
    const id = await app.m.start({ projectId: 'p1', harness: 'codex', root: from, title: 'Work' });
    const effort = () => app.m.snapshot(ref(id))?.settings.find((st) => st.id === 'effort');
    await until(() => idle(app.m, id)() && effort() !== undefined, 'the effort picker');
    expect(await app.m.setSetting(ref(id), 'effort', 'low')).toMatchObject({ ok: true });
    expect(await app.m.send(ref(id), 'hello')).toMatchObject({ ok: true });
    await until(() => (app.m.snapshot(ref(id))?.entries.some((e) => e.type === 'user') ?? false) && idle(app.m, id)(), 'the turn');
    const to = withModels();
    expect(await app.m.changeDirectory(ref(id), to, async () => to)).toEqual({ root: to, changed: true });
    await until(() => idle(app.m, id)() && effort()?.current === 'low' && effort()?.choices.find((c) => c.id === 'low')?.label === 'low', 'the effort set again');
    await app.m.send(ref(id), 'again');
    const turns = () => fakeLog(to).filter((l) => l.includes('"method":"turn/start"'));
    await until(() => turns().length === 1, 'the turn in the new directory');
    expect((JSON.parse(turns()[0]!) as { params: Record<string, unknown> }).params).toMatchObject({ effort: 'low' });
    await app.m.close(ref(id));
  });

  it('Codex: a turn that starts while the move is being authorized is never cut by the stop', async () => {
    const { m, from, id } = await conversed('codex');
    const before = await listed(id);
    const to = newRoot();
    // The approval keeps the turn waiting: by the stop, the session is no longer idle.
    const moving = m.changeDirectory(ref(id), to, async (_h, r) => {
      await m.send(ref(id), 'approve');
      await until(() => (m.snapshot(ref(id))?.pending.length ?? 0) === 1, 'the approval');
      return r;
    });
    await expect(moving).rejects.toThrow(CD_NOT_IDLE);
    expect(await listed(id)).toMatchObject({ root: from, pid: before!.pid, startedAt: before!.startedAt });
    expect(m.snapshot(ref(id))!.pending).toHaveLength(1);
    // Only the trust decision ran there (before anything changes); no app-server was started in it.
    expect(fakeLog(to).some((l) => l.includes('"method":"thread/'))).toBe(false);
    await m.close(ref(id));
  });

  it('a refused consent, a busy session, the same directory and a refused move change nothing', async () => {
    const { m, store, from, id } = await conversed('claude');
    const before = await listed(id);
    const to = newRoot();
    await expect(m.changeDirectory(ref(id), to, async () => Promise.reject(new Error(AGENT_CONSENT_REQUIRED)))).rejects.toThrow(AGENT_CONSENT_REQUIRED);
    expect(await m.changeDirectory(ref(id), from, async (_h, r) => r)).toEqual({ root: from, changed: false });
    // Claude Code has not trusted the directory: refused with why, the session goes on where it was.
    writeFileSync(join(to, 'untrusted'), '');
    await expect(m.changeDirectory(ref(id), to, async (_h, r) => r)).rejects.toThrow(needsTrustText(to));
    expect(await m.send(ref(id), 'slow')).toMatchObject({ ok: true });
    await until(() => m.snapshot(ref(id))?.state === 'running', 'the slow turn');
    await expect(m.changeDirectory(ref(id), to, async (_h, r) => r)).rejects.toThrow(CD_NOT_IDLE);
    await until(idle(m, id), 'the slow turn to end');
    // The same broker, in the same directory, with the same memory; only the trust refusal reached the binary.
    expect(await listed(id)).toMatchObject({ root: from, pid: before!.pid, startedAt: before!.startedAt });
    expect(lines(from, 'claude-cd.log')).toHaveLength(1);
    expect(store.get('p1', id)).toMatchObject({ cwd: from });
    await m.close(ref(id));
  });

  it('refuses before anything reaches the harness: something waiting or queued, an unturned fork, a restore, a directory gone', async () => {
    const { m, restorer, from, id } = await conversed('claude');
    const before = await listed(id);
    const to = newRoot();
    let asked = 0;
    const authorize = async (_h: string, r: string) => (asked++, r);
    const s = held(m, id);
    const view = s.view;
    // An idle view with a request still waiting (one that does not block), or with a message queued.
    s.view = { ...view, pending: [{ requestId: 'r1', type: 'question' }] };
    await expect(m.changeDirectory(ref(id), to, authorize)).rejects.toThrow(CD_NOT_IDLE);
    s.view = { ...view, queue: [{ id: 'q1', text: 'later' }] };
    await expect(m.changeDirectory(ref(id), to, authorize)).rejects.toThrow(CD_NOT_IDLE);
    s.view = view;
    // An idle view whose link is not attached (its connection is being opened again): nothing can be moved through it.
    const link = s.link;
    s.link = 'connecting';
    await expect(m.changeDirectory(ref(id), to, authorize)).rejects.toThrow(CD_NOT_IDLE);
    s.link = link;
    // A fork with no turn of its own (its restart forks again, in its source's directory).
    forksOf(m).set(s.key, { source: 'src', sourceRef: ref('src'), started: true, turned: false, ownView: false });
    await expect(m.changeDirectory(ref(id), to, authorize)).rejects.toThrow('no turn of its own');
    forksOf(m).delete(s.key);
    // Being started again by the restore.
    (restorer as unknown as { restoring: () => boolean }).restoring = () => true;
    await expect(m.changeDirectory(ref(id), to, authorize)).rejects.toThrow('being started again');
    delete (restorer as unknown as { restoring?: unknown }).restoring;
    expect(asked).toBe(0);
    // A directory gone after it was authorized: refused before the binary is asked to move.
    const gone = join(real, `gone-${n}`);
    await expect(m.changeDirectory(ref(id), gone, authorize)).rejects.toThrow('not a directory');
    expect(lines(from, 'claude-cd.log')).toEqual([]);
    expect(await listed(id)).toMatchObject({ root: from, pid: before!.pid, startedAt: before!.startedAt });
    await m.close(ref(id));
  });

  it('a restart that fails after the move leaves the tab ended with its memory in the new directory, and no stale notice', async () => {
    const { m, store, id, sessionId } = await conversed('claude');
    const to = newRoot();
    writeFileSync(join(to, 'vanish'), '');
    await expect(m.changeDirectory(ref(id), to, async (_h, r) => r)).rejects.toThrow();
    // The conversation moved with the binary before the stop: a Restart resumes it there.
    expect(store.get('p1', id)).toMatchObject({ cwd: to, sessionId });
    expect(await listed(id)).toBeUndefined();
    await until(() => m.snapshot(ref(id))?.link === 'not-running', 'the tab to show the session ended');
    expect((m as unknown as { stopNotices: Map<string, unknown> }).stopNotices.size).toBe(0);
    await m.close(ref(id));
  });

  it('a stop that fails once after the move is tried again: the session is restarted in the new directory', async () => {
    const { m, store, id, sessionId } = await conversed('claude');
    const to = newRoot();
    client.failStops = 1;
    expect(await m.changeDirectory(ref(id), to, async (_h, r) => r)).toEqual({ root: to, changed: true });
    expect(client.failStops).toBe(0);
    await until(idle(m, id), 'the session in its new directory');
    expect(await listed(id)).toMatchObject({ root: to, sessionId });
    expect((await holders(sessionId)).map((b) => b.id)).toEqual([id]);
    expect(store.get('p1', id)).toMatchObject({ cwd: to });
    await m.close(ref(id));
  });

  it('a stop that keeps failing after the move: the session stays in the new directory for every reader, and /cd there again finishes it', async () => {
    const { m, store, restorer, from, id, sessionId } = await conversed('claude');
    const to = newRoot();
    client.failStops = 99;
    await expect(m.changeDirectory(ref(id), to, async (_h, r) => r)).rejects.toThrow(
      cdNotRestarted('claude', to, 'the helper could not stop it now'),
    );
    // The broker still runs where it was started; the binary and its conversation are in `to`.
    expect(await listed(id)).toMatchObject({ root: from, sessionId });
    expect(store.get('p1', id)).toMatchObject({ cwd: to, sessionId });
    // What lists the session, and a restore pass over that listing, keep it in `to` (never moved back).
    expect((await m.listed('p1')).find((l) => l.agentId === id)).toMatchObject({ root: to });
    await restorer.restore('p1');
    expect(store.get('p1', id)).toMatchObject({ cwd: to });
    // Nothing starts a turn the restart would cut, and a resume from the launcher in `to` reaches the one writer.
    expect(await m.send(ref(id), 'hello')).toMatchObject({ ok: false, error: MOVING });
    expect(await m.start({ projectId: 'p1', harness: 'claude', root: to, title: 'Work', resume: sessionId })).toBe(id);
    expect((await holders(sessionId)).map((b) => b.id)).toEqual([id]);
    // The same /cd again goes through the move latch (the binary is not asked twice) and finishes the move.
    client.failStops = 0;
    expect(await m.changeDirectory(ref(id), to, async (_h, r) => r)).toEqual({ root: to, changed: true });
    await until(idle(m, id), 'the session in its new directory');
    expect(await listed(id)).toMatchObject({ root: to, sessionId });
    expect(cdPaths(from)).toEqual([to]);
    expect((await holders(sessionId)).map((b) => b.id)).toEqual([id]);
    // Restarted there, nothing is owed any more: the same directory is "already there" again.
    expect(await m.changeDirectory(ref(id), to, async (_h, r) => r)).toEqual({ root: to, changed: false });
    await m.close(ref(id));
  });

  it('after a move whose restart failed, /cd back to the old directory is a move (never "already there"), and a Restart resumes where the binary went', async () => {
    const { m, from, id, sessionId } = await conversed('claude');
    const to = newRoot();
    client.failStops = 99;
    await expect(m.changeDirectory(ref(id), to, async (_h, r) => r)).rejects.toThrow(cdNotRestarted('claude', to, 'the helper could not stop it now'));
    client.failStops = 0;
    expect(await m.changeDirectory(ref(id), from, async (_h, r) => r)).toEqual({ root: from, changed: true });
    expect(cdPaths(from)).toEqual([to, from]);
    await until(idle(m, id), 'the session back in its directory');
    expect(await listed(id)).toMatchObject({ root: from, sessionId });

    // Again, and this time the binary ends before the move is finished: its Restart starts it where it moved to.
    const next = newRoot();
    client.failStops = 99;
    await expect(m.changeDirectory(ref(id), next, async (_h, r) => r)).rejects.toThrow(cdNotRestarted('claude', next, 'the helper could not stop it now'));
    client.failStops = 0;
    const broker = (await listed(id))!;
    for (const pid of execFileSync('pgrep', ['-P', String(broker.pid)], { encoding: 'utf8' }).split('\n').filter(Boolean)) process.kill(Number(pid));
    await until(() => m.snapshot(ref(id))?.state === 'ended', 'the binary to end');
    await m.restart(ref(id));
    await until(idle(m, id), 'the restarted session');
    expect(await listed(id)).toMatchObject({ root: next, sessionId });
    expect(lines(next, 'claude-argv.log').map((l) => JSON.parse(l) as string[]).at(-1)).toContain(`--resume=${sessionId}`);
    await m.close(ref(id));
  });

  it('a move that is not answered in time is an unknown outcome, never a refusal: /cd there again finishes it', async () => {
    const { m, store, from, id, sessionId } = await conversed('claude', { cdReplyTimeoutMs: 300 });
    const to = newRoot();
    writeFileSync(join(to, 'slow-cd'), '1200');
    await expect(m.changeDirectory(ref(id), to, async (_h, r) => r)).rejects.toThrow(cdUnanswered('claude', to));
    // The binary moves while main waits; nothing is claimed of where it is: no "already in" the old directory.
    await expect(m.changeDirectory(ref(id), from, async (_h, r) => r)).rejects.toThrow(MOVING);
    expect(store.get('p1', id)).toMatchObject({ cwd: from });
    // An unconfirmed move is not a move the session is owed: what lists it still names the broker's directory.
    expect((await m.listed('p1')).find((l) => l.agentId === id)).toMatchObject({ root: from });
    await new Promise((r) => setTimeout(r, 1300));
    expect(await m.changeDirectory(ref(id), to, async (_h, r) => r)).toEqual({ root: to, changed: true });
    await until(idle(m, id), 'the session in its new directory');
    expect(await listed(id)).toMatchObject({ root: to, sessionId });
    expect(store.get('p1', id)).toMatchObject({ cwd: to });
    expect(cdPaths(from)).toEqual([to]);
    expect((await holders(sessionId)).map((b) => b.id)).toEqual([id]);
    await m.close(ref(id));
  });

  it('a move waits for its own longer answer time, not the one of other commands', async () => {
    const { m, id, sessionId } = await conversed('claude', { replyTimeoutMs: 400, cdReplyTimeoutMs: 5000 });
    const to = newRoot();
    writeFileSync(join(to, 'slow-cd'), '900');
    expect(await m.changeDirectory(ref(id), to, async (_h, r) => r)).toEqual({ root: to, changed: true });
    await until(idle(m, id), 'the session in its new directory');
    expect(await listed(id)).toMatchObject({ root: to, sessionId });
    await m.close(ref(id));
  });

  it("a move whose view's connection closes is an unknown outcome: asked again on a new view, the binary says it is there", async () => {
    const { m, from, id, sessionId } = await conversed('claude');
    const to = newRoot();
    writeFileSync(join(to, 'slow-cd'), '800');
    const moving = m.changeDirectory(ref(id), to, async (_h, r) => r);
    await until(() => cdPaths(from).length === 1, 'the move at the binary');
    m.detach(ref(id));
    await expect(moving).rejects.toThrow(cdUnanswered('claude', to));
    await new Promise((r) => setTimeout(r, 900));
    m.attach(ref(id));
    await until(idle(m, id), 'a new view');
    expect(await m.changeDirectory(ref(id), to, async (_h, r) => r)).toEqual({ root: to, changed: true });
    // The new view asked the binary again (a new host knows no earlier move): it answered that it is there already.
    expect(cdPaths(from)).toEqual([to, to]);
    await until(idle(m, id), 'the session in its new directory');
    expect(await listed(id)).toMatchObject({ root: to, sessionId });
    expect((await holders(sessionId)).map((b) => b.id)).toEqual([id]);
    await m.close(ref(id));
  });

  it('a second move with no answer never replaces a confirmed one: the session stays owed the move the binary confirmed', async () => {
    const { m, from, id, sessionId } = await conversed('claude', { cdReplyTimeoutMs: 300 });
    const to = newRoot();
    client.failStops = 99;
    await expect(m.changeDirectory(ref(id), to, async (_h, r) => r)).rejects.toThrow(cdNotRestarted('claude', to, 'the helper could not stop it now'));
    client.failStops = 0;
    // Elsewhere, and no answer in time: where the binary is now is not known; the confirmed move is still owed.
    const next = newRoot();
    writeFileSync(join(next, 'slow-cd'), '1200');
    await expect(m.changeDirectory(ref(id), next, async (_h, r) => r)).rejects.toThrow(cdUnanswered('claude', next));
    expect((await m.listed('p1')).find((l) => l.agentId === id)).toMatchObject({ root: to });
    // Once the binary moved, the same /cd again finishes that move.
    await new Promise((r) => setTimeout(r, 1300));
    expect(await m.changeDirectory(ref(id), next, async (_h, r) => r)).toEqual({ root: next, changed: true });
    await until(idle(m, id), 'the session in its new directory');
    expect(await listed(id)).toMatchObject({ root: next, sessionId });
    expect(cdPaths(from)).toEqual([to, next]);
    await m.close(ref(id));
  });

  it('Claude: a session with no conversation yet is not moved first; it starts in the new directory as a new session', async () => {
    const app = movingApp();
    const from = newRoot();
    const id = await app.m.start({ projectId: 'p1', harness: 'claude', root: from, title: 'Work' });
    await until(idle(app.m, id), 'the session');
    const to = newRoot();
    expect(await app.m.changeDirectory(ref(id), to, async (_h, r) => r)).toEqual({ root: to, changed: true });
    await until(idle(app.m, id), 'the session in its new directory');
    // No transcript to move: the binary was never asked, and nothing is resumed.
    expect(cdPaths(from)).toEqual([]);
    expect(await listed(id)).toMatchObject({ root: to, harness: 'claude' });
    const argv = lines(to, 'claude-argv.log').map((l) => JSON.parse(l) as string[]).at(-1)!;
    expect(argv.some((a) => a.startsWith('--resume'))).toBe(false);
    await until(() => JSON.stringify(app.m.snapshot(ref(id))!.entries).includes(movedText('claude', to, false)), 'the notice');
    await app.m.close(ref(id));
  });

  describe("the session's own permissions go with it, never the Preferences default", () => {
    const mode = (m: BrokerAgentManager, id: string, setting: string) => m.snapshot(ref(id))?.settings.find((st) => st.id === setting)?.current;
    const resumesIn = (root: string) =>
      fakeLog(root)
        .map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> })
        .filter((x) => x.method === 'thread/resume')
        .map((x) => x.params!);
    const codexLoose = (): AgentPermissions => ({ ...DEFAULT_AGENT_PERMISSIONS, codex: { approvalPolicy: 'never', sandbox: 'danger-full-access' } });

    it('Claude: a session set to ask (default) under a bypass default restarts asking, started without bypass allowed', async () => {
      const bypass = (): AgentPermissions => ({ ...DEFAULT_AGENT_PERMISSIONS, claude: { permissionMode: 'bypassPermissions' } });
      const { m, id, sessionId } = await conversed('claude', { permissions: bypass });
      expect(mode(m, id, 'permissionMode')).toBe('bypassPermissions');
      expect((await listed(id))?.allowBypass).toBe(true);
      expect(await m.setSetting(ref(id), 'permissionMode', 'default')).toMatchObject({ ok: true });
      await until(() => mode(m, id, 'permissionMode') === 'default', 'the narrower mode');
      const to = newRoot();
      expect(await m.changeDirectory(ref(id), to, async (_h, r) => r)).toEqual({ root: to, changed: true });
      await until(idle(m, id), 'the session in its new directory');
      const now = (await listed(id))!;
      expect(now).toMatchObject({ root: to, sessionId });
      expect(now.allowBypass ?? false).toBe(false);
      const argv = lines(to, 'claude-argv.log').map((l) => JSON.parse(l) as string[]).at(-1)!;
      expect(argv).toContain(`--resume=${sessionId}`);
      expect(argv).not.toContain('--allow-dangerously-skip-permissions');
      expect(mode(m, id, 'permissionMode')).toBe('default');
      expect(m.snapshot(ref(id))?.session?.setup.permissionMode).toBe('default');
      await m.close(ref(id));
    });

    it('Claude: a view that shows no mode and no record restarts at Ask, never the shipped Auto (a fallback is never the default)', async () => {
      const record = memoryPermissionRecord();
      const { m, id, sessionId } = await conversed('claude', { permissions: () => DEFAULT_AGENT_PERMISSIONS, permissionRecord: record });
      // The new session took the shipped default and recorded it.
      expect(mode(m, id, 'permissionMode')).toBe('auto');
      expect(record.get(id)).toEqual({ permissionMode: 'auto' });
      record.delete(id);
      const s = held(m, id);
      s.view = { ...s.view, settings: [] };
      const to = newRoot();
      expect(await m.changeDirectory(ref(id), to, async (_h, r) => r)).toEqual({ root: to, changed: true });
      await until(idle(m, id), 'the session in its new directory');
      expect((await listed(id))!).toMatchObject({ root: to, sessionId });
      expect(mode(m, id, 'permissionMode')).toBe('default');
      expect(m.snapshot(ref(id))?.session?.setup.permissionMode).toBe('default');
      await m.close(ref(id));
    });

    it('Codex: a session set read-only under a never-ask, full-access default resumes read-only in the new directory', async () => {
      const { m, from, id, sessionId } = await conversed('codex', { permissions: codexLoose });
      const started = fakeLog(from).find((l) => l.includes('"method":"thread/start"'))!;
      expect(JSON.parse(started).params).toMatchObject({ approvalPolicy: 'never', sandbox: 'danger-full-access' });
      expect(await m.setSetting(ref(id), 'permissions', 'read-only')).toMatchObject({ ok: true });
      await until(() => mode(m, id, 'permissions') === 'read-only', 'the narrower permissions');
      const to = newRoot();
      expect(await m.changeDirectory(ref(id), to, async (_h, r) => r)).toEqual({ root: to, changed: true });
      await until(idle(m, id), 'the session in its new directory');
      expect(resumesIn(to)).toEqual([
        expect.objectContaining({ threadId: sessionId, cwd: to, approvalPolicy: 'on-request', sandbox: 'read-only' }),
      ]);
      expect(mode(m, id, 'permissions')).toBe('read-only');
      await m.close(ref(id));
    });

    it('Codex: a permission change already sent when the move is asked for is the one the new directory resumes with', async () => {
      const { m, id, sessionId } = await conversed('codex', { permissions: codexLoose });
      // Not awaited: the move is asked for while the change is on its way.
      const narrowing = m.setSetting(ref(id), 'permissions', 'read-only');
      const to = newRoot();
      expect(await m.changeDirectory(ref(id), to, async (_h, r) => r)).toEqual({ root: to, changed: true });
      expect(await narrowing).toMatchObject({ ok: true });
      await until(idle(m, id), 'the session in its new directory');
      expect(resumesIn(to)).toEqual([expect.objectContaining({ threadId: sessionId, cwd: to, sandbox: 'read-only' })]);
      expect(mode(m, id, 'permissions')).toBe('read-only');
      await m.close(ref(id));
    });

    it('Codex: a permission change still on its way when the move is asked for is answered first, and the new directory resumes with it', async () => {
      const { m, id, sessionId } = await conversed('codex', { permissions: codexLoose });
      const release = holdOp(m, 'setting');
      const narrowing = m.setSetting(ref(id), 'permissions', 'read-only');
      const to = newRoot();
      const moving = m.changeDirectory(ref(id), to, async (_h, r) => r);
      await new Promise((r) => setTimeout(r, 100));
      release();
      expect(await narrowing).toMatchObject({ ok: true });
      expect(await moving).toEqual({ root: to, changed: true });
      await until(idle(m, id), 'the session in its new directory');
      expect(resumesIn(to)).toEqual([expect.objectContaining({ threadId: sessionId, cwd: to, sandbox: 'read-only' })]);
      await m.close(ref(id));
    });

    it('Codex: a view that shows no permissions and no record resumes with the strictest values and says so (reached only by a view without the setting)', async () => {
      const record = memoryPermissionRecord();
      const { m, id, sessionId } = await conversed('codex', { permissions: codexLoose, permissionRecord: record });
      record.delete(id);
      const s = held(m, id);
      s.view = { ...s.view, settings: [] };
      const to = newRoot();
      expect(await m.changeDirectory(ref(id), to, async (_h, r) => r)).toEqual({ root: to, changed: true });
      await until(idle(m, id), 'the session in its new directory');
      expect(resumesIn(to)).toEqual([
        expect.objectContaining({ threadId: sessionId, cwd: to, approvalPolicy: 'untrusted', sandbox: 'read-only' }),
      ]);
      await until(() => JSON.stringify(m.snapshot(ref(id))!.entries).includes('were not known'), 'the notice');
      await m.close(ref(id));
    });
  });
});

describe('/restart: the running session started again in place (real helper, stand-in claude and codex)', () => {
  afterEach(() => {
    client.failStops = 0;
    client.failStarts = 0;
    client.onStop = null;
    client.onList = null;
  });
  const lines = (root: string, file: string): string[] => {
    try {
      return readFileSync(join(root, file), 'utf8').split('\n').filter(Boolean);
    } catch {
      return [];
    }
  };
  const argvs = (root: string): string[][] => lines(root, 'claude-argv.log').map((l) => JSON.parse(l) as string[]);
  /** A manager with the app's tab memory and an inbox observer, as main wires them. */
  const restartingApp = (o: { permissions?: () => AgentPermissions } = {}) => {
    const store = memoryResumeFacts();
    let manager: BrokerAgentManager | null = null;
    const restorer = new SessionRestorer({
      store,
      sessions: (projectId) => manager!.listed(projectId),
      revive: async () => 'started',
      attach: () => undefined,
      isConnected: () => true,
    });
    const ends: string[] = [];
    const m = new BrokerAgentManager({
      profileHash: () => hash,
      client: () => client,
      startClient: async () => client,
      memory: restorer,
      ends: { ended: (r, why) => ends.push(`ended ${r.agentId} ${why}`), expectEnd: (r) => ends.push(`expect ${r.agentId}`), cancelExpectEnd: (r) => ends.push(`cancel ${r.agentId}`) },
      adapter: (h) =>
        h === 'claude'
          ? new ClaudeAdapter({ auth: async () => null, statusDelayMs: 0, sessions: { list: async () => [], history: async () => [], rename: async () => true } })
          : new CodexAdapter({ version: async () => '0.173.0' }),
      retryMs: 20,
      slowRetryMs: 50,
      ...o,
    });
    manager = m;
    managers.push(m);
    return { m, store, restorer, ends };
  };
  const idle = (m: BrokerAgentManager, id: string) => () => m.snapshot(ref(id))?.link === 'attached' && m.snapshot(ref(id))?.state === 'idle';
  const session = async (harness: 'claude' | 'codex', o: { turn?: boolean; files?: string[]; permissions?: () => AgentPermissions } = {}) => {
    const app = restartingApp(o.permissions ? { permissions: o.permissions } : {});
    const root = newRoot();
    for (const f of o.files ?? []) writeFileSync(join(root, f), '');
    const id = await app.m.start({ projectId: 'p1', harness, root, title: 'Work' });
    await until(idle(app.m, id), 'the session');
    if (o.turn !== false) {
      expect(await app.m.send(ref(id), 'hello')).toMatchObject({ ok: true });
      const done = harness === 'claude' ? 'item' : 'user';
      await until(() => (app.m.snapshot(ref(id))?.entries.some((e) => e.type === done) ?? false) && idle(app.m, id)(), 'the turn');
    }
    const sessionId = app.m.snapshot(ref(id))!.session!.sessionId;
    return { ...app, root, id, sessionId };
  };
  const listed = async (id: string) => (await client.list()).find((b) => b.id === id && b.live && !b.exited);
  const holders = async (sessionId: string) => (await client.list()).filter((b) => b.sessionId === sessionId && b.live && !b.exited);
  const held = (m: BrokerAgentManager, id: string) =>
    [
      ...(m as unknown as { sessions: Map<string, { agentId: string; key: string; link: string; view: Record<string, unknown> }> }).sessions.values(),
    ].find((x) => x.agentId === id)!;
  const mode = (m: BrokerAgentManager, id: string, setting: string) => m.snapshot(ref(id))?.settings.find((st) => st.id === setting)?.current;
  const same = (r: string) => async (_h: string, root: string) => {
    expect(root).toBe(r);
    return root;
  };

  it('Claude: a new broker under the same agent id, in the same directory, resuming the session at the mode the pane chose; one writer', async () => {
    const { m, store, ends, root, id, sessionId } = await session('claude');
    expect(await m.setSetting(ref(id), 'permissionMode', 'acceptEdits')).toMatchObject({ ok: true });
    await until(() => mode(m, id, 'permissionMode') === 'acceptEdits', 'the chosen mode');
    const before = (await listed(id))!;
    const asked: string[] = [];
    expect(await m.reload(ref(id), async (h, r) => (asked.push(`${h} ${r}`), r))).toEqual({ resumed: true });
    expect(asked).toEqual([`claude ${root}`]);
    await until(idle(m, id), 'the restarted session');
    const now = (await listed(id))!;
    expect(now).toMatchObject({ root, sessionId, harness: 'claude' });
    expect(now.pid).not.toBe(before.pid);
    expect(argvs(root).at(-1)).toContain(`--resume=${sessionId}`);
    expect((await holders(sessionId)).map((b) => b.id)).toEqual([id]);
    expect(mode(m, id, 'permissionMode')).toBe('acceptEdits');
    expect(m.snapshot(ref(id))?.session?.setup.permissionMode).toBe('acceptEdits');
    await until(() => JSON.stringify(m.snapshot(ref(id))!.entries).includes(restartedText('claude', true)), 'the notice');
    // Main's own stop is announced (and its announcement taken back as the view is dropped): never an end of the harness.
    expect(ends.filter((e) => e.startsWith('ended'))).toEqual([]);
    expect(ends).toContain(`expect ${id}`);
    expect(store.get('p1', id)).toMatchObject({ cwd: root, sessionId });
    expect(store.entry('p1', id)?.halted ?? null).toBeNull();
    await m.close(ref(id));
  });

  it('Codex: the thread is resumed in its directory with its permissions, and the effort it took is set again', async () => {
    const { m, root, id, sessionId } = await session('codex', { files: ['with-models'] });
    const effort = () => m.snapshot(ref(id))?.settings.find((st) => st.id === 'effort');
    await until(() => effort() !== undefined, 'the effort picker');
    expect(await m.setSetting(ref(id), 'effort', 'low')).toMatchObject({ ok: true });
    expect(await m.setSetting(ref(id), 'permissions', 'read-only')).toMatchObject({ ok: true });
    await until(() => mode(m, id, 'permissions') === 'read-only' && effort()?.current === 'low', 'the choices');
    expect(await m.reload(ref(id), same(root))).toEqual({ resumed: true });
    await until(
      () => idle(m, id)() && effort()?.current === 'low' && effort()?.choices.find((c) => c.id === 'low')?.label === 'low',
      'the effort set again',
    );
    const resumed = fakeLog(root)
      .map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> })
      .filter((x) => x.method === 'thread/resume');
    expect(resumed).toEqual([expect.objectContaining({ params: expect.objectContaining({ threadId: sessionId, cwd: root, sandbox: 'read-only' }) })]);
    expect((await holders(sessionId)).map((b) => b.id)).toEqual([id]);
    await m.send(ref(id), 'again');
    const turns = () => fakeLog(root).filter((l) => l.includes('"method":"turn/start"'));
    await until(() => turns().length === 2, 'the turn after the restart');
    expect((JSON.parse(turns()[1]!) as { params: Record<string, unknown> }).params).toMatchObject({ effort: 'low' });
    await m.close(ref(id));
  });

  it('Claude: a session with no conversation yet starts as a new session in the same tab', async () => {
    const { m, root, id, sessionId } = await session('claude', { turn: false });
    expect(await m.reload(ref(id), same(root))).toEqual({ resumed: false });
    await until(idle(m, id), 'the new session');
    const argv = argvs(root).at(-1)!;
    expect(argv.some((a) => a.startsWith('--resume'))).toBe(false);
    expect(argv.some((a) => a.startsWith('--session-id='))).toBe(true);
    expect((await listed(id))?.sessionId).not.toBe(sessionId);
    await until(() => JSON.stringify(m.snapshot(ref(id))!.entries).includes(restartedText('claude', false)), 'the notice');
    await m.close(ref(id));
  });

  it('refused with why, before consent and with nothing stopped: a turn, a request, a queue, background work, a restore, no view', async () => {
    const { m, restorer, root, id } = await session('claude');
    const before = (await listed(id))!;
    let asked = 0;
    const authorize = async (_h: string, r: string) => (asked++, r);
    const refused = (b: Parameters<typeof restartCommandBlockedText>[1]) => restartCommandBlockedText('Claude', b);
    expect(await m.send(ref(id), 'slow')).toMatchObject({ ok: true });
    await until(() => m.snapshot(ref(id))?.state === 'running', 'the slow turn');
    await expect(m.reload(ref(id), authorize)).rejects.toThrow(refused('turn'));
    await until(idle(m, id), 'the slow turn to end');
    const s = held(m, id);
    const view = s.view;
    s.view = { ...view, pending: [{ requestId: 'r1', type: 'question' }] };
    await expect(m.reload(ref(id), authorize)).rejects.toThrow(refused('request'));
    s.view = { ...view, queue: [{ id: 'q1', text: 'later' }] };
    await expect(m.reload(ref(id), authorize)).rejects.toThrow(refused('queue'));
    // A Claude background subagent runs inside the binary: a new binary does not run it.
    const entries = view['entries'] as unknown[];
    s.view = {
      ...view,
      entries: [...entries, { type: 'item', item: { id: 'bg', kind: 'subagent', title: 'x', status: 'running', meta: { background: true } } }],
    };
    await expect(m.reload(ref(id), authorize)).rejects.toThrow(refused('background'));
    s.view = view;
    const link = s.link;
    s.link = 'connecting';
    await expect(m.reload(ref(id), authorize)).rejects.toThrow(refused('not-attached'));
    s.link = link;
    (restorer as unknown as { restoring: () => boolean }).restoring = () => true;
    await expect(m.reload(ref(id), authorize)).rejects.toThrow(refused('restoring'));
    delete (restorer as unknown as { restoring?: unknown }).restoring;
    // Consent withdrawn: refused, nothing stopped.
    await expect(m.reload(ref(id), async () => Promise.reject(new Error(AGENT_CONSENT_REQUIRED)))).rejects.toThrow(AGENT_CONSENT_REQUIRED);
    expect(asked).toBe(0);
    expect(await listed(id)).toMatchObject({ root, pid: before.pid, startedAt: before.startedAt });
    expect(argvs(root)).toHaveLength(1);
    await m.close(ref(id));
  });

  it('Codex: a request that begins while the directory is checked is never cut: refused right before the stop', async () => {
    const { m, root, id } = await session('codex');
    const before = (await listed(id))!;
    const reloading = m.reload(ref(id), async (_h, r) => {
      await m.send(ref(id), 'approve');
      await until(() => (m.snapshot(ref(id))?.pending.length ?? 0) === 1, 'the approval');
      return r;
    });
    await expect(reloading).rejects.toThrow(restartCommandBlockedText('Codex', 'request'));
    expect(await listed(id)).toMatchObject({ root, pid: before.pid, startedAt: before.startedAt });
    expect(m.snapshot(ref(id))!.pending).toHaveLength(1);
    await m.close(ref(id));
  });

  it('no view is opened between the stop and the start: an attach then is left to the restart, never made on the stopped broker', async () => {
    const { m, root, id, sessionId } = await session('claude');
    let during: unknown = 'not reached';
    client.onStop = (stopped) => {
      if (stopped !== id) return;
      client.onStop = null;
      // The next listing is the restart's wait for the stopped broker to go: an attach (a pane, the status feed) then.
      client.onList = () => {
        client.onList = null;
        m.attach(ref(id));
        during = m.snapshot(ref(id));
      };
    };
    expect(await m.reload(ref(id), same(root))).toEqual({ resumed: true });
    expect(during).toBeNull();
    await until(idle(m, id), 'the restarted session');
    expect((await holders(sessionId)).map((b) => b.id)).toEqual([id]);
    await m.close(ref(id));
  });

  it('a start that fails after the stop leaves the tab ended with its Restart, which resumes the session', async () => {
    const { m, store, root, id, sessionId } = await session('claude');
    client.failStarts = 1;
    await expect(m.reload(ref(id), same(root))).rejects.toThrow('could not start');
    await until(() => m.snapshot(ref(id))?.link === 'not-running', 'the tab, not running');
    expect(await listed(id)).toBeUndefined();
    // The tab and its memory stay, never halted; no restart notice is left for a later view.
    expect(store.get('p1', id)).toMatchObject({ cwd: root, sessionId });
    expect(store.entry('p1', id)?.halted ?? null).toBeNull();
    await m.restart(ref(id));
    await until(idle(m, id), 'restarted from its tab');
    expect(argvs(root).at(-1)).toContain(`--resume=${sessionId}`);
    expect(JSON.stringify(m.snapshot(ref(id))!.entries)).not.toContain(restartedText('claude', true));
    await m.close(ref(id));
  });

  it('Claude: a fork with no turn of its own is forked again from its source, as Restart does', async () => {
    const { m, root, id } = await session('claude', { turn: false });
    const source = randomUUID();
    forksOf(m).set(held(m, id).key, { source, sourceRef: ref('src'), started: true, turned: false, ownView: false });
    expect(await m.reload(ref(id), same(root))).toEqual({ resumed: false });
    await until(idle(m, id), 'the fork started again');
    const argv = argvs(root).at(-1)!;
    expect(argv).toContain(`--resume=${source}`);
    expect(argv).toContain('--fork-session');
    await m.close(ref(id));
  });

  it('a permission change already sent when /restart is asked for is the one the new process runs with', async () => {
    const { m, root, id } = await session('claude');
    // Not awaited: the restart is asked for while the change is on its way.
    const change = m.setSetting(ref(id), 'permissionMode', 'acceptEdits');
    expect(await m.reload(ref(id), same(root))).toEqual({ resumed: true });
    expect(await change).toMatchObject({ ok: true });
    await until(idle(m, id), 'the restarted session');
    expect(m.snapshot(ref(id))?.session?.setup.permissionMode).toBe('acceptEdits');
    expect(mode(m, id, 'permissionMode')).toBe('acceptEdits');
    await m.close(ref(id));
  });

  it('a permission change still on its way when /restart is asked for is answered first, and the new process runs with it', async () => {
    const { m, root, id } = await session('claude');
    const release = holdOp(m, 'setting');
    const change = m.setSetting(ref(id), 'permissionMode', 'acceptEdits');
    const reloading = m.reload(ref(id), same(root));
    await new Promise((r) => setTimeout(r, 100));
    release();
    expect(await change).toMatchObject({ ok: true });
    expect(await reloading).toEqual({ resumed: true });
    await until(idle(m, id), 'the restarted session');
    expect(m.snapshot(ref(id))?.session?.setup.permissionMode).toBe('acceptEdits');
    await m.close(ref(id));
  });

  it('while a restart holds the agent a setting or model change and a close are refused; once it ran a close stays closed', async () => {
    const { m, id } = await session('claude');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const reloading = m.reload(ref(id), async (_h, r) => {
      await gate;
      return r;
    });
    await expect(m.setSetting(ref(id), 'permissionMode', 'bypassPermissions')).rejects.toThrow(SETTING_WHILE_RESTARTING);
    await expect(m.setModel(ref(id), 'claude-other')).rejects.toThrow(SETTING_WHILE_RESTARTING);
    await expect(m.close(ref(id))).rejects.toThrow(CLOSE_WHILE_RESTARTING);
    release();
    expect(await reloading).toEqual({ resumed: true });
    await until(idle(m, id), 'the restarted session');
    expect(mode(m, id, 'permissionMode')).toBe('default');
    await m.close(ref(id));
    await new Promise((r) => setTimeout(r, 150));
    expect(await listed(id)).toBeUndefined();
    expect(m.snapshot(ref(id))).toBeNull();
  });

  it('a close under way refuses a restart: nothing brings the closed tab back', async () => {
    const { m, root, id } = await session('claude');
    const release = holdOp(m, 'stop');
    const closing = m.close(ref(id));
    await expect(m.reload(ref(id), same(root))).rejects.toThrow(/already being started/);
    release();
    await closing;
    await new Promise((r) => setTimeout(r, 150));
    expect(await listed(id)).toBeUndefined();
    expect(m.snapshot(ref(id))).toBeNull();
  });

  it('a window moved to another project while the restart runs gets no view back under the old project', async () => {
    const { m, root, id } = await session('claude');
    client.onStop = () => m.moveView(ref(id), 'p2');
    expect(await m.reload(ref(id), same(root))).toEqual({ resumed: true });
    await new Promise((r) => setTimeout(r, 150));
    expect(held(m, id)).toBeUndefined();
    client.onStop = null;
    await m.close({ projectId: 'p2', agentId: id }).catch(() => undefined);
    await client.stop(id).catch(() => undefined);
  });

  it("an isolated run's quit while the restart runs waits for it, and stops the broker it started", async () => {
    const { m, root, id } = await session('claude');
    let quitting: Promise<void> | null = null;
    client.onStop = () => {
      quitting ??= m.stopAllOwn();
    };
    expect(await m.reload(ref(id), same(root))).toEqual({ resumed: true });
    client.onStop = null;
    await quitting;
    await until(async () => (await listed(id)) === undefined, 'no broker left running', 4000);
  });

  it('a presence that ends while the restart runs gets no view back from it', async () => {
    const { m, root, id } = await session('claude');
    client.onStop = () => m.detachProject('p1');
    expect(await m.reload(ref(id), same(root))).toEqual({ resumed: true });
    await new Promise((r) => setTimeout(r, 150));
    expect(held(m, id)).toBeUndefined();
    client.onStop = null;
    await m.close(ref(id));
  });
});
