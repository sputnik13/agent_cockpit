// @vitest-environment node
/**
 * The production wiring of an agent call's host (electron/main/agent/index.ts; docs/ARCHITECTURE.md "Agents on Any
 * Host"): which helper, which consent scope and which host an agent address gets from the live session manager and
 * main's own window records. The module itself runs, over the real store (a throwaway profile directory) and the real
 * window registry; only the session manager, the two provider classes and the local helper lookup are stand-ins, so
 * no helper is started and no host is reached. What is held here:
 *
 * - a presence on another host gets THAT host's helper and THAT host's `remote:` consent scope;
 * - a host the project has no live presence on gets nothing: never this computer's helper or consent scope;
 * - the host of an agent is the one main's window record names, never a function of the project alone;
 * - a restore of a remembered session on another host asks THAT host's approval before it starts anything;
 * - the tool level of a Pi terminal view is read from the tabs of the host the terminal runs on;
 * - a native grok start asks every place a grok terminal tab can hold its session (an open starting now, this
 *   computer's daemon, the presence's host), and a grok terminal open is told of a native start under way.
 */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  /** A stand-in for the remote provider of a presence: it records what is asked of its host and starts nothing. */
  class RemoteProvider {
    readonly opens: string[][] = [];
    readonly resolved: string[] = [];
    /** What its helper prints per command; absent: asking it fails, as an unreachable or older helper does. */
    answers: Record<string, unknown> = {};
    windows: Array<{ harness: string; sessionId: string }> = [];
    async harnessWindowSessions(): Promise<unknown> {
      return this.windows;
    }
    constructor(
      readonly key: string,
      readonly dirs: ReadonlySet<string>,
    ) {}
    agentBrokerSpawn(): { remote: boolean; open: (argv: readonly string[]) => Promise<never> } {
      return {
        remote: true,
        open: async (argv) => {
          this.opens.push([...argv]);
          const command = argv.find((a) => a in this.answers);
          if (command === undefined) throw new Error(`asked the helper of ${this.key}`);
          return this.reply(this.answers[command]) as never;
        },
      };
    }
    /** A finished helper command that printed one JSON value. */
    reply: (value: unknown) => unknown = () => undefined;
    agentHostKey(): string {
      return this.key;
    }
    async resolveAgentDirectory(dir: string): Promise<string | null> {
      this.resolved.push(dir);
      return this.dirs.has(dir) ? dir : null;
    }
    agentListScope(): string {
      return `host ${this.key}`;
    }
  }
  class LocalProvider {}
  return {
    RemoteProvider,
    LocalProvider,
    dir: '',
    /** Live sessions by main's session key (a project id, or a presence's scope id). */
    sessions: new Map<string, unknown>(),
    states: new Map<string, string>(),
    /** Times this computer's helper binary was looked up (it is, for every call that goes to this computer). */
    localHelperAsked: 0,
  };
});

vi.mock('electron', () => ({ app: { getPath: () => h.dir, getVersion: () => 'test' } }));
vi.mock('../logger', () => ({ logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined } }));
vi.mock('../providers/remote', () => ({ RemoteProvider: h.RemoteProvider }));
vi.mock('../providers/local', () => ({ LocalProvider: h.LocalProvider }));
vi.mock('../providers/remote/helper', () => ({ helperDistDir: () => '/nonexistent' }));
vi.mock('../callback/cliLink', () => ({
  localHelperPath: () => {
    h.localHelperAsked += 1;
    return { ok: false, detail: 'no helper in this test' };
  },
}));
vi.mock('../providers', async () => {
  const { terminalScopeId } = await import('@shared/hostProject/scope');
  return {
    sessionManager: {
      // Every project of this suite has its folder on this computer.
      scopeIdOf: (projectId: string, hostId: string) => terminalScopeId(projectId, hostId, 'local'),
      get: (id: string) => h.sessions.get(id),
      statusOf: (id: string) => (h.states.has(id) ? { state: h.states.get(id) } : undefined),
      attachmentSpec: () => undefined,
      // The project's live presences on other hosts, by main's session key.
      attachmentsOf: (projectId: string) => [...h.sessions.keys()].filter((id) => id !== projectId && id.startsWith(`${projectId}\0`)),
      callbackReady: () => Promise.resolve(),
    },
    localCallbackEnvironment: () => () => undefined,
  };
});

import { terminalScopeId } from '@shared/hostProject/scope';
import { addProject, updateProject } from '../store/projects';
import { closeDb } from '../store/sqlite';
import { isConsentRequired } from '@shared/agent/types';
import { cursorAgentTerminalOnly } from '@shared/agent/grok';
import { loadSettings, saveSettings } from '../config';
import { LOCAL_SCOPE, recordConsent } from './consent';
import { GROK_IN_TERMINAL, GROK_SESSIONS_UNREADABLE } from './brokerManager';
import { grokTerminalStarting, guardHarnessSpec, type GrokOpenDeps } from '../ipc/harnessTerminal';
import { fakeMuxSocketDaemon } from '../providers/local/fakeMuxSocketDaemon';
import {
  NOT_CONNECTED_THERE,
  agentAwayHost,
  agentHostOf,
  agentManager,
  agentPresenceConnected,
  agentPresenceEnded,
  agentRestorer,
  agentWindows,
  attentionLedger,
  consentScopeOf,
  agentHostGrokAvailability,
  grokOpenDeps,
  harnessHostFor,
  piLevelFor,
  setAgentHostAddresses,
} from './index';

const HOST_B = 'h-b';
const KEY_B = 'u@host-b:22';
/** A Pi agent tab on host-b whose permission record is read-only (written before the record file is first read). */
const PI_AGENT = 'agent-away-pi';
const PI_SESSION = '0b6f4d2e-1a3c-4e5f-8a9b-0c1d2e3f4a5b';
let projectId: string;
let hostB: InstanceType<typeof h.RemoteProvider>;

beforeAll(() => {
  h.dir = mkdtempSync(join(tmpdir(), 'agent-presence-wiring-'));
  writeFileSync(join(h.dir, 'agent-permissions.json'), JSON.stringify({ [PI_AGENT]: { toolAccess: 'tools-read-only' } }));
  projectId = addProject({ label: 'p', connection: { kind: 'local', rootPath: '/work/p' } }).id;
});

afterAll(() => {
  closeDb();
  rmSync(h.dir, { recursive: true, force: true });
});

beforeEach(() => {
  h.sessions.clear();
  h.states.clear();
  h.localHelperAsked = 0;
  hostB = new h.RemoteProvider(KEY_B, new Set(['/srv/work']));
  h.sessions.set(projectId, new h.LocalProvider());
  h.states.set(projectId, 'connected');
});

/** The project is present on host-b through a live session of its own. */
function presentOnB(state = 'connected'): void {
  const scopeId = terminalScopeId(projectId, HOST_B, 'local');
  h.sessions.set(scopeId, hostB);
  h.states.set(scopeId, state);
}

describe('agent wiring by presence: the consent scope', () => {
  it("is this computer's for the project folder's host and the host's own `remote:` scope for a presence there", async () => {
    presentOnB();
    expect(consentScopeOf(projectId)).toBe(LOCAL_SCOPE);
    const scope = consentScopeOf(projectId, HOST_B);
    expect(scope.prefix).toBe(`remote:${KEY_B}:`);
    // The directory is resolved on THAT host.
    await expect(scope.resolve('/srv/work')).resolves.toBe('/srv/work');
    await expect(scope.resolve('/work/p')).resolves.toBeNull();
    expect(hostB.resolved).toEqual(['/srv/work', '/work/p']);
  });

  it("is refused for a host the project has no live presence on: never this computer's scope", () => {
    expect(() => consentScopeOf(projectId, HOST_B)).toThrow(NOT_CONNECTED_THERE);
    // A presence on a host main does not know at all is the same refusal.
    expect(() => consentScopeOf(projectId, 'h-unlisted')).toThrow(NOT_CONNECTED_THERE);
  });
});

describe('agent wiring by presence: the helper', () => {
  it("asks the helper of the presence's host, and this computer's only for the project folder's host", async () => {
    presentOnB();
    await expect(agentManager.brokerSessions(projectId, HOST_B)).rejects.toThrow(`asked the helper of ${KEY_B}`);
    expect(hostB.opens).toHaveLength(1);
    expect(hostB.opens[0]).toContain('agent-list');
    expect(h.localHelperAsked).toBe(0);
    // The project folder's own host: this computer's helper is looked up, host-b is not asked again.
    await expect(agentManager.brokerSessions(projectId)).rejects.toThrow(/helper binary is not available/);
    expect(h.localHelperAsked).toBe(1);
    expect(hostB.opens).toHaveLength(1);
  });

  it("asks nothing for a host with no live presence: never this computer's helper", async () => {
    await expect(agentManager.brokerSessions(projectId, HOST_B)).rejects.toThrow(NOT_CONNECTED_THERE);
    expect(h.localHelperAsked).toBe(0);
    expect(hostB.opens).toEqual([]);
  });

  it('says whether THAT presence is connected', () => {
    expect(agentPresenceConnected(projectId)).toBe(true);
    expect(agentPresenceConnected(projectId, HOST_B)).toBe(false);
    presentOnB('connecting');
    expect(agentPresenceConnected(projectId, HOST_B)).toBe(false);
    presentOnB('connected');
    expect(agentPresenceConnected(projectId, HOST_B)).toBe(true);
  });
});

describe('agent wiring by presence: the host of an agent', () => {
  it("is the one main's window record names, else the project folder's; never a value of the address alone", () => {
    agentWindows.opened({ agentId: 'agent-away-1', projectId, hostId: HOST_B, conn: { user: 'u', host: 'host-b', port: 22 }, directory: '/srv/work', harness: 'codex', title: null });
    expect(agentHostOf(projectId, 'agent-away-1')).toBe(HOST_B);
    expect(agentAwayHost({ projectId, agentId: 'agent-away-1' })).toBe(HOST_B);
    // An agent with no record is on the project folder's host, which is no "other host".
    expect(agentHostOf(projectId, 'agent-home-1')).toBe('local');
    expect(agentAwayHost({ projectId, agentId: 'agent-home-1' })).toBeUndefined();
    expect(agentAwayHost({ projectId, agentId: 'agent-home-1', hostId: 'local' })).toBeUndefined();
    // The project alone names its folder's host, whatever agents it has elsewhere.
    expect(agentHostOf(projectId)).toBe('local');
  });
});

describe('agent wiring by presence: a restore', () => {
  it("a remembered session on another host is started again only under THAT host's approval of its directory, never this computer's", async () => {
    setAgentHostAddresses((hostId) => (hostId === HOST_B ? { user: 'u', host: 'host-b', port: 22 } : null));
    presentOnB();
    const ref = { projectId, agentId: 'agent-away-r', hostId: HOST_B };
    // The app's memory of a tab on host-b whose broker is gone: a conversation to resume.
    agentRestorer.started(ref, { harness: 'codex', root: '/srv/work', sessionId: 'thr-0000r1', title: 'T', resumed: false });
    agentRestorer.seen(ref, 'up', true);
    expect(agentAwayHost({ projectId, agentId: 'agent-away-r' })).toBe(HOST_B);
    const listed = vi.spyOn(agentManager, 'listed').mockResolvedValue([]);
    const attach = vi.spyOn(agentManager, 'attach').mockImplementation(() => undefined);
    const recheck = vi.spyOn(agentManager, 'recheck').mockImplementation(() => undefined);
    /** What the restorer's own authorization answered each time the manager asked it, before anything would start. */
    const answers: unknown[] = [];
    const revive = vi.spyOn(agentManager, 'revive').mockImplementation(async (_ref, kept, authorize) => {
      answers.push(await authorize!(kept.harness, kept.root).catch((e: unknown) => e));
      return 'held';
    });
    try {
      await agentRestorer.restore(projectId, HOST_B);
      expect(revive).toHaveBeenCalledTimes(1);
      expect(revive.mock.calls[0]![0]).toMatchObject({ projectId, agentId: 'agent-away-r' });
      // Not approved on host-b: refused, with the directory resolved on host-b (this computer has no such directory).
      expect(isConsentRequired(answers[0])).toBe(true);
      expect(hostB.resolved).toEqual(['/srv/work']);
      // Approved for host-b (its own `remote:` entry): the next connect's restore is let through, in the resolved path.
      await recordConsent({ load: loadSettings, save: saveSettings }, 'codex', '/srv/work', consentScopeOf(projectId, HOST_B));
      expect(loadSettings().agentConsent.codex).toEqual([`remote:${KEY_B}:/srv/work`]);
      agentRestorer.forgetProject(projectId, HOST_B);
      await agentRestorer.restore(projectId, HOST_B);
      expect(answers[1]).toBe('/srv/work');
    } finally {
      for (const spy of [listed, attach, recheck, revive]) spy.mockRestore();
      agentRestorer.forgetProject(projectId, HOST_B);
    }
  });
});

describe('agent wiring by presence: the tool level of a Pi terminal view', () => {
  it('is the record of the tab that runs the session ON THE HOST THE TERMINAL RUNS ON: a read-only session there never gets full tools', () => {
    setAgentHostAddresses((hostId) => (hostId === HOST_B ? { user: 'u', host: 'host-b', port: 22 } : null));
    presentOnB();
    agentRestorer.started({ projectId, agentId: PI_AGENT, hostId: HOST_B }, { harness: 'pi', root: '/srv/work', sessionId: PI_SESSION, title: 'Pi', resumed: false });
    expect(agentManager.piPermissions(PI_AGENT).permissions.toolAccess).toBe('tools-read-only');
    expect(piLevelFor(projectId, HOST_B)(PI_SESSION)).toBe('tools-read-only');
    // No tab of the project folder's host runs that session: a level read there is the default, full tools. That is
    // why a terminal on host-b must be read from host-b's tabs.
    expect(piLevelFor(projectId)(PI_SESSION)).toBe('tools-configured');
    // A session no tab on host-b runs, and a terminal that names none, start at the default.
    expect(piLevelFor(projectId, HOST_B)('1b6f4d2e-1a3c-4e5f-8a9b-0c1d2e3f4a5b')).toBe('tools-configured');
    expect(piLevelFor(projectId, HOST_B)(undefined)).toBe('tools-configured');
  });
});

describe('agent wiring by presence: a presence ended', () => {
  const HOSTS = ['local', HOST_B, 'h-c'];
  /** What one teardown asked of the manager, the restorer and the attention ledger. */
  function ended(hostId?: string, of: string = projectId, hosts: string[] = HOSTS): { detached: string[]; forgot: unknown[]; needsOf: (agentId: string) => boolean; onIt: (agentId: string) => boolean } {
    const detach = vi.spyOn(agentManager, 'detachProject').mockImplementation(() => undefined);
    const forget = vi.spyOn(agentRestorer, 'forgetProject').mockImplementation(() => undefined);
    const drop = vi.spyOn(attentionLedger, 'dropNeeds').mockImplementation(() => undefined);
    try {
      const onIt = agentPresenceEnded(of, hostId);
      expect(detach).toHaveBeenCalledTimes(1);
      expect(detach.mock.calls[0]![0]).toBe(of);
      const accepts = detach.mock.calls[0]![1]!;
      expect(drop).toHaveBeenCalledTimes(1);
      expect(drop.mock.calls[0]![0]).toBe(of);
      return { detached: hosts.filter((host) => accepts(host)), forgot: forget.mock.calls.map((c) => [...c]), needsOf: drop.mock.calls[0]![1]!, onIt };
    } finally {
      detach.mockRestore();
      forget.mockRestore();
      drop.mockRestore();
    }
  }

  beforeAll(() => {
    if (!agentWindows.get('agent-away-1')) {
      agentWindows.opened({ agentId: 'agent-away-1', projectId, hostId: HOST_B, conn: { user: 'u', host: 'host-b', port: 22 }, directory: '/srv/work', harness: 'codex', title: null });
    }
  });

  it("a presence on another host: only the project's sessions there are detached, forgotten for a restore and dropped from the inbox", () => {
    presentOnB();
    const r = ended(HOST_B);
    expect(r.detached).toEqual([HOST_B]);
    expect(r.forgot).toEqual([[projectId, HOST_B]]);
    expect(r.needsOf('agent-away-1')).toBe(true);
    expect(r.needsOf('agent-home-1')).toBe(false);
    expect(r.onIt('agent-away-1')).toBe(true);
    expect(r.onIt('agent-home-1')).toBe(false);
  });

  it("the project folder's presence: its sessions on a host it is still present on stay attached, remembered and known", () => {
    presentOnB();
    const r = ended();
    // Everything but the sessions on host-b, where the project is still present.
    expect(r.detached).toEqual(['local', 'h-c']);
    expect(r.forgot).toEqual([[projectId, undefined]]);
    expect(r.needsOf('agent-home-1')).toBe(true);
    expect(r.needsOf('agent-away-1')).toBe(false);
    expect(r.onIt('agent-away-1')).toBe(false);
  });

  it("the project folder's presence closed by a connection edit: the stored address is already the NEW one, and the agents of the host that was in force are still the ones ended", () => {
    const remote = addProject({ label: 'r', connection: { kind: 'remote', user: 'u', host: 'host-old', port: 22, remotePath: '/srv/r' } }).id;
    const oldHome = agentHostOf(remote);
    agentWindows.opened({ agentId: 'agent-old-home', projectId: remote, hostId: oldHome, conn: { user: 'u', host: 'host-old', port: 22 }, directory: '/srv/r', harness: 'codex', title: null });
    h.sessions.set(remote, new h.RemoteProvider('u@host-old:22', new Set()));
    h.states.set(remote, 'connected');
    // `projects:update` stores the new connection first, then closes the session.
    updateProject(remote, { connection: { kind: 'remote', user: 'u', host: 'host-new', port: 22, remotePath: '/srv/r' } });
    const newHome = agentHostOf(remote);
    expect(newHome).not.toBe(oldHome);
    expect(agentHostOf(remote, 'agent-old-home')).toBe(oldHome);
    const r = ended(undefined, remote, [oldHome, newHome]);
    expect(r.detached).toEqual([oldHome, newHome]);
    expect(r.forgot).toEqual([[remote, undefined]]);
    // Recorded on the host the project's folder WAS on: its needs and notifications go with that presence.
    expect(r.needsOf('agent-old-home')).toBe(true);
    expect(r.onIt('agent-old-home')).toBe(true);
  });
});

describe('agent wiring by presence: a harness terminal window on a remote host (T19, T23)', () => {
  const answer = (path: string): void => {
    hostB.answers = { 'agent-which': { path } };
    hostB.reply = (value) => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      stdout.end(JSON.stringify(value));
      stderr.end();
      return { stdin: new PassThrough(), stdout, stderr };
    };
  };

  it("checks approvals in that host's scope and finds the executable through that host's helper", async () => {
    presentOnB();
    answer('/home/u/bin/claude');
    const host = harnessHostFor(projectId, HOST_B, hostB)!;
    expect(host.scope.prefix).toBe(`remote:${KEY_B}:`);
    await expect(host.findExe('claude')).resolves.toEqual({ exe: '/home/u/bin/claude' });
    // The host's PATH as a pane there may get it; one that is not clean is left out.
    hostB.answers = { 'agent-which': { path: '/home/u/bin/claude', envPath: '/home/u/bin::rel:/usr/bin' } };
    await expect(host.findExe('claude')).resolves.toEqual({ exe: '/home/u/bin/claude', path: '/home/u/bin:/usr/bin' });
    hostB.answers = { 'agent-which': { path: '/home/u/bin/claude', envPath: '/a\n:/usr/bin' } };
    await expect(host.findExe('claude')).resolves.toEqual({ exe: '/home/u/bin/claude' });
    expect(hostB.opens[0]).toEqual(expect.arrayContaining(['agent-which', 'claude']));
    expect(h.localHelperAsked).toBe(0);
  });

  it('has no host checks for a provider on this computer', () => {
    expect(harnessHostFor(projectId, undefined, new h.LocalProvider())).toBeUndefined();
  });

  it('refuses a harness not found there, a path a pane could not start, and a helper that cannot be asked', async () => {
    presentOnB();
    const host = harnessHostFor(projectId, HOST_B, hostB)!;
    answer('');
    await expect(host.findExe('codex')).rejects.toThrow(/codex was not found on/);
    answer('/a=b/codex');
    await expect(host.findExe('codex')).rejects.toThrow(/cannot launch/);
    hostB.answers = {};
    await expect(host.findExe('codex')).rejects.toThrow(/could not resolve codex on .*asked the helper of/);
    expect(h.localHelperAsked).toBe(0);
  });

  it("reads who holds a grok session, and grok's list, from that host alone", async () => {
    presentOnB();
    hostB.windows = [{ harness: 'grok', sessionId: 'held-there' }];
    const deps = grokOpenDeps(projectId, HOST_B, hostB);
    await expect(deps.terminals()).resolves.toEqual(hostB.windows);
    await expect(deps.brokers()).rejects.toThrow(`asked the helper of ${KEY_B}`);
    await expect(deps.listSessions('/srv/work')).rejects.toThrow(`asked the helper of ${KEY_B}`);
    await expect(deps.findExe()).rejects.toThrow(`asked the helper of ${KEY_B}`);
    expect(hostB.opens.map((argv) => argv.find((a) => a.startsWith('agent-')))).toEqual(['agent-list', 'agent-threads', 'agent-which']);
    expect(h.localHelperAsked).toBe(0);
  });

  it('counts a remembered grok agent tab, of any host, as a holder for a grok terminal open, on that host and on this computer', () => {
    presentOnB();
    const session = '7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f';
    const there = grokOpenDeps(projectId, HOST_B, hostB);
    const here = grokOpenDeps(projectId, undefined, {});
    expect(there.remembered().some((t) => t.harness === 'grok' && t.sessionId === session)).toBe(false);
    agentRestorer.started({ projectId, agentId: 'agent-away-grok', hostId: HOST_B }, { harness: 'grok', root: '/srv/work', sessionId: session, title: 'Grok', resumed: false });
    for (const deps of [there, here]) {
      expect(deps.remembered()).toEqual(expect.arrayContaining([expect.objectContaining({ harness: 'grok', sessionId: session })]));
      // No native start of it is under way.
      expect(deps.starting(session)).toBe(false);
    }
    expect(h.localHelperAsked).toBe(0);
  });

  it("says whether grok is on that host, and never answers from this computer's", async () => {
    presentOnB();
    answer('/home/u/.grok/bin/grok');
    await expect(agentHostGrokAvailability(projectId, HOST_B)).resolves.toEqual({ available: true });
    answer('');
    await expect(agentHostGrokAvailability(projectId, HOST_B)).resolves.toMatchObject({ available: false, reason: expect.stringMatching(/not found/) });
    h.sessions.delete(terminalScopeId(projectId, HOST_B, 'local'));
    await expect(agentHostGrokAvailability(projectId, HOST_B)).resolves.toEqual({ available: false, reason: NOT_CONNECTED_THERE });
    expect(h.localHelperAsked).toBe(0);
  });

  it("takes the older Cursor agent a host's helper names apart: grok's only, for a terminal tab only", async () => {
    presentOnB();
    const legacy = (harnessPath: string): void => {
      answer('');
      hostB.answers = { 'agent-which': { path: harnessPath, legacyCursorAgent: '/home/u/.local/bin/agent', envPath: '/usr/bin' } };
    };
    legacy('');
    const deps = grokOpenDeps(projectId, HOST_B, hostB);
    await expect(deps.findExe()).resolves.toEqual({ exe: '/home/u/.local/bin/agent', path: '/usr/bin', legacyCursorAgent: true });
    await expect(agentHostGrokAvailability(projectId, HOST_B)).resolves.toEqual({
      available: true,
      terminalOnly: cursorAgentTerminalOnly(KEY_B),
    });
    // Another harness never takes it: no path is not found, whatever else the answer holds.
    const host = harnessHostFor(projectId, HOST_B, hostB)!;
    await expect(host.findExe('claude')).rejects.toThrow(/claude was not found on/);
    // A path beside it (a newer helper that found grok after all) is grok, with no legacy mark.
    legacy('/home/u/.grok/bin/grok');
    await expect(deps.findExe()).resolves.toEqual({ exe: '/home/u/.grok/bin/grok', path: '/usr/bin' });
    expect(h.localHelperAsked).toBe(0);
  });
});

describe('agent wiring: one writer between a native grok start and grok terminal tabs', () => {
  const SESSION = '5e0f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b';
  const OTHER = '6f1a2b3c-4d5e-4f6a-9b7c-8d9e0f1a2b3c';
  const priorMuxHome = process.env['COCKPIT_MUX_HOME'];
  let muxHome: string;
  let daemon: ReturnType<typeof fakeMuxSocketDaemon> | null;

  beforeEach(() => {
    // This computer's daemon is read too: a throwaway home, never the one of the environment the tests run in.
    muxHome = mkdtempSync(join(tmpdir(), 'apw-'));
    process.env['COCKPIT_MUX_HOME'] = muxHome;
    daemon = null;
    presentOnB();
    // host-b's helper lists no broker and cannot list grok's sessions: a start that gets past the terminal tabs
    // stops at grok's own list, so nothing is ever launched here.
    hostB.answers = { 'agent-list': { brokers: [] } };
    hostB.reply = (value) => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      stdout.end(JSON.stringify(value));
      stderr.end();
      return { stdin: new PassThrough(), stdout, stderr };
    };
  });
  afterEach(async () => {
    await daemon?.close();
    if (priorMuxHome === undefined) delete process.env['COCKPIT_MUX_HOME'];
    else process.env['COCKPIT_MUX_HOME'] = priorMuxHome;
    rmSync(muxHome, { recursive: true, force: true });
  });

  /** A native resume of the session on host-b, through the real manager and its real wiring. */
  const resume = (sessionId = SESSION): Promise<string> =>
    agentManager.start({ projectId, hostId: HOST_B, harness: 'grok', root: '/srv/work', title: 'Grok', resume: sessionId });
  const asked = (): Array<string | undefined> => hostB.opens.map((argv) => argv.find((a) => a.startsWith('agent-')));

  it('with no terminal tab on the session, the start gets past the terminal tabs (and stops at grok`s own list)', async () => {
    await expect(resume()).rejects.toThrow(GROK_SESSIONS_UNREADABLE);
    expect(asked()).toEqual(['agent-list', 'agent-threads']);
  });

  it("a terminal tab on the presence's host holds the session: refused before grok is asked anything", async () => {
    hostB.windows = [{ harness: 'grok', sessionId: SESSION }];
    await expect(resume()).rejects.toThrow(GROK_IN_TERMINAL);
    expect(asked()).toEqual(['agent-list']);
    // Another session's tab there holds nothing of this one.
    hostB.windows = [{ harness: 'grok', sessionId: OTHER }];
    await expect(resume()).rejects.toThrow(GROK_SESSIONS_UNREADABLE);
  });

  it("a terminal tab of this computer's daemon holds the session, in another project: refused", async () => {
    daemon = fakeMuxSocketDaemon();
    await daemon.listen(muxHome);
    daemon.put({
      projectId: 'some-other-project',
      key: 'h1',
      spec: new TextEncoder().encode(JSON.stringify({ v: 1, harness: 'grok', sessionId: SESSION, cwd: '/srv/work' })),
      exited: false,
      kind: 'terminal',
    });
    await expect(resume()).rejects.toThrow(GROK_IN_TERMINAL);
    expect(asked()).toEqual(['agent-list']);
    await expect(resume(OTHER)).rejects.toThrow(GROK_SESSIONS_UNREADABLE);
  });

  it('a grok terminal open of the session that is starting now (no pane yet) holds it: refused until that open ended', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'apw-cwd-')));
    try {
      const store = { load: loadSettings, save: saveSettings };
      await recordConsent(store, 'grok', dir, LOCAL_SCOPE);
      let release!: (err: Error) => void;
      const reading = new Promise<never>((_resolve, reject) => {
        release = reject;
      });
      /** An open whose holder check has not answered yet: its session is held from before that check. */
      const deps: GrokOpenDeps = {
        findExe: async () => ({ exe: '/opt/grok/bin/grok' }),
        newId: () => OTHER,
        terminals: () => reading,
        brokers: async () => [],
        listSessions: async () => [],
        remembered: () => [],
        starting: () => false,
      };
      const local = { kind: 'local', harnessTerminalSupport: async () => ({ open: true }) as never };
      const opening = guardHarnessSpec(local, { harness: 'grok', cwd: dir, resume: SESSION }, store, undefined, deps);
      opening.catch(() => undefined);
      await vi.waitFor(() => expect(grokTerminalStarting()).toEqual([SESSION]));
      await expect(resume()).rejects.toThrow(GROK_IN_TERMINAL);
      expect(asked()).toEqual(['agent-list']);
      release(new Error('the open ended'));
      await expect(opening).rejects.toThrow('the open ended');
      expect(grokTerminalStarting()).toEqual([]);
      await expect(resume()).rejects.toThrow(GROK_SESSIONS_UNREADABLE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a native start of the session that is under way is told to a grok terminal open, on that host and on this computer', async () => {
    let answer!: (panes: Array<{ harness: string; sessionId: string }>) => void;
    // The start waits on host-b's terminal tabs: it is under way, with nothing started yet.
    hostB.harnessWindowSessions = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    const there = grokOpenDeps(projectId, HOST_B, hostB);
    const here = grokOpenDeps(projectId, undefined, {});
    for (const deps of [there, here]) expect(deps.starting(SESSION)).toBe(false);
    const starting = resume();
    starting.catch(() => undefined);
    await vi.waitFor(() => expect(answer).toBeDefined());
    for (const deps of [there, here]) {
      expect(deps.starting(SESSION)).toBe(true);
      expect(deps.starting(OTHER)).toBe(false);
    }
    answer([]);
    await expect(starting).rejects.toThrow(GROK_SESSIONS_UNREADABLE);
    for (const deps of [there, here]) expect(deps.starting(SESSION)).toBe(false);
  });
});
