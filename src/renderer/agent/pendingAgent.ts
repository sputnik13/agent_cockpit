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
 *
 * A HOST: a tab may name a host other than the project folder's (`hostId`); every question it asks main (the folder,
 * the approval, the start) names that host, and main checks each against its own list and the project's presence
 * there. A tab whose host is not connected WAITS (docs/design/unified-tabs.md "A tab that waits for its host"): it
 * is accepted at once, shows that host's offline card, and asks nothing until the presence is connected. Then the
 * folder is checked on that host (one that is missing ends the tab with the reason), and the approval is asked in
 * the tab. A waiting tab is memory only, like every pending tab.
 *
 * A TERMINAL VIEW (`pending.view === 'terminal'`, the dialog's "Open in terminal" on a host that is not connected):
 * the same tab, the same wait, folder check and approval, but what opens is the harness's own terminal UI in a
 * terminal tab on that host. Main creates the window (`windows:create` with `harnessTerminal`, which runs its harness
 * gate: the approval on that host, the executable there, grok's one-writer rules) and the terminal tab takes this
 * tab's place in the strip. It is always a new session: the dialog lists no earlier one while the host is down.
 */
import { HARNESS_LABELS, isConsentRequired, type HarnessId } from '@shared/agent/types';
import { namedProfileAccountReady, supportsNamedLaunchProfile } from '@shared/agent/launchProfiles';
import type { AgentPanePlace } from '@shared/agent/panes';
import { agentCockpit, useSessionStore } from '../providerClient';
import { FOLDER_CHECK_DEFERRED } from '@shared/folders';
import { reconnectPresence } from '../presence/reconnect';
import { agentPresenceConnected, projectFolderHostOf } from './agentPresence';
import { activeProjectIdOf } from '../workspace/navigationStore';
import { harnessSpec, openHarnessTerminalOnHost } from '../workspace/twoViews';
import { useWorkspaceTabsStore } from '../workspace/workspaceTabsStore';
import { PENDING_AGENT_PREFIX, useHarnessStore } from './harnessStore';
import { useDraftStore } from './draftStore';
import { ipcErrorText } from '../providerClient/ipcError';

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


const pendingTab = (projectId: string, id: string) =>
  useHarnessStore.getState().byProject[projectId]?.tabs.find((t) => t.agentId === id && t.pending);

/**
 * Open a pending tab for `harness` in `cwd` and resolve its consent. Returns the pending tab's agent id. `hostId`
 * names the host the session runs on; one that is the project folder's (or absent) is the project's own presence.
 * A host that is not connected is asked for at once (the attach a create does, no window made) and the tab waits.
 * `view: 'terminal'` opens the session as the harness's terminal UI in a terminal tab instead of a native pane.
 */
export function openPendingAgent(
  projectId: string,
  harness: HarnessId,
  cwd: string,
  place?: AgentPanePlace,
  hostId?: string | null,
  view?: 'terminal',
): string {
  const id = nextPendingId();
  const home = projectFolderHostOf(projectId);
  const away = hostId && hostId !== home ? hostId : undefined;
  // Only a tab that NAMES its host waits: a caller with no host to name asks at once, as it always did.
  const waits = !!hostId && !agentPresenceConnected(projectId, away);
  useHarnessStore.getState().addTab(
    projectId,
    {
      agentId: id,
      title: HARNESS_LABELS[harness],
      harness,
      sessionId: null,
      cwd,
      ...(away ? { hostId: away } : {}),
      pending: {
        cwd,
        phase: waits ? 'waiting' : 'checking',
        ...(waits ? { waited: true } : {}),
        ...(place ? { place } : {}),
        ...(view ? { view } : {}),
      },
    },
    true,
  );
  useWorkspaceTabsStore.getState().setActive(projectId, `agent:${id}`);
  if (!waits) {
    void resolvePending(projectId, id);
    return id;
  }
  watchWaiting();
  void reconnectPresence(projectId, hostId, cwd).then(
    (refusal) => {
      // Not a host that is down: nothing will ever connect it (an unknown host or project).
      if (refusal && refusal.reason !== 'host-not-connected' && refusal.reason !== 'directory-missing') {
        useHarnessStore.getState().patchPending(projectId, id, { phase: 'error', error: refusal.message });
      }
    },
    () => undefined,
  );
  return id;
}

let unwatch: (() => void) | null = null;

/**
 * Start every waiting tab whose presence is connected now (by any route: the offline card's Reconnect, the status
 * bar, Hosts, the project being opened). One subscription for the app, installed with the first waiting tab; it
 * reads each tab's own project and host, never the active project.
 */
function watchWaiting(): void {
  if (unwatch) return;
  unwatch = useSessionStore.subscribe(() => {
    for (const [projectId, slice] of Object.entries(useHarnessStore.getState().byProject)) {
      for (const tab of slice.tabs) {
        if (tab.pending?.phase === 'waiting' && agentPresenceConnected(projectId, tab.hostId)) void resolvePending(projectId, tab.agentId);
      }
    }
  });
}

/** Test-only: drop the subscription and the in-flight marks. */
export function resetPendingAgentsForTest(): void {
  unwatch?.();
  unwatch = null;
  inFlight.clear();
}

/**
 * Ask main about the tab: its host must be connected (else the tab waits), a tab that waited has its folder checked
 * on that host first, then the record; consented starts the host, otherwise wait for Start.
 */
export async function resolvePending(projectId: string, id: string): Promise<void> {
  const tab = pendingTab(projectId, id);
  const key = flightKey(projectId, id);
  if (!tab?.pending || !tab.harness || inFlight.has(key)) return;
  const { hostId } = tab;
  if (tab.pending.waited && !agentPresenceConnected(projectId, hostId)) {
    // Its host went down again (or is still down after "Try again"): keep waiting, ask nothing.
    watchWaiting();
    useHarnessStore.getState().patchPending(projectId, id, { phase: 'waiting', error: '' });
    return;
  }
  inFlight.add(key);
  useHarnessStore.getState().patchPending(projectId, id, { phase: 'checking', error: '', launchProfile: null });
  try {
    if (tab.pending.waited) {
      // The dialog could not check the folder while the host was down: it is checked now, before any approval is asked.
      const checked = await agentCockpit.folders.check({ projectId, hostId: hostId ?? projectFolderHostOf(projectId) ?? '', path: tab.pending.cwd });
      if (!pendingTab(projectId, id)) return;
      if (!checked.ok && !FOLDER_CHECK_DEFERRED.includes(checked.reason)) {
        useHarnessStore.getState().patchPending(projectId, id, { phase: 'error', error: checked.message });
        return;
      }
    }
    if (typeof agentCockpit.agent.previewLaunchProfile === 'function') {
      const profile = await agentCockpit.agent.previewLaunchProfile(projectId, hostId);
      if (!pendingTab(projectId, id)) return;
      if (profile) {
        const label = HARNESS_LABELS[tab.harness];
        const ready = namedProfileAccountReady(profile, tab.harness);
        const error = tab.pending.view === 'terminal' ? 'This project now uses a named launch profile. Open a native session from New agent.'
          : !supportsNamedLaunchProfile(tab.harness) ? `${label} does not yet use named launch profiles.`
          : ready === false ? `Sign in to ${label} in ${profile.key} on the launch host, then try again.`
          : ready === undefined ? `Could not check the ${label} account in ${profile.key} on the launch host.` : '';
        useHarnessStore.getState().patchPending(projectId, id, { phase: error ? 'error' : 'asking', error, launchProfile: profile });
        return;
      }
    }
    const { consented } = await (hostId
      ? agentCockpit.agent.consentCheck(tab.harness, tab.pending.cwd, projectId, hostId)
      : agentCockpit.agent.consentCheck(tab.harness, tab.pending.cwd, projectId));
    if (!pendingTab(projectId, id)) return;
    if (consented) await launchPending(projectId, id);
    else useHarnessStore.getState().patchPending(projectId, id, { phase: 'asking' });
  } catch (e) {
    useHarnessStore.getState().patchPending(projectId, id, { phase: 'error', error: ipcErrorText(e) });
  } finally {
    inFlight.delete(key);
  }
}

/** The user pressed Start on the disclosure: record consent, then start the host. */
export async function startPending(projectId: string, id: string): Promise<void> {
  const tab = pendingTab(projectId, id);
  const key = flightKey(projectId, id);
  if (!tab?.pending || !tab.harness || tab.pending.phase !== 'asking' || inFlight.has(key)) return;
  inFlight.add(key);
  useHarnessStore.getState().patchPending(projectId, id, { phase: 'starting', error: '' });
  try {
    await (tab.hostId
      ? agentCockpit.agent.consentRecord(tab.harness, tab.pending.cwd, projectId, tab.hostId)
      : agentCockpit.agent.consentRecord(tab.harness, tab.pending.cwd, projectId));
    if (!pendingTab(projectId, id)) return;
    await launchPending(projectId, id);
  } catch (e) {
    useHarnessStore.getState().patchPending(projectId, id, { phase: 'error', error: ipcErrorText(e) });
  } finally {
    inFlight.delete(key);
  }
}

/** Start the host and swap the pending tab for the real one, keeping its place. */
async function launchPending(projectId: string, id: string): Promise<void> {
  const tab = pendingTab(projectId, id);
  if (!tab?.pending || !tab.harness) return;
  const { harness, title, hostId } = tab;
  const { cwd, place, launchProfile } = tab.pending;
  useHarnessStore.getState().patchPending(projectId, id, { phase: 'starting', error: '' });
  if (tab.pending.view === 'terminal') {
    try {
      if (typeof agentCockpit.agent.previewLaunchProfile === 'function' && await agentCockpit.agent.previewLaunchProfile(projectId, hostId)) {
        throw new Error('This project now uses a named launch profile. Open a native session from New agent.');
      }
    } catch (err) {
      useHarnessStore.getState().patchPending(projectId, id, { phase: 'error', error: ipcErrorText(err) });
      return;
    }
    if (!pendingTab(projectId, id)) return;
    await launchTerminal(projectId, id, harness, hostId ?? projectFolderHostOf(projectId), cwd, title);
    return;
  }
  let agentId: string;
  try {
    agentId = await agentCockpit.agent.start({ projectId, ...(hostId ? { hostId } : {}), cwd, harness, title,
      ...(place ? { place } : {}), ...(launchProfile ? { launchProfile: { expected: launchProfile } } : {}),
    });
  } catch (e) {
    // Main refused: the approval is not (or no longer) on record, so ask again instead of failing.
    if (isConsentRequired(e)) useHarnessStore.getState().patchPending(projectId, id, { phase: 'asking', error: '' });
    else useHarnessStore.getState().patchPending(projectId, id, { phase: 'error', error: ipcErrorText(e) });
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
    .replaceTab(projectId, id, { agentId, title, harness, sessionId: null, cwd, ...(hostId ? { hostId } : {}) });
}

/**
 * Open the harness's terminal UI for pending tab `id` on `hostId`: main creates the window there (and refuses with
 * its reason before creating anything), then the terminal tab takes the pending tab's place in the strip (and the
 * selection, when the pending tab was the shown one) and the pending tab goes. A tab closed meanwhile leaves the
 * terminal to the strip, unselected. Once main made the window nothing is retried (a retry would make a second one).
 */
async function launchTerminal(
  projectId: string,
  id: string,
  harness: HarnessId,
  hostId: string | null,
  cwd: string,
  title: string,
): Promise<void> {
  if (!hostId) {
    useHarnessStore.getState().patchPending(projectId, id, { phase: 'error', error: 'The project folder’s host is not known yet.' });
    return;
  }
  const pendingKey = `agent:${id}`;
  const takePlace = (tabId: string): void => {
    if (!pendingTab(projectId, id)) return;
    // Order first, then the tab: one batch, so no render sees the terminal outside the pending tab's slot.
    useWorkspaceTabsStore.getState().replaceKey(projectId, pendingKey, tabId);
    useHarnessStore.getState().removeTab(projectId, id);
  };
  try {
    await openHarnessTerminalOnHost(
      projectId,
      hostId,
      harnessSpec(harness, cwd, null),
      title,
      () => activeProjectIdOf() === projectId,
      takePlace,
    );
  } catch (e) {
    if (!pendingTab(projectId, id)) return;
    // Main refused before creating anything: the approval is not (or no longer) on record, so ask again.
    if (isConsentRequired(e)) useHarnessStore.getState().patchPending(projectId, id, { phase: 'asking', error: '' });
    else useHarnessStore.getState().patchPending(projectId, id, { phase: 'error', error: ipcErrorText(e) });
    return;
  }
  // The window exists; its tab was not placed (the project is not on screen, or it is not listed yet): it joins the
  // strip when it is listed.
  if (pendingTab(projectId, id)) useHarnessStore.getState().removeTab(projectId, id);
}

/** Cancel / close of a pending tab: nothing to end, the tab just goes. */
export function cancelPending(projectId: string, id: string): void {
  useHarnessStore.getState().removeTab(projectId, id);
}
