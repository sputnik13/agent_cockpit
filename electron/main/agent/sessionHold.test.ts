// @vitest-environment node
/**
 * The archive/delete gate across projects, over the real manager (its helper listing, `listed`, `markCockpit`,
 * `brokerSessions`, `resumeStarting`), the real tab memory (`agentWindowFacts.heldSessions`) and the real restorer,
 * wired as ipc.ts wires them. A session another project holds must never be archived or deleted from this one: the
 * Claude SDK lists (and deletes) the sessions of every git worktree of a directory's repository, and two projects can
 * list one directory.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSessionInfo, HarnessId } from '@shared/agent/types';
import { SESSION_HELD_MESSAGE, SESSION_STARTING_MESSAGE } from '@shared/agent/sessionActions';
import { DEFAULT_SETTINGS } from '@shared/settings';
import type { BrokerClient, BrokerListing } from './host/broker';
import { CodexAdapter } from './host/codex/adapter';
import { BrokerAgentManager } from './brokerManager';
import { agentWindowFacts, type AgentHome, type AgentWindowFactsStore } from './agentWindowFacts';
import { SessionRestorer } from './restore';
import { LOCAL_SCOPE } from './consent';
import { listEarlierSessions, runSessionAction } from './sessionActions';
import { MuxClient } from '../providers/remote/muxClient';
import { RemoteMuxTerminalManager } from '../providers/remote/muxTerminal';
import { muxHarnessSessions, preSpecMarker } from '../providers/local/muxHarnessWindows';
import { connectRunningLocalMux, liveUpgradeLocalMux, localMuxSocketPath } from '../providers/local/mux';
import { fakeMuxSocketDaemon } from '../providers/local/fakeMuxSocketDaemon';

type FakeDaemon = ReturnType<typeof fakeMuxSocketDaemon>;

vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent' } }));

const PROFILE = '0123456789abcdef';
const HOMES: Record<string, AgentHome> = {
  p1: { hostId: 'local', conn: null },
  p2: { hostId: 'local', conn: null },
  p3: { hostId: 'h-box', conn: { user: 'u', host: 'box', port: 22 } },
};
/** Run live by p2 (a sibling worktree's project), remembered by p3 (on another host), and free. */
const LIVE = '5f0c1e2a-0000-4000-8000-0000000000a1';
const REMEMBERED = '5f0c1e2a-0000-4000-8000-0000000000b2';
const FREE = '5f0c1e2a-0000-4000-8000-0000000000c3';

const broker = (o: Partial<BrokerListing>): BrokerListing => ({
  id: 'broker-p2-0001',
  sessionId: LIVE,
  projectId: 'p2',
  root: '/w/app-wt',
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

let dir: string;
let cwd: string;
let brokers: () => Promise<BrokerListing[]>;
let gate: (() => void) | null;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-hold-')));
  cwd = join(dir, 'app');
  mkdirSync(cwd);
  brokers = async () => [broker({})];
  gate = null;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const factsOver = (homeOf: (projectId: string) => AgentHome | null = (projectId) => HOMES[projectId] ?? null) =>
  agentWindowFacts({
    path: () => join(dir, 'agent-windows.json'),
    legacyPath: () => join(dir, 'agent-pane-resume.json'),
    profileHash: () => PROFILE,
    homeOf,
    warn: () => undefined,
  });

/**
 * `facts`: the tab memory to gate on (default: one where p3 remembers REMEMBERED). `terminals`: the profile's
 * cockpit-mux harness windows (default: no daemon runs).
 */
function rig(given?: AgentWindowFactsStore, terminals: () => Promise<Array<{ harness: string; sessionId: string }>> = async () => []) {
  const stub = {
    list: () => brokers(),
    start: async () => {
      // A start that is still under way until the test lets it end (refused then: nothing runs).
      await new Promise<void>((r) => (gate = r));
      throw new Error('stub helper: not started');
    },
    attach: async () => {
      throw new Error('stub helper: no attach');
    },
  } as unknown as BrokerClient;
  const manager = new BrokerAgentManager({
    profileHash: () => PROFILE,
    client: () => stub,
    startClient: async () => stub,
    isDirectory: async () => true,
    adapter: () => new CodexAdapter(),
    retryMs: 20,
    slowRetryMs: 50,
  });
  const facts = given ?? factsOver();
  if (!given) facts.openTab('p3', 'agent-p3-0001', { harness: 'claude', cwd: '/srv/app', sessionId: REMEMBERED, title: 'On the box' });
  const restorer = new SessionRestorer({
    store: facts,
    sessions: (projectId) => manager.listed(projectId),
    revive: async () => 'started',
    attach: () => undefined,
    isConnected: () => true,
  });
  // The Claude SDK lists the directory's sessions AND its sibling worktree's: p2's live one and p3's remembered one.
  const listed: AgentSessionInfo[] = [LIVE, REMEMBERED, FREE].map((id) => ({ id, title: id.slice(-2), updatedAt: 1, actions: ['archive', 'delete'] }));
  const actLocal = vi.fn(async () => undefined);
  const confirmDelete = vi.fn(async () => true);
  // As ipc.ts wires it.
  const hold = {
    brokers: (projectId: string) => manager.brokerSessions(projectId),
    remembered: () => facts.heldSessions(),
    terminals,
    starting: (harness: HarnessId, sessionId: string) => manager.resumeStarting(harness, sessionId),
  };
  const listLocal = vi.fn(async () => listed);
  const list = () =>
    listEarlierSessions(
      {
        isRemote: () => false,
        listLocal,
        listHost: async () => [],
        markCockpit: (id, h, found) => manager.markCockpit(id, h, found),
        ...hold,
        consentStore: { load: () => DEFAULT_SETTINGS, save: () => DEFAULT_SETTINGS },
        consentScope: () => LOCAL_SCOPE,
      },
      { projectId: 'p1', harness: 'claude', cwd, archived: false },
    );
  const act = (sessionId: string, action: 'archive' | 'delete', harness: HarnessId = 'claude') =>
    runSessionAction(
      { isRemote: () => false, listLocal, listHost: async () => [], ...hold, confirmDelete, actLocal, actHost: async () => undefined },
      { projectId: 'p1', harness, cwd, sessionId, action, archived: false },
    );
  return { manager, facts, restorer, list, act, actLocal, confirmDelete };
}

describe('the archive/delete gate counts every project of the profile', () => {
  it("never offers or does an action on another project's live session or remembered tab (p1 holds no tab)", async () => {
    const { manager, restorer, list, act, actLocal } = rig();
    // p1's own view of its tabs knows neither: the per-project gate this replaced let both through.
    const own = restorer.tabs('p1', await manager.listed('p1'));
    expect(own.map((t) => t.sessionId)).toEqual([]);
    const found = await list();
    expect(found.map((x) => [x.id, x.actions ?? null])).toEqual([
      [LIVE, null],
      [REMEMBERED, null],
      [FREE, ['archive', 'delete']],
    ]);
    // markCockpit flags the other project's broker too.
    expect(found[0]!.fromCockpit).toBe(true);
    for (const id of [LIVE, REMEMBERED]) {
      await expect(act(id, 'delete')).rejects.toThrow(SESSION_HELD_MESSAGE);
      await expect(act(id, 'archive')).rejects.toThrow(SESSION_HELD_MESSAGE);
    }
    expect(actLocal).not.toHaveBeenCalled();
    await expect(act(FREE, 'delete')).resolves.toBe('done');
    expect(actLocal).toHaveBeenCalledWith('claude', cwd, FREE, 'delete', false);
  });

  it("counts an ended broker of another project, and a project's tab that is no longer open counts no more", async () => {
    const { facts, list } = rig();
    brokers = async () => [broker({ exited: true })];
    expect((await list())[0]!.actions).toBeUndefined();
    facts.markClosed('p3', 'agent-p3-0001');
    brokers = async () => [];
    expect((await list()).map((x) => x.actions ?? null)).toEqual([
      ['archive', 'delete'],
      ['archive', 'delete'],
      ['archive', 'delete'],
    ]);
  });

  it('offers nothing on, and refuses, a session whose resume is starting in any project', async () => {
    const { manager, list, act, actLocal } = rig();
    brokers = async () => [];
    const starting = manager.start({ projectId: 'p2', harness: 'claude', root: '/w/app-wt', resume: FREE, title: 'T' }).catch(() => undefined);
    await vi.waitFor(() => expect(manager.resumeStarting('claude', FREE)).toBe(true));
    expect((await list()).find((x) => x.id === FREE)!.actions).toBeUndefined();
    await expect(act(FREE, 'archive')).rejects.toThrow(SESSION_STARTING_MESSAGE);
    gate?.();
    await starting;
    expect(manager.resumeStarting('claude', FREE)).toBe(false);
    expect((await list()).find((x) => x.id === FREE)!.actions).toEqual(['archive', 'delete']);
    await expect(act(FREE, 'archive')).resolves.toBe('done');
    expect(actLocal).toHaveBeenCalledTimes(1);
  });

  it('fails closed when the helper cannot list the brokers', async () => {
    const { list, act, actLocal } = rig();
    brokers = async () => Promise.reject(new Error('helper gone'));
    expect((await list()).every((x) => x.actions === undefined)).toBe(true);
    await expect(act(FREE, 'archive')).rejects.toThrow(/nothing was changed/);
    expect(actLocal).not.toHaveBeenCalled();
  });

  it("counts a tab an older build wrote to its file since (this profile only), and none of another profile", async () => {
    const { facts } = rig();
    expect(new Set(facts.heldSessions().map((h) => h.sessionId))).toEqual(new Set([REMEMBERED]));
    writeFileSync(
      join(dir, 'agent-pane-resume.json'),
      JSON.stringify({
        version: 1,
        profiles: {
          [PROFILE]: { p1: { 'agent-old-0001': { harness: 'claude', cwd, sessionId: FREE, tab: true } } },
          fedcba9876543210: { p1: { 'agent-x-0001': { harness: 'claude', cwd, sessionId: 'other-profile-01', tab: true } } },
        },
      }),
    );
    const held = facts.heldSessions().map((h) => h.sessionId);
    expect(held).toContain(FREE);
    expect(held).toContain(REMEMBERED);
    expect(held).not.toContain('other-profile-01');
  });
});

describe('the tab memory fails closed when what it remembers is not fully known', () => {
  const legacy = () => join(dir, 'agent-pane-resume.json');
  const v2 = () => join(dir, 'agent-windows.json');
  /** An older build's file: p1 and pX each remember one claude tab of this profile. */
  const writeOld = () =>
    writeFileSync(
      legacy(),
      JSON.stringify({
        version: 1,
        profiles: {
          [PROFILE]: {
            p1: { 'agent-old-0001': { harness: 'claude', cwd, sessionId: REMEMBERED, tab: true } },
            pX: { 'agent-old-0002': { harness: 'claude', cwd, sessionId: LIVE, tab: true } },
          },
        },
      }),
    );
  async function refuses(facts: AgentWindowFactsStore) {
    brokers = async () => [];
    expect(() => facts.heldSessions()).toThrow();
    const { list, act, actLocal } = rig(facts);
    expect((await list()).every((x) => x.actions === undefined)).toBe(true);
    await expect(act(FREE, 'archive')).rejects.toThrow(/nothing was changed/);
    await expect(act(FREE, 'delete')).rejects.toThrow(/nothing was changed/);
    expect(actLocal).not.toHaveBeenCalled();
  }

  it('refuses when the import could not be done (a home that cannot be read)', async () => {
    writeOld();
    const facts = factsOver((projectId) => {
      if (projectId === 'pX') throw new Error('host records not readable');
      return HOMES[projectId] ?? null;
    });
    await refuses(facts);
  });

  it('refuses under a file a newer build wrote, whatever shape its sections have', async () => {
    writeFileSync(v2(), JSON.stringify({ version: 3, profiles: { [PROFILE]: 'a shape this build does not know' } }));
    await refuses(factsOver());
  });

  it("refuses when the older builds' file exists but cannot be read", async () => {
    const facts = factsOver();
    facts.openTab('p3', 'agent-p3-0001', { harness: 'claude', cwd: '/srv/app', sessionId: REMEMBERED });
    writeFileSync(legacy(), '{ not json');
    await refuses(facts);
  });

  it("refuses when the file was unreadable and set aside and the older builds' file cannot stand in for it", async () => {
    writeFileSync(v2(), '{ not json');
    await refuses(factsOver());
    rmSync(join(dir, 'agent-windows.json'), { force: true });
    writeFileSync(v2(), '{ not json');
    writeFileSync(legacy(), '{ not json');
    await refuses(factsOver());
  });

  it("rebuilds from the older builds' file when the file was unreadable, and counts what it holds", async () => {
    writeFileSync(v2(), '{ not json');
    writeOld();
    const facts = factsOver();
    expect(new Set(facts.heldSessions().map((h) => h.sessionId))).toEqual(new Set([REMEMBERED, LIVE]));
  });

  it('counts an entry this build cannot read as facts when it names a harness and a session', async () => {
    const seeded = factsOver();
    seeded.openTab('p3', 'agent-p3-0001', { harness: 'claude', cwd: '/srv/app', sessionId: REMEMBERED });
    const file = JSON.parse(readFileSync(v2(), 'utf8')) as { profiles: Record<string, Record<string, Record<string, unknown>>> };
    // validFacts rejects a relative cwd: the entry is kept as stored (foreign), and still holds its session.
    file.profiles[PROFILE]!['h-box']!['agent-new-0001'] = { projectId: 'p9', harness: 'claude', cwd: 'not/absolute', sessionId: FREE, tab: true };
    writeFileSync(v2(), JSON.stringify(file));
    rmSync(legacy(), { force: true });
    const facts = factsOver();
    expect(new Set(facts.heldSessions().map((h) => h.sessionId))).toEqual(new Set([REMEMBERED, FREE]));
    brokers = async () => [];
    const { act, actLocal } = rig(facts);
    await expect(act(FREE, 'delete')).rejects.toThrow(SESSION_HELD_MESSAGE);
    expect(actLocal).not.toHaveBeenCalled();
  });
});

/** A project's real terminal manager on the daemon (its own channel, its own project namespace). */
function muxTerminalsOf(daemon: FakeDaemon, projectId: string): RemoteMuxTerminalManager {
  let client: MuxClient | null = null;
  const connection = {
    open: async () => {
      if (client) return;
      client = new MuxClient(daemon.channel(), projectId);
      client.open();
    },
    current: () => client!,
    close: () => client?.close(),
    onAttached: new Set<(epoch: number) => void>(),
  } as unknown as ConstructorParameters<typeof RemoteMuxTerminalManager>[0];
  return new RemoteMuxTerminalManager(connection, `/w/${projectId}`, projectId, () => true);
}

describe("the archive/delete gate counts every project's cockpit-mux harness windows", () => {
  // p2's terminal tab runs one of the sessions the directory lists (Open in terminal); p1 acts on them.
  let daemon: FakeDaemon;
  let running: boolean;
  let p2: RemoteMuxTerminalManager;
  const terminals = () => muxHarnessSessions(async () => (running ? daemon.channel() : null), 200);
  /** The rig with no broker and no remembered tab holding anything: only the terminal windows count. */
  const rigWithTerminals = () => {
    brokers = async () => [];
    return rig(factsOver(), terminals);
  };
  const actionsOf = async (list: () => Promise<AgentSessionInfo[]>, id: string) => (await list()).find((x) => x.id === id)?.actions ?? null;

  beforeEach(() => {
    daemon = fakeMuxSocketDaemon();
    running = true;
    p2 = muxTerminalsOf(daemon, 'p2');
  });
  afterEach(() => {
    p2.closeAll();
  });

  it("refuses an action on, and offers none for, a session another project's mux terminal tab was started with", async () => {
    await p2.open({ key: 'h1', cols: 80, rows: 24, harness: { harness: 'claude', cwd: '/w/app-wt', resume: LIVE } });
    // A plain terminal and a new Codex window (which records no id) hold nothing.
    await p2.newWindow('h1', 'plain');
    await p2.newWindow('h1', 'cx', undefined, { harness: 'codex', cwd: '/w/app-wt' });
    const { list, act, actLocal } = rigWithTerminals();
    expect(await actionsOf(list, LIVE)).toBeNull();
    expect(await actionsOf(list, FREE)).toEqual(['archive', 'delete']);
    await expect(act(LIVE, 'delete')).rejects.toThrow(SESSION_HELD_MESSAGE);
    await expect(act(LIVE, 'archive')).rejects.toThrow(SESSION_HELD_MESSAGE);
    expect(actLocal).not.toHaveBeenCalled();
    // Every project the daemon lists is asked, each in its own namespace; the listing is the project-less one.
    expect(daemon.requests.filter((r) => r.method === 'session.list' && r.projectId === undefined).length).toBeGreaterThan(0);
    expect(daemon.requests.filter((r) => r.method === 'session.topology').map((r) => r.projectId)).toContain('p2');
    await expect(act(FREE, 'delete')).resolves.toBe('done');
  });

  it('counts a grok window as a grok session: it holds no Claude one, and the gate still reads the rest', async () => {
    const exe = '/opt/grok/bin/grok';
    await p2.open({ key: 'g1', cols: 80, rows: 24, harness: { harness: 'grok', cwd: '/w/app-wt', resume: FREE, exe } });
    await p2.newWindow('g1', 'cl', undefined, { harness: 'claude', cwd: '/w/app-wt', resume: LIVE });
    expect(await terminals()).toEqual(
      expect.arrayContaining([
        { harness: 'grok', sessionId: FREE },
        { harness: 'claude', sessionId: LIVE },
      ]),
    );
    const { list, act } = rigWithTerminals();
    // The grok window names the same id as a listed Claude session: it is another harness's, so that one stays free.
    expect(await actionsOf(list, FREE)).toEqual(['archive', 'delete']);
    expect(await actionsOf(list, LIVE)).toBeNull();
    await expect(act(LIVE, 'delete')).rejects.toThrow(SESSION_HELD_MESSAGE);
    await expect(act(FREE, 'delete')).resolves.toBe('done');
  });

  it('counts a new Claude window by the id it was started with, and the harness it names only', async () => {
    await p2.open({ key: 'h2', cols: 80, rows: 24, harness: { harness: 'claude', cwd: '/w/app-wt', newSessionId: REMEMBERED } });
    expect(await terminals()).toEqual([{ harness: 'claude', sessionId: REMEMBERED }]);
    const { list, act, actLocal } = rigWithTerminals();
    expect(await actionsOf(list, REMEMBERED)).toBeNull();
    await expect(act(REMEMBERED, 'archive')).rejects.toThrow(SESSION_HELD_MESSAGE);
    // The same id under another harness is another session: the window does not hold it.
    await expect(act(REMEMBERED, 'archive', 'codex')).resolves.toBe('done');
    expect(actLocal).toHaveBeenCalledTimes(1);
  });

  it('a closed terminal tab no longer holds its session; a recovered one still does', async () => {
    await p2.open({ key: 'h1', cols: 80, rows: 24, harness: { harness: 'claude', cwd: '/w/app-wt', resume: LIVE } });
    const { list, act } = rigWithTerminals();
    // The process is gone (a daemon restart recovered the pane): the window still offers Resume of the session.
    for (const pane of daemon.panes.values()) pane.exited = true;
    await expect(act(LIVE, 'delete')).rejects.toThrow(SESSION_HELD_MESSAGE);
    await p2.close('h1', { kill: true });
    expect(daemon.panes.size).toBe(0);
    expect(await actionsOf(list, LIVE)).toEqual(['archive', 'delete']);
    await expect(act(LIVE, 'archive')).resolves.toBe('done');
  });

  it('refuses everything when the daemon answers but cannot be read, and holds nothing when none runs', async () => {
    await p2.open({ key: 'h1', cols: 80, rows: 24, harness: { harness: 'claude', cwd: '/w/app-wt', resume: LIVE } });
    const { list, act, actLocal } = rigWithTerminals();
    const reset = () => {
      daemon.fail = null;
      daemon.hang = null;
      daemon.reply = null;
      daemon.omitProjectIds = false;
      daemon.respawn = 'current';
    };
    for (const broken of [
      () => (daemon.fail = { method: 'session.topology', error: 'mux daemon busy' }),
      () => (daemon.hang = 'session.topology'),
      () => (daemon.hang = 'session.list'),
      () => (daemon.omitProjectIds = true),
      () => (daemon.reply = { method: 'session.list', value: { revision: 1 } }),
      () => (daemon.reply = { method: 'session.topology', value: { sessions: 'not a list' } }),
    ]) {
      reset();
      broken();
      expect((await list()).every((x) => x.actions === undefined)).toBe(true);
      await expect(act(FREE, 'archive')).rejects.toThrow(/nothing was changed/);
    }
    expect(actLocal).not.toHaveBeenCalled();
    reset();
    // No daemon runs (no socket, or one nothing listens on): no window is listed.
    running = false;
    await expect(act(LIVE, 'archive')).resolves.toBe('done');
  });

  it('refuses everything while the daemon running is older than the resume spec (it drops the spec)', async () => {
    // An older daemon accepts the window and keeps no spec: its empty answer says nothing.
    daemon.respawn = 'old';
    await p2.open({ key: 'h1', cols: 80, rows: 24, harness: { harness: 'claude', cwd: '/w/app-wt', resume: LIVE } });
    for (const pane of daemon.panes.values()) delete pane.spec;
    const { list, act, actLocal } = rigWithTerminals();
    // The list says why nothing is offered.
    expect((await list()).every((x) => x.actions === undefined && /older than this app/.test(x.actionsUnavailable ?? ''))).toBe(true);
    await expect(act(LIVE, 'delete')).rejects.toThrow(/older than this app.*nothing was changed/);
    await expect(act(FREE, 'archive')).rejects.toThrow(/nothing was changed/);
    // A daemon that answers an empty respawn at all cannot be trusted either.
    daemon.respawn = 'accepts';
    await expect(act(FREE, 'archive')).rejects.toThrow(/nothing was changed/);
    expect(actLocal).not.toHaveBeenCalled();
    // Nothing was started by the probe.
    expect(daemon.panes.size).toBe(1);
  });

  it('skips an agent pane, counts a spec this build would not resume when it names a session, refuses on one it cannot read', async () => {
    const put = (spec: unknown, kind: 'terminal' | 'agent' = 'terminal') =>
      daemon.put({
        projectId: 'p9',
        key: `k${daemon.panes.size}`,
        spec: typeof spec === 'string' ? new TextEncoder().encode(spec) : new TextEncoder().encode(JSON.stringify(spec)),
        exited: false,
        kind,
      });
    put({ v: 1, harness: 'claude', sessionId: LIVE, cwd: '/x' }, 'agent');
    put({ v: 2, harness: 'claude', sessionId: 'not a valid id!', cwd: 'relative' });
    expect(await terminals()).toEqual([{ harness: 'claude', sessionId: 'not a valid id!' }]);
    // A spec names a session whenever one is stored: one that names none, or no harness, or is not JSON, says nothing.
    const { act, actLocal } = rigWithTerminals();
    for (const bad of [{ v: 1, harness: 'codex', cwd: '/x' }, { v: 1, sessionId: 'no-harness-named', cwd: '/x' }, '{ not json']) {
      const pane = put(bad);
      await expect(act(FREE, 'archive'), JSON.stringify(bad)).rejects.toThrow(/cannot read.*nothing was changed/);
      daemon.panes.delete(pane.sessionId);
    }
    expect(actLocal).not.toHaveBeenCalled();
  });

  it('a window opened under a daemon older than the spec still refuses after the app upgrades that daemon live', async () => {
    // The reported case: the old daemon drops the spec, the app's own live upgrade keeps the pane, the new daemon
    // proves itself, and the pane has no spec.
    const home = mkdtempSync(join(tmpdir(), 'shm-'));
    try {
      await daemon.listen(home);
      daemon.respawn = 'old';
      await p2.open({ key: 'h1', cols: 80, rows: 24, harness: { harness: 'claude', cwd: '/w/app-wt', resume: LIVE } });
      expect([...daemon.panes.values()].every((p) => p.spec === undefined)).toBe(true);
      brokers = async () => [];
      const { list, act, actLocal } = rig(factsOver(), () => muxHarnessSessions(() => connectRunningLocalMux(home), 200, preSpecMarker(home)));
      await expect(act(LIVE, 'delete')).rejects.toThrow(/older than this app/);
      await expect(liveUpgradeLocalMux(home, localMuxSocketPath(home), '/x/mux', 'h2', { probeMs: 200, upgradeMs: 500 })).resolves.toBe('upgraded');
      expect(daemon.upgrades.length).toBe(1);
      expect((await list()).every((x) => x.actions === undefined && /open when the terminal multiplexer was updated/.test(x.actionsUnavailable ?? ''))).toBe(true);
      await expect(act(LIVE, 'delete')).rejects.toThrow(/open when the terminal multiplexer was updated.*nothing was changed/);
      await expect(act(FREE, 'archive')).rejects.toThrow(/nothing was changed/);
      expect(actLocal).not.toHaveBeenCalled();
      // Its tab closed: everything is offered again.
      await p2.close('h1', { kill: true });
      await expect(act(LIVE, 'archive')).resolves.toBe('done');
    } finally {
      await daemon.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
