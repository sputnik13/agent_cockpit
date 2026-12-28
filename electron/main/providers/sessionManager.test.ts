import { tmpdir } from 'node:os';
import { describe, it, expect, vi } from 'vitest';
import { FakeProvider } from '@shared/providers/fakeProvider';
import type { ConnectionSpec, WatchSubscription } from './types';
import { ProviderRegistry } from './registry';
import { SessionManager } from './sessionManager';
import { LocalProvider } from './local';
import { ConnectionMachine } from './connectionMachine';

function setupClock(now: () => number) {
  const registry = new ProviderRegistry();
  registry.register('local', ({ projectId }) => new FakeProvider(projectId, 'local'));
  const spec: ConnectionSpec = { kind: 'local', rootPath: '/repo' };
  const statusEvents: Array<{ projectId: string; status: { state: string; detail?: string } }> = [];
  const sm = new SessionManager(registry, {
    loadSpec: () => spec,
    persistActive: vi.fn(),
    onStatus: (projectId, status) => statusEvents.push({ projectId, status }),
    now,
  });
  return { sm, statusEvents };
}

function setup(onCreate?: (p: FakeProvider) => void) {
  const created = new Map<string, FakeProvider>();
  const createdAll: FakeProvider[] = [];
  const registry = new ProviderRegistry();
  registry.register('local', ({ projectId }) => {
    const p = new FakeProvider(projectId, 'local');
    created.set(projectId, p);
    createdAll.push(p);
    onCreate?.(p);
    return p;
  });
  const persistActive = vi.fn();
  const statusEvents: Array<{ projectId: string; state: string }> = [];
  const spec: ConnectionSpec = { kind: 'local', rootPath: '/repo' };
  const sm = new SessionManager(registry, {
    loadSpec: () => spec,
    persistActive,
    onStatus: (projectId, status) => statusEvents.push({ projectId, state: status.state }),
  });
  return { sm, created, createdAll, persistActive, statusEvents };
}

describe('SessionManager background-live lifecycle', () => {
  it('open() creates a connected session without activating it', async () => {
    const { sm } = setup();
    const p = await sm.open('a');
    expect(p.status().state).toBe('connected');
    expect(sm.activeProjectId()).toBeNull();
  });

  it('forwards a connected status event (subscribed BEFORE connect)', async () => {
    // Regression: status was wired AFTER connect, so the 'connected' transition
    // fired with no listener and the UI stuck on the 'disconnected' fallback.
    const { sm, statusEvents } = setup();
    await sm.activate('a');
    const states = statusEvents.filter((e) => e.projectId === 'a').map((e) => e.state);
    expect(states).toContain('connected');
  });

  it('emits disconnected then connected again across disconnect/reconnect', async () => {
    const { sm, statusEvents } = setup();
    await sm.activate('a');
    await sm.disconnect('a');
    await sm.reconnect('a');
    const states = statusEvents.filter((e) => e.projectId === 'a').map((e) => e.state);
    // connected (activate) -> disconnected (disconnect) -> connected (reconnect)
    expect(states).toContain('disconnected');
    expect(states.lastIndexOf('connected')).toBeGreaterThan(states.indexOf('disconnected'));
  });

  it('reconnect() of a live local session reports the drop before the new connected', async () => {
    // The real LocalProvider: its disconnect() never changes its status, so the
    // eviction itself has to say that the session ended.
    const registry = new ProviderRegistry();
    registry.register('local', ({ projectId }) => new LocalProvider(projectId, tmpdir()));
    const seen: string[] = [];
    const sm = new SessionManager(registry, {
      loadSpec: () => ({ kind: 'local', rootPath: tmpdir() }),
      persistActive: vi.fn(),
      onStatus: (_projectId, status) => seen.push(status.state),
    });
    sm.onEviction(() => seen.push('evicted'));
    await sm.activate('a');
    await sm.disconnect('a');
    seen.length = 0;
    await sm.reconnect('a');
    // The renderer acts on edges only; main detaches before it is told to rebuild.
    expect(seen.slice(0, 3)).toEqual(['disconnected', 'evicted', 'connected']);
    await sm.closeAll();
  });

  it('statusOf agrees with the pushed status for a soft-disconnected local session, and activation restores both (single truth)', async () => {
    const registry = new ProviderRegistry();
    let provider!: LocalProvider;
    registry.register('local', ({ projectId }) => (provider = new LocalProvider(projectId, tmpdir())));
    const seen: string[] = [];
    const sm = new SessionManager(registry, {
      loadSpec: () => ({ kind: 'local', rootPath: tmpdir() }),
      persistActive: vi.fn(),
      onStatus: (_p, s) => seen.push(s.state),
    });
    await sm.activate('a');
    expect(sm.statusOf('a')?.state).toBe('connected');
    await sm.disconnect('a');
    expect(seen.at(-1)).toBe('disconnected');
    // What providerGetStatuses hands a reloaded renderer, the reaper and the agent/callback gates read:
    expect(provider.status().state).toBe('connected'); // the local machine itself never leaves connected
    expect(sm.statusOf('a')?.state).toBe('disconnected');
    expect(sm.watchSubCount()).toBe(0);
    await sm.activate('a');
    expect(sm.statusOf('a')?.state).toBe('connected');
    expect(sm.watchSubCount()).toBe(1);
    // An eviction forgets the soft state too: a fresh session is simply connected.
    await sm.disconnect('a');
    await sm.reconnect('a');
    expect(sm.statusOf('a')?.state).toBe('connected');
    await sm.closeAll();
  });

  it('a soft-disconnected session is reconnected by open() whatever state its machine reports (not only connected)', async () => {
    const registry = new ProviderRegistry();
    let provider!: LocalProvider;
    registry.register('local', ({ projectId }) => (provider = new LocalProvider(projectId, tmpdir())));
    const sm = new SessionManager(registry, {
      loadSpec: () => ({ kind: 'local', rootPath: tmpdir() }),
      persistActive: vi.fn(),
    });
    await sm.activate('a');
    await sm.disconnect('a');
    vi.spyOn(provider, 'status').mockReturnValue({ state: 'reconnecting', since: new Date().toISOString() } as never);
    const connect = vi.spyOn(provider, 'connect');
    await sm.open('a');
    expect(connect).toHaveBeenCalledTimes(1);
    expect(sm.statusOf('a')?.state).toBe('reconnecting'); // the machine's own truth once the soft flag is cleared
    await sm.closeAll();
  });

  it('disconnect() of a live local session reports the drop, and the next activation reports connected again (UT17)', async () => {
    // The real LocalProvider never leaves `connected` itself, yet it frees its terminals on disconnect(): the
    // renderer must hear the edge (it retires its panes on it) and again when the session is back.
    const registry = new ProviderRegistry();
    registry.register('local', ({ projectId }) => new LocalProvider(projectId, tmpdir()));
    const seen: string[] = [];
    const sm = new SessionManager(registry, {
      loadSpec: () => ({ kind: 'local', rootPath: tmpdir() }),
      persistActive: vi.fn(),
      onStatus: (_projectId, status) => seen.push(status.state),
    });
    await sm.activate('a');
    seen.length = 0;
    await sm.disconnect('a');
    expect(seen).toEqual(['disconnected']);
    expect(sm.watchSubCount()).toBe(0);
    await sm.activate('a');
    expect(seen).toContain('connected');
    expect(seen.lastIndexOf('connected')).toBeGreaterThan(seen.indexOf('disconnected'));
    expect(sm.watchSubCount()).toBe(1);
    // Activating again changes nothing.
    seen.length = 0;
    await sm.activate('a');
    expect(seen).toEqual([]);
    await sm.closeAll();
  });

  it('does not cache a provider whose connect() fails; a retry reconnects', async () => {
    // First-created provider fails its connect; later ones succeed. Mirrors a
    // remote SSH connect that fails (e.g. bad host) then succeeds after an edit.
    let first = true;
    const { sm, createdAll } = setup((p) => {
      if (first) {
        first = false;
        p.failNextConnect = new Error('boom: connect failed');
      }
    });

    await expect(sm.activate('a')).rejects.toThrow('boom');
    // The dead provider must NOT remain cached, or Reconnect returns it and
    // never retries (the "Reconnect button does nothing" bug).
    expect(sm.activeProjectId()).toBeNull();

    // Retry: open() must build a NEW provider and connect it.
    const p2 = await sm.activate('a');
    expect(p2.status().state).toBe('connected');
    expect(createdAll.length).toBe(2);
    expect(createdAll[0]!.connectAttempts).toBe(1); // failed once, evicted
    expect(createdAll[1]!.connectAttempts).toBe(1); // fresh provider connected
  });

  it('a connect that fails after its session was closed and reopened leaves the new session alone', async () => {
    // An unreachable address holds the first connect (an SSH ready timeout); the user changes the
    // address (close) and activates the project again; only then does the old connect fail.
    let release!: (err: Error) => void;
    let first = true;
    const { sm, createdAll, statusEvents } = setup((p) => {
      if (!first) return;
      first = false;
      p.connect = () => new Promise<void>((_resolve, reject) => (release = reject));
    });
    const evicted: string[] = [];
    sm.onEviction((id) => evicted.push(id));
    const stale = sm.open('a');
    await Promise.resolve();
    await sm.close('a');
    const fresh = await sm.activate('a');
    expect(createdAll).toHaveLength(2);
    expect(fresh).toBe(createdAll[1]);
    evicted.length = 0;
    const seen = statusEvents.length;

    release(new Error('ssh: ready timeout'));
    await expect(stale).rejects.toThrow('ready timeout');
    // The new session is still the project's: in the map, active, wired for status, not evicted.
    expect(sm.get('a')).toBe(fresh);
    expect(sm.activeProjectId()).toBe('a');
    expect(evicted).toEqual([]);
    expect(statusEvents.slice(seen)).toEqual([]);
    await sm.disconnect('a');
    expect(statusEvents.at(-1)).toEqual({ projectId: 'a', state: 'disconnected' });
  });

  it('an activate whose session was closed while it connected is refused: nothing active, nothing persisted', async () => {
    // A cold-boot restore (projects:get-active) still connecting when an address edit closes the session; the old
    // connect then succeeds. Making it active would hand out a provider no longer in the map and persist the id.
    let release!: () => void;
    const { sm, persistActive } = setup((p) => {
      p.connect = () => new Promise<void>((resolve) => (release = resolve));
    });
    const activating = sm.activate('a');
    await Promise.resolve();
    await sm.close('a');
    release();
    await expect(activating).rejects.toThrow(/closed while it connected/);
    expect(sm.activeProjectId()).toBeNull();
    expect(sm.get('a')).toBeUndefined();
    expect(persistActive).not.toHaveBeenCalledWith('a');
  });

  it('a soft-disconnected session that reconnects after it was closed and replaced is not reported over its successor', async () => {
    // A local session disconnected in place (its machine still says connected), reopened with a held connect.
    let release!: () => void;
    let first = true;
    const { sm, createdAll, statusEvents } = setup((p) => {
      if (!first) return;
      first = false;
      let opened = false;
      const connect = p.connect.bind(p);
      p.connect = async () => {
        if (!opened) {
          opened = true;
          return connect();
        }
        await new Promise<void>((resolve) => (release = resolve));
      };
      p.disconnect = async () => undefined; // a local disconnect frees resources but keeps `connected`
    });
    await sm.open('a');
    await sm.disconnect('a');
    expect(sm.statusOf('a')?.state).toBe('disconnected');
    const stale = sm.open('a');
    await Promise.resolve();
    await sm.close('a');
    const fresh = await sm.open('a');
    await sm.disconnect('a'); // the successor is now soft-disconnected too
    const seen = statusEvents.length;

    release();
    await stale;
    expect(sm.get('a')).toBe(fresh);
    expect(fresh).toBe(createdAll[1]);
    // The successor stays as the renderer was last told; the stale reconnect pushed nothing.
    expect(sm.statusOf('a')?.state).toBe('disconnected');
    expect(statusEvents.slice(seen)).toEqual([]);
  });

  it('activate() records the active project and keeps backgrounded ones live', async () => {
    const { sm, persistActive } = setup();
    await sm.activate('a');
    expect(sm.activeProjectId()).toBe('a');
    expect(persistActive).toHaveBeenLastCalledWith('a');

    await sm.activate('b');
    // a stays fully live (still in the map, still connected) — no suspend.
    expect(sm.get('a')!.status().state).toBe('connected');
    expect(sm.activeProjectId()).toBe('b');
    expect(persistActive).toHaveBeenLastCalledWith('b');
    expect(sm.listOpen().sort()).toEqual(['a', 'b']);
  });

  it('reuses an existing session instead of recreating', async () => {
    const { sm } = setup();
    const first = await sm.open('a');
    const second = await sm.activate('a');
    expect(second).toBe(first);
  });

  it('close() drops a session and clears active when it was active', async () => {
    const { sm, persistActive } = setup();
    await sm.activate('a');
    await sm.close('a');
    expect(sm.get('a')).toBeUndefined();
    expect(sm.activeProjectId()).toBeNull();
    expect(persistActive).toHaveBeenLastCalledWith(null);
  });

  it('throws when no spec resolves for a project', async () => {
    const registry = new ProviderRegistry();
    registry.register('local', ({ projectId }) => new FakeProvider(projectId));
    const sm = new SessionManager(registry, { loadSpec: () => null, persistActive: vi.fn() });
    await expect(sm.open('x')).rejects.toThrow(/no project/i);
  });

  it('disconnect() sets state=disconnected but KEEPS the project selected (activeId unchanged)', async () => {
    const { sm, created, persistActive } = setup();
    await sm.activate('a');
    expect(sm.activeProjectId()).toBe('a');

    await sm.disconnect('a');

    // Provider disconnected
    expect(created.get('a')!.status().state).toBe('disconnected');
    // activeId is still 'a' (not cleared like close() does)
    expect(sm.activeProjectId()).toBe('a');
    // persistActive was NOT called again for null (only called on activate)
    const calls = persistActive.mock.calls;
    expect(calls[calls.length - 1]).toEqual(['a']);
    // Provider is still in the session map
    expect(sm.get('a')).toBeDefined();
  });

  it('disconnect() on a non-existent session is a no-op', async () => {
    const { sm } = setup();
    await expect(sm.disconnect('nonexistent')).resolves.toBeUndefined();
  });

  it('reconnect() evicts stale provider and builds a fresh connected one', async () => {
    const { sm, created, createdAll } = setup();
    await sm.activate('a');

    const originalProvider = created.get('a')!;
    expect(originalProvider.status().state).toBe('connected');

    await sm.reconnect('a');

    // A new provider was created (original was evicted + disconnected)
    expect(createdAll.length).toBe(2);
    const newProvider = createdAll[1]!;
    expect(newProvider.status().state).toBe('connected');
    expect(newProvider.connectAttempts).toBe(1);
    // The stale provider was disconnected
    expect(originalProvider.status().state).toBe('disconnected');
    // activeId is still 'a'
    expect(sm.activeProjectId()).toBe('a');
    // The session map now holds the new provider
    expect(sm.get('a')).toBe(newProvider);
  });

  it('connect() rebuilds a cached session that dropped, without making it the active project', async () => {
    const { sm, createdAll, persistActive } = setup();
    await sm.activate('b');
    await sm.open('a');
    await sm.disconnect('a'); // the provider's own machine now reports disconnected; it stays cached
    expect(sm.statusOf('a')?.state).toBe('disconnected');
    // open() alone hands back the dead cached provider: the bug connect() exists to avoid.
    expect(await sm.open('a')).toBe(createdAll[1]);
    expect(sm.statusOf('a')?.state).toBe('disconnected');
    const fresh = await sm.connect('a');
    expect(createdAll).toHaveLength(3);
    expect(fresh).toBe(createdAll[2]);
    expect(sm.statusOf('a')?.state).toBe('connected');
    expect(sm.activeProjectId()).toBe('b');
    expect(persistActive).toHaveBeenLastCalledWith('b');
  });

  it('connect() leaves a connected session as it is, and opens an uncached one without activating it', async () => {
    const { sm, createdAll } = setup();
    const p = await sm.open('a');
    expect(await sm.connect('a')).toBe(p);
    await sm.connect('c');
    expect(createdAll).toHaveLength(2);
    expect(sm.statusOf('c')?.state).toBe('connected');
    expect(sm.activeProjectId()).toBeNull();
  });

  it('connect() of a failed cached session that fails again throws and caches nothing', async () => {
    let made = 0;
    const { sm } = setup((p) => {
      if ((made += 1) > 1) vi.spyOn(p, 'connect').mockRejectedValue(new Error('host down'));
    });
    await sm.open('a');
    await sm.disconnect('a');
    await expect(sm.connect('a')).rejects.toThrow('host down');
    expect(sm.get('a')).toBeUndefined();
    expect(sm.activeProjectId()).toBeNull();
  });

  it('reconnect() on a disconnected (no cached) session still connects fresh', async () => {
    const { sm, createdAll } = setup();
    // No prior activate — sessions map is empty
    await sm.reconnect('a');
    expect(createdAll.length).toBe(1);
    expect(createdAll[0]!.status().state).toBe('connected');
    expect(sm.activeProjectId()).toBe('a');
  });
});

describe('SessionManager session-owned watch lifecycle (FR7/NFR1)', () => {
  function setupWatch() {
    const created = new Map<string, FakeProvider>();
    const registry = new ProviderRegistry();
    registry.register('local', ({ projectId }) => {
      const p = new FakeProvider(projectId, 'local');
      created.set(projectId, p);
      return p;
    });
    const watchEvents: Array<{ projectId: string; paths: string[] }> = [];
    // Each project on its own root unless `roots` says otherwise (one watch per LOCATION).
    const roots: Record<string, string> = {};
    const sm = new SessionManager(registry, {
      loadSpec: (projectId): ConnectionSpec => ({ kind: 'local', rootPath: roots[projectId] ?? `/repo/${projectId}` }),
      persistActive: vi.fn(),
      onWatch: (projectId, event) => watchEvents.push({ projectId, paths: event.paths }),
    });
    return { sm, created, watchEvents, roots };
  }

  it('starts one watch per live session on connect and forwards tagged events', async () => {
    const { sm, created, watchEvents } = setupWatch();
    await sm.open('a');
    await sm.open('b');
    // Two live sessions => exactly two watch subscriptions, no polling.
    expect(sm.watchSubCount()).toBe(2);

    created.get('b')!.emitWatch(['x.ts']);
    expect(watchEvents).toEqual([{ projectId: 'b', paths: ['x.ts'] }]);
  });

  it('stops the watch on a plain disconnect (status edge, no eviction)', async () => {
    const { sm } = setupWatch();
    await sm.activate('a');
    expect(sm.watchSubCount()).toBe(1);
    // disconnect() keeps the session in the map and does NOT fire onEviction;
    // the watch must still be torn down via the status->disconnected edge.
    await sm.disconnect('a');
    expect(sm.watchSubCount()).toBe(0);
  });

  it('stops the watch on close() (eviction path)', async () => {
    const { sm } = setupWatch();
    await sm.activate('a');
    expect(sm.watchSubCount()).toBe(1);
    await sm.close('a');
    expect(sm.watchSubCount()).toBe(0);
  });

  it('re-establishes a watch on reconnect (one sub, no clobber)', async () => {
    const { sm } = setupWatch();
    await sm.activate('a');
    await sm.reconnect('a');
    expect(sm.watchSubCount()).toBe(1);
  });

  describe('two projects on one root share one watch (T12 through the session edges)', () => {
    it('one watch for both; each project hears each batch once; it survives one close and ends with both', async () => {
      const { sm, created, watchEvents, roots } = setupWatch();
      roots.a = '/shared';
      roots.b = '/shared/';
      await sm.open('a');
      await sm.open('b');
      expect(sm.watchSubCount()).toBe(1);
      created.get('a')!.emitWatch(['x.ts']);
      expect(watchEvents).toEqual([
        { projectId: 'a', paths: ['x.ts'] },
        { projectId: 'b', paths: ['x.ts'] },
      ]);
      await sm.close('a');
      expect(sm.watchSubCount()).toBe(1);
      await sm.close('b');
      expect(sm.watchSubCount()).toBe(0);
    });

    it('a plain disconnect releases only its own hold; the other project keeps the watch, and hears it', async () => {
      const { sm, created, watchEvents, roots } = setupWatch();
      roots.a = '/shared';
      roots.b = '/shared';
      await sm.open('a');
      await sm.open('b');
      await sm.disconnect('a');
      expect(sm.watchSubCount()).toBe(1);
      // The watch was carried by a's provider: it moved to b's.
      watchEvents.length = 0;
      created.get('b')!.emitWatch(['y.ts']);
      expect(watchEvents).toEqual([{ projectId: 'b', paths: ['y.ts'] }]);
      await sm.disconnect('b');
      expect(sm.watchSubCount()).toBe(0);
    });

    it('a failed hand-off is retried on the remaining project\'s next edge into connected', async () => {
      const { sm, created, watchEvents, roots } = setupWatch();
      roots.a = '/shared';
      roots.b = '/shared';
      await sm.open('a');
      await sm.open('b');
      const b = created.get('b')!;
      failNextSubscribes(b, 1);
      await sm.disconnect('a');
      await flush();
      expect(sm.watchSubCount()).toBe(0); // the hand-off to b failed
      emitStatus(b, 'reconnecting');
      emitStatus(b, 'connected');
      await flush();
      expect(sm.watchSubCount()).toBe(1);
      watchEvents.length = 0;
      b.emitWatch(['w.ts']);
      expect(watchEvents).toEqual([{ projectId: 'b', paths: ['w.ts'] }]);
    });

    it('closeAll ends a shared location without handing its watch to the next holder (no subscribe at quit)', async () => {
      const { sm, created, roots } = setupWatch();
      roots.a = '/shared';
      roots.b = '/shared';
      await sm.open('a');
      await sm.open('b');
      const subscribes = [vi.spyOn(created.get('a')!, 'subscribeWatch'), vi.spyOn(created.get('b')!, 'subscribeWatch')];
      await sm.closeAll();
      await flush();
      expect(sm.watchSubCount()).toBe(0);
      for (const s of subscribes) expect(s).not.toHaveBeenCalled();
    });
  });

  it('a failed first subscribe is retried on the next edge into connected: one live watch after two attempts', async () => {
    const { sm, created } = setupWatchFailingFirst();
    await sm.open('a');
    const p = created.get('a')!;
    await flush();
    expect(sm.watchSubCount()).toBe(0);
    // A control/mux reconnect cycle: the session leaves and re-enters connected without a disconnect.
    emitStatus(p, 'reconnecting');
    emitStatus(p, 'connected');
    await flush();
    expect(sm.watchSubCount()).toBe(1);
    expect(p.subscribeAttempts).toBe(2);
  });
});

/** A watch-lifecycle SessionManager whose providers fail their FIRST primary subscribe. */
function setupWatchFailingFirst() {
  const created = new Map<string, FakeProvider & { subscribeAttempts: number }>();
  const registry = new ProviderRegistry();
  registry.register('local', ({ projectId }) => {
    const p = Object.assign(new FakeProvider(projectId, 'local'), { subscribeAttempts: 0 });
    const real = p.subscribeWatch.bind(p);
    p.subscribeWatch = async (globs, handler) => {
      p.subscribeAttempts += 1;
      if (p.subscribeAttempts === 1) throw new Error('boom: first subscribe failed');
      return real(globs, handler);
    };
    created.set(projectId, p);
    return p;
  });
  const sm = new SessionManager(registry, {
    loadSpec: (projectId): ConnectionSpec => ({ kind: 'local', rootPath: `/repo/${projectId}` }),
    persistActive: vi.fn(),
  });
  return { sm, created };
}

/** Make the provider's next `n` primary subscribes throw. */
function failNextSubscribes(p: FakeProvider, n: number): void {
  const real = p.subscribeWatch.bind(p);
  let left = n;
  p.subscribeWatch = async (globs, handler) => {
    if (left > 0) {
      left -= 1;
      throw new Error('boom: subscribe failed');
    }
    return real(globs, handler);
  };
}

/** Push a status through the fake provider's own status handlers (a control/mux reconnect cycle, say). */
function emitStatus(p: FakeProvider, state: 'reconnecting' | 'connected'): void {
  (p as unknown as { setStatus(s: { state: string; since: string }): void }).setStatus({
    state,
    since: new Date().toISOString(),
  });
}

/** Let the `void`ed hold/release work settle. */
function flush(): Promise<void> {
  return new Promise((r) => setTimeout(r, 0));
}

describe('SessionManager active-external-worktree watch lifecycle (local_repo_explorer-g1je)', () => {
  function setupWorktreeWatch(rootPath = '/repo', onCreate?: (p: FakeProvider) => void) {
    const created = new Map<string, FakeProvider>();
    const registry = new ProviderRegistry();
    registry.register('local', ({ projectId }) => {
      const p = new FakeProvider(projectId, 'local');
      created.set(projectId, p);
      onCreate?.(p);
      return p;
    });
    const watchEvents: Array<{ projectId: string; paths: string[]; worktreePath?: string }> = [];
    const spec: ConnectionSpec = { kind: 'local', rootPath };
    const sm = new SessionManager(registry, {
      loadSpec: () => spec,
      persistActive: vi.fn(),
      onWatch: (projectId, event, worktreePath) =>
        watchEvents.push({ projectId, paths: event.paths, worktreePath }),
    });
    return { sm, created, watchEvents };
  }

  describe('path classification (external vs nested-under-base vs equal-to-base)', () => {
    it('establishes an extra watch for a worktree EXTERNAL to the project root, alongside the primary watch, and forwards tagged events', async () => {
      const { sm, created, watchEvents } = setupWorktreeWatch();
      await sm.activate('a');
      expect(sm.worktreeWatchSubCount()).toBe(0);
      expect(sm.watchSubCount()).toBe(1); // primary watch already live

      await sm.setActiveWorktree('a', '/sibling-wt');
      expect(sm.worktreeWatchSubCount()).toBe(1);
      expect(sm.watchSubCount()).toBe(1); // primary watch untouched

      // FakeProvider.emitWatch() with no token broadcasts to every active
      // subscription; the WORKTREE subscription's own closure tags its event
      // with worktreePath, the PRIMARY subscription's does not.
      created.get('a')!.emitWatch(['data.json']);
      expect(watchEvents).toContainEqual({
        projectId: 'a',
        paths: ['data.json'],
        worktreePath: '/sibling-wt',
      });
      expect(watchEvents).toContainEqual({ projectId: 'a', paths: ['data.json'], worktreePath: undefined });
    });

    it('does NOT establish an extra watch when the active worktree IS the project root', async () => {
      const { sm } = setupWorktreeWatch();
      await sm.activate('a');
      await sm.setActiveWorktree('a', '/repo');
      expect(sm.worktreeWatchSubCount()).toBe(0);
    });

    it('does NOT establish an extra watch when the active worktree is NESTED under the project root', async () => {
      const { sm } = setupWorktreeWatch();
      await sm.activate('a');
      await sm.setActiveWorktree('a', '/repo/.worktrees/feature');
      expect(sm.worktreeWatchSubCount()).toBe(0);
    });

    it('treats a trailing-slash root/worktree path as equal to its normalized form (no spurious extra watch)', async () => {
      const { sm } = setupWorktreeWatch();
      await sm.activate('a');
      await sm.setActiveWorktree('a', '/repo/');
      expect(sm.worktreeWatchSubCount()).toBe(0);
    });
  });

  describe('selections too broad to watch', () => {
    it('refuses `/`, the home directory (local) and an ancestor of the project root; a narrower sibling still gets one', async () => {
      vi.stubEnv('HOME', '/home/u');
      try {
        const { sm } = setupWorktreeWatch('/home/u/work/repo');
        await sm.activate('a');
        for (const broad of ['/', '/home/u', '/home/u/', '/home/u/work']) {
          await sm.setActiveWorktree('a', broad);
          expect(sm.worktreeWatchSubCount(), broad).toBe(0);
        }
        await sm.setActiveWorktree('a', '/home/u/other');
        expect(sm.worktreeWatchSubCount()).toBe(1);
        // A refused selection also drops the previous extra watch.
        await sm.setActiveWorktree('a', '/');
        expect(sm.worktreeWatchSubCount()).toBe(0);
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  describe('establish / replace / no-op / teardown', () => {
    it('replaces the extra watch when the selection switches to a DIFFERENT external worktree (still exactly one)', async () => {
      const { sm } = setupWorktreeWatch();
      await sm.activate('a');
      await sm.setActiveWorktree('a', '/sibling-1');
      expect(sm.worktreeWatchSubCount()).toBe(1);
      await sm.setActiveWorktree('a', '/sibling-2');
      expect(sm.worktreeWatchSubCount()).toBe(1);
    });

    it('is a no-op when called again with the identical target (no churn)', async () => {
      const { sm, created } = setupWorktreeWatch();
      await sm.activate('a');
      await sm.setActiveWorktree('a', '/sibling-wt');
      expect(sm.worktreeWatchSubCount()).toBe(1);
      const provider = created.get('a')!;
      const subscribeSpy = vi.spyOn(provider, 'subscribeWorktreeWatch');
      await sm.setActiveWorktree('a', '/sibling-wt');
      expect(sm.worktreeWatchSubCount()).toBe(1);
      expect(subscribeSpy).not.toHaveBeenCalled(); // no re-subscribe on a same-target call
    });

    it('tears down the extra watch when the selection moves back to the root/nested (external -> non-external)', async () => {
      const { sm } = setupWorktreeWatch();
      await sm.activate('a');
      await sm.setActiveWorktree('a', '/sibling-wt');
      expect(sm.worktreeWatchSubCount()).toBe(1);
      await sm.setActiveWorktree('a', '/repo');
      expect(sm.worktreeWatchSubCount()).toBe(0);
    });

    it('tears down the extra watch when the selection clears to null', async () => {
      const { sm } = setupWorktreeWatch();
      await sm.activate('a');
      await sm.setActiveWorktree('a', '/sibling-wt');
      expect(sm.worktreeWatchSubCount()).toBe(1);
      await sm.setActiveWorktree('a', null);
      expect(sm.worktreeWatchSubCount()).toBe(0);
    });

    it('establishes nothing for a session that is not yet live (no cached provider)', async () => {
      const { sm } = setupWorktreeWatch();
      // No open()/activate() — 'a' has no session yet.
      await sm.setActiveWorktree('a', '/sibling-wt');
      expect(sm.worktreeWatchSubCount()).toBe(0);
    });

    it('establishes nothing for an unknown project (no spec resolves)', async () => {
      const registry = new ProviderRegistry();
      registry.register('local', ({ projectId }) => new FakeProvider(projectId));
      const sm = new SessionManager(registry, { loadSpec: () => null, persistActive: vi.fn() });
      await expect(sm.setActiveWorktree('x', '/sibling-wt')).resolves.toBeUndefined();
      expect(sm.worktreeWatchSubCount()).toBe(0);
    });
  });

  describe('symmetric teardown (disconnect / eviction / closeAll)', () => {
    it('stops the extra watch on a plain disconnect (status edge, no eviction) alongside the primary watch', async () => {
      const { sm } = setupWorktreeWatch();
      await sm.activate('a');
      await sm.setActiveWorktree('a', '/sibling-wt');
      expect(sm.worktreeWatchSubCount()).toBe(1);
      await sm.disconnect('a');
      expect(sm.worktreeWatchSubCount()).toBe(0);
      expect(sm.watchSubCount()).toBe(0);
    });

    it('stops the extra watch on close() (eviction path)', async () => {
      const { sm } = setupWorktreeWatch();
      await sm.activate('a');
      await sm.setActiveWorktree('a', '/sibling-wt');
      expect(sm.worktreeWatchSubCount()).toBe(1);
      await sm.close('a');
      expect(sm.worktreeWatchSubCount()).toBe(0);
    });

    it('stops the extra watch on reconnect() (eviction path) — a fresh provider starts with no worktree selection', async () => {
      const { sm } = setupWorktreeWatch();
      await sm.activate('a');
      await sm.setActiveWorktree('a', '/sibling-wt');
      expect(sm.worktreeWatchSubCount()).toBe(1);
      await sm.reconnect('a');
      expect(sm.worktreeWatchSubCount()).toBe(0);
    });

    it('closeAll() tears down every project\'s extra watch alongside every primary watch', async () => {
      const { sm } = setupWorktreeWatch();
      await sm.activate('a');
      await sm.setActiveWorktree('a', '/sibling-wt');
      expect(sm.worktreeWatchSubCount()).toBe(1);
      expect(sm.watchSubCount()).toBe(1);
      await sm.closeAll();
      expect(sm.worktreeWatchSubCount()).toBe(0);
      expect(sm.watchSubCount()).toBe(0);
    });

    it("closeAll() tears down an extra watch even for a project whose PRIMARY watch never established (union-of-keys teardown)", async () => {
      // Forces the "primary watch absent, worktree watch present" shape a
      // union-of-watchSubs-keys-only closeAll would miss: subscribeWatch is
      // patched to fail BEFORE activate(), so startWatch's best-effort catch
      // (electron/main/providers/sessionManager.ts) leaves watchSubs empty
      // for this project, while setActiveWorktree's OWN subscribeWorktreeWatch
      // call still succeeds normally afterward.
      const { sm, created } = setupWorktreeWatch('/repo', (p) => {
        p.subscribeWatch = async () => {
          throw new Error('boom: primary watch unavailable');
        };
      });
      await sm.activate('a');
      expect(sm.watchSubCount()).toBe(0); // primary watch failed to establish
      expect(created.get('a')).toBeDefined();

      await sm.setActiveWorktree('a', '/sibling-wt');
      expect(sm.worktreeWatchSubCount()).toBe(1);

      await sm.closeAll();
      expect(sm.worktreeWatchSubCount()).toBe(0);
    });
  });

  describe('in-flight guard (mirrors startWatch\'s in-flight-eviction pattern)', () => {
    it('a NEWER setActiveWorktree call supersedes an older one still resolving (rapid worktree switching): only the newer target survives, the stale one unsubscribes itself', async () => {
      const { sm, created } = setupWorktreeWatch();
      await sm.activate('a');
      const provider = created.get('a')!;

      // Defer the FIRST subscribeWorktreeWatch call so a second, newer call
      // can be issued and complete before the first one resolves.
      let releaseFirst: (() => void) | null = null;
      let callCount = 0;
      const original = provider.subscribeWorktreeWatch.bind(provider);
      provider.subscribeWorktreeWatch = async (worktreePath, handler) => {
        callCount += 1;
        if (callCount === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return original(worktreePath, handler);
      };

      const firstCall = sm.setActiveWorktree('a', '/sibling-1'); // in flight, deferred
      await sm.setActiveWorktree('a', '/sibling-2'); // supersedes before the first resolves

      expect(sm.worktreeWatchSubCount()).toBe(1); // the NEWER target's sub only

      // Release the first call's deferred subscribe; its subscription must
      // be unsubscribed immediately as stale, not clobber the newer one.
      releaseFirst?.();
      await firstCall;

      expect(sm.worktreeWatchSubCount()).toBe(1); // still exactly one
    });

    it('a session evicted while subscribeWorktreeWatch is in flight does not leak the subscription', async () => {
      const { sm, created } = setupWorktreeWatch();
      await sm.activate('a');
      const provider = created.get('a')!;

      let subscribed: WatchSubscription | null = null;
      let releaseSubscribe: (() => void) | null = null;
      let signalEntered: (() => void) | null = null;
      // Resolves the INSTANT subscribeWorktreeWatch is entered (before ITS
      // OWN internal await) — awaiting this in the test (rather than a fixed
      // number of microtask ticks after issuing the call) is what guarantees
      // close() below only runs once setActiveWorktree has ALREADY read a
      // live provider and is genuinely suspended inside the subscribe call,
      // reproducing the real eviction-mid-subscribe race deterministically.
      const entered = new Promise<void>((resolve) => {
        signalEntered = resolve;
      });
      const original = provider.subscribeWorktreeWatch.bind(provider);
      provider.subscribeWorktreeWatch = async (worktreePath, handler) => {
        signalEntered?.();
        await new Promise<void>((resolve) => {
          releaseSubscribe = resolve;
        });
        const sub = await original(worktreePath, handler);
        subscribed = sub;
        return sub;
      };

      const inFlight = sm.setActiveWorktree('a', '/sibling-wt');
      await entered;
      await sm.close('a'); // evicts the session while subscribeWorktreeWatch is still pending
      releaseSubscribe?.();
      await inFlight;

      expect(sm.worktreeWatchSubCount()).toBe(0);
      expect(subscribed).not.toBeNull();
    });
  });
});

describe('SessionManager panel location hold', () => {
  function setup() {
    const created = new Map<string, FakeProvider>();
    const registry = new ProviderRegistry();
    registry.register('local', ({ projectId }) => {
      const p = new FakeProvider(projectId, 'local');
      created.set(projectId, p);
      return p;
    });
    const events: Array<{ projectId: string; paths: string[]; location?: { hostId: string; root: string } }> = [];
    const sm = new SessionManager(registry, {
      loadSpec: () => ({ kind: 'local', rootPath: '/repo' }),
      persistActive: vi.fn(),
      onWatch: (projectId, event, _wt, location) => events.push({ projectId, paths: event.paths, location }),
    });
    return { sm, created, events };
  }
  const agentDir = { hostId: 'local', root: '/agent-dir' };

  it('holds a shown location on the home\'s host with a watch rooted at it, and routes its events with the location', async () => {
    const { sm, created, events } = setup();
    await sm.activate('a');
    const provider = created.get('a')!;
    const spy = vi.spyOn(provider, 'subscribeWorktreeWatch');
    await sm.holdPanelLocation('a', agentDir);
    expect(sm.heldPanelLocation('a')).toEqual(agentDir);
    expect(sm.watchSubCount()).toBe(2); // the home's and the shown location's
    expect(spy).toHaveBeenCalledWith('/agent-dir', expect.any(Function));
    provider.emitWatch(['x.ts']);
    expect(events.some((e) => e.location?.root === '/agent-dir' && e.paths.includes('x.ts'))).toBe(true);
  });

  it('holds nothing for the home, null, another host, or a session that is not connected', async () => {
    const { sm } = setup();
    await sm.holdPanelLocation('a', agentDir); // no session yet
    expect(sm.heldPanelLocation('a')).toBeUndefined();
    await sm.activate('a');
    for (const loc of [null, { hostId: 'local', root: '/repo' }, { hostId: 'h-other', root: '/agent-dir' }]) {
      await sm.holdPanelLocation('a', loc);
      expect(sm.heldPanelLocation('a'), JSON.stringify(loc)).toBeUndefined();
      expect(sm.watchSubCount()).toBe(1);
    }
  });

  it('replacing the shown location releases the previous hold; null releases it', async () => {
    const { sm } = setup();
    await sm.activate('a');
    await sm.holdPanelLocation('a', agentDir);
    await sm.holdPanelLocation('a', { hostId: 'local', root: '/other' });
    expect(sm.heldPanelLocation('a')).toEqual({ hostId: 'local', root: '/other' });
    expect(sm.watchSubCount()).toBe(2);
    await sm.holdPanelLocation('a', agentDir); // held again (same location twice is one reference)
    await sm.holdPanelLocation('a', agentDir);
    expect(sm.watchSubCount()).toBe(2);
    await sm.holdPanelLocation('a', null);
    expect(sm.heldPanelLocation('a')).toBeUndefined();
    expect(sm.watchSubCount()).toBe(1);
  });

  for (const [edge, run] of [
    ['a plain disconnect (status edge, no eviction)', (sm: SessionManager) => sm.disconnect('a')],
    ['close() (eviction)', (sm: SessionManager) => sm.close('a')],
    ['reconnect() (eviction)', (sm: SessionManager) => sm.reconnect('a')],
    ['closeAll()', (sm: SessionManager) => sm.closeAll()],
  ] as const) {
    it(`releases the panel hold with the home on ${edge}`, async () => {
      const { sm } = setup();
      await sm.activate('a');
      await sm.holdPanelLocation('a', agentDir);
      expect(sm.watchSubCount()).toBe(2);
      await run(sm);
      expect(sm.heldPanelLocation('a')).toBeUndefined();
      // reconnect() brings the home back; nothing re-holds the panel location until the renderer sends it again.
      expect(sm.watchSubCount()).toBe(edge.startsWith('reconnect') ? 1 : 0);
    });
  }

  describe('a panel location too broad to watch (with no project store: the folders the manager knows)', () => {
    function setupRoots(roots: Record<string, string>) {
      const asked: string[] = [];
      const registry = new ProviderRegistry();
      registry.register('local', ({ projectId }) => {
        const p = new FakeProvider(projectId, 'local');
        vi.spyOn(p, 'subscribeWorktreeWatch').mockImplementation((path) => {
          asked.push(path);
          return Promise.resolve({ token: `wt-${path}`, unsubscribe: () => Promise.resolve() });
        });
        return p;
      });
      const sm = new SessionManager(registry, {
        loadSpec: (id) => ({ kind: 'local', rootPath: roots[id]! }),
        persistActive: vi.fn(),
        localHome: () => '/Users/u',
      });
      return { sm, asked };
    }

    it('the root, the home directory and an ancestor of the asking project\'s folder are held and never watched', async () => {
      const { sm, asked } = setupRoots({ a: '/work/x/a' });
      await sm.activate('a');
      for (const root of ['/', '/Users/u', '/work', '/work/x']) {
        await sm.holdPanelLocation('a', { hostId: 'local', root });
        expect(sm.heldPanelLocation('a'), root).toEqual({ hostId: 'local', root });
        expect(sm.panelLocationUnwatched('a'), root).toBe(true);
        expect(sm.watchSubCount(), root).toBe(1);
      }
      expect(asked).toEqual([]);
      await sm.holdPanelLocation('a', { hostId: 'local', root: '/work/x/a/sub' });
      expect(sm.panelLocationUnwatched('a')).toBe(false);
      expect(asked).toEqual(['/work/x/a/sub']);
      expect(sm.watchSubCount()).toBe(2);
    });

    it('an ancestor of another project\'s HELD folder is never watched; before that project connects it is', async () => {
      const { sm, asked } = setupRoots({ a: '/work/x/a', b: '/work/y/b' });
      await sm.activate('a');
      await sm.holdPanelLocation('a', { hostId: 'local', root: '/work/y' });
      expect(asked).toEqual(['/work/y']);
      await sm.holdPanelLocation('a', null);
      await sm.activate('b');
      asked.length = 0;
      await sm.holdPanelLocation('a', { hostId: 'local', root: '/work/y' });
      expect(sm.panelLocationUnwatched('a')).toBe(true);
      expect(asked).toEqual([]);
    });

    it('a store that cannot list its projects leaves the other rules in force', async () => {
      const asked: string[] = [];
      const registry = new ProviderRegistry();
      registry.register('local', ({ projectId }) => {
        const p = new FakeProvider(projectId, 'local');
        vi.spyOn(p, 'subscribeWorktreeWatch').mockImplementation((path) => {
          asked.push(path);
          return Promise.resolve({ token: `wt-${path}`, unsubscribe: () => Promise.resolve() });
        });
        return p;
      });
      const sm = new SessionManager(registry, {
        loadSpec: () => ({ kind: 'local', rootPath: '/work/x/a' }),
        persistActive: vi.fn(),
        localHome: () => '/Users/u',
        projectRootsOn: () => {
          throw new Error('store closed');
        },
      });
      await sm.activate('a');
      await sm.holdPanelLocation('a', { hostId: 'local', root: '/work/x' });
      await sm.holdPanelLocation('a', { hostId: 'local', root: '/' });
      expect(asked).toEqual([]);
      await sm.holdPanelLocation('a', { hostId: 'local', root: '/elsewhere' });
      expect(asked).toEqual(['/elsewhere']);
    });
  });

  describe('a panel hold on another project\'s home never leaves that home without its full watch', () => {
    function setupTwo() {
      const created = new Map<string, FakeProvider>();
      const registry = new ProviderRegistry();
      registry.register('local', ({ projectId }) => {
        const p = new FakeProvider(projectId, 'local');
        vi.spyOn(p, 'subscribeWatch');
        created.set(projectId, p);
        return p;
      });
      const roots: Record<string, string> = { a: '/repo-a', b: '/repo-b' };
      const sm = new SessionManager(registry, {
        loadSpec: (id) => ({ kind: 'local', rootPath: roots[id]! }),
        persistActive: vi.fn(),
      });
      return { sm, created };
    }
    const B_HOME = { hostId: 'local', root: '/repo-b' };

    it('A shows B\'s home first, then B connects: B\'s primary is its full watch', async () => {
      const { sm, created } = setupTwo();
      await sm.activate('a');
      await sm.holdPanelLocation('a', B_HOME);
      expect(sm.locationManager().primaryIsFull(B_HOME)).toBe(false);
      await sm.activate('b');
      const b = created.get('b')!;
      expect(sm.locationManager().primaryIsFull(B_HOME)).toBe(true);
      // b's own subscribeWatch carries it (git state and .beads signals included).
      expect(b.subscribeWatch).toHaveBeenCalledTimes(1);
      expect(sm.watchSubCount()).toBe(2); // a's home and b's home
    });

    it('B connected, A shows B\'s home, B reconnects: B\'s primary is full again', async () => {
      const { sm } = setupTwo();
      await sm.activate('b');
      await sm.activate('a');
      await sm.holdPanelLocation('a', B_HOME);
      expect(sm.locationManager().primaryIsFull(B_HOME)).toBe(true);
      await sm.reconnect('b');
      expect(sm.locationManager().primaryIsFull(B_HOME)).toBe(true);
      expect(sm.watchSubCount()).toBe(2);
    });
  });

  it('a location two projects show is one watch, ending with its last holder', async () => {
    const { sm } = setup();
    await sm.activate('a');
    await sm.activate('b');
    await sm.holdPanelLocation('a', agentDir);
    await sm.holdPanelLocation('b', agentDir);
    expect(sm.watchSubCount()).toBe(2); // the shared home and the shared agent directory
    await sm.disconnect('a');
    expect(sm.watchSubCount()).toBe(2);
    await sm.disconnect('b');
    expect(sm.watchSubCount()).toBe(0);
  });
});

describe('SessionManager activity tracker (idle aging-out)', () => {
  it('open() seeds the activity clock with the injected now()', async () => {
    let t = 1000;
    const { sm } = setupClock(() => t);
    await sm.open('a');
    expect(sm.activityOf('a')).toBe(1000);
  });

  it('touch() refreshes the activity clock to the current now()', async () => {
    let t = 1000;
    const { sm } = setupClock(() => t);
    await sm.open('a');
    t = 5000;
    sm.touch('a');
    expect(sm.activityOf('a')).toBe(5000);
  });

  it('activityOf() is undefined for an unknown session', () => {
    const { sm } = setupClock(() => 0);
    expect(sm.activityOf('nope')).toBeUndefined();
  });

  it('statusOf() returns the provider status, undefined when no session', async () => {
    const { sm } = setupClock(() => 0);
    expect(sm.statusOf('a')).toBeUndefined();
    await sm.open('a');
    expect(sm.statusOf('a')?.state).toBe('connected');
  });

  it('close() drops the activity entry', async () => {
    const { sm } = setupClock(() => 1000);
    await sm.activate('a');
    await sm.close('a');
    expect(sm.activityOf('a')).toBeUndefined();
  });

  it('close(detail) forwards a final disconnected status carrying the cue', async () => {
    const { sm, statusEvents } = setupClock(() => 1000);
    await sm.open('a');
    await sm.close('a', 'idle — aged out');
    const last = statusEvents.filter((e) => e.projectId === 'a').at(-1);
    expect(last?.status.state).toBe('disconnected');
    expect(last?.status.detail).toBe('idle — aged out');
  });
});

describe('SessionManager eviction lifecycle (D2 / FR5)', () => {
  it('onEviction fires before reconnect builds a new provider (D2 regression)', async () => {
    // The IPC layer subscribes to eviction to dispose its stale terminal forwarders.
    // This test asserts that:
    //   1. The eviction listener fires with the correct projectId on reconnect.
    //   2. It fires BEFORE the new provider is created (so the IPC layer can
    //      dispose stale subscriptions before the new manager tries to wire).
    const { sm, createdAll } = setup();
    await sm.activate('a');

    const evictionEvents: string[] = [];
    const off = sm.onEviction((pid) => evictionEvents.push(pid));

    await sm.reconnect('a');

    expect(evictionEvents).toEqual(['a']);
    // A second provider was created after the eviction.
    expect(createdAll.length).toBe(2);
    off();
  });

  it('onEviction fires on close()', async () => {
    const { sm } = setup();
    await sm.activate('a');
    const evictions: string[] = [];
    const off = sm.onEviction((pid) => evictions.push(pid));
    await sm.close('a');
    expect(evictions).toEqual(['a']);
    off();
  });

  it('onEviction fires on failed-connect eviction', async () => {
    let first = true;
    const { sm } = setup((p) => {
      if (first) {
        first = false;
        p.failNextConnect = new Error('boom');
      }
    });
    const evictions: string[] = [];
    const off = sm.onEviction((pid) => evictions.push(pid));
    await expect(sm.activate('a')).rejects.toThrow('boom');
    expect(evictions).toEqual(['a']);
    off();
  });

  it('onEviction NOT fired on plain disconnect() (provider kept in map)', async () => {
    // disconnect() keeps the provider alive in the session map; no eviction.
    const { sm } = setup();
    await sm.activate('a');
    const evictions: string[] = [];
    const off = sm.onEviction((pid) => evictions.push(pid));
    await sm.disconnect('a');
    expect(evictions).toEqual([]); // no eviction on disconnect-in-place
    off();
  });

  it('onEviction unsubscribe stops future notifications', async () => {
    const { sm } = setup();
    await sm.activate('a');
    const evictions: string[] = [];
    const off = sm.onEviction((pid) => evictions.push(pid));
    off(); // unsubscribe before reconnect
    await sm.reconnect('a');
    expect(evictions).toHaveLength(0);
  });

  it('IPC cache disposal pattern: stale disposer replaced by new one after reconnect', async () => {
    // Simulates what the IPC layer does: subscribe to eviction to dispose the
    // stale terminal forwarder, and wire a new one on the next terminal open.
    const { sm, createdAll } = setup();
    await sm.activate('a');

    // Simulate the IPC layer's disposer map.
    const fakeDisposers = new Map<string, () => void>();
    const disposeCalled: string[] = [];

    // Wire a fake "old" disposer as if a terminal open had wired it.
    fakeDisposers.set('a', () => disposeCalled.push('old-a'));

    // Subscribe to eviction — mirrors what registerIpc does.
    sm.onEviction((pid) => {
      const stale = fakeDisposers.get(pid);
      if (stale) {
        stale();
        fakeDisposers.delete(pid);
      }
    });

    await sm.reconnect('a');

    // The stale disposer was called on eviction.
    expect(disposeCalled).toContain('old-a');
    // The IPC entry was removed (the new provider can wire a fresh one).
    expect(fakeDisposers.has('a')).toBe(false);

    // New provider exists and is fresh.
    expect(createdAll.length).toBe(2);
  });

  describe('soft-disconnect bookkeeping (UT17 repair)', () => {
    const localSetup = () => {
      const registry = new ProviderRegistry();
      let provider!: LocalProvider;
      registry.register('local', ({ projectId }) => (provider = new LocalProvider(projectId, tmpdir())));
      const pushed: string[] = [];
      const sm = new SessionManager(registry, {
        loadSpec: () => ({ kind: 'local', rootPath: tmpdir() }),
        persistActive: vi.fn(),
        onStatus: (_p, st) => pushed.push(st.state),
      });
      return { sm, pushed, provider: () => provider };
    };

    it('closeAll forgets soft-disconnected sessions: a later session for the project is not reported disconnected', async () => {
      const { sm, pushed } = localSetup();
      await sm.activate('a');
      await sm.disconnect('a');
      await sm.closeAll();
      expect(sm.statusOf('a')).toBeUndefined();
      await sm.activate('a');
      expect(pushed.at(-1)).toBe('connected');
      expect(sm.statusOf('a')?.state).toBe('connected');
      await sm.closeAll();
    });

    it('a reconnect whose connect() throws keeps the session disconnected, as the renderer was last told', async () => {
      const { sm, pushed, provider } = localSetup();
      await sm.activate('a');
      await sm.disconnect('a');
      vi.spyOn(provider(), 'connect').mockRejectedValueOnce(new Error('boom'));
      await expect(sm.open('a')).rejects.toThrow('boom');
      expect(pushed.at(-1)).toBe('disconnected');
      expect(sm.statusOf('a')?.state).toBe('disconnected');
      // A retry still finds the soft state and brings the session back.
      await sm.open('a');
      expect(pushed.at(-1)).toBe('connected');
      expect(sm.statusOf('a')?.state).toBe('connected');
      await sm.closeAll();
    });

    /** A remote-shaped provider whose status is the real ConnectionMachine (legal edges only, like RemoteProvider). */
    class MachineRemote extends FakeProvider {
      readonly machine = new ConnectionMachine('r', 'disconnected');
      connectCalls = 0;
      constructor(projectId: string) {
        super(projectId, 'remote');
      }
      override async connect(): Promise<void> {
        this.connectCalls += 1;
        this.machine.toConnecting();
        this.machine.toConnected();
      }
      override async disconnect(): Promise<void> {
        this.machine.toDisconnected();
      }
      override status() {
        return this.machine.current();
      }
      override onStatusChange(handler: Parameters<FakeProvider['onStatusChange']>[0]) {
        return this.machine.subscribe(handler);
      }
    }

    it('a remote session dropped into reconnecting is not soft-disconnected (its machine owns the status)', async () => {
      const registry = new ProviderRegistry();
      let remote!: MachineRemote;
      registry.register('remote', ({ projectId }) => (remote = new MachineRemote(projectId)));
      const pushed: string[] = [];
      const sm = new SessionManager(registry, {
        loadSpec: () => ({ kind: 'remote', host: 'h', user: 'u', remotePath: '/r' }) as never,
        persistActive: vi.fn(),
        onStatus: (_p, st) => pushed.push(st.state),
      });
      await sm.activate('r');
      remote.machine.toReconnecting(); // connected -> reconnecting is legal; reconnecting -> disconnected is not
      pushed.length = 0;
      await sm.disconnect('r');
      expect(remote.status().state).toBe('reconnecting');
      expect(pushed).not.toContain('disconnected');
      expect(sm.statusOf('r')?.state).toBe('reconnecting');
      const calls = remote.connectCalls;
      await sm.open('r');
      expect(remote.connectCalls).toBe(calls); // never revived by connect() on the old session
      await sm.closeAll();
    });
  });
});
