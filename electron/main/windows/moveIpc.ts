/**
 * IPC of moving windows and of projects as names (docs/ARCHITECTURE.md "Moving Windows Between Projects"):
 * `windows:move`, `windows:list-orphans`, `windows:acknowledge-orphans`, `windows:forget-orphan`, `projects:create`,
 * `projects:rename`, `projects:list-name-only`, `projects:delete`, `projects:merge`. Every reply is typed (`@shared/windows`); a
 * refusal is an answer, never a throw.
 */
import { ipcMain } from 'electron';
import { Channels } from '@shared/ipc/channels';
import { moveWindow, type MoveWindowDeps } from './moveWindow';
import {
  acknowledgeOrphans,
  createNameOnlyProject,
  deleteProject,
  forgetOrphan,
  listOrphans,
  mergeProjects,
  renameProject,
  type ProjectLifecycleDeps,
} from './projectLifecycle';

export interface WindowMoveIpcDeps {
  move: MoveWindowDeps;
  lifecycle: ProjectLifecycleDeps;
}

/**
 * One delete, merge or move at a time: a delete enumerates a project's windows and moves each, and a concurrent move
 * of one of them (or a second delete) would otherwise race it.
 */
function serial(): <T>(run: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(run: () => Promise<T>): Promise<T> => {
    const next = tail.then(run, run);
    tail = next.catch(() => undefined);
    return next;
  };
}

export function registerWindowMoveIpc(deps: WindowMoveIpcDeps): void {
  const one = serial();
  ipcMain.handle(Channels.windowsMove, (_e, req: unknown) => one(async () => ({ result: await moveWindow(deps.move, req) })));
  ipcMain.handle(Channels.windowsListOrphans, () => listOrphans(deps.lifecycle));
  ipcMain.handle(Channels.windowsAcknowledgeOrphans, (_e, req: unknown) => acknowledgeOrphans(deps.lifecycle, req));
  ipcMain.handle(Channels.windowsForgetOrphan, (_e, req: unknown) => forgetOrphan(deps.lifecycle, req));
  ipcMain.handle(Channels.projectsCreate, (_e, req: unknown) => ({ result: createNameOnlyProject(deps.lifecycle, req) }));
  ipcMain.handle(Channels.projectsRename, (_e, req: unknown) => ({ result: renameProject(deps.lifecycle, req) }));
  ipcMain.handle(Channels.projectsListNameOnly, () => ({ projects: deps.lifecycle.listNameOnly() }));
  ipcMain.handle(Channels.projectsDelete, (_e, req: unknown) => one(async () => ({ result: await deleteProject(deps.lifecycle, req) })));
  ipcMain.handle(Channels.projectsMerge, (_e, req: unknown) => one(async () => ({ result: await mergeProjects(deps.lifecycle, req) })));
}
