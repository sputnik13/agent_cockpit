/**
 * The right end of a Dockview group header (docs/design/ui-ux-revamp.md, "Panel groups", package 6):
 * the active panel's own actions (its header slot, see `panelHeaderSlots.ts`) and the group's
 * maximize/restore control. One header row per group: Dockview's tabs on the left, these on the right.
 *
 * Collapse rule: when the group is narrower than its tabs plus the actions, the actions move behind a
 * "More actions" button (a popover holding the same controls), so nothing is clipped and Dockview's
 * tabs keep their full titles. A panel whose actions fill the row (the terminal's tab strip) never
 * collapses; the strip handles its own overflow.
 */
import { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import type { IDockviewHeaderActionsProps } from 'dockview-react';
import { HEADER_FILL_ATTR, IconButton, MovableActions } from '../ui';
import { MaximizeIcon, RestoreIcon } from '../ui/icons';
import { panelHeaderSlot, subscribePanelHeaderSlots } from './panelHeaderSlots';

/** Header children that are neither Dockview's tabs nor the actions: their widths are taken first. */
const FIXED_PARTS = ':scope > .dv-pre-actions-container, :scope > .dv-left-actions-container';

/** What the actions may use: the header's width less the tabs' full width, the fixed parts and the controls here. */
function availableWidth(root: HTMLElement): number | null {
  const header = root.closest('.dv-tabs-and-actions-container');
  // A header with no box (not laid out, or hidden) says nothing about the room: keep the current form.
  if (!(header instanceof HTMLElement) || header.clientWidth === 0) return null;
  const tabs = header.querySelector<HTMLElement>('.dv-tabs-container');
  let used = tabs ? tabs.scrollWidth : 0;
  header.querySelectorAll<HTMLElement>(FIXED_PARTS).forEach((el) => (used += el.offsetWidth));
  // Dockview's own overflow list of its tabs sits in the same right container, before this part.
  const overflow = header.querySelector<HTMLElement>('.dv-tabs-overflow-dropdown-root');
  if (overflow) used += overflow.offsetWidth;
  // The controls that always stay (maximize) and this part's padding.
  root.querySelectorAll<HTMLElement>('[data-group-fixed]').forEach((el) => (used += el.offsetWidth));
  return header.clientWidth - used - 16;
}

export function GroupHeaderActions(props: IDockviewHeaderActionsProps): JSX.Element {
  return <HeaderActions {...props} maximize />;
}

/**
 * The same right end for a group of the All projects area (docs/design/ui-global-area.md): the active panel's actions
 * and the words "All projects" (dropped first when the row is narrow), and no maximise control.
 */
export function AreaGroupHeaderActions(props: IDockviewHeaderActionsProps): JSX.Element {
  return <HeaderActions {...props} maximize={false} areaLabel="All projects" />;
}

function HeaderActions({
  api,
  containerApi,
  activePanel,
  panels,
  maximize,
  areaLabel,
}: IDockviewHeaderActionsProps & { maximize: boolean; areaLabel?: string }): JSX.Element {
  // A slot may register after this header renders (the panel's content mounts later).
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  useEffect(() => subscribePanelHeaderSlots(refresh), []);
  // The maximize control follows the live state, also when maximize is driven elsewhere.
  useEffect(() => {
    const sub = containerApi.onDidMaximizedGroupChange(() => refresh());
    return () => sub.dispose();
  }, [containerApi]);

  const slot = panelHeaderSlot(activePanel?.id);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const naturalRef = useRef(0);
  const [collapsed, setCollapsed] = useState(false);
  const collapsedRef = useRef(collapsed);
  collapsedRef.current = collapsed;

  const panelKey = panels.map((p) => p.id).join('\n');
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root || !slot) {
      setCollapsed(false);
      return;
    }
    const measure = (): void => {
      if (slot.querySelector(`[${HEADER_FILL_ATTR}]`)) {
        setCollapsed(false);
        return;
      }
      // The natural width is read while the actions are inline (in the popover they wrap).
      if (!collapsedRef.current && root.contains(slot)) naturalRef.current = slot.offsetWidth;
      const available = availableWidth(root);
      if (available === null) return;
      setCollapsed(naturalRef.current > available);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    const header = root.closest('.dv-tabs-and-actions-container');
    if (header) ro.observe(header);
    const tabs = header?.querySelector('.dv-tabs-container');
    if (tabs) ro.observe(tabs);
    ro.observe(slot);
    return () => ro.disconnect();
  }, [slot, panelKey, collapsed]);

  const maximized = api.isMaximized();
  const panelTitle = activePanel?.title ?? activePanel?.id ?? 'panel';
  return (
    <div
      ref={rootRef}
      data-group-actions
      className="ac-group-actions flex h-full min-w-0 items-center gap-[4px] overflow-hidden px-[4px]"
    >
      <MovableActions node={slot} collapsed={collapsed} label={`More ${panelTitle} actions`} className="ac-group-actions-inline" />
      {areaLabel ? (
        // The area's name; it is the first thing to give way (it is not a fixed part).
        <span
          data-area-label
          className="ac-area-label min-w-0 shrink truncate px-[4px] text-[10px] font-semibold uppercase tracking-wide text-dim"
        >
          {areaLabel}
        </span>
      ) : null}
      {/* One maximize per group, for whichever panel is shown (it always stays in the row). */}
      {maximize ? (
        <span data-group-fixed className="flex shrink-0 items-center">
          <IconButton
            size="sm"
            label={maximized ? 'Restore panel' : 'Maximize panel'}
            onClick={() => (api.isMaximized() ? api.exitMaximized() : api.maximize())}
          >
            {maximized ? <RestoreIcon /> : <MaximizeIcon />}
          </IconButton>
        </span>
      ) : null}
    </div>
  );
}
