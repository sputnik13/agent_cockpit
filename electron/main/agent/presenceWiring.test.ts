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
 * - the tool level of a Pi terminal view is read from the tabs of the host the terminal runs on.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  /** A stand-in for the remote provider of a presence: it records what is asked of its host and starts nothing. */
  class RemoteProvider {
    readonly opens: string[][] = [];
    readonly resolved: string[] = [];
    constructor(
      readonly key: string,
      readonly dirs: ReadonlySet<string>,
    ) {}
    agentBrokerSpawn(): { remote: boolean; open: (argv: readonly string[]) => Promise<never> } {
      return {
        remote: true,
        open: async (argv) => {
          this.opens.push([...argv]);
          throw new Error(`asked the helper of ${this.key}`);
        },
      };
    }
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
import { loadSettings, saveSettings } from '../config';
import { LOCAL_SCOPE, recordConsent } from './consent';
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
