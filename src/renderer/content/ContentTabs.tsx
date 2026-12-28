import { useEffect, useRef, type KeyboardEvent } from 'react';
import {
  cn,
  ContextMenu,
  HeaderActionsShownProvider,
  IconButton,
  StateBlock,
  usePanelHeaderSlot,
  type MenuEntry,
} from '../ui';
import { useProjectsStore } from '../providerClient';
import { copyToClipboard, notifyRowAction } from '../files/rowMenu';
import { isModalDialogOpen } from '../terminal/keyboardScope';
import { focusPanelForce } from '../workspace/panelFocus';
import { PanelIds } from '../workspace/panelIds';
import { isMacPlatform } from '../workspace/tabShortcuts';
import { ContentViewer } from './ContentViewer';
import { selectTabs, useContentSelection } from './selectionStore';
import { bulkCloseIds, tabPaths, type BulkCloseKind } from './tabState';
import { CloseIcon } from '../ui/icons';

export const COPY_TAB_PATH_LABEL = 'Copy path';
export const COPY_TAB_RELATIVE_PATH_LABEL = 'Copy relative path';

/** primary+W (Cmd on macOS, Ctrl elsewhere) with no other modifier, not held. */
export function isCloseTabKey(e: globalThis.KeyboardEvent, isMac: boolean): boolean {
  if (e.repeat || e.isComposing || e.shiftKey || e.altKey) return false;
  if (!(isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)) return false;
  return e.key.toLowerCase() === 'w';
}

/** A text field holding the user's own words (a line note being written): primary+W never closes the tab under it. */
function isTextEntry(target: Element): boolean {
  return target.closest('textarea, [contenteditable="true"], [contenteditable=""]') !== null;
}

function basename(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  return trimmed.slice(trimmed.lastIndexOf('/') + 1) || trimmed;
}

// Tabs whose viewer has been shown at least once stay mounted (hidden) so a
// tab keeps its mode, zoom, scroll position and find state while other tabs
// are in front. Tabs restored from a previous run mount lazily, on first
// activation, so a restart never fires a read for every remembered file.
const visitedByProject = new Map<string, Set<string>>();

/** Content panel body for one project: tab strip + the open files' viewers. */
export function ContentTabs({ projectId }: { projectId: string }): JSX.Element {
  const { tabs, activeId } = useContentSelection(selectTabs(projectId));
  const activate = useContentSelection((s) => s.activate);
  const close = useContentSelection((s) => s.close);
  const closeMany = useContentSelection((s) => s.closeMany);
  const project = useProjectsStore((s) => (s.projects ?? []).find((p) => p.id === projectId) ?? null);
  const stripRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const headerSlot = usePanelHeaderSlot();
  // Set by primary+W: once the close rendered, the keyboard stays in this panel (see the effect below).
  const refocusAfterClose = useRef(false);

  let visited = visitedByProject.get(projectId);
  if (!visited) {
    visited = new Set();
    visitedByProject.set(projectId, visited);
  }
  // Forget closed tabs, remember the one in front.
  const open = new Set(tabs.map((t) => t.id));
  for (const id of visited) if (!open.has(id)) visited.delete(id);
  if (activeId) visited.add(activeId);

  // Keep the active tab visible in an overflowing strip.
  useEffect(() => {
    const el = stripRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    el?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [activeId]);

  /**
   * primary+W with the keyboard in the Content panel (its body, its tab strip or its actions in the group header)
   * closes the active tab, the same as its Close. The menu's Close Window never closes the main window, so without
   * this the key did nothing here. Keys from elsewhere (a terminal or agent tab, another panel) are not this panel's:
   * the terminal workspace keeps its own primary+W. A dialog's keys, a held key, IME composition and a text field
   * holding the user's words are left alone; with no tab open there is nothing to close and the key is not taken.
   */
  useEffect(() => {
    if (!activeId) return;
    const isMac = isMacPlatform();
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.defaultPrevented || !isCloseTabKey(e, isMac)) return;
      const target = e.target;
      if (!(target instanceof Element) || isTextEntry(target) || isModalDialogOpen()) return;
      const root = rootRef.current;
      const panel = root?.closest('[data-panel-id]') ?? root;
      if (!panel?.contains(target) && !headerSlot?.contains(target)) return;
      e.preventDefault();
      e.stopPropagation();
      refocusAfterClose.current = true;
      close(projectId, activeId);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeId, close, headerSlot, projectId]);

  // After primary+W, a keyboard left on the closed tab's (now removed) content goes to the tab now in front, or,
  // with none left, to the panel itself through the focus seam, so the next primary+W still reaches this panel.
  useEffect(() => {
    if (!refocusAfterClose.current) return;
    refocusAfterClose.current = false;
    const at = document.activeElement;
    if (at && at !== document.body && at.isConnected) return;
    const tab = stripRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    if (tab) tab.focus();
    else focusPanelForce(PanelIds.content);
  }, [activeId, tabs.length]);

  if (tabs.length === 0) {
    return (
      <StateBlock
        kind="empty"
        title="No file selected"
        detail="Select a file in Changes or Explorer to view it."
      />
    );
  }

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const move = (to: number): void => {
      const next = (to + tabs.length) % tabs.length;
      const target = tabs[next];
      if (!target) return;
      e.preventDefault();
      activate(projectId, target.id);
      const nodes = stripRef.current?.querySelectorAll<HTMLElement>('[role="tab"]');
      nodes?.[next]?.focus();
    };
    if (e.key === 'ArrowRight') move(index + 1);
    else if (e.key === 'ArrowLeft') move(index - 1);
    else if (e.key === 'Home') move(0);
    else if (e.key === 'End') move(tabs.length - 1);
    else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      const id = tabs[index]?.id;
      if (id) close(projectId, id);
    }
  };

  const menuItemsFor = (tabId: string, index: number): MenuEntry[] => {
    const run = (kind: BulkCloseKind): void =>
      closeMany(projectId, bulkCloseIds({ tabs, activeId }, tabId, kind), tabId);
    const last = tabs.length - 1;
    return [
      { label: 'Close', onSelect: () => close(projectId, tabId) },
      {
        label: 'Close others',
        onSelect: () => run('others'),
        disabled: tabs.length <= 1,
        title: tabs.length <= 1 ? 'No other tabs are open' : undefined,
      },
      {
        label: 'Close tabs to the right',
        onSelect: () => run('right'),
        disabled: index >= last,
        title: index >= last ? 'No tabs to the right' : undefined,
      },
      {
        label: 'Close tabs to the left',
        onSelect: () => run('left'),
        disabled: index <= 0,
        title: index <= 0 ? 'No tabs to the left' : undefined,
      },
      { label: 'Close all', onSelect: () => run('all') },
      ...copyItemsFor(tabId),
    ];
  };

  // The tab's file paths (where the tab reads it: its worktree, its location, else the project folder); an item
  // with no path to copy is left out.
  const copyItemsFor = (tabId: string): MenuEntry[] => {
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab) return [];
    const { absolute, relative } = tabPaths(tab.selection, project);
    const copy = (text: string, message: string): void =>
      void copyToClipboard(text).then((ok) => {
        if (ok) notifyRowAction(message);
      });
    const items: MenuEntry[] = [];
    if (absolute !== null) {
      items.push({ label: COPY_TAB_PATH_LABEL, onSelect: () => copy(absolute, 'Copied path') });
    }
    if (relative !== null) {
      items.push({ label: COPY_TAB_RELATIVE_PATH_LABEL, onSelect: () => copy(relative, 'Copied relative path') });
    }
    return items.length > 0 ? [{ type: 'separator' }, ...items] : [];
  };

  return (
    <div ref={rootRef} className="flex h-full min-h-0 flex-col">
      <div
        ref={stripRef}
        role="tablist"
        aria-label="Open files"
        className="flex shrink-0 items-stretch overflow-x-auto border-b border-edge"
      >
        {tabs.map((tab, index) => {
          const active = tab.id === activeId;
          const name = basename(tab.selection.path);
          return (
            <ContextMenu key={tab.id} items={menuItemsFor(tab.id, index)}>
              <div
                className={cn(
                  'group flex shrink-0 items-center border-r border-edge',
                  active ? 'bg-panel text-fg' : 'text-dim hover:text-fg',
                )}
              >
                <button
                  type="button"
                  title={tab.id}
                  role="tab"
                  id={`content-tab-${index}`}
                  aria-selected={active}
                  aria-controls={`content-tabpanel-${tab.id}`}
                  tabIndex={active ? 0 : -1}
                  onClick={() => activate(projectId, tab.id)}
                  onKeyDown={(e) => onKeyDown(e, index)}
                  onAuxClick={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                      close(projectId, tab.id);
                    }
                  }}
                  className={cn(
                    'max-w-[16rem] truncate border-b-2 px-2 py-1.5 text-[13px] outline-none',
                    'focus-visible:text-fg',
                    active ? 'border-accent' : 'border-transparent',
                  )}
                >
                  {name}
                </button>
                <IconButton
                  size="sm"
                  label={`Close ${name}`}
                  onClick={() => close(projectId, tab.id)}
                  className={cn('mr-1', !active && 'opacity-60 group-hover:opacity-100')}
                >
                  <CloseIcon />
                </IconButton>
              </div>
            </ContextMenu>
          );
        })}
      </div>
      <div className="relative min-h-0 flex-1">
        {tabs.map((tab) => {
          if (!visited.has(tab.id)) return null;
          const active = tab.id === activeId;
          return (
            <div
              key={tab.id}
              role="tabpanel"
              id={`content-tabpanel-${tab.id}`}
              aria-hidden={!active}
              // Inactive panels stay laid out (so scroll offsets survive) but are
              // invisible and inert: not focusable, not clickable.
              className={cn('absolute inset-0', !active && 'invisible pointer-events-none')}
            >
              {/* Every visited viewer stays mounted; only the shown one's actions are in the group header. */}
              <HeaderActionsShownProvider value={active}>
                <ContentViewer selection={tab.selection} projectId={projectId} />
              </HeaderActionsShownProvider>
            </div>
          );
        })}
      </div>
    </div>
  );
}
