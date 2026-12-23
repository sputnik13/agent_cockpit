import { useMemo } from 'react';
import type { BeadsTaskGraph } from '@shared/ipc/channels';
import { StateBlock } from '../ui';
import {
  focusedSubgraph,
  layoutConsts,
  type GraphEdgeKind,
  type LaidOutEdge,
  type LaidOutNode,
} from './graphLayout';
import {
  issueMatchesNeedle,
  priorityLabel,
  resolveAnchorId,
  STATE_COLOR,
  stateWord,
  type WorkgraphState,
} from './graphSelectors';
import { PinButton } from './PinButton';
import { STATE_ICON } from './StateBadge';

const { NODE_W, NODE_H } = layoutConsts;
/** Neighbour hops shown around the anchor; keeps the focused view readable. */
const HOPS = 2;
const PAD = 12;

/** Per-edge-class stroke styling. `blocks` = solid neutral dependency edge;
 *  `parent-child` = dashed structural hierarchy; `reverse-block` = solid yellow
 *  (an open child blocking its epic — the derived reverse-block, surfaced).
 *  Every arrow points at the bead that waits: a `blocks` arrow runs from the
 *  blocker to the bead it blocks, and a hierarchy arrow from the child to its
 *  parent (an epic waits on its open children). */
const EDGE_STYLE: Record<
  GraphEdgeKind,
  { stroke: string; dash?: string; marker: string; label: string }
> = {
  blocks: { stroke: 'var(--color-dim)', marker: 'wg-arrow', label: 'blocks' },
  'parent-child': {
    stroke: 'var(--color-edge-strong)',
    dash: '4 3',
    marker: 'wg-arrow-edge',
    label: 'parent / child',
  },
  'reverse-block': {
    stroke: 'var(--color-warn)',
    marker: 'wg-arrow-warn',
    label: 'open child blocks epic',
  },
};

/**
 * Where an edge's arrow runs. A laid-out edge is `{from = dependent or child, to = blocker or parent}` (the
 * beads_rust direction, CLAUDE.md "beads_rust dependency direction"). A `blocks` arrow is drawn from the blocker
 * to the bead that waits on it, so it reads "A blocks B"; a hierarchy arrow is drawn from the child to its parent.
 * Rendering only: the stored direction and every derivation in graphSelectors.ts are unchanged.
 */
export function arrowEnds(e: LaidOutEdge): { tail: string; head: string } {
  return e.kind === 'blocks' ? { tail: e.to, head: e.from } : { tail: e.from, head: e.to };
}

interface GraphViewProps {
  graph: BeadsTaskGraph;
  selectedId: string | null;
  onSelect: (id: string) => void;
  /** Tree/graph focus anchor (FA-5). When set and present, the graph anchors on
   *  it and expands to the full reachable subgraph instead of the fixed 2 hops. */
  focusId?: string | null;
  /** Search needle (case-insensitive). Matching nodes are highlighted; non-matching
   *  nodes are dimmed. Empty = no filtering. */
  searchNeedle?: string;
  /** Epic ids in the Columns focus set (drives the ★/☆ on epic nodes). */
  pinnedEpicIds?: Set<string>;
  /** Toggle an epic's Columns focus-set membership. When provided, epic nodes
   *  show a pin toggle. */
  onTogglePin?: (id: string) => void;
  /** Derived-state visibility filter, shared with the other views. Nodes whose
   *  state is hidden are dropped (and their incident edges with them). */
  visibleStates: Set<WorkgraphState>;
  /** Clears the state filter and the search, offered when nothing matches them. */
  onClearFilters?: () => void;
}

/**
 * Focused dependency-graph rendering of the workgraph. Anchors on the current
 * selection (or a sensible default) and lays out a few hops of `blocks` AND
 * `parent-child` neighbours via {@link focusedSubgraph}, drawing each edge class
 * distinctly (explicit deps, hierarchy, and the derived reverse-block) plus
 * state-coloured node cards. Read-only: clicking a node re-anchors by selecting
 * it. Pure in its props so it renders without the store.
 */
export function GraphView({
  graph,
  selectedId,
  onSelect,
  focusId,
  searchNeedle,
  pinnedEpicIds,
  onTogglePin,
  visibleStates,
  onClearFilters,
}: GraphViewProps): JSX.Element {
  // Focus mode (FA-5 "option B"): anchor on the focused node and expand the full
  // reachable subgraph (Infinity hops). Otherwise anchor on the selection (or a
  // sensible default) at the normal 2-hop neighbourhood.
  const focused = focusId != null && graph.issues.some((i) => i.id === focusId);
  const center = focused ? focusId : resolveAnchorId(graph, selectedId);
  const hops = focused ? Infinity : HOPS;
  const laid = useMemo(
    () => (center == null ? null : focusedSubgraph(graph, center, hops)),
    [graph, center, hops],
  );

  if (center == null || laid == null || laid.nodes.length === 0) {
    return <StateBlock kind="empty" title="No task selected" detail="Select an issue to focus the graph." />;
  }

  const needle = searchNeedle?.trim().toLowerCase() ?? '';

  /** Returns true when the node matches the search needle (id, short suffix, title, or body). */
  function matchesNeedle(n: LaidOutNode): boolean {
    if (!needle) return true;
    return issueMatchesNeedle(n.issue, needle);
  }

  // Honor the shared state filter: drop nodes whose derived state is hidden;
  // edges to a dropped node fall away automatically (the edge render skips any
  // endpoint missing from `pos`).
  const visibleNodes = laid.nodes.filter((n) => visibleStates.has(n.state));
  if (visibleNodes.length === 0) {
    return (
      <StateBlock
        kind="no-match"
        title="No tasks match the filter"
        detail="Adjust the state filter to show more of the graph."
        actions={onClearFilters ? [{ label: 'Clear filters', onAction: onClearFilters }] : []}
      />
    );
  }
  const pos = new Map(visibleNodes.map((n) => [n.id, n]));

  return (
    <div className="flex h-full min-h-0 flex-col">
      <GraphLegend />
      <div className="min-h-0 flex-1 overflow-auto">
        <svg
          role="img"
          aria-label="Dependency graph"
          width={laid.width + PAD * 2}
          height={laid.height + PAD * 2}
          className="block"
        >
          <defs>
            <marker
              id="wg-arrow"
              viewBox="0 0 8 8"
              refX="7"
              refY="4"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M0,0 L8,4 L0,8 z" fill="var(--color-dim)" />
            </marker>
            <marker
              id="wg-arrow-edge"
              viewBox="0 0 8 8"
              refX="7"
              refY="4"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M0,0 L8,4 L0,8 z" fill="var(--color-edge-strong)" />
            </marker>
            <marker
              id="wg-arrow-warn"
              viewBox="0 0 8 8"
              refX="7"
              refY="4"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M0,0 L8,4 L0,8 z" fill="var(--color-warn)" />
            </marker>
          </defs>
          <g transform={`translate(${PAD},${PAD})`}>
            {laid.edges.map((e) => {
              const { tail, head } = arrowEnds(e);
              const from = pos.get(tail);
              const to = pos.get(head);
              if (!from || !to) return null;
              const style = EDGE_STYLE[e.kind];
              const [x1, y1, x2, y2] = edgePoints(from, to);
              return (
                <g key={`${e.kind}:${e.from}->${e.to}`} data-edge={e.kind} data-tail={tail} data-head={head}>
                  <line
                    x1={x1}
                    y1={y1}
                    x2={x2}
                    y2={y2}
                    stroke={style.stroke}
                    strokeWidth={1.5}
                    strokeDasharray={style.dash}
                    markerEnd={`url(#${style.marker})`}
                  >
                    <title>{style.label}</title>
                  </line>
                  {e.kind === 'blocks' && (
                    <text
                      x={(x1 + x2) / 2}
                      y={(y1 + y2) / 2 - 4}
                      textAnchor="middle"
                      fontSize={10}
                      fill="var(--color-dim)"
                      stroke="var(--color-bg)"
                      strokeWidth={3}
                      paintOrder="stroke"
                    >
                      blocks
                    </text>
                  )}
                </g>
              );
            })}
            {visibleNodes.map((n) => (
              <NodeCard
                key={n.id}
                node={n}
                word={stateWord(graph, n.issue, n.state)}
                active={n.id === selectedId || n.id === center}
                dimmed={needle ? !matchesNeedle(n) : false}
                onSelect={onSelect}
                pinned={pinnedEpicIds?.has(n.id) ?? false}
                onTogglePin={onTogglePin}
              />
            ))}
          </g>
        </svg>
      </div>
    </div>
  );
}

/** A small sample of an edge's stroke, for the legend. */
function EdgeSample({ kind }: { kind: GraphEdgeKind }): JSX.Element {
  const style = EDGE_STYLE[kind];
  const fill = kind === 'reverse-block' ? 'var(--color-warn)' : kind === 'blocks' ? 'var(--color-dim)' : 'var(--color-edge-strong)';
  return (
    <svg width="26" height="8" viewBox="0 0 26 8" aria-hidden className="shrink-0">
      <line x1="1" y1="4" x2="20" y2="4" stroke={style.stroke} strokeWidth={1.5} strokeDasharray={style.dash} />
      <path d="M19,0.5 L25,4 L19,7.5 z" fill={fill} />
    </svg>
  );
}

/** What the arrows mean: every arrow points at the bead that waits. */
export function GraphLegend(): JSX.Element {
  return (
    <div
      role="note"
      aria-label="Graph legend"
      className="flex shrink-0 flex-wrap items-center gap-x-[12px] gap-y-[2px] border-b border-edge bg-bg px-[8px] py-[4px] text-[11px] text-dim"
    >
      <span className="inline-flex items-center gap-[4px]">
        <EdgeSample kind="blocks" />
        blocks: the arrow points at the bead that waits
      </span>
      <span className="inline-flex items-center gap-[4px]">
        <EdgeSample kind="parent-child" />
        child to parent
      </span>
      <span className="inline-flex items-center gap-[4px]">
        <EdgeSample kind="reverse-block" />
        an open child holds its parent
      </span>
    </div>
  );
}

/** How far an edge's two ends sit from a side's middle, so the arrows that leave a side and the arrows that arrive
 *  at it do not meet in one point (an arriving head would hide under a leaving line). */
const END_OFFSET = 6;

/** Endpoints between two node rects: exits the right/left edge by column order,
 *  falls back to vertical mid-points when the nodes share a column. The tail
 *  leaves just below (or right of) a side's middle and the head arrives just
 *  above (or left of) it. */
function edgePoints(
  from: LaidOutNode,
  to: LaidOutNode,
): [number, number, number, number] {
  const fc = { x: from.x + NODE_W / 2, y: from.y + NODE_H / 2 };
  const tc = { x: to.x + NODE_W / 2, y: to.y + NODE_H / 2 };
  if (from.x < to.x) return [from.x + NODE_W, fc.y + END_OFFSET, to.x, tc.y - END_OFFSET];
  if (from.x > to.x) return [from.x, fc.y + END_OFFSET, to.x + NODE_W, tc.y - END_OFFSET];
  const down = from.y < to.y;
  return [fc.x + END_OFFSET, down ? from.y + NODE_H : from.y, tc.x - END_OFFSET, down ? to.y : to.y + NODE_H];
}

function NodeCard({
  node,
  word,
  active,
  dimmed,
  onSelect,
  pinned,
  onTogglePin,
}: {
  node: LaidOutNode;
  /** The node's state in words (`stateWord`). */
  word: string;
  active: boolean;
  /** True when a search needle is active and this node does not match. */
  dimmed: boolean;
  onSelect: (id: string) => void;
  pinned: boolean;
  onTogglePin?: (id: string) => void;
}): JSX.Element {
  const tone = STATE_COLOR[node.state];
  const Icon = STATE_ICON[node.state];
  const shortId = node.id.split('-').pop() ?? node.id;
  const showPin = node.issue.issueType === 'epic' && onTogglePin != null;
  return (
    <foreignObject x={node.x} y={node.y} width={NODE_W} height={NODE_H} opacity={dimmed ? 0.3 : 1}>
      {/* relative wrapper so the pin is a SIBLING of the card button, never nested
          inside it (nested <button> is invalid HTML). */}
      <div className="relative h-full w-full">
        <button
          type="button"
          onClick={() => onSelect(node.id)}
          title={`${node.id} · ${node.issue.title}`}
          className="flex h-full w-full flex-col justify-center gap-[2px] rounded border bg-panel px-2 text-left outline-none focus-ring-inset"
          style={{
            borderColor: active ? 'var(--color-accent)' : 'var(--color-edge)',
            borderLeft: `3px solid ${tone}`,
            outline: active ? '1px solid var(--color-accent)' : undefined,
          }}
        >
          <span className={showPin ? 'truncate pr-5 text-[12px] text-fg-strong' : 'truncate text-[12px] text-fg-strong'}>
            {node.issue.title}
          </span>
          <span className="flex min-w-0 items-center gap-1 text-[11px] text-dim">
            <code className="font-mono" title={node.id}>
              {shortId}
            </code>
            <span>{priorityLabel(node.issue.priority)}</span>
            <span className="flex min-w-0 items-center gap-[3px] truncate" style={{ color: tone }} data-state={node.state}>
              <Icon size={10} />
              {word}
            </span>
          </span>
        </button>
        {showPin && (
          <PinButton
            pinned={pinned}
            onToggle={() => onTogglePin(node.id)}
            label={`${pinned ? 'Unpin' : 'Pin'} epic ${node.issue.title} (columns)`}
            className="absolute right-1 top-1"
          />
        )}
      </div>
    </foreignObject>
  );
}
