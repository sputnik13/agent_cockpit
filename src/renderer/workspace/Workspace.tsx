import type { FunctionComponent } from 'react';
import {
  DockviewReact,
  type DockviewApi,
  type DockviewReadyEvent,
  type DockviewTheme,
  type IDockviewHeaderActionsProps,
  type IDockviewPanelProps,
} from 'dockview-react';

// Dockview's base chrome styles plus the cockpit theme overrides. Importing
// here keeps the host self-contained: any consumer rendering <Workspace />
// gets the themed Dockview without managing CSS load order itself.
import 'dockview-react/dist/styles/dockview.css';
import './dockview-theme.css';
import { GroupHeaderActions } from './GroupHeaderActions';

/**
 * Cockpit Dockview theme descriptor.
 *
 * `className` points at the `.dockview-theme-agent-cockpit` rule in
 * `dockview-theme.css`, which sets dockview's `--dv-*` custom properties to the
 * cockpit design tokens. dockview-react applies this class to its root and the
 * drag overlay so all chrome inherits the cockpit palette.
 */
export const agentCockpitDockviewTheme: DockviewTheme = {
  name: 'agent-cockpit',
  className: 'dockview-theme-agent-cockpit',
};

export interface WorkspaceProps {
  /** Panel components keyed by the name referenced when adding panels. */
  components: Record<string, FunctionComponent<IDockviewPanelProps>>;
  /** Fired once the Dockview API is ready; consumers add panels here. */
  onReady: (event: DockviewReadyEvent) => void;
  /** Optional extra class names appended to the themed host root. */
  className?: string;
  /** The right end of every group header (default: the project workbench's, with the maximise control). */
  headerActions?: FunctionComponent<IDockviewHeaderActionsProps>;
}

/** What a drag carries, as far as the guard needs it (dockview's `PanelTransfer`). */
interface DragOrigin {
  viewId: string;
}

/** True when a drag comes from a panel or group of ANOTHER dock instance in this window. */
export function isForeignDrag(origin: DragOrigin | undefined, api: Pick<DockviewApi, 'id'>): boolean {
  return origin !== undefined && origin.viewId !== api.id;
}

/**
 * Panels have one home (docs/design/ui-global-area.md "Structure"): a panel is never dragged from one dock into the
 * other. Dockview (4.13) already refuses another instance's drag: its root drop target refuses it, and a group's own
 * target hands it to `onUnhandledDragOverEvent`, which nothing here accepts. This refuses it at both group seams too
 * (defence in depth), so the rule does not rest on no handler ever accepting one.
 */
export function refuseForeignDrops(
  api: Pick<DockviewApi, 'id' | 'onWillShowOverlay' | 'onWillDrop'>,
): { dispose(): void } {
  const overlay = api.onWillShowOverlay((e) => {
    if (isForeignDrag(e.getData() ?? undefined, api)) e.preventDefault();
  });
  const drop = api.onWillDrop((e) => {
    if (isForeignDrag(e.getData() ?? undefined, api)) e.preventDefault();
  });
  return {
    dispose: () => {
      overlay.dispose();
      drop.dispose();
    },
  };
}

/**
 * Thin, reusable themed Dockview host.
 *
 * It applies the cockpit theme and forwards `components` / `onReady` straight
 * through to {@link DockviewReact}. Layout presets, flip, and persistence are
 * intentionally out of scope and handled by separate consumers.
 */
export function Workspace({
  components,
  onReady,
  className,
  headerActions = GroupHeaderActions,
}: WorkspaceProps): JSX.Element {
  const hostClassName = ['agent-cockpit-workspace', agentCockpitDockviewTheme.className, className]
    .filter(Boolean)
    .join(' ');

  return (
    <DockviewReact
      className={hostClassName}
      theme={agentCockpitDockviewTheme}
      components={components}
      // One header row per group: the active panel's actions sit at the right end of Dockview's own header.
      rightHeaderActionsComponent={headerActions}
      onReady={(event) => {
        refuseForeignDrops(event.api);
        onReady(event);
      }}
    />
  );
}

export default Workspace;

export type { DockviewApi, DockviewReadyEvent };
