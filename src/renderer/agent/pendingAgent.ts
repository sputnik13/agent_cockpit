/**
 * The agent create flow (docs/design/unified-tabs.md "Launch and consent").
 *
 * A new agent tab opens at once as a PENDING tab (`HarnessTab.pending`): no session host
 * exists and no harness is spawned. Main is asked whether the directory is consented for
 * the harness; if so the host is started and the pending tab is replaced in place by the
 * real one; if not the tab shows "Start this session?" and starts nothing until Start.
 * Start records consent (in the app's own settings) and then starts the host. Cancel (or
 * closing the tab) just removes the pending tab: there is no host to end.
 *
 * State lives in `harnessStore`, not in a component, so a hidden or remounted body can
 * never start a second host, and every await re-checks that the tab still exists.
 */
import { HARNESS_LABELS, isConsentRequired, type HarnessId } from '@shared/agent/types';
import type { AgentPanePlace } from '@shared/agent/panes';
import { agentCockpit } from '../providerClient';
import { useWorkspaceTabsStore } from '../workspace/workspaceTabsStore';
import { PENDING_AGENT_PREFIX, useHarnessStore } from './harnessStore';
import { useDraftStore } from './draftStore';

let seq = 0;

/**
 * A pending tab's key is never persisted (workspaceTabsStore drops it on save and load), but it is
 * still unique across loads, so no stale persisted key can ever name a different pending tab.
 */
const nextPendingId = (): string => {
  const rand =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `${PENDING_AGENT_PREFIX}${Date.now().toString(36)}-${rand}-${++seq}`;
};

/** Pending tabs with a check or start running: a second request for the same tab does nothing. */
const inFlight = new Set<string>();
const flightKey = (projectId: string, id: string): string => `${projectId}\u0000${id}`;

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const pendingTab = (projectId: string, id: string) =>
  useHarnessStore.getState().byProject[projectId]?.tabs.find((t) => t.agentId === id && t.pending);

/** Open a pending tab for `harness` in `cwd` and resolve its consent. Returns the pending tab's agent id. */
export function openPendingAgent(projectId: string, harness: HarnessId, cwd: string, place?: AgentPanePlace): string {
  const id = nextPendingId();
  useHarnessStore
    .getState()
    .addTab(
      projectId,
      { agentId: id, title: HARNESS_LABELS[harness], harness, sessionId: null, cwd, pending: { cwd, phase: 'checking', ...(place ? { place } : {}) } },
      true,
    );
  useWorkspaceTabsStore.getState().setActive(projectId, `agent:${id}`);
  void resolvePending(projectId, id);
  return id;
}

/** Ask main for the record; consented starts the host, otherwise wait for Start. */
export async function resolvePending(projectId: string, id: string): Promise<void> {
  const tab = pendingTab(projectId, id);
  const key = flightKey(projectId, id);
  if (!tab?.pending || !tab.harness || inFlight.has(key)) return;
  inFlight.add(key);
  useHarnessStore.getState().patchPending(projectId, id, { phase: 'checking', error: '' });
  try {
    const { consented } = await agentCockpit.agent.consentCheck(tab.harness, tab.pending.cwd, projectId);
    if (!pendingTab(projectId, id)) return;
    if (consented) await launchPending(projectId, id);
    else useHarnessStore.getState().patchPending(projectId, id, { phase: 'asking' });
  } catch (e) {
    useHarnessStore.getState().patchPending(projectId, id, { phase: 'error', error: msg(e) });
  } finally {
    inFlight.delete(key);
  }
}

/** The user pressed Start on the disclosure: record consent, then start the host. */
export async function startPending(projectId: string, id: string): Promise<void> {
  const tab = pendingTab(projectId, id);
  const key = flightKey(projectId, id);
  if (!tab?.pending || !tab.harness || tab.pending.phase === 'starting' || inFlight.has(key)) return;
  inFlight.add(key);
  useHarnessStore.getState().patchPending(projectId, id, { phase: 'starting', error: '' });
  try {
    await agentCockpit.agent.consentRecord(tab.harness, tab.pending.cwd, projectId);
    if (!pendingTab(projectId, id)) return;
    await launchPending(projectId, id);
  } catch (e) {
    useHarnessStore.getState().patchPending(projectId, id, { phase: 'error', error: msg(e) });
  } finally {
    inFlight.delete(key);
  }
}

/** Start the host and swap the pending tab for the real one, keeping its place. */
async function launchPending(projectId: string, id: string): Promise<void> {
  const tab = pendingTab(projectId, id);
  if (!tab?.pending || !tab.harness) return;
  const { harness, title } = tab;
  const { cwd, place } = tab.pending;
  useHarnessStore.getState().patchPending(projectId, id, { phase: 'starting', error: '' });
  let agentId: string;
  try {
    agentId = await agentCockpit.agent.start({ projectId, cwd, harness, title, ...(place ? { place } : {}) });
  } catch (e) {
    // Main refused: the approval is not (or no longer) on record, so ask again instead of failing.
    if (isConsentRequired(e)) useHarnessStore.getState().patchPending(projectId, id, { phase: 'asking', error: '' });
    else useHarnessStore.getState().patchPending(projectId, id, { phase: 'error', error: msg(e) });
    return;
  }
  if (!pendingTab(projectId, id)) {
    // The tab was closed while the host was starting: do not leave an unseen session behind.
    void agentCockpit.agent.close({ projectId, agentId }).catch(() => {});
    return;
  }
  // Order first, then the tab: both land in one batch, so no render sees the real tab
  // under a key the saved order does not hold yet (it would be appended at the end).
  useWorkspaceTabsStore.getState().replaceKey(projectId, `agent:${id}`, `agent:${agentId}`);
  // A hand-off may have attached text to the pending tab (it has no composer yet): it follows the session.
  useDraftStore.getState().move(projectId, id, agentId);
  useHarnessStore
    .getState()
    .replaceTab(projectId, id, { agentId, title, harness, sessionId: null, cwd });
}

/** Cancel / close of a pending tab: nothing to end, the tab just goes. */
export function cancelPending(projectId: string, id: string): void {
  useHarnessStore.getState().removeTab(projectId, id);
}
