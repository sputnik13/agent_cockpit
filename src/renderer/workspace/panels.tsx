import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type FunctionComponent,
} from 'react';
import type { IDockviewPanelProps } from 'dockview-react';
import { registerPanelFocus } from './panelFocus';
import { PanelFocusProvider } from './panelFocusContext';
import { BeadsPanel, TaskDetail } from '../beads';
import { ChangesPanel } from '../changes';
import { ContentTabs, ContentViewer } from '../content';
import { ExplorerPanel } from '../explorer';
import { RunPanel } from '../run';
import { TerminalWorkspace } from './TerminalWorkspace';
import { NotesPanel } from '../notes';
import { AttentionPanel } from '../attention/AttentionPanel';
import { PanelFullscreenProvider, PanelHeaderSlotProvider, StateBlock } from '../ui';
import { registerPanelHeaderSlot } from './panelHeaderSlots';
import { useProjectsStore } from '../providerClient';
import { PanelIds, type AnyPanelId, type PanelId } from './panelIds';

/**
 * Content panel host: renders the active project's open content tabs. Exported
 * for the store -> panel reactivity integration test.
 *
 * `ContentTabs` subscribes to the per-project tabs slice directly (not the
 * stable `selectionFor` action) so the panel re-renders when the active
 * project's tabs change. Selecting `s.selectionFor` returned the same function
 * identity on every store update, so zustand never re-rendered the panel after
 * a selection write and the Content panel stayed empty/stale until an unrelated
 * render happened to flush it.
 */
export function ContentPanelHost(): JSX.Element {
  const activeId = useProjectsStore((s) => s.activeId);
  if (!activeId) return <ContentViewer selection={null} />;
  // Keyed by project so one project's tab state never carries into another's.
  return <ContentTabs key={activeId} projectId={activeId} />;
}

const REGISTRY: Record<PanelId, FunctionComponent> = {
  [PanelIds.terminal]: TerminalWorkspace,
  [PanelIds.content]: ContentPanelHost,
  [PanelIds.changes]: ChangesPanel,
  [PanelIds.beads]: BeadsPanel,
  [PanelIds.taskDetail]: TaskDetail,
  [PanelIds.run]: RunPanel,
  [PanelIds.notes]: NotesPanel,
  [PanelIds.explorer]: ExplorerPanel,
  [PanelIds.attention]: AttentionPanel,
};

/**
 * The Dockview panel host for one registry. The project workbench and the All projects area each have their own
 * registry (a panel is in exactly one; docs/design/ui-global-area.md "How a panel gets its area"), and both get the
 * same keyboard-focus seam and header slot. `maximize` is off in the All projects area: its panels have no maximise
 * control (a project group's maximise fills the project area only).
 */
export function makePanelHost(
  registry: Partial<Record<string, FunctionComponent>>,
  opts: { maximize: boolean } = { maximize: true },
): FunctionComponent<IDockviewPanelProps<{ panelId: AnyPanelId }>> {
  const Host = (props: IDockviewPanelProps<{ panelId: AnyPanelId }>): JSX.Element => {
    const { api, containerApi } = props;
    // Re-render when any group's maximize state changes so the header control
    // reflects the live state, even when maximize/restore is driven elsewhere.
    const [, force] = useReducer((n: number) => n + 1, 0);
    useEffect(() => {
      const sub = containerApi.onDidMaximizedGroupChange(() => force());
      return () => sub.dispose();
    }, [containerApi]);
    const isMaximized = api.isMaximized();
    const fullscreen = useMemo(
      () => ({
        isMaximized,
        toggle: () => (api.isMaximized() ? api.exitMaximized() : api.maximize()),
      }),
      [api, isMaximized],
    );
    const panelId = props.params.panelId;
    const Comp = registry[panelId];

    // Keyboard-focus seam: a focusable wrapper root + a registered focus handler.
    // A panel may override the default (terminal -> xterm, run -> input) via the
    // PanelFocusProvider; otherwise the default focuses the wrapper, but only when
    // focus is not already inside the panel (so clicking an inner element is not
    // refocused away).
    const rootRef = useRef<HTMLDivElement>(null);
    // The panel's actions render in its group header (docs/design/ui-ux-revamp.md, package 6): this element
    // is the panel's part of that header, shown by GroupHeaderActions while the panel is the group's active one.
    // It belongs to the panel: focus inside it is focus inside the panel.
    const [headerSlot] = useState(() => {
      const el = document.createElement('div');
      el.className = 'ac-panel-header-slot flex h-full flex-none items-center';
      el.dataset.panelHeaderSlot = panelId;
      return el;
    });
    useEffect(() => registerPanelHeaderSlot(api.id, headerSlot), [api.id, headerSlot]);
    // Focus entering the panel's content makes its group the active one (Dockview does that for the content
    // element); the header actions were content before they moved, so focus entering them does the same.
    useEffect(() => {
      const onFocusIn = (): void => {
        if (!api.group.api.isActive) api.group.api.setActive();
      };
      headerSlot.addEventListener('focusin', onFocusIn);
      return () => headerSlot.removeEventListener('focusin', onFocusIn);
    }, [api, headerSlot]);
    const overrideRef = useRef<(() => void) | null>(null);
    const setFocusOverride = useCallback((handler: (() => void) | null) => {
      overrideRef.current = handler;
    }, []);
    useEffect(
      () =>
        registerPanelFocus(panelId, () => {
          if (overrideRef.current) {
            overrideRef.current();
            return;
          }
          const root = rootRef.current;
          const at = document.activeElement;
          if (root && !root.contains(at) && !headerSlot.contains(at)) root.focus();
        }),
      [panelId, headerSlot],
    );

    const content = (
      <PanelHeaderSlotProvider value={headerSlot}>
        <PanelFocusProvider value={setFocusOverride}>
          <div
            ref={rootRef}
            tabIndex={-1}
            data-panel-id={panelId}
            className="h-full min-h-0 outline-none"
          >
            {Comp ? <Comp /> : <StateBlock kind="error" title="Unknown panel" detail={panelId} />}
          </div>
        </PanelFocusProvider>
      </PanelHeaderSlotProvider>
    );
    return opts.maximize ? <PanelFullscreenProvider value={fullscreen}>{content}</PanelFullscreenProvider> : content;
  };
  return Host;
}

const PanelHost = makePanelHost(REGISTRY);

export const dockviewComponents: Record<string, FunctionComponent<IDockviewPanelProps>> = {
  'panel-host': PanelHost as FunctionComponent<IDockviewPanelProps>,
};
