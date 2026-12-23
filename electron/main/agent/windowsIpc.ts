/**
 * IPC of window records (docs/ARCHITECTURE.md "Unified Terminal and Agent Tabs"): `windows:list {projectId}`
 * answers the project's agent windows from the registry, and `evt:windows-changed {projectId}` tells the renderer to
 * read them again. Read only: the renderer never writes a record (main writes them as tabs open and close).
 */
import { ipcMain } from 'electron';
import { Channels } from '@shared/ipc/channels';
import type { Location } from '@shared/hostProject/keys';
import type { WindowsChangedEvent } from '@shared/windows';
import type { WindowRecord } from '../store/windows';
import { agentWindowInfo, type WindowRegistry } from './windowRegistry';

export interface WindowsIpcDeps {
  registry: Pick<WindowRegistry, 'list' | 'onChanged'>;
  /** The location a record resolves to (step 4, P4.3); absent or null leaves the info without one. */
  locationOf?: (record: WindowRecord) => Location | null;
  /** Forward a change to the main window (`evt:windows-changed`). */
  send: (payload: WindowsChangedEvent) => void;
}

function projectIdOf(v: unknown): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 1024) throw new Error('invalid projectId');
  return v;
}

export function registerWindowsIpc(deps: WindowsIpcDeps): () => void {
  const off = deps.registry.onChanged((projectId) => deps.send({ projectId }));
  ipcMain.handle(Channels.windowsList, (_e, req: { projectId?: unknown } | undefined) => ({
    windows: deps.registry.list(projectIdOf(req?.projectId)).map((r) => {
      const info = agentWindowInfo(r);
      let location: Location | null = null;
      try {
        location = deps.locationOf?.(r) ?? null;
      } catch {
        location = null;
      }
      return location ? { ...info, location } : info;
    }),
  }));
  return off;
}
