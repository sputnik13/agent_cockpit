/**
 * The user-scheme IPC (package 18): the listing is what the last read found, a re-read tells every window only when
 * something changed, and Open folder creates the empty folder then opens it (a failure reaches the caller).
 */
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Channels } from '@shared/ipc/channels';
import { setUserSchemes } from '@shared/schemes';

const h = vi.hoisted(() => ({ handlers: new Map<string, (e: unknown, req?: unknown) => unknown>() }));
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: (e: unknown, req?: unknown) => unknown) => h.handlers.set(channel, fn) },
  shell: { openPath: vi.fn() },
}));
vi.mock('./logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

import { registerUserSchemesIpc } from './userSchemesIpc';
import { loadUserSchemes } from './userSchemes';

const call = (channel: string): unknown => h.handlers.get(channel)!({});
const scheme = (id: string): string => JSON.stringify({ id, label: id, kind: 'dark' });

describe('user scheme IPC', () => {
  let root: string;
  let dir: string;
  const broadcast = vi.fn();
  const openPath = vi.fn(async () => '');

  beforeEach(() => {
    h.handlers.clear();
    vi.clearAllMocks();
    root = mkdtempSync(join(tmpdir(), 'ac-schemes-ipc-'));
    dir = join(root, 'themes');
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    setUserSchemes([]);
  });

  it('lists the startup read; a re-read broadcasts only when something changed', () => {
    const initial = loadUserSchemes(dir);
    registerUserSchemesIpc({ dir, initial, broadcast, openPath });
    expect(call(Channels.userSchemesList)).toEqual(initial);
    call(Channels.userSchemesReload);
    expect(broadcast).not.toHaveBeenCalled();
    (call(Channels.userSchemesOpenFolder) as Promise<unknown>).catch(() => {});
    writeFileSync(join(dir, 'dusk.json'), scheme('dusk'));
    const next = call(Channels.userSchemesReload) as { schemes: { id: string }[] };
    expect(next.schemes.map((s) => s.id)).toEqual(['user:dusk']);
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(call(Channels.userSchemesList)).toEqual(next);
    call(Channels.userSchemesReload);
    expect(broadcast).toHaveBeenCalledTimes(1);
  });

  it('Open folder creates the missing folder and opens it; a failure is thrown to the caller', async () => {
    registerUserSchemesIpc({ dir, initial: loadUserSchemes(dir), broadcast, openPath });
    await expect(call(Channels.userSchemesOpenFolder)).resolves.toEqual({ ok: true });
    expect(existsSync(dir)).toBe(true);
    expect(openPath).toHaveBeenCalledWith(dir);
    openPath.mockResolvedValueOnce('no application');
    await expect(call(Channels.userSchemesOpenFolder)).rejects.toThrow('no application');
  });
});
