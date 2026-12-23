/**
 * LocationManager (step 4, P4.2): one primary watch per live location shared by a SET of holders, at most one extra
 * external-worktree watch per location, hand-off when the holder carrying a watch leaves. T12 and T13 of
 * docs/ARCHITECTURE.md "Watch ownership by location (host and root)", at the manager.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Location } from '@shared/hostProject/keys';
import type { WatchEvent, WatchHandler, WatchSubscription } from '../providers/types';
import { LocationManager } from './locationManager';

/** A fake watch source (a holder's provider): records every subscription and can emit on the live ones. */
class FakeSource {
  readonly primary: Array<{ token: string; handler: WatchHandler; ended: boolean }> = [];
  readonly extra: Array<{ token: string; path: string; handler: WatchHandler; ended: boolean }> = [];
  private n = 0;
  /** When set, the next subscribe (only) waits for it. */
  gate: Promise<void> | null = null;
  /** The next N primary subscribes throw. */
  failPrimary = 0;

  private async takeGate(): Promise<void> {
    const gate = this.gate;
    this.gate = null;
    if (gate) await gate;
  }

  constructor(readonly name: string) {}

  async subscribeWatch(_globs: string[], handler: WatchHandler): Promise<WatchSubscription> {
    await this.takeGate();
    if (this.failPrimary > 0) {
      this.failPrimary -= 1;
      throw new Error('subscribe failed');
    }
    const rec = { token: `${this.name}-p${++this.n}`, handler, ended: false };
    this.primary.push(rec);
    return { token: rec.token, unsubscribe: async () => void (rec.ended = true) };
  }

  async subscribeWorktreeWatch(path: string, handler: WatchHandler): Promise<WatchSubscription> {
    await this.takeGate();
    const rec = { token: `${this.name}-x${++this.n}`, path, handler, ended: false };
    this.extra.push(rec);
    return { token: rec.token, unsubscribe: async () => void (rec.ended = true) };
  }

  livePrimary(): number {
    return this.primary.filter((r) => !r.ended).length;
  }

  liveExtra(): number {
    return this.extra.filter((r) => !r.ended).length;
  }

  emit(paths: string[]): void {
    const event: WatchEvent = { token: 'ignored', paths, at: '2026-01-01T00:00:00.000Z' };
    for (const r of [...this.primary, ...this.extra]) if (!r.ended) r.handler({ ...event, token: r.token });
  }
}

const L: Location = { hostId: 'local', root: '/repo' };

function setup() {
  const heard: Array<{ projectIds: readonly string[]; paths: string[]; worktreePath?: string; root: string }> = [];
  const released: Location[] = [];
  const lm = new LocationManager({
    onWatch: (location, projectIds, event, worktreePath) =>
      heard.push({ projectIds, paths: event.paths, root: location.root, ...(worktreePath ? { worktreePath } : {}) }),
    onReleased: (location) => released.push(location),
  });
  return { lm, heard, released };
}

describe('LocationManager primary watch (T12: two projects on one location)', () => {
  it('two holders on one location: one watch; each project hears each batch once; one release keeps it; both end it', async () => {
    const { lm, heard, released } = setup();
    const a = new FakeSource('a');
    const b = new FakeSource('b');
    await lm.hold(L, { id: 'session:A', projectId: 'A', source: a });
    await lm.hold({ hostId: 'local', root: '/repo/' }, { id: 'session:B', projectId: 'B', source: b });
    expect(lm.watchCount()).toBe(1);
    expect(a.primary.length + b.primary.length).toBe(1);

    a.emit(['x.ts']);
    expect(heard).toEqual([{ projectIds: ['A', 'B'], paths: ['x.ts'], root: '/repo' }]);

    await lm.release(L, 'session:B');
    expect(lm.watchCount()).toBe(1);
    expect(a.livePrimary()).toBe(1);
    expect(released).toEqual([]);

    await lm.release(L, 'session:A');
    expect(lm.watchCount()).toBe(0);
    expect(a.livePrimary()).toBe(0);
    expect(released).toEqual([{ hostId: 'local', root: '/repo' }]);
  });

  it('N holders on N roots: N watches; the same root on another host is another location', async () => {
    const { lm } = setup();
    const s = new FakeSource('s');
    await lm.hold({ hostId: 'local', root: '/r1' }, { id: 'h1', projectId: 'P1', source: s });
    await lm.hold({ hostId: 'local', root: '/r2' }, { id: 'h2', projectId: 'P2', source: s });
    await lm.hold({ hostId: 'host-x', root: '/r1' }, { id: 'h3', projectId: 'P3', source: s });
    expect(lm.watchCount()).toBe(3);
  });

  it('holders are a SET: holding twice is one reference, so one release ends it', async () => {
    const { lm } = setup();
    const a = new FakeSource('a');
    await lm.hold(L, { id: 'session:A', projectId: 'A', source: a });
    await lm.hold(L, { id: 'session:A', projectId: 'A', source: a });
    expect(a.primary).toHaveLength(1);
    await lm.release(L, 'session:A');
    expect(lm.watchCount()).toBe(0);
    expect(a.livePrimary()).toBe(0);
  });

  it('holders are a SET: a repeated release, or one by a non-holder, never ends another holder\'s watch', async () => {
    const { lm } = setup();
    const a = new FakeSource('a');
    const b = new FakeSource('b');
    await lm.hold(L, { id: 'session:A', projectId: 'A', source: a });
    await lm.hold(L, { id: 'session:B', projectId: 'B', source: b });
    await lm.release(L, 'session:B');
    await lm.release(L, 'session:B');
    await lm.release(L, 'session:nobody');
    expect(lm.watchCount()).toBe(1);
    expect(a.livePrimary()).toBe(1);
    expect(lm.holdersOf(L)).toEqual(['session:A']);
  });

  it('hands the watch off when the holder whose source carries it leaves; the remaining project keeps hearing it', async () => {
    const { lm, heard } = setup();
    const a = new FakeSource('a');
    const b = new FakeSource('b');
    await lm.hold(L, { id: 'session:A', projectId: 'A', source: a });
    await lm.hold(L, { id: 'session:B', projectId: 'B', source: b });
    await lm.release(L, 'session:A');
    expect(lm.watchCount()).toBe(1);
    expect(a.livePrimary()).toBe(0);
    expect(b.livePrimary()).toBe(1);
    b.emit(['y.ts']);
    expect(heard.at(-1)).toEqual({ projectIds: ['B'], paths: ['y.ts'], root: '/repo' });
  });

  it('a release while the first subscribe is in flight ends the late subscription (no leak)', async () => {
    const { lm } = setup();
    const a = new FakeSource('a');
    let open!: () => void;
    a.gate = new Promise<void>((r) => (open = r));
    const held = lm.hold(L, { id: 'session:A', projectId: 'A', source: a });
    await lm.release(L, 'session:A');
    open();
    await held;
    expect(lm.watchCount()).toBe(0);
    expect(a.livePrimary()).toBe(0);
  });

  it('a late batch of an ended location reaches nobody', async () => {
    const { lm, heard } = setup();
    const a = new FakeSource('a');
    await lm.hold(L, { id: 'session:A', projectId: 'A', source: a });
    const [rec] = a.primary;
    await lm.release(L, 'session:A');
    rec!.handler({ token: rec!.token, paths: ['late.ts'], at: 'x' });
    expect(heard).toEqual([]);
  });

  it('a failed subscribe leaves the location held but unwatched (best-effort, as before)', async () => {
    const { lm } = setup();
    const a = new FakeSource('a');
    a.subscribeWatch = vi.fn(async () => {
      throw new Error('boom');
    });
    await lm.hold(L, { id: 'session:A', projectId: 'A', source: a });
    expect(lm.isLive(L)).toBe(true);
    expect(lm.watchCount()).toBe(0);
  });

  it('a holder holding again after a failed subscribe retries it: one live watch', async () => {
    const { lm } = setup();
    const a = new FakeSource('a');
    a.failPrimary = 1;
    await lm.hold(L, { id: 'session:A', projectId: 'A', source: a });
    expect(lm.watchCount()).toBe(0);
    await lm.hold(L, { id: 'session:A', projectId: 'A', source: a });
    expect(lm.watchCount()).toBe(1);
    expect(a.livePrimary()).toBe(1);
    // A third hold with a live primary starts nothing.
    await lm.hold(L, { id: 'session:A', projectId: 'A', source: a });
    expect(a.primary).toHaveLength(1);
  });

  it('a failed hand-off is retried by the remaining holder\'s next hold, through its own source', async () => {
    const { lm, heard } = setup();
    const a = new FakeSource('a');
    const b = new FakeSource('b');
    await lm.hold(L, { id: 'session:A', projectId: 'A', source: a });
    await lm.hold(L, { id: 'session:B', projectId: 'B', source: b });
    b.failPrimary = 1;
    await lm.release(L, 'session:A');
    expect(lm.watchCount()).toBe(0);
    expect(a.livePrimary()).toBe(0);
    await lm.hold(L, { id: 'session:B', projectId: 'B', source: b });
    expect(lm.watchCount()).toBe(1);
    expect(b.livePrimary()).toBe(1);
    b.emit(['z.ts']);
    expect(heard.at(-1)).toEqual({ projectIds: ['B'], paths: ['z.ts'], root: '/repo' });
  });

  it('a repeated hold is retried through the holding source, not another holder\'s', async () => {
    const { lm } = setup();
    const a = new FakeSource('a');
    const b = new FakeSource('b');
    a.failPrimary = 1;
    await lm.hold(L, { id: 'session:A', projectId: 'A', source: a });
    a.failPrimary = 1;
    await lm.hold(L, { id: 'session:B', projectId: 'B', source: b });
    expect(lm.watchCount()).toBe(1);
    expect(b.livePrimary()).toBe(1);
  });

  it('releaseAll ends every location', async () => {
    const { lm } = setup();
    const a = new FakeSource('a');
    await lm.hold({ hostId: 'local', root: '/r1' }, { id: 'h1', projectId: 'P1', source: a });
    await lm.hold({ hostId: 'local', root: '/r2' }, { id: 'h2', projectId: 'P2', source: a });
    await lm.setActiveWorktree({ hostId: 'local', root: '/r1' }, '/elsewhere/wt');
    await lm.releaseAll();
    expect(lm.watchCount()).toBe(0);
    expect(lm.worktreeWatchCount()).toBe(0);
    expect(a.livePrimary() + a.liveExtra()).toBe(0);
  });
});

describe('LocationManager extra external-worktree watch (T13: at most one per location)', () => {
  it('an external worktree gets exactly one extra watch; switching to another keeps exactly one; switching away removes it', async () => {
    const { lm, heard } = setup();
    const a = new FakeSource('a');
    await lm.hold(L, { id: 'session:A', projectId: 'A', source: a });
    await lm.setActiveWorktree(L, '/wt-1');
    expect(lm.worktreeWatchCount()).toBe(1);
    await lm.setActiveWorktree(L, '/wt-2');
    expect(lm.worktreeWatchCount()).toBe(1);
    expect(a.liveExtra()).toBe(1);
    expect(lm.activeWorktreeOf(L)).toBe('/wt-2');

    a.extra.at(-1)!.handler({ token: 't', paths: ['f.ts'], at: 'x' });
    expect(heard.at(-1)).toEqual({ projectIds: ['A'], paths: ['f.ts'], root: '/repo', worktreePath: '/wt-2' });

    for (const away of ['/repo', '/repo/nested/wt', null]) {
      await lm.setActiveWorktree(L, '/wt-3');
      expect(lm.worktreeWatchCount()).toBe(1);
      await lm.setActiveWorktree(L, away);
      expect(lm.worktreeWatchCount(), String(away)).toBe(0);
    }
    expect(a.liveExtra()).toBe(0);
    expect(lm.watchCount()).toBe(1); // the primary is untouched throughout
  });

  it('two projects on one location selecting different external worktrees still have exactly one extra watch (latest wins)', async () => {
    const { lm } = setup();
    const a = new FakeSource('a');
    const b = new FakeSource('b');
    await lm.hold(L, { id: 'session:A', projectId: 'A', source: a });
    await lm.hold(L, { id: 'session:B', projectId: 'B', source: b });
    await lm.setActiveWorktree(L, '/wt-a');
    await lm.setActiveWorktree(L, '/wt-b');
    expect(lm.worktreeWatchCount()).toBe(1);
    expect(a.liveExtra() + b.liveExtra()).toBe(1);
    expect(lm.activeWorktreeOf(L)).toBe('/wt-b');
  });

  it('the same target is a no-op (no re-subscribe)', async () => {
    const { lm } = setup();
    const a = new FakeSource('a');
    await lm.hold(L, { id: 'session:A', projectId: 'A', source: a });
    await lm.setActiveWorktree(L, '/wt');
    await lm.setActiveWorktree(L, '/wt/');
    expect(a.extra).toHaveLength(1);
  });

  it('a location that is not live establishes nothing', async () => {
    const { lm } = setup();
    await lm.setActiveWorktree(L, '/wt');
    expect(lm.worktreeWatchCount()).toBe(0);
  });

  it('a newer selection supersedes one still subscribing; the stale one ends itself', async () => {
    const { lm } = setup();
    const a = new FakeSource('a');
    await lm.hold(L, { id: 'session:A', projectId: 'A', source: a });
    let open!: () => void;
    a.gate = new Promise<void>((r) => (open = r));
    const first = lm.setActiveWorktree(L, '/wt-1'); // its subscribe waits on the gate
    await lm.setActiveWorktree(L, '/wt-2');
    expect(lm.activeWorktreeOf(L)).toBe('/wt-2');
    open();
    await first;
    expect(lm.worktreeWatchCount()).toBe(1);
    expect(a.liveExtra()).toBe(1);
    expect(lm.activeWorktreeOf(L)).toBe('/wt-2');
  });

  it('refuses a too-broad selection: `/`, an ancestor of the root, and (local only) the home directory', async () => {
    vi.stubEnv('HOME', '/home/u');
    try {
      const { lm } = setup();
      const a = new FakeSource('a');
      const local: Location = { hostId: 'local', root: '/home/u/work/repo' };
      const remote: Location = { hostId: 'host-x', root: '/home/u/work/repo' };
      await lm.hold(local, { id: 'l', projectId: 'P', source: a });
      await lm.hold(remote, { id: 'r', projectId: 'Q', source: a });
      for (const broad of ['/', '/home/u', '/home/u/work']) {
        await lm.setActiveWorktree(local, broad);
        expect(lm.worktreeWatchCount(), broad).toBe(0);
      }
      // A remote location has no local home floor: only `/` and its ancestors are refused there.
      await lm.setActiveWorktree(remote, '/home/u');
      expect(lm.worktreeWatchCount()).toBe(0); // ancestor of the root
      await lm.setActiveWorktree(remote, '/home/u/other');
      expect(lm.worktreeWatchCount()).toBe(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('the extra watch is handed off with the primary when its holder leaves, and ends with the last holder', async () => {
    const { lm } = setup();
    const a = new FakeSource('a');
    const b = new FakeSource('b');
    await lm.hold(L, { id: 'session:A', projectId: 'A', source: a });
    await lm.hold(L, { id: 'session:B', projectId: 'B', source: b });
    await lm.setActiveWorktree(L, '/wt');
    await lm.release(L, 'session:A');
    expect(lm.worktreeWatchCount()).toBe(1);
    expect(a.liveExtra()).toBe(0);
    expect(b.liveExtra()).toBe(1);
    expect(b.extra.at(-1)!.path).toBe('/wt');
    await lm.release(L, 'session:B');
    expect(lm.worktreeWatchCount()).toBe(0);
    expect(b.liveExtra()).toBe(0);
  });
});

describe('a full source takes over a rooted primary (P4.3 panel holds on another project\'s home)', () => {
  const B: Location = { hostId: 'local', root: '/repo-b' };
  /** A rooted source (a panel hold): its primary is a worktree watch rooted at the location. */
  function rooted(name: string) {
    const src = new FakeSource(name);
    return Object.assign(src, { rooted: true as const });
  }

  it('a panel holds first, then the home session joins: the session\'s full source carries the primary', async () => {
    const lm = new LocationManager();
    const panel = rooted('panel');
    const session = new FakeSource('session');
    await lm.hold(B, { id: 'panel:a', projectId: 'a', source: panel });
    expect(lm.primaryIsFull(B)).toBe(false);
    await lm.hold(B, { id: 'session:b', projectId: 'b', source: session });
    expect(lm.primaryIsFull(B)).toBe(true);
    expect(session.livePrimary()).toBe(1);
    expect(panel.livePrimary()).toBe(0); // the rooted one was ended
    expect(lm.watchCount()).toBe(1);
  });

  it('a session joining while the rooted subscribe is in flight supersedes it', async () => {
    const lm = new LocationManager();
    const panel = rooted('panel');
    let open!: () => void;
    panel.gate = new Promise((r) => (open = r));
    const session = new FakeSource('session');
    const first = lm.hold(B, { id: 'panel:a', projectId: 'a', source: panel });
    await lm.hold(B, { id: 'session:b', projectId: 'b', source: session });
    open();
    await first;
    expect(lm.primaryIsFull(B)).toBe(true);
    expect(panel.livePrimary()).toBe(0);
  });

  it('the home leaves: the panel carries it rooted; the home comes back: full again', async () => {
    const lm = new LocationManager();
    const panel = rooted('panel');
    const session = new FakeSource('session');
    await lm.hold(B, { id: 'session:b', projectId: 'b', source: session });
    await lm.hold(B, { id: 'panel:a', projectId: 'a', source: panel });
    expect(lm.primaryIsFull(B)).toBe(true);
    expect(panel.livePrimary()).toBe(0); // a rooted holder joining a full primary subscribes nothing
    await lm.release(B, 'session:b');
    expect(lm.primaryIsFull(B)).toBe(false);
    const again = new FakeSource('session-2');
    await lm.hold(B, { id: 'session:b', projectId: 'b', source: again });
    expect(lm.primaryIsFull(B)).toBe(true);
    expect(again.livePrimary()).toBe(1);
    expect(panel.livePrimary()).toBe(0);
  });

  it('a hand-off prefers a remaining full source over an earlier rooted holder', async () => {
    const lm = new LocationManager();
    const panel = rooted('panel');
    const s1 = new FakeSource('s1');
    const s2 = new FakeSource('s2');
    await lm.hold(B, { id: 'session:b', projectId: 'b', source: s1 });
    await lm.hold(B, { id: 'panel:a', projectId: 'a', source: panel });
    await lm.hold(B, { id: 'session:c', projectId: 'c', source: s2 });
    await lm.release(B, 'session:b');
    expect(lm.primaryIsFull(B)).toBe(true);
    expect(s2.livePrimary()).toBe(1);
    expect(panel.livePrimary()).toBe(0);
  });

  it('a takeover that failed is retried by the next hand-off', async () => {
    const lm = new LocationManager();
    const panelA = rooted('panel-a');
    const panelC = rooted('panel-c');
    const session = new FakeSource('session');
    await lm.hold(B, { id: 'panel:a', projectId: 'a', source: panelA });
    await lm.hold(B, { id: 'panel:c', projectId: 'c', source: panelC });
    session.failPrimary = 1;
    await lm.hold(B, { id: 'session:b', projectId: 'b', source: session });
    expect(lm.primaryIsFull(B)).toBe(false);
    await lm.release(B, 'panel:c');
    expect(lm.primaryIsFull(B)).toBe(true);
  });
});
