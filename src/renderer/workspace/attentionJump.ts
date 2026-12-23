/**
 * "Jump to next that needs me" (docs/design/unified-tabs.md "Attention, jump and notification";
 * docs/design/ui-host-project-model.md "Attention inbox"). The command goes to the next agent tab of the ACTIVE
 * project that needs the user (in strip order, wrapping, starting after the active tab). When none is left there
 * besides the one on screen, it goes to the longest-waiting need in another project (the attention inbox's items)
 * and says so in the status bar. A tab is selected through the same path a click on it uses, and the waiting
 * request's card gets the focus. Nothing outside the unified tab group is revealed, activated or focused.
 */
import { useProjectsStore } from '../providerClient';
import { useAttentionStore } from '../agent/attentionStore';
import { oldestNeedElsewhere, useInboxStore } from '../agent/inboxStore';
import { openNeedingTab } from '../agent/attentionNotifier';
import type { InboxItem } from '@shared/agent/inbox';
import { useJumpCueStore } from '../attention/jumpCueStore';
import { projectLabelOf, windowNameOf } from '../attention/inboxNames';
import { unifiedSelectHandle } from './unifiedTabNav';

export type JumpOutcome = 'jumped' | 'none' | 'unavailable';

/** The agent tab ids of a project, in strip order, whose host needs the user. */
export function tabsNeedingYou(projectId: string, order: readonly string[]): string[] {
  const byAgent = useAttentionStore.getState().byProject[projectId]?.byAgent ?? {};
  return order.filter((id) => id.startsWith('agent:') && byAgent[id.slice('agent:'.length)]?.state === 'needs-you');
}

/** The tab to jump to from `activeId`: the next needing tab after it in `order`, wrapping (possibly itself). */
export function nextNeedingTab(order: readonly string[], needing: readonly string[], activeId: string | null): string | null {
  if (needing.length === 0) return null;
  const at = activeId ? order.indexOf(activeId) : -1;
  const wanted = new Set(needing);
  for (let step = 1; step <= order.length; step += 1) {
    const id = order[(at + step + order.length) % order.length]!;
    if (wanted.has(id)) return id;
  }
  return needing[0] ?? null;
}

/**
 * Go to an inbox item's window: switch project when it is another one (an explicit user act), select the tab, and
 * focus the waiting request's card for a need. The status bar says where it went.
 */
export function goToInboxItem(item: Pick<InboxItem, 'kind' | 'projectId' | 'agentId' | 'name' | 'harness'>): void {
  openNeedingTab(item.projectId, item.agentId, item.kind === 'need' ? { focusRequest: true } : undefined);
  useJumpCueStore.getState().announce(`Went to ${windowNameOf(item)} in ${projectLabelOf(item.projectId)}`);
}

export function jumpToNextNeedingYou(): JumpOutcome {
  const projectId = useProjectsStore.getState().activeId;
  const handle = projectId ? unifiedSelectHandle(projectId) : null;
  let needing: string[] = [];
  let active: string | null = null;
  if (projectId && handle) {
    const order = handle.order();
    active = handle.activeId();
    needing = tabsNeedingYou(projectId, order);
    const others = needing.filter((id) => id !== active);
    const target = nextNeedingTab(order, others, active);
    if (target) {
      handle.select(target, { focusRequest: true });
      return 'jumped';
    }
  }
  // None left here: the longest-waiting need in another project.
  const elsewhere = oldestNeedElsewhere(useInboxStore.getState().items, projectId);
  if (elsewhere) {
    goToInboxItem(elsewhere);
    return 'jumped';
  }
  if (!projectId || !handle) return 'unavailable';
  // Only the tab on screen needs the user: bring the focus back to its request.
  if (active && needing.includes(active)) {
    handle.select(active, { focusRequest: true });
    return 'jumped';
  }
  return 'none';
}
