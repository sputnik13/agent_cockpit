/**
 * The Logs IPC surface driven through the real `registerIpc`: Export writes
 * through the temp-then-rename writer (a failed write keeps an existing file
 * intact) with a safe suggested name, renderer entries are limited per sending
 * window and forgotten with it, and a settings change reaches every window (the
 * Logs window applies the scheme and font too).
 */
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Channels } from '@shared/ipc/channels';

const h = vi.hoisted(() => {
  const state = {
    handlers: new Map<string, (e: unknown, req?: unknown) => Promise<unknown>>(),
    settings: { deterministicSessionNames: false, tmuxPauseMode: false },
    saved: [] as unknown[],
    sessions: new Map<string, unknown>(),
    windows: [] as Array<{ isDestroyed: () => boolean; webContents: { isDestroyed: () => boolean; send: (...a: unknown[]) => void } }>,
    saveDialog: { canceled: false, filePath: '' as string | undefined },
    dialogCalls: [] as unknown[],
  };
  class RemoteProvider {}
  return { ...state, RemoteProvider };
});

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => h.windows, fromWebContents: () => null },
  dialog: {
    showSaveDialog: async (...args: unknown[]) => {
      h.dialogCalls.push(args.at(-1));
      return h.saveDialog;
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
    setWatchListener: () => undefined,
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
vi.mock('../store/notes', () => ({
  createNote: () => undefined,
  deleteNote: () => undefined,
  exportNotesMarkdown: () => '',
  listNotes: () => [],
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

import { registerIpc } from './index';
import { getBuffer } from '../logger';
import { MAX_EXPORT_CHARS } from '../logsExport';

const call = (channel: string, req?: unknown, e: unknown = {}): Promise<unknown> => {
  const handler = h.handlers.get(channel);
  if (!handler) throw new Error(`no handler registered for ${channel}`);
  return handler(e, req);
};

let dir: string;

beforeEach(() => {
  h.handlers.clear();
  h.saved.length = 0;
  h.windows.length = 0;
  h.dialogCalls.length = 0;
  dir = mkdtempSync(join(tmpdir(), 'ac-logs-ipc-'));
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  registerIpc(() => null, { open: () => undefined, take: () => null });
});

afterEach(() => {
  chmodSync(dir, 0o700);
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('logs:export', () => {
  it('writes the text where the user chose and suggests a safe base name', async () => {
    const dest = join(dir, 'out.log');
    h.saveDialog = { canceled: false, filePath: dest };
    const res = await call(Channels.logsExport, { text: 'line 1\nline 2\n', suggestedName: '../../etc/x\u0000:name.log' });
    expect(res).toEqual({ path: dest });
    expect(readFileSync(dest, 'utf8')).toBe('line 1\nline 2\n');
    expect(h.dialogCalls.at(-1)).toEqual({ defaultPath: 'x--name.log' });
    expect(readdirSync(dir)).toEqual(['out.log']); // no temp file left behind
  });

  it('bounds the suggested name and falls back when it is unusable', async () => {
    h.saveDialog = { canceled: true, filePath: undefined };
    await call(Channels.logsExport, { text: 'x', suggestedName: 'a'.repeat(5000) + '.log' });
    expect((h.dialogCalls.at(-1) as { defaultPath: string }).defaultPath).toHaveLength(100);
    await call(Channels.logsExport, { text: 'x', suggestedName: '...' });
    expect(h.dialogCalls.at(-1)).toEqual({ defaultPath: 'agent-cockpit-logs.log' });
    await call(Channels.logsExport, { text: 'x', suggestedName: 42 });
    expect(h.dialogCalls.at(-1)).toEqual({ defaultPath: 'agent-cockpit-logs.log' });
  });

  it('a failed write rejects and leaves an existing destination intact', async () => {
    if (process.getuid?.() === 0) return; // root writes anywhere
    const dest = join(dir, 'existing.log');
    writeFileSync(dest, 'the old content');
    chmodSync(dir, 0o500); // the temp file cannot be created
    h.saveDialog = { canceled: false, filePath: dest };
    await expect(call(Channels.logsExport, { text: 'new content' })).rejects.toThrow();
    chmodSync(dir, 0o700);
    expect(readFileSync(dest, 'utf8')).toBe('the old content');
    expect(readdirSync(dir)).toEqual(['existing.log']);
  });

  it('an export over the cap is refused before the save dialog opens', async () => {
    h.saveDialog = { canceled: false, filePath: join(dir, 'out.log') };
    const before = h.dialogCalls.length;
    const text = 'x'.repeat(MAX_EXPORT_CHARS + 1); // a cheap string: only its length is read
    await expect(call(Channels.logsExport, { text })).rejects.toThrow(/too large/);
    expect(h.dialogCalls.length).toBe(before);
    expect(existsSync(join(dir, 'out.log'))).toBe(false);
  });

  it('a cancelled dialog writes nothing', async () => {
    h.saveDialog = { canceled: true, filePath: undefined };
    expect(await call(Channels.logsExport, { text: 'x' })).toEqual({ path: null });
    expect(existsSync(join(dir, 'out.log'))).toBe(false);
  });
});

describe('logs:append', () => {
  const sender = (id: number) => {
    const listeners = new Map<string, () => void>();
    return { id, once: (ev: string, fn: () => void) => listeners.set(ev, fn), destroy: () => listeners.get('destroyed')?.() };
  };
  const fromSender = (id: number) => getBuffer().filter((e) => e.source === 'renderer' && e.message.startsWith(`w${id}-`));

  it('limits each sending window on its own, and forgets a window when it is destroyed', async () => {
    const a = sender(9001);
    const b = sender(9002);
    for (let i = 0; i < 80; i++) await call(Channels.logsAppend, { level: 'info', message: `w9001-${i}` }, { sender: a });
    await call(Channels.logsAppend, { level: 'info', message: 'w9002-0' }, { sender: b });
    expect(fromSender(9001)).toHaveLength(50);
    expect(fromSender(9002)).toHaveLength(1);
    // Over its budget until the window goes; a new window with that id starts afresh.
    await call(Channels.logsAppend, { level: 'info', message: 'w9001-late' }, { sender: a });
    expect(fromSender(9001)).toHaveLength(50);
    a.destroy();
    await call(Channels.logsAppend, { level: 'info', message: 'w9001-after' }, { sender: a });
    expect(fromSender(9001).at(-1)!.message).toBe('w9001-after');
  });
});

describe('settings:set', () => {
  it('sends the new settings to every open window, not only the main one', async () => {
    const win = () => ({ isDestroyed: () => false, webContents: { isDestroyed: () => false, send: vi.fn() } });
    const main = win();
    const logs = win();
    h.windows.push(main, logs);
    await call(Channels.settingsSet, { patch: { theme: 'solarized-light' } });
    for (const w of [main, logs]) {
      expect(w.webContents.send).toHaveBeenCalledWith(Channels.evtSettingsChanged, h.settings);
    }
  });
});
