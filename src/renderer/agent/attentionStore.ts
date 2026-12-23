/**
 * Renderer fold of main's per-host attention feed (`evt:agent-status`, `agent:status-watch`;
 * docs/design/unified-tabs.md "Attention, jump and notification"): per project, what each agent
 * session host is doing (needs you, running, idle, ended), independent of any mounted view.
 * Tab dots, the status-bar count and the jump command read it.
 *
 * Resilience: every status carries a revision main raises on each change. A status at or
 * below the highest revision seen for that agent is dropped, so a duplicate, an out-of-order
 * push, and a push that raced the snapshot all fold to the same result. The highest revision
 * is kept even after a session is removed (a late push cannot resurrect it) and forgotten
 * only with the project's slice.
 *
 * `unknown` (main publishes it on every attach and reconnect, before the host answers) is "not
 * known yet", not "nothing is waiting": it never lowers the pending count a new need is measured
 * against, and while the link is only connecting it does not replace a needs-you or running
 * status, so a tab, the count and the live region do not blink on launch, reconnect or a flap. The
 * held status carries the REAL link (`connecting`), so a consumer can see the link is down, and the
 * hold ends after {@link UNKNOWN_HOLD_MS}: a host that never answers shows as unknown, not as the
 * last status for ever. `panelDataSync` clears a project's slice on its disconnect
 * edge and evicts it when the project is removed; a push for a project that is not
 * connected is ignored (an event in flight across the disconnect).
 */
import { create } from 'zustand';
import type { AgentAttention, AgentStatusEntry, AgentStatusPush } from '@shared/agent/attention';
import { agentCockpit, useSessionStore } from '../providerClient';

interface ProjectAttention {
  byAgent: Record<string, AgentAttention>;
  /** Highest revision seen per agent id, kept after removal. */
  revs: Record<string, number>;
  /** Last pending count of a KNOWN (not `unknown`) status per agent: what a new need is measured against. */
  pends: Record<string, number>;
}

interface AttentionState {
  byProject: Record<string, ProjectAttention>;
  /** Fold one status (a push or a snapshot entry); `attention` null removes the session. */
  apply: (projectId: string, agentId: string, attention: AgentAttention | null) => boolean;
  clearForDisconnect: (projectId: string) => void;
  evict: (projectId: string) => void;
}

/** How long a needs-you / running status is kept on screen while the link only reports `connecting`. */
export const UNKNOWN_HOLD_MS = 30_000;

/** The pending expiry of each held status, by `projectId agentId`, with the unknown that will replace it. */
const holds = new Map<string, { timer: ReturnType<typeof setTimeout>; unknown: AgentAttention }>();
const holdKey = (projectId: string, agentId: string): string => `${projectId} ${agentId}`;
function releaseHold(projectId: string, agentId: string): void {
  const k = holdKey(projectId, agentId);
  const h = holds.get(k);
  if (h) clearTimeout(h.timer);
  holds.delete(k);
}
function releaseProject(projectId: string): void {
  for (const k of [...holds.keys()]) {
    if (k.startsWith(`${projectId} `)) {
      clearTimeout(holds.get(k)!.timer);
      holds.delete(k);
    }
  }
}

const EMPTY: ProjectAttention = { byAgent: {}, revs: {}, pends: {} };

function without(byProject: Record<string, ProjectAttention>, projectId: string): Record<string, ProjectAttention> {
  if (!(projectId in byProject)) return byProject;
  const next = { ...byProject };
  delete next[projectId];
  return next;
}

export const useAttentionStore = create<AttentionState>((set, get) => ({
  byProject: {},
  apply: (projectId, agentId, attention) => {
    const cur = get().byProject[projectId] ?? EMPTY;
    const seen = cur.revs[agentId] ?? 0;
    if (attention && attention.rev <= seen) return false;
    const byAgent = { ...cur.byAgent };
    const pends = { ...cur.pends };
    const shown = cur.byAgent[agentId];
    if (!attention) {
      releaseHold(projectId, agentId);
      delete byAgent[agentId];
      delete pends[agentId];
    } else if (attention.state === 'unknown') {
      // Not known yet: keep the pending memory, and keep showing a busy status while only connecting,
      // for a bounded time, marked with the link's real state.
      const key = holdKey(projectId, agentId);
      const held = holds.get(key);
      const busy = !!shown && (shown.state === 'needs-you' || shown.state === 'running');
      // A session main is starting again is not busy, whatever it showed before: its restoring status shows at once.
      const keep = attention.link === 'connecting' && busy && !attention.restoring;
      if (keep) {
        byAgent[agentId] = { ...shown, rev: attention.rev, link: attention.link };
        if (held) held.unknown = attention;
        else {
          holds.set(key, {
            unknown: attention,
            timer: setTimeout(() => {
              const h = holds.get(key);
              holds.delete(key);
              if (!h) return;
              const now = get().byProject[projectId];
              const cur = now?.byAgent[agentId];
              // Only if that held status is still what is shown (a newer push would have released the hold).
              if (!now || !cur || cur.state === 'unknown') return;
              set((s) => ({
                byProject: {
                  ...s.byProject,
                  [projectId]: { ...now, byAgent: { ...now.byAgent, [agentId]: { ...h.unknown, rev: cur.rev } } },
                },
              }));
            }, UNKNOWN_HOLD_MS),
          });
        }
      } else {
        releaseHold(projectId, agentId);
        byAgent[agentId] = attention;
      }
    } else {
      releaseHold(projectId, agentId);
      byAgent[agentId] = attention;
      pends[agentId] = attention.pending;
    }
    // A removal keeps the revision seen, so a late push of the removed session (rev <= seen) stays dropped.
    const rev = attention ? attention.rev : seen;
    set((s) => ({ byProject: { ...s.byProject, [projectId]: { byAgent, pends, revs: { ...cur.revs, [agentId]: rev } } } }));
    return true;
  },
  clearForDisconnect: (projectId) => {
    releaseProject(projectId);
    set((s) => ({ byProject: without(s.byProject, projectId) }));
  },
  evict: (projectId) => {
    releaseProject(projectId);
    set((s) => ({ byProject: without(s.byProject, projectId) }));
  },
}));

/** Listeners told that a session's number of pending requests ROSE through a live push (a new need). */
const newNeedListeners = new Set<(projectId: string, agentId: string, attention: AgentAttention) => void>();

export function onNewNeed(listener: (projectId: string, agentId: string, attention: AgentAttention) => void): () => void {
  newNeedListeners.add(listener);
  return () => newNeedListeners.delete(listener);
}

const isConnected = (projectId: string): boolean =>
  useSessionStore.getState().statuses[projectId]?.state === 'connected';

/** Fold one push from main. Exported for tests; `initAttentionSync` wires it to the event. */
export function handleStatusPush(push: AgentStatusPush): void {
  // A push in flight across a disconnect must not repopulate a cleared project.
  if (!isConnected(push.projectId)) return;
  // `unknown` never lowers this: it is "not known yet", so a need that was waiting before a
  // reattach is not new when the host answers again.
  const prevPending = useAttentionStore.getState().byProject[push.projectId]?.pends[push.agentId] ?? 0;
  const applied = useAttentionStore.getState().apply(push.projectId, push.agentId, push.attention);
  const next = push.attention;
  if (applied && next && next.state === 'needs-you' && next.pending > prevPending) {
    for (const l of [...newNeedListeners]) l(push.projectId, push.agentId, next);
  }
}

/** Subscribe to the feed once. The returned function unsubscribes. */
export function initAttentionSync(): () => void {
  const events = agentCockpit?.events;
  if (!events || typeof events.onAgentStatus !== 'function') return () => {};
  return events.onAgentStatus(handleStatusPush);
}

/**
 * (Re)start a project's feed after it connected: main attaches every listed host and answers
 * with what each is doing now. A failed read changes nothing (a disconnect raced it). A snapshot never notifies: it is what already was, not a new need.
 */
export async function watchAttention(projectId: string): Promise<void> {
  const agent = agentCockpit?.agent;
  if (!agent || typeof agent.statusWatch !== 'function') return;
  let entries: AgentStatusEntry[];
  try {
    entries = await agent.statusWatch(projectId);
  } catch {
    return;
  }
  if (!isConnected(projectId)) return;
  for (const e of entries) useAttentionStore.getState().apply(projectId, e.agentId, e.attention);
}

const EMPTY_AGENTS: Record<string, AgentAttention> = {};

/** Every known status of a project, keyed by agent id (a stable empty object when none). */
export const selectProjectAttention = (projectId: string | null) => (s: AttentionState): Record<string, AgentAttention> =>
  (projectId ? s.byProject[projectId]?.byAgent : undefined) ?? EMPTY_AGENTS;

/** How many of the project's tabs need the user. */
export const selectNeedsYouCount = (projectId: string | null) => (s: AttentionState): number => {
  const m = projectId ? s.byProject[projectId]?.byAgent : undefined;
  if (!m) return 0;
  let n = 0;
  for (const a of Object.values(m)) if (a.state === 'needs-you') n += 1;
  return n;
};

export function resetAttentionForTest(): void {
  for (const h of holds.values()) clearTimeout(h.timer);
  holds.clear();
  useAttentionStore.setState({ byProject: {} });
  newNeedListeners.clear();
}
