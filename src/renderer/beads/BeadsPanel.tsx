import { useEffect, useMemo, useState } from 'react';
import {
  IconButton,
  Panel,
  PanelBody,
  PanelHeaderActions,
  Row,
  SEARCH_INPUT_CLASS,
  SearchField,
  StateBlock,
  StatusDot,
  Toolbar,
} from '../ui';
import { GraphView } from './GraphView';
import { TreeView } from './TreeView';
import { ColumnsView } from './ColumnsView';
import { PinButton } from './PinButton';
import { ExtraWaitBadges, IssueTitle, StateBadge, TypeTag } from './StateBadge';
import { StateChips, ViewSwitch } from './WorkgraphControls';
import { useActiveBeads, useBeadsStore, type WorkgraphView } from './beadsStore';
import { useSettingsStore } from '../settings';
import { readFocus, writeFocus } from '@renderer/workspace/focusMemory';
import {
  WG_STATES,
  WG_STATE_LABEL,
  STATE_TONE,
  groupByState,
  issueMatchesNeedle,
  stateCounts,
  type WorkgraphState,
} from './graphSelectors';
import type { BeadsTaskGraph } from '@shared/ipc/channels';
import { projectProblemsFilter } from '../providerClient';
import { CloseIcon, RefreshIcon } from '../ui/icons';
import { ShownConnectingState, ShownOfflineState, useShownConnecting, useShownOffline } from '../workspace/panelStates';
import { useActiveKey, useActiveProjectId } from '../workspace/navigationStore';
import { LocationChip } from '../locations/LocationChip';

/** Default-visible states: everything except terminal `done`. The red
 *  flag-blocked group sorts first; the two yellow derived-blocked groups sort
 *  below the actionable in_progress/ready groups (WG_STATES order). */
const DEFAULT_VISIBLE: Set<WorkgraphState> = new Set(WG_STATES.filter((s) => s !== 'done'));

/** Read the persisted per-project state filter (FA-5); defaults to
 *  {@link DEFAULT_VISIBLE} when absent. An empty stored value round-trips to an
 *  empty set (the user hid every state) rather than the default. */
function readFilter(projectId: string | null): Set<WorkgraphState> {
  const raw = readFocus('wg-filter', projectId);
  if (raw == null) return new Set(DEFAULT_VISIBLE);
  const known = new Set<string>(WG_STATES);
  return new Set(raw.split(',').filter((s): s is WorkgraphState => known.has(s)));
}

/** Persist the per-project state filter (comma-joined). */
function writeFilter(projectId: string | null, states: Set<WorkgraphState>): void {
  writeFocus('wg-filter', projectId, [...states].join(','));
}

/** Beads workgraph: issues grouped by status, selectable into the detail view. */
export function BeadsPanel(): JSX.Element {
  const { graph, loading, error, selectedId, focusId, view, focusEpicIds } = useActiveBeads();
  const select = useBeadsStore((s) => s.select);
  const setView = useBeadsStore((s) => s.setView);
  const setFocus = useBeadsStore((s) => s.setFocus);
  const pinEpic = useBeadsStore((s) => s.pinEpic);
  const unpinEpic = useBeadsStore((s) => s.unpinEpic);
  const columnsSoftCap = useSettingsStore((s) => s.settings.workgraphColumnsSoftCap);
  const activeId = useActiveProjectId();
  // The presence that reaches the shown location (its own host's), when it is down.
  const offline = useShownOffline();
  const disconnected = offline !== null;
  const connecting = useShownConnecting();
  // The location the panels show: the workgraph slice is keyed by it.
  const key = useActiveKey();

  // Filter state is component-local but persisted per project (FA-5). Restore on
  // project switch; writes happen synchronously in the toggle handler under the
  // current activeId, so a switch never persists a stale filter to the new
  // project.
  const [visibleStates, setVisibleStates] = useState<Set<WorkgraphState>>(() => readFilter(activeId));
  const [searchText, setSearchText] = useState('');
  useEffect(() => {
    setVisibleStates(readFilter(activeId));
  }, [activeId]);

  // Data load/refresh is orchestrated by panelDataSync off per-session
  // connection status + watch events — not panel mount (FR1/FR4).

  // Bind the active project to the keyed store actions so the panel stays a pure
  // reader of the active slice.
  const selectActive = (id: string | null): void => {
    if (key) select(key, id);
  };
  const setViewActive = (v: WorkgraphView): void => {
    if (key) setView(key, v);
  };
  const onFocus = (id: string): void => {
    if (key) setFocus(key, id);
  };
  const onExitFocus = (): void => {
    if (key) setFocus(key, null);
  };
  const onUnpinEpic = (id: string): void => {
    if (key) unpinEpic(key, id);
  };
  const onTogglePin = (id: string): void => {
    if (!key) return;
    if (focusEpicIds.includes(id)) unpinEpic(key, id);
    else pinEpic(key, id);
  };
  const pinnedEpicIds = new Set(focusEpicIds);

  // Manual refresh escape hatch (store-backed): re-invokes the existing load
  // action for the active project. No new data path — see CLAUDE.md
  // "Workgraph refresh keeps the view MOUNTED" for why this is safe to call
  // while a graph is already rendered.
  const onRefresh = (): void => {
    if (key) void useBeadsStore.getState().load(key);
  };

  // Escape exits focus (FA-5), in tree or graph view.
  useEffect(() => {
    if (!focusId) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && key) setFocus(key, null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [focusId, key, setFocus]);

  const hasGraph = graph != null && graph.issues.length > 0;
  const counts = useMemo(() => (graph ? stateCounts(graph) : null), [graph]);
  const focusIssue = focusId && graph ? graph.issues.find((i) => i.id === focusId) ?? null : null;

  /** Shows every state and drops the search: offered when nothing matches the filter. */
  function clearFilters(): void {
    const all = new Set<WorkgraphState>(WG_STATES);
    writeFilter(activeId, all);
    setVisibleStates(all);
    setSearchText('');
  }

  function toggleState(group: WorkgraphState): void {
    setVisibleStates((prev) => {
      const next = new Set(prev);
      if (next.has(group)) {
        next.delete(group);
      } else {
        next.add(group);
      }
      writeFilter(activeId, next);
      return next;
    });
  }

  return (
    <Panel>
      {/* The view switch and the panel's actions sit in the group header (docs/design/ui-ux-revamp.md,
          "Panel groups"); the search keeps a bar of its own under it. */}
      <PanelHeaderActions label="Workgraph actions">
        {hasGraph && <ViewSwitch view={view} onChange={setViewActive} />}
        <IconButton label="Refresh tasks" size="sm" disabled={!activeId} onClick={onRefresh}>
          <RefreshIcon />
        </IconButton>
      </PanelHeaderActions>
      <Toolbar className="flex-nowrap">
        <LocationChip panel="Workgraph" />
        {hasGraph && (
          <SearchField className="w-[180px] min-w-[96px] shrink text-dim hover:border-accent">
            <input
              aria-label="Search tasks"
              type="search"
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              placeholder="Search title, id or text"
              className={SEARCH_INPUT_CLASS}
            />
          </SearchField>
        )}
      </Toolbar>
      {hasGraph && !disconnected && graph && (
        <StateChips visibleStates={visibleStates} counts={counts!} onToggle={toggleState} />
      )}
      {focusIssue && (
        <div className="flex items-center gap-2 border-b border-accent/40 bg-accent/10 px-2 py-1 text-[12px] text-fg">
          <span className="shrink-0 text-dim">Focused:</span>
          <span className="min-w-0 flex-1 truncate font-medium" title={`${focusIssue.id} · ${focusIssue.title}`}>
            {focusIssue.title}
          </span>
          <button
            type="button"
            onClick={onExitFocus}
            aria-label="Exit focus"
            className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-dim outline-none hover:bg-elev hover:text-fg focus-ring"
          >
            <CloseIcon size={12} />
            Exit focus
          </button>
        </div>
      )}
      <PanelBody>
        {offline ? (
          activeId && <ShownOfflineState offline={offline} what="its tasks" />
        ) : connecting ? (
          <ShownConnectingState connecting={connecting} />
        ) : (
          renderBody({
            graph,
            loading,
            error,
            selectedId,
            focusId,
            view,
            select: selectActive,
            onFocus,
            onExitFocus,
            visibleStates,
            searchText,
            focusEpicIds,
            pinnedEpicIds,
            onUnpin: onUnpinEpic,
            onTogglePin,
            columnsSoftCap,
            onClearFilters: clearFilters,
            onRetry: onRefresh,
            projectId: activeId,
          })
        )}
      </PanelBody>
    </Panel>
  );
}

interface BodyProps {
  graph: BeadsTaskGraph | null;
  loading: boolean;
  error: string | null;
  selectedId: string | null;
  focusId: string | null;
  view: WorkgraphView;
  select: (id: string | null) => void;
  onFocus: (id: string) => void;
  onExitFocus: () => void;
  visibleStates: Set<WorkgraphState>;
  searchText: string;
  focusEpicIds: string[];
  pinnedEpicIds: Set<string>;
  onUnpin: (id: string) => void;
  onTogglePin: (id: string) => void;
  columnsSoftCap: number;
  onClearFilters: () => void;
  onRetry: () => void;
  projectId: string | null;
}

function renderBody({
  graph,
  loading,
  error,
  selectedId,
  focusId,
  view,
  select,
  onFocus,
  onExitFocus,
  visibleStates,
  searchText,
  focusEpicIds,
  pinnedEpicIds,
  onUnpin,
  onTogglePin,
  columnsSoftCap,
  onClearFilters,
  onRetry,
  projectId,
}: BodyProps): JSX.Element {
  // Cold-load spinner ONLY: show it while loading when there is no graph to show
  // yet. A refresh-while-loaded (e.g. after a bead action from Task Detail, or a
  // .beads watch event) keeps the current view MOUNTED so the data updates in
  // place — unmounting it for a spinner would reset TreeView's per-row collapse
  // state (local useState) and flash a full reload. See CLAUDE.md.
  if (loading && graph == null) {
    return <StateBlock kind="loading" title="Reading tasks…" />;
  }
  if (error != null) {
    return (
      <StateBlock
        kind="error"
        title="Could not load the workgraph"
        detail={error}
        logged
        logsFilter={projectProblemsFilter(projectId)}
        actions={[{ label: 'Retry', onAction: onRetry }]}
      />
    );
  }
  if (graph == null || graph.issues.length === 0) {
    return (
      <StateBlock
        kind="empty"
        title="No beads found"
        detail="This project has no Beads issue database."
      />
    );
  }

  if (view === 'graph') {
    return (
      <GraphView
        graph={graph}
        selectedId={selectedId}
        onSelect={select}
        focusId={focusId}
        searchNeedle={searchText}
        pinnedEpicIds={pinnedEpicIds}
        onTogglePin={onTogglePin}
        visibleStates={visibleStates}
        onClearFilters={onClearFilters}
      />
    );
  }

  if (view === 'tree') {
    return (
      <TreeView
        graph={graph}
        selectedId={selectedId}
        onSelect={select}
        visibleStates={visibleStates}
        focusId={focusId}
        onFocus={onFocus}
        onExitFocus={onExitFocus}
        searchNeedle={searchText}
        pinnedEpicIds={pinnedEpicIds}
        onTogglePin={onTogglePin}
        onClearFilters={onClearFilters}
      />
    );
  }

  if (view === 'columns') {
    return (
      <ColumnsView
        graph={graph}
        focusEpicIds={focusEpicIds}
        selectedId={selectedId}
        onSelect={select}
        visibleStates={visibleStates}
        searchNeedle={searchText}
        onUnpin={onUnpin}
        softCap={columnsSoftCap}
      />
    );
  }

  const needle = searchText.trim().toLowerCase();

  const groups = groupByState(graph)
    .filter((g) => visibleStates.has(g.state))
    .map(({ state, issues }) => ({
      state,
      issues: needle ? issues.filter((i) => issueMatchesNeedle(i, needle)) : issues,
    }))
    .filter((g) => g.issues.length > 0);

  if (groups.length === 0) {
    return (
      <StateBlock
        kind="no-match"
        title="No tasks match the filter"
        detail="Adjust the state filter or search text."
        actions={[{ label: 'Clear filters', onAction: onClearFilters }]}
      />
    );
  }

  return (
    <div role="list">
      {groups.map(({ state, issues }) => (
        <section key={state} aria-label={WG_STATE_LABEL[state]}>
          <div className="flex items-center gap-2 border-b border-edge px-2 py-1 text-[11px] uppercase tracking-wide text-dim">
            <StatusDot tone={STATE_TONE[state]} />
            <span>{WG_STATE_LABEL[state]}</span>
            <span className="text-dim/70">{issues.length}</span>
          </div>
          {issues.map((issue) => (
            <Row
              key={issue.id}
              role="listitem"
              active={issue.id === selectedId}
              onClick={() => select(issue.id)}
              prefix={<TypeTag type={issue.issueType} />}
              suffix={
                <span className="flex items-center gap-1">
                  <StateBadge graph={graph} issue={issue} />
                  <ExtraWaitBadges graph={graph} issue={issue} />
                  {issue.issueType === 'epic' && (
                    <PinButton
                      pinned={pinnedEpicIds.has(issue.id)}
                      onToggle={() => onTogglePin(issue.id)}
                      label={`${pinnedEpicIds.has(issue.id) ? 'Unpin' : 'Pin'} epic ${issue.title} (columns)`}
                    />
                  )}
                </span>
              }
            >
              <IssueTitle issue={issue} strong={issue.id === selectedId} />
            </Row>
          ))}
        </section>
      ))}
    </div>
  );
}
