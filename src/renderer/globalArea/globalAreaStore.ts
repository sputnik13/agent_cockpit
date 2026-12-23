/**
 * The All projects area's state and commands (docs/design/ui-global-area.md).
 *
 * Shown or hidden, the dock side and the two sizes come from the area's one saved value (`record.ts`) and are saved
 * on every change; the arrangement is saved by the area's dock itself. The dock publishes its controls here when it
 * mounts (as the workbench publishes its controls in `workspaceControlsStore`), so the top bar, the Layout menu, the
 * chord and the inbox popover reach it without holding its Dockview api.
 *
 * Showing with the pointer (the toggle, the Layout menu) does not move the keyboard; showing with the chord or with
 * Dock in the popover does. Hiding while the area holds the keyboard gives it back (`areaFocus.ts`).
 */
import { create } from 'zustand';
import { GlobalPanelIds, isGlobalPanelId, type GlobalPanelId } from '../workspace/panelIds';
import { giveFocusBack, isFocusInGlobalArea, isInGlobalArea, noteFocusFrom, rememberFocusBeforeArea } from './areaFocus';
import {
  AREA_DEFAULT_HEIGHT,
  AREA_DEFAULT_WIDTH,
  isSideways,
  readGlobalAreaRecord,
  saveGlobalAreaRecord,
  type AreaSide,
} from './record';

/** What the area's dock offers once it is mounted. */
export interface GlobalAreaDock {
  /** Add the panel if the arrangement lacks it and make it its group's visible tab; `focus` moves the keyboard in. */
  openPanel(id: GlobalPanelId, opts: { focus: boolean }): void;
  /** Close the panel (as its tab's close button does). Closing the last one hides the area. */
  closePanel(id: GlobalPanelId): void;
  /** The default arrangement: Attention alone. */
  reset(): void;
  /** Move the keyboard into the dock's active panel. */
  focusActive(): void;
}

interface GlobalAreaState {
  shown: boolean;
  side: AreaSide;
  width: number;
  height: number;
  /**
   * The panels the area's arrangement holds, in layout order (the Layout menu's check marks). Before the dock is
   * first built, those its saved arrangement will restore.
   */
  openPanels: GlobalPanelId[];
  /** True while the area's Attention panel is the visible tab of its group (whether or not the area is shown). */
  attentionVisible: boolean;
  /** Published by the dock on mount; null until then. */
  dock: GlobalAreaDock | null;
  /**
   * What a show asked for, applied by the dock after the commit that shows the area (an element inside a
   * `display: none` box cannot take focus, and on the first show the dock is not mounted yet): make `panel` its
   * group's visible tab, and with `focus` move the keyboard in (to `panel`, or to the active panel). The dock
   * clears it once applied.
   */
  request: { nonce: number; panel: GlobalPanelId | null; focus: boolean } | null;
}

/**
 * The panels a saved arrangement holds, as the dock will restore it: its known panel ids, or Attention when it holds
 * none or there is none (the Layout menu's check marks before the dock is first built).
 */
export function panelsOfArrangement(arrangement: unknown): GlobalPanelId[] {
  const panels = typeof arrangement === 'object' && arrangement !== null ? (arrangement as { panels?: unknown }).panels : undefined;
  const ids =
    typeof panels === 'object' && panels !== null ? Object.keys(panels).filter(isGlobalPanelId) : [];
  return ids.length > 0 ? ids : [GlobalPanelIds.attention];
}

function initialState(): Omit<GlobalAreaState, 'dock'> {
  const rec = readGlobalAreaRecord();
  return {
    shown: rec.shown,
    side: rec.side,
    width: rec.width,
    height: rec.height,
    openPanels: panelsOfArrangement(rec.arrangement),
    attentionVisible: false,
    request: null,
  };
}

export const useGlobalAreaStore = create<GlobalAreaState>(() => ({ ...initialState(), dock: null }));

/** True while the docked Attention list is on screen: the area is shown and Attention is its group's visible tab. */
export const selectAttentionOnScreen = (s: Pick<GlobalAreaState, 'shown' | 'attentionVisible'>): boolean =>
  s.shown && s.attentionVisible;

function setShown(shown: boolean): void {
  if (useGlobalAreaStore.getState().shown === shown) return;
  useGlobalAreaStore.setState({ shown });
  saveGlobalAreaRecord({ shown });
}

let requestNonce = 0;

/**
 * Show the area. `focus` (the chord, Dock in the popover) moves the keyboard into it, to `panel` when given, and
 * remembers where the keyboard was so hiding gives it back. `panel` is made its group's visible tab.
 */
export function showGlobalArea(
  opts: { focus?: boolean; panel?: GlobalPanelId; returnTo?: HTMLElement | null } = {},
): void {
  // `returnTo`: where the keyboard was before a surface that is closing now (the inbox popover's Dock) took it.
  if (opts.focus) {
    if (opts.returnTo !== undefined) noteFocusFrom(opts.returnTo);
    else rememberFocusBeforeArea();
  }
  const s = useGlobalAreaStore.getState();
  // Shown again after its last panel closed: it holds Attention (a dock restoring an empty arrangement adds it too).
  const panel = opts.panel ?? (s.dock && s.openPanels.length === 0 ? GlobalPanelIds.attention : null);
  if (panel !== null || opts.focus) {
    requestNonce += 1;
    useGlobalAreaStore.setState({ request: { nonce: requestNonce, panel, focus: !!opts.focus } });
  }
  setShown(true);
}

/** Hide the area. Its panels stay mounted; the keyboard, if it was in the area, goes back. */
export function hideGlobalArea(): void {
  if (!useGlobalAreaStore.getState().shown) return;
  // Give the keyboard back first, while the element it goes to is laid out and the area still is.
  if (isFocusInGlobalArea()) giveFocusBack();
  setShown(false);
}

export function toggleGlobalArea(opts: { focus?: boolean } = {}): void {
  if (useGlobalAreaStore.getState().shown) hideGlobalArea();
  else showGlobalArea(opts);
}

/** Set the size for the current side (a width at the right or left, a height at the bottom). */
export function setGlobalAreaSize(px: number): void {
  const { side, width, height } = useGlobalAreaStore.getState();
  const size = Math.round(px);
  if (isSideways(side)) {
    if (size === width) return;
    useGlobalAreaStore.setState({ width: size });
    saveGlobalAreaRecord({ width: size });
  } else {
    if (size === height) return;
    useGlobalAreaStore.setState({ height: size });
    saveGlobalAreaRecord({ height: size });
  }
}

/** The default size for the current side (a double-click or Enter on the sash). */
export function restoreGlobalAreaDefaultSize(): void {
  const { side } = useGlobalAreaStore.getState();
  setGlobalAreaSize(isSideways(side) ? AREA_DEFAULT_WIDTH : AREA_DEFAULT_HEIGHT);
}

/** "Reset the area": the default arrangement (Attention) and the default sizes. Visibility and side stay. */
export function resetGlobalArea(): void {
  // The default arrangement is saved as none (the dock restores Attention), so a reset while the area is hidden, or
  // before its dock was ever built, sticks too; a shown dock saves its new arrangement over it.
  useGlobalAreaStore.setState({ width: AREA_DEFAULT_WIDTH, height: AREA_DEFAULT_HEIGHT });
  saveGlobalAreaRecord({ width: AREA_DEFAULT_WIDTH, height: AREA_DEFAULT_HEIGHT, arrangement: null });
  const { dock } = useGlobalAreaStore.getState();
  if (dock) dock.reset();
  else useGlobalAreaStore.setState({ openPanels: panelsOfArrangement(null) });
}

/** The Layout menu's per-panel item: add it (showing the area, keyboard unmoved) or close it. */
export function toggleGlobalPanel(id: GlobalPanelId): void {
  const s = useGlobalAreaStore.getState();
  // Before the dock is first built there is nothing to close: choosing a panel shows the area with it.
  if (s.dock && s.openPanels.includes(id)) {
    s.dock?.closePanel(id);
    return;
  }
  showGlobalArea({ panel: id });
}

/** True when the keyboard is inside the area's Attention panel. */
function focusInDockedInbox(): boolean {
  const at = typeof document !== 'undefined' ? document.activeElement : null;
  return !!at && isInGlobalArea(at) && at.closest(`[data-panel-id="${GlobalPanelIds.attention}"]`) !== null;
}

/**
 * The Attention button and ⇧⌘A while the docked list is on screen: move the keyboard into the list, or, when it is
 * already there, give it back. Returns false (the caller opens the popover as before) when the list is not on screen.
 */
export function toggleDockedInboxFocus(): boolean {
  if (!selectAttentionOnScreen(useGlobalAreaStore.getState())) return false;
  if (focusInDockedInbox()) {
    giveFocusBack();
    return true;
  }
  rememberFocusBeforeArea();
  useGlobalAreaStore.getState().dock?.openPanel(GlobalPanelIds.attention, { focus: true });
  return true;
}

/** Test-only: the state as on a fresh start (re-read from storage). */
export function resetGlobalAreaForTest(): void {
  useGlobalAreaStore.setState({ ...initialState(), dock: null });
}
