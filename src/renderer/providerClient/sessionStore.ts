import { create } from 'zustand';
import type { ConnectionStatus } from '@shared/providers/types';
import { withoutKey } from '../lib/recordOps';
import { withPresenceStatus } from '../presence/presence';

/**
 * The presence status store: the renderer's ONE record of connection status, one entry per presence (a project's
 * live session on one host), keyed by its terminal scope id (`@shared/hostProject/scope`). The presence on the
 * project folder's host is keyed by the project id itself (its scope id IS the project id); a presence on another
 * host by `projectId NUL hostId`. Every reader names the presence it means by that key: a status is never taken from
 * the active project.
 *
 * Main owns the state (`ConnectionMachine`, CLAUDE.md); this store only mirrors its two feeds: `evt:status` for the
 * project folder's presence ({@link initSessionSync}) and `evt:scope-status` for the others
 * (`windows/scopeStatusStore.ts`, which also owns their terminal teardown). The status bar, the host list, the
 * project tab, the strip, the offline card and the panels are pure derivations of it (`presence/presence.ts`);
 * `panelDataSync` runs a project's own load and teardown only on the edges of its project folder's presence, and
 * loads, clears and holds a panel location on the edges of the presence that reaches it.
 */
interface PresenceState {
  /** Per terminal scope id (a project id for the project folder's presence). */
  statuses: Record<string, ConnectionStatus>;
  setStatus: (scopeId: string, status: ConnectionStatus) => void;
  clear: (scopeId: string) => void;
}

export const usePresenceStore = create<PresenceState>((set) => ({
  statuses: {},
  setStatus: (scopeId, status) =>
    // The same status sent again changes nothing (no reader re-renders, no edge is seen twice).
    set((s) => {
      const next = withPresenceStatus(s.statuses, scopeId, status);
      return next === s.statuses ? s : { statuses: next };
    }),
  clear: (scopeId) =>
    set((s) => {
      if (!(scopeId in s.statuses)) return s;
      return { statuses: withoutKey(s.statuses, scopeId) };
    }),
}));

/**
 * @deprecated The presence store under its older name (the same object): a reader that names a project id reads
 * that project's presence on its own folder's host. New code imports {@link usePresenceStore}.
 */
export const useSessionStore = usePresenceStore;

/** Subscribe the presence store to main's status events for project folder presences. Call once at app start.
 *
 * Subscribes to the evt:status PUSH first, then hydrates from a one-shot PULL of
 * main's current snapshot. A renderer reload resets this store to empty and main
 * only pushes on transitions, so without the snapshot a still-connected session
 * renders as 'disconnected' until the next transition. The snapshot only fills
 * projects not already set by a push that raced in during hydration, so it never
 * clobbers newer truth. Main's ConnectionMachine stays the single owner. */
export function initSessionSync(): () => void {
  const off = window.api.events.onStatus((e) => {
    usePresenceStore.getState().setStatus(e.projectId, e.status);
  });
  void window.api.provider.getStatuses().then((statuses) => {
    for (const [projectId, status] of Object.entries(statuses)) {
      const store = usePresenceStore.getState();
      if (!store.statuses[projectId]) store.setStatus(projectId, status);
    }
  });
  return off;
}

/** The status of the presence keyed `scopeId` (a project id names the presence on that project's own folder's host). */
export const selectStatus =
  (scopeId: string | null) =>
  (s: Pick<PresenceState, 'statuses'>): ConnectionStatus | null =>
    scopeId ? (s.statuses[scopeId] ?? null) : null;

/** True when the presence is in the `connected` state. */
export const isConnected =
  (scopeId: string | null) =>
  (s: Pick<PresenceState, 'statuses'>): boolean =>
    scopeId ? s.statuses[scopeId]?.state === 'connected' : false;

/** True when the presence is in `disconnected` or `failed` state. */
export const isDisconnected =
  (scopeId: string | null) =>
  (s: Pick<PresenceState, 'statuses'>): boolean => {
    if (!scopeId) return false;
    const state = s.statuses[scopeId]?.state;
    return state === 'disconnected' || state === 'failed';
  };
