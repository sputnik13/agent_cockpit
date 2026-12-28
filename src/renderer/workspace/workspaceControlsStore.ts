import { create } from 'zustand';
import type { ColumnRatio, PresetName } from './presets';
import type { PanelId } from './panelIds';
import type { RevealOutcome } from './panelReveal';

/**
 * Bridge store for the workbench controls that live logically in
 * {@link CockpitWorkspace} (it owns the Dockview api, the current view, and the
 * preset/panel handlers) but are now rendered in the shell top bar
 * (`ProjectTabs`), far from it in the tree. CockpitWorkspace publishes its
 * current view + handlers here on mount/update; the top bar consumes them.
 *
 * `available` is false whenever no workbench is mounted (e.g. no active
 * project), so the top bar can disable the view/panels/reset controls instead of
 * calling into a torn-down api.
 *
 * `revealContent` is the one control the top bar does not use: the terminal
 * callback-open handler (`callbackOpen.ts`) reaches the workbench through it.
 */
interface WorkspaceControlsState {
  /** Current preset/view, mirrored from CockpitWorkspace. */
  view: PresetName;
  /** True while a Dockview workbench is mounted and the handlers are live. */
  available: boolean;
  /** Switch the active view/preset (persists + restores that view's layout). */
  choosePreset: (next: PresetName) => void;
  /** Reopen (or focus) a panel by id. */
  openPanel: (id: PanelId) => void;
  /** The panels the loaded layout holds now (the Layout menu's check marks), in layout order. */
  openPanels: PanelId[];
  /** Close a panel (as its tab's close button does); it stays reopenable from the Layout menu. */
  closePanel: (id: PanelId) => void;
  /** Reset the current view's layout to a column ratio. */
  resetTo: (ratio: ColumnRatio) => void;
  /**
   * Show the Content panel WITHOUT moving keyboard focus or activating its group
   * (a terminal's `cockpit open`; see panelReveal.ts). Unlike `openPanel` it never
   * hides the panel the user is working in. `projectId` is the project the open is
   * for: it is refused (`not-loaded`) while the workbench still shows another
   * project's layout.
   */
  revealContent: (projectId: string) => RevealOutcome;
  /**
   * Move keyboard focus into the project area's active panel (through the focus seam). The All projects area uses it
   * to give the keyboard back when it hides and the element that had it before is gone.
   */
  focusActivePanel: () => void;
  /**
   * Bring a panel of the loaded layout on screen when it is not (a background tab, or behind another maximized group),
   * as the Panels menu does; one on screen is left as it is. The create chords use it so a tab they open from another
   * panel is seen (`revealPanel`).
   */
  showPanel: (id: PanelId) => void;
}

const noop = (): void => {};

export const useWorkspaceControlsStore = create<WorkspaceControlsState>(() => ({
  view: 'edit',
  available: false,
  choosePreset: noop,
  openPanel: noop,
  openPanels: [],
  closePanel: noop,
  resetTo: noop,
  revealContent: () => 'unavailable',
  focusActivePanel: noop,
  showPanel: noop,
}));
