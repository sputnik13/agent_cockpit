/**
 * Location-addressed IPC (step 4, P4.2), through the real `registerIpc`: a read naming `{hostId, root}` is served by
 * the location service and never by a project's provider; a location no record owns, on another host, or not the
 * named project's is refused before anything reads; `watch:set-active-worktree` accepts a location; `evt:watch`
 * carries the batch's location. A request without a location still goes to the project's provider (1:1 unchanged).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Channels } from '@shared/ipc/channels';
import type { Location } from '@shared/hostProject/keys';
import { LocationService } from '../locations/service';
import { HostNotConnectedError } from '../locations/errors';

const h = vi.hoisted(() => {
  const state = {
    handlers: new Map<string, (e: unknown, req?: unknown) => Promise<unknown>>(),
    settings: { deterministicSessionNames: false, tmuxPauseMode: false },
    saved: [] as unknown[],
    sessions: new Map<string, unknown>(),
    watchListener: null as null | ((...args: unknown[]) => void),
    projectSelections: [] as Array<[string, string | null]>,
    locationSelections: [] as Array<[unknown, string | null]>,
    live: new Set<string>(),
    sent: [] as Array<[string, unknown]>,
    locations: null as unknown,
    panelHolds: [] as Array<[string, unknown]>,
    saveDialog: null as null | (() => Promise<{ canceled: boolean; filePath?: string }>),
    notesCreated: [] as unknown[],
    /** What the notes store lists; a test points it at a real in-memory db. */
    listNotes: (() => []) as (projectId: string, filter?: unknown) => unknown[],
  };
  state.locations = {
    isLive: (l: { hostId: string; root: string }) => state.live.has(`${l.hostId} ${l.root}`),
    setActiveWorktree: (l: unknown, p: string | null) => {
      state.locationSelections.push([l, p]);
      return Promise.resolve();
    },
  };
  class RemoteProvider {}
  return { ...state, RemoteProvider };
});

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {
    showSaveDialog: (...args: unknown[]) => {
      const fn = h.saveDialog;
      void args;
      return fn ? fn() : Promise.resolve({ canceled: true });
    },
  },
  ipcMain: {
    handle: (channel: string, fn: (e: unknown, req?: unknown) => Promise<unknown>) => {
      h.handlers.set(channel, fn);
    },
  },
}));
vi.mock('../providers', () => ({
  sessionManager: {
    setStatusListener: () => undefined,
    setWatchListener: (fn: (...args: unknown[]) => void) => {
      h.watchListener = fn;
    },
    locationManager: () => h.locations,
    setActiveWorktree: (projectId: string, path: string | null) => {
      h.projectSelections.push([projectId, path]);
      return Promise.resolve();
    },
    holdPanelLocation: (projectId: string, location: unknown) => {
      h.panelHolds.push([projectId, location]);
      return Promise.resolve();
    },
    onEviction: () => () => undefined,
    get: (id: string) => h.sessions.get(id),
    getActive: () => undefined,
    callbackReady: () => Promise.resolve(),
    touch: () => undefined,
  },
  // registerIpc forwards the broker's classified opens to the renderer; this suite
  // never emits one.
  callbackBroker: { onOpen: () => () => undefined },
  // A distinct source per call, tagged with the project it was built for.
  localCallbackEnvironment: (projectId: string) => Object.assign(() => undefined, { projectId }),
}));
vi.mock('../providers/local/controlManager', () => ({ createLocalControlManager: () => ({}) }));
vi.mock('../providers/remote', () => ({ RemoteProvider: h.RemoteProvider }));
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
vi.mock('../store/notes', async () => ({
  // The real `*On` functions and the export (the note-location store reads notes through `getNoteOn`).
  ...(await vi.importActual<typeof import('../store/notes')>('../store/notes')),
  createNote: (input: unknown) => {
    h.notesCreated.push(input);
    return { id: 1 };
  },
  deleteNote: () => undefined,
  listNotes: (projectId: string, filter?: unknown) => h.listNotes(projectId, filter),
  updateNote: () => undefined,
}));
vi.mock('../config', () => ({
  onSettingsSaved: () => () => undefined,
  loadSettings: () => h.settings,
  saveSettings: (patch: unknown) => {
    h.saved.push(patch);
    return h.settings;
  },
}));
vi.mock('../fonts', () => ({ listSystemFonts: async () => [] }));
vi.mock('../sessions', () => ({
  killCockpitSession: () => undefined,
  killDetachedCockpitSessions: () => undefined,
  listCockpitSessions: () => [],
}));

import Database from 'better-sqlite3';
import { runMigrations } from '../store/sqlite';
import { createNoteOn, listNotesOn } from '../store/notes';
import { setNoteLocationOn } from '../store/noteLocations';
import { locationKey } from '@shared/hostProject/keys';
import { registerIpc } from './index';

const call = (channel: string, req?: unknown): Promise<unknown> => {
  const handler = h.handlers.get(channel);
  if (!handler) throw new Error(`no handler registered for ${channel}`);
  return handler({}, req);
};

/** A read surface that records each read with the location it was built for. */
function recordingReads(tag: string, log: string[]) {
  return {
    readFile: async (path: string) => {
      log.push(`${tag}:readFile:${path}`);
      return { content: tag, truncated: false, isBinary: false, sizeBytes: 1 };
    },
    getDiffBundle: async (_wt: string, filePath: string) => {
      log.push(`${tag}:bundle:${filePath}`);
      return { patch: tag, newContent: null, oldContent: null };
    },
    listWorktrees: async () => {
      log.push(`${tag}:listWorktrees`);
      return [];
    },
    exportFile: async (path: string, dest: string) => {
      log.push(`${tag}:export:${path}->${dest}`);
    },
  };
}

const reads: string[] = [];
const down = new Set<string>();
/** Remote hosts with a connected project lending its SFTP (byte-exact reads), and the targets resolved so far. */
const sftpUp = new Set<string>();
let targets = 0;

beforeEach(() => {
  h.handlers.clear();
  h.sessions.clear();
  h.projectSelections.length = 0;
  h.locationSelections.length = 0;
  h.live.clear();
  h.sent.length = 0;
  h.panelHolds.length = 0;
  h.notesCreated.length = 0;
  h.listNotes = () => [];
  reads.length = 0;
  down.clear();
  sftpUp.clear();
  targets = 0;
  h.saveDialog = null;
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  h.sessions.set('A', { projectId: 'A', kind: 'local', ...recordingReads('provider-A', reads) });
  const service = new LocationService({
    owned: () => [
      { projectId: 'A', hostId: 'local', root: '/repo/A' },
      { projectId: 'B', hostId: 'h-1', root: '/srv/B' },
    ],
    knownHostIds: () => ['local', 'h-1', 'h-2'],
    target: (location: Location) => {
      if (down.has(location.hostId)) throw new HostNotConnectedError(location.hostId);
      targets += 1;
      return {
        location,
        reads: recordingReads(`loc-${location.hostId}${location.root}#${targets}`, reads) as never,
        byteExact: location.hostId === 'local' || sftpUp.has(location.hostId),
      };
    },
  });
  const win = {
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, send: (channel: string, payload: unknown) => h.sent.push([channel, payload]) },
  };
  registerIpc(() => win as never, { open: () => undefined, take: () => null }, service);
});

describe('location-addressed reads', () => {
  it('a read naming a location is served by that location, never a provider', async () => {
    const res = (await call(Channels.providerReadFile, { path: 'f.ts', location: { hostId: 'local', root: '/repo/A/' } })) as {
      file: { content: string };
    };
    expect(res.file.content).toBe('loc-local/repo/A#1');
    expect(reads).toEqual(['loc-local/repo/A#1:readFile:f.ts']);
  });

  it('a read naming only a project is unchanged: its provider serves it', async () => {
    await call(Channels.providerReadFile, { path: 'f.ts', projectId: 'A' });
    await call(Channels.providerListWorktrees, { projectId: 'A' });
    expect(reads).toEqual(['provider-A:readFile:f.ts', 'provider-A:listWorktrees']);
  });

  it('refuses a location on another host, an unknown one, and one that is not the named project\'s; nothing reads', async () => {
    await expect(call(Channels.providerReadFile, { path: 'f', location: { hostId: 'h-2', root: '/srv/B' } })).rejects.toMatchObject({
      kind: 'location-refused',
      reason: 'host-mismatch',
    });
    await expect(call(Channels.providerReadFile, { path: 'f', location: { hostId: 'h-9', root: '/x' } })).rejects.toMatchObject({
      reason: 'unknown-host',
    });
    await expect(
      call(Channels.providerReadFile, { path: 'f', projectId: 'A', location: { hostId: 'h-1', root: '/srv/B' } }),
    ).rejects.toMatchObject({ reason: 'project-mismatch' });
    expect(reads).toEqual([]);
  });

  it('a location whose host is not connected fails typed (no connect)', async () => {
    down.add('h-1');
    await expect(call(Channels.providerListWorktrees, { location: { hostId: 'h-1', root: '/srv/B' } })).rejects.toMatchObject({
      kind: 'host-not-connected',
    });
  });

  it('caches a location-addressed diff bundle only while the location is live', async () => {
    const req = { worktreePath: '', filePath: 'x.ts', location: { hostId: 'local', root: '/repo/A' } };
    await call(Channels.providerGetDiffBundle, req);
    await call(Channels.providerGetDiffBundle, req);
    expect(reads.filter((r) => r.includes('bundle'))).toHaveLength(2);
    h.live.add('local /repo/A');
    await call(Channels.providerGetDiffBundle, req);
    await call(Channels.providerGetDiffBundle, req);
    expect(reads.filter((r) => r.includes('bundle'))).toHaveLength(3);
  });

  it('a download from a remote location resolves the location again after the dialog (the lender may be gone)', async () => {
    const loc = { hostId: 'h-1', root: '/srv/B' };
    sftpUp.add('h-1');
    // The project lending its SFTP disconnects while the dialog is open, and none is left: a typed error, nothing written.
    h.saveDialog = async () => {
      sftpUp.delete('h-1');
      return { canceled: false, filePath: '/dl/a.bin' };
    };
    await expect(call(Channels.filesSaveAs, { path: 'a.bin', location: loc })).rejects.toMatchObject({
      kind: 'location-read-unsupported',
      message: expect.stringMatching(/no connected project on its host/),
    });
    expect(reads.filter((r) => r.includes(':export:'))).toEqual([]);
    // Another connected project still lends one: the write goes through the location as resolved AFTER the dialog.
    sftpUp.add('h-1');
    h.saveDialog = async () => ({ canceled: false, filePath: '/dl/b.bin' });
    await expect(call(Channels.filesSaveAs, { path: 'a.bin', location: loc })).resolves.toEqual({ savedPath: '/dl/b.bin' });
    const exports = reads.filter((r) => r.includes(':export:'));
    expect(exports).toHaveLength(1);
    expect(exports[0]).toMatch(/^loc-h-1\/srv\/B#4:export:a\.bin->\/dl\/b\.bin$/);
  });

  it('refuses a download from a remote location before any dialog', async () => {
    await expect(
      call(Channels.filesSaveAs, { path: 'a.bin', location: { hostId: 'h-1', root: '/srv/B' } }),
    ).rejects.toMatchObject({ kind: 'location-read-unsupported' });
  });
});

describe('watch by location', () => {
  it('watch:set-active-worktree with a location selects that location; with a project, the project (as before)', async () => {
    await call(Channels.watchSetActiveWorktree, { location: { hostId: 'local', root: '/repo/A' }, worktreePath: '/wt' });
    await call(Channels.watchSetActiveWorktree, { projectId: 'A', worktreePath: null });
    expect(h.locationSelections).toEqual([[{ hostId: 'local', root: '/repo/A' }, '/wt']]);
    expect(h.projectSelections).toEqual([['A', null]]);
  });

  it('a refused location selects nothing', async () => {
    await expect(
      call(Channels.watchSetActiveWorktree, { location: { hostId: 'h-2', root: '/repo/A' }, worktreePath: '/wt' }),
    ).rejects.toMatchObject({ reason: 'host-mismatch' });
    expect(h.locationSelections).toEqual([]);
  });

  it('evt:watch carries the location of the batch; a batch without one is sent as before', () => {
    const event = { token: 't', paths: ['a.ts'], at: 'x' };
    h.watchListener!('A', event, undefined, { hostId: 'local', root: '/repo/A' });
    h.watchListener!('B', event, '/wt');
    expect(h.sent.filter(([c]) => c === Channels.evtWatch).map(([, p]) => p)).toEqual([
      { projectId: 'A', hostId: 'local', root: '/repo/A', worktreePath: undefined, event },
      { projectId: 'B', worktreePath: '/wt', event },
    ]);
  });
});

describe('panel location hold and notes by location (P4.3)', () => {
  it('watch:hold-panel-location resolves the project\'s own location and hands it to the session; null releases', async () => {
    await call(Channels.watchHoldPanelLocation, { projectId: 'A', location: { hostId: 'local', root: '/repo/A/' } });
    await call(Channels.watchHoldPanelLocation, { projectId: 'A', location: null });
    expect(h.panelHolds).toEqual([
      ['A', { hostId: 'local', root: '/repo/A' }],
      ['A', null],
    ]);
  });

  it('a location that is not the project\'s holds nothing', async () => {
    await expect(
      call(Channels.watchHoldPanelLocation, { projectId: 'A', location: { hostId: 'h-1', root: '/srv/B' } }),
    ).rejects.toMatchObject({ reason: 'project-mismatch' });
    expect(h.panelHolds).toEqual([]);
  });

  it('a note naming a location that is not the project\'s is refused before anything is written', async () => {
    await expect(
      (async () => call(Channels.notesCreate, {
        projectId: 'A',
        targetKind: 'file',
        targetId: 'f',
        body: 'b',
        location: { hostId: 'h-1', root: '/srv/B' },
      }))(),
    ).rejects.toMatchObject({ reason: 'project-mismatch' });
    expect(h.notesCreated).toEqual([]);
  });
});

describe('notes:list and notes:export by location (P4.3)', () => {
  /** Register again with panel deps over a real in-memory db: A's home is /repo/A, and A has a window at /agent-dir. */
  function withNotesDb(): { db: Database.Database; ids: { home: number; away: number; awayLine: number } } {
    const db = new Database(':memory:');
    runMigrations(db);
    const home = createNoteOn(db, { projectId: 'A', targetKind: 'file', targetId: 'src/a.ts', body: 'at home', line: 3 });
    const away = createNoteOn(db, { projectId: 'A', targetKind: 'file', targetId: 'src/a.ts', body: 'away', line: 3 });
    const awayLine = createNoteOn(db, { projectId: 'A', targetKind: 'file', targetId: 'src/b.ts', body: 'b away', line: 1 });
    setNoteLocationOn(db, away.id, locationKey('local', '/agent-dir'));
    setNoteLocationOn(db, awayLine.id, locationKey('local', '/agent-dir'));
    h.listNotes = (projectId, filter) => listNotesOn(db, projectId, filter as never);
    const service = new LocationService({
      owned: () => [
        { projectId: 'A', hostId: 'local', root: '/repo/A' },
        { projectId: 'A', hostId: 'local', root: '/agent-dir' },
      ],
      knownHostIds: () => ['local'],
      target: (location: Location) => ({ location, reads: recordingReads('x', reads) as never, byteExact: true }),
    });
    registerIpc(() => null as never, { open: () => undefined, take: () => null }, service, {
      db: () => db,
      followTerminalCwd: () => false,
      homeOf: (spec) => ({ hostId: 'local', root: (spec as { rootPath: string }).rootPath }),
    });
    return { db, ids: { home: home.id, away: away.id, awayLine: awayLine.id } };
  }

  it('a location lists only the notes taken there; the home lists those with no location; each away note says where', async () => {
    const { ids } = withNotesDb();
    type Listed = { notes: Array<{ id: number; location?: { hostId: string; root: string } }> };
    const away = (await call(Channels.notesList, { projectId: 'A', location: { hostId: 'local', root: '/agent-dir/' } })) as Listed;
    expect(away.notes.map((n) => n.id)).toEqual([ids.away, ids.awayLine]);
    expect(away.notes.every((n) => n.location?.root === '/agent-dir')).toBe(true);
    const home = (await call(Channels.notesList, { projectId: 'A', location: { hostId: 'local', root: '/repo/A' } })) as Listed;
    expect(home.notes.map((n) => n.id)).toEqual([ids.home]);
    expect(home.notes[0]!.location).toBeUndefined();
    // With a target filter too: only that file's notes at that location.
    const one = (await call(Channels.notesList, {
      projectId: 'A',
      targetKind: 'file',
      targetId: 'src/a.ts',
      location: { hostId: 'local', root: '/agent-dir' },
    })) as Listed;
    expect(one.notes.map((n) => n.id)).toEqual([ids.away]);
    // No location: every note of the project, each away one with its location.
    const all = (await call(Channels.notesList, { projectId: 'A' })) as Listed;
    expect(all.notes.map((n) => [n.id, n.location?.root ?? null])).toEqual([
      [ids.home, null],
      [ids.away, '/agent-dir'],
      [ids.awayLine, '/agent-dir'],
    ]);
  });

  it('a location with no notes of the project lists nothing (never another location\'s or project\'s notes)', async () => {
    withNotesDb();
    // A listing is not refused for a location no longer owned (its window closed): it lists only notes recorded there.
    expect(await call(Channels.notesList, { projectId: 'A', location: { hostId: 'local', root: '/elsewhere' } })).toEqual({ notes: [] });
    expect(await call(Channels.notesList, { projectId: 'B', location: { hostId: 'local', root: '/agent-dir' } })).toEqual({ notes: [] });
  });

  it('the Markdown export names the directory of a note taken away from the home', async () => {
    withNotesDb();
    const { markdown } = (await call(Channels.notesExport, { projectId: 'A' })) as { markdown: string };
    expect(markdown).toContain('## file: src/a.ts:3\n');
    expect(markdown).toContain('## file: src/a.ts:3 (in /agent-dir)\n');
    expect(markdown).toContain('## file: src/b.ts:1 (in /agent-dir)\n');
  });
});
