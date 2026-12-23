/**
 * Prior Codex threads as the pane shows them: the summary row of a stored thread
 * and the rows that put its conversation back in the transcript. Pure; the
 * adapter does the reading.
 *
 * A thread item is not a row: plans, compactions, hook prompts, function-call
 * outputs, image views and generations, sleeps and a user
 * message with neither text nor an image render nothing (`mapItem` returns null), so a read is
 * sized by the rows it yields ({@link HISTORY_ROWS}), not by its items.
 */
import { clipAgentText, EARLIER_HISTORY_CODE, isRewindPoint, type AgentEvent, type AgentHistoryRow, type AgentSessionInfo } from '@shared/agent/types';
import { imageRefsOfContent } from '@shared/agent/images';
import { mapItem } from './mapper';
import type { StoredThread, ThreadItem } from './protocol';

/** Items asked for per page of `thread/items/list`. */
export const HISTORY_LIMIT = 200;
/** Rows one read aims for: it stops at the first page that reaches them (or the thread's start). */
export const HISTORY_ROWS = 200;
/**
 * Most pages one read takes. A thread dominated by items that render nothing would otherwise be read to its start
 * before a resume could finish: at most {@link HISTORY_PAGES} x {@link HISTORY_LIMIT} items per read, and the rest is
 * one "Show earlier items" away.
 */
export const HISTORY_PAGES = 5;
/** Item ids the adapter remembers as shown, newest kept: twenty reads' worth of items. */
export const HISTORY_IDS = 20 * HISTORY_PAGES * HISTORY_LIMIT;

export const EARLIER_HISTORY_TEXT = 'Earlier items are not shown';

export function threadInfo(t: StoredThread): AgentSessionInfo {
  return {
    id: t.id,
    title: t.name || t.preview || '',
    updatedAt: (t.updatedAt ?? 0) * 1000,
    ...(t.gitInfo?.branch ? { branch: t.gitInfo.branch } : {}),
  };
}

/** The row an item puts in the transcript, or null when it renders nothing. */
export function historyRow(item: ThreadItem): AgentHistoryRow | null {
  if (item.type === 'userMessage') {
    const text = (item.content ?? [])
      .filter((c) => c.type === 'text' && c.text)
      .map((c) => c.text)
      .join('\n')
      .trim();
    // An image the message carried is a placeholder (its type at most; never the data URL or a local path).
    const images = imageRefsOfContent(item.content);
    return text || images.length ? { type: 'user', text: clipAgentText(text), ...(images.length ? { images } : {}) } : null;
  }
  const mapped = mapItem(item, true);
  if (!mapped) return null;
  // Nothing is running in a stored thread.
  return { type: 'item', item: mapped.status === 'running' ? { ...mapped, status: 'interrupted' } : mapped };
}

/** The rows of items given oldest first. */
export function historyRows(items: readonly ThreadItem[]): AgentHistoryRow[] {
  return items.flatMap((item) => historyRow(item) ?? []);
}

/** An item read back with its turn; `startsTurn`: it is known to be the first item of that turn. */
export interface TurnItem {
  item: ThreadItem;
  turnId: string;
  startsTurn: boolean;
}

/**
 * The rows of items given oldest first, a user message that starts its turn carrying the turn as its rewind point
 * (docs/design/agent-pane-controls.md "Rewind"). A message folded into a running turn, or one whose earlier item was
 * not read, gets none.
 */
export function historyRowsWithPoints(items: readonly TurnItem[]): AgentHistoryRow[] {
  return items.flatMap(({ item, turnId, startsTurn }) => {
    const row = historyRow(item);
    if (!row) return [];
    return row.type === 'user' && startsTurn && isRewindPoint(turnId) ? [{ ...row, point: turnId }] : [row];
  });
}

/**
 * Items of a newest-first read, oldest first, each marked whether it starts its turn: the next older item read is of
 * another turn, or (for the oldest) the read reached the thread's start.
 */
export function markTurnStarts(newestFirst: readonly { item: ThreadItem; turnId: string }[], reachedStart: boolean): TurnItem[] {
  return newestFirst
    .map((e, j) => {
      const older = newestFirst[j + 1];
      return { ...e, startsTurn: older ? older.turnId !== e.turnId : reachedStart };
    })
    .reverse();
}

/** The notice that older items remain, where the shown history starts. */
export const earlierNotice = (): AgentEvent => ({ type: 'notice', level: 'info', code: EARLIER_HISTORY_CODE, text: EARLIER_HISTORY_TEXT });

/**
 * A whole thread read at once (a codex without the paged read): the newest items that make
 * {@link HISTORY_ROWS} rows, within the same item budget as a paged read; it cannot page further.
 */
export function historyEvents(thread: StoredThread): AgentEvent[] {
  const items: TurnItem[] = (thread.turns ?? []).flatMap((turn) =>
    (turn.items ?? []).map((item, i) => ({ item, turnId: turn.id ?? '', startsTurn: i === 0 })),
  );
  let from = items.length;
  let rows = 0;
  while (from > 0 && rows < HISTORY_ROWS && items.length - from < HISTORY_LIMIT * HISTORY_PAGES) {
    from -= 1;
    if (historyRow(items[from]!.item)) rows += 1;
  }
  const events: AgentEvent[] = [];
  if (from > 0) events.push({ type: 'notice', level: 'info', code: 'history', text: `${from} earlier items are not shown` });
  for (const row of historyRowsWithPoints(items.slice(from))) events.push(row);
  return events;
}
