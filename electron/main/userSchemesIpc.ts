/**
 * IPC of user-made colour scheme files (package 18): the listing, a re-read, and showing the folder. Read-only towards
 * the files; the renderer names nothing (no path, no file name), so it cannot point main at another location.
 */
import { ipcMain, shell } from 'electron';
import { Channels } from '@shared/ipc/channels';
import type { UserSchemesState } from '@shared/userSchemes';
import { ensureUserSchemesDir, loadUserSchemes } from './userSchemes';

export interface UserSchemesIpcDeps {
  dir: string;
  /** What the startup load found. */
  initial: UserSchemesState;
  /** Tell every window the schemes changed. */
  broadcast: (state: UserSchemesState) => void;
  openPath?: (path: string) => Promise<string>;
}

const same = (a: UserSchemesState, b: UserSchemesState): boolean => JSON.stringify(a) === JSON.stringify(b);

export function registerUserSchemesIpc(deps: UserSchemesIpcDeps): void {
  let current = deps.initial;
  ipcMain.handle(Channels.userSchemesList, () => current);
  ipcMain.handle(Channels.userSchemesReload, () => {
    const next = loadUserSchemes(deps.dir);
    const changed = !same(current, next);
    current = next;
    if (changed) deps.broadcast(next);
    return next;
  });
  ipcMain.handle(Channels.userSchemesOpenFolder, async () => {
    // The one write: the empty folder, when it is missing, so the user has somewhere to put a file.
    ensureUserSchemesDir(deps.dir);
    const failure = await (deps.openPath ?? ((p: string) => shell.openPath(p)))(deps.dir);
    if (failure) throw new Error(failure);
    return { ok: true as const };
  });
}
