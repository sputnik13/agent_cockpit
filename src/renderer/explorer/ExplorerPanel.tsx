import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { DirEntry } from '@shared/providers/types';
import {
  agentCockpit,
  logDiagnostic,
  locationLogScope,
  projectProblemsFilter,
  useProjectsStore,
  selectActiveProject,
  usePresenceStore,
} from '../providerClient';
import { ipcErrorText } from '../providerClient/ipcError';
import { unlistedSelectionOf, useActiveWorktree, useWorktreeStore } from '@renderer/worktree/worktreeStore';
import type { Location } from '@shared/hostProject/keys';
import { useActiveScope, useActiveProjectId, activeProjectIdOf, reachScopeOf } from '@renderer/workspace/navigationStore';
import { LocationChip } from '@renderer/locations/LocationChip';
import { worktreeSelectOptions } from '@renderer/worktree/worktreeOptions';
import { selectTabs, tabIdFor, useContentSelection } from '../content';
import { useExplorerStore } from './explorerStore';
import { FileTypeIcon } from './icons/FileTypeIcon';
import { FolderIcon } from './icons/FolderIcon';
import {
  absoluteUnder,
  fileRowMenu,
  notifyRowAction,
  type FileRowDescriptor,
} from '@renderer/files/rowMenu';
import {
  ContextMenu,
  IconButton,
  Panel,
  PanelBody,
  PanelHeaderActions,
  Row,
  SEARCH_INPUT_CLASS,
  SearchField,
  Select,
  Spinner,
  StateBlock,
  StatusDot,
  Toolbar,
} from '../ui';
import { ChevronDownIcon, ChevronIcon, CloseIcon, RefreshIcon } from '../ui/icons';
import { NoProjectState, ShownConnectingState, ShownOfflineState, useShownConnecting, useShownOffline } from '../workspace/panelStates';
import { useActiveChanges } from '../changes/changesStore';
import { ListFooter, StatusBadge, UpdatedAt, changeMarks, type ChangeMarks } from '../changes/changeRows';
import { useSettingsStore } from '../settings/settingsStore';
import { isHiddenFromChanges } from '@shared/watch/policy';
import { useTreeWalk, WALK_FOLDER_CAP, type TreeWalk } from './treeWalk';

const IGNORED = new Set(['.git', 'node_modules', '.DS_Store']);
const skipEntry = (e: DirEntry): boolean => IGNORED.has(e.name);
const INDENT = 12;
/** At most this many matching files are drawn; the footer says when there are more. */
const MATCH_ROW_CAP = 500;

/**
 * The change marks for the tree on screen: the Changes panel's changeset (the same compare target),
 * only while the Explorer reads the worktree that changeset belongs to. Null otherwise (root
 * browsing, another worktree, no changeset yet), so a mark never comes from another tree.
 */
const MarksContext = createContext<ChangeMarks | null>(null);
/** The text a filter is matching, for highlighting it in names. */
const HighlightContext = createContext('');

/** A name with each case-insensitive occurrence of `needle` marked. */
function Highlighted({ text, needle }: { text: string; needle: string }): JSX.Element {
  if (needle === '') return <>{text}</>;
  const lower = text.toLowerCase();
  const parts: ReactNode[] = [];
  let at = 0;
  for (let i = lower.indexOf(needle); i >= 0; i = lower.indexOf(needle, at)) {
    if (i > at) parts.push(text.slice(at, i));
    parts.push(
      <mark key={i} className="rounded-sm bg-warn/40 px-px text-fg-strong">
        {text.slice(i, i + needle.length)}
      </mark>,
    );
    at = i + needle.length;
  }
  if (at < text.length) parts.push(text.slice(at));
  return <>{parts}</>;
}

/** A folder holding a change: a dot named in words. */
function FolderMark(): JSX.Element {
  return <StatusDot tone="warn" role="img" aria-label="Contains changes" title="Contains changes" />;
}

/** File-tree Explorer for the active project. Lazily lists directories and
 *  feeds file selections into the shared content viewer. */
/** Dropdown value that selects the filesystem root (browse outside the project).
 *  Doubles as the read base: no worktree lives at `/`, so it never collides. */
const ROOT_VALUE = '/';

/**
 * Resolve `entryPath` to the row's menu/selection identity path: unchanged
 * (worktree/project-relative) in-project, or joined under the read base
 * (an absolute filesystem path, via the shared `absoluteUnder`) when
 * browsing outside the project (root-browse). Mirrors the `worktreePath`
 * read base both `DirNode` and `FileNode` already receive — this replaces
 * the old panel-local `absoluteUnder` call at the `FileNode` `targetPath`
 * site with a byte-for-byte-identical call into the shared resolver.
 */
function resolveRowPath(entryPath: string, worktreePath: string | undefined, external: boolean): string {
  return external ? absoluteUnder(worktreePath ?? ROOT_VALUE, entryPath) : entryPath;
}

/**
 * The location the Explorer lists: `key` keys the Explorer's own tree state (expansion, reveal,
 * root browsing) per location; `location` is set only when it is not the project's home, and then every listing,
 * file open and Download of the tree is addressed to it (the home reads through the project, as before).
 */
interface ExplorerScope {
  key: string | null;
  location: Location | null;
  /** The project whose panels the Explorer is in: the home is listed through it (never main's ambient project). */
  projectId: string | null;
}
const ExplorerScopeContext = createContext<ExplorerScope>({ key: null, location: null, projectId: null });

async function listDirAt(
  at: Pick<ExplorerScope, 'location' | 'projectId'>,
  dirPath: string,
  worktreePath: string | undefined,
): Promise<DirEntry[]> {
  if (at.location) return agentCockpit.location.listDir(at.location, dirPath, worktreePath);
  if (at.projectId === null) throw new Error('no project to list');
  return agentCockpit.provider.listDir(dirPath, worktreePath, at.projectId);
}

export function ExplorerPanel(): JSX.Element {
  const activeId = useActiveProjectId();
  // The presence that reaches the shown location (its own host's), when it is down.
  const offline = useShownOffline();
  const disconnected = offline !== null;
  const connecting = useShownConnecting();
  // The location the panels show (the active project's home, or what it follows or is pinned to).
  const scope = useActiveScope();
  // The presence that reaches the shown location is still connecting (the project's own included): nothing can be
  // listed yet (main refuses "helper RPC unavailable"), so the tree is not mounted and no walk runs; it first
  // mounts at `connected` and lists once. Only `connecting`: a `reconnecting` mux overlay leaves the tree mounted.
  const reachScope = scope ? reachScopeOf(scope) : null;
  const reachConnecting = usePresenceStore((s) => (reachScope ? s.statuses[reachScope]?.state === 'connecting' : false));
  const key = scope?.key ?? null;
  const awayLocation = scope && scope.key !== scope.homeKey ? scope.location : null;
  const explorerScope = useMemo<ExplorerScope>(
    () => ({ key, location: awayLocation, projectId: activeId }),
    [key, awayLocation, activeId],
  );
  // Which worktree the Explorer lists/opens from — the shared SSOT (also drives
  // Changes). Null (or the primary worktree) reads from the location's root.
  const worktreeSlice = useActiveWorktree();
  const { worktrees, activeWorktree } = worktreeSlice;
  const adhoc = unlistedSelectionOf(worktreeSlice);
  const setWorktree = useWorktreeStore((s) => s.setWorktree);
  // Explorer-only "browse the filesystem root" toggle. Kept in Explorer-local
  // state (NOT the shared worktree selection) so it never moves the Changes panel.
  const rootBrowse = useExplorerStore((s) => (key ? s.rootBrowse[key] ?? false : false));
  const setRootBrowse = useExplorerStore((s) => s.setRootBrowse);
  // Copy and download are confirmed with a toast.
  const onActionComplete = notifyRowAction;
  // Manual "force refresh" trigger (local component state, not explorerStore —
  // this is a re-LISTING, never a tree reset). Bumped by the toolbar button and
  // threaded as a prop through DirChildren/DirNode; each mounted DirChildren
  // re-runs its listDir effect once per bump without remounting.
  const [refreshKey, setRefreshKey] = useState(0);
  const [text, setText] = useState('');
  const filterRef = useRef<HTMLInputElement>(null);
  // Clearing from a button that then goes away (the field's Clear, the no-match block's action)
  // puts the caret back in the field, so focus does not fall to the page.
  const clearFilter = (): void => {
    setText('');
    filterRef.current?.focus();
  };
  const needle = text.trim().toLowerCase();
  // When the top level was last listed (the footer's "updated" time; the tree is not watched).
  const [listedAt, setListedAt] = useState<Date | null>(null);

  // Change marks from the Changes panel's changeset, only for the tree it describes.
  const { changeset } = useActiveChanges();
  const showAllChanges = useSettingsStore((s) => s.settings.showAllChanges);
  const marks = useMemo(
    () =>
      !rootBrowse && changeset !== null && activeWorktree !== null && changeset.worktree === activeWorktree
        ? changeMarks(changeset.files.filter((f) => !isHiddenFromChanges(f.newPath, { showAll: showAllChanges })))
        : null,
    [rootBrowse, changeset, activeWorktree, showAllChanges],
  );

  // Read base: `/` when browsing root, else the selected worktree (undefined =
  // project root). Root selections are external (absolute path, no git diff).
  const base = rootBrowse ? ROOT_VALUE : (activeWorktree ?? undefined);
  const walk = useTreeWalk(
    activeId !== null && !disconnected && !reachConnecting && needle !== '',
    `${key ?? ''}:${base ?? ''}:${refreshKey}`,
    (dirPath) => listDirAt(explorerScope, dirPath, base),
    skipEntry,
  );

  if (!activeId) {
    return (
      <Panel>
        <NoProjectState detail="Open a project to browse its files." />
      </Panel>
    );
  }
  if (offline) {
    return (
      <Panel>
        <ShownOfflineState offline={offline} what="its files" />
      </Panel>
    );
  }
  if (connecting) {
    return (
      <Panel>
        <ShownConnectingState connecting={connecting} />
      </Panel>
    );
  }
  if (reachConnecting) {
    return (
      <Panel>
        <StateBlock kind="loading" title="Reading files…" />
      </Panel>
    );
  }
  // Same "<workspace> - <branch>" options as the Changes selector, plus an
  // Explorer-only trailing "Root (/)" entry for browsing outside the project.
  const options = [...worktreeSelectOptions(worktrees, adhoc), { value: ROOT_VALUE, label: 'Root (/)' }];
  const selectValue = rootBrowse ? ROOT_VALUE : (activeWorktree ?? '');
  const matches = walk === null ? [] : walk.files.filter((f) => f.name.toLowerCase().includes(needle));
  return (
    <ExplorerScopeContext.Provider value={explorerScope}>
    <Panel>
      {/* Panel actions sit in the group header (docs/design/ui-ux-revamp.md, "Panel groups"). */}
      <PanelHeaderActions label="Explorer actions">
        <IconButton label="Refresh files" size="sm" onClick={() => setRefreshKey((k) => k + 1)}>
          <RefreshIcon />
        </IconButton>
      </PanelHeaderActions>
      <Toolbar>
        <LocationChip panel="Explorer" />
        <Select
          aria-label="Worktree"
          label="Worktree"
          value={selectValue}
          onValueChange={(v) => {
            if (v === ROOT_VALUE) {
              // Browse root — Explorer-local only; leave the shared worktree as-is.
              if (key) setRootBrowse(key, true);
            } else if (key) {
              setWorktree(key, v);
              setRootBrowse(key, false);
            }
          }}
          options={options}
          placeholder="none"
          className="max-w-[260px] shrink"
        />
      </Toolbar>
      <Toolbar>
        <SearchField className="min-w-0 flex-1">
          <input
            ref={filterRef}
            aria-label="Filter files"
            type="text"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && text !== '') {
                e.stopPropagation();
                setText('');
              }
            }}
            placeholder="Filter files"
            className={SEARCH_INPUT_CLASS}
          />
        </SearchField>
        {text !== '' ? (
          <IconButton label="Clear filter" size="sm" onClick={clearFilter}>
            <CloseIcon />
          </IconButton>
        ) : null}
      </Toolbar>
      <PanelBody>
        <MarksContext.Provider value={marks}>
          {needle !== '' ? (
            <FilteredTree
              walk={walk}
              matches={matches}
              needle={needle}
              text={text.trim()}
              worktreePath={base}
              external={rootBrowse}
              onActionComplete={onActionComplete}
              onClear={clearFilter}
            />
          ) : null}
          {/* The tree stays mounted under a filter (hidden), so clearing it shows the tree as it
              was, without listing it again.
              key on project+base so the tree resets on reconnect AND on a base
              switch (worktree or root) — drops stale expanded children.
              refreshKey is a PROP, never part of this key — bumping it must
              re-list in place, not remount the tree. */}
          <div hidden={needle !== ''}>
            <DirChildren
              key={`${key ?? ''}:${base ?? ''}`}
              dirPath=""
              depth={0}
              worktreePath={base}
              external={rootBrowse}
              onActionComplete={onActionComplete}
              refreshKey={refreshKey}
              onListed={setListedAt}
            />
          </div>
        </MarksContext.Provider>
      </PanelBody>
      <ExplorerFooter walk={needle !== '' ? walk : null} filtering={needle !== ''} matches={matches.length} marks={marks} listedAt={listedAt} />
    </Panel>
    </ExplorerScopeContext.Provider>
  );
}

/** Totals and the "updated" time: what the filter found, or how many files changed. */
function ExplorerFooter({
  walk,
  filtering,
  matches,
  marks,
  listedAt,
}: {
  walk: TreeWalk | null;
  filtering: boolean;
  matches: number;
  marks: ChangeMarks | null;
  listedAt: Date | null;
}): JSX.Element {
  const n = (v: number): string => v.toLocaleString('en-US');
  let totals: string | null = null;
  if (filtering) {
    if (walk === null || !walk.done) totals = `Searching… ${n(walk?.files.length ?? 0)} files so far`;
    else {
      totals = `${n(matches)} of ${n(walk.files.length)} ${walk.files.length === 1 ? 'file' : 'files'} match`;
      if (walk.truncated) totals += ` · searched the first ${n(WALK_FOLDER_CAP)} folders`;
    }
  } else if (marks !== null && marks.files.size > 0) {
    totals = `${n(marks.files.size)} ${marks.files.size === 1 ? 'file' : 'files'} changed`;
  }
  return (
    <ListFooter updated={<UpdatedAt at={filtering ? (walk?.finishedAt ?? null) : listedAt} />}>{totals}</ListFooter>
  );
}

/**
 * The tree narrowed to the files whose name matches the filter: every match under its folders,
 * all open, names highlighted. Folder rows here only show the way; the tree's own open state is
 * kept for when the filter is cleared.
 */
function FilteredTree({
  walk,
  matches,
  needle,
  text,
  worktreePath,
  external,
  onActionComplete,
  onClear,
}: {
  walk: TreeWalk | null;
  matches: DirEntry[];
  needle: string;
  text: string;
  worktreePath?: string;
  external: boolean;
  onActionComplete: (message: string) => void;
  onClear: () => void;
}): JSX.Element {
  const shown = matches.slice(0, MATCH_ROW_CAP);
  const children = useMemo(() => {
    // Parent path -> the folders and matching files under it that lead to a match.
    const parentOf = (path: string): string => {
      const slash = path.lastIndexOf('/');
      return slash < 0 ? '' : path.slice(0, slash);
    };
    const keep = new Set<string>();
    for (const f of shown) for (let p = parentOf(f.path); p !== '' && !keep.has(p); p = parentOf(p)) keep.add(p);
    const byParent = new Map<string, DirEntry[]>();
    const add = (e: DirEntry): void => {
      const list = byParent.get(parentOf(e.path)) ?? [];
      list.push(e);
      byParent.set(parentOf(e.path), list);
    };
    for (const d of walk?.dirs ?? []) if (keep.has(d.path)) add(d);
    for (const f of shown) add(f);
    for (const list of byParent.values())
      list.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
    return byParent;
    // `shown` is derived from `matches`, which changes with the walk and the needle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [walk, matches]);

  if (walk === null || (!walk.done && shown.length === 0)) {
    return <StateBlock kind="loading" title="Searching files…" />;
  }
  if (walk.done && shown.length === 0) {
    return (
      <StateBlock
        kind="no-match"
        title={`No files match "${text}"`}
        detail={`None of the ${walk.files.length.toLocaleString('en-US')} files has "${text}" in its name.`}
        actions={[{ label: 'Clear filter', onAction: onClear }]}
      />
    );
  }
  const render = (parent: string, depth: number): ReactNode =>
    (children.get(parent) ?? []).map((e) =>
      e.isDir ? (
        <div key={e.path}>
          <FolderRow
            entry={e}
            depth={depth}
            open
            worktreePath={worktreePath}
            external={external}
            onActionComplete={onActionComplete}
          />
          {render(e.path, depth + 1)}
        </div>
      ) : (
        <FileNode
          key={e.path}
          entry={e}
          depth={depth}
          worktreePath={worktreePath}
          external={external}
          onActionComplete={onActionComplete}
        />
      ),
    );
  return (
    <HighlightContext.Provider value={needle}>
      <div data-testid="explorer-filtered-tree">{render('', 0)}</div>
      {matches.length > shown.length ? (
        <div className="px-[8px] py-[4px] text-[11px] text-dim">
          Showing the first {MATCH_ROW_CAP.toLocaleString('en-US')} matches; type more to narrow them.
        </div>
      ) : null}
    </HighlightContext.Provider>
  );
}

/** The last top-level listing failure written to the app log, per project (cleared by a listing that succeeds). */
const loggedRootFailure = new Map<string, string>();

function DirChildren({
  dirPath,
  depth,
  worktreePath,
  external = false,
  onActionComplete,
  refreshKey,
  onListed,
}: {
  dirPath: string;
  depth: number;
  worktreePath?: string;
  /** True when browsing the filesystem root: file selections are external
   *  (absolute path, no git diff) rather than in-project. */
  external?: boolean;
  /** The top level reports when it was listed (the footer's "updated" time). */
  onListed?: (at: Date) => void;
  /** Row-menu feedback (a success toast, `notifyRowAction`), forwarded into
   *  the row menu context for both file and dir rows. */
  onActionComplete: (message: string) => void;
  /** Bumped by the toolbar Refresh button; re-runs the listDir effect below.
   *  Never resets `entries` to null on its own, so a bump re-lists in place
   *  with no loading flash — see the effect's lack of a reset on dep change. */
  refreshKey: number;
}): JSX.Element {
  const [entries, setEntries] = useState<DirEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);

  const scopeAt = useContext(ExplorerScopeContext);
  useEffect(() => {
    let active = true;
    void listDirAt(scopeAt, dirPath, worktreePath)
      .then((es) => {
        if (!active) return;
        if (depth === 0) loggedRootFailure.delete(activeProjectIdOf() ?? '');
        setError(null);
        setEntries(es.filter((e) => !skipEntry(e)));
        onListed?.(new Date());
      })
      .catch((err: unknown) => {
        if (!active) return;
        const reason = ipcErrorText(err);
        // The panel offers "Show in Logs" for this error (the top level only states it as an error block):
        // written once per distinct reason, so a Retry or a refresh that fails the same way adds nothing.
        const projectId = activeProjectIdOf();
        if (depth === 0 && loggedRootFailure.get(projectId ?? '') !== reason) {
          loggedRootFailure.set(projectId ?? '', reason);
          logDiagnostic('error', 'explorer', `Could not list ${dirPath || 'the project root'}: ${reason}`, {
            event: 'explorer.read.failed',
            scope: locationLogScope(projectId, scopeAt.location?.hostId),
          });
        }
        setError(reason);
        setEntries([]);
      });
    return () => {
      active = false;
    };
  }, [dirPath, worktreePath, refreshKey, retry, depth, onListed, scopeAt]);

  // The top level fills the panel with the shared state block; a nested folder states it in its own row.
  if (depth === 0) {
    if (error !== null) {
      return (
        <StateBlock
          kind="error"
          title="Could not list the files"
          detail={error}
          logged
          logsFilter={projectProblemsFilter(activeProjectIdOf())}
          actions={[{ label: 'Retry', onAction: () => setRetry((n) => n + 1) }]}
        />
      );
    }
    if (entries === null) return <StateBlock kind="loading" title="Reading files…" />;
    if (entries.length === 0) return <StateBlock kind="empty" title="This folder is empty" />;
  } else if (error !== null) {
    return (
      <div className="truncate px-2 py-1 text-xs text-removed" style={{ paddingLeft: depth * INDENT + 8 }} title={error}>
        Could not read this folder: {error}
      </div>
    );
  }
  if (entries === null) {
    return (
      <div className="flex items-center gap-2 px-2 py-1 text-xs text-dim" style={{ paddingLeft: depth * INDENT + 8 }}>
        <Spinner /> loading…
      </div>
    );
  }
  return (
    <>
      {entries.map((e) =>
        e.isDir ? (
          <DirNode
            key={e.path}
            entry={e}
            depth={depth}
            worktreePath={worktreePath}
            external={external}
            onActionComplete={onActionComplete}
            refreshKey={refreshKey}
          />
        ) : (
          <FileNode
            key={e.path}
            entry={e}
            depth={depth}
            worktreePath={worktreePath}
            external={external}
            onActionComplete={onActionComplete}
          />
        ),
      )}
    </>
  );
}

function DirNode({
  entry,
  depth,
  worktreePath,
  external = false,
  onActionComplete,
  refreshKey,
}: {
  entry: DirEntry;
  depth: number;
  worktreePath?: string;
  external?: boolean;
  onActionComplete: (message: string) => void;
  /** Forwarded straight through to the nested DirChildren when open — see
   *  DirChildren's own refreshKey doc comment. */
  refreshKey: number;
}): JSX.Element {
  const { key } = useContext(ExplorerScopeContext);
  // Expansion lives in the store so a programmatic reveal (from a clicked link)
  // can expand ancestor directories of a target file.
  const open = useExplorerStore((s) => (key ? s.expanded[key]?.has(entry.path) ?? false : false));
  const toggle = useExplorerStore((s) => s.toggle);
  return (
    <>
      <FolderRow
        entry={entry}
        depth={depth}
        open={open}
        onToggle={() => key && toggle(key, entry.path)}
        worktreePath={worktreePath}
        external={external}
        onActionComplete={onActionComplete}
      />
      {open && (
        <DirChildren
          dirPath={entry.path}
          depth={depth + 1}
          worktreePath={worktreePath}
          external={external}
          onActionComplete={onActionComplete}
          refreshKey={refreshKey}
        />
      )}
    </>
  );
}

/** A folder's row: chevron, folder icon, name, its change mark, and the row menu. */
function FolderRow({
  entry,
  depth,
  open,
  onToggle,
  worktreePath,
  external = false,
  onActionComplete,
}: {
  entry: DirEntry;
  depth: number;
  open: boolean;
  /** Absent in the filtered tree, where every folder on the way to a match is shown open. */
  onToggle?: () => void;
  worktreePath?: string;
  external?: boolean;
  onActionComplete: (message: string) => void;
}): JSX.Element {
  const activeProject = useProjectsStore(selectActiveProject);
  const marks = useContext(MarksContext);
  const needle = useContext(HighlightContext);
  // Same path resolution FileNode uses for its selection target — directories
  // are never selected/opened, but the menu still needs a resolved path for
  // the copy actions (root-browse: absolute; in-project: entry.path as-is).
  const menuPath = resolveRowPath(entry.path, worktreePath, external);
  const descriptor: FileRowDescriptor = {
    relPath: menuPath,
    worktreePath: external ? '' : worktreePath,
    isDir: true,
    downloadable: false,
    // D1 (ynz8.5): root-browse rows have no project-relative meaning.
    relativeAvailable: !external,
  };
  const menuItems = fileRowMenu(descriptor, { activeProject, onActionComplete });
  return (
    <ContextMenu items={menuItems}>
      <Row
        onClick={onToggle}
        interactive={onToggle !== undefined}
        prefix={
          <span className="flex items-center gap-1">
            <span className="w-3 text-dim">{open ? <ChevronDownIcon size={12} /> : <ChevronIcon size={12} />}</span>
            <FolderIcon open={open} />
          </span>
        }
        suffix={marks?.dirs.has(entry.path) ? <FolderMark /> : undefined}
        style={{ paddingLeft: depth * INDENT + 8 }}
        title={entry.path}
      >
        <Highlighted text={entry.name} needle={needle} />
      </Row>
    </ContextMenu>
  );
}

function FileNode({
  entry,
  depth,
  worktreePath,
  external = false,
  onActionComplete,
}: {
  entry: DirEntry;
  depth: number;
  worktreePath?: string;
  external?: boolean;
  onActionComplete: (message: string) => void;
}): JSX.Element {
  const activeId = useActiveProjectId();
  const activeProject = useProjectsStore(selectActiveProject);
  const select = useContentSelection((s) => s.select);
  const marks = useContext(MarksContext);
  const needle = useContext(HighlightContext);
  const status = marks?.files.get(entry.path);
  // Subscribe to the active project's tabs slice (not the stable `selectionFor`
  // action) so the active-row highlight re-renders when the active tab
  // changes; see panels.tsx ContentPanelHost for the same fix.
  const activeTabId = useContentSelection((s) => selectTabs(activeId)(s).activeId);
  // A root-browsed file is outside any repo: select it as an absolute
  // 'external-file' (no git diff) instead of an in-project 'file'. Uses the
  // shared resolver (moved from this file's own removed `absoluteUnder`) —
  // same base/relPath inputs, so the result is byte-for-byte identical.
  const targetPath = resolveRowPath(entry.path, worktreePath, external);
  const targetKind = external ? 'external-file' : 'file';
  // The row is active when the front tab is this file's fully-qualified path,
  // however that tab was opened (Changes, Explorer, or a link).
  const active =
    activeTabId !== null &&
    activeTabId ===
      tabIdFor(
        { path: targetPath, worktreePath: external ? '' : (worktreePath ?? ''), kind: targetKind },
        activeProject,
      );
  // Scroll into view when this file is the reveal target of a clicked link.
  const { key: explorerKey, location } = useContext(ExplorerScopeContext);
  const isRevealTarget = useExplorerStore((s) => (explorerKey ? s.revealTarget[explorerKey] === entry.path : false));
  const consumeRevealTarget = useExplorerStore((s) => s.consumeRevealTarget);
  // `Row` forwards its ref to its root `<div>` (ynz8.3 D1), so it can be the
  // scroll-into-view target directly — no separate wrapper `<div>` needed.
  const rowRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (isRevealTarget && explorerKey) {
      rowRef.current?.scrollIntoView({ block: 'nearest' });
      consumeRevealTarget(explorerKey);
    }
  }, [isRevealTarget, explorerKey, consumeRevealTarget]);
  const descriptor: FileRowDescriptor = {
    relPath: targetPath,
    worktreePath: external ? '' : worktreePath,
    isDir: false,
    downloadable: true,
    // D1 (ynz8.5): root-browse rows have no project-relative meaning.
    relativeAvailable: !external,
    location: external ? null : location,
  };
  const menuItems = fileRowMenu(descriptor, { activeProject, onActionComplete });
  return (
    <ContextMenu items={menuItems}>
      <Row
        ref={rowRef}
        active={active}
        onClick={() => {
          if (!activeId) return;
          if (external) {
            // External read: absolute path, empty base, no baseline (no git diff).
            select(activeId, { path: targetPath, worktreePath: '', kind: 'external-file' });
          } else {
            // No `baseline` here — see openLinkTarget.ts's identical fix
            // (local_repo_explorer, "raw content view fails for a file
            // absent at HEAD"): a plain Explorer file open is not a
            // diff-target selection, and forcing a `gitRef: 'HEAD'` read
            // onto RawFile falsely reports an untracked/new file as not
            // found instead of showing its real working-tree content. Diff
            // mode still compares against HEAD by default via
            // getDiffBundle's own fallback.
            select(activeId, {
              path: entry.path,
              worktreePath: worktreePath ?? '',
              kind: 'file',
              ...(location ? { location } : {}),
            });
          }
        }}
        prefix={
          <span className="flex items-center gap-1">
            {/* spacer aligns the file icon under the folder chevron column */}
            <span className="w-3" />
            <FileTypeIcon name={entry.name} />
          </span>
        }
        suffix={status ? <StatusBadge status={status} /> : undefined}
        style={{ paddingLeft: depth * INDENT + 8 }}
        title={entry.path}
      >
        <span className={active ? 'text-fg-strong' : undefined}>
          <Highlighted text={entry.name} needle={needle} />
        </span>
      </Row>
    </ContextMenu>
  );
}
