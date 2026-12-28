/**
 * The renderer's copy of main's attention inbox (docs/design/ui-host-project-model.md "Attention inbox"). Main's
 * `AttentionLedger` owns the items; this store folds its snapshots (`attention:list`, `evt:attention`), dropping
 * one at or below the revision it holds, and routes the user's actions back to main. The popover, the dock panel,
 * the top-bar count, the project tabs' marks and the status bar all read it, so they cannot disagree.
 */
import { create } from 'zustand';
import { EMPTY_INBOX, type InboxItem, type InboxSnapshot, type InboxUncovered } from '@shared/agent/inbox';
import { agentCockpit } from '../providerClient';
import { ipcErrorText } from '../providerClient/ipcError';

interface InboxState {
  rev: number;
  items: InboxItem[];
  uncovered: InboxUncovered[];
  /** The first snapshot arrived. */
  loaded: boolean;
  /** The snapshot could not be read (the reason). */
  error: string | null;
  /** Fold a snapshot; false when it is not newer than the one held. */
  apply: (snapshot: InboxSnapshot) => boolean;
}

export const useInboxStore = create<InboxState>((set, get) => ({
  rev: 0,
  items: [],
  uncovered: [],
  loaded: false,
  error: null,
  apply: (snapshot) => {
    if (get().loaded && snapshot.rev <= get().rev) return false;
    set({ rev: snapshot.rev, items: snapshot.items, uncovered: snapshot.uncovered, loaded: true, error: null });
    return true;
  },
}));

const bridge = (): NonNullable<typeof agentCockpit>['attention'] | null => {
  const api = agentCockpit?.attention;
  return api && typeof api.list === 'function' ? api : null;
};

/** Read the snapshot (on start, and on Retry). A failure is kept for the inbox to show. */
export async function loadInbox(): Promise<void> {
  const api = bridge();
  if (!api) {
    useInboxStore.getState().apply(EMPTY_INBOX);
    return;
  }
  try {
    useInboxStore.getState().apply(await api.list());
  } catch (err) {
    if (!useInboxStore.getState().loaded) useInboxStore.setState({ error: ipcErrorText(err) });
  }
}

/** Subscribe to main's pushes and read the snapshot once. The returned function unsubscribes. */
export function initInboxSync(): () => void {
  const events = agentCockpit?.events;
  const off = events && typeof events.onAttention === 'function' ? events.onAttention((s) => void useInboxStore.getState().apply(s)) : () => {};
  void loadInbox();
  return off;
}

/** Dismiss a problem or finished item (a need cannot be dismissed; main refuses it). */
export function dismissInboxItem(id: string): void {
  void bridge()?.dismiss(id).catch(() => {});
}

export function clearFinished(projectId: string | null): void {
  void bridge()?.clearFinished(projectId).catch(() => {});
}

/** The inbox was opened: unseen problems and finished items become seen (their dots clear). */
export function markInboxSeen(): void {
  if (!useInboxStore.getState().items.some((i) => !i.seen)) return;
  void bridge()?.markSeen().catch(() => {});
}

// ---- selectors ----

/** Windows that need the user, in every project or in one. */
export const selectNeedCount = (projectId?: string | null) => (s: InboxState): number => {
  let n = 0;
  for (const i of s.items) if (i.kind === 'need' && (!projectId || i.projectId === projectId)) n += 1;
  return n;
};

/** A problem or finished item the user has not seen, in every project or in one. */
export const selectHasUnseen = (projectId?: string | null) => (s: InboxState): boolean =>
  s.items.some((i) => i.kind !== 'need' && !i.seen && (!projectId || i.projectId === projectId));

/** The oldest need outside `projectId` (the jump's next stop once the active project has none). */
export function oldestNeedElsewhere(items: readonly InboxItem[], projectId: string | null): InboxItem | null {
  let best: InboxItem | null = null;
  for (const i of items) {
    if (i.kind !== 'need' || i.projectId === projectId) continue;
    if (!best || i.since < best.since || (i.since === best.since && i.id < best.id)) best = i;
  }
  return best;
}

export function resetInboxForTest(): void {
  useInboxStore.setState({ rev: 0, items: [], uncovered: [], loaded: false, error: null });
}
