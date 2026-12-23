// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentAttention } from '@shared/agent/attention';

const api = vi.hoisted(() => {
  const handlers = new Set<(e: unknown) => void>();
  const fake = {
    agent: { statusWatch: vi.fn() },
    events: {
      onAgentStatus: (h: (e: unknown) => void) => {
        handlers.add(h);
        return () => handlers.delete(h);
      },
    },
    emit: (e: unknown) => handlers.forEach((h) => h(e)),
    count: () => handlers.size,
  };
  (globalThis as unknown as { window: Record<string, unknown> }).window.api = fake;
  return fake;
});

import { useSessionStore } from '../providerClient';
import {
  handleStatusPush,
  initAttentionSync,
  onNewNeed,
  resetAttentionForTest,
  selectNeedsYouCount,
  selectProjectAttention,
  UNKNOWN_HOLD_MS,
  useAttentionStore,
  watchAttention,
} from './attentionStore';

const att = (rev: number, state: AgentAttention['state'] = 'idle', pending = 0): AgentAttention => ({
  state,
  pending,
  title: pending ? 'Run ls' : null,
  rev,
  link: 'attached',
});
const connected = (id: string): void =>
  useSessionStore.setState((s) => ({ statuses: { ...s.statuses, [id]: { state: 'connected', since: '' } as never } }));
const get = (p: string, a: string) => useAttentionStore.getState().byProject[p]?.byAgent[a];

beforeEach(() => {
  resetAttentionForTest();
  api.agent.statusWatch.mockReset();
  useSessionStore.setState({ statuses: {} });
  connected('p1');
});

describe('attentionStore folding', () => {
  it('keeps the newest revision: out-of-order and duplicate statuses fold to the same result', () => {
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(5, 'needs-you', 1) });
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(3, 'idle') }); // older: dropped
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(5, 'idle') }); // duplicate rev: dropped
    expect(get('p1', 'a')).toMatchObject({ state: 'needs-you', rev: 5 });
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(6, 'running') });
    expect(get('p1', 'a')).toMatchObject({ state: 'running', rev: 6 });
  });

  it('a removal wins over a late push of the removed session', () => {
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(5, 'needs-you', 1) });
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: null });
    expect(get('p1', 'a')).toBeUndefined();
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(5, 'needs-you', 1) });
    expect(get('p1', 'a')).toBeUndefined();
  });

  it('keeps projects apart and counts only the project asked for', () => {
    connected('p2');
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(1, 'needs-you', 1) });
    handleStatusPush({ projectId: 'p1', agentId: 'b', attention: att(2, 'needs-you', 2) });
    handleStatusPush({ projectId: 'p1', agentId: 'c', attention: att(3, 'running') });
    handleStatusPush({ projectId: 'p2', agentId: 'a', attention: att(4, 'needs-you', 1) });
    const s = useAttentionStore.getState();
    expect(selectNeedsYouCount('p1')(s)).toBe(2);
    expect(selectNeedsYouCount('p2')(s)).toBe(1);
    expect(selectNeedsYouCount(null)(s)).toBe(0);
    expect(Object.keys(selectProjectAttention('p1')(s)).sort()).toEqual(['a', 'b', 'c']);
    // The same agent id in two projects is two sessions.
    expect(get('p2', 'a')!.rev).toBe(4);
  });

  it('ignores a push for a project that is not connected (an event in flight over a disconnect)', () => {
    useSessionStore.setState({ statuses: { p1: { state: 'disconnected', since: '' } as never } });
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(1, 'needs-you', 1) });
    expect(get('p1', 'a')).toBeUndefined();
    handleStatusPush({ projectId: 'ghost', agentId: 'a', attention: att(1, 'needs-you', 1) });
    expect(useAttentionStore.getState().byProject).toEqual({});
  });

  it('clears a project on disconnect and forgets its revisions; evict drops it too', () => {
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(9, 'needs-you', 1) });
    useAttentionStore.getState().clearForDisconnect('p1');
    expect(useAttentionStore.getState().byProject['p1']).toBeUndefined();
    // After a reconnect main's revisions continue, but a fresh session of lower numbering is accepted.
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(2, 'idle') });
    expect(get('p1', 'a')).toMatchObject({ rev: 2 });
    useAttentionStore.getState().evict('p1');
    expect(useAttentionStore.getState().byProject['p1']).toBeUndefined();
  });
});

describe('new-need notifications', () => {
  it('fire when the pending count rises through a push, not for a repeat, a drop, or a snapshot', async () => {
    const seen: string[] = [];
    onNewNeed((p, a, at) => seen.push(`${p}/${a}/${at.pending}`));
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(1, 'needs-you', 1) });
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(1, 'needs-you', 1) }); // duplicate
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(2, 'needs-you', 2) }); // second need
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(3, 'needs-you', 1) }); // one answered
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(4, 'idle') });
    expect(seen).toEqual(['p1/a/1', 'p1/a/2']);
    api.agent.statusWatch.mockResolvedValue([{ agentId: 'z', attention: att(10, 'needs-you', 1) }]);
    await watchAttention('p1');
    expect(get('p1', 'z')).toBeDefined();
    expect(seen).toHaveLength(2);
  });
});

describe('watchAttention and the subscription', () => {
  it('folds the snapshot, ignores a failed read, and drops a snapshot that raced a disconnect', async () => {
    api.agent.statusWatch.mockResolvedValueOnce([
      { agentId: 'a', attention: att(4, 'needs-you', 1) },
      { agentId: 'b', attention: att(2, 'idle') },
    ]);
    await watchAttention('p1');
    expect(selectNeedsYouCount('p1')(useAttentionStore.getState())).toBe(1);
    api.agent.statusWatch.mockRejectedValueOnce(new Error('remote'));
    await expect(watchAttention('p1')).resolves.toBeUndefined();
    api.agent.statusWatch.mockImplementationOnce(async () => {
      useSessionStore.setState({ statuses: { p1: { state: 'disconnected', since: '' } as never } });
      return [{ agentId: 'late', attention: att(50, 'needs-you', 1) }];
    });
    await watchAttention('p1');
    expect(get('p1', 'late')).toBeUndefined();
  });

  it('a snapshot older than a push already folded does not roll the state back', async () => {
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(8, 'needs-you', 1) });
    api.agent.statusWatch.mockResolvedValueOnce([{ agentId: 'a', attention: att(7, 'idle') }]);
    await watchAttention('p1');
    expect(get('p1', 'a')).toMatchObject({ state: 'needs-you', rev: 8 });
  });

  it('subscribes once to the push event and routes it', () => {
    const off = initAttentionSync();
    expect(api.count()).toBe(1);
    api.emit({ projectId: 'p1', agentId: 'a', attention: att(1, 'running') });
    expect(get('p1', 'a')?.state).toBe('running');
    off();
    expect(api.count()).toBe(0);
  });
});

describe('unknown (attach / reconnect) is not "nothing waiting"', () => {
  const unknown = (rev: number): AgentAttention => ({ state: 'unknown', pending: 0, title: null, rev, link: 'connecting' });

  it('keeps showing a needs-you / running status while only connecting, advancing the revision', () => {
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(1, 'needs-you', 1) });
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: unknown(2) });
    // The held status carries the REAL link, so a consumer can see the link is not attached.
    expect(get('p1', 'a')).toMatchObject({ state: 'needs-you', pending: 1, rev: 2, link: 'connecting' });
    expect(selectNeedsYouCount('p1')(useAttentionStore.getState())).toBe(1);
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(1, 'idle') }); // older: still dropped
    expect(get('p1', 'a')).toMatchObject({ state: 'needs-you', rev: 2 });
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(3, 'running') });
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: unknown(4) });
    expect(get('p1', 'a')).toMatchObject({ state: 'running', rev: 4 });
  });

  describe('the hold is time-limited', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('after UNKNOWN_HOLD_MS of unknown the status becomes unknown (a host that never answers is not shown as needing you for ever)', () => {
      handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(1, 'needs-you', 1) });
      handleStatusPush({ projectId: 'p1', agentId: 'a', attention: unknown(2) });
      vi.advanceTimersByTime(UNKNOWN_HOLD_MS - 1);
      expect(get('p1', 'a')).toMatchObject({ state: 'needs-you' });
      vi.advanceTimersByTime(1);
      expect(get('p1', 'a')).toMatchObject({ state: 'unknown', link: 'connecting', rev: 2 });
      expect(selectNeedsYouCount('p1')(useAttentionStore.getState())).toBe(0);
      // Repeated unknown pushes do not extend the hold, and the pending memory survives the expiry.
      handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(3, 'needs-you', 1) });
      const raised: number[] = [];
      const off = onNewNeed((_p, _a, a) => raised.push(a.pending));
      handleStatusPush({ projectId: 'p1', agentId: 'a', attention: unknown(4) });
      vi.advanceTimersByTime(20_000);
      handleStatusPush({ projectId: 'p1', agentId: 'a', attention: unknown(5) });
      vi.advanceTimersByTime(10_000);
      expect(get('p1', 'a')).toMatchObject({ state: 'unknown', rev: 5 });
      handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(6, 'needs-you', 1) });
      expect(raised).toEqual([]);
      off();
    });

    it('a real status, a removal or a disconnect ends the hold: nothing is replaced later', () => {
      handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(1, 'needs-you', 1) });
      handleStatusPush({ projectId: 'p1', agentId: 'a', attention: unknown(2) });
      handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(3, 'running') });
      vi.advanceTimersByTime(UNKNOWN_HOLD_MS * 2);
      expect(get('p1', 'a')).toMatchObject({ state: 'running', rev: 3 });
      handleStatusPush({ projectId: 'p1', agentId: 'a', attention: unknown(4) });
      handleStatusPush({ projectId: 'p1', agentId: 'a', attention: null });
      vi.advanceTimersByTime(UNKNOWN_HOLD_MS * 2);
      expect(get('p1', 'a')).toBeUndefined();
      handleStatusPush({ projectId: 'p1', agentId: 'b', attention: att(1, 'running') });
      handleStatusPush({ projectId: 'p1', agentId: 'b', attention: unknown(2) });
      useAttentionStore.getState().clearForDisconnect('p1');
      vi.advanceTimersByTime(UNKNOWN_HOLD_MS * 2);
      expect(get('p1', 'b')).toBeUndefined();
    });
  });

  it('a session main is starting again shows restoring at once, never held behind an earlier busy status', () => {
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(1, 'running') });
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: { ...unknown(2), restoring: true } });
    expect(get('p1', 'a')).toMatchObject({ state: 'unknown', link: 'connecting', restoring: true, rev: 2 });
  });

  it('shows unknown for an idle session or another link (not a busy status to keep)', () => {
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(1, 'idle') });
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: unknown(2) });
    expect(get('p1', 'a')).toMatchObject({ state: 'unknown' });
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(3, 'needs-you', 1) });
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: { ...unknown(4), link: 'other-profile' } });
    expect(get('p1', 'a')).toMatchObject({ state: 'unknown' });
  });

  it('needs-you(1) -> unknown -> needs-you(1) raises no new need; needs-you(2) afterwards does', () => {
    const raised: number[] = [];
    const off = onNewNeed((_p, _a, a) => raised.push(a.pending));
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(1, 'needs-you', 1) });
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: { ...unknown(2), link: 'other-profile' } });
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(3, 'needs-you', 1) });
    expect(raised).toEqual([1]);
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: unknown(4) });
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(5, 'needs-you', 2) });
    expect(raised).toEqual([1, 2]);
    // A known lower state (answered) does reset: the next need is new.
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(6, 'idle') });
    handleStatusPush({ projectId: 'p1', agentId: 'a', attention: att(7, 'needs-you', 1) });
    expect(raised).toEqual([1, 2, 1]);
    off();
  });
});

