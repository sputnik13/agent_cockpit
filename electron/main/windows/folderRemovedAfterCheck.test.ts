/**
 * T-CH15, the terminal path: a folder that passed `folders:check` and is then removed (or swapped for a link to a
 * directory that is not the one checked) is refused by main at `windows:create`, through the production wiring
 * (`createTerminalWindows`) over real temporary directories and a real in-memory store: no window is created, no
 * terminal folder row and no recent folder is written, and the answer carries main's reason.
 */
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Channels } from '@shared/ipc/channels';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (e: unknown, req?: unknown) => unknown>(),
  db: null as unknown,
  createMuxWindow: vi.fn(async (id: string, _cwd: string) => ({ id })),
}));

vi.mock('electron', () => ({
  app: { getPath: () => '/nonexistent' },
  ipcMain: { handle: (channel: string, fn: (e: unknown, req?: unknown) => unknown) => h.handlers.set(channel, fn) },
}));
vi.mock('../providers', () => ({
  sessionManager: {
    setScopeSpec: () => undefined,
    attachmentSpec: () => undefined,
    statusOf: () => ({ state: 'connected', since: '' }),
    onEviction: () => () => undefined,
    homeLocationOf: () => ({ hostId: 'local', root: '/' }),
    get: () => ({ kind: 'local', projectId: 'p1', createMuxWindow: h.createMuxWindow, listMuxTopology: async () => ({ sessions: [] }) }),
    attach: async (projectId: string) => projectId,
    callbackReady: async () => undefined,
  },
  hostConnections: { peek: () => undefined, hostFor: () => undefined },
}));
vi.mock('../store/hosts', () => ({ listHostRecords: () => [] }));
vi.mock('../providers/remote', () => ({ RemoteProvider: class {} }));
vi.mock('../store/sqlite', async (importOriginal) => ({ ...(await importOriginal<typeof import('../store/sqlite')>()), getDb: () => h.db }));
vi.mock('../config', () => ({ loadSettings: () => ({}), saveSettings: () => undefined }));
vi.mock('../agent', () => ({ consentScopeOf: () => ({ prefix: '', resolve: async () => null }) }));
vi.mock('../logger', () => ({ logger: { warn: () => undefined, info: () => undefined, error: () => undefined } }));

import { runMigrations } from '../store/sqlite';
import { listRecentFoldersOn, terminalFoldersOn } from '../store/folders';
import { localFolderReads } from './hostFolders';
import { createTerminalWindows, registerWindowsCreateIpc } from './index';

function dbUsable(): boolean {
  try {
    new Database(':memory:').close();
    return true;
  } catch {
    return false;
  }
}
const describeDb = dbUsable() ? describe : describe.skip;

describeDb('T-CH15: a folder removed after the check is refused by main at windows:create', () => {
  let base: string;
  let db: Database.Database;
  const create = (directory: string): Promise<{ result: { ok: boolean; reason?: string; message?: string } }> =>
    Promise.resolve(h.handlers.get(Channels.windowsCreate)!({}, { projectId: 'p1', hostId: 'local', kind: 'terminal', directory })) as never;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'folder-removed-')));
    db = new Database(':memory:');
    runMigrations(db);
    h.db = db;
    h.handlers.clear();
    h.createMuxWindow.mockClear();
    const wired = createTerminalWindows({ list: () => [] }, () => undefined);
    registerWindowsCreateIpc({ ...wired.deps, folderCheck: { ...wired.folderCheck, reads: () => localFolderReads(), hostKnown: () => true } });
  });
  afterEach(() => {
    db.close();
    rmSync(base, { recursive: true, force: true });
  });

  const nothingHappened = (): void => {
    expect(h.createMuxWindow).not.toHaveBeenCalled();
    expect(listRecentFoldersOn(db as never, 'local')).toEqual([]);
    expect(terminalFoldersOn(db as never, 'p1', 'local')).toEqual({});
  };
  const checkAnswers = async (dir: string): Promise<void> => {
    const check = h.handlers.get(Channels.foldersCheck)!;
    await expect(check({}, { projectId: 'p1', hostId: 'local', path: dir })).resolves.toMatchObject({ result: { ok: true } });
  };

  it('control: the same folder, still there, is created and kept (so the refusals below are the removal)', async () => {
    const dir = join(base, 'proj');
    mkdirSync(dir);
    await checkAnswers(dir);
    const { result } = await create(dir);
    expect(result).toMatchObject({ ok: true, directory: dir });
    expect(h.createMuxWindow).toHaveBeenCalledTimes(1);
    expect(listRecentFoldersOn(db as never, 'local').map((f) => f.directory)).toEqual([dir]);
    expect(Object.values(terminalFoldersOn(db as never, 'p1', 'local'))).toEqual([dir]);
  });

  it('a folder removed after the check is refused directory-missing with the folder named, and nothing is created or kept', async () => {
    const dir = join(base, 'proj');
    mkdirSync(dir);
    await checkAnswers(dir);
    rmSync(dir, { recursive: true });
    const { result } = await create(dir);
    expect(result).toMatchObject({ ok: false, reason: 'directory-missing' });
    expect(result.message).toContain(dir);
    nothingHappened();
  });

  it('a folder replaced by a link to another folder is created in its real path, never the typed one', async () => {
    const dir = join(base, 'proj');
    const other = join(base, 'other');
    mkdirSync(dir);
    mkdirSync(other);
    await checkAnswers(dir);
    rmSync(dir, { recursive: true });
    symlinkSync(other, dir);
    const { result } = await create(dir);
    expect(result).toMatchObject({ ok: true, directory: other });
    expect(h.createMuxWindow).toHaveBeenCalledWith(expect.any(String), other);
    expect(listRecentFoldersOn(db as never, 'local').map((f) => f.directory)).toEqual([other]);
  });

  it('a dangling link left where the folder was is refused directory-missing', async () => {
    const dir = join(base, 'proj');
    mkdirSync(dir);
    await checkAnswers(dir);
    rmSync(dir, { recursive: true });
    symlinkSync(join(base, 'gone'), dir);
    expect((await create(dir)).result).toMatchObject({ ok: false, reason: 'directory-missing' });
    nothingHappened();
  });
});
