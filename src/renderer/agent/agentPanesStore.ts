/**
 * Agent panes of a local cockpit-mux project as main reports them (docs/design/mux-agent-panes.md):
 * one report per project, replaced as a whole by every push or reconcile. Main derives it from the daemon
 * topology (placement) and the helper's live sessions (existence); this store only holds the last answer so the
 * strip and the pane tree can read which agents are placed and which of those ended. It places nothing itself.
 *
 * `supported: false` (any other backend, a daemon without the operation) is today's behaviour: no placement, no
 * ended-in-place pane, agent tabs as before.
 */
import { create } from 'zustand';
import type { AgentPaneEntry, AgentPanesReport } from '@shared/agent/panes';
import { HARNESS_LABELS } from '@shared/agent/types';
import { agentCockpit, useSessionStore } from '../providerClient';
import { useHarnessStore } from './harnessStore';

interface AgentPanesState {
  byProject: Record<string, AgentPanesReport>;
  /**
   * Projects whose reconcile was asked and has not answered yet. While it is pending the agent tab list is not
   * authoritative for pruning: an ended pane gets its tab only from the report (the helper no longer lists it), so
   * pruning before the report would lose that tab's place and name.
   */
  pending: Record<string, true>;
  apply: (report: AgentPanesReport) => void;
  setPending: (projectId: string, pending: boolean) => void;
  clearForDisconnect: (projectId: string) => void;
  evict: (projectId: string) => void;
}

const without = <T>(m: Record<string, T>, projectId: string): Record<string, T> => {
  if (!(projectId in m)) return m;
  const next = { ...m };
  delete next[projectId];
  return next;
};

export const useAgentPanesStore = create<AgentPanesState>((set) => ({
  byProject: {},
  pending: {},
  apply: (report) => set((s) => ({ byProject: { ...s.byProject, [report.projectId]: report } })),
  setPending: (projectId, pending) =>
    set((s) =>
      pending === !!s.pending[projectId]
        ? s
        : { pending: pending ? { ...s.pending, [projectId]: true } : without(s.pending, projectId) },
    ),
  clearForDisconnect: (projectId) =>
    set((s) => ({ byProject: without(s.byProject, projectId), pending: without(s.pending, projectId) })),
  evict: (projectId) => set((s) => ({ byProject: without(s.byProject, projectId), pending: without(s.pending, projectId) })),
}));

const EMPTY: ReadonlyMap<string, AgentPaneEntry> = new Map();

/** The project's reported agent panes by agent id (empty when unsupported or not reported yet). */
export function agentPaneEntries(report: AgentPanesReport | undefined): ReadonlyMap<string, AgentPaneEntry> {
  if (!report?.supported) return EMPTY;
  return new Map(report.panes.map((p) => [p.agentId, p] as const));
}

const isConnected = (projectId: string): boolean => useSessionStore.getState().statuses[projectId]?.state === 'connected';

/**
 * Take one report: remember it, and give every ENDED pane that has no tab (its session is gone from the helper,
 * and the tab list is read from the helper's sessions) a tab, so the pane stays in the strip and in its place
 * until the user closes it. Such a tab carries the harness, directory and session id main kept for the pane's
 * resume path (`resume`), when it has them; otherwise none, and the pane is shown ended without a resume.
 */
export function applyAgentPanesReport(report: AgentPanesReport): void {
  // A push in flight across a disconnect must not repopulate a cleared project.
  if (!isConnected(report.projectId)) return;
  useAgentPanesStore.getState().apply(report);
  if (!report.supported) return;
  const have = new Set(useHarnessStore.getState().byProject[report.projectId]?.tabs.map((t) => t.agentId));
  for (const pane of report.panes) {
    if (pane.state === 'ended' && !have.has(pane.agentId)) {
      const r = pane.resume;
      useHarnessStore.getState().addTab(
        report.projectId,
        r
          ? { agentId: pane.agentId, title: HARNESS_LABELS[r.harness], harness: r.harness, sessionId: r.sessionId, cwd: r.cwd }
          : { agentId: pane.agentId, title: 'Ended agent', harness: null, sessionId: null },
        false,
      );
    }
  }
}

/** Subscribe to main's pushes once. The returned function unsubscribes. */
export function initAgentPanesSync(): () => void {
  const events = agentCockpit?.events;
  if (!events || typeof events.onAgentPanes !== 'function') return () => {};
  return events.onAgentPanes(applyAgentPanesReport);
}

const inflight = new Map<string, number>();

/** Ask main to line the project's panes up with its sessions (a connect): the answer is applied like a push. */
export async function syncAgentPanes(projectId: string): Promise<void> {
  const agent = agentCockpit?.agent;
  if (!agent || typeof agent.reconcilePanes !== 'function') return;
  // Counted: a reconcile from before a reconnect that settles late must not end the newer one's pending state.
  inflight.set(projectId, (inflight.get(projectId) ?? 0) + 1);
  useAgentPanesStore.getState().setPending(projectId, true);
  try {
    applyAgentPanesReport(await agent.reconcilePanes(projectId));
  } catch {
    // A refused or failed reconcile changes nothing: the last report (if any) stands and agent tabs keep working.
  } finally {
    const left = (inflight.get(projectId) ?? 1) - 1;
    if (left > 0) inflight.set(projectId, left);
    else inflight.delete(projectId);
    if (left <= 0) useAgentPanesStore.getState().setPending(projectId, false);
  }
}
