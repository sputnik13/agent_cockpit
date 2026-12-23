/**
 * The All projects area's dock (docs/design/ui-global-area.md): a second, separate themed Dockview instance beside the
 * project workbench. Its content, arrangement and keyboard focus do not change when the active project changes.
 *
 * - **Its own registry.** A panel's area is fixed in code: the area's panels use their own component name
 *   (`global-panel-host`) and ids distinct from every project panel, so no project layout can hold one and no area
 *   arrangement can hold a project panel. A drag from the other dock is refused (`refuseForeignDrops`).
 * - **One saved value.** The arrangement is saved into `agent-cockpit:global-area:v1` on a layout change, never while
 *   the area is hidden or its dock has no box (a hidden area is 0 by 0: that is no observation). A panel id this build
 *   does not know is left out on load; an arrangement that cannot be restored gives the default (Attention).
 * - **Never project focus memory.** Unlike the workbench, the area's activation events never `writeFocus`; a genuine
 *   tab change moves the keyboard through the same seam (`focusPanel`), and restoring is suppressed.
 * - **Mounted while hidden.** The dock stays mounted when the area hides (its box is `display: none`, which Dockview
 *   does not lay out), so a list position survives hiding.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, type FunctionComponent } from 'react';
import type { IDockviewPanelProps, SerializedDockview } from 'dockview-react';
import { Workspace, type DockviewApi, type DockviewReadyEvent } from '../workspace/Workspace';
import { AreaGroupHeaderActions } from '../workspace/GroupHeaderActions';
import { makePanelHost } from '../workspace/panels';
import { activatePanel } from '../workspace/activatePanel';
import { focusPanel, focusPanelForce, withFocusSuppressed } from '../workspace/panelFocus';
import { GLOBAL_PANEL_TITLES, GlobalPanelIds, isGlobalPanelId, type GlobalPanelId } from '../workspace/panelIds';
import { GlobalAttentionPanel } from './GlobalAttentionPanel';
import { GlobalHostsPanel } from './GlobalHostsPanel';
import { hideGlobalArea, useGlobalAreaStore } from './globalAreaStore';
import { readGlobalAreaRecord, saveGlobalAreaRecord } from './record';

/** The area's Dockview component name: distinct from the workbench's `panel-host`. */
export const GLOBAL_PANEL_COMPONENT = 'global-panel-host';

const GLOBAL_REGISTRY: Record<GlobalPanelId, FunctionComponent> = {
  [GlobalPanelIds.attention]: GlobalAttentionPanel,
  [GlobalPanelIds.hosts]: GlobalHostsPanel,
};

export const globalDockviewComponents: Record<string, FunctionComponent<IDockviewPanelProps>> = {
  [GLOBAL_PANEL_COMPONENT]: makePanelHost(GLOBAL_REGISTRY, { maximize: false }) as FunctionComponent<IDockviewPanelProps>,
};

export function globalPanelOptions(id: GlobalPanelId): {
  id: GlobalPanelId;
  component: typeof GLOBAL_PANEL_COMPONENT;
  params: { panelId: GlobalPanelId };
  title: string;
} {
  return { id, component: GLOBAL_PANEL_COMPONENT, params: { panelId: id }, title: GLOBAL_PANEL_TITLES[id] };
}

/**
 * Restore the area's arrangement from its saved form: unknown panel ids (a newer build's) are left out, and an
 * arrangement that cannot be restored, or holds no panel, gives the default (Attention).
 */
export function restoreArrangement(api: DockviewApi, arrangement: unknown): void {
  if (arrangement) {
    try {
      api.fromJSON(arrangement as SerializedDockview);
    } catch {
      api.clear();
    }
  }
  for (const panel of [...api.panels]) {
    if (!isGlobalPanelId(panel.id)) api.removePanel(panel);
  }
  if (api.panels.length === 0) api.addPanel(globalPanelOptions(GlobalPanelIds.attention));
}

/**
 * Save the arrangement, unless the area is hidden or its dock has never been laid out (0 by 0). Returns whether it
 * saved.
 */
export function persistArrangement(api: DockviewApi): boolean {
  if (!useGlobalAreaStore.getState().shown) return false;
  if (!(api.width > 0 && api.height > 0)) return false;
  saveGlobalAreaRecord({ arrangement: api.toJSON() });
  return true;
}

/** Tell the store which panels the area holds and whether Attention is its group's visible tab (only on change). */
function publish(api: DockviewApi): void {
  const openPanels = api.panels.map((p) => p.id).filter(isGlobalPanelId);
  const attention = api.getPanel(GlobalPanelIds.attention);
  const attentionVisible = !!attention && attention.api.isVisible;
  const cur = useGlobalAreaStore.getState();
  const same = openPanels.length === cur.openPanels.length && openPanels.every((id, i) => id === cur.openPanels[i]);
  if (same && attentionVisible === cur.attentionVisible) return;
  useGlobalAreaStore.setState({ ...(same ? {} : { openPanels }), attentionVisible });
}

/** Apply (and clear) a show's pending request, once the dock is ready and the area is shown. */
function applyRequest(): void {
  const { shown, request, dock } = useGlobalAreaStore.getState();
  if (!request || !dock || !shown) return;
  useGlobalAreaStore.setState({ request: null });
  if (request.panel) dock.openPanel(request.panel, { focus: request.focus });
  else if (request.focus) dock.focusActive();
}

/** The mounted area dock's api (one area per window); test-only, so a test can lay the jsdom dock out. */
let mountedApi: DockviewApi | null = null;
export function globalAreaApiForTest(): DockviewApi | null {
  return mountedApi;
}

export function GlobalArea(): JSX.Element {
  const apiRef = useRef<DockviewApi | null>(null);
  const requestNonce = useGlobalAreaStore((s) => s.request?.nonce ?? 0);
  const shown = useGlobalAreaStore((s) => s.shown);
  // Clearing for a reset removes every panel; that is not "the user closed the last panel".
  const resettingRef = useRef(false);

  const onReady = useCallback((event: DockviewReadyEvent) => {
    const api = event.api;
    apiRef.current = api;
    mountedApi = api;
    withFocusSuppressed(() => restoreArrangement(api, readGlobalAreaRecord().arrangement));
    publish(api);
    api.onDidLayoutChange(() => {
      publish(api);
      persistArrangement(api);
    });
    // The event replays the current panel on subscribe: start from it, so mounting moves no focus.
    let lastActivePanelId: string | null = api.activePanel?.id ?? null;
    api.onDidActivePanelChange((panel) => {
      publish(api);
      if (!panel) {
        lastActivePanelId = null;
        return;
      }
      if (panel.id !== lastActivePanelId) {
        lastActivePanelId = panel.id;
        if (isGlobalPanelId(panel.id)) focusPanel(panel.id);
      }
    });
    // Closing the last panel hides the area; showing it again restores Attention (showGlobalArea).
    api.onDidRemovePanel(() => {
      publish(api);
      if (!resettingRef.current && api.panels.length === 0) hideGlobalArea();
    });
    api.onDidAddPanel(() => publish(api));

    useGlobalAreaStore.setState({
      dock: {
        openPanel(id, { focus }) {
          const existing = api.getPanel(id);
          const open = (): void => {
            if (existing) activatePanel(api, existing);
            else api.addPanel(globalPanelOptions(id));
          };
          if (focus) {
            open();
            focusPanelForce(id);
          } else {
            withFocusSuppressed(open);
          }
          publish(api);
        },
        closePanel(id) {
          api.getPanel(id)?.api.close();
        },
        reset() {
          resettingRef.current = true;
          try {
            withFocusSuppressed(() => {
              api.clear();
              api.addPanel(globalPanelOptions(GlobalPanelIds.attention));
            });
          } finally {
            resettingRef.current = false;
          }
          publish(api);
          persistArrangement(api);
        },
        focusActive() {
          const id = api.activePanel?.id;
          if (id && isGlobalPanelId(id)) focusPanelForce(id);
        },
      },
    });
    applyRequest();
  }, []);

  // The dock's controls go with it.
  useEffect(
    () => () => {
      mountedApi = null;
      useGlobalAreaStore.setState({ dock: null, openPanels: [], attentionVisible: false });
    },
    [],
  );

  // A show's request (a panel to bring forward, the keyboard to move in) is applied after the commit that shows the
  // area; on the first show the dock applies it once it is ready (onReady).
  useLayoutEffect(() => {
    if (requestNonce !== 0 && shown) applyRequest();
  }, [requestNonce, shown]);

  return (
    <div className="h-full min-h-0" data-dock-area="global">
      <Workspace components={globalDockviewComponents} onReady={onReady} headerActions={AreaGroupHeaderActions} />
    </div>
  );
}
