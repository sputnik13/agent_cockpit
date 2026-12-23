/**
 * Presentational unified tab strip: terminal and agent tabs in one row, a type
 * glyph, inline rename (double-click or F2; Enter commits, Escape cancels), a close
 * control, native HTML5 drag-reorder, a `+` menu and an overflow menu.
 *
 * Accessibility (UT15): a tablist of `role=tab` elements with roving tabindex
 * (the selected tab is the one tab stop), ArrowLeft/Right/Home/End moving focus,
 * Enter/Space activating, F2 renaming and Delete closing. The tablist owns only
 * `role=tab` elements: each close button and the rename input are siblings of the
 * tablist (a CSS grid puts them in their tab's cell; the tablist is `display:
 * contents`), the button `tabIndex -1` with a visible focus ring. Overflow (UT14): the tab row scrolls horizontally, the
 * `+` stays pinned outside it, the active tab is scrolled into view, and a chevron
 * menu lists every tab only while the row overflows.
 *
 * No state beyond the rename draft, the drag source and the overflow flag; all
 * verbs come in as props (see `useUnifiedStrip`).
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { DropdownMenu, IconButton, MovableActions, PointMenu, cn, type MenuEntry } from '../ui';
import { HARNESS_IDS, HARNESS_LABELS, type HarnessId } from '@shared/agent/types';
import { HarnessIcon } from '../agent/HarnessIcon';
import { ChevronDownIcon, CloseIcon, PlusIcon, TerminalIcon } from '../ui/icons';
import type { NewTabKind, StripTab, TabContext } from './useUnifiedStrip';
import { HARNESS_TAB_SHORTCUTS, ariaShortcut, isMacPlatform, newWindowAriaShortcut, newWindowShortcutLabel, shortcutLabel } from './tabShortcuts';
import { HostChip, hostStateWord, type HostChipModel } from '../hosts/HostChip';
import { useHostsStore } from '../hosts/hostsStore';
import { LOCAL_HOST_ID, LOCAL_HOST_NAME, LOCAL_SHORT_CODE } from '@shared/hosts';
import type { ConnectionState } from '@shared/providers/types';
import { WINDOW_DRAG_TYPE, beginWindowDrag, endWindowDrag, endWindowDragOf } from '../windows/windowDrag';

/** Words for an agent tab's state: spoken after the label (not colour alone) and shown in the tooltip. */
export const ATTENTION_WORDS: Partial<Record<NonNullable<StripTab['attention']>, string>> = {
  'needs-you': 'needs you',
  running: 'running',
  ended: 'ended',
};

/**
 * The state mark of an agent tab. Each state has its own SHAPE and text, so it never relies on
 * colour: needs-you is a filled badge with "!", running a hollow pulsing ring, ended a small
 * square; the same words are in the tab's accessible name. A session main is starting again shows
 * the small word "Restoring…". Idle and unknown show nothing.
 */
function AttentionMark({ tab }: { tab: StripTab }): JSX.Element | null {
  // Main is starting the session again: a small status in words (the state itself is only `unknown` meanwhile).
  if (tab.type === 'agent' && tab.restoring) {
    return (
      <>
        <span aria-hidden="true" data-attention="restoring" className="shrink-0 text-[10px] leading-none text-dim">
          Restoring…
        </span>
        <span className="sr-only">, restoring</span>
      </>
    );
  }
  const word = tab.type === 'agent' && tab.attention ? ATTENTION_WORDS[tab.attention] : undefined;
  if (!word || !tab.attention) return null;
  return (
    <>
      {tab.attention === 'needs-you' ? (
        <span
          aria-hidden="true"
          data-attention="needs-you"
          className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full bg-warn text-[10px] font-bold leading-none text-bg"
        >
          !
        </span>
      ) : tab.attention === 'running' ? (
        <span
          aria-hidden="true"
          data-attention="running"
          className="h-2.5 w-2.5 shrink-0 animate-pulse rounded-full border-2 border-accent"
        />
      ) : (
        <span aria-hidden="true" data-attention="ended" className="h-2 w-2 shrink-0 rounded-[1px] bg-dim" />
      )}
      <span className="sr-only">, {word}</span>
    </>
  );
}

/**
 * The host chip of a tab in a project whose windows are on two or more hosts (step 4, P4.5): the host's code with the
 * state of the tab's own window (its attachment's, or the project's at its home). Native title: the tab has its own.
 */
function TabHostChip({ hostId, state }: { hostId: string; state: ConnectionState | null }): JSX.Element {
  const host = useHostsStore((s) => s.hosts.find((h) => h.hostId === hostId));
  const model: HostChipModel = host
    ? { ...host, state }
    : hostId === LOCAL_HOST_ID
      ? { name: LOCAL_HOST_NAME, shortCode: LOCAL_SHORT_CODE, hue: null, address: null, detail: null, since: null, state }
      : { name: 'another host', shortCode: '?', hue: null, address: null, detail: null, since: null, state };
  return <HostChip host={model} tooltip={false} />;
}

/** Whether a tab's window is on a host that is not connected (P4.5): drawn struck through, named "offline". */
const isOfflineTab = (tab: StripTab): boolean => tab.offline === true;

/** The label of a harness's new-session entry (the `+` menu and the empty strip). */
export const newSessionLabel = (harness: HarnessId): string => `New ${HARNESS_LABELS[harness]} session`;

/** DOM id of a strip tab; bodies reference it via `aria-labelledby`. */
export const stripTabDomId = (id: string): string => `ut-tab-${id}`;
/** DOM id of the body a tab controls: one per agent tab, one shared terminal body. */
export const stripPanelDomId = (tab: Pick<StripTab, 'type' | 'key' | 'inSplit'>): string =>
  tab.key.kind === 'agent' && !tab.inSplit ? `ut-panel-agent-${tab.key.id}` : 'ut-panel-terminal';

export interface UnifiedTabStripProps {
  tabs: readonly StripTab[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onRename: (id: string, name: string) => void;
  onMove: (id: string, toIndex: number) => void;
  onCreate: (kind: NewTabKind) => void;
  /** Why the agent entries of the `+` menu are disabled (a project with no directory); absent = enabled. */
  agentsDisabledReason?: string;
  /** Cockpit mux with agent panes: start an agent as a split beside the active terminal pane; absent elsewhere. */
  onCreateAgentBeside?: (harness: HarnessId) => void;
  /** Opens the launcher dialog (directory, earlier session to resume); omitted for remote projects. */
  onNewWithOptions?: () => void;
  /** Opens the New window dialog (kind, host, directory; ⇧⌘O, step 4 P4.5); absent where it is not offered. */
  onNewWindow?: () => void;
  /**
   * Reads the live directory and branch of a control-mode terminal tab (`contextOnDemand`): called once each time the
   * pointer or keyboard focus lands on such a tab, never on a timer.
   */
  onDescribeTab?: (id: string) => Promise<TabContext | null>;
  /**
   * The pane actions of the terminal on screen (an element the terminal backend portals its buttons into),
   * placed at the right end of the strip; they collapse behind one "More pane actions" button before any tab is
   * hidden. `null` while no terminal body is shown (an agent tab is in front).
   */
  actionsNode?: HTMLElement | null;
  /**
   * The project the tabs belong to. The strip instance is shared across projects and control-mode tab ids collide
   * across tmux servers (`term:control:$0:@0` exists on every server), so what was read for a tab is kept per project.
   */
  projectId: string;
  /**
   * Whether the tab menu offers "Move to project…" for a tab (step 4, P4.6): null for a window that never moves (a tmux
   * window, T18: no item); `{ disabled }` with the reason when it cannot move now. Absent: no item at all.
   */
  moveMenu?: (tab: StripTab) => { disabled?: string } | null;
  /** Opens the Move to project dialog for the tab. */
  onMoveToProject?: (id: string) => void;
}

/** The tooltip: the label (with an agent's state words), then where the tab runs (directory, branch). */
function tabTitle(tab: StripTab, live: TabContext | undefined): string {
  const head =
    tab.type === 'agent' && tab.restoring
      ? `${tab.label} (restoring: the session is being started again)`
      : tab.type === 'agent' && tab.attention && ATTENTION_WORDS[tab.attention]
      ? `${tab.label} (${ATTENTION_WORDS[tab.attention]}${tab.attention === 'needs-you' && tab.attentionTitle ? `: ${tab.attentionTitle}` : ''})`
      : tab.label;
  const directory = live?.directory ?? tab.directory ?? null;
  const branch = live ? live.branch : (tab.branch ?? null);
  const where = [tab.type === 'agent' && tab.harness ? HARNESS_LABELS[tab.harness] : null, directory, branch ? `branch ${branch}` : null]
    .filter(Boolean)
    .join(' · ');
  return where ? `${head}\n${where}` : head;
}

const NO_LIVE: Record<string, TabContext> = {};

export function UnifiedTabStrip({
  tabs,
  activeId,
  onSelect,
  onClose,
  onRename,
  onMove,
  onCreate,
  agentsDisabledReason,
  onCreateAgentBeside,
  onNewWithOptions,
  onNewWindow,
  onDescribeTab,
  projectId,
  actionsNode = null,
  moveMenu,
  onMoveToProject,
}: UnifiedTabStripProps): JSX.Element {
  // What the last on-demand read said, per tab (control-mode terminals only); replaced by the next hover. Tagged
  // with its project: another project's reads are never shown (nor kept) when the strip is reused for it.
  const [liveRead, setLive] = useState<{ projectId: string; byTab: Record<string, TabContext> }>({
    projectId,
    byTab: {},
  });
  const projectRef = useRef(projectId);
  projectRef.current = projectId;
  const live = liveRead.projectId === projectId ? liveRead.byTab : NO_LIVE;
  const describeTab = (tab: StripTab): void => {
    if (!tab.contextOnDemand || !onDescribeTab) return;
    const askedFor = projectId;
    void onDescribeTab(tab.id)
      .then((ctx) => {
        // The answer of a project that is no longer shown is dropped.
        if (!ctx || projectRef.current !== askedFor) return;
        setLive((l) => ({
          projectId: askedFor,
          byTab: { ...(l.projectId === askedFor ? l.byTab : {}), [tab.id]: ctx },
        }));
      })
      .catch(() => {});
  };
  // A tab that is gone must not leave its read behind for a later tab that gets the same id.
  const tabIdsKey = tabs.map((t) => t.id).join('\n');
  useEffect(() => {
    setLive((l) => {
      const ids = new Set(tabIdsKey.split('\n'));
      const kept = Object.entries(l.byTab).filter(([id]) => l.projectId === projectId && ids.has(id));
      return kept.length === Object.keys(l.byTab).length && l.projectId === projectId
        ? l
        : { projectId, byTab: Object.fromEntries(kept) };
    });
  }, [tabIdsKey, projectId]);
  // A window drag of a tab that leaves the strip (closed, moved) or of a strip that unmounts ends here: the gone
  // tab's own `dragend` never fires.
  useEffect(() => {
    const ids = new Set(tabIdsKey.split('\n'));
    endWindowDragOf(projectId, (id) => ids.has(id));
  }, [tabIdsKey, projectId]);
  useEffect(() => () => endWindowDragOf(projectId), [projectId]);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [dragId, setDragId] = useState<string | null>(null);
  const [overflow, setOverflow] = useState(false);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const labelsKey = tabs.map((t) => `${t.id}\n${t.label}`).join('\n');
  // Pane actions collapse into one button while the tabs do not fit beside them; they come back once the
  // tabs fit with them inline again (their width is read while inline, so the two states never flip-flop).
  const [paneCollapsed, setPaneCollapsed] = useState(false);
  const paneCollapsedRef = useRef(paneCollapsed);
  paneCollapsedRef.current = paneCollapsed;
  const paneNaturalRef = useRef(0);

  // Overflow = the row's content is wider than its box. Re-measured on tab changes and resize.
  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const measure = (): void => {
      const over = el.scrollWidth > el.clientWidth + 1;
      setOverflow(over);
      if (!actionsNode) {
        setPaneCollapsed(false);
        return;
      }
      if (!paneCollapsedRef.current) {
        paneNaturalRef.current = actionsNode.offsetWidth;
        setPaneCollapsed(over);
        return;
      }
      const more = rootRef.current?.querySelector<HTMLElement>('[data-actions-more]')?.offsetWidth ?? 0;
      setPaneCollapsed(el.scrollWidth + paneNaturalRef.current - more > el.clientWidth + 1);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    if (actionsNode) ro.observe(actionsNode);
    return () => ro.disconnect();
  }, [labelsKey, actionsNode, paneCollapsed]);

  // The tab menu (right-click, or Shift+F10 / the context-menu key on a focused tab).
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  /** Set when the chosen item moves focus itself (rename field, close confirm): the tab is not refocused. */
  const menuTookFocus = useRef(false);

  // The active tab is kept in view on selection and creation.
  useEffect(() => {
    if (!activeId) return;
    scrollerRef.current
      ?.querySelector<HTMLElement>(`[id="${stripTabDomId(activeId)}"]`)
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [activeId, tabs.length]);

  const focusTab = (id: string): void =>
    scrollerRef.current?.querySelector<HTMLElement>(`[id="${stripTabDomId(id)}"]`)?.focus();
  const startRename = (tab: StripTab): void => {
    // A pending agent tab has no session yet (its id is replaced when the host starts): nothing to name.
    if (tab.pending) return;
    setDraft(tab.label);
    setEditing(tab.id);
  };
  const onTabKeyDown = (e: React.KeyboardEvent, tab: StripTab, i: number): void => {
    if (e.target !== e.currentTarget || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
      e.preventDefault();
      const r = e.currentTarget.getBoundingClientRect();
      menuTookFocus.current = false;
      setMenu({ id: tab.id, x: r.left, y: r.bottom });
      return;
    }
    const go = (to: number): void => {
      const next = tabs[(to + tabs.length) % tabs.length];
      if (next) focusTab(next.id);
    };
    switch (e.key) {
      case 'ArrowRight':
        e.preventDefault();
        go(i + 1);
        break;
      case 'ArrowLeft':
        e.preventDefault();
        go(i - 1);
        break;
      case 'Home':
        e.preventDefault();
        go(0);
        break;
      case 'End':
        e.preventDefault();
        go(tabs.length - 1);
        break;
      case 'Enter':
      case ' ':
        e.preventDefault();
        onSelect(tab.id);
        break;
      case 'F2':
        e.preventDefault();
        startRename(tab);
        break;
      case 'Delete':
        e.preventDefault();
        onClose(tab.id);
        break;
    }
  };
  const hasActive = tabs.some((t) => t.id === activeId);

  const menuTab = menu ? tabs.find((t) => t.id === menu.id) : undefined;
  const menuIndex = menuTab ? tabs.indexOf(menuTab) : -1;
  const moveState = menuTab && moveMenu && onMoveToProject ? moveMenu(menuTab) : null;
  const menuItems: MenuEntry[] = menuTab
    ? [
        {
          label: 'Rename',
          shortcut: 'F2',
          ariaShortcut: 'F2',
          ...(menuTab.pending ? { disabled: true, title: 'The session is still starting: there is nothing to name yet.' } : {}),
          onSelect: () => {
            menuTookFocus.current = true;
            startRename(menuTab);
          },
        },
        {
          label: 'Move left',
          ...(menuIndex <= 0 ? { disabled: true, title: 'It is the first tab.' } : {}),
          onSelect: () => onMove(menuTab.id, menuIndex - 1),
        },
        {
          label: 'Move right',
          ...(menuIndex >= tabs.length - 1 ? { disabled: true, title: 'It is the last tab.' } : {}),
          onSelect: () => onMove(menuTab.id, menuIndex + 1),
        },
        ...(moveState
          ? [
              {
                label: 'Move to project…',
                ...(moveState.disabled ? { disabled: true, title: moveState.disabled } : {}),
                onSelect: () => {
                  menuTookFocus.current = true;
                  onMoveToProject?.(menuTab.id);
                },
              },
            ]
          : []),
        { type: 'separator' },
        {
          label: 'Close tab',
          danger: true,
          shortcut: 'Delete',
          ariaShortcut: 'Delete',
          onSelect: () => {
            menuTookFocus.current = true;
            onClose(menuTab.id);
          },
        },
      ]
    : [];

  const commit = (tab: StripTab): void => {
    const next = draft.trim();
    if (next && next !== tab.label) onRename(tab.id, next);
    setEditing(null);
  };

  return (
    <div ref={rootRef} className="flex min-w-0 flex-1 items-center gap-1">
      {/* A grid: the tablist is `display: contents`, so every tab is a cell of the grid, and
          each close button / rename input is a SIBLING of the tablist placed in its tab's
          cell. The tablist therefore owns only role=tab elements. */}
      <div
        ref={scrollerRef}
        data-strip-scroller
        className="grid min-w-0 flex-1 auto-cols-max grid-flow-col grid-rows-1 items-stretch gap-x-1 overflow-x-auto [scrollbar-width:none]"
      >
        <div role="tablist" aria-label="Terminal and agent tabs" className="contents">
          {tabs.map((tab, i) => {
            const active = tab.id === activeId;
            return (
              <div
                key={tab.id}
                id={stripTabDomId(tab.id)}
                role="tab"
                aria-selected={active}
                aria-controls={stripPanelDomId(tab)}
                tabIndex={active || (!hasActive && i === 0) ? 0 : -1}
                data-tab-type={tab.type}
                title={tabTitle(tab, live[tab.id])}
                draggable={editing !== tab.id}
                style={{ gridColumn: i + 1, gridRow: 1 }}
                onDragStart={(e) => {
                  setDragId(tab.id);
                  e.dataTransfer?.setData('text/plain', tab.id);
                  // A drop on a project tab moves the window there (P4.6); the menu is the keyboard path. A tab that
                  // can never move (a tmux window, T18: no menu item) starts no window drag, so no project tab offers
                  // itself as a target.
                  if (onMoveToProject && (!moveMenu || moveMenu(tab) !== null)) {
                    e.dataTransfer?.setData(WINDOW_DRAG_TYPE, tab.id);
                    beginWindowDrag({ projectId, tabId: tab.id });
                  }
                }}
                onDragOver={(e) => {
                  if (dragId) e.preventDefault();
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  if (dragId && dragId !== tab.id) onMove(dragId, i);
                  setDragId(null);
                }}
                onDragEnd={() => {
                  setDragId(null);
                  endWindowDrag();
                }}
                onMouseEnter={() => {
                  setHoverId(tab.id);
                  describeTab(tab);
                }}
                onFocus={() => describeTab(tab)}
                onMouseLeave={() => setHoverId((h) => (h === tab.id ? null : h))}
                onClick={() => onSelect(tab.id)}
                onDoubleClick={() => startRename(tab)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  menuTookFocus.current = false;
                  setMenu({ id: tab.id, x: e.clientX, y: e.clientY });
                }}
                onKeyDown={(e) => onTabKeyDown(e, tab, i)}
                className={cn(
                  'flex min-w-0 cursor-pointer items-center gap-1 border-t-2 py-1 pl-2 pr-6 text-[13px] outline-none',
                  'focus-ring-inset',
                  active ? 'border-accent bg-bg text-fg' : 'border-transparent text-dim hover:bg-elev hover:text-fg',
                  dragId === tab.id && 'opacity-50',
                  editing === tab.id && 'min-w-24',
                )}
              >
                {tab.type === 'agent' ? (
                  <span className="flex shrink-0 items-center" data-agent-harness={tab.harness ?? 'unknown'}>
                    <HarnessIcon harness={tab.harness} size={12} />
                    {tab.harness ? <span className="sr-only">{HARNESS_LABELS[tab.harness]} </span> : null}
                  </span>
                ) : (
                  <TerminalIcon size={12} />
                )}
                <span
                  className={cn('truncate', editing === tab.id && 'invisible', isOfflineTab(tab) && 'line-through')}
                  data-tab-offline={isOfflineTab(tab) ? '' : undefined}
                >
                  {tab.label}
                </span>
                {tab.host && editing !== tab.id ? (
                  <>
                    <span className="sr-only">, on </span>
                    <TabHostChip hostId={tab.host.hostId} state={tab.host.state} />
                  </>
                ) : null}
                {isOfflineTab(tab) && !tab.host ? <span className="sr-only">, {hostStateWord('disconnected')}</span> : null}
                {editing === tab.id ? null : <AttentionMark tab={tab} />}
              </div>
            );
          })}
        </div>
        {tabs.map((tab, i) =>
          editing === tab.id ? (
            <input
              key={`rename-${tab.id}`}
              autoFocus
              aria-label={`Rename ${tab.label}`}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={() => commit(tab)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commit(tab);
                else if (e.key === 'Escape') setEditing(null);
                e.stopPropagation();
              }}
              style={{ gridColumn: i + 1, gridRow: 1 }}
              className="z-10 min-w-0 border-t-2 border-accent bg-bg px-2.5 py-1 text-[13px] text-fg outline-none"
            />
          ) : (
            <button
              key={`close-${tab.id}`}
              type="button"
              tabIndex={-1}
              aria-label={`Close tab ${tab.label}`}
              style={{ gridColumn: i + 1, gridRow: 1 }}
              onMouseEnter={() => setHoverId(tab.id)}
              onMouseLeave={() => setHoverId((h) => (h === tab.id ? null : h))}
              onClick={() => onClose(tab.id)}
              className={cn(
                'z-10 mr-1 flex h-4 w-4 items-center justify-center self-center justify-self-end rounded-sm leading-none outline-none',
                'hover:bg-elev hover:text-removed focus-visible:opacity-100 focus-ring',
                tab.id === activeId ? 'opacity-60' : 'opacity-0',
                hoverId === tab.id && 'opacity-100',
              )}
            >
              <CloseIcon size={12} />
            </button>
          ),
        )}
      </div>
      <MovableActions node={actionsNode} collapsed={paneCollapsed} label="More pane actions" className="shrink-0" />
      {menuTab ? (
        <PointMenu
          open
          x={menu!.x}
          y={menu!.y}
          label={`${menuTab.label} tab`}
          items={menuItems}
          onOpenChange={(open) => {
            if (!open) setMenu(null);
          }}
          onClosed={() => {
            if (!menuTookFocus.current) focusTab(menuTab.id);
          }}
        />
      ) : null}
      {overflow ? (
        <DropdownMenu
          trigger={
            <IconButton label="All tabs" size="sm">
              <ChevronDownIcon />
            </IconButton>
          }
          // Tabs that need the user come first, then the others in strip order.
          items={[...tabs.filter((t) => t.attention === 'needs-you'), ...tabs.filter((t) => t.attention !== 'needs-you')].map((t) => ({
            label: t.label,
            // The shown tab carries a check (and `aria-checked`), not a "(current)" suffix.
            checked: t.id === activeId,
            onSelect: () => onSelect(t.id),
          }))}
        />
      ) : null}
      <DropdownMenu
        trigger={
          <IconButton label="New tab" size="sm">
            <PlusIcon />
          </IconButton>
        }
        items={[
          {
            label: 'New terminal',
            onSelect: () => onCreate('terminal'),
            shortcut: shortcutLabel('new-terminal', isMacPlatform()),
            ariaShortcut: ariaShortcut('new-terminal', isMacPlatform()),
          },
          // One entry per harness, in `HARNESS_IDS` order: an id added there gets its entry with no edit here.
          ...HARNESS_IDS.map((harness): MenuEntry => {
            const action = HARNESS_TAB_SHORTCUTS[harness];
            return {
              label: newSessionLabel(harness),
              onSelect: () => onCreate(harness),
              ...(action
                ? { shortcut: shortcutLabel(action, isMacPlatform()), ariaShortcut: ariaShortcut(action, isMacPlatform()) }
                : {}),
              ...(agentsDisabledReason ? { disabled: true, title: agentsDisabledReason } : {}),
            };
          }),
          ...(onCreateAgentBeside
            ? HARNESS_IDS.map(
                (harness): MenuEntry => ({
                  label: `${newSessionLabel(harness)} beside this pane`,
                  onSelect: () => onCreateAgentBeside(harness),
                }),
              )
            : []),
          ...(onNewWithOptions
            ? [{ label: 'New session with options…', onSelect: onNewWithOptions }]
            : []),
          ...(onNewWindow
            ? [
                { type: 'separator' as const },
                {
                  label: 'New window…',
                  onSelect: onNewWindow,
                  shortcut: newWindowShortcutLabel(isMacPlatform()),
                  ariaShortcut: newWindowAriaShortcut(isMacPlatform()),
                },
              ]
            : []),
        ]}
      />
    </div>
  );
}
