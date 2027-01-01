// @vitest-environment node
/**
 * A delete with "Keep windows" through the PRODUCTION deps (`createWindowMoveDeps`) over the REAL `TerminalRecorder`
 * and a real migrated SQLite store: the project's home mux windows are recorded so they are listed as orphans, and a
 * record that cannot be written (a store error, or a remote directory an older build stored as a relative path)
 * refuses the delete and removes nothing. A fake recording seam would hide that the recorder's post-move path only
 * logs a failure (it once did: the delete went ahead with the windows unrecorded).
 */
import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionSpec, MuxTopologySnapshot } from '../providers/types';

const h = vi.hoisted(() => ({
  db: null as unknown as import('better-sqlite3').Database,
  spec: null as ConnectionSpec | null,
  home: null as { hostId: string; root: string } | null,
  /** When set, the home location resolves only this many more times (then null). */
  homeReads: null as number | null,
  calls: [] as string[],
  named: [] as Array<{ id: string }>,
}));

vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent' }, ipcMain: { handle: () => undefined } }));
vi.mock('../logger', () => ({ logger: { warn: () => undefined, info: () => undefined, error: () => undefined } }));
vi.mock('../store/sqlite', async () => {
  const actual = await vi.importActual<typeof import('../store/sqlite')>('../store/sqlite');
  return { ...actual, getDb: () => h.db };
});
vi.mock('../store/projects', async () => {
  const actual = await vi.importActual<typeof import('../store/projects')>('../store/projects');
  return {
    ...actual,
    getProject: (id: string) => (id === 'p' && h.spec ? { id, label: 'p', connection: h.spec } : null),
    removeProject: (id: string) => void h.calls.push(`removeProject ${id}`),
  };
});
vi.mock('../agent', () => ({
  agentManager: { moveView: () => undefined },
  agentPanes: { close: async () => undefined, reconcile: async () => undefined },
  agentWindows: { list: () => [], get: () => null, move: () => undefined },
  namedAgentWindowInfos: () => h.named,
  attentionLedger: { removeProject: (id: string) => void h.calls.push(`attention ${id}`) },
  forgetOrphanAgentTab: () => true,
  moveAgentTab: () => true,
  consentScopeOf: () => ({}),
}));
vi.mock('../agent/muxPanes', () => ({ destroyMuxWindowChecked: async () => undefined }));
vi.mock('../agent/consent', () => ({ consentedRoot: async () => '/x', LOCAL_SCOPE: { resolve: async (d: string) => d } }));
vi.mock('../config', () => ({ loadSettings: () => ({}), saveSettings: () => undefined }));
vi.mock('../providers/remote', () => ({ RemoteProvider: class {} }));

const pane = (key: string) => ({
  sessionId: 's1',
  paneId: `pane-${key}`,
  key,
  exited: false,
  cols: 80,
  rows: 24,
  actualCols: 80,
  actualRows: 24,
  kind: 'terminal' as const,
  hostRef: null,
});
const topology = (keys: string[]): MuxTopologySnapshot => ({
  epoch: 'e1',
  revision: 1,
  sessions: [
    {
      sessionId: 's1',
      windowOrder: keys.map((k) => `w-${k}`),
      activeWindowId: null,
      windows: keys.map((k) => ({ windowId: `w-${k}`, panes: [pane(k)], activePaneId: null, zoomedPaneId: null, layout: null })),
    },
  ],
});

vi.mock('../providers', () => ({
  sessionManager: {
    homeLocationOf: () => {
      if (h.homeReads === null) return h.home;
      if (h.homeReads <= 0) return null;
      h.homeReads -= 1;
      return h.home;
    },
    attach: async () => 'p',
    get: (id: string) => (id === 'p' ? { listMuxTopology: async () => topology(['k1', 'k2']) } : undefined),
    statusOf: () => ({ state: 'connected', since: '' }),
    attachmentSpec: () => undefined,
    close: async (id: string) => void h.calls.push(`close ${id}`),
    closeAttachments: async (id: string) => void h.calls.push(`closeAttachments ${id}`),
  },
  callbackBroker: { setMuxPaneOwner: () => undefined },
}));

import { runMigrations } from '../store/sqlite';
import { listWindowsOn } from '../store/windows';
import { createWindowMoveDeps } from './moveWiring';
import { deleteProject } from './projectLifecycle';
import { TerminalRecorder } from './terminalRecords';

function dbUsable(): boolean {
  try {
    new Database(':memory:').close();
    return true;
  } catch {
    return false;
  }
}
const describeDb = dbUsable() ? describe : describe.skip;

describeDb('delete with "Keep windows" through the production deps and the real recorder', () => {
  let lifecycle: ReturnType<typeof createWindowMoveDeps>['lifecycle'];
  const keep = () => deleteProject(lifecycle, { projectId: 'p', disposition: { kind: 'keep' } });
  const records = () => listWindowsOn(h.db, {}).records.map((r) => ({ project: r.projectId, host: r.hostId, ref: r.backendRef, dir: r.directory }));

  beforeEach(() => {
    h.db = new Database(':memory:');
    h.db.pragma('foreign_keys = ON');
    runMigrations(h.db);
    h.spec = { kind: 'local', rootPath: '/repo/p' };
    h.home = { hostId: 'local', root: '/repo/p' };
    h.homeReads = null;
    h.calls = [];
    h.named = [];
    const recorder = new TerminalRecorder({ db: () => h.db, specOf: () => undefined, scopeConnected: () => false, changed: () => undefined });
    ({ lifecycle } = createWindowMoveDeps({ hosts: { list: () => [] }, recorder, windowsChanged: () => undefined, projectsChanged: () => undefined }));
  });

  it('records every home window, then removes the project', async () => {
    expect(await keep()).toEqual({ ok: true, moved: 0, closed: 0, kept: 2 });
    expect(records()).toEqual([
      { project: 'p', host: 'local', ref: 'k1', dir: '/repo/p' },
      { project: 'p', host: 'local', ref: 'k2', dir: '/repo/p' },
    ]);
    expect(h.calls).toEqual(['close p', 'closeAttachments p', 'removeProject p', 'attention p']);
  });

  it('refuses Keep windows when a named agent window cannot be kept by that operation', async () => {
    h.named = [{ id: 'named-fixture' }];
    expect(await keep()).toMatchObject({ ok: false, message: expect.stringContaining('named agent windows') });
    expect(h.calls).toEqual([]);
    expect(records()).toEqual([]);
  });

  it('a failed insert refuses the delete: nothing is removed or closed, and no window is half recorded', async () => {
    h.db.exec(
      "CREATE TRIGGER fail_insert BEFORE INSERT ON agent_cockpit_windows WHEN NEW.backend_ref = 'k2' " +
        "BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END",
    );
    expect(await keep()).toMatchObject({ ok: false, reason: 'failed', message: expect.stringMatching(/nothing was deleted: database or disk is full/) });
    expect(h.calls).toEqual([]);
    expect(records()).toEqual([]);
  });

  it('a remote project an older build stored with a relative path refuses the delete instead of losing its windows', async () => {
    h.spec = { kind: 'remote', user: 'me', host: 'box', port: 22, remotePath: 'repo' };
    h.home = { hostId: 'me@box:22', root: 'repo' };
    expect(await keep()).toMatchObject({ ok: false, reason: 'failed', message: expect.stringMatching(/not absolute: repo/) });
    expect(h.calls).toEqual([]);
    expect(records()).toEqual([]);
  });

  it('a project whose home location cannot be resolved refuses and removes nothing', async () => {
    h.home = null;
    expect(await keep()).toMatchObject({ ok: false, reason: 'host-not-connected' });
    expect(h.calls).toEqual([]);
    expect(records()).toEqual([]);
  });

  it('a home location that no longer resolves when the windows are recorded refuses too (never skips the record)', async () => {
    h.homeReads = 1; // the listing reads it; the record finds none
    expect(await keep()).toMatchObject({ ok: false, reason: 'failed', message: expect.stringMatching(/no home location/) });
    expect(h.calls).toEqual([]);
    expect(records()).toEqual([]);
  });
});
