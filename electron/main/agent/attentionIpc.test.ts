/** The attention inbox's IPC: explicit addressing, validation, and the push forwarder. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Channels } from '@shared/ipc/channels';
import type { InboxSnapshot } from '@shared/agent/inbox';

const handlers = vi.hoisted(() => new Map<string, (e: unknown, req?: unknown) => unknown>());
vi.mock('electron', () => ({
  ipcMain: { handle: (ch: string, fn: (e: unknown, req?: unknown) => unknown) => void handlers.set(ch, fn) },
}));

import { AttentionLedger } from './attentionLedger';
import { registerAttentionIpc } from './attentionIpc';

const call = (ch: string, req?: unknown): Promise<unknown> => Promise.resolve().then(() => handlers.get(ch)!(null, req));

let ledger: AttentionLedger;
let pushed: InboxSnapshot[];

beforeEach(() => {
  handlers.clear();
  pushed = [];
  ledger = new AttentionLedger({ isWindowFocused: () => true });
  registerAttentionIpc({ ledger, send: (s) => pushed.push(s) });
});

const finished = (projectId: string, agentId: string): void => {
  ledger.apply({ projectId, agentId, attention: { state: 'running', pending: 0, title: null, rev: 1, link: 'attached' } });
  ledger.apply({ projectId, agentId, attention: { state: 'idle', pending: 0, title: null, rev: 2, link: 'attached' } });
};

describe('attention IPC', () => {
  it('lists the snapshot and forwards every change as evt:attention', async () => {
    finished('p1', 'a');
    expect(pushed.at(-1)?.items).toHaveLength(1);
    const { snapshot } = (await call(Channels.attentionList)) as { snapshot: InboxSnapshot };
    expect(snapshot.items[0]).toMatchObject({ kind: 'finished', projectId: 'p1', agentId: 'a' });
  });

  it('dismisses by id and refuses a need or an invalid id', async () => {
    finished('p1', 'a');
    ledger.apply({ projectId: 'p1', agentId: 'b', attention: { state: 'needs-you', pending: 1, title: 't', rev: 3, link: 'attached' } });
    const items = ledger.snapshot().items;
    const need = items.find((i) => i.kind === 'need');
    const event = items.find((i) => i.kind === 'finished');
    expect(await call(Channels.attentionDismiss, { id: need!.id })).toEqual({ dismissed: false });
    expect(await call(Channels.attentionDismiss, { id: event!.id })).toEqual({ dismissed: true });
    await expect(call(Channels.attentionDismiss, { id: '' })).rejects.toThrow(/invalid id/);
    await expect(call(Channels.attentionDismiss, {})).rejects.toThrow(/invalid id/);
  });

  it('clears finished items of every project or of the one named', async () => {
    finished('p1', 'a');
    finished('p2', 'b');
    await call(Channels.attentionClearFinished, { projectId: 'p2' });
    expect(ledger.snapshot().items.map((i) => i.projectId)).toEqual(['p1']);
    await call(Channels.attentionClearFinished, { projectId: null });
    expect(ledger.snapshot().items).toEqual([]);
    await expect(call(Channels.attentionClearFinished, { projectId: 7 })).rejects.toThrow(/invalid projectId/);
  });

  it('marks seen, and takes the visible tab with its project named (nulls for none)', async () => {
    finished('p1', 'a');
    await call(Channels.attentionMarkSeen);
    expect(ledger.snapshot().items[0]!.seen).toBe(true);
    await call(Channels.attentionSetVisible, { projectId: 'p2', agentId: 'a' });
    expect(ledger.snapshot().items).toHaveLength(1); // same agent id, another project: not a visit
    await call(Channels.attentionSetVisible, { projectId: 'p1', agentId: 'a' });
    expect(ledger.snapshot().items).toEqual([]);
    await expect(call(Channels.attentionSetVisible, { projectId: null, agentId: null })).resolves.toEqual({ ok: true });
    await expect(call(Channels.attentionSetVisible, { projectId: 3, agentId: 'a' })).rejects.toThrow(/invalid projectId/);
  });
});
