import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FileChange, FileChangeStatus } from '@shared/ipc/channels';
import {
  Badge,
  ContextMenu,
  IconButton,
  Panel,
  PanelBody,
  PanelHeaderActions,
  Row,
  Select,
  StateBlock,
  Toolbar,
  cn,
} from '@renderer/ui';
import { useActiveChanges, useChangesStore, type DiffTarget } from './changesStore';
import { unlistedSelectionOf, useActiveWorktree, useWorktreeStore } from '@renderer/worktree/worktreeStore';
import { useActiveScope, useActiveProjectId } from '@renderer/workspace/navigationStore';
import { LocationChip } from '@renderer/locations/LocationChip';
import { worktreeSelectOptions } from '@renderer/worktree/worktreeOptions';
import { useFollowTerminalCwd } from './followCwd';
import { useContentSelection } from '@renderer/content';
import {
  projectProblemsFilter,
  useProjectsStore,
  useSessionStore,
  isDisconnected,
  selectActiveProject,
} from '@renderer/providerClient';
import { useSettingsStore } from '@renderer/settings/settingsStore';
import { isHiddenFromChanges } from '@shared/watch/policy';
import { fileRowMenu, notifyRowAction, type FileRowDescriptor } from '@renderer/files/rowMenu';
import { OfflineState } from '@renderer/workspace/panelStates';
import { CheckIcon, RefreshIcon, SearchIcon } from '../ui/icons';
import {
  ListFooter,
  PathName,
  StatusBadge,
  UpdatedAt,
  changeSizeText,
  changeTotals,
  isChanged,
} from './changeRows';

/** A filter chip (ui-design-language.md, "Filter chip"): a rounded toggle with a label and a count. */
function FilterChip({
  label,
  count,
  on,
  onSelect,
}: {
  label: string;
  count: number;
  on: boolean;
  onSelect: () => void;
}): JSX.Element {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onSelect}
      className={cn(
        'inline-flex h-[22px] shrink-0 items-center gap-[4px] rounded-full border px-[8px] text-[12px] outline-none focus-ring transition-colors',
        on ? 'border-accent bg-accent/15 text-fg-strong' : 'border-control-edge text-dim hover:text-fg',
      )}
    >
      {/* The chosen filter carries a check, not only a colour. */}
      {on ? <CheckIcon size={12} aria-hidden /> : null}
      {label}{' '}
      <span className="font-semibold tabular-nums">{count.toLocaleString('en-US')}</span>
    </button>
  );
}

/** A small outlined word on a row ("staged", "binary"). */
function RowTag({ children }: { children: string }): JSX.Element {
  return (
    <span className="inline-flex h-[16px] items-center rounded-full border border-edge-strong px-[6px] text-[10px] leading-none text-dim">
      {children}
    </span>
  );
}

type FilterMode = 'all' | 'changed' | 'untracked';

const FILTERS: { id: FilterMode; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'changed', label: 'Changed' },
  { id: 'untracked', label: 'Untracked' },
];

/** The list's groups, in order, each under its heading. */
const GROUPS: { id: 'changed' | 'untracked' | 'ignored'; label: string; has: (s: FileChangeStatus) => boolean }[] = [
  { id: 'changed', label: 'Changed', has: isChanged },
  { id: 'untracked', label: 'Untracked', has: (st) => st === 'untracked' },
  { id: 'ignored', label: 'Ignored', has: (st) => st === 'ignored' },
];

/** A virtual list item: a group heading or a file row (both one row high). */
type ListItem =
  | { kind: 'heading'; key: string; label: string; count: number }
  | { kind: 'file'; key: string; file: FileChange };

/**
 * Changes rows are deliberately fixed-height so the PanelBody scroll range can
 * be virtualized without measuring every file. Eight viewport-adjacent rows
 * are retained above/below the viewport for smooth wheel scrolling.
 */
const CHANGE_ROW_HEIGHT = 28;
const CHANGE_ROW_OVERSCAN = 8;
const DEFAULT_VIEWPORT_HEIGHT = 400;

interface VirtualRange {
  start: number;
  end: number;
}

function getVirtualRange(
  itemCount: number,
  scrollTop: number,
  viewportHeight: number,
): VirtualRange {
  const firstVisible = Math.floor(scrollTop / CHANGE_ROW_HEIGHT);
  const visibleCount = Math.ceil(viewportHeight / CHANGE_ROW_HEIGHT);

  return {
    start: Math.max(0, firstVisible - CHANGE_ROW_OVERSCAN),
    end: Math.min(itemCount, firstVisible + visibleCount + CHANGE_ROW_OVERSCAN),
  };
}

function matchesMode(file: FileChange, mode: FilterMode): boolean {
  switch (mode) {
    case 'changed':
      return isChanged(file.status);
    case 'untracked':
      return file.status === 'untracked';
    case 'all':
    default:
      return true;
  }
}

export function ChangesPanel(): JSX.Element {
  // Auto-follow the active terminal pane's cwd when the toggle is on.
  useFollowTerminalCwd();

  const { changeset, loading, selectedPath, baseline, target, branchPoint, error } = useActiveChanges();
  const worktreeSlice = useActiveWorktree();
  const { worktrees, activeWorktree } = worktreeSlice;
  const adhoc = unlistedSelectionOf(worktreeSlice);
  // The location the panels show (step 4, P4.3): the Changes slice is keyed by it; a location other than the
  // project's home is carried on what this panel opens, so Content reads it there.
  const scope = useActiveScope();
  const key = scope?.key ?? null;
  const awayLocation = scope && scope.key !== scope.homeKey ? scope.location : null;
  const setWorktree = useWorktreeStore((s) => s.setWorktree);
  const select = useChangesStore((s) => s.select);
  const setTarget = useChangesStore((s) => s.setTarget);
  const selectContent = useContentSelection((s) => s.select);
  const activeId = useActiveProjectId();
  const activeProject = useProjectsStore(selectActiveProject);
  const disconnected = useSessionStore(isDisconnected(activeId));
  // Copy and download are confirmed with a toast.
  const onActionComplete = notifyRowAction;

  const selectFile = (file: FileChange): void => {
    if (!activeId || !key) return;
    select(key, file.newPath);
    selectContent(activeId, {
      path: file.newPath,
      worktreePath: activeWorktree ?? '',
      kind: 'change',
      oldPath: file.oldPath,
      ...(baseline !== undefined ? { baseline } : {}),
      ...(awayLocation ? { location: awayLocation } : {}),
    });
  };

  const [text, setText] = useState('');
  const [mode, setMode] = useState<FilterMode>('all');
  const clearFilters = (): void => {
    setText('');
    setMode('all');
  };
  const listRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(DEFAULT_VIEWPORT_HEIGHT);
  const showAllChanges = useSettingsStore((s) => s.settings.showAllChanges);

  const files = useMemo(() => changeset?.files ?? [], [changeset]);

  // Surface policy: hide `.git`/`.beads` rows by default (shared watch policy);
  // the "show all changes" setting reveals them. Display-only — these paths are
  // still watched. The count reflects the surfaced (post-policy) set.
  const surfaced = useMemo(
    () => files.filter((f) => !isHiddenFromChanges(f.newPath, { showAll: showAllChanges })),
    [files, showAllChanges],
  );

  // The text filter first: each chip counts what it would show with the text as typed.
  const textMatched = useMemo(() => {
    const needle = text.trim().toLowerCase();
    return needle.length === 0 ? surfaced : surfaced.filter((f) => f.newPath.toLowerCase().includes(needle));
  }, [surfaced, text]);
  const chipCounts = useMemo(
    () => ({
      all: textMatched.length,
      changed: textMatched.filter((f) => matchesMode(f, 'changed')).length,
      untracked: textMatched.filter((f) => matchesMode(f, 'untracked')).length,
    }),
    [textMatched],
  );
  const filtered = useMemo(() => textMatched.filter((f) => matchesMode(f, mode)), [textMatched, mode]);

  // The list: each group under its heading, in the changeset's (path) order within a group.
  const items = useMemo<ListItem[]>(() => {
    const out: ListItem[] = [];
    for (const g of GROUPS) {
      const groupFiles = filtered.filter((f) => g.has(f.status));
      if (groupFiles.length === 0) continue;
      out.push({ kind: 'heading', key: `group:${g.id}`, label: g.label, count: groupFiles.length });
      for (const f of groupFiles) out.push({ kind: 'file', key: f.newPath, file: f });
    }
    return out;
  }, [filtered]);
  const totals = useMemo(() => changeTotals(filtered), [filtered]);

  const worktreeOptions = worktreeSelectOptions(worktrees, adhoc);

  // Diff-target selector options. The branch-point label shows the resolved
  // parent ref so the user sees exactly what they're comparing against.
  const branchPointLabel =
    target === 'branchPoint' && branchPoint
      ? `Branch point (${branchPoint.parentRef})`
      : target === 'branchPoint' && branchPoint === null
        ? 'Branch point (no parent)'
        : 'Branch point';
  const targetOptions: { value: DiffTarget; label: string }[] = [
    { value: 'head', label: 'HEAD' },
    { value: 'branchPoint', label: branchPointLabel },
  ];

  const virtualRange = getVirtualRange(items.length, scrollTop, viewportHeight);

  // PanelBody remains the only scroll owner. The list is its direct child, so
  // use its parent to observe and drive the virtual window without introducing
  // a nested scrolling region.
  useLayoutEffect(() => {
    const scroller = listRef.current?.parentElement;
    if (!scroller) return;

    const nextViewportHeight = scroller.clientHeight || DEFAULT_VIEWPORT_HEIGHT;
    const maxScrollTop = Math.max(0, items.length * CHANGE_ROW_HEIGHT - nextViewportHeight);
    if (scroller.scrollTop > maxScrollTop) scroller.scrollTop = maxScrollTop;

    setViewportHeight(nextViewportHeight);
    setScrollTop(scroller.scrollTop);
  }, [items.length]);

  useEffect(() => {
    const scroller = listRef.current?.parentElement;
    if (!scroller) return;

    const syncViewport = (): void => {
      setViewportHeight(scroller.clientHeight || DEFAULT_VIEWPORT_HEIGHT);
      setScrollTop(scroller.scrollTop);
    };

    syncViewport();
    scroller.addEventListener('scroll', syncViewport);
    const resizeObserver =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(syncViewport);
    resizeObserver?.observe(scroller);

    return () => {
      scroller.removeEventListener('scroll', syncViewport);
      resizeObserver?.disconnect();
    };
  }, [items.length]);

  // Manual refresh escape hatch (store-backed): re-invokes the existing
  // refresh action for the active project. No new data path — refresh()
  // reads the active worktree internally and keeps last-good on a
  // same-worktree reload (changesStore.ts:90-96), so this never blanks the
  // file list.
  const onRefresh = (): void => {
    if (key) void useChangesStore.getState().refresh(key);
  };

  return (
    <Panel>
      {/* Panel actions sit in the group header (docs/design/ui-ux-revamp.md, "Panel groups"). */}
      <PanelHeaderActions label="Changes actions">
        <IconButton label="Refresh changes" size="sm" disabled={!activeId} onClick={onRefresh}>
          <RefreshIcon />
        </IconButton>
      </PanelHeaderActions>
      <Toolbar>
        {/* One item, so the bar never wraps: the selects shrink (their values truncate). */}
        <div className="flex min-w-0 flex-1 items-center gap-[8px]">
          <LocationChip panel="Changes" />
          {worktreeOptions.length > 0 && (
            <Select
              aria-label="Worktree"
              label="Worktree"
              value={activeWorktree ?? ''}
              onValueChange={(v) => key && void setWorktree(key, v)}
              options={worktreeOptions}
              placeholder="none"
              className="min-w-[48px] max-w-[240px] shrink"
            />
          )}
          <Select
            aria-label="Compare with"
            label="Compare with"
            value={target}
            onValueChange={(v) => key && void setTarget(key, v as DiffTarget)}
            options={targetOptions}
            // The compared-with value is the shorter and the more telling one: the worktree gives way first.
            className="max-w-[240px] shrink-0"
          />
        </div>
      </Toolbar>
      <Toolbar aria-label="Show">
        <div className="flex items-center gap-[4px]" role="group" aria-label="Status filter">
          {FILTERS.map((f) => (
            <FilterChip
              key={f.id}
              label={f.label}
              count={chipCounts[f.id]}
              on={mode === f.id}
              onSelect={() => setMode(f.id)}
            />
          ))}
        </div>
        <label className="ml-auto flex h-[24px] min-w-[96px] max-w-[220px] flex-[1_1_96px] items-center gap-[4px] rounded border border-control-edge bg-bg px-[6px] focus-within:outline focus-within:outline-2 focus-within:outline-[var(--color-focus)]">
          <SearchIcon size={12} className="shrink-0 text-dim" aria-hidden />
          <input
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
            className="min-w-0 flex-1 bg-transparent text-[12px] text-fg outline-none placeholder:text-dim"
          />
        </label>
      </Toolbar>

      <PanelBody>
        {disconnected && activeId ? (
          <OfflineState projectId={activeId} what="its changes" />
        ) : activeWorktree === null || changeset === null ? (
          loading ? (
            <StateBlock kind="loading" title="Reading changes…" />
          ) : activeWorktree !== null && error ? (
            /not a git repository/i.test(error) ? (
              <StateBlock
                kind="empty"
                title="Not a git repository"
                detail={`${activeWorktree} has no git repository, so there are no changes to show.`}
              />
            ) : (
              <StateBlock
                kind="error"
                title="Could not read changes"
                detail={error}
                logged
                logsFilter={projectProblemsFilter(activeId)}
                actions={[{ label: 'Retry', onAction: onRefresh }]}
              />
            )
          ) : (
            <StateBlock
              kind="empty"
              title="No changes"
              detail={worktrees.length === 0 ? 'No worktree available' : 'Select a worktree to inspect'}
            />
          )
        ) : loading && files.length === 0 ? (
          <StateBlock kind="loading" title="Reading changes…" />
        ) : surfaced.length === 0 ? (
          <StateBlock kind="empty" title="No changes" detail="The working tree matches what it is compared with." />
        ) : filtered.length === 0 ? (
          <StateBlock
            kind="no-match"
            title="No file matches the filter"
            detail={`${surfaced.length} changed ${surfaced.length === 1 ? 'file is' : 'files are'} hidden by the filter.`}
            actions={[{ label: 'Clear filters', onAction: clearFilters }]}
          />
        ) : (
          <div
            ref={listRef}
            data-testid="changes-virtual-list"
            className="relative"
            style={{ height: items.length * CHANGE_ROW_HEIGHT }}
          >
            {items.slice(virtualRange.start, virtualRange.end).map((item, index) => {
              const rowIndex = virtualRange.start + index;
              const place = { top: rowIndex * CHANGE_ROW_HEIGHT, height: CHANGE_ROW_HEIGHT };
              if (item.kind === 'heading') {
                return (
                  <div
                    key={item.key}
                    role="heading"
                    aria-level={3}
                    className="absolute inset-x-0 flex items-center gap-[8px] px-[10px] text-[11px] font-semibold uppercase tracking-wide text-dim"
                    style={place}
                  >
                    {item.label}
                    <Badge>{item.count.toLocaleString('en-US')}</Badge>
                  </div>
                );
              }
              const file = item.file;
              const selected = selectedPath === file.newPath;
              const size = changeSizeText(file);
              const descriptor: FileRowDescriptor = {
                relPath: file.newPath,
                worktreePath: activeWorktree,
                isDir: false,
                downloadable: file.status !== 'deleted',
                location: awayLocation,
              };
              const menuItems = fileRowMenu(descriptor, { activeProject, onActionComplete });
              return (
                <ContextMenu key={item.key} items={menuItems}>
                  <Row
                    data-testid="change-file-row"
                    active={selected}
                    onClick={() => selectFile(file)}
                    className="absolute inset-x-0"
                    style={place}
                    prefix={<StatusBadge status={file.status} />}
                    suffix={
                      <span className="flex items-center gap-[8px]">
                        {file.isBinary ? <RowTag>binary</RowTag> : null}
                        {file.staged ? <RowTag>staged</RowTag> : null}
                        {size ? (
                          <span className="font-mono text-[11px] tabular-nums text-dim" title="Lines added and removed">
                            {size}
                          </span>
                        ) : null}
                      </span>
                    }
                  >
                    <PathName path={file.newPath} strong={selected} dimmed={file.isGenerated} />
                  </Row>
                </ContextMenu>
              );
            })}
          </div>
        )}
      </PanelBody>
      {changeset !== null && !(disconnected && activeId) ? (
        <ListFooter updated={<UpdatedAt at={new Date(changeset.generatedAt)} />}>
          {filtered.length === surfaced.length
            ? `${surfaced.length.toLocaleString('en-US')} ${surfaced.length === 1 ? 'file' : 'files'}`
            : `${filtered.length.toLocaleString('en-US')} of ${surfaced.length.toLocaleString('en-US')} files`}
          {totals.added > 0 || totals.removed > 0 ? (
            <>
              {' · '}
              <span className="text-added">+{totals.added.toLocaleString('en-US')}</span>{' '}
              <span className="text-removed">−{totals.removed.toLocaleString('en-US')}</span>
            </>
          ) : null}
        </ListFooter>
      ) : null}
    </Panel>
  );
}
