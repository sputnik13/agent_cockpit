/**
 * The one fold of agent events into a view of a session. The session host uses
 * it for its snapshot, main for its per-pane cache and the renderer for what it
 * draws, so the three cannot disagree. Pure.
 */
import {
  AGENT_TEXT_LIMIT,
  EARLIER_HISTORY_CODE,
  type AgentCommand,
  type AgentExtensionStatus,
  type AgentGoal,
  type AgentModel,
  type AgentQueuedMessage,
  type AgentSetting,
  type AgentEvent,
  type AgentItem,
  type AgentLogEntry,
  type AgentRunState,
} from './types';
import { imageRefsSize, type AgentImageRef } from './images';

export type AgentApproval = Extract<AgentEvent, { type: 'approval' }>;
export type AgentQuestionRequest = Extract<AgentEvent, { type: 'question' }>;
export type AgentPending = AgentApproval | AgentQuestionRequest;

export type AgentEntry =
  | { key: string; type: 'item'; item: AgentItem }
  /** `images`: placeholders (and main's thumbnails) of what the message carried; never the bytes. */
  /** `point`: where a rewind can go back to (see `HarnessCapabilities.rewind`); absent: none. */
  | { key: string; type: 'user'; text: string; images?: AgentImageRef[]; point?: string }
  | { key: string; type: 'notice'; level: 'info' | 'warn'; code: string; text: string }
  | { key: string; type: 'error'; message: string };

export interface AgentView {
  epoch: string;
  seq: number;
  state: AgentRunState;
  detail: string | null;
  session: Extract<AgentEvent, { type: 'session' }> | null;
  entries: AgentEntry[];
  /** Older entries left out by the cap. */
  omitted: number;
  /** Characters held by `entries`. */
  size: number;
  pending: AgentPending[];
  /** Keyed by the parent item id; '' is the main thread. */
  plans: Record<string, Extract<AgentEvent, { type: 'plan' }>['steps']>;
  usage: Extract<AgentEvent, { type: 'usage' }> | null;
  /** The plan's rate-limit windows as last reported, or null. */
  limits: Extract<AgentEvent, { type: 'limits' }> | null;
  commands: AgentCommand[];
  models: AgentModel[];
  /** The model in use, as an `id` of `models` when it is one. */
  currentModel: string | null;
  settings: AgentSetting[];
  /** Messages waiting for the current turn to end, in order. */
  queue: AgentQueuedMessage[];
  /** Send now messages the harness has not read yet (empty: none, or a harness or older host that reports none). */
  sendNow: AgentQueuedMessage[];
  /** The thread's goal, or null (none, or a harness or older host that reports none). */
  goal: AgentGoal | null;
  /** The session's name as the harness last reported it, or null (none, or a harness or older host that reports none). */
  sessionName: string | null;
  /** What the harness's extensions report, or null (nothing, the session ended, or an older host). */
  extensionStatus: AgentExtensionStatus | null;
}

export interface ViewCaps {
  entries: number;
  chars: number;
}
export const VIEW_CAPS: ViewCaps = { entries: 2000, chars: 4_000_000 };

export const emptyAgentView = (epoch = ''): AgentView => ({
  epoch,
  seq: 0,
  state: 'starting',
  detail: null,
  session: null,
  entries: [],
  omitted: 0,
  size: 0,
  pending: [],
  plans: {},
  usage: null,
  limits: null,
  commands: [],
  models: [],
  currentModel: null,
  settings: [],
  queue: [],
  sendNow: [],
  goal: null,
  sessionName: null,
  extensionStatus: null,
});

export function entrySize(e: AgentEntry): number {
  switch (e.type) {
    case 'item':
      return 80 + e.item.title.length + (e.item.input?.length ?? 0) + (e.item.output?.length ?? 0);
    case 'user':
      return 40 + e.text.length + imageRefsSize(e.images);
    case 'notice':
      return 40 + e.text.length;
    case 'error':
      return 40 + e.message.length;
  }
}

const CUT = '\n… (more not shown)';

function appendClipped(prior: string, text: string): string {
  if (prior.endsWith(CUT)) return prior;
  const next = prior + text;
  return next.length <= AGENT_TEXT_LIMIT ? next : next.slice(0, AGENT_TEXT_LIMIT) + CUT;
}

const itemIndex = (entries: AgentEntry[], id: string): number => {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i]!;
    if (e.type === 'item' && e.item.id === id) return i;
  }
  return -1;
};

/** Fold one event. An entry at or below the view's `seq` is a duplicate; a new epoch starts over. */
export function foldAgentEvent(view: AgentView, entry: AgentLogEntry, caps: ViewCaps = VIEW_CAPS): AgentView {
  const base = view.epoch && entry.epoch !== view.epoch ? emptyAgentView(entry.epoch) : view;
  if (entry.seq <= base.seq) return base;
  const { event, seq } = entry;
  const next: AgentView = { ...base, epoch: entry.epoch, seq };

  const add = (e: AgentEntry): void => {
    next.entries = [...base.entries, e];
    next.size = base.size + entrySize(e);
  };
  const replace = (at: number, e: AgentEntry): void => {
    next.entries = base.entries.slice();
    next.size = base.size - entrySize(base.entries[at]!) + entrySize(e);
    next.entries[at] = e;
  };
  const putItem = (item: AgentItem): void => {
    const at = itemIndex(base.entries, item.id);
    const prior = at >= 0 ? (base.entries[at] as Extract<AgentEntry, { type: 'item' }>).item : null;
    const merged = item.output === undefined && prior?.output !== undefined ? { ...item, output: prior.output } : item;
    const e: AgentEntry = { key: `i:${item.id}`, type: 'item', item: merged };
    if (at >= 0) replace(at, e);
    else add(e);
  };

  switch (event.type) {
    case 'session':
      next.session = event;
      break;
    case 'status':
      next.state = event.state;
      if (event.detail) next.detail = event.detail;
      // The harness is gone: nothing can be answered or sent any more.
      if (event.state === 'ended') {
        next.pending = [];
        next.queue = [];
        next.sendNow = [];
        next.extensionStatus = null;
      }
      break;
    case 'turn':
      if (event.phase !== 'ended') break;
      if (event.outcome === 'interrupted') {
        next.entries = base.entries.map((e) =>
          e.type === 'item' && e.item.status === 'running' ? { ...e, item: { ...e.item, status: 'interrupted' } } : e,
        );
        next.entries.push({ key: `n:${seq}`, type: 'notice', level: 'info', code: 'interrupted', text: 'Turn interrupted' });
        next.size = base.size + 60;
      } else if (event.outcome === 'failed') {
        add({ key: `n:${seq}`, type: 'error', message: `Turn failed${event.error ? `: ${event.error}` : ''}` });
      }
      break;
    case 'user':
      add({
        key: `u:${seq}`,
        type: 'user',
        text: event.text,
        ...(event.images?.length ? { images: event.images } : {}),
        ...(event.point ? { point: event.point } : {}),
      });
      break;
    case 'rewind-point': {
      // Only the row of the message the host handed the harness (its event's sequence), never a guess by position.
      if (event.at === undefined) break;
      const at = base.entries.findIndex((e) => e.key === `u:${event.at}`);
      const row = base.entries[at];
      if (!row || row.type !== 'user') break;
      replace(at, { ...row, point: event.point });
      break;
    }
    case 'reverted': {
      const at = base.entries.findIndex((e) => e.type === 'user' && e.point === event.point);
      const kept = at >= 0 ? base.entries.slice(0, at) : base.entries;
      const notice: AgentEntry = { key: `n:${seq}`, type: 'notice', level: 'info', code: 'reverted', text: event.text };
      next.entries = [...kept, notice];
      next.size = kept.reduce((n, e) => n + entrySize(e), 0) + entrySize(notice);
      break;
    }
    case 'item':
      putItem(event.item);
      break;
    case 'delta': {
      const at = itemIndex(base.entries, event.itemId);
      const prior = at >= 0 ? (base.entries[at] as Extract<AgentEntry, { type: 'item' }>).item : null;
      const item: AgentItem = prior ?? {
        id: event.itemId,
        kind: event.channel === 'text' ? 'message' : event.channel === 'reasoning' ? 'reasoning' : 'tool',
        title: '',
        status: 'running',
      };
      putItem({ ...item, output: appendClipped(item.output ?? '', event.text) });
      break;
    }
    case 'plan':
      next.plans = { ...base.plans, [event.parentId ?? '']: event.steps };
      break;
    case 'approval':
    case 'question':
      next.pending = [...base.pending.filter((p) => p.requestId !== event.requestId), event];
      break;
    case 'resolved': {
      const request = base.pending.find((p) => p.requestId === event.requestId);
      if (!request) break;
      next.pending = base.pending.filter((p) => p !== request);
      const what = request.type === 'approval' ? request.title : 'Question';
      const choice =
        request.type === 'approval' ? request.choices.find((c) => c.id === event.choiceId)?.label : undefined;
      add({
        key: `n:${seq}`,
        type: 'notice',
        level: 'info',
        code: 'resolved',
        text: `${what}: ${choice ?? event.outcome}`,
      });
      break;
    }
    case 'reset':
      next.entries = [];
      next.size = 0;
      next.omitted = 0;
      next.plans = {};
      break;
    case 'usage':
      if (!event.parentId) next.usage = { ...base.usage, ...event };
      break;
    case 'limits':
      next.limits = event;
      break;
    case 'models':
      next.models = event.models;
      next.currentModel = event.current ?? null;
      break;
    case 'settings':
      next.settings = event.settings;
      break;
    case 'commands':
      next.commands = event.commands;
      break;
    case 'queue':
      next.queue = event.items;
      break;
    case 'send-now':
      next.sendNow = event.items;
      break;
    case 'goal':
      next.goal = event.goal;
      break;
    case 'name':
      next.sessionName = event.name;
      break;
    case 'extensions':
      next.extensionStatus = event.status;
      break;
    case 'earlier-history': {
      // The rows go right after the notice that marks where the shown history starts. Without it (never shown, or
      // already cut by the cap) there is no place they belong: nothing is added rather than rows out of order.
      const at = base.entries.findIndex((e) => e.type === 'notice' && e.code === EARLIER_HISTORY_CODE);
      if (at < 0) break;
      const shown = new Set(base.entries.flatMap((e) => (e.type === 'item' ? [e.item.id] : [])));
      const rows: AgentEntry[] = [];
      event.rows.forEach((row, i) => {
        if (row.type === 'user')
          rows.push({
            key: `u:${seq}:${i}`,
            type: 'user',
            text: row.text,
            ...(row.images?.length ? { images: row.images } : {}),
            ...(row.point ? { point: row.point } : {}),
          });
        else if (!shown.has(row.item.id)) {
          shown.add(row.item.id);
          rows.push({ key: `i:${row.item.id}`, type: 'item', item: row.item });
        }
      });
      const notice = base.entries[at]!;
      next.entries = [...base.entries.slice(0, event.more ? at + 1 : at), ...rows, ...base.entries.slice(at + 1)];
      next.size = base.size + rows.reduce((n, e) => n + entrySize(e), 0) - (event.more ? 0 : entrySize(notice));
      break;
    }
    case 'notice':
      add({ key: `n:${seq}`, type: 'notice', level: event.level, code: event.code, text: event.text });
      break;
    case 'error':
      add({ key: `n:${seq}`, type: 'error', message: event.message });
      break;
  }

  let drop = 0;
  let size = next.size;
  while (next.entries.length - drop > 1 && (next.entries.length - drop > caps.entries || size > caps.chars)) {
    size -= entrySize(next.entries[drop]!);
    drop += 1;
  }
  if (drop > 0) {
    next.entries = next.entries.slice(drop);
    next.size = size;
    next.omitted += drop;
  }
  return next;
}

/** What main hands a (re)mounting view. */
export interface AgentSnapshot extends AgentView {
  agentId: string;
  cwd: string;
  harness: import('./types').HarnessId | null;
  link: import('./types').AgentLink;
  linkDetail: string | null;
  /**
   * Main is starting this session again on its project's connect (docs/design/unified-tabs.md "Remembered
   * sessions"): the link stays `connecting` meanwhile, so a renderer that does not know the field shows it connecting
   * and offers no Restart. Absent otherwise.
   */
  restoring?: true;
}
