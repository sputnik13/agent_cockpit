/**
 * A panel location on another host, through the real `registerIpc` over a REAL SessionManager of fake providers, a
 * real location service and a real (in-memory) store (proposal T-CH7):
 * - `projects:set-panel-location` accepts a pin on a host other than the project folder's where the project owns a
 *   record, stores it with its host, and still refuses one the project owns no record for (`project-mismatch`);
 * - `watch:hold-panel-location` holds it through the project's presence on THAT host: the project folder's presence
 *   going down does not end it, that presence's own disconnect and close do, and it is held again once it is back;
 * - `nav:set` connects the host of such a pin in the background, tab or no tab, and never for a pin on the project
 *   folder's host.
 *
 * A panel location too broad to watch (same funnel, whatever record makes it the project's: a followed terminal's
 * folder, an agent's directory, a pin): held READ-ONLY, the provider is never asked for a watch of it (the probe
 * records every `subscribeWorktreeWatch` a provider gets), and the hold's answer says so.
 */
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Channels } from '@shared/ipc/channels';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (e: unknown, req?: unknown) => Promise<unknown>>(),
  settings: {},
  /** A project's folder when it is not `/repo/<id>`. */
  roots: {} as Record<string, string>,
  /** The project store's folders per host (`projectRootsOn`). */
  projectRoots: {} as Record<string, string[]>,
  /** Every directory a provider was asked to watch through `subscribeWorktreeWatch`, as `<kind>:<path>`. */
  asked: [] as string[],
  /** The home directory of the app's own host. */
  localHome: '/Users/u',
}));

vi.mock('electron', () => ({
  app: { getPath: () => '/nonexistent' },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
  Notification: { isSupported: () => false },
  ipcMain: {
    handle: (channel: string, fn: (e: unknown, req?: unknown) => Promise<unknown>) => {
      h.handlers.set(channel, fn);
    },
  },
}));
vi.mock('../providers', async () => {
  const { SessionManager } = await vi.importActual<typeof import('../providers/sessionManager')>('../providers/sessionManager');
  const { ProviderRegistry } = await vi.importActual<typeof import('../providers/registry')>('../providers/registry');
  const { FakeProvider } = await vi.importActual<typeof import('@shared/providers/fakeProvider')>('@shared/providers/fakeProvider');
  const registry = new ProviderRegistry();
  /** A provider that records every directory it is asked to watch. */
  class ProbeProvider extends FakeProvider {
    override subscribeWorktreeWatch(...args: Parameters<InstanceType<typeof FakeProvider>['subscribeWorktreeWatch']>) {
      h.asked.push(`${this.kind}:${args[0]}`);
      return super.subscribeWorktreeWatch(...args);
    }
  }
  for (const kind of ['local', 'remote'] as const) registry.register(kind, ({ projectId }) => new ProbeProvider(projectId, kind));
  const sessionManager = new SessionManager(registry, {
    loadSpec: (id) => ({ kind: 'local', rootPath: h.roots[id] ?? `/repo/${id}` }),
    persistActive: () => undefined,
    scopeSpec: (_p, hostId, directory) =>
      hostId === 'h-other' ? { kind: 'remote', user: 'me', host: 'other', port: 22, remotePath: directory } : null,
    projectRootsOn: (hostId) => h.projectRoots[hostId] ?? [],
    localHome: () => h.localHome,
  });
  return {
    sessionManager,
    callbackBroker: { onOpen: () => () => undefined },
    localCallbackEnvironment: () => () => undefined,
  };
});
vi.mock('../store/projects', () => ({
  addProject: () => undefined,
  getProject: (id: string) => ({ id, connection: { kind: 'local', rootPath: `/repo/${id}` } }),
  listProjects: () => [],
  removeProject: () => undefined,
  reorderProjects: () => undefined,
  setActiveProjectId: () => undefined,
  setProjectRunCommand: () => undefined,
  getActiveProjectId: () => null,
  touchProject: () => undefined,
  relabelRemoteProjects: () => undefined,
  updateProject: () => undefined,
}));
vi.mock('../config', () => ({
  onSettingsSaved: () => () => undefined,
  loadSettings: () => h.settings,
  saveSettings: () => h.settings,
}));
vi.mock('../fonts', () => ({ listSystemFonts: async () => [] }));

import { sessionManager } from '../providers';
import { LocationService, type OwnedLocation } from '../locations/service';
import { getProjectMetaOn } from '../store/projectMeta';
import { runMigrations } from '../store/sqlite';
import type { ConnectionSpec } from '../providers/types';
import { registerIpc } from './index';

const call = (channel: string, req?: unknown): Promise<unknown> => {
  const handler = h.handlers.get(channel);
  if (!handler) throw new Error(`no handler registered for ${channel}`);
  return Promise.resolve().then(() => handler({}, req));
};

const db = new Database(':memory:');
db.pragma('foreign_keys = ON');
runMigrations(db);
afterAll(() => db.close());

const HOME = { hostId: 'local', root: '/repo/p' };
// Three segments: a shallower directory on a host whose home is not known is held with no watch (see below).
const FAR = { hostId: 'h-other', root: '/work/code/p' };
const SCOPE = 'p\0h-other';

/** What the records name: the project's folder and one window of it on the other host. */
let owned: OwnedLocation[] = [];
const recorder = {
  listed: vi.fn(),
  closed: vi.fn(),
  created: vi.fn(),
  records: vi.fn((): Array<{ hostId: string; directory: string; closedAt: string | null }> => []),
};

registerIpc(
  () => ({ isDestroyed: () => false, webContents: { isDestroyed: () => false, send: () => undefined } }) as never,
  { close: () => undefined } as never,
  new LocationService({
    owned: () => owned,
    knownHostIds: () => ['local', 'h-other'],
    target: () => {
      throw new Error('no read in this suite');
    },
  }),
  {
    db: () => db,
    followTerminalCwd: () => false,
    homeOf: (spec: ConnectionSpec) => ({ hostId: 'local', root: spec.kind === 'local' ? spec.rootPath : spec.remotePath }),
  },
  recorder as never,
);

beforeEach(async () => {
  await sessionManager.closeAll();
  db.exec('DELETE FROM agent_cockpit_project_meta');
  h.roots = {};
  h.projectRoots = {};
  h.asked.length = 0;
  owned = [
    { projectId: 'p', ...HOME },
    { projectId: 'p', ...FAR },
  ];
  vi.clearAllMocks();
});

const pinFar = (): Promise<unknown> => call(Channels.projectsSetPanelLocation, { id: 'p', panel: { mode: 'pinned', ...FAR } });

describe('a panel location on another host (T-CH7)', () => {
  it('a pin on another host where the project owns a record is accepted and stored with its host', async () => {
    await expect(pinFar()).resolves.toEqual({ panel: { mode: 'pinned', ...FAR } });
    expect(getProjectMetaOn(db, 'p')!.panelLocation).toEqual({ mode: 'pinned', ...FAR });
  });

  it('a pin the project owns no record for is refused (project-mismatch) and nothing is stored', async () => {
    owned = [{ projectId: 'p', ...HOME }];
    await expect(pinFar()).rejects.toMatchObject({ reason: 'project-mismatch' });
    // Another project's record there does not make it this project's.
    owned = [{ projectId: 'p', ...HOME }, { projectId: 'q', ...FAR }];
    await expect(pinFar()).rejects.toMatchObject({ reason: 'project-mismatch' });
    expect(getProjectMetaOn(db, 'p')).toBeNull();
  });

  it('it is held through the presence on that host: the project folder going down keeps it, that presence going down ends it', async () => {
    await pinFar();
    await sessionManager.activate('p');
    await sessionManager.attach('p', 'h-other', FAR.root);
    await call(Channels.watchHoldPanelLocation, { projectId: 'p', location: FAR });
    expect(sessionManager.heldPanelLocation('p')).toEqual(FAR);
    expect(sessionManager.watchSubCount()).toBe(2); // the project folder and the pinned location

    await sessionManager.disconnect('p'); // the project folder's host goes down
    expect(sessionManager.heldPanelLocation('p')).toEqual(FAR);
    expect(sessionManager.watchSubCount()).toBe(1);

    await sessionManager.disconnect(SCOPE); // the pinned location's host goes down
    expect(sessionManager.heldPanelLocation('p')).toBeUndefined();
    expect(sessionManager.watchSubCount()).toBe(0);

    // Back: the renderer sends the hold again on that presence's connect edge, and main holds it again.
    await sessionManager.attach('p', 'h-other', FAR.root);
    await call(Channels.watchHoldPanelLocation, { projectId: 'p', location: FAR });
    expect(sessionManager.heldPanelLocation('p')).toEqual(FAR);
    expect(sessionManager.watchSubCount()).toBe(1);

    await sessionManager.close(SCOPE); // eviction (no status edge reaches the manager)
    expect(sessionManager.heldPanelLocation('p')).toBeUndefined();
    await vi.waitFor(() => expect(sessionManager.watchSubCount()).toBe(0));
  });

  it('nothing is held while the project has no connected presence on that host, and the pin stays stored', async () => {
    await pinFar();
    await sessionManager.activate('p');
    await call(Channels.watchHoldPanelLocation, { projectId: 'p', location: FAR });
    expect(sessionManager.heldPanelLocation('p')).toBeUndefined();
    expect(sessionManager.watchSubCount()).toBe(1);
    expect(getProjectMetaOn(db, 'p')!.panelLocation).toEqual({ mode: 'pinned', ...FAR });
  });

  it('a hold for a location the project owns no record for is refused before anything is held', async () => {
    await sessionManager.activate('p');
    await sessionManager.attach('p', 'h-other', FAR.root);
    await expect(
      call(Channels.watchHoldPanelLocation, { projectId: 'p', location: { hostId: 'h-other', root: '/not/mine' } }),
    ).rejects.toMatchObject({ reason: 'unknown-location' });
    expect(sessionManager.heldPanelLocation('p')).toBeUndefined();
  });

  it('nav:set connects the host of a pin on another host with no tab there, and only that', async () => {
    const attach = vi.spyOn(sessionManager, 'attach');
    try {
      await call(Channels.navSet, { projectId: 'p' });
      expect(attach).not.toHaveBeenCalled(); // nothing stored: the default panel location

      await pinFar();
      await call(Channels.navSet, { projectId: 'p' });
      expect(attach.mock.calls).toEqual([['p', 'h-other', FAR.root]]);
      await vi.waitFor(() => expect(sessionManager.get(SCOPE)?.status().state).toBe('connected'));

      // A terminal record on that host already connects it: once, with the record's folder.
      attach.mockClear();
      recorder.records.mockReturnValue([{ hostId: 'h-other', directory: '/work/tab', closedAt: null }]);
      await call(Channels.navSet, { projectId: 'p' });
      expect(attach.mock.calls).toEqual([['p', 'h-other', '/work/tab']]);

      // A pin on the project folder's host, and following, connect no other host.
      attach.mockClear();
      recorder.records.mockReturnValue([]);
      owned.push({ projectId: 'p', hostId: 'local', root: '/elsewhere' });
      await call(Channels.projectsSetPanelLocation, { id: 'p', panel: { mode: 'pinned', hostId: 'local', root: '/elsewhere' } });
      await call(Channels.navSet, { projectId: 'p' });
      await call(Channels.projectsSetPanelLocation, { id: 'p', panel: { mode: 'follow' } });
      await call(Channels.navSet, { projectId: 'p' });
      expect(attach).not.toHaveBeenCalled();
    } finally {
      recorder.records.mockReturnValue([]);
      attach.mockRestore();
    }
  });
});

describe('a panel location too broad to watch is held read-only', () => {
  const local = (root: string) => ({ hostId: 'local', root });
  const far = (root: string) => ({ hostId: 'h-other', root });
  /** Make `location` one of the project's (as a window record, a terminal folder or a pin would) and hold it. */
  const hold = async (location: { hostId: string; root: string }, projectId = 'p'): Promise<unknown> => {
    owned.push({ projectId, ...location });
    return call(Channels.watchHoldPanelLocation, { projectId, location });
  };
  const up = async (): Promise<void> => {
    await sessionManager.activate('p');
    await sessionManager.attach('p', 'h-other', FAR.root);
  };

  it('the filesystem root is held with no watch, and the answer says so', async () => {
    await up();
    await expect(hold(local('/'))).resolves.toEqual({ ok: true, unwatched: true });
    expect(sessionManager.heldPanelLocation('p')).toEqual(local('/'));
    expect(sessionManager.panelLocationUnwatched('p')).toBe(true);
    expect(h.asked).toEqual([]);
    expect(sessionManager.watchSubCount()).toBe(1); // the project folder's own, nothing else
  });

  it("the home directory of the app's own host is held with no watch", async () => {
    await up();
    await expect(hold(local('/Users/u'))).resolves.toEqual({ ok: true, unwatched: true });
    expect(h.asked).toEqual([]);
    expect(sessionManager.watchSubCount()).toBe(1);
    // A directory inside it is an ordinary one.
    await expect(hold(local('/Users/u/notes'))).resolves.toEqual({ ok: true, unwatched: false });
    expect(h.asked).toEqual(['local:/Users/u/notes']);
  });

  it('an ancestor of the project folder is held with no watch', async () => {
    await up();
    await expect(hold(local('/repo'))).resolves.toEqual({ ok: true, unwatched: true });
    expect(sessionManager.heldPanelLocation('p')).toEqual(local('/repo'));
    expect(h.asked).toEqual([]);
    expect(sessionManager.watchSubCount()).toBe(1);
  });

  it("an ancestor of ANOTHER project's folder on that host is held with no watch; without that project it is watched", async () => {
    await up();
    h.projectRoots = { local: ['/srv/other/q'], 'h-other': ['/data/team/x/q'] };
    await expect(hold(local('/srv/other'))).resolves.toEqual({ ok: true, unwatched: true });
    await expect(hold(far('/data/team/x'))).resolves.toEqual({ ok: true, unwatched: true });
    expect(h.asked).toEqual([]);
    // A project on one host says nothing about the same path on another.
    h.projectRoots = { 'h-other': ['/srv/other/q'], local: ['/data/team/x/q'] };
    await expect(hold(local('/srv/other'))).resolves.toEqual({ ok: true, unwatched: false });
    await expect(hold(far('/data/team/x'))).resolves.toEqual({ ok: true, unwatched: false });
    expect(h.asked).toEqual(['local:/srv/other', 'remote:/data/team/x']);
  });

  it("a project folder on one host (the asking project's, another connected project's) says nothing about that path on another host", async () => {
    h.roots = { p: '/a/b/c/p', q: '/x/y/z/q' };
    await up();
    await sessionManager.activate('q'); // its folder is a held home on this computer
    await expect(hold(far('/a/b/c'))).resolves.toEqual({ ok: true, unwatched: false });
    await expect(hold(far('/x/y/z'))).resolves.toEqual({ ok: true, unwatched: false });
    expect(h.asked).toEqual(['remote:/a/b/c', 'remote:/x/y/z']);
    // On this computer, where those folders are, the same paths contain a project.
    await expect(hold(local('/a/b/c'))).resolves.toEqual({ ok: true, unwatched: true });
    await expect(hold(local('/x/y/z'))).resolves.toEqual({ ok: true, unwatched: true });
    expect(h.asked).toHaveLength(2);
  });

  it('an ordinary directory is watched as before: inside the project folder, beside it, anywhere else', async () => {
    await up();
    for (const root of ['/repo/p/sub', '/repo/p-worktree', '/elsewhere/x', '/data']) {
      h.asked.length = 0;
      await expect(hold(local(root)), root).resolves.toEqual({ ok: true, unwatched: false });
      expect(h.asked, root).toEqual([`local:${root}`]);
      expect(sessionManager.panelLocationUnwatched('p'), root).toBe(false);
      expect(sessionManager.watchSubCount(), root).toBe(2);
    }
  });

  it('on a host whose home directory is not known, a directory of fewer than three segments is held with no watch', async () => {
    await up();
    for (const root of ['/', '/home', '/home/u', '/Users/u', '/srv/app']) {
      await expect(hold(far(root)), root).resolves.toEqual({ ok: true, unwatched: true });
      expect(sessionManager.heldPanelLocation('p'), root).toEqual(far(root));
    }
    expect(h.asked).toEqual([]);
    expect(sessionManager.watchSubCount()).toBe(1);
    // Three segments are watched there, and the rule is that host's only: two segments on this computer are watched.
    await expect(hold(far('/home/u/src'))).resolves.toEqual({ ok: true, unwatched: false });
    await expect(hold(local('/srv/app'))).resolves.toEqual({ ok: true, unwatched: false });
    expect(h.asked).toEqual(['remote:/home/u/src', 'local:/srv/app']);
  });

  it('a pin on such a directory is stored and shown like any other, and held with no watch', async () => {
    await up();
    owned.push({ projectId: 'p', ...local('/') });
    await expect(
      call(Channels.projectsSetPanelLocation, { id: 'p', panel: { mode: 'pinned', ...local('/') } }),
    ).resolves.toEqual({ panel: { mode: 'pinned', ...local('/') } });
    await expect(call(Channels.watchHoldPanelLocation, { projectId: 'p', location: local('/') })).resolves.toEqual({
      ok: true,
      unwatched: true,
    });
    expect(h.asked).toEqual([]);
  });

  it("a session's own folder is watched whatever it is (the home directory, an ancestor of another project)", async () => {
    h.roots = { wide: '/Users/u', mono: '/repo' };
    h.projectRoots = { local: ['/Users/u', '/repo', '/repo/p'] };
    await sessionManager.activate('wide');
    await sessionManager.activate('mono');
    expect(sessionManager.watchSubCount()).toBe(2);
    expect(sessionManager.locationManager().primaryIsFull(local('/Users/u'))).toBe(true);
    expect(sessionManager.locationManager().primaryIsFull(local('/repo'))).toBe(true);
  });

  it("a too-broad location that is a connected project's own folder: no watch of the panel's, and the panel hears that project's", async () => {
    h.roots = { mono: '/repo' };
    await up();
    await expect(hold(local('/repo'))).resolves.toEqual({ ok: true, unwatched: true });
    expect(sessionManager.locationManager().primaryIsFull(local('/repo'))).toBeNull(); // nothing watches it yet
    await sessionManager.activate('mono');
    expect(sessionManager.locationManager().primaryIsFull(local('/repo'))).toBe(true);
    expect(sessionManager.locationManager().holdersOf(local('/repo'))).toEqual(['panel:p', 'session:mono']);
    // That project leaves: the panel's hold stays, with no watch of its own.
    await sessionManager.disconnect('mono');
    expect(sessionManager.heldPanelLocation('p')).toEqual(local('/repo'));
    expect(sessionManager.locationManager().primaryIsFull(local('/repo'))).toBeNull();
    expect(h.asked).toEqual([]);
  });

  it('the floor is asked again on every hold: a project added under a watched directory ends its watch, and the reverse', async () => {
    await up();
    await expect(hold(local('/srv/other'))).resolves.toEqual({ ok: true, unwatched: false });
    expect(sessionManager.watchSubCount()).toBe(2);
    h.projectRoots = { local: ['/srv/other/q'] };
    await expect(call(Channels.watchHoldPanelLocation, { projectId: 'p', location: local('/srv/other') })).resolves.toEqual({
      ok: true,
      unwatched: true,
    });
    expect(sessionManager.heldPanelLocation('p')).toEqual(local('/srv/other')); // still held: one reference
    expect(sessionManager.locationManager().holdersOf(local('/srv/other'))).toEqual(['panel:p']);
    await vi.waitFor(() => expect(sessionManager.watchSubCount()).toBe(1));
    h.projectRoots = {};
    await expect(call(Channels.watchHoldPanelLocation, { projectId: 'p', location: local('/srv/other') })).resolves.toEqual({
      ok: true,
      unwatched: false,
    });
    await vi.waitFor(() => expect(sessionManager.watchSubCount()).toBe(2));
    expect(sessionManager.locationManager().holdersOf(local('/srv/other'))).toEqual(['panel:p']);
  });

  it('a read-only hold ends on the same edges as a watched one, and a selected worktree outside it is still watched', async () => {
    await up();
    await hold(far('/home/u'));
    owned.push({ projectId: 'p', ...far('/home/u') });
    await call(Channels.watchSetActiveWorktree, { location: far('/home/u'), worktreePath: '/srv/trees/wt' });
    expect(h.asked).toEqual(['remote:/srv/trees/wt']); // the selection's own watch, never the directory's
    expect(sessionManager.worktreeWatchSubCount()).toBe(1);
    await sessionManager.disconnect(SCOPE);
    expect(sessionManager.heldPanelLocation('p')).toBeUndefined();
    expect(sessionManager.panelLocationUnwatched('p')).toBe(false);
    expect(sessionManager.worktreeWatchSubCount()).toBe(0);
  });
});

describe('production wiring of the floor', () => {
  it("the app's session manager is given every project's folder on a host from the project store", () => {
    // `../providers` builds the real manager at import (Electron and the store behind it), so this is read, not run.
    const source = readFileSync(join(__dirname, '..', 'providers', 'index.ts'), 'utf8');
    expect(source).toContain('projectRootsOn: (hostId) => projectRootsOnHost(listProjects(), homeLocationOfSpec, hostId)');
    // The home directory is the real one: nothing overrides it.
    expect(source).not.toContain('localHome');
  });
});
