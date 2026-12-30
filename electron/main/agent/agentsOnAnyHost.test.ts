// @vitest-environment node
/**
 * Agents on a host other than the project folder's (docs/ARCHITECTURE.md "Agents on Any Host"), from the IPC boundary
 * down to a REAL helper broker, with a stand-in `codex app-server` (a node script on a test-only PATH: no real codex,
 * no login, no quota). The parts between are the real ones, wired as `agent/index.ts` wires them: the IPC handlers
 * (`registerAgentIpc`), the consent record, `BrokerAgentManager`, `SessionRestorer`, the tab memory
 * (`agentWindowFacts`: the version-2 file and the older builds' file) and the window registry (real migrations,
 * in-memory SQLite).
 *
 * TWO HOSTS on one machine: each "host" is its own helper process with its own home directory and its own broker
 * state. The helper keeps a profile's brokers under `/tmp/cockpit-agent-<uid>/<profile hash>`, and on two real
 * machines the same profile hash names two different directories; here host B's client sends its own state key in
 * place of the profile hash (`HostBClient`), which is the one thing that stands in for "another machine". Host B's
 * directories are the ones under its own root; its consent scope is `remote:u@host-b:22:`.
 *
 * Project `p` has its folder on this computer (`local`) and a presence on `h-b`.
 *
 * `h-same` is a SECOND HOST RECORD OF THE SAME ACCOUNT as the project folder's host (the same machine under an
 * address, `ssh localhost` beside this computer): its helper is another client over the SAME broker state, so both
 * presences list the same brokers. It is connected only in the tests that say so.
 */
import Database from 'better-sqlite3';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = vi.hoisted(() => new Map<string, (e: unknown, req: unknown) => unknown>());
vi.mock('electron', () => ({
  app: { getPath: () => '/nonexistent' },
  ipcMain: { handle: (ch: string, fn: (e: unknown, req: unknown) => unknown) => handlers.set(ch, fn) },
  dialog: { showMessageBox: async () => ({ response: 0, checkboxChecked: false }) },
  BrowserWindow: { fromWebContents: () => null },
}));

import { Channels } from '@shared/ipc/channels';
import { isConsentRequired } from '@shared/agent/types';
import { DEFAULT_SETTINGS, normalizeSettings, type AppSettings } from '@shared/settings';
import { runMigrations } from '../store/sqlite';
import { listWindowsOn } from '../store/windows';
import { BrokerClient, LocalBrokerSpawn } from './host/broker';
import { buildHelper, installFake, removeBrokerState, stopBrokers, until } from './testing/brokerRig';
import { CodexAdapter } from './host/codex/adapter';
import { BrokerAgentManager, HELD_OTHER_HOST, type PaneRef } from './brokerManager';
import { MuxAgentPanes } from './muxPanes';
import { SessionRestorer } from './restore';
import { agentWindowFacts } from './agentWindowFacts';
import { WindowRegistry } from './windowRegistry';
import { fileResumeFacts } from './resumeFacts';
import { AGENT_HOST_REFUSED, registerAgentIpc } from './ipc';
import { LOCAL_SCOPE, consentedRoot, type ConsentScope, type ConsentStore } from './consent';

/**
 * A stand-in `codex app-server`: logs each request to `fake.log` in its directory, answers `thread/start` with the
 * thread named in a `thread-id` file there (else `thread-1`), `thread/resume` with the thread asked for, and lists
 * models where a `with-models` file is.
 */
const FAKE = `#!/usr/bin/env node
const fs = require('fs');
const rl = require('readline').createInterface({ input: process.stdin });
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const projects = {};
for (const m of process.argv.join(' ').matchAll(/("(?:[^"\\\\]|\\\\.)*")=\\{trust_level="(trusted|untrusted)"\\}/g)) projects[JSON.parse(m[1])] = { trust_level: m[2] };
const kinds = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' };
const own = fs.existsSync('thread-id') ? fs.readFileSync('thread-id', 'utf8').trim() : 'thread-1';
const thread = (id, p = {}) => ({ thread: { id }, cwd: process.cwd(), model: fs.existsSync('with-models') ? 'gpt-a' : 'm', approvalPolicy: p.approvalPolicy || 'on-request', approvalsReviewer: p.approvalsReviewer || 'user', sandbox: { type: kinds[p.sandbox] || 'workspaceWrite', writableRoots: [], networkAccess: false } });
let turn = 0;
rl.on('line', (l) => {
  fs.appendFileSync('fake.log', l + '\\n');
  const m = JSON.parse(l);
  if (m.method === undefined || m.id === undefined) return;
  const ok = (result) => out({ id: m.id, result });
  switch (m.method) {
    case 'initialize': return ok({ userAgent: 'fake' });
    case 'config/read': return ok({ config: { projects }, layers: [] });
    case 'thread/start': return ok(thread(own, m.params));
    case 'thread/resume': return ok(thread(m.params.threadId || own, m.params));
    case 'thread/fork': return ok(thread('thread-fork-of-' + m.params.threadId, m.params));
    case 'thread/read': return ok({ thread: { id: own, turns: [{ id: 'U0', items: [] }] } });
    case 'model/list':
      if (!fs.existsSync('with-models')) return out({ id: m.id, error: { code: -32601, message: 'no ' + m.method } });
      return ok({ nextCursor: null, data: ['gpt-a', 'gpt-b'].map((id) => ({ model: id, displayName: id.toUpperCase(), description: '', hidden: false,
        supportedReasoningEfforts: [{ reasoningEffort: 'low', description: '' }, { reasoningEffort: 'high', description: '' }] })) });
    case 'turn/start': {
      turn++;
      ok({ turn: { id: 'U' + turn } });
      out({ method: 'turn/started', params: { turn: { id: 'U' + turn } } });
      out({ method: 'turn/completed', params: { turn: { id: 'U' + turn, status: 'completed' } } });
      return;
    }
    default: return out({ id: m.id, error: { code: -32601, message: 'no ' + m.method } });
  }
});
`;

/** Host B's client: on that "machine" the profile's brokers live in another directory (see the file comment). */
class HostBClient extends BrokerClient {
  constructor(spawn: LocalBrokerSpawn, private readonly stateKey: string) {
    super(spawn, stateKey);
  }
  override start(id: string, spec: Parameters<BrokerClient['start']>[1]): ReturnType<BrokerClient['start']> {
    return super.start(id, { ...spec, profileHash: this.stateKey });
  }
}

function dbUsable(): boolean {
  try {
    new Database(':memory:').close();
    return true;
  } catch {
    return false;
  }
}

const P = 'p';
const HOME = 'local';
const AWAY = 'h-b';
const SCOPE_B_PREFIX = 'remote:u@host-b:22:';
const SAME = 'h-same';
const SCOPE_SAME_PREFIX = 'remote:u@127.0.0.1:22:';

let work: string;
let rootA: string;
let rootB: string;
let hashA: string;
let hashB: string;
let clientA: BrokerClient;
let clientB: BrokerClient;
let clientSame: BrokerClient;
let pathBefore: string | undefined;

let db: Database.Database;
let settings: AppSettings;
let facts: ReturnType<typeof agentWindowFacts>;
let registry: WindowRegistry;
let m: BrokerAgentManager;
let restorer: SessionRestorer;
let panes: MuxAgentPanes;
/** The presences that are connected now, as `<project> <host>`. */
let up: Set<string>;
/** Which helper each manager call went to, as `<host>` (`start:<host>` for a start). */
let helperAsked: string[];
/** Each consent resolve, as `<host> <path>`. */
let consentAsked: string[];
let warns: string[];
let dirN = 0;

const store: ConsentStore = {
  load: () => settings,
  save: (patch) => (settings = normalizeSettings({ ...settings, ...patch })),
};
/** Host B's own file system: only the directories under its root exist there. */
const scopeB: ConsentScope = {
  prefix: SCOPE_B_PREFIX,
  resolve: async (dir) => {
    consentAsked.push(`${AWAY} ${dir}`);
    try {
      const real = realpathSync(dir);
      return real.startsWith(`${rootB}/`) && statSync(real).isDirectory() ? real : null;
    } catch {
      return null;
    }
  },
};
const scopeSame: ConsentScope = {
  prefix: SCOPE_SAME_PREFIX,
  resolve: async (dir) => {
    consentAsked.push(`${SAME} ${dir}`);
    return LOCAL_SCOPE.resolve(dir);
  },
};
const scopeA: ConsentScope = {
  prefix: '',
  resolve: async (dir) => {
    consentAsked.push(`${HOME} ${dir}`);
    return LOCAL_SCOPE.resolve(dir);
  },
};

const v2 = (): string => join(work, 'agent-windows.json');
const v1 = (): string => join(work, 'agent-pane-resume.json');
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the tests walk arbitrary paths of the written JSON
const json = (file: string): Record<string, any> => JSON.parse(readFileSync(file, 'utf8')) as Record<string, any>;
const consentKeys = (): string[] => Object.values(settings.agentConsent).flat();
const call = (ch: string, req: unknown): Promise<unknown> => Promise.resolve().then(() => handlers.get(ch)!(null, req));
const dirOn = (root: string, files: Record<string, string> = {}): string => {
  const d = join(root, `d${++dirN}`);
  mkdirSync(d);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(d, name), text);
  return d;
};
const fakeLog = (root: string): string[] => {
  try {
    return readFileSync(join(root, 'fake.log'), 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
};
const count = (root: string, method: string): number => fakeLog(root).filter((l) => l.includes(`"method":"${method}"`)).length;
const idsOn = async (client: BrokerClient): Promise<string[]> => (await client.list()).filter((b) => b.live).map((b) => b.id);
const recordHost = (agentId: string): string | undefined => registry.get(agentId)?.hostId;
const awayOf = (_projectId: string, hostId: string | undefined, agentId?: string): string | undefined => {
  const host = hostId ?? (agentId !== undefined ? recordHost(agentId) : undefined);
  return host === undefined || host === HOME ? undefined : host;
};
const idle = (ref: PaneRef): boolean => m.snapshot(ref)?.link === 'attached' && m.snapshot(ref)?.state === 'idle';
const approve = (harness: string, dir: string, hostId?: string): Promise<unknown> =>
  call(Channels.agentConsentRecord, { harness, dir, projectId: P, ...(hostId ? { hostId } : {}) });
const startOn = (hostId: string | undefined, cwd: string, over: Record<string, unknown> = {}): Promise<{ agentId: string; attached?: true; unapplied?: string[] }> =>
  call(Channels.agentStart, { projectId: P, ...(hostId ? { hostId } : {}), cwd, harness: 'codex', title: 'T', ...over }) as Promise<{ agentId: string }>;

/** A presence's connection ends, as the IPC layer does it on that presence's own status edge (`agentPresenceEnded`). */
function presenceEnded(hostId?: string): void {
  const away = awayOf(P, hostId);
  if (away !== undefined) m.detachProject(P, (host) => host === away);
  else m.detachProject(P, (host) => !up.has(`${P} ${host}`) || host === HOME);
  restorer.forgetProject(P, away);
}

/** The app as one run has it (a second call is the next app start over the same profile files and hosts). */
function appRun(): void {
  handlers.clear();
  m?.detachAll();
  registry = new WindowRegistry({ db: () => db, warn: (w) => warns.push(w) });
  let mark: string | null = null;
  facts = agentWindowFacts({
    path: v2,
    legacyPath: v1,
    profileHash: () => hashA,
    homeOf: (projectId) => (projectId === P ? { hostId: HOME, conn: null } : null),
    presenceOf: (projectId, hostId) =>
      projectId !== P
        ? null
        : hostId === AWAY
          ? { hostId: AWAY, conn: { user: 'u', host: 'host-b', port: 22 } }
          : hostId === SAME
            ? { hostId: SAME, conn: { user: 'u', host: '127.0.0.1', port: 22 } }
            : null,
    windows: registry,
    mirrorMark: { get: () => mark, set: (h) => (mark = h) },
    warn: (w) => warns.push(w),
  });
  const clientOf = (hostId: string): BrokerClient => {
    if (!up.has(`${P} ${hostId}`)) throw new Error('the project is not connected to that host');
    return hostId === AWAY ? clientB : hostId === SAME ? clientSame : clientA;
  };
  const scopeOf = (away: string | undefined): ConsentScope => (away === AWAY ? scopeB : away === SAME ? scopeSame : scopeA);
  restorer = new SessionRestorer({
    store: facts,
    storeOn: (hostId) => facts.on(hostId),
    presenceHost: awayOf,
    sessions: (projectId, hostId) => m.listed(projectId, undefined, hostId),
    revive: (ref, kept) => m.revive(ref, kept, (harness, root) => consentedRoot(store, harness, root, scopeOf(awayOf(ref.projectId, ref.hostId, ref.agentId)))),
    attach: (ref) => m.attach(ref),
    recheck: (ref) => m.recheck(ref),
    isConnected: (projectId, hostId) => up.has(`${projectId} ${hostId ?? HOME}`),
    warn: (w) => warns.push(w),
  });
  m = new BrokerAgentManager({
    profileHash: () => hashA,
    hostOf: (_projectId, agentId) => (agentId !== undefined ? recordHost(agentId) : undefined) ?? HOME,
    windows: registry,
    client: (_projectId, hostId) => {
      helperAsked.push(hostId);
      return clientOf(hostId);
    },
    isDirectory: async (_projectId, root, hostId) => existsSync(root) && (hostId === AWAY ? root.startsWith(`${rootB}/`) : true),
    startClient: async (_projectId, hostId) => {
      helperAsked.push(`start:${hostId}`);
      return clientOf(hostId);
    },
    adapter: () => new CodexAdapter({ version: async () => '0.173.0' }),
    memory: restorer,
    warn: (w) => warns.push(w),
    retryMs: 20,
    slowRetryMs: 50,
    forkStartMs: 8000,
    startOptionsMs: 4000,
  });
  panes = new MuxAgentPanes({
    profileHash: () => hashA,
    mux: () => null,
    hosts: (projectId) => m.list(projectId),
    closeHost: (ref) => m.close(ref),
    publish: () => undefined,
    resume: facts,
    awayFacts: (ref) => {
      const away = awayOf(ref.projectId, ref.hostId, ref.agentId);
      return away === undefined ? null : facts.on(away);
    },
  });
  registerAgentIpc({
    manager: m,
    panes,
    restorer,
    getWindow: () => null,
    send: () => undefined,
    sendStatus: () => undefined,
    probe: async () => ({}) as never,
    listSessions: async () => [],
    sessionAction: async () => undefined,
    heldSessions: () => facts.heldSessions(),
    terminalSessions: async () => [],
    hostTerminalSessions: async () => [],
    hostMuxStopped: async () => false,
    hostGrok: async () => ({ available: false, reason: "grok was not found on that host" }),
    terminalCaveats: async () => ({ muxStopped: false }),
    assertLiveProject: (projectId, hostId) => {
      if (!up.has(`${projectId} ${hostId ?? HOME}`)) throw new Error('no live session');
    },
    isRemote: (_projectId, hostId) => hostId !== undefined,
    consentScope: (_projectId, hostId) => scopeOf(hostId),
    consentStore: store,
    isConnected: (projectId, hostId) => up.has(`${projectId} ${hostId ?? HOME}`),
    namedHost: (projectId, hostId) => (hostId === HOME ? undefined : up.has(`${projectId} ${hostId}`) ? hostId : null),
    agentHost: (ref) => awayOf(ref.projectId, ref.hostId, ref.agentId),
    homeHostOf: () => HOME,
    notifier: { show: () => true, dispose: () => undefined } as never,
  });
}

vi.setConfig({ testTimeout: 60_000 });

const describeAll = dbUsable() ? describe : describe.skip;

describeAll('agents on a host other than the project folder’s (IPC to a real helper, two hosts)', () => {
  beforeAll(() => {
    work = realpathSync(mkdtempSync(join(tmpdir(), 'aoah-')));
    const bin = join(work, 'bin');
    mkdirSync(bin);
    const helper = join(bin, 'helper');
    buildHelper(helper);
    installFake(bin, 'codex', FAKE);
    rootA = join(work, 'host-a');
    rootB = join(work, 'host-b');
    mkdirSync(rootA);
    mkdirSync(rootB);
    // The adapters run in this process (the app's main); each helper runs its harness from its own environment.
    pathBefore = process.env.PATH;
    process.env.PATH = `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`;
    hashA = randomBytes(32).toString('hex');
    hashB = randomBytes(32).toString('hex');
    clientA = new BrokerClient(new LocalBrokerSpawn(helper, { PATH: process.env.PATH, HOME: rootA }), hashA);
    clientB = new HostBClient(new LocalBrokerSpawn(helper, { PATH: process.env.PATH, HOME: rootB }), hashB);
    // The same account through another host record: another helper connection over the SAME broker state.
    clientSame = new BrokerClient(new LocalBrokerSpawn(helper, { PATH: process.env.PATH, HOME: rootA }), hashA);
  });
  afterAll(async () => {
    m?.detachAll();
    await stopBrokers(clientA);
    await stopBrokers(clientB);
    removeBrokerState(hashA);
    removeBrokerState(hashB);
    rmSync(work, { recursive: true, force: true });
    process.env.PATH = pathBefore;
  });
  beforeEach(async () => {
    m?.detachAll();
    await stopBrokers(clientA);
    await stopBrokers(clientB);
    db?.close();
    db = new Database(':memory:');
    runMigrations(db);
    rmSync(v2(), { force: true });
    rmSync(v1(), { force: true });
    settings = DEFAULT_SETTINGS;
    up = new Set([`${P} ${HOME}`, `${P} ${AWAY}`]);
    helperAsked = [];
    consentAsked = [];
    warns = [];
    appRun();
  });

  it('T-CH3: nothing spawns before that host’s approval; the approval is that host’s only; the session then runs on that host and nowhere else', async () => {
    const dir = dirOn(rootB);
    // No approval for that host: refused with the typed error, and nothing exists anywhere.
    const err = await startOn(AWAY, dir).catch((e: unknown) => e);
    expect(isConsentRequired(err)).toBe(true);
    expect(await idsOn(clientA)).toEqual([]);
    expect(await idsOn(clientB)).toEqual([]);
    expect(fakeLog(dir)).toEqual([]);
    expect(listWindowsOn(db, { projectId: P }).records).toEqual([]);
    expect(helperAsked.filter((h) => h.startsWith('start:'))).toEqual([]);
    // An approval of the same path for the project folder's host (this computer) does not approve it there.
    await approve('codex', dir);
    expect(consentKeys()).toEqual([dir]);
    expect(isConsentRequired(await startOn(AWAY, dir).catch((e: unknown) => e))).toBe(true);
    expect(await idsOn(clientB)).toEqual([]);
    // The host's own approval, under its prefix.
    await approve('codex', dir, AWAY);
    expect(consentKeys().sort()).toEqual([dir, `${SCOPE_B_PREFIX}${dir}`].sort());
    const { agentId } = await startOn(AWAY, dir);
    const ref = { projectId: P, agentId };
    await until(() => idle(ref), 'the session up on host B');
    // It runs in host B's helper; the project folder's helper was never asked to start anything.
    expect(await idsOn(clientB)).toEqual([agentId]);
    expect(await idsOn(clientA)).toEqual([]);
    expect(helperAsked.filter((h) => h.startsWith('start:'))).toEqual([`start:${AWAY}`]);
    expect(count(dir, 'thread/start')).toBe(1);
    // Main's own record names the host; the tab memory keeps it under that host; the older builds' file never has it.
    expect(listWindowsOn(db, { projectId: P }).records.map((r) => [r.id, r.hostId, r.directory])).toEqual([[agentId, AWAY, dir]]);
    expect(json(v2()).profiles[hashA][AWAY][agentId]).toMatchObject({ projectId: P, harness: 'codex', cwd: dir, tab: true });
    expect(existsSync(v1()) ? json(v1()).profiles?.[hashA]?.[P]?.[agentId] : undefined).toBeUndefined();
    // Each presence lists its own: the project folder's listing does not hold it.
    expect(((await call(Channels.agentList, { projectId: P, hostId: AWAY })) as { hosts: Array<{ agentId: string }> }).hosts.map((h) => h.agentId)).toEqual([agentId]);
    expect(((await call(Channels.agentList, { projectId: P })) as { hosts: unknown[] }).hosts).toEqual([]);
    // A message reaches it with no host named by the caller: main reads the host from its record.
    await call(Channels.agentSend, { projectId: P, agentId, text: 'hello' });
    await until(() => count(dir, 'turn/start') === 1 && idle(ref), 'the turn on host B');
    // A folder that exists only on this computer is not a folder of that host: refused before consent matters.
    const onlyHere = dirOn(rootA);
    await expect(startOn(AWAY, onlyHere)).rejects.toThrow();
    expect(await idsOn(clientB)).toEqual([agentId]);
    await call(Channels.agentClose, { projectId: P, agentId });
    expect(await idsOn(clientB)).toEqual([]);
    expect(listWindowsOn(db, { projectId: P }).records).toEqual([]);
    expect(json(v2()).profiles[hashA]?.[AWAY]?.[agentId]).toBeUndefined();
  });

  it('T-CH3: a restart there is checked against that host’s approval and restarts on that host under the same agent id', async () => {
    const dir = dirOn(rootB);
    await approve('codex', dir, AWAY);
    const { agentId } = await startOn(AWAY, dir);
    const ref = { projectId: P, agentId };
    await until(() => idle(ref), 'up');
    await call(Channels.agentSend, { projectId: P, agentId, text: 'hello' });
    await until(() => count(dir, 'turn/start') === 1 && idle(ref), 'a turn (the session has a conversation)');
    await until(() => facts.on(AWAY).get(P, agentId)?.sessionId === 'thread-1', 'the thread id in that host’s tab memory');
    // The harness ends behind the app (its process is gone); the tab stays, and can be restarted.
    await clientB.stop(agentId);
    await until(() => m.snapshot(ref)?.link === 'not-running' || m.snapshot(ref)?.state === 'ended', 'the ended session');
    expect(await idsOn(clientB)).toEqual([]);
    // The approval is withdrawn: the restart is refused and nothing starts.
    settings = normalizeSettings({ ...settings, agentConsent: DEFAULT_SETTINGS.agentConsent });
    helperAsked = [];
    expect(isConsentRequired(await call(Channels.agentRestart, { projectId: P, agentId }).catch((e: unknown) => e))).toBe(true);
    // An approval for this computer does not count for it.
    await approve('codex', dir);
    expect(isConsentRequired(await call(Channels.agentRestart, { projectId: P, agentId }).catch((e: unknown) => e))).toBe(true);
    expect(await idsOn(clientB)).toEqual([]);
    expect(helperAsked.filter((h) => h.startsWith('start:'))).toEqual([]);
    expect(consentAsked.filter((c) => c.startsWith(HOME) && c.endsWith(dir)).length).toBe(1); // only the approve itself
    await approve('codex', dir, AWAY);
    helperAsked = [];
    await call(Channels.agentRestart, { projectId: P, agentId });
    await until(() => idle(ref), 'up again');
    expect(await idsOn(clientB)).toEqual([agentId]);
    expect(await idsOn(clientA)).toEqual([]);
    expect(helperAsked.every((h) => h === AWAY || h === `start:${AWAY}`)).toBe(true);
    expect(helperAsked).toContain(`start:${AWAY}`);
    // The restart resumed the conversation on that host.
    expect(fakeLog(dir).some((l) => l.includes('"method":"thread/resume"') && l.includes('thread-1'))).toBe(true);
    expect(recordHost(agentId)).toBe(AWAY);
    await call(Channels.agentClose, { projectId: P, agentId });
  });

  it('T-CH3: a typed /restart there is checked against that host’s approval and restarts the live session on that host only', async () => {
    const dir = dirOn(rootB);
    await approve('codex', dir, AWAY);
    const { agentId } = await startOn(AWAY, dir);
    const ref = { projectId: P, agentId };
    await until(() => idle(ref), 'up');
    await call(Channels.agentSend, { projectId: P, agentId, text: 'hello' });
    await until(() => count(dir, 'turn/start') === 1 && idle(ref), 'a turn (the session has a conversation)');
    const before = (await clientB.list()).find((b) => b.id === agentId)!;
    // That host's approval withdrawn (this computer's of the same path counts for nothing): refused, nothing stopped.
    settings = normalizeSettings({ ...settings, agentConsent: DEFAULT_SETTINGS.agentConsent });
    await approve('codex', dir);
    helperAsked = [];
    expect(isConsentRequired(await call(Channels.agentReload, { projectId: P, agentId }).catch((e: unknown) => e))).toBe(true);
    expect((await clientB.list()).find((b) => b.id === agentId)).toMatchObject({ pid: before.pid, live: true });
    expect(helperAsked.filter((h) => h.startsWith('start:'))).toEqual([]);
    await approve('codex', dir, AWAY);
    helperAsked = [];
    await expect(call(Channels.agentReload, { projectId: P, agentId })).resolves.toEqual({ resumed: true });
    await until(() => idle(ref), 'up again');
    const now = (await clientB.list()).find((b) => b.id === agentId && b.live && !b.exited)!;
    expect(now.pid).not.toBe(before.pid);
    expect(await idsOn(clientB)).toEqual([agentId]);
    expect(await idsOn(clientA)).toEqual([]);
    expect(helperAsked.every((h) => h === AWAY || h === `start:${AWAY}`)).toBe(true);
    expect(fakeLog(dir).some((l) => l.includes('"method":"thread/resume"') && l.includes('thread-1'))).toBe(true);
    expect(recordHost(agentId)).toBe(AWAY);
    expect(facts.on(AWAY).get(P, agentId)).toMatchObject({ cwd: dir, sessionId: 'thread-1' });
    await call(Channels.agentClose, { projectId: P, agentId });
  });

  it('T-CH3: a resume is single-writer PER HOST: it joins the live session of that host, and never one another host runs under the same id', async () => {
    const dirA = dirOn(rootA, { 'thread-id': 'thread-shared' });
    const dirB = dirOn(rootB, { 'thread-id': 'thread-shared' });
    await approve('codex', dirA);
    await approve('codex', dirB, AWAY);
    // The project folder's host runs a session whose harness session id is `thread-shared`.
    const home = await startOn(undefined, dirA);
    await until(() => idle({ projectId: P, agentId: home.agentId }), 'the home session');
    await until(async () => (await clientA.list()).find((b) => b.id === home.agentId)?.sessionId === 'thread-shared', 'its thread id in its helper');
    // A resume of that id ON HOST B is another host's session: it starts there (nothing to join on host B).
    const away = await startOn(AWAY, dirB, { resume: 'thread-shared' });
    expect(away.attached).toBeUndefined();
    expect(away.agentId).not.toBe(home.agentId);
    await until(() => idle({ projectId: P, agentId: away.agentId }), 'the session on host B');
    expect(await idsOn(clientB)).toEqual([away.agentId]);
    expect(fakeLog(dirB).some((l) => l.includes('"method":"thread/resume"') && l.includes('thread-shared'))).toBe(true);
    // A second resume of it on host B joins the one already running there: no second writer.
    m.detachProject(P, (host) => host === AWAY);
    const joined = await startOn(AWAY, dirB, { resume: 'thread-shared' });
    expect(joined).toMatchObject({ agentId: away.agentId, attached: true });
    expect(await idsOn(clientB)).toEqual([away.agentId]);
    expect(count(dirB, 'thread/resume')).toBe(1);
    // And one on the project folder's host joins that host's own.
    m.detachProject(P, (host) => host === HOME);
    const joinedHome = await startOn(undefined, dirA, { resume: 'thread-shared' });
    expect(joinedHome).toMatchObject({ agentId: home.agentId, attached: true });
    expect(await idsOn(clientA)).toEqual([home.agentId]);
    await call(Channels.agentClose, { projectId: P, agentId: home.agentId });
    await call(Channels.agentClose, { projectId: P, agentId: away.agentId });
  });

  it('T-CH3: a fork of a session there is a new tab ON THAT HOST, under that host’s approval; the source is unchanged', async () => {
    const dir = dirOn(rootB);
    await approve('codex', dir, AWAY);
    const { agentId } = await startOn(AWAY, dir);
    const ref = { projectId: P, agentId };
    await until(() => idle(ref), 'up');
    await call(Channels.agentSend, { projectId: P, agentId, text: 'hello' });
    await until(() => count(dir, 'turn/start') === 1 && idle(ref), 'a conversation to fork');
    await until(() => facts.on(AWAY).get(P, agentId)?.sessionId === 'thread-1', 'the thread id');
    const forked = (await call(Channels.agentFork, { projectId: P, agentId, title: 'Try it' })) as { agentId: string };
    expect(forked.agentId).not.toBe(agentId);
    await until(() => idle({ projectId: P, agentId: forked.agentId }), 'the fork up');
    expect((await idsOn(clientB)).sort()).toEqual([agentId, forked.agentId].sort());
    expect(await idsOn(clientA)).toEqual([]);
    expect(recordHost(forked.agentId)).toBe(AWAY);
    expect(json(v2()).profiles[hashA][AWAY][forked.agentId]).toMatchObject({ projectId: P, cwd: dir });
    expect(fakeLog(dir).some((l) => l.includes('"method":"thread/fork"') && l.includes('thread-1'))).toBe(true);
    // The source keeps its id, its host and its session.
    expect(recordHost(agentId)).toBe(AWAY);
    expect(facts.on(AWAY).get(P, agentId)?.sessionId).toBe('thread-1');
    // Without that host's approval a fork starts nothing.
    settings = normalizeSettings({ ...settings, agentConsent: DEFAULT_SETTINGS.agentConsent });
    const before = (await idsOn(clientB)).length;
    expect(isConsentRequired(await call(Channels.agentFork, { projectId: P, agentId, title: 'No' }).catch((e: unknown) => e))).toBe(true);
    expect((await idsOn(clientB)).length).toBe(before);
    await approve('codex', dir, AWAY);
    await call(Channels.agentClose, { projectId: P, agentId: forked.agentId });
    await call(Channels.agentClose, { projectId: P, agentId });
  });

  it('T-CH4: a remembered agent on that host is restored on THAT presence’s connect, once, under its own agent id; the other presence’s connect never starts it', async () => {
    const dirB = dirOn(rootB);
    const dirA = dirOn(rootA);
    await approve('codex', dirB, AWAY);
    await approve('codex', dirA);
    const away = await startOn(AWAY, dirB, { title: 'Away work' });
    const home = await startOn(undefined, dirA, { title: 'Home work' });
    const awayRef = { projectId: P, agentId: away.agentId };
    const homeRef = { projectId: P, agentId: home.agentId };
    await until(() => idle(awayRef) && idle(homeRef), 'both up');
    for (const [ref, dir] of [[awayRef, dirB], [homeRef, dirA]] as const) {
      await call(Channels.agentSend, { ...ref, text: 'hello' });
      await until(() => count(dir, 'turn/start') === 1 && idle(ref), 'a turn');
    }
    await until(() => facts.on(AWAY).get(P, away.agentId)?.sessionId === 'thread-1' && facts.get(P, home.agentId)?.sessionId === 'thread-1', 'both thread ids remembered');
    // Both hosts lose the project and both brokers end behind the app (an idle reap, a host reboot).
    up.clear();
    presenceEnded(AWAY);
    presenceEnded();
    await clientB.stop(away.agentId);
    await clientA.stop(home.agentId);
    expect(await idsOn(clientB)).toEqual([]);
    expect(await idsOn(clientA)).toEqual([]);

    // Only the project folder's presence comes back: its own tab is restored, host B's is not started (and host
    // B's helper is not asked for anything).
    up.add(`${P} ${HOME}`);
    helperAsked = [];
    consentAsked = [];
    const homeTabs = (await call(Channels.agentList, { projectId: P })) as { hosts: Array<{ agentId: string }> };
    expect(homeTabs.hosts.map((h) => h.agentId)).toEqual([home.agentId]);
    await until(() => idle(homeRef), 'the home session back');
    expect(await idsOn(clientB)).toEqual([]);
    expect(helperAsked.filter((h) => h.includes(AWAY))).toEqual([]);
    expect(consentAsked.filter((c) => c.startsWith(AWAY))).toEqual([]);
    expect(count(dirB, 'thread/resume')).toBe(0);
    // Host B's listing cannot be asked while the project is not connected there.
    await expect(call(Channels.agentList, { projectId: P, hostId: AWAY })).rejects.toThrow(new RegExp(AGENT_HOST_REFUSED));

    // Host B's presence connects: its tab comes back at once and is started again under ITS OWN agent id, on host B,
    // with host B's approval, resuming its thread, with no message sent.
    up.add(`${P} ${AWAY}`);
    const awayTabs = (await call(Channels.agentList, { projectId: P, hostId: AWAY })) as { hosts: Array<{ agentId: string; title?: string }> };
    expect(awayTabs.hosts.map((h) => h.agentId)).toEqual([away.agentId]);
    await until(() => idle(awayRef), 'the session on host B back');
    expect(await idsOn(clientB)).toEqual([away.agentId]);
    expect(await idsOn(clientA)).toEqual([home.agentId]);
    expect(consentAsked).toContain(`${AWAY} ${dirB}`);
    expect(count(dirB, 'thread/resume')).toBe(1);
    expect(count(dirB, 'thread/start')).toBe(1);
    expect(count(dirB, 'turn/start')).toBe(1);
    expect(recordHost(away.agentId)).toBe(AWAY);
    // Once per connection: further listings and status watches of either presence start no second broker.
    const started = (await clientB.list()).find((b) => b.id === away.agentId)?.startedAt;
    await call(Channels.agentList, { projectId: P, hostId: AWAY });
    await call(Channels.agentStatusWatch, { projectId: P, hostId: AWAY });
    await call(Channels.agentList, { projectId: P });
    await new Promise((r) => setTimeout(r, 300));
    expect((await clientB.list()).filter((b) => b.live).map((b) => [b.id, b.startedAt])).toEqual([[away.agentId, started]]);
    expect(count(dirB, 'thread/resume')).toBe(1);

    // The project folder's presence drops and returns: host B's session is not detached, restored or restarted.
    up.delete(`${P} ${HOME}`);
    presenceEnded();
    expect(idle(awayRef)).toBe(true);
    up.add(`${P} ${HOME}`);
    await call(Channels.agentList, { projectId: P });
    await call(Channels.agentAttach, homeRef); // the tab's pane attaches, as on every listing
    await until(() => idle(homeRef), 'home attached again');
    expect((await clientB.list()).find((b) => b.id === away.agentId)?.startedAt).toBe(started);
    expect(count(dirB, 'thread/resume')).toBe(1);

    // A restore whose directory lost that host's approval starts nothing and writes nothing.
    up.delete(`${P} ${AWAY}`);
    presenceEnded(AWAY);
    await clientB.stop(away.agentId);
    settings = normalizeSettings({ ...settings, agentConsent: DEFAULT_SETTINGS.agentConsent });
    await approve('codex', dirB); // this computer's approval of the same path does not count
    up.add(`${P} ${AWAY}`);
    const entryBefore = JSON.stringify(json(v2()).profiles[hashA][AWAY][away.agentId]);
    await call(Channels.agentList, { projectId: P, hostId: AWAY });
    await until(() => consentAsked.filter((c) => c === `${AWAY} ${dirB}`).length >= 2, 'the restore to ask for the approval');
    await new Promise((r) => setTimeout(r, 300));
    expect(await idsOn(clientB)).toEqual([]);
    expect(JSON.stringify(json(v2()).profiles[hashA][AWAY][away.agentId])).toBe(entryBefore);
    await call(Channels.agentClose, { projectId: P, agentId: home.agentId });
  });

  it('T-CH4: the next app start finds the tab on its host from the record and the memory alone', async () => {
    const dir = dirOn(rootB);
    await approve('codex', dir, AWAY);
    const { agentId } = await startOn(AWAY, dir, { title: 'Kept' });
    const ref = { projectId: P, agentId };
    await until(() => idle(ref), 'up');
    await call(Channels.agentSend, { ...ref, text: 'hello' });
    await until(() => count(dir, 'turn/start') === 1 && idle(ref), 'a turn');
    await until(() => facts.on(AWAY).get(P, agentId)?.sessionId === 'thread-1', 'the thread id');
    const startedAt = (await clientB.list()).find((b) => b.id === agentId)?.startedAt;
    // The app quits; the session keeps running on its host.
    appRun();
    expect(recordHost(agentId)).toBe(AWAY);
    // Home listing: not this presence's tab. Host B's: the tab, attached to the session that kept running.
    expect(((await call(Channels.agentList, { projectId: P })) as { hosts: unknown[] }).hosts).toEqual([]);
    const tabs = (await call(Channels.agentList, { projectId: P, hostId: AWAY })) as { hosts: Array<{ agentId: string; root: string }> };
    expect(tabs.hosts).toMatchObject([{ agentId, root: dir }]);
    await call(Channels.agentStatusWatch, { projectId: P, hostId: AWAY });
    await call(Channels.agentAttach, ref); // the tab's pane attaches
    await until(() => idle(ref), 'attached again');
    // The same process on that host: nothing was started.
    expect((await clientB.list()).filter((b) => b.live).map((b) => [b.id, b.startedAt])).toEqual([[agentId, startedAt]]);
    expect(await idsOn(clientA)).toEqual([]);
    expect(count(dir, 'thread/start')).toBe(1);
    // An older build opening this profile sees no tab for it and starts nothing.
    const old = fileResumeFacts(v1, () => hashA, { projects: () => [P] });
    expect(old.tabs(P)).toEqual([]);
    await call(Channels.agentClose, { projectId: P, agentId });
  });

  it('T-CH14: a start there takes only the model and effort the harness reported ON THAT HOST, and applies them to that session only', async () => {
    const withModels = dirOn(rootB, { 'with-models': '' });
    await approve('codex', withModels, AWAY);
    const first = await startOn(AWAY, withModels);
    const choicesOn = async (hostId?: string) =>
      ((await call(Channels.agentStartChoices, { projectId: P, harness: 'codex', ...(hostId ? { hostId } : {}) })) as { choices: { models: Array<{ id: string }>; efforts: Array<{ id: string }> } }).choices;
    await until(async () => (await choicesOn(AWAY)).efforts.length > 0, 'the models and efforts host B’s codex reported');
    expect((await choicesOn(AWAY)).models.map((x) => x.id)).toEqual(['gpt-a', 'gpt-b']);
    // The project folder's host reported nothing: a model known only on host B is refused there before consent.
    expect(await choicesOn()).toEqual({ models: [], efforts: [] });
    const dirA = dirOn(rootA, { 'with-models': '' });
    await approve('codex', dirA);
    consentAsked = [];
    await expect(startOn(undefined, dirA, { model: 'gpt-b' })).rejects.toThrow(/model is not one/);
    expect(consentAsked).toEqual([]);
    expect(await idsOn(clientA)).toEqual([]);
    // On host B it is accepted, with an approval chosen for the session, and applied to the started session.
    const dir = dirOn(rootB, { 'with-models': '' });
    await approve('codex', dir, AWAY);
    await expect(startOn(AWAY, dir, { model: 'gpt-z' })).rejects.toThrow(/model is not one/);
    const started = await startOn(AWAY, dir, { model: 'gpt-b', effort: 'high', approval: 'read-only' });
    expect(started.unapplied).toBeUndefined();
    const ref = { projectId: P, agentId: started.agentId };
    expect(m.snapshot(ref)?.session?.setup.model).toBe('gpt-b');
    expect(m.snapshot(ref)?.settings.find((st) => st.id === 'effort')?.current).toBe('high');
    const threadStart = JSON.parse(fakeLog(dir).find((l) => l.includes('"method":"thread/start"'))!) as { params: Record<string, unknown> };
    expect(threadStart.params).toMatchObject({ approvalPolicy: 'on-request', sandbox: 'read-only' });
    await call(Channels.agentSend, { ...ref, text: 'hello' });
    await until(() => count(dir, 'turn/start') === 1, 'the turn');
    const turn = JSON.parse(fakeLog(dir).find((l) => l.includes('"method":"turn/start"'))!) as { params: Record<string, unknown> };
    expect(turn.params).toMatchObject({ model: 'gpt-b', effort: 'high' });
    // The first session on that host keeps its own.
    expect(m.snapshot({ projectId: P, agentId: first.agentId })?.session?.setup.model).not.toBe('gpt-b');
    // A start naming nothing uses the harness's own; nothing was written to a harness configuration on either host.
    const plain = dirOn(rootB);
    await approve('codex', plain, AWAY);
    const bare = await startOn(AWAY, plain);
    await until(() => idle({ projectId: P, agentId: bare.agentId }), 'the plain session');
    await call(Channels.agentSend, { projectId: P, agentId: bare.agentId, text: 'hello' });
    await until(() => count(plain, 'turn/start') === 1, 'its turn');
    expect((JSON.parse(fakeLog(plain).find((l) => l.includes('"method":"turn/start"'))!) as { params: object }).params).not.toHaveProperty('model');
    for (const root of [rootA, rootB]) expect(existsSync(join(root, '.codex'))).toBe(false);
    for (const id of [first.agentId, started.agentId, bare.agentId]) await call(Channels.agentClose, { projectId: P, agentId: id });
    expect(await idsOn(clientB)).toEqual([]);
  });

  it('T-CH10: a host the project is not connected to, and a host named for an agent that differs from main’s record, start and change nothing', async () => {
    const dir = dirOn(rootB);
    await approve('codex', dir, AWAY);
    const { agentId } = await startOn(AWAY, dir);
    const ref = { projectId: P, agentId };
    await until(() => idle(ref), 'up');
    const started = (await clientB.list()).find((b) => b.id === agentId)?.startedAt;
    const v2Before = readFileSync(v2(), 'utf8');
    const consentBefore = JSON.stringify(settings.agentConsent);
    helperAsked = [];
    consentAsked = [];
    // An unlisted host, for a start and for the approval calls.
    await expect(startOn('h-unlisted', dir)).rejects.toThrow(new RegExp(AGENT_HOST_REFUSED));
    await expect(approve('codex', dir, 'h-unlisted')).rejects.toThrow(new RegExp(AGENT_HOST_REFUSED));
    // The agent's own calls naming a host that is not the one in main's record.
    for (const hostId of [HOME, 'h-unlisted']) {
      await expect(call(Channels.agentRestart, { ...ref, hostId })).rejects.toThrow(new RegExp(AGENT_HOST_REFUSED));
      await expect(call(Channels.agentSend, { ...ref, hostId, text: 'x' })).rejects.toThrow(new RegExp(AGENT_HOST_REFUSED));
      await expect(call(Channels.agentFork, { ...ref, hostId, title: 'x' })).rejects.toThrow(new RegExp(AGENT_HOST_REFUSED));
      await expect(call(Channels.agentClose, { ...ref, hostId })).rejects.toThrow(new RegExp(AGENT_HOST_REFUSED));
    }
    // Nothing was asked of any helper or approval, and nothing changed.
    expect(helperAsked).toEqual([]);
    expect(consentAsked).toEqual([]);
    expect(readFileSync(v2(), 'utf8')).toBe(v2Before);
    expect(JSON.stringify(settings.agentConsent)).toBe(consentBefore);
    expect((await clientB.list()).filter((b) => b.live).map((b) => [b.id, b.startedAt])).toEqual([[agentId, started]]);
    expect(await idsOn(clientA)).toEqual([]);
    expect(count(dir, 'turn/start')).toBe(0);
    // The presence goes down: the same start is refused, and the agent's own calls are refused as not connected.
    up.delete(`${P} ${AWAY}`);
    presenceEnded(AWAY);
    await expect(startOn(AWAY, dir)).rejects.toThrow(new RegExp(AGENT_HOST_REFUSED));
    await expect(call(Channels.agentRestart, ref)).rejects.toThrow();
    expect((await clientB.list()).find((b) => b.id === agentId)?.startedAt).toBe(started);
    up.add(`${P} ${AWAY}`);
    await call(Channels.agentClose, ref);
  });
  describe('two host records that reach ONE account: both presences list the same brokers', () => {
    const tabsOn = async (hostId?: string): Promise<string[]> =>
      ((await call(Channels.agentList, { projectId: P, ...(hostId ? { hostId } : {}) })) as { hosts: Array<{ agentId: string }> }).hosts.map((h) => h.agentId);
    const watchOn = async (hostId?: string): Promise<string[]> =>
      ((await call(Channels.agentStatusWatch, { projectId: P, ...(hostId ? { hostId } : {}) })) as { statuses: Array<{ agentId: string }> }).statuses.map((x) => x.agentId);
    const entryOn = (hostId: string, agentId: string): unknown => (existsSync(v2()) ? json(v2()).profiles?.[hashA]?.[hostId]?.[agentId] : undefined);
    /** One turn through the view main holds for `ref`: it is still the broker's attached client. */
    const turnThrough = async (ref: PaneRef, dir: string, n: number): Promise<void> => {
      await call(Channels.agentSend, { ...ref, text: 'hello' });
      await until(() => count(dir, 'turn/start') === n && idle(ref), `turn ${n} through its own view`);
    };

    it('a session of the project folder’s host is never listed, watched or attached through the other record: its one view stays', async () => {
      const dir = dirOn(rootA);
      await approve('codex', dir);
      const { agentId } = await startOn(undefined, dir);
      const ref = { projectId: P, agentId };
      await until(() => idle(ref), 'up on the project folder’s host');
      const entry = JSON.stringify(entryOn(HOME, agentId));
      up.add(`${P} ${SAME}`);
      // The other record's helper does list the broker (one account), but it is not that presence's session.
      expect((await clientSame.list()).map((b) => b.id)).toEqual([agentId]);
      expect(await tabsOn(SAME)).toEqual([]);
      expect(await watchOn(SAME)).toEqual([]);
      expect(m.statuses(P, SAME)).toEqual([]);
      expect(m.snapshot({ ...ref, hostId: SAME })).toBeNull();
      // The project folder's presence still has it, with the one view the helper keeps for a broker.
      expect(await tabsOn()).toEqual([agentId]);
      expect(await watchOn()).toEqual([agentId]);
      await turnThrough(ref, dir, 1);
      expect(m.snapshot(ref)).toMatchObject({ link: 'attached', state: 'idle' });
      // Memory and record: under the project folder's host only, unchanged.
      expect(entryOn(SAME, agentId)).toBeUndefined();
      expect(JSON.parse(entry)).toMatchObject({ projectId: P, tab: true });
      expect(listWindowsOn(db, { projectId: P }).records.map((r) => [r.id, r.hostId])).toEqual([[agentId, HOME]]);
    });

    it('the other record’s restore pass adopts nothing of it: no entry under that host, the entry of its own host unchanged, nothing started', async () => {
      const dir = dirOn(rootA);
      await approve('codex', dir);
      const { agentId } = await startOn(undefined, dir);
      const ref = { projectId: P, agentId };
      await until(() => idle(ref), 'up');
      await turnThrough(ref, dir, 1);
      await until(() => facts.get(P, agentId)?.sessionId === 'thread-1', 'its thread remembered');
      const entry = JSON.stringify(entryOn(HOME, agentId));
      const started = (await clientA.list()).find((b) => b.id === agentId)?.startedAt;
      up.add(`${P} ${SAME}`);
      await restorer.restore(P, SAME);
      expect(entryOn(SAME, agentId)).toBeUndefined();
      expect(facts.on(SAME).tabs(P)).toEqual([]);
      expect(JSON.stringify(entryOn(HOME, agentId))).toBe(entry);
      expect(listWindowsOn(db, { projectId: P }).records.map((r) => [r.id, r.hostId])).toEqual([[agentId, HOME]]);
      expect((await clientA.list()).filter((b) => b.live).map((b) => [b.id, b.startedAt])).toEqual([[agentId, started]]);
      expect(count(dir, 'thread/resume')).toBe(0);
      await turnThrough(ref, dir, 2);
    });

    it('a resume asked through the other record of a conversation the project folder’s tab runs is refused: one writer, one view', async () => {
      const dir = dirOn(rootA);
      await approve('codex', dir);
      const { agentId } = await startOn(undefined, dir);
      const ref = { projectId: P, agentId };
      await until(() => idle(ref), 'up');
      await turnThrough(ref, dir, 1);
      up.add(`${P} ${SAME}`);
      await approve('codex', dir, SAME);
      await expect(startOn(SAME, dir, { resume: 'thread-1' })).rejects.toThrow(new RegExp(HELD_OTHER_HOST));
      expect(await idsOn(clientA)).toEqual([agentId]);
      expect(count(dir, 'thread/resume')).toBe(0);
      expect(m.statuses(P, SAME)).toEqual([]);
      await turnThrough(ref, dir, 2);
    });

    it('the reverse: a session started through the other record is that presence’s only; the project folder’s listing, feed and restore pass leave it', async () => {
      const dir = dirOn(rootA);
      up.add(`${P} ${SAME}`);
      await approve('codex', dir, SAME);
      const { agentId } = await startOn(SAME, dir);
      const ref = { projectId: P, agentId };
      await until(() => idle(ref), 'up through the other record');
      expect(recordHost(agentId)).toBe(SAME);
      expect(await tabsOn()).toEqual([]);
      expect(await watchOn()).toEqual([]);
      await restorer.restore(P);
      expect(entryOn(HOME, agentId)).toBeUndefined();
      expect(m.statuses(P, HOME)).toEqual([]);
      expect(await tabsOn(SAME)).toEqual([agentId]);
      await turnThrough(ref, dir, 1);
      await call(Channels.agentClose, ref);
    });

    it('a remembered session of the other record is not started again while the project folder’s tab runs that conversation', async () => {
      const dirY = dirOn(rootA, { 'thread-id': 'thread-shared' });
      const dirX = dirOn(rootA, { 'thread-id': 'thread-shared' });
      up.add(`${P} ${SAME}`);
      await approve('codex', dirY, SAME);
      await approve('codex', dirX);
      const y = await startOn(SAME, dirY);
      const yRef = { projectId: P, agentId: y.agentId };
      await until(() => idle(yRef), 'up through the other record');
      await turnThrough(yRef, dirY, 1);
      await until(() => facts.on(SAME).get(P, y.agentId)?.sessionId === 'thread-shared', 'its thread remembered');
      // Its broker ends behind the app, and the project folder's host then runs the same conversation in a tab.
      up.delete(`${P} ${SAME}`);
      presenceEnded(SAME);
      await clientSame.stop(y.agentId);
      const x = await startOn(undefined, dirX);
      const xRef = { projectId: P, agentId: x.agentId };
      await until(() => idle(xRef) && m.snapshot(xRef)?.session?.sessionId === 'thread-shared', 'the same conversation on the project folder’s host');
      up.add(`${P} ${SAME}`);
      await restorer.restore(P, SAME);
      expect(await idsOn(clientA)).toEqual([x.agentId]);
      expect(count(dirY, 'thread/resume')).toBe(0);
      await turnThrough(xRef, dirX, 1);
    });

    it('a session with no record at all (an older build’s) is the project folder’s host’s: only that presence takes it', async () => {
      const dir = dirOn(rootA);
      await approve('codex', dir);
      const { agentId } = await startOn(undefined, dir);
      const ref = { projectId: P, agentId };
      await until(() => idle(ref), 'up');
      // As an older build left it: a broker that stores its project, with no window record and no memory entry.
      presenceEnded();
      facts.forget(P, agentId);
      registry.removed(agentId);
      expect(registry.get(agentId)).toBeNull();
      up.add(`${P} ${SAME}`);
      expect(await watchOn(SAME)).toEqual([]);
      await restorer.restore(P, SAME);
      expect(entryOn(SAME, agentId)).toBeUndefined();
      expect(registry.get(agentId)).toBeNull();
      // The project folder's presence adopts it, as before.
      expect(await watchOn()).toEqual([agentId]);
      await restorer.restore(P);
      await until(() => idle(ref), 'attached again by the project folder’s presence');
      expect(recordHost(agentId)).toBe(HOME);
      expect(entryOn(SAME, agentId)).toBeUndefined();
      await turnThrough(ref, dir, 1);
    });
  });
});
