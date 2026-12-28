/**
 * The attention inbox's ledger (docs/TEST_PLAN.md "Host and Project Model Scenarios", main side): needs across projects,
 * events on a finished turn and on the helper's verdict that a session that was up ended, suppression for the visible focused window, clearing by visit,
 * dismiss and clear, coverage, and the reconnect hold.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentAttention, AgentAttentionState } from '@shared/agent/attention';
import type { InboxSnapshot, InboxUncovered } from '@shared/agent/inbox';
import { AttentionLedger } from './attentionLedger';

let rev = 0;
const at = (
  state: AgentAttentionState,
  extra: Partial<AgentAttention> = {},
): AgentAttention => ({
  state,
  pending: state === 'needs-you' ? 1 : 0,
  title: state === 'needs-you' ? 'Run npm test' : null,
  rev: (rev += 1),
  link: 'attached',
  ...extra,
});

interface Rig {
  ledger: AttentionLedger;
  published: InboxSnapshot[];
  focused: { value: boolean };
  clock: { now: number };
  coverage: { value: InboxUncovered[] };
  push: (projectId: string, agentId: string, a: AgentAttention | null) => void;
  items: () => InboxSnapshot['items'];
}

function rig(): Rig {
  const published: InboxSnapshot[] = [];
  const focused = { value: true };
  const clock = { now: 1_000_000 };
  const coverage = { value: [] as InboxUncovered[] };
  const ledger = new AttentionLedger({
    now: () => clock.now,
    isWindowFocused: () => focused.value,
    describe: (ref) => ({ harness: 'claude', name: `tab ${ref.agentId}` }),
    coverage: () => coverage.value,
    publish: (s) => published.push(s),
    holdMs: 1000,
  });
  return {
    ledger,
    published,
    focused,
    clock,
    coverage,
    push: (projectId, agentId, attention) => ledger.apply({ projectId, agentId, attention }),
    items: () => ledger.snapshot().items,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('needs (T21, main)', () => {
  it('lists needs across projects with their reason, title and wait start; answering removes the row', () => {
    const r = rig();
    r.push('p1', 'a', at('needs-you', { waiting: 'approval' }));
    r.clock.now += 5000;
    r.push('p2', 'b', at('needs-you', { waiting: 'question', title: 'Which index?' }));
    const needs = r.items().filter((i) => i.kind === 'need');
    expect(needs.map((i) => [i.projectId, i.agentId, i.reason, i.title])).toEqual([
      ['p1', 'a', 'approval', 'Run npm test'],
      ['p2', 'b', 'question', 'Which index?'],
    ]);
    expect(needs[0]!).toMatchObject({ harness: 'claude', name: 'tab a', since: 1_000_000, seen: true });
    // A second request in the same session keeps the row and its wait start.
    r.clock.now += 1000;
    r.push('p1', 'a', at('needs-you', { pending: 2 }));
    expect(r.items().find((i) => i.agentId === 'a')).toMatchObject({ pending: 2, since: 1_000_000 });
    // Answered: the turn goes on, the row leaves.
    r.push('p1', 'a', at('running'));
    expect(r.items().map((i) => i.agentId)).toEqual(['b']);
  });

  it('a need cannot be dismissed', () => {
    const r = rig();
    r.push('p1', 'a', at('needs-you'));
    const id = r.items()[0]!.id;
    expect(r.ledger.dismiss(id)).toBe(false);
    expect(r.items()).toHaveLength(1);
  });

  it('every change is published with a rising revision', () => {
    const r = rig();
    r.push('p1', 'a', at('needs-you'));
    r.push('p1', 'a', at('running'));
    expect(r.published.map((s) => s.rev)).toEqual([1, 2]);
    // The same status again publishes nothing.
    r.push('p1', 'a', at('running'));
    expect(r.published).toHaveLength(2);
  });

  it('keeps a need while its session only reconnects, then drops it after the hold', () => {
    const r = rig();
    r.push('p1', 'a', at('needs-you'));
    r.push('p1', 'a', at('unknown', { link: 'connecting' }));
    expect(r.items()).toHaveLength(1);
    r.push('p1', 'a', at('needs-you'));
    vi.advanceTimersByTime(5000);
    expect(r.items()).toHaveLength(1);
    r.push('p1', 'a', at('unknown', { link: 'connecting' }));
    vi.advanceTimersByTime(1000);
    expect(r.items()).toHaveLength(0);
  });

  it('a project that disconnects loses its needs but keeps its events', () => {
    const r = rig();
    r.focused.value = false;
    r.push('p1', 'a', at('needs-you'));
    r.push('p1', 'b', at('running'));
    r.push('p1', 'b', at('idle'));
    r.ledger.dropNeeds('p1');
    expect(r.items().map((i) => i.kind)).toEqual(['finished']);
    // After the reconnect, a session's first status is not a transition (nothing was known before it).
    r.push('p1', 'b', at('ended'));
    r.ledger.sessionEnded({ projectId: 'p1', agentId: 'b' }, 'The session ended');
    expect(r.items().map((i) => i.kind)).toEqual(['finished']);
  });

  it('one presence going: only the needs of the agents on that host leave; the project’s other sessions keep theirs and their history', () => {
    const r = rig();
    r.focused.value = false;
    r.push('p1', 'far', at('needs-you'));
    r.push('p1', 'near', at('needs-you'));
    r.push('p2', 'far', at('needs-you'));
    r.push('p1', 'busy', at('running'));
    // `far` runs on the host whose presence went.
    r.ledger.dropNeeds('p1', (agentId) => agentId === 'far');
    expect(r.items().map((i) => `${i.projectId} ${i.agentId} ${i.kind}`).sort()).toEqual(['p1 near need', 'p2 far need']);
    // `busy` runs on a host that is still connected: what main knew of it is kept, so the end of its turn right
    // after is a transition.
    r.push('p1', 'busy', at('idle'));
    expect(r.items().filter((i) => i.agentId === 'busy').map((i) => i.kind)).toEqual(['finished']);
    // `near` is still known: its next transition is a transition (a finished turn is recorded).
    r.push('p1', 'near', at('running'));
    r.push('p1', 'near', at('idle'));
    expect(r.items().filter((i) => i.agentId === 'near').map((i) => i.kind)).toEqual(['finished']);
    // `far` was forgotten: its first status after the reconnect is not a transition.
    r.push('p1', 'far', at('ended'));
    r.ledger.sessionEnded({ projectId: 'p1', agentId: 'far' }, 'The session ended');
    expect(r.items().filter((i) => i.projectId === 'p1' && i.agentId === 'far')).toEqual([]);
  });

  it('a closed session (null) leaves no row of any kind', () => {
    const r = rig();
    r.focused.value = false;
    r.push('p1', 'a', at('running'));
    r.push('p1', 'a', at('idle'));
    r.push('p1', 'a', at('needs-you'));
    r.push('p1', 'a', null);
    expect(r.items()).toEqual([]);
  });
});

describe('events (T22, main)', () => {
  it('a turn that finishes in a background window records one finished item', () => {
    const r = rig();
    r.ledger.setVisible({ projectId: 'p1', agentId: 'other' });
    r.push('p1', 'a', at('running'));
    r.push('p1', 'a', at('idle'));
    expect(r.items()).toMatchObject([{ kind: 'finished', reason: 'finished', agentId: 'a', seen: false }]);
    // A second turn replaces it: one finished item per window.
    r.push('p1', 'a', at('running'));
    r.clock.now += 60_000;
    r.push('p1', 'a', at('idle'));
    expect(r.items()).toHaveLength(1);
    expect(r.items()[0]!.since).toBe(1_060_000);
  });

  it('visiting the window clears its events', () => {
    const r = rig();
    r.push('p1', 'a', at('running'));
    r.push('p1', 'a', at('idle'));
    expect(r.items()).toHaveLength(1);
    r.ledger.setVisible({ projectId: 'p1', agentId: 'a' });
    expect(r.items()).toEqual([]);
  });

  it('a visit while the app window is not focused does not count until it is', () => {
    const r = rig();
    r.focused.value = false;
    r.push('p1', 'a', at('running'));
    r.push('p1', 'a', at('idle'));
    r.ledger.setVisible({ projectId: 'p1', agentId: 'a' });
    expect(r.items()).toHaveLength(1);
    r.focused.value = true;
    r.ledger.windowFocused();
    expect(r.items()).toEqual([]);
  });

  it('a turn that finishes in the visible focused window records none', () => {
    const r = rig();
    r.ledger.setVisible({ projectId: 'p1', agentId: 'a' });
    r.push('p1', 'a', at('running'));
    r.push('p1', 'a', at('idle'));
    expect(r.items()).toEqual([]);
    // The same window while the app is in the background is not being looked at.
    r.focused.value = false;
    r.push('p1', 'a', at('running'));
    r.push('p1', 'a', at('idle'));
    expect(r.items()).toHaveLength(1);
  });

  it('only running to idle is a finished turn', () => {
    const r = rig();
    r.ledger.setVisible(null);
    r.push('p1', 'a', at('idle'));
    r.push('p1', 'a', at('needs-you'));
    r.push('p1', 'a', at('idle'));
    expect(r.items()).toEqual([]);
  });

  it('the helper\'s verdict that a session that was up ended is a problem; an end main asked for is not', () => {
    const r = rig();
    r.ledger.setVisible(null);
    const ended = (agentId: string, why: string): void => r.ledger.sessionEnded({ projectId: 'p1', agentId }, why);
    // The view ends first (`told(ended)`), then the helper's listing says the harness exited.
    r.push('p1', 'a', at('running'));
    r.push('p1', 'a', at('ended'));
    expect(r.items()).toEqual([]);
    ended('a', 'The session ended');
    expect(r.items()).toMatchObject([{ kind: 'problem', reason: 'stopped', title: 'The session ended', seen: false }]);
    // The helper no longer has it.
    r.push('p1', 'b', at('idle'));
    ended('b', 'The session is no longer running');
    expect(r.items().find((i) => i.agentId === 'b')).toMatchObject({ reason: 'stopped', title: 'The session is no longer running' });
    // A close, a restart or a Pi tool-level change excuses the end that follows it.
    r.push('p1', 'c', at('running'));
    r.ledger.expectEnd({ projectId: 'p1', agentId: 'c' });
    ended('c', 'The session ended');
    expect(r.items().some((i) => i.agentId === 'c')).toBe(false);
    // A stale excuse does not hide a later, real end.
    r.push('p1', 'd', at('running'));
    r.ledger.expectEnd({ projectId: 'p1', agentId: 'd' });
    r.clock.now += 60_000;
    ended('d', 'The session ended');
    expect(r.items().some((i) => i.agentId === 'd')).toBe(true);
    // A stop that was refused takes its excuse back.
    r.push('p1', 'e', at('running'));
    r.ledger.expectEnd({ projectId: 'p1', agentId: 'e' });
    r.ledger.cancelExpectEnd({ projectId: 'p1', agentId: 'e' });
    ended('e', 'The session ended');
    expect(r.items().some((i) => i.agentId === 'e')).toBe(true);
  });

  it('an announced end is spent once the session comes up again: the next run\'s end is a problem', () => {
    const r = rig();
    r.ledger.setVisible(null);
    r.push('p1', 'a', at('idle'));
    // Main stopped it to start it again; the old view was dropped and never reported that end.
    r.ledger.expectEnd({ projectId: 'p1', agentId: 'a' });
    r.push('p1', 'a', at('unknown', { link: 'connecting' }));
    r.push('p1', 'a', at('idle'));
    r.clock.now += 10_000;
    r.ledger.sessionEnded({ projectId: 'p1', agentId: 'a' }, 'The session ended');
    expect(r.items()).toMatchObject([{ kind: 'problem', reason: 'stopped', agentId: 'a' }]);
    // While it stays up, the announcement holds (a close of a running session).
    r.push('p1', 'b', at('running'));
    r.ledger.expectEnd({ projectId: 'p1', agentId: 'b' });
    r.push('p1', 'b', at('idle'));
    r.ledger.sessionEnded({ projectId: 'p1', agentId: 'b' }, 'The session ended');
    expect(r.items().some((i) => i.agentId === 'b' && i.kind === 'problem')).toBe(false);
  });

  it('a lost channel (running, ended with the link attached, then idle again) is not a problem', () => {
    const r = rig();
    r.ledger.setVisible(null);
    r.push('p1', 'a', at('running'));
    r.push('p1', 'a', at('ended', { link: 'attached' }));
    r.push('p1', 'a', at('unknown', { link: 'connecting' }));
    r.push('p1', 'a', at('idle'));
    expect(r.items().filter((i) => i.kind === 'problem')).toEqual([]);
  });

  it('a verdict for a session never seen up (or seen up before its project disconnected) is not a problem', () => {
    const r = rig();
    r.ledger.setVisible(null);
    r.push('p1', 'a', at('unknown', { link: 'connecting' }));
    r.push('p1', 'a', at('ended'));
    r.ledger.sessionEnded({ projectId: 'p1', agentId: 'a' }, 'The session ended');
    expect(r.items()).toEqual([]);
    r.push('p1', 'b', at('idle'));
    r.ledger.dropNeeds('p1');
    r.ledger.sessionEnded({ projectId: 'p1', agentId: 'b' }, 'The session is no longer running');
    expect(r.items()).toEqual([]);
    // One verdict per end: a second listing of the same end records nothing more.
    r.push('p1', 'c', at('running'));
    r.ledger.sessionEnded({ projectId: 'p1', agentId: 'c' }, 'The session ended');
    r.ledger.dismiss(r.items()[0]!.id);
    r.ledger.sessionEnded({ projectId: 'p1', agentId: 'c' }, 'The session ended');
    expect(r.items()).toEqual([]);
  });

  it('a failed start of a remembered session is a problem with its reason', () => {
    const r = rig();
    r.ledger.startFailed({ projectId: 'p1', agentId: 'a' }, 'it could not be started again: no such directory');
    expect(r.items()).toMatchObject([
      { kind: 'problem', reason: 'failed-to-start', title: 'it could not be started again: no such directory' },
    ]);
  });

  it('dismiss, clear finished (all or one project) and mark seen', () => {
    const r = rig();
    r.ledger.setVisible(null);
    for (const [p, a] of [['p1', 'a'], ['p2', 'b']] as const) {
      r.push(p, a, at('running'));
      r.push(p, a, at('idle'));
    }
    r.push('p1', 'c', at('running'));
    r.ledger.sessionEnded({ projectId: 'p1', agentId: 'c' }, 'The session ended');
    r.ledger.markSeen();
    expect(r.items().every((i) => i.seen)).toBe(true);
    r.ledger.clearFinished('p2');
    expect(r.items().map((i) => `${i.kind}:${i.agentId}`).sort()).toEqual(['finished:a', 'problem:c']);
    r.ledger.clearFinished(null);
    expect(r.items().map((i) => i.kind)).toEqual(['problem']);
    expect(r.ledger.dismiss(r.items()[0]!.id)).toBe(true);
    expect(r.items()).toEqual([]);
    expect(r.ledger.dismiss('nope')).toBe(false);
  });

  it('removing a project removes everything of it', () => {
    const r = rig();
    r.ledger.setVisible(null);
    r.push('p1', 'a', at('needs-you'));
    r.push('p2', 'b', at('running'));
    r.push('p2', 'b', at('idle'));
    r.ledger.removeProject('p2');
    expect(r.items().map((i) => i.projectId)).toEqual(['p1']);
  });
});

describe('an item names the host main places its agent on', () => {
  it('a need and a recorded event carry the describe host', () => {
    const ledger = new AttentionLedger({
      now: () => 1,
      isWindowFocused: () => false,
      describe: () => ({ harness: 'claude', name: 'x', host: 'host-b' }),
      publish: () => undefined,
      holdMs: 1000,
    });
    ledger.apply({ projectId: 'p1', agentId: 'a1', attention: at('needs-you', { waiting: 'approval' }) });
    expect(ledger.snapshot().items.map((i) => i.host)).toEqual(['host-b']);
  });
});

describe('coverage (T23, main)', () => {
  it('publishes the projects it does not cover when they change, and only then', () => {
    const r = rig();
    r.ledger.refresh();
    expect(r.published).toHaveLength(0);
    r.coverage.value = [{ projectId: 'p3', label: 'infra', host: 'host-c', agents: 2, state: 'disconnected' }];
    r.ledger.refresh();
    expect(r.published.at(-1)?.uncovered).toEqual(r.coverage.value);
    r.ledger.refresh();
    expect(r.published).toHaveLength(1);
  });

  it('a coverage read that throws keeps the last one', () => {
    const r = rig();
    r.coverage.value = [{ projectId: 'p3', label: 'infra', host: 'host-c', agents: 1, state: 'failed' }];
    r.ledger.refresh();
    const broken = new AttentionLedger({ isWindowFocused: () => true, coverage: () => { throw new Error('x'); } });
    expect(() => broken.refresh()).not.toThrow();
    expect(broken.snapshot().uncovered).toEqual([]);
  });
});
