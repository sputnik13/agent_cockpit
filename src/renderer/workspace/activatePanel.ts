import type { DockviewApi, IDockviewPanel } from 'dockview-react';

/**
 * Make `panel` the active Dockview panel without re-rendering it when it is already its group's visible tab.
 *
 * `panel.api.setActive()` on the panel its group already shows makes Dockview (4.13) render that panel again: the
 * group's content container removes the panel's element from the page and appends it back. Taking an element out of
 * the page loses the scroll position of everything inside it, with no scroll event: an agent transcript that was
 * following its end showed its first row after Ctrl+` (local_repo_explorer-tqme.54), and any list inside a panel
 * reopened from the Panels menu went back to its top. So for the shown tab only the group is activated, which fires
 * the same active-panel change; a hidden tab is still shown by `setActive()`. A maximized other group is left first,
 * as `setActive()` does.
 */
export function activatePanel(api: DockviewApi, panel: IDockviewPanel): void {
  if (panel.group.activePanel !== panel) {
    panel.api.setActive();
    return;
  }
  if (api.hasMaximizedGroup() && !panel.api.isMaximized()) api.exitMaximizedGroup();
  panel.group.api.setActive();
}

/** Whether `panel` is on screen: its group's shown tab, with no other group maximized over it. */
export function isPanelShown(api: DockviewApi, panel: IDockviewPanel): boolean {
  return panel.group.activePanel === panel && !(api.hasMaximizedGroup() && !panel.api.isMaximized());
}

/**
 * Bring `panel` on screen when it is not (a background tab of its group, or behind another maximized group), through
 * `activatePanel`; a panel already on screen is left exactly as it is (no activation, so no focus move). Returns
 * whether it was brought on screen.
 */
export function revealPanel(api: DockviewApi, panel: IDockviewPanel): boolean {
  if (isPanelShown(api, panel)) return false;
  activatePanel(api, panel);
  return true;
}
