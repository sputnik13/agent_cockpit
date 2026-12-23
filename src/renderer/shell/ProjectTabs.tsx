import {
  forwardRef,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { useProjectsStore, useSessionStore, selectStatus } from '../providerClient';
import type { ProjectInfo } from '@shared/ipc/channels';
import type { ConnectionSpec, ConnectionState } from '@shared/providers/types';
import {
  Button,
  Dialog,
  DropdownMenu,
  Field,
  IconButton,
  openLogs,
  StatusDot,
  Tooltip,
  type MenuEntry,
} from '../ui';
import { useSettingsStore } from '../settings';
import { AttentionButton } from '../attention/AttentionButton';
import { selectHasUnseen, selectNeedCount, useInboxStore } from '../agent/inboxStore';
import { goToAriaShortcut, goToShortcutLabel, isMacPlatform } from '../workspace/tabShortcuts';
import { ChevronDownIcon, FolderIcon, LogsIcon, PlusIcon, SearchIcon, ServerIcon, SettingsIcon } from '../ui/icons';
import { hostsAriaShortcut, hostsShortcutLabel, useHostsStore } from '../hosts';
import { LayoutMenu } from './LayoutMenu';
import { AreaToggle } from '../globalArea/AreaToggle';
import { isFocusInGlobalArea, returnFocusToArea } from '../globalArea/areaFocus';
import { addLocalProject, basename, openAddRemote, useAddProjectStore } from './addProject';
import { fitProjectTabs } from './projectTabsFit';
import { useWelcomeStore } from './welcomeStore';
import { DeleteProjectDialog, MergeProjectDialog, NewProjectDialog, type LifecycleProject } from './ProjectLifecycleDialogs';
import { useNameOnlyProjectsStore, useOrphansStore } from '../windows/projectsAsNames';
import { currentWindowDrag, dropWindowOnProject, subscribeWindowDrag } from '../windows/windowDrag';
import { useGoToStore } from '../goto/useGoTo';

// Maps each connection state to a semantic color tone using the theme CSS-var
// tokens defined in styles.css (--color-added/removed/warn, redefined per theme).
// This makes the tab indicator theme-aware without hardcoding hex colors:
//   connected     → added  (green: --color-added)
//   disconnected  → removed (red: --color-removed)
//   failed        → removed (red: --color-removed)
//   connecting    → warn   (yellow: --color-warn, pulsing)
//   reconnecting  → warn   (yellow: --color-warn, pulsing)
const STATE_TONE: Record<ConnectionState, 'neutral' | 'accent' | 'added' | 'removed' | 'warn'> = {
  disconnected: 'removed',
  connecting: 'warn',
  connected: 'added',
  reconnecting: 'warn',
  failed: 'removed',
};

/** The top bar's height; electron/main/window.ts centres the OS window controls in it (TITLE_BAR_HEIGHT). */
export const TOP_BAR_HEIGHT = 36;

/**
 * How the OS draws this window's controls, which decides where the top bar leaves room for them
 * (electron/main/window.ts): macOS insets its traffic lights at the bar's left end; Windows overlays its caption
 * buttons at the right end; Linux keeps a native frame above the page, so the bar needs no room.
 */
export type WindowChrome = 'mac' | 'windows' | 'frame';

export function windowChrome(userAgent: string = typeof navigator === 'undefined' ? '' : navigator.userAgent): WindowChrome {
  if (/Mac/i.test(userAgent)) return 'mac';
  if (/Windows/i.test(userAgent)) return 'windows';
  return 'frame';
}

/** Room for the traffic lights (x 19, three 12px buttons 8px apart) and a gap. */
const MAC_LIGHTS_ROOM = 80;

function chromeStyle(chrome: WindowChrome): CSSProperties {
  if (chrome === 'mac') return { paddingLeft: MAC_LIGHTS_ROOM };
  // The Windows caption overlay's area, from the Window Controls Overlay variables Electron sets with
  // `titleBarOverlay` (8px when they are absent).
  if (chrome === 'windows') {
    return { paddingRight: 'calc(100vw - env(titlebar-area-x, 0px) - env(titlebar-area-width, 100vw) + 8px)' };
  }
  return {};
}

/**
 * Compute a unique label for a new remote project given the desired base name and
 * the existing project list. If the base name is already taken, disambiguate
 * with a counter: `name (2)`, `name (3)`, … A project is a named group whose home
 * host is only a default, so the label never carries `user@host`. Only new labels
 * use this; a label already saved (including an older `name (user@host)`) is kept.
 */
export function remoteProjectLabel(base: string, existingProjects: readonly Pick<ProjectInfo, 'label'>[]): string {
  const labels = new Set(existingProjects.map((p) => p.label));
  if (!labels.has(base)) return base;
  let n = 2;
  while (labels.has(`${base} (${n})`)) n++;
  return `${base} (${n})`;
}

/** The shortcut that activates the project at 1-based position `n` (1 to 9), as shown. */
const projectShortcut = (n: number, mac: boolean): string | undefined =>
  n <= 9 ? (mac ? `⌘${n}` : `Ctrl+${n}`) : undefined;

/**
 * The one top bar (docs/design/ui-ux-revamp.md, "Top bar, project tabs and status bar"), 36px, in the window's
 * drag area beside the OS window controls: the project tabs and Add project, then the Layout menu, Attention,
 * Hosts, Manage projects, Logs, Preferences and, last, the All projects area toggle. Its empty space drags the
 * window; every control opts out.
 * ⌘+1..9 (Ctrl off macOS) activates the project at that position.
 */
export function ProjectTabs(): JSX.Element {
  const projects = useProjectsStore((s) => s.projects);
  const activeId = useProjectsStore((s) => s.activeId);
  // Non-blocking (step 4, P4.5): the project shows at once and connects in the background.
  const activate = useProjectsStore((s) => s.navigate);
  const add = useProjectsStore((s) => s.add);
  const update = useProjectsStore((s) => s.update);
  const reorder = useProjectsStore((s) => s.reorder);
  const nameOnly = useNameOnlyProjectsStore((s) => s.projects);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const remoteOpen = useAddProjectStore((s) => s.remoteOpen);
  const setRemoteOpen = useAddProjectStore((s) => s.setRemoteOpen);
  const [manageOpen, setManageOpen] = useState(false);
  /** The remote project currently being edited (null = no edit open). */
  const [editProject, setEditProject] = useState<ProjectInfo | null>(null);
  const mac = isMacPlatform();
  const chrome = windowChrome();

  // ⌘/Ctrl + 1..9 activates the Nth tab (left-to-right), whether it is shown or in the "more" menu.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      if (e.key < '1' || e.key > '9') return;
      const index = Number(e.key) - 1;
      const target = useProjectsStore.getState().projects[index];
      if (!target) return;
      e.preventDefault();
      void useProjectsStore.getState().navigate(target.id).catch(() => {});
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const addMenuItems: MenuEntry[] = [
    { label: 'Local folder…', onSelect: () => void addLocalProject().catch(() => {}) },
    { label: 'Remote (SSH)…', onSelect: openAddRemote },
    { type: 'separator' },
    {
      label: 'New project…',
      description: 'A name only; move windows into it',
      onSelect: () => setNewProjectOpen(true),
    },
  ];

  return (
    <header
      aria-label="Projects and app controls"
      data-top-bar
      data-window-chrome={chrome}
      style={chromeStyle(chrome)}
      className="app-drag flex h-[36px] shrink-0 items-center gap-[4px] border-b border-edge bg-panel px-[8px]"
    >
      <ProjectTabList
        projects={projects}
        activeId={activeId}
        mac={mac}
        onActivate={(id) => {
          // Suppress unhandled-rejection noise; activation errors are
          // surfaced via evtStatus (state=failed + detail in status bar).
          void activate(id).catch(() => {});
        }}
        onReorder={(ids) => void reorder(ids)}
      />
      <div className="app-no-drag flex shrink-0 items-center gap-[4px]">
        <DropdownMenu
          label="Add project"
          trigger={
            <IconButton label="Add project" size="sm">
              <PlusIcon />
            </IconButton>
          }
          items={addMenuItems}
        />
        <Tooltip content={`Go to a project or window (${goToShortcutLabel(mac)})`}>
          <IconButton
            label="Go to"
            size="sm"
            aria-keyshortcuts={goToAriaShortcut(mac)}
            disabled={projects.length === 0}
            onClick={() => useGoToStore.getState().setOpen(true)}
          >
            <SearchIcon />
          </IconButton>
        </Tooltip>
        <span aria-hidden="true" className="mx-[4px] h-[20px] w-px shrink-0 bg-edge" />
        <LayoutMenu />
        <AttentionButton />
        <Tooltip content={`Hosts (${hostsShortcutLabel(mac)})`}>
          <Button
            size="sm"
            aria-label="Hosts"
            aria-keyshortcuts={hostsAriaShortcut(mac)}
            onClick={() => useHostsStore.getState().setDialogOpen(true)}
          >
            <ServerIcon />
            <span aria-hidden="true" className="max-[1199px]:hidden">
              Hosts
            </span>
          </Button>
        </Tooltip>
        <Tooltip content="Manage projects">
          <IconButton
            label="Manage projects"
            size="sm"
            disabled={projects.length === 0 && nameOnly.length === 0}
            onClick={() => setManageOpen(true)}
          >
            <FolderIcon />
          </IconButton>
        </Tooltip>
        <Tooltip content={`Logs (${mac ? '⌘⇧L' : 'Ctrl+Shift+L'})`}>
          <IconButton label="Logs" size="sm" onClick={() => openLogs()}>
            <LogsIcon />
          </IconButton>
        </Tooltip>
        <Tooltip content={`Preferences (${mac ? '⌘,' : 'Ctrl+,'})`}>
          <IconButton label="Preferences" size="sm" onClick={() => useSettingsStore.getState().setOpen(true)}>
            <SettingsIcon />
          </IconButton>
        </Tooltip>
        <AreaToggle />
      </div>
      <RemoteAddDialog
        open={remoteOpen}
        onOpenChange={setRemoteOpen}
        projects={projects}
        onAdd={async (spec, label) => {
          const project = await add({ label, connection: spec });
          setRemoteOpen(false);
          // Activate after closing — if it fails, the project row already exists.
          void activate(project.id).catch(() => {
            // activate failure is surfaced by the session-state UI; do not re-insert.
          });
        }}
      />
      {/* Edit dialog: reuses RemoteAddDialog in edit mode, prefilled from editProject. */}
      <RemoteAddDialog
        open={editProject != null}
        onOpenChange={(o) => { if (!o) setEditProject(null); }}
        projects={projects}
        editTarget={editProject ?? undefined}
        onAdd={async (spec, label) => {
          if (!editProject) return;
          await update(editProject.id, { connection: spec, label });
          setEditProject(null);
        }}
      />
      {/* Keep Manage open behind the edit dialog (onEdit only sets editProject)
          so saving/cancelling the edit returns to the Manage list instead of
          dismissing everything. */}
      <ManageProjectsDialog
        open={manageOpen}
        onOpenChange={setManageOpen}
        projects={projects}
        onEdit={(p) => setEditProject(p)}
        onNewProject={() => setNewProjectOpen(true)}
      />
      <NewProjectDialog open={newProjectOpen} onOpenChange={setNewProjectOpen} />
    </header>
  );
}

/** Each tab's gap to the next, in px (the row's `gap-[4px]`). */
const TAB_GAP = 4;
/** Room kept for the "N more" button when some tabs are moved into it. */
const MORE_WIDTH = 92;

const sameIds = (a: readonly string[] | null, b: readonly string[] | null): boolean =>
  a === b || (a !== null && b !== null && a.length === b.length && a.every((id, i) => id === b[i]));

/**
 * The project tabs: one Tab stop (the active tab, or the one last moved to), arrows, Home and End move between
 * the shown tabs, Enter or Space switches to one. Dragging a tab reorders (and persists) the strip; the leading
 * number is always the tab's 1-based position. Tabs that do not fit move into "N more" ({@link fitProjectTabs}):
 * a moved tab stays mounted, invisible and out of the layout, so its width is still known.
 */
function ProjectTabList({
  projects,
  activeId,
  mac,
  onActivate,
  onReorder,
}: {
  projects: ProjectInfo[];
  activeId: string | null;
  mac: boolean;
  onActivate: (id: string) => void;
  onReorder: (ids: string[]) => void;
}): JSX.Element {
  const rowRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef(new Map<string, HTMLDivElement>());
  const [dragId, setDragId] = useState<string | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  /** The ids of the shown tabs, or null when every tab is shown. */
  const [shown, setShown] = useState<string[] | null>(null);
  /** Bumped when the row or a tab changes size. */
  const [sizes, setSizes] = useState(0);
  const needsKey = useInboxStore((s) =>
    projects
      .filter((p) => selectNeedCount(p.id)(s) > 0)
      .map((p) => p.id)
      .join('\n'),
  );
  const dismissed = useWelcomeStore((s) => s.dismissed);

  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setSizes((n) => n + 1));
    if (rowRef.current) ro.observe(rowRef.current);
    for (const el of tabRefs.current.values()) ro.observe(el);
    return () => ro.disconnect();
  }, [projects]);

  useLayoutEffect(() => {
    const available = rowRef.current?.clientWidth ?? 0;
    const needs = new Set(needsKey ? needsKey.split('\n') : []);
    const visible = fitProjectTabs({
      widths: projects.map((p) => (tabRefs.current.get(p.id)?.offsetWidth ?? 0) + TAB_GAP),
      available,
      moreWidth: MORE_WIDTH,
      activeIndex: projects.findIndex((p) => p.id === activeId),
      needs: projects.map((p) => needs.has(p.id)),
    });
    const next = visible.length === projects.length ? null : visible.map((i) => projects[i]!.id);
    setShown((prev) => (sameIds(prev, next) ? prev : next));
  }, [projects, activeId, needsKey, sizes]);

  const shownSet = useMemo(() => (shown ? new Set(shown) : null), [shown]);
  const shownIds = projects.filter((p) => !shownSet || shownSet.has(p.id)).map((p) => p.id);
  const hidden = projects.filter((p) => shownSet && !shownSet.has(p.id));
  const tabStop =
    focusId && shownIds.includes(focusId) ? focusId : activeId && shownIds.includes(activeId) ? activeId : shownIds[0];

  function onDrop(targetId: string): void {
    if (!dragId || dragId === targetId) return;
    const ids = projects.map((p) => p.id);
    const from = ids.indexOf(dragId);
    const to = ids.indexOf(targetId);
    if (from < 0 || to < 0) return;
    ids.splice(to, 0, ids.splice(from, 1)[0]!);
    setDragId(null);
    onReorder(ids);
  }

  function moveFocus(from: string, key: string): boolean {
    const at = shownIds.indexOf(from);
    if (at < 0 || shownIds.length === 0) return false;
    const target =
      key === 'ArrowRight'
        ? shownIds[(at + 1) % shownIds.length]
        : key === 'ArrowLeft'
          ? shownIds[(at - 1 + shownIds.length) % shownIds.length]
          : key === 'Home'
            ? shownIds[0]
            : key === 'End'
              ? shownIds[shownIds.length - 1]
              : undefined;
    if (!target) return false;
    setFocusId(target);
    tabRefs.current.get(target)?.focus();
    return true;
  }

  if (projects.length === 0) {
    return (
      <div className="flex min-w-0 flex-1 items-center gap-[8px] px-[4px] text-[12px] text-dim">
        <span>No projects yet</span>
        {dismissed ? (
          <Button
            size="sm"
            variant="ghost"
            className="app-no-drag"
            onClick={() => useWelcomeStore.getState().restore()}
          >
            Show welcome
          </Button>
        ) : null}
      </div>
    );
  }

  const moreItems: MenuEntry[] = hidden.map((p) => {
    const position = projects.indexOf(p) + 1;
    const shortcut = projectShortcut(position, mac);
    return {
      label: p.label,
      ...(shortcut ? { shortcut, ariaShortcut: `${mac ? 'Meta' : 'Control'}+${position}` } : {}),
      onSelect: () => onActivate(p.id),
    };
  });

  return (
    <div ref={rowRef} className="relative flex min-w-0 flex-1 items-center gap-[4px] overflow-hidden">
      <div role="tablist" aria-label="Projects" className="flex items-center gap-[4px]">
        {projects.map((p, i) => {
          const isShown = !shownSet || shownSet.has(p.id);
          return (
            <ProjectTab
              key={p.id}
              ref={(el) => {
                if (el) tabRefs.current.set(p.id, el);
                else tabRefs.current.delete(p.id);
              }}
              project={p}
              index={i}
              mac={mac}
              active={p.id === activeId}
              shown={isShown}
              tabStop={isShown && p.id === tabStop}
              dragging={dragId === p.id}
              onActivate={() => onActivate(p.id)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onActivate(p.id);
                } else if (moveFocus(p.id, e.key)) {
                  e.preventDefault();
                }
              }}
              onFocus={() => setFocusId(p.id)}
              onDragStart={() => setDragId(p.id)}
              onDragEnd={() => setDragId(null)}
              onDrop={() => onDrop(p.id)}
            />
          );
        })}
      </div>
      {hidden.length > 0 ? (
        <DropdownMenu
          label="More projects"
          trigger={
            <Button size="sm" variant="ghost" className="app-no-drag" data-project-overflow={hidden.length}>
              {`${hidden.length} more`}
              <ChevronDownIcon size={12} />
            </Button>
          }
          items={moreItems}
        />
      ) : null}
    </div>
  );
}

/**
 * A project tab's attention marks: how many of its windows need the user (warn), and an accent dot when one of its
 * problems or finished items is unseen. The same counts as the Attention button, for one project.
 */
function ProjectAttentionMarks({ projectId }: { projectId: string }): JSX.Element | null {
  const needs = useInboxStore(selectNeedCount(projectId));
  const unseen = useInboxStore(selectHasUnseen(projectId));
  if (needs === 0 && !unseen) return null;
  return (
    <span className="flex items-center gap-1" data-project-attention={projectId}>
      {needs > 0 ? (
        <span
          className="flex h-[16px] min-w-[16px] items-center justify-center rounded-full bg-warn px-[4px] text-[10px] font-bold text-bg"
          data-project-need-count={needs}
        >
          {needs}
          <span className="sr-only"> {needs === 1 ? 'needs you' : 'need you'}</span>
        </span>
      ) : null}
      {unseen ? (
        <span className="h-[6px] w-[6px] rounded-full bg-accent" title="Finished or stopped while you were away" data-project-unseen>
          <span className="sr-only">unseen agent updates</span>
        </span>
      ) : null}
    </span>
  );
}

interface ProjectTabProps {
  project: ProjectInfo;
  index: number;
  mac: boolean;
  active: boolean;
  /** False while the tab is moved into the "more" menu: it stays mounted (to be measured) but out of sight. */
  shown: boolean;
  /** The tab list's one Tab stop. */
  tabStop: boolean;
  dragging: boolean;
  onActivate: () => void;
  onKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>) => void;
  onFocus: () => void;
  onDragStart: () => void;
  onDragEnd: () => void;
  onDrop: () => void;
}

const ProjectTab = forwardRef<HTMLDivElement, ProjectTabProps>(function ProjectTab(
  { project, index, mac, active, shown, tabStop, dragging, onActivate, onKeyDown, onFocus, onDragStart, onDragEnd, onDrop },
  ref,
) {
  const status = useSessionStore(selectStatus(project.id));
  /** The element in the All projects area that had the keyboard when this tab was pressed, if any. */
  const areaFocusAtPress = useRef<HTMLElement | null>(null);
  // A strip tab of another project being dragged (P4.6): this tab takes it as a drop ("move the window here").
  const windowDrag = useSyncExternalStore(subscribeWindowDrag, currentWindowDrag);
  const takesWindow = windowDrag !== null && windowDrag.projectId !== project.id;
  const [windowOver, setWindowOver] = useState(false);
  useEffect(() => {
    if (!takesWindow) setWindowOver(false);
  }, [takesWindow]);
  // Color encodes the project's own connection state via theme-aware tokens.
  // Local tabs use 'added' (local is always connected after j49w fix) or
  // 'accent' while the active tab hasn't received a status event yet. The tab
  // names no host: a project's home host is only a default.
  const tone: 'neutral' | 'accent' | 'added' | 'removed' | 'warn' = status
    ? STATE_TONE[status.state]
    : active
      ? 'accent'
      : 'neutral';
  const inFlight = status?.state === 'connecting' || status?.state === 'reconnecting';
  const shortcut = projectShortcut(index + 1, mac);
  const keys = shortcut ? `  (${shortcut})` : '';
  // Full connection detail only in the tab tooltip, never in the visible text.
  const tooltipLabel =
    project.kind === 'remote' && project.connection.kind === 'remote'
      ? `${project.label}  (${project.connection.user}@${project.connection.host}:${project.connection.remotePath})${keys}`
      : `${project.label}${keys}`;
  return (
    <div
      ref={ref}
      role="tab"
      aria-selected={active}
      aria-hidden={shown ? undefined : true}
      tabIndex={tabStop ? 0 : -1}
      data-project-tab={project.id}
      draggable={shown}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragOver={(e) => {
        e.preventDefault();
        if (takesWindow) {
          e.dataTransfer.dropEffect = 'move';
          if (!windowOver) setWindowOver(true);
        }
      }}
      onDragLeave={() => setWindowOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setWindowOver(false);
        // A dragged window moves into this project (its workspace reports the outcome); otherwise a reorder.
        if (dropWindowOnProject(project.id)) return;
        onDrop();
      }}
      {...(takesWindow ? { 'data-window-drop-target': windowOver ? 'over' : 'ready' } : {})}
      // A project switch leaves the keyboard in the All projects area (docs/design/ui-global-area.md, decision 6):
      // a click on a tab pressed while the area held the keyboard gives it back to the element there once the switch
      // is asked for. The press itself is not prevented: that would stop the tab from being dragged.
      onMouseDown={() => {
        areaFocusAtPress.current = isFocusInGlobalArea() ? (document.activeElement as HTMLElement) : null;
      }}
      onClick={() => {
        const back = areaFocusAtPress.current;
        areaFocusAtPress.current = null;
        onActivate();
        if (back) returnFocusToArea(back);
      }}
      onKeyDown={onKeyDown}
      onFocus={onFocus}
      title={tooltipLabel}
      className={[
        'app-no-drag flex h-[28px] shrink-0 cursor-pointer select-none items-center gap-[6px] whitespace-nowrap rounded border px-[8px] text-[13px] outline-none focus-ring-inset',
        active
          ? 'border-edge-strong bg-bg font-semibold text-fg-strong'
          : 'border-transparent text-dim hover:bg-elev hover:text-fg',
        dragging ? 'opacity-50' : '',
        takesWindow ? (windowOver ? 'border-accent bg-accent/20 text-fg-strong' : 'border-dashed border-accent/60') : '',
        shown ? '' : 'pointer-events-none invisible absolute left-0 top-0',
      ].join(' ')}
    >
      {/* ⌘-number hint: always the current 1-based position. */}
      <span className="font-mono text-[10px] font-normal text-dim">{index + 1}</span>
      <StatusDot tone={tone} pulse={inFlight} />
      <span className="max-w-[180px] truncate">{project.label}</span>
      <ProjectAttentionMarks projectId={project.id} />
    </div>
  );
});

/**
 * Dialog for adding OR editing a remote project. When `editTarget` is
 * provided the dialog is in edit mode: fields are prefilled from the existing
 * connection and the primary button reads "Save" instead of "Add". The label
 * is preserved unchanged on edit (it was already set name-first by the
 * add-time logic or the relabel migration).
 */
export function RemoteAddDialog({
  open,
  onOpenChange,
  projects,
  editTarget,
  onAdd,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  projects: readonly Pick<ProjectInfo, 'label'>[];
  /** Present when the dialog is in edit mode; undefined for add mode. */
  editTarget?: ProjectInfo;
  onAdd: (spec: ConnectionSpec, label: string) => Promise<void>;
}): JSX.Element {
  const isEdit = editTarget != null;
  const existingConn =
    isEdit && editTarget.connection.kind === 'remote' ? editTarget.connection : null;

  const [host, setHost] = useState('');
  const [user, setUser] = useState('');
  const [port, setPort] = useState('22');
  const [remotePath, setRemotePath] = useState('');
  const [busy, setBusy] = useState(false);

  // Populate (or reset) form fields when the dialog opens or the edit target changes.
  useEffect(() => {
    if (open) {
      setHost(existingConn?.host ?? '');
      setUser(existingConn?.user ?? '');
      setPort(String(existingConn?.port ?? 22));
      setRemotePath(existingConn?.remotePath ?? '');
      setBusy(false);
    } else {
      setHost('');
      setUser('');
      setPort('22');
      setRemotePath('');
      setBusy(false);
    }
  // existingConn is derived from editTarget which is stable while the dialog
  // is open; we intentionally only refetch when `open` changes, not on each
  // render tick.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const field =
    'h-[28px] w-full rounded border border-control-edge bg-bg px-[8px] text-[13px] text-fg outline-none focus-ring aria-[invalid=true]:border-removed';
  // A port is a whole number from 1 to 65535; an empty field means the default, 22.
  const portNumber = port.trim() === '' ? 22 : Number(port);
  const portError =
    Number.isInteger(portNumber) && portNumber >= 1 && portNumber <= 65535 ? null : 'Use a number, 1 to 65535.';
  const valid = host.trim() && user.trim() && remotePath.trim() && portError === null;

  async function handleSubmit(): Promise<void> {
    if (!valid || busy) return;
    setBusy(true);
    try {
      // Edit: keep the existing label (already name-first). Add: compute fresh.
      const label = isEdit
        ? editTarget.label
        : remoteProjectLabel(basename(remotePath), projects);
      await onAdd(
        {
          kind: 'remote',
          host,
          user,
          port: portNumber,
          remotePath,
          identityPath: existingConn?.identityPath,
        },
        label,
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      // A project is a named group with a home host, not a kind: the edit names the project and what it changes.
      title={isEdit ? `Edit the connection of ${editTarget.label}` : 'Add remote project'}
      description={
        isEdit
          ? 'Where this project opens: a host over SSH and a directory on it. Only this project changes; to move every project on a host, use Edit address in Hosts.'
          : 'Connect over SSH. The host needs SSH + tmux.'
      }
      footer={
        <>
          <Button onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={!valid || busy}
            onClick={() => void handleSubmit()}
          >
            {busy ? (isEdit ? 'Saving…' : 'Adding…') : isEdit ? 'Save' : 'Add'}
          </Button>
        </>
      }
    >
      {/* Labelled fields: the label above, help below, an error in place of the help. Placeholders are examples. */}
      <div className="flex flex-col gap-[12px]">
        <Field label="Host" help="A host name, or an alias from your SSH config.">
          {(control) => (
            <input
              {...control}
              className={field}
              placeholder="build-box.example.com"
              autoComplete="off"
              spellCheck={false}
              value={host}
              onChange={(e) => setHost(e.target.value)}
            />
          )}
        </Field>
        <Field label="User" help="The account to sign in as on that host.">
          {(control) => (
            <input
              {...control}
              className={field}
              placeholder="me"
              autoComplete="off"
              spellCheck={false}
              value={user}
              onChange={(e) => setUser(e.target.value)}
            />
          )}
        </Field>
        <Field label="Port" hint="optional" help="Leave empty to use 22." error={portError}>
          {(control) => (
            <input
              {...control}
              className={field}
              inputMode="numeric"
              placeholder="22"
              value={port}
              onChange={(e) => setPort(e.target.value)}
            />
          )}
        </Field>
        <Field label="Repository path" help="The directory on the host that holds the repository.">
          {(control) => (
            <input
              {...control}
              className={field}
              placeholder="/home/me/project"
              autoComplete="off"
              spellCheck={false}
              value={remotePath}
              onChange={(e) => setRemotePath(e.target.value)}
            />
          )}
        </Field>
      </div>
    </Dialog>
  );
}

/**
 * Project management modal (step 4, P4.6; docs/design/ui-host-project-model.md "Project tabs and switching"). Deleting
 * and merging live here (not on the tabs) so a stray click cannot drop a project; each opens a dialog that says what
 * happens to the project's windows and has no default. A project with an SSH connection also gets Edit. Projects that
 * are a name only (no windows yet, so no tab) are listed after the others; New project… and the windows left by
 * deleted projects are reached from the footer.
 */
function ManageProjectsDialog({
  open,
  onOpenChange,
  projects,
  onEdit,
  onNewProject,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  projects: ProjectInfo[];
  /** Called when the user clicks Edit on a row with a connection to edit; receives the project. */
  onEdit: (project: ProjectInfo) => void;
  onNewProject: () => void;
}): JSX.Element {
  const nameOnly = useNameOnlyProjectsStore((s) => s.projects);
  const orphans = useOrphansStore((s) => s.windows.length);
  const [deleting, setDeleting] = useState<LifecycleProject | null>(null);
  const [merging, setMerging] = useState<LifecycleProject | null>(null);
  const none = projects.length === 0 && nameOnly.length === 0;
  return (
    <>
      <Dialog
        open={open}
        onOpenChange={onOpenChange}
        title="Manage projects"
        description="Delete projects you're done with, or merge one into another. Deleting a project never deletes files."
        footer={
          <>
            <Button onClick={onNewProject}>New project…</Button>
            {orphans > 0 ? (
              <Button onClick={() => useOrphansStore.getState().setDialogOpen(true)}>
                {`Windows from deleted projects (${orphans})…`}
              </Button>
            ) : null}
            <Button onClick={() => onOpenChange(false)}>Done</Button>
          </>
        }
      >
        {none ? (
          <p className="text-xs text-dim">No projects.</p>
        ) : (
          <div className="flex flex-col gap-[12px]">
            {projects.length > 0 ? (
              <ul className="flex flex-col gap-1" aria-label="Projects">
                {projects.map((p) => (
                  <ManageProjectRow
                    key={p.id}
                    project={p}
                    canMerge={projects.length + nameOnly.length > 1}
                    onDelete={() => setDeleting({ id: p.id, label: p.label, nameOnly: false })}
                    onMerge={() => setMerging({ id: p.id, label: p.label, nameOnly: false })}
                    onEdit={p.connection.kind === 'remote' ? () => onEdit(p) : undefined}
                  />
                ))}
              </ul>
            ) : null}
            {nameOnly.length > 0 ? (
              <section aria-labelledby="manage-name-only" className="flex flex-col gap-1">
                <h3 id="manage-name-only" className="text-[12px] font-medium text-fg">
                  No windows yet
                </h3>
                <p className="text-[12px] text-dim">
                  These projects have a name only and no tab. Move a window into one (a tab’s menu, Move to project…)
                  to place it on that window’s host.
                </p>
                <ul className="flex flex-col gap-1" aria-label="Projects with no windows">
                  {nameOnly.map((p) => (
                    <li
                      key={p.id}
                      className="flex items-center gap-2 rounded border border-edge bg-bg px-2 py-1.5 text-[13px]"
                      data-name-only-project
                    >
                      <span className="min-w-0 flex-1 truncate">{p.label}</span>
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`Delete ${p.label}`}
                        onClick={() => setDeleting({ id: p.id, label: p.label, nameOnly: true })}
                      >
                        Delete…
                      </Button>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
          </div>
        )}
      </Dialog>
      <DeleteProjectDialog project={deleting} onOpenChange={(o) => !o && setDeleting(null)} />
      <MergeProjectDialog project={merging} onOpenChange={(o) => !o && setMerging(null)} />
    </>
  );
}

export function ManageProjectRow({
  project,
  onDelete,
  onMerge,
  canMerge = true,
  onEdit,
}: {
  project: ProjectInfo;
  /** Opens the delete dialog (what happens to the windows is chosen there). */
  onDelete: () => void;
  /** Opens the merge dialog. */
  onMerge?: () => void;
  /** There is another project to merge into. */
  canMerge?: boolean;
  /** Present when the project has a connection to edit; opens the edit connection dialog. */
  onEdit?: () => void;
}): JSX.Element {
  const status = useSessionStore(selectStatus(project.id));
  const tone = status ? STATE_TONE[status.state] : 'neutral';
  return (
    <li className="flex items-center gap-2 rounded border border-edge bg-bg px-2 py-1.5 text-[13px]">
      <StatusDot tone={tone} pulse={status?.state === 'connecting'} />
      <span className="min-w-0 flex-1 truncate">{project.label}</span>
      {onEdit && (
        <Button size="sm" variant="ghost" aria-label={`Edit ${project.label}`} onClick={onEdit}>
          Edit
        </Button>
      )}
      {onMerge && (
        <Button
          size="sm"
          variant="ghost"
          aria-label={`Merge ${project.label} into another project`}
          disabled={!canMerge}
          {...(!canMerge ? { title: 'There is no other project to merge into.' } : {})}
          onClick={onMerge}
        >
          Merge into…
        </Button>
      )}
      <Button size="sm" variant="ghost" aria-label={`Delete ${project.label}`} onClick={onDelete}>
        Delete…
      </Button>
    </li>
  );
}
