/**
 * Test fixtures for the panels-by-location model: projects seeded into the REAL projects store (the
 * navigation value derives the location each project's panels show from it), and the location keys the panel data
 * stores are keyed by.
 */
import type { PanelLocation } from '@shared/hostProject/panelLocation';
import type { Location } from '@shared/hostProject/keys';
import type { ProjectInfo } from '@shared/ipc/channels';
import type { MuxTopologySnapshot } from '@shared/providers/types';
import type { TerminalWindowInfo } from '@shared/windows';
import { useProjectsStore } from '@renderer/providerClient/projectsStore';
import { keyOfLocation, recomputeNavigation } from '@renderer/workspace/navigationStore';

/** A local project at `rootPath` (home `local` + root), pinned to its home unless `panel` says otherwise. */
export function localProject(id: string, rootPath: string, panel?: PanelLocation): ProjectInfo {
  return {
    id,
    label: id,
    kind: 'local',
    connection: { kind: 'local', rootPath },
    createdAt: '2026-01-01T00:00:00.000Z',
    lastActiveAt: null,
    runCommand: null,
    home: { hostId: 'local', root: rootPath },
    ...(panel ? { panel } : {}),
  } as ProjectInfo;
}

/** Seed the real projects store (and so the navigation value). */
export function seedProjects(projects: ProjectInfo[], activeId: string | null = projects[0]?.id ?? null): void {
  useProjectsStore.setState({ projects, activeId, loaded: true });
  recomputeNavigation();
}

/** The location key of a directory on a host (this computer by default). */
export function keyAt(root: string, hostId = 'local'): string {
  return keyOfLocation({ hostId, root });
}

/** A recorded terminal window of a project on a host other than its project folder's (main's `TerminalWindowInfo`). */
export function terminalOn(
  projectId: string,
  hostId: string,
  directory: string,
  id = `rec-${hostId}`,
  location?: Location,
): TerminalWindowInfo {
  return {
    id,
    projectId,
    kind: 'terminal',
    hostId,
    directory,
    backendRef: `key-${id}`,
    title: null,
    scopeId: `${projectId}\u0000${hostId}`,
    ...(location ? { location } : {}),
  };
}

/** A daemon topology of one session whose windows each hold one terminal pane: `[windowId, paneKey]` pairs. */
export function muxSnapshot(windows: ReadonlyArray<readonly [windowId: string, paneKey: string]>, epoch = 'e1'): MuxTopologySnapshot {
  return {
    epoch,
    revision: 1,
    activeSessionId: 's1',
    sessions: [
      {
        sessionId: 's1',
        windowOrder: windows.map(([windowId]) => windowId),
        activeWindowId: windows[0]?.[0] ?? null,
        windows: windows.map(([windowId, key]) => ({
          windowId,
          activePaneId: `pane-${key}`,
          zoomedPaneId: null,
          layout: null,
          panes: [
            { sessionId: `sess-${key}`, paneId: `pane-${key}`, key, exited: false, cols: 80, rows: 24, actualCols: 80, actualRows: 24, kind: 'terminal', hostRef: null },
          ],
        })),
      },
    ],
  };
}
