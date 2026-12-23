/** Test fixtures for the attention inbox: items and snapshots folded into the renderer's inbox store. */
import { act } from '@testing-library/react';
import type { InboxItem, InboxSnapshot, InboxUncovered } from '@shared/agent/inbox';
import { useInboxStore } from '../agent/inboxStore';

let rev = 0;

export function inboxItem(over: Partial<InboxItem> & Pick<InboxItem, 'projectId' | 'agentId'>): InboxItem {
  const kind = over.kind ?? 'need';
  return {
    id: kind === 'need' ? `need:${over.projectId} ${over.agentId}` : `${kind}:${over.agentId}`,
    kind,
    reason: kind === 'need' ? 'approval' : kind === 'finished' ? 'finished' : 'stopped',
    harness: 'claude',
    name: null,
    title: kind === 'need' ? 'Run command: npm test' : null,
    pending: kind === 'need' ? 1 : 0,
    since: 1_000,
    seen: kind === 'need',
    ...over,
  };
}

/** Fold a snapshot with the next revision (inside `act`). */
export function setInbox(items: InboxItem[], uncovered: InboxUncovered[] = []): InboxSnapshot {
  const snapshot: InboxSnapshot = { rev: (rev += 1), items, uncovered };
  act(() => {
    useInboxStore.getState().apply(snapshot);
  });
  return snapshot;
}
