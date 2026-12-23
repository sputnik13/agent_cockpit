/**
 * The status of each attachment of a project to a host other than its home (step 4, P4.5; main's
 * `evt:scope-status` and `scopes:statuses`). Main keeps these off `evt:status`, so the session store,
 * `panelDataSync` and the attention inbox never see a scope id; this store is the renderer's only record of them.
 *
 * It also owns the terminal teardown of an attachment, on its OWN status edges (never the home's, and never through
 * `panelDataSync`, whose order is unchanged): into `disconnected`/`failed` it retires the scope's renderer terminals
 * and marks its terminal and mux lists not authoritative; the next edge into `connected` re-acquires them (the same
 * `terminalEpochStore` contract a project's own disconnect uses). A host that is down therefore affects only the
 * windows on it.
 */
import { create } from 'zustand';
import type { ConnectionState, ConnectionStatus } from '@shared/providers/types';
import type { ScopeStatusEvent } from '@shared/windows';
import { useTerminalEpochStore } from '../terminal/terminalEpochStore';
import { useTerminalsStore } from '../terminal/terminalsStore';
import { useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { isOffHomeScope } from './scopes';

interface ScopeStatusState {
  /** Per off-home scope id: its project, host and status. */
  byScope: Record<string, ScopeStatusEvent>;
  apply: (e: ScopeStatusEvent) => void;
}

export const useScopeStatusStore = create<ScopeStatusState>((set) => ({
  byScope: {},
  apply: (e) =>
    set((s) => {
      const cur = s.byScope[e.scopeId];
      if (cur && cur.status.state === e.status.state && cur.status.since === e.status.since && cur.status.detail === e.status.detail)
        return s;
      return { byScope: { ...s.byScope, [e.scopeId]: e } };
    }),
}));

/** An attachment's status (null for a home scope id, or one main has not reported). */
export function offHomeScopeStatus(scopeId: string | null | undefined): ConnectionStatus | null {
  if (!isOffHomeScope(scopeId)) return null;
  return useScopeStatusStore.getState().byScope[scopeId]?.status ?? null;
}

/**
 * A component's read of an attachment's full status (null for a home scope: its project's status is the session
 * store's, read by the caller through its own import of it).
 */
export function useOffHomeScopeStatus(scopeId: string | null | undefined): ConnectionStatus | null {
  return useScopeStatusStore((s) => (isOffHomeScope(scopeId) ? (s.byScope[scopeId]?.status ?? null) : null));
}

/**
 * A project left the project list (P4.5): forget everything the renderer holds for its attachments (`extra`: scope
 * ids known elsewhere, its records and opened attachments). Main sends no status edge when it closes attachments with
 * their project, so this is the renderer's only teardown for them.
 */
export function evictProjectScopes(projectId: string, extra: readonly string[] = []): void {
  const byScope = useScopeStatusStore.getState().byScope;
  const ids = new Set([...Object.values(byScope).filter((e) => e.projectId === projectId).map((e) => e.scopeId), ...extra]);
  for (const id of ids) {
    if (!isOffHomeScope(id)) continue;
    useTerminalEpochStore.getState().evict(id);
    useTerminalsStore.getState().evict(id);
    useMuxTopologyStore.getState().evict(id);
  }
  useScopeStatusStore.setState((s) => {
    if (![...ids].some((id) => id in s.byScope)) return s;
    const next = { ...s.byScope };
    for (const id of ids) delete next[id];
    return { byScope: next };
  });
}

const down = (state: ConnectionState | undefined): boolean => state === 'disconnected' || state === 'failed';

/** An attachment's status changed: act on its edges only. */
function onEdge(scopeId: string, prev: ConnectionState | undefined, next: ConnectionState): void {
  if (prev === next) return;
  if (next === 'connected') {
    // Terminals retired by the drop are re-acquired by their mounted views from here on.
    useTerminalEpochStore.getState().reconnected(scopeId);
  } else if (down(next)) {
    // Main closed the attachment's terminals: drop the renderer side and stop trusting its lists.
    useTerminalEpochStore.getState().retire(scopeId);
    useTerminalsStore.getState().clearForDisconnect(scopeId);
    useMuxTopologyStore.getState().clearForDisconnect(scopeId);
  }
}

/**
 * Follow main's attachment statuses. Subscribes to the push FIRST, then fills from the one-shot read (which never
 * overwrites a newer push), like `initSessionSync`. A bridge without `scopes` (an older preload, a test double) is a
 * no-op. Returns the unsubscribe.
 */
export function initScopeStatusSync(): () => void {
  const scopes = (window as unknown as { api?: { scopes?: { statuses?: unknown; onStatus?: unknown } } }).api?.scopes;
  if (!scopes || typeof scopes.onStatus !== 'function' || typeof scopes.statuses !== 'function') return () => {};
  const api = window.api.scopes;
  const take = (e: ScopeStatusEvent, fromPush: boolean): void => {
    if (!isOffHomeScope(e.scopeId)) return;
    const store = useScopeStatusStore.getState();
    const prev = store.byScope[e.scopeId];
    if (!fromPush && prev) return;
    store.apply(e);
    onEdge(e.scopeId, prev?.status.state, e.status.state);
  };
  const off = api.onStatus((e) => take(e, true));
  void api
    .statuses()
    .then((list) => {
      for (const e of list) take(e, false);
    })
    .catch(() => {});
  return off;
}
