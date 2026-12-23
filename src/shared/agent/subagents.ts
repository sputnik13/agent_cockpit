/**
 * The subagents of a session, derived from its view: who they are, what state each is in, which
 * steps belong to which, and how the area lists them. Pure; nothing here is stored. See
 * docs/design/ui-subagents-area.md.
 */
import type { AgentEntry, AgentPending, AgentView } from './fold';
import type { AgentItem } from './types';

/** An item's status, plus `needs-you`: a request from the subagent (or one it started) is waiting. */
export type SubagentState = 'needs-you' | 'running' | 'completed' | 'failed' | 'declined' | 'interrupted';

export const SUBAGENT_STATE_WORDS: Record<SubagentState, string> = {
  'needs-you': 'needs you',
  running: 'running',
  completed: 'done',
  failed: 'failed',
  declined: 'declined',
  interrupted: 'interrupted',
};

/** Most urgent first: the order counts are listed in. */
export const SUBAGENT_STATE_ORDER: readonly SubagentState[] = [
  'needs-you',
  'running',
  'failed',
  'declined',
  'interrupted',
  'completed',
];

export interface Subagent {
  id: string;
  item: AgentItem;
  title: string;
  state: SubagentState;
  /** Needs you or running; the rest are finished. */
  active: boolean;
  /** The subagent that started it, when that one is in the view. */
  parentId: string | null;
  /** What kind of agent it is, as the harness names it (a type or a model). */
  type: string | null;
  /** Runs in the background: its turn may end before it does. */
  background: boolean;
  /** The newest of its own steps, in a few words. */
  latestStep: string | null;
  /** The first request waiting on it or on a subagent it started. */
  request: AgentPending | null;
  /** How long it has run, when the harness reports it. */
  durationMs: number | null;
  /** Tokens it has used, when the harness reports them. */
  tokens: number | null;
  /** Position among the session's subagents, in the order they were started. */
  order: number;
}

export interface Subagents {
  /** In the order they were started. */
  list: Subagent[];
  byId: ReadonlyMap<string, Subagent>;
  /**
   * The subagent an item's steps belong to: the nearest subagent among the items it is nested in, or
   * '' for the main thread (also when that subagent is no longer in the view).
   */
  ownerOf: (itemId: string) => string;
}

const NONE: Subagents = { list: [], byId: new Map(), ownerOf: () => '' };

const firstLine = (text: string | undefined): string => text?.split('\n').find((l) => l.trim())?.trim() ?? '';

function stepText(item: AgentItem): string {
  if (item.kind === 'reasoning') return 'Thinking';
  if (item.kind === 'message') return firstLine(item.output);
  return item.title;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function selectSubagents(view: Pick<AgentView, 'entries' | 'pending' | 'state'>): Subagents {
  const items = new Map<string, AgentItem>();
  let any = false;
  for (const e of view.entries) {
    if (e.type !== 'item') continue;
    items.set(e.item.id, e.item);
    any ||= e.item.kind === 'subagent';
  }
  if (!any) return NONE;

  const owners = new Map<string, string>();
  const ownerOf = (id: string): string => {
    const known = owners.get(id);
    if (known !== undefined) return known;
    let owner = '';
    const seen = new Set([id]);
    let parent = items.get(items.get(id)?.parentId ?? '');
    while (parent && !seen.has(parent.id)) {
      if (parent.kind === 'subagent') {
        owner = parent.id;
        break;
      }
      seen.add(parent.id);
      parent = items.get(parent.parentId ?? '');
    }
    owners.set(id, owner);
    return owner;
  };

  // A request counts for the subagent its item belongs to and for every subagent above that one.
  const requests = new Map<string, AgentPending>();
  // An older host's view may lack the field.
  for (const p of Array.isArray(view.pending) ? view.pending : []) {
    if (!p.itemId || !items.has(p.itemId)) continue;
    for (let at = ownerOf(p.itemId); at && !requests.has(at); at = ownerOf(at)) requests.set(at, p);
  }

  const latest = new Map<string, string>();
  for (const item of items.values()) {
    const owner = ownerOf(item.id);
    const text = owner ? stepText(item) : '';
    if (text) latest.set(owner, text);
  }

  const ended = view.state === 'ended';
  const list: Subagent[] = [];
  for (const item of items.values()) {
    if (item.kind !== 'subagent') continue;
    const request = requests.get(item.id) ?? null;
    const state: SubagentState = request
      ? 'needs-you'
      : item.status === 'running'
        ? // Nothing runs in a session that has ended.
          ended
          ? 'interrupted'
          : 'running'
        : item.status;
    const meta = item.meta ?? {};
    const lastTool = typeof meta['lastTool'] === 'string' ? meta['lastTool'] : null;
    const seconds = num(meta['seconds']);
    list.push({
      id: item.id,
      item,
      title: item.title || 'Subagent',
      state,
      active: state === 'needs-you' || state === 'running',
      parentId: ownerOf(item.id) || null,
      type: typeof meta['subagentType'] === 'string' ? meta['subagentType'] : typeof meta['model'] === 'string' ? meta['model'] : null,
      background: meta['background'] === true,
      latestStep: latest.get(item.id) ?? lastTool,
      request,
      durationMs: num(meta['durationMs']) ?? (seconds === null ? null : seconds * 1000),
      tokens: num(meta['tokens']),
      order: list.length,
    });
  }
  return { list, byId: new Map(list.map((s) => [s.id, s])), ownerOf };
}

/** How many subagents are in each state, most urgent first; states with none are left out. */
export function countSubagentStates(list: readonly Subagent[]): { state: SubagentState; count: number }[] {
  return SUBAGENT_STATE_ORDER.map((state) => ({ state, count: list.filter((s) => s.state === state).length })).filter(
    (c) => c.count > 0,
  );
}

/** "1 needs you, 2 running": the counts in words. */
export function subagentCountsText(list: readonly Subagent[], separator = ', '): string {
  return countSubagentStates(list)
    .map((c) => `${c.count} ${SUBAGENT_STATE_WORDS[c.state]}`)
    .join(separator);
}

export interface SubagentRow {
  subagent: Subagent;
  /** Listed under the subagent that started it (one level, whatever the depth). */
  nested: boolean;
}

/** Roots in the given order, each followed by the subagents it started that are in the same section. */
function withNesting(sorted: Subagent[]): SubagentRow[] {
  const here = new Set(sorted.map((s) => s.id));
  const rows: SubagentRow[] = [];
  const under = (parent: string): void => {
    for (const s of sorted) {
      if (s.parentId !== parent) continue;
      rows.push({ subagent: s, nested: true });
      under(s.id);
    }
  };
  for (const s of sorted) {
    if (s.parentId && here.has(s.parentId)) continue;
    rows.push({ subagent: s, nested: false });
    under(s.id);
  }
  return rows;
}

/**
 * The area's two sections. Active: needs-you first, then running, in the order they were started.
 * Finished: newest first (by start; items carry no end time).
 */
export function subagentSections(list: readonly Subagent[]): { active: SubagentRow[]; finished: SubagentRow[] } {
  const active = list.filter((s) => s.active).sort((a, b) => Number(b.state === 'needs-you') - Number(a.state === 'needs-you') || a.order - b.order);
  const finished = list.filter((s) => !s.active).sort((a, b) => b.order - a.order);
  return { active: withNesting(active), finished: withNesting(finished) };
}

/** Finished rows beyond this many fold. */
export const FINISHED_FOLD_MIN = 5;

/**
 * The Finished section, folded: past {@link FINISHED_FOLD_MIN} rows only the two newest and every one
 * that did not succeed are shown; `hidden` is how many the disclosure opens.
 */
export function foldFinished(rows: SubagentRow[], open: boolean): { shown: SubagentRow[]; hidden: number } {
  if (open || rows.length <= FINISHED_FOLD_MIN) return { shown: rows, hidden: 0 };
  const newest = new Set(
    [...rows]
      .sort((a, b) => b.subagent.order - a.subagent.order)
      .slice(0, 2)
      .map((r) => r.subagent.id),
  );
  const shown = rows.filter((r) => newest.has(r.subagent.id) || r.subagent.state !== 'completed');
  return { shown, hidden: rows.length - shown.length };
}

/** Whether any step of the subagent is in the view (a session put back from history has none). */
export function hasSteps(entries: readonly AgentEntry[], subagents: Subagents, id: string): boolean {
  return entries.some((e) => e.type === 'item' && e.item.id !== id && subagents.ownerOf(e.item.id) === id);
}
