/**
 * Test fixtures for the panels-by-location model (step 4, P4.3): projects seeded into the REAL projects store (the
 * navigation value derives the location each project's panels show from it), and the location keys the panel data
 * stores are keyed by.
 */
import type { PanelLocation } from '@shared/hostProject/panelLocation';
import type { ProjectInfo } from '@shared/ipc/channels';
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
