/**
 * IPC of windows on any host (docs/ARCHITECTURE.md "Windows on Other Hosts"):
 * - `windows:create` checks a create request, attaches the host and creates a terminal (`createWindow.ts`);
 * - `windows:list-terminals` answers the project's recorded terminal windows on hosts other than its home, each with
 *   the scope id the renderer opens it through (`terminalRecords.ts`);
 * - `windows:forget-terminal` marks one such record closed (`closed_at`; the user closed a tab whose host cannot
 *   destroy its window now). A window its connected host still lists is refused (`host-can-destroy`);
 * - `windows:terminal-folders` answers the folder each terminal pane on the project folder's host was started in;
 * - `folders:list` lists the folders inside a path on a host (`folderList.ts`), `folders:check` checks a typed
 *   folder before a create (`folderCheck.ts`), and `folders:recent` lists the folders last used on a host. All three
 *   only read, and none connects a host.
 * The renderer never writes a record otherwise: main records a window on its first listing and deletes it only on a
 * confirmed close.
 */
import { ipcMain } from 'electron';
import { Channels } from '@shared/ipc/channels';
import { terminalScopeId } from '@shared/hostProject/scope';
import { windowLocationOf } from '@shared/hostProject/panelLocation';
import type { Location } from '@shared/hostProject/keys';
import type { TerminalWindowInfo, WindowForgetResult } from '@shared/windows';
import { createWindow, type CreateWindowDeps } from './createWindow';
import { checkFolder, type FolderCheckDeps } from './folderCheck';
import { listFolders } from './folderList';
import type { TerminalRecorder } from './terminalRecords';

export interface WindowsCreateIpcDeps extends CreateWindowDeps {
  recorder: Pick<TerminalRecorder, 'records' | 'forget' | 'folders'>;
  /** The deps of the folder check; the folder listing uses the same host lookup and reads. */
  folderCheck: FolderCheckDeps;
  /** The folders last used on a host, newest first. */
  recentFolders: (hostId: string) => string[];
}

function textOf(v: unknown, name: string): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 1024 || v.includes('\0')) throw new Error(`invalid ${name}`);
  return v;
}

/** The recorded terminal windows of `projectId` off its home, as the renderer sees them (oldest first). */
export function terminalWindowsOf(
  deps: { recorder: Pick<TerminalRecorder, 'records'>; homeOf: (projectId: string) => Location | null },
  projectId: string,
): TerminalWindowInfo[] {
  const home = deps.homeOf(projectId);
  if (!home) return [];
  return deps.recorder
    .records(projectId)
    // A record forgotten while its host could not destroy the window (`closed_at`) is no longer a tab.
    .filter((r) => r.hostId !== home.hostId && r.backendRef !== null && r.closedAt === null)
    .map((r) => ({
      id: r.id,
      projectId: r.projectId,
      kind: 'terminal' as const,
      hostId: r.hostId,
      directory: r.directory,
      backendRef: r.backendRef!,
      title: r.title,
      scopeId: terminalScopeId(projectId, r.hostId, home.hostId),
      // Where the panels follow to when its tab is shown: the one rule every window record's location has.
      location: windowLocationOf(r, home),
    }));
}

export function registerWindowsCreateIpc(deps: WindowsCreateIpcDeps): void {
  ipcMain.handle(Channels.windowsCreate, async (_e, req: unknown) => ({ result: await createWindow(deps, req) }));
  ipcMain.handle(Channels.windowsListTerminals, (_e, req: { projectId?: unknown } | undefined) => ({
    windows: terminalWindowsOf(deps, textOf(req?.projectId, 'projectId')),
  }));
  ipcMain.handle(
    Channels.windowsForgetTerminal,
    (_e, req: { projectId?: unknown; windowId?: unknown } | undefined): WindowForgetResult => {
      const outcome = deps.recorder.forget(textOf(req?.projectId, 'projectId'), textOf(req?.windowId, 'windowId'));
      return outcome === 'closed' ? { ok: true } : { ok: false, reason: outcome };
    },
  );
  ipcMain.handle(Channels.windowsTerminalFolders, (_e, req: { projectId?: unknown } | undefined) => ({
    folders: deps.recorder.folders(textOf(req?.projectId, 'projectId')),
  }));
  ipcMain.handle(Channels.foldersCheck, async (_e, req: unknown) => ({ result: await checkFolder(deps.folderCheck, req) }));
  ipcMain.handle(Channels.foldersList, async (_e, req: unknown) => ({ result: await listFolders(deps.folderCheck, req) }));
  ipcMain.handle(Channels.foldersRecent, (_e, req: { hostId?: unknown } | undefined) => {
    const hostId = textOf(req?.hostId, 'hostId');
    // An unknown host has no folders: nothing is read for a name main does not know.
    return { folders: deps.hostKnown(hostId) ? deps.recentFolders(hostId) : [] };
  });
}
