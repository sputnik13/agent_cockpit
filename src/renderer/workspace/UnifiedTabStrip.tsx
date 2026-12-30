/**
 * Presentational unified tab strip: terminal and agent tabs in one row, a type
 * glyph, inline rename (double-click or F2; Enter commits, Escape cancels), a close
 * control, native HTML5 drag-reorder, a `+` button (a new terminal here, at once) with a
 * chevron menu beside it (New terminal, New agent…, New terminal in another folder…), and
 * an overflow menu. A tab's name is never its directory; a short folder hint follows the
 * name only where it tells two tabs on the same host apart (`tabHints.ts`).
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
import { NATIVE_HARNESS_IDS, HARNESS_LABELS, type HarnessId } from '@shared/agent/types';
import { HarnessIcon } from '../agent/HarnessIcon';
import { ChevronDownIcon, CloseIcon, PlusIcon, TerminalIcon } from '../ui/icons';
import type { StripTab } from './useUnifiedStrip';
import { ariaShortcut, isMacPlatform, shortcutLabel } from './tabShortcuts';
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
 * The host chip of a tab in a project whose windows are on two or more hosts: the host's code with the
 * state of the tab's own window (its attachment's, or the project's at its home). Native title: the tab has its own.
 */
function TabHostChip({ hostId, state }: { hostId: string; state: ConnectionState | null }): JSX.Element {
  const host = useHostsStore((s) => s.hosts.find((h) => h.hostId === hostId));
  const model: HostChipModel = host
    ? { ...host, state }
    : hostId === LOCAL_HOST_ID
      ? { name: LOCAL_HOST_NAME, shortCode: LOCAL_SHORT_CODE, hue: null, address: null, detail: null, since: null, state }
      : { name: 'a host', shortCode: '?', hue: null, address: null, detail: null, since: null, state };
  return <HostChip host={model} tooltip={false} />;
}

/** Whether a tab's window is on a host that is not connected: drawn struck through, named "offline". */
const isOfflineTab = (tab: StripTab): boolean => tab.offline === true;

/** The label of a harness's new-session entry (the chevron menu's "beside this pane" entries). */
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
  /** A terminal on the active tab's host, in its folder, at once (the `+` button, ⌘T). */
  onNewTerminal: () => void;
  /** Opens the New agent dialog (⇧⌘T); absent where no agent can start. */
  onNewAgent?: () => void;
  /** Why "New agent…" is disabled (a project with no directory); absent = enabled. */
  agentsDisabledReason?: string;
  /** Opens "New terminal in another folder…" (the Host and Folder controls); absent where it is not offered. */
  onNewTerminalIn?: () => void;
  /**
   * A tab's "New <kind> in…" (the same work elsewhere): the agent dialog with that tab's harness chosen, or the
   * terminal's Host and Folder dialog, starting from the tab's own host and folder. Nothing moves: the new tab is a
   * new session. Absent where it is not offered.
   */
  onNewLike?: (id: string) => void;
  /** Cockpit mux with agent panes: start an agent as a split beside the active terminal pane; absent elsewhere. */
  onCreateAgentBeside?: (harness: HarnessId) => void;
  /**
   * The pane actions of the terminal on screen (an element the terminal backend portals its buttons into),
   * placed at the right end of the strip; they collapse behind one "More pane actions" button before any tab is
   * hidden. `null` while no terminal body is shown (an agent tab is in front).
   */
  actionsNode?: HTMLElement | null;
  /** The project the tabs belong to (the strip instance is shared across projects). */
  projectId: string;
  /**
   * Whether the tab menu offers "Move to project…" for a tab: null for a window that never moves (no
   * item); `{ disabled }` with the reason when it cannot move now. Absent: no item at all.
   */
  moveMenu?: (tab: StripTab) => { disabled?: string } | null;
  /** Opens the Move to project dialog for the tab. */
  onMoveToProject?: (id: string) => void;
}

/** The tooltip: the label (with an agent's state words), then where the tab runs (directory, branch). */
function tabTitle(tab: StripTab): string {
  const head =
    tab.type === 'agent' && tab.restoring
      ? `${tab.label} (restoring: the session is being started again)`
      : tab.type === 'agent' && tab.attention && ATTENTION_WORDS[tab.attention]
      ? `${tab.label} (${ATTENTION_WORDS[tab.attention]}${tab.attention === 'needs-you' && tab.attentionTitle ? `: ${tab.attentionTitle}` : ''})`
      : tab.label;
  const directory = tab.directory ?? null;
  const branch = tab.branch ?? null;
  const where = [tab.type === 'agent' && tab.harness ? HARNESS_LABELS[tab.harness] : null, directory, branch ? `branch ${branch}` : null]
    .filter(Boolean)
    .join(' · ');
  return where ? `${head}\n${where}` : head;
}

export function UnifiedTabStrip({
  tabs,
  activeId,
  onSelect,
  onClose,
  onRename,
  onMove,
  onNewTerminal,
  onNewAgent,
  agentsDisabledReason,
  onNewTerminalIn,
  onNewLike,
  onCreateAgentBeside,
  projectId,
  actionsNode = null,
  moveMenu,
  onMoveToProject,
}: UnifiedTabStripProps): JSX.Element {
  const tabIdsKey = tabs.map((t) => t.id).join('\n');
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
        // The same work elsewhere. A tab that is not a session yet (pending, waiting for its host) has no kind to repeat.
        ...(onNewLike && !menuTab.pending && !menuTab.waiting && (menuTab.type === 'terminal' || menuTab.harness)
          ? [
              {
                label: `New ${menuTab.type === 'agent' && menuTab.harness ? HARNESS_LABELS[menuTab.harness] : 'terminal'} in…`,
                onSelect: () => {
                  menuTookFocus.current = true;
                  onNewLike(menuTab.id);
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
                title={tabTitle(tab)}
                draggable={editing !== tab.id}
                style={{ gridColumn: i + 1, gridRow: 1 }}
                onDragStart={(e) => {
                  setDragId(tab.id);
                  e.dataTransfer?.setData('text/plain', tab.id);
                  // A drop on a project tab moves the window there; the menu is the keyboard path. A tab that
                  // can never move (no menu item) starts no window drag, so no project tab offers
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
                onMouseEnter={() => setHoverId(tab.id)}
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
                {tab.folderHint && editing !== tab.id ? (
                  <span className="shrink-0 text-[11px] text-dim" data-tab-folder-hint>
                    <span className="sr-only">, in </span>
                    {tab.folderHint}
                  </span>
                ) : null}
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
      {/* `+` is the common case (a terminal here, no dialog); the chevron beside it holds the other ways to start. */}
      <div className="flex shrink-0 items-center" data-new-tab>
        <IconButton
          label="New terminal"
          size="sm"
          title={`New terminal here (${shortcutLabel('new-terminal', isMacPlatform())})`}
          aria-keyshortcuts={ariaShortcut('new-terminal', isMacPlatform())}
          onClick={onNewTerminal}
        >
          <PlusIcon />
        </IconButton>
        <DropdownMenu
          trigger={
            <IconButton label="More ways to open a tab" size="sm">
              <ChevronDownIcon size={10} />
            </IconButton>
          }
          items={[
            {
              label: 'New terminal',
              onSelect: onNewTerminal,
              shortcut: shortcutLabel('new-terminal', isMacPlatform()),
              ariaShortcut: ariaShortcut('new-terminal', isMacPlatform()),
            },
            ...(onNewAgent || agentsDisabledReason
              ? [
                  {
                    label: 'New agent…',
                    onSelect: () => onNewAgent?.(),
                    shortcut: shortcutLabel('new-agent', isMacPlatform()),
                    ariaShortcut: ariaShortcut('new-agent', isMacPlatform()),
                    ...(agentsDisabledReason || !onNewAgent
                      ? { disabled: true, title: agentsDisabledReason ?? 'No agent can be started here.' }
                      : {}),
                  } satisfies MenuEntry,
                ]
              : []),
            ...(onNewTerminalIn ? [{ label: 'New terminal in another folder…', onSelect: onNewTerminalIn }] : []),
            ...(onCreateAgentBeside
              ? [
                  { type: 'separator' as const },
                  // One entry per harness, in `NATIVE_HARNESS_IDS` order: an id added there gets its entry with no edit here.
                  ...NATIVE_HARNESS_IDS.map(
                    (harness): MenuEntry => ({
                      label: `${newSessionLabel(harness)} beside this pane`,
                      onSelect: () => onCreateAgentBeside(harness),
                    }),
                  ),
                ]
              : []),
          ]}
        />
      </div>
    </div>
  );
}
