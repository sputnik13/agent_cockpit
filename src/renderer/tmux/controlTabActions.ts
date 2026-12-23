/**
 * Registry of the mounted control-mode panel's own tab verbs (select, create,
 * rename, close), keyed by project. The unified strip's control-mode adapter calls
 * them so a strip action runs the same follow-ups as the panel's own tab headers
 * (`afterStructural`: client-size push + `syncFromTmux`, local window selection).
 * Same pattern as `terminal/muxTabActions`; with no entry (panel not mounted) the
 * adapter falls back to the store-only commands.
 */
export interface ControlTabActions {
  select(windowId: string): void;
  /** `projectId` is the project the panel serves: the create is addressed to it explicitly. */
  create(directory?: string, projectId?: string): void;
  rename(windowId: string, name: string): void;
  close(windowId: string): void;
}

const byProject = new Map<string, ControlTabActions>();

export function registerControlTabActions(
  projectId: string,
  actions: ControlTabActions,
): () => void {
  byProject.set(projectId, actions);
  return () => {
    if (byProject.get(projectId) === actions) byProject.delete(projectId);
  };
}

export const controlTabActionsFor = (projectId: string): ControlTabActions | undefined =>
  byProject.get(projectId);
