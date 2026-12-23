/**
 * The optional OS notification for a NEW need (docs/design/unified-tabs.md
 * "Attention, jump and notification"): off by default (`agentNotify`), raised only while the window is not
 * focused, once per live push that raises a session's pending count above the last known
 * count (never for a snapshot, a repeat, an answer, or the same need coming back after a
 * reattach's `unknown`). The text names the harness, the directory and the project label and
 * nothing from the conversation: no session title (the harness derives it from the prompt),
 * no request title, no command; it is visible on a lock screen.
 *
 * The notification itself is raised by MAIN (`agent.notifyNeed`: Electron's `Notification`,
 * which works while the window is hidden; main re-checks the setting). A click makes main
 * focus the window and send `onAgentNotifyOpen`; this module then selects that tab, switching
 * to its project first (an explicit user act; the jump command itself never crosses projects).
 *
 * The platform parts sit behind {@link NotifySeam} so tests never touch the bridge.
 */
import { HARNESS_LABELS } from '@shared/agent/types';
import { agentCockpit, useProjectsStore } from '../providerClient';
import { useSettingsStore } from '../settings';
import { clearUnifiedSelect, requestUnifiedSelect, type UnifiedSelectOptions } from '../workspace/unifiedTabNav';
import { onNewNeed } from './attentionStore';
import { useHarnessStore } from './harnessStore';

export interface NotifySeam {
  /** Whether this window has keyboard focus right now. */
  windowFocused: () => boolean;
  /** Ask main to raise the notification (it re-checks the setting). Never throws. */
  notify: (ref: { projectId: string; agentId: string }, text: { title: string; body: string }) => void;
  /** Subscribe to clicks on a notification; the handler gets the tab it names. Returns the unsubscribe. */
  onOpen: (handler: (ref: { projectId: string; agentId: string }) => void) => () => void;
}

const bridgeSeam: NotifySeam = {
  windowFocused: () => (typeof document === 'undefined' ? true : document.hasFocus()),
  notify: (ref, text) => {
    const agent = agentCockpit?.agent;
    if (!agent || typeof agent.notifyNeed !== 'function') return;
    void agent.notifyNeed(ref, text).catch(() => {});
  },
  onOpen: (handler) => {
    const events = agentCockpit?.events;
    if (!events || typeof events.onAgentNotifyOpen !== 'function') return () => {};
    return events.onAgentNotifyOpen(handler);
  },
};

let seam: NotifySeam = bridgeSeam;

/** Test-only: replace the platform seam; returns a restore function. */
export function setNotifySeamForTest(next: NotifySeam): () => void {
  seam = next;
  return () => {
    seam = bridgeSeam;
  };
}

const basename = (p: string | undefined): string => {
  const parts = (p ?? '').split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? '';
};

/** The notification's text for a tab. Built only from the harness id, the directory and the project label. */
export function needNotification(projectId: string, agentId: string): { title: string; body: string } {
  const tab = useHarnessStore.getState().byProject[projectId]?.tabs.find((t) => t.agentId === agentId);
  const project = useProjectsStore.getState().projects?.find((p) => p.id === projectId);
  const who = tab?.harness ? HARNESS_LABELS[tab.harness] : 'An agent';
  const where = [basename(tab?.cwd), project?.label].filter((x): x is string => !!x).join(' · ');
  return { title: `${who} needs you`, body: where };
}

/** How long a click-selection waits for its project's workspace to list the tab. */
export const HELD_SELECT_TTL_MS = 10_000;

/**
 * Select the tab a notification names, switching project first when it is another one. Main has
 * already brought the window to the front. The request is held until that project's workspace lists
 * the tab; it is dropped when the activation fails (so it cannot select later, unasked) and by the
 * store's TTL, and with the project's eviction.
 */
export function openNeedingTab(projectId: string, agentId: string, opts?: UnifiedSelectOptions): void {
  const select = (): void => requestUnifiedSelect(projectId, `agent:${agentId}`, HELD_SELECT_TTL_MS, opts);
  const projects = useProjectsStore.getState();
  if (projects.activeId === projectId) return select();
  select();
  void projects.activate(projectId).catch(() => clearUnifiedSelect(projectId));
}

/** Wire new needs to notifications and clicks to tab selection. The returned function unsubscribes. */
export function initAttentionNotifications(): () => void {
  const offNeed = onNewNeed((projectId, agentId) => {
    if (useSettingsStore.getState().settings.agentNotify !== true) return;
    if (seam.windowFocused()) return;
    seam.notify({ projectId, agentId }, needNotification(projectId, agentId));
  });
  const offOpen = seam.onOpen((ref) => openNeedingTab(ref.projectId, ref.agentId));
  return () => {
    offNeed();
    offOpen();
  };
}
