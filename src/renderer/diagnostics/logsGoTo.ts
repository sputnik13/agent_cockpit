/**
 * "Go to window" and "Open Hosts" from the Logs view (docs/design/ui-ux-revamp.md, package 15), handled in the main
 * window. Main forwards the request here and brings this window to the front; the Logs view is left as it was.
 *
 * Go to window activates the entry's project (an explicit user act, as a click on its tab) and, when the entry names
 * a window, selects that tab through the same path a click on the strip uses (`unifiedSelectHandle`). A tab id names
 * a terminal as `term:<backend>:<epoch>:<id>` and an agent as `agent:<id>`; the entry carries the backend's own id
 * (the epoch changes across reconnects), so the tab is found by that id. A project or tab that is gone changes
 * nothing beyond what still exists, and the status bar says so (`useJumpCueStore`).
 */
import type { LogsGoTo, LogWindowKind } from '@shared/logs';
import { useProjectsStore } from '../providerClient';
import { useHostsStore } from '../hosts/hostsStore';
import { useJumpCueStore } from '../attention/jumpCueStore';
import { unifiedSelectHandle } from '../workspace/unifiedTabNav';

/** How long to wait for the project's tab strip to list the tab after switching project. */
const FIND_TAB_MS = 3000;
const FIND_TAB_STEP_MS = 100;

/** The strip tab id that is the window an entry names, among `order`; null when none is. */
export function findWindowTab(order: readonly string[], window: string, kind?: LogWindowKind): string | null {
  if (kind !== 'terminal') {
    const agent = `agent:${window}`;
    if (order.includes(agent)) return agent;
    if (kind === 'agent') return null;
  }
  return order.find((id) => id.startsWith('term:') && id.slice(id.lastIndexOf(':') + 1) === window) ?? null;
}

function announce(text: string): void {
  useJumpCueStore.getState().announce(text);
}

/** Select the window once the project's strip lists it; give up after {@link FIND_TAB_MS}. */
function selectWhenListed(projectId: string, window: string, kind: LogWindowKind | undefined, name: string): void {
  const started = Date.now();
  const attempt = (): void => {
    // The user moved to another project meanwhile: never pull them back.
    if (useProjectsStore.getState().activeId !== projectId) return;
    const handle = unifiedSelectHandle(projectId);
    const tab = handle ? findWindowTab(handle.order(), window, kind) : null;
    if (handle && tab) {
      handle.select(tab);
      announce(`Went to the window in ${name}`);
      return;
    }
    if (Date.now() - started >= FIND_TAB_MS) {
      announce(`That window is no longer open in ${name}`);
      return;
    }
    setTimeout(attempt, FIND_TAB_STEP_MS);
  };
  attempt();
}

export function handleLogsGoTo(target: LogsGoTo): void {
  if (target.target === 'hosts') {
    useHostsStore.getState().setDialogOpen(true);
    return;
  }
  const projects = useProjectsStore.getState();
  const project = projects.projects.find((p) => p.id === target.projectId);
  if (!project) {
    announce('That project is no longer in the app');
    return;
  }
  const done = (): void => {
    if (target.window) selectWhenListed(project.id, target.window, target.windowKind, project.label);
    else announce(`Went to ${project.label}`);
  };
  if (projects.activeId === project.id) {
    done();
    return;
  }
  void projects
    .activate(project.id)
    .then(done)
    .catch(() => announce(`Could not switch to ${project.label}`));
}

/** Listen for the Logs window's requests (main window only). Returns the unsubscribe. */
export function initLogsGoTo(): () => void {
  const on = window.api?.events?.onLogsGoTo;
  return typeof on === 'function' ? on(handleLogsGoTo) : () => {};
}
