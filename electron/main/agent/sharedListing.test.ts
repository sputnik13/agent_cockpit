/**
 * Restore passes of one host share a helper listing they ask for together (P3b of
 * docs/ARCHITECTURE.md "Remote mux bridge per host"): one `agent-list` per helper in flight, each
 * project keeping its own sessions; a later pass lists again; a replaced helper is a
 * new scope.
 */
import { describe, expect, it } from 'vitest';
import { BrokerAgentManager } from './brokerManager';
import type { BrokerClient, BrokerListing } from './host/broker';
import { SharedListing, sharedRestoreSessions } from './sharedListing';

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: Error) => void;
} {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function listing(scopes: Record<string, string>) {
  const calls: string[] = [];
  const answers: Array<ReturnType<typeof deferred<string[]>>> = [];
  const shared = new SharedListing<string[]>({
    scope: (projectId) => scopes[projectId]!,
    list: (projectId) => {
      calls.push(projectId);
      const d = deferred<string[]>();
      answers.push(d);
      return d.promise;
    },
  });
  return { shared, calls, answers };
}

describe('SharedListing', () => {
  it('passes of one helper asking together share one listing', async () => {
    const { shared, calls, answers } = listing({ a: 'host-1#1', b: 'host-1#1', c: 'host-1#1' });
    const all = ['a', 'b', 'c'].map((p) => shared.list(p));
    expect(calls).toEqual(['a']);
    answers[0]!.resolve(['s1', 's2']);
    await expect(Promise.all(all)).resolves.toEqual([
      ['s1', 's2'],
      ['s1', 's2'],
      ['s1', 's2'],
    ]);
  });

  it('another helper (another host, or a replaced helper) lists on its own', () => {
    const { shared, calls } = listing({ a: 'host-1#1', b: 'host-1#2', x: 'host-2#1' });
    void shared.list('a');
    void shared.list('b');
    void shared.list('x');
    expect(calls).toEqual(['a', 'b', 'x']);
  });

  it("a project's presences on two hosts are two helpers: the listing of one is never handed to the other", async () => {
    const calls: string[] = [];
    const answers: Array<ReturnType<typeof deferred<string[]>>> = [];
    const shared = new SharedListing<string[]>({
      // The project folder's host (no host named) and the project's presence on host-b.
      scope: (projectId, hostId) => (hostId === undefined ? `home of ${projectId}` : `${hostId}#1`),
      list: (projectId, hostId) => {
        calls.push(`${projectId} ${hostId ?? 'home'}`);
        const d = deferred<string[]>();
        answers.push(d);
        return d.promise;
      },
    });
    const home = shared.list('p');
    const away = shared.list('p', 'h-b');
    // Another project present on the same host shares that host's listing.
    const other = shared.list('q', 'h-b');
    expect(calls).toEqual(['p home', 'p h-b']);
    answers[0]!.resolve(['home-session']);
    answers[1]!.resolve(['host-b-session']);
    await expect(home).resolves.toEqual(['home-session']);
    await expect(away).resolves.toEqual(['host-b-session']);
    await expect(other).resolves.toEqual(['host-b-session']);
  });

  it('a pass that asks after a listing was answered lists again (it sees the helper as of its own connect)', async () => {
    const { shared, calls, answers } = listing({ a: 'host-1#1', b: 'host-1#1' });
    const first = shared.list('a');
    answers[0]!.resolve(['s1']);
    await first;
    const second = shared.list('b');
    expect(calls).toEqual(['a', 'b']);
    answers[1]!.resolve(['s1', 's2']);
    await expect(second).resolves.toEqual(['s1', 's2']);
  });

  it('a failed listing fails every pass that joined it, and the next one lists again', async () => {
    const { shared, calls, answers } = listing({ a: 'host-1#1', b: 'host-1#1' });
    const a = shared.list('a');
    const b = shared.list('b');
    answers[0]!.reject(new Error('helper gone'));
    await expect(a).rejects.toThrow('helper gone');
    await expect(b).rejects.toThrow('helper gone');
    void shared.list('b');
    expect(calls).toEqual(['a', 'b']);
  });

  it('a listing that cannot even start (the project is not connected) rejects and keeps nothing', async () => {
    let fail = true;
    const shared = new SharedListing<string[]>({
      scope: () => 'host-1#1',
      list: () => {
        if (fail) throw new Error('the project is not connected');
        return Promise.resolve(['s1']);
      },
    });
    await expect(shared.list('a')).rejects.toThrow(/not connected/);
    fail = false;
    await expect(shared.list('b')).resolves.toEqual(['s1']);
  });
});

/** A helper's answer: one broker of a project (the fields the manager reads). */
const broker = (id: string, projectId: string, harness = 'codex'): BrokerListing =>
  ({
    id,
    sessionId: `thread-${id}`,
    projectId,
    root: `/srv/${projectId}`,
    title: '',
    harness,
    startedAt: '2026-12-01T00:00:00Z',
    live: true,
    exited: false,
  }) as BrokerListing;

describe('the restore pass wiring (sharedRestoreSessions over BrokerAgentManager.listed)', () => {
  it('passes of one helper share one listing, each keeping only its own sessions; the project client is not asked', async () => {
    const ownLists: string[] = [];
    const manager = new BrokerAgentManager({
      profileHash: () => 'profile',
      client: (projectId) => ({ list: async () => (ownLists.push(projectId), []) }) as unknown as BrokerClient,
      startClient: () => Promise.reject(new Error('no start here')),
      adapter: () => {
        throw new Error('no adapter here');
      },
    });
    const answer = deferred<BrokerListing[]>();
    const helperLists: string[] = [];
    const sessions = sharedRestoreSessions({
      scope: () => 'remote:deploy@one.invalid#1',
      list: (projectId) => {
        helperLists.push(projectId);
        return answer.promise;
      },
      listed: (projectId, listing) => manager.listed(projectId, listing),
    });
    const a = sessions('a');
    const b = sessions('b');
    answer.resolve([broker('agent-a1', 'a'), broker('agent-b1', 'b'), broker('agent-x', 'a', 'not-a-harness')]);
    expect((await a).map((s) => s.agentId)).toEqual(['agent-a1']);
    expect((await b).map((s) => s.agentId)).toEqual(['agent-b1']);
    expect(helperLists).toEqual(['a']);
    expect(ownLists).toEqual([]);
    // Without a listing the manager lists through the project's own client (its default).
    await manager.listed('a');
    expect(ownLists).toEqual(['a']);
  });
});
