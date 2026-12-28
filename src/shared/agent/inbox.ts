/**
 * The cross-project attention inbox (docs/ARCHITECTURE.md "Attention Inbox";
 * docs/design/ui-host-project-model.md "Attention inbox"). Main's `AttentionLedger` turns the per-session
 * attention feed into items; the renderer only shows them. Pure types and ordering, shared by both sides.
 *
 *  - a **need** exists exactly while a session needs the user (one per session, never dismissed);
 *  - a **problem** is recorded when a session ends unexpectedly or a remembered session fails to start;
 *  - a **finished** item is recorded when a turn ends (running to idle).
 *
 * Problems and finished items are not recorded for the visible, focused window, are cleared by visiting the
 * window or by Dismiss, and are not kept across an app restart.
 */
import type { ConnectionState } from '../providers/types';
import type { HarnessId } from './types';

export type InboxKind = 'need' | 'problem' | 'finished';

/** The reason word of a row: approval and question are needs, stopped and failed-to-start problems. */
export type InboxReason = 'approval' | 'question' | 'stopped' | 'failed-to-start' | 'finished';

export interface InboxItem {
  /** Stable for the life of the item: a need keeps its id while it waits. */
  id: string;
  kind: InboxKind;
  reason: InboxReason;
  projectId: string;
  agentId: string;
  /** The harness, when main knows it. */
  harness: HarnessId | null;
  /** The window's (agent tab's) name as main remembers it; the renderer prefers the live tab's name. */
  name: string | null;
  /**
   * The host the session runs on, by name (`local` for this computer), from main's record of where the agent runs;
   * absent or null when main does not name one (the renderer then reads the project folder's host).
   */
  host?: string | null;
  /** A need: the first waiting request's title. A problem: why. A finished item: null. */
  title: string | null;
  /** Requests waiting (a need); 0 otherwise. */
  pending: number;
  /** Epoch milliseconds: when the session started waiting, or when the event was recorded. */
  since: number;
  /** A problem or finished item the user has not opened the inbox on yet. Always true for a need. */
  seen: boolean;
}

/** A presence (a project on one host) with remembered agent tabs that is not connected: its agents are not in the list. */
export interface InboxUncovered {
  projectId: string;
  label: string;
  /** Where it runs: the remote host name, or `local`. */
  host: string;
  /**
   * The host's id when this is the project's presence on a host other than its folder's (its own connect is
   * `windows:create` with `connectOnly` there); absent for the project folder's host.
   */
  hostId?: string;
  /** Remembered agent tabs. */
  agents: number;
  state: ConnectionState;
}

export interface InboxSnapshot {
  /** Rises with every change main publishes; a consumer ignores an older or equal one. */
  rev: number;
  items: InboxItem[];
  uncovered: InboxUncovered[];
}

export const EMPTY_INBOX: InboxSnapshot = { rev: 0, items: [], uncovered: [] };

export interface InboxSections {
  /** Longest wait first. */
  needs: InboxItem[];
  /** Newest first. */
  problems: InboxItem[];
  /** Newest first. */
  finished: InboxItem[];
}

/** Split and order the items into the inbox's three sections (ties keep a stable order by id). */
export function inboxSections(items: readonly InboxItem[], projectId?: string | null): InboxSections {
  const scoped = projectId ? items.filter((i) => i.projectId === projectId) : items;
  const byId = (a: InboxItem, b: InboxItem): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const oldest = (a: InboxItem, b: InboxItem): number => a.since - b.since || byId(a, b);
  const newest = (a: InboxItem, b: InboxItem): number => b.since - a.since || byId(a, b);
  return {
    needs: scoped.filter((i) => i.kind === 'need').sort(oldest),
    problems: scoped.filter((i) => i.kind === 'problem').sort(newest),
    finished: scoped.filter((i) => i.kind === 'finished').sort(newest),
  };
}

/** The reason word shown on a row. */
export const INBOX_REASON_WORDS: Record<InboxReason, string> = {
  approval: 'Approval',
  question: 'Question',
  stopped: 'Stopped',
  'failed-to-start': 'Failed to start',
  finished: 'Finished',
};

/** A dismissable row: problems and finished items; a need leaves only when it is answered. */
export const isDismissable = (item: Pick<InboxItem, 'kind'>): boolean => item.kind !== 'need';

/** The age of an item, short: `now`, `6m`, `2h`, `3d`. */
export function inboxAge(since: number, now: number): string {
  const s = Math.max(0, Math.floor((now - since) / 1000));
  if (s < 60) return 'now';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}
