/**
 * What the user is told after asking to move a window (step 4, P4.6), shared by the Move to project dialog and a drop
 * on a project tab: the follow-up a refusal offers ({@link runRefusalAction}) and the drop's whole flow
 * ({@link moveByDrop}), which reports every outcome in a toast, a refusal with its reason and its follow-up. A drop
 * never fails silently.
 */
import type { WindowMoveResult } from '@shared/windows';
import { useProjectsStore } from '../providerClient';
import { useHostsStore } from '../hosts/hostsStore';
import { showToast, type ToastAction } from '../ui/Toast';
import { requestUnifiedNewTab, requestUnifiedSelect } from '../workspace/unifiedTabNav';
import type { StripTab } from '../workspace/useUnifiedStrip';
import {
  OTHER_HOST_REASON,
  currentMoveTargets,
  movedTabId,
  moveAvailability,
  moveWindowToProject,
  projectLabel,
  refreshWindowsOf,
  refusalAction,
  refusalSentence,
  type RefusalAction,
} from './windowMove';

/** How long a jump or a new tab asked for another project waits for its workspace. */
const HELD_MS = 10_000;

/**
 * Show `projectId`, then open a new tab of `kind` there (it is created once that project's workspace is up, connected).
 * When that does not happen within {@link HELD_MS} the request is dropped and a toast says so (never silently).
 */
export function openNewTabIn(projectId: string, kind: 'terminal' | NonNullable<StripTab['harness']>): void {
  requestUnifiedNewTab(projectId, kind, HELD_MS, () =>
    showToast({
      tone: 'error',
      message: kind === 'terminal' ? `A terminal could not be opened in ${projectLabel(projectId)}.` : `The session could not be started in ${projectLabel(projectId)}.`,
      detail: 'That project did not connect in time. Open it, then use + in its tabs.',
    }),
  );
  if (useProjectsStore.getState().activeId !== projectId) void useProjectsStore.getState().navigate(projectId).catch(() => {});
}

/** Where a refusal's follow-up acts. */
export interface RefusalContext {
  projectId: string;
  targetProjectId: string;
  /** The window's terminal scope (null for an agent window): what `refresh` reads again. */
  scopeId?: string | null;
  /** `choose-another`: show the choice of project again (the Move to project dialog for the tab). */
  chooseAnother?: () => void;
}

/** Do what a refusal's follow-up says. */
export function runRefusalAction(action: RefusalAction, ctx: RefusalContext): void {
  if (action.kind === 'new-there') openNewTabIn(ctx.targetProjectId, action.newTab);
  else if (action.kind === 'reconnect') void useProjectsStore.getState().reconnect(ctx.projectId).catch(() => {});
  else if (action.kind === 'refresh') void refreshWindowsOf(ctx.projectId, ctx.scopeId ?? null).catch(() => {});
  else if (action.kind === 'choose-another') ctx.chooseAnother?.();
  else useHostsStore.getState().setDialogOpen(true);
}

/** Show the moved window in its new project (the success toast's action). */
export function goToMovedWindow(result: Extract<WindowMoveResult, { ok: true }>): void {
  const tabId = movedTabId(result);
  if (tabId) requestUnifiedSelect(result.targetProjectId, tabId, HELD_MS);
  if (useProjectsStore.getState().activeId !== result.targetProjectId) {
    void useProjectsStore.getState().navigate(result.targetProjectId).catch(() => {});
  }
}

/** The success toast: the window keeps running, only the tab changed project; the user stays here. */
export function toastMoved(result: Extract<WindowMoveResult, { ok: true }>, label: string): void {
  const target = projectLabel(result.targetProjectId);
  showToast({
    tone: 'success',
    message: `Moved “${label}” to ${target}.`,
    detail: 'It keeps running; it is the last tab there.',
    actions: [{ label: `Go to ${target}`, onAction: () => goToMovedWindow(result) }],
  });
}

function toastRefused(message: string, action: RefusalAction | null, ctx: RefusalContext): void {
  // A follow-up that cannot act here (no way to show the choice again) is not offered.
  const usable = action && (action.kind !== 'choose-another' || ctx.chooseAnother) ? action : null;
  const actions: ToastAction[] = usable ? [{ label: usable.label, onAction: () => runRefusalAction(usable, ctx) }] : [];
  showToast({ tone: 'error', message: 'The window was not moved.', detail: message, ...(actions.length ? { actions } : {}) });
}

/**
 * A strip tab of `projectId` was dropped on the project tab of `targetProjectId`: check what can be checked here (a
 * tmux window, a tab that cannot move now, a target on another host), then ask main, and say what happened.
 * `chooseAnother` opens the Move to project dialog for the tab (the follow-up of a target that cannot take it).
 */
export async function moveByDrop(
  projectId: string,
  tab: StripTab,
  targetProjectId: string,
  chooseAnother?: () => void,
): Promise<WindowMoveResult> {
  const avail = moveAvailability(projectId, tab);
  const ctx: RefusalContext = {
    projectId,
    targetProjectId,
    scopeId: avail.offered ? avail.scopeId : null,
    ...(chooseAnother ? { chooseAnother } : {}),
  };
  if (!avail.offered) {
    // Not reached from the strip (a tab that can never move starts no window drag); kept so a caller is never silent.
    toastRefused(avail.reason, null, ctx);
    return { ok: false, reason: 'tmux-window', message: avail.reason };
  }
  if (avail.disabled) {
    const action = avail.refusal ? refusalAction(avail.refusal, tab, avail.scopeId === projectId) : null;
    toastRefused(avail.disabled, action, ctx);
    return { ok: false, reason: avail.refusal ?? 'invalid', message: avail.disabled };
  }
  const option = currentMoveTargets(projectId, avail.hostId).find((t) => t.projectId === targetProjectId);
  if (option?.refusal) {
    const message = `${projectLabel(targetProjectId)}: ${OTHER_HOST_REASON}`;
    toastRefused(message, refusalAction('other-host', tab, avail.scopeId === projectId), ctx);
    return { ok: false, reason: 'other-host', message };
  }
  const result = await moveWindowToProject(projectId, tab, targetProjectId);
  if (result.ok) toastMoved(result, tab.label);
  else {
    toastRefused(
      refusalSentence(result.reason, result.message),
      refusalAction(result.reason, tab, avail.scopeId === null || avail.scopeId === projectId),
      ctx,
    );
  }
  return result;
}
