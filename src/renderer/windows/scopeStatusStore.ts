/**
 * The feed and the terminal teardown of a project's presences on hosts other than its own folder's (main's
 * `evt:scope-status` and `scopes:statuses`). Their STATUS lives in the one presence store
 * (`providerClient/sessionStore.ts`), keyed by scope id like every other presence; this module only writes it there
 * and acts on its edges. Main keeps these off `evt:status`, so `panelDataSync` and the attention inbox (which act on
 * project folder presences only) never run a project's teardown for a scope id.
 *
 * The teardown runs on the presence's OWN status edges (never another presence's, and never through
 * `panelDataSync`, whose order is unchanged): into `disconnected`/`failed` it retires the scope's renderer terminals
 * and marks its terminal and mux lists not authoritative; the next edge into `connected` re-acquires them (the same
 * `terminalEpochStore` contract a project's own disconnect uses). A host that is down therefore affects only the
 * windows on it. The agent tabs on that host are listed and forgotten on the same edges (`agent/agentPresenceSync.ts`).
 */
import type { ConnectionState } from '@shared/providers/types';
import type { ScopeStatusEvent } from '@shared/windows';
import { parseTerminalScopeId } from '@shared/hostProject/scope';
import { usePresenceStore } from '../providerClient';
import { withPresenceStatus } from '../presence/presence';
import { withoutKeys } from '../lib/recordOps';
import { useTerminalEpochStore } from '../terminal/terminalEpochStore';
import { useTerminalsStore } from '../terminal/terminalsStore';
import { useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { isOffHomeScope } from './scopes';
import { onAgentPresenceEdge } from '../agent/agentPresenceSync';

/** The scope ids of `projectId`'s presences on other hosts that the presence store holds a status for. */
export function otherHostScopesOf(projectId: string): string[] {
  return Object.keys(usePresenceStore.getState().statuses).filter((id) => {
    const parsed = parseTerminalScopeId(id);
    return parsed !== null && parsed.hostId !== null && parsed.projectId === projectId;
  });
}

/** The projects that have a status for a presence on another host. */
export function projectsWithOtherHostScopes(): string[] {
  const found = new Set<string>();
  for (const id of Object.keys(usePresenceStore.getState().statuses)) {
    const parsed = parseTerminalScopeId(id);
    if (parsed && parsed.hostId !== null) found.add(parsed.projectId);
  }
  return [...found];
}

/**
 * A project left the project list (REMOVAL only, never an edit or a disconnect: those send their own status edges):
 * forget everything the renderer holds for its presences on other hosts (`extra`: scope ids known elsewhere, its
 * records and opened attachments). Main sends no status edge when it closes attachments with their removed project,
 * so this is the renderer's only teardown for them.
 */
export function evictProjectScopes(projectId: string, extra: readonly string[] = []): void {
  const ids = [...new Set([...otherHostScopesOf(projectId), ...extra])].filter(isOffHomeScope);
  for (const id of ids) {
    useTerminalEpochStore.getState().evict(id);
    useTerminalsStore.getState().evict(id);
    useMuxTopologyStore.getState().evict(id);
  }
  usePresenceStore.setState((s) => {
    const next = withoutKeys(s.statuses, ids);
    return next === s.statuses ? s : { statuses: next };
  });
}

const down = (state: ConnectionState | undefined): boolean => state === 'disconnected' || state === 'failed';

/** A presence on another host changed status: act on its edges only. */
function onEdge(scopeId: string, prev: ConnectionState | undefined, next: ConnectionState): void {
  if (prev === next) return;
  // The agent tabs on that host follow the same edges (agent/agentPresenceSync.ts).
  const at = parseTerminalScopeId(scopeId);
  if (at && at.hostId !== null) onAgentPresenceEdge(at.projectId, at.hostId, next);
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
 * Take one status of a presence on another host: write it to the presence store and run its edge. A project
 * folder's presence (a plain project id) is refused here: its feed is `evt:status` and its teardown is
 * `panelDataSync`'s. `fromPush: false` (the one-shot read) never overwrites a status a push already set.
 */
export function applyScopeStatus(e: ScopeStatusEvent, fromPush = true): void {
  if (!isOffHomeScope(e.scopeId)) return;
  const prev = usePresenceStore.getState().statuses[e.scopeId];
  if (!fromPush && prev) return;
  usePresenceStore.setState((s) => {
    const next = withPresenceStatus(s.statuses, e.scopeId, e.status);
    return next === s.statuses ? s : { statuses: next };
  });
  onEdge(e.scopeId, prev?.state, e.status.state);
}

/**
 * Follow main's statuses of presences on other hosts. Subscribes to the push FIRST, then fills from the one-shot
 * read (which never overwrites a newer push), like `initSessionSync`. A bridge without `scopes` (an older preload, a
 * test double) is a no-op. Returns the unsubscribe.
 */
export function initScopeStatusSync(): () => void {
  const scopes = (window as unknown as { api?: { scopes?: { statuses?: unknown; onStatus?: unknown } } }).api?.scopes;
  if (!scopes || typeof scopes.onStatus !== 'function' || typeof scopes.statuses !== 'function') return () => {};
  const api = window.api.scopes;
  const off = api.onStatus((e) => applyScopeStatus(e, true));
  void api
    .statuses()
    .then((list) => {
      for (const e of list) applyScopeStatus(e, false);
    })
    .catch(() => {});
  return off;
}
