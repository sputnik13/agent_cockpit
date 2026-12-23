/**
 * A project's terminal windows on hosts other than its home (step 4, P4.5): main's records (`windows:list-terminals`,
 * re-read on `evt:windows-changed`), plus the attachments the user opened from the New window dialog whose first
 * window main has not recorded yet (`opened`). The renderer never writes a record: main records a mux window on the
 * first topology listing of its attachment and removes it only after a confirmed close (or `forgetTerminal`).
 *
 * Membership only, like `agentWindowsStore`: what the window shows is the attachment's mux topology
 * (`muxTopologyStore` under its scope id), its order is the strip's saved order, its name the strip's label store.
 * Records outlive a disconnect (a host that is down keeps its tabs, struck through); a slice leaves only with its
 * project. A read that fails leaves the slice as it was.
 */
import { create } from 'zustand';
import type { TerminalWindowInfo } from '@shared/windows';
import { isOffHomeScope } from './scopes';
import { evictProjectScopes, useScopeStatusStore } from './scopeStatusStore';
import { useProjectsStore } from '@renderer/providerClient/projectsStore';

/** An attachment the renderer opened (the New window dialog) that main may not have a record for yet. */
export interface OpenedScope {
  scopeId: string;
  hostId: string;
  /** Where its first window opens. */
  directory: string;
}

interface TerminalWindowsState {
  /** Per project: the recorded windows off its home, oldest first. Absent until first read. */
  byProject: Record<string, readonly TerminalWindowInfo[]>;
  /** Per project: attachments opened from this renderer, kept until the project leaves (they hold no data). */
  opened: Record<string, readonly OpenedScope[]>;
  set: (projectId: string, windows: readonly TerminalWindowInfo[]) => void;
  open: (projectId: string, scope: OpenedScope) => void;
  evict: (projectId: string) => void;
}

const same = (a: readonly TerminalWindowInfo[] | undefined, b: readonly TerminalWindowInfo[]): boolean =>
  a !== undefined &&
  a.length === b.length &&
  a.every(
    (w, i) =>
      w.id === b[i]!.id &&
      w.scopeId === b[i]!.scopeId &&
      w.hostId === b[i]!.hostId &&
      w.backendRef === b[i]!.backendRef &&
      w.title === b[i]!.title &&
      w.directory === b[i]!.directory,
  );

export const useTerminalWindowsStore = create<TerminalWindowsState>((set) => ({
  byProject: {},
  opened: {},
  set: (projectId, windows) =>
    set((s) => (same(s.byProject[projectId], windows) ? s : { byProject: { ...s.byProject, [projectId]: windows } })),
  open: (projectId, scope) =>
    set((s) => {
      const cur = s.opened[projectId] ?? [];
      if (cur.some((o) => o.scopeId === scope.scopeId)) return s;
      return { opened: { ...s.opened, [projectId]: [...cur, scope] } };
    }),
  evict: (projectId) =>
    set((s) => {
      if (!(projectId in s.byProject) && !(projectId in s.opened)) return s;
      const byProject = { ...s.byProject };
      delete byProject[projectId];
      const opened = { ...s.opened };
      delete opened[projectId];
      return { byProject, opened };
    }),
}));

const NONE: readonly TerminalWindowInfo[] = Object.freeze([]);
const NO_SCOPES: readonly OpenedScope[] = Object.freeze([]);

export const selectTerminalWindows =
  (projectId: string) =>
  (s: Pick<TerminalWindowsState, 'byProject'>): readonly TerminalWindowInfo[] =>
    s.byProject[projectId] ?? NONE;

export const selectOpenedScopes =
  (projectId: string) =>
  (s: Pick<TerminalWindowsState, 'opened'>): readonly OpenedScope[] =>
    s.opened[projectId] ?? NO_SCOPES;

/** Whether the project's records were read at least once. */
export const selectTerminalWindowsLoaded =
  (projectId: string) =>
  (s: Pick<TerminalWindowsState, 'byProject'>): boolean =>
    projectId in s.byProject;

/** Every off-home scope the project has (records first, then opened ones), each with its host and a directory. */
export function scopesOf(
  windows: readonly TerminalWindowInfo[],
  opened: readonly OpenedScope[],
): OpenedScope[] {
  const out = new Map<string, OpenedScope>();
  for (const w of windows) {
    // Only an attachment to another host has a body of its own (a home scope id is the project's own body).
    if (isOffHomeScope(w.scopeId) && !out.has(w.scopeId))
      out.set(w.scopeId, { scopeId: w.scopeId, hostId: w.hostId, directory: w.directory });
  }
  for (const o of opened) if (isOffHomeScope(o.scopeId) && !out.has(o.scopeId)) out.set(o.scopeId, o);
  return [...out.values()];
}

/** Read the project's records now; null when they could not be read (a bridge without `listTerminals` included). */
export async function refreshTerminalWindows(projectId: string): Promise<readonly TerminalWindowInfo[] | null> {
  const api = (window as { api?: { windows?: unknown } }).api?.windows as { listTerminals?: (p: string) => Promise<TerminalWindowInfo[]> } | undefined;
  if (typeof api?.listTerminals !== 'function') return null;
  let windows: TerminalWindowInfo[];
  try {
    windows = await api.listTerminals(projectId);
  } catch {
    return null;
  }
  useTerminalWindowsStore.getState().set(projectId, windows);
  return windows;
}

let subscribed: (() => void) | null = null;

/** Re-read a project's records whenever main says they changed (idempotent; a bridge without the event is skipped). */
export function watchTerminalWindows(): () => void {
  if (subscribed) return subscribed;
  const api = (window as { api?: { windows?: unknown } }).api?.windows as { onChanged?: (h: (e: { projectId: string }) => void) => () => void } | undefined;
  if (typeof api?.onChanged !== 'function') return () => {};
  const off = api.onChanged(({ projectId }) => void refreshTerminalWindows(projectId));
  subscribed = () => {
    off();
    subscribed = null;
  };
  return subscribed;
}

/**
 * Keep the records current for the app shell: re-read on `evt:windows-changed`, read the active project's when it
 * becomes active (navigation never waits for it), and drop a project's slice when it leaves the project list.
 * Returns the unsubscribe.
 */
export function initTerminalWindowsSync(): () => void {
  const offChanged = watchTerminalWindows();
  // The project whose records were last READ on activation; a failed read leaves it unset, so the next change of
  // the projects store retries.
  let readFor: string | null = null;
  let reading: string | null = null;
  const onProjects = (s: { activeId: string | null; projects: readonly { id: string }[]; loaded?: boolean }): void => {
    const id = s.activeId;
    if (id && id !== readFor && id !== reading) {
      reading = id;
      void refreshTerminalWindows(id).then((ok) => {
        if (reading === id) reading = null;
        if (ok) readFor = id;
      });
    }
    if (!id) readFor = null;
    if (s.loaded === false) return;
    const ids = new Set(s.projects.map((p) => p.id));
    const st = useTerminalWindowsStore.getState();
    const gone = new Set([
      ...Object.keys(st.byProject),
      ...Object.keys(st.opened),
      ...Object.values(useScopeStatusStore.getState().byScope).map((e) => e.projectId),
    ]);
    for (const projectId of gone) {
      if (ids.has(projectId)) continue;
      evictProjectScopes(projectId, scopesOf(st.byProject[projectId] ?? [], st.opened[projectId] ?? []).map((o) => o.scopeId));
      st.evict(projectId);
    }
  };
  onProjects(useProjectsStore.getState());
  const offProjects = useProjectsStore.subscribe(onProjects);
  return () => {
    offProjects();
    offChanged();
  };
}
