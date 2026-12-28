import { describe, it, expect, vi } from 'vitest';
import type { AppSettings } from '@shared/settings';
import { DEFAULT_SETTINGS } from '@shared/settings';
import type { ConnectionSpec, ConnectionStatus } from './types';
import { FakeProvider } from '@shared/providers/fakeProvider';
import { ProviderRegistry } from './registry';
import { SessionManager } from './sessionManager';
import {
  AGED_OUT_DETAIL,
  sweepIdleSessions,
  startSessionReaper,
  type ReaperSessionManager,
} from './sessionReaper';

interface FakeSession {
  kind: 'local' | 'remote';
  state: ConnectionStatus['state'];
  activity: number;
}

/**
 * A fake SessionManager exposing exactly the surface the reaper reads, plus a
 * recording `close`. The clock is injected separately so threshold math is
 * deterministic.
 */
function fakeManager(sessions: Record<string, FakeSession>, active: string | null = null) {
  const closed: Array<{ id: string; detail?: string }> = [];
  const sm: ReaperSessionManager = {
    listOpen: () => Object.keys(sessions),
    activeProjectId: () => active,
    get: (id) => (sessions[id] ? { kind: sessions[id]!.kind } : undefined),
    statusOf: (id) =>
      sessions[id] ? { state: sessions[id]!.state, since: '2026-01-01T00:00:00Z' } : undefined,
    activityOf: (id) => sessions[id]?.activity,
    close: vi.fn(async (id: string, detail?: string) => {
      closed.push({ id, detail });
      delete sessions[id];
    }),
  };
  return { sm, closed, setActive: (id: string | null) => (active = id) };
}

function settings(idleMin: number): () => AppSettings {
  return () => ({ ...DEFAULT_SETTINGS, sessionIdleTimeoutMin: idleMin });
}

const NOW = 1_000_000_000_000;
const THRESHOLD_MS = 20 * 60_000;

describe('sweepIdleSessions candidate selection', () => {
  it('reaps a stale, non-active, connected REMOTE session with the aged-out cue', async () => {
    const { sm, closed } = fakeManager({
      r: { kind: 'remote', state: 'connected', activity: NOW - THRESHOLD_MS - 1 },
    });
    await sweepIdleSessions({ sessionManager: sm, loadSettings: settings(20), now: () => NOW });
    expect(closed).toEqual([{ id: 'r', detail: AGED_OUT_DETAIL }]);
  });

  it('never reaps the active session even past the threshold (FR2)', async () => {
    const { sm, closed } = fakeManager(
      { r: { kind: 'remote', state: 'connected', activity: NOW - THRESHOLD_MS * 10 } },
      'r',
    );
    await sweepIdleSessions({ sessionManager: sm, loadSettings: settings(20), now: () => NOW });
    expect(closed).toEqual([]);
  });

  it('never reaps a LOCAL session (remote-only v1)', async () => {
    const { sm, closed } = fakeManager({
      l: { kind: 'local', state: 'connected', activity: NOW - THRESHOLD_MS * 10 },
    });
    await sweepIdleSessions({ sessionManager: sm, loadSettings: settings(20), now: () => NOW });
    expect(closed).toEqual([]);
  });

  it.each(['connecting', 'reconnecting', 'failed', 'disconnected'] as const)(
    'skips a %s (non-connected) session (FR3)',
    async (state) => {
      const { sm, closed } = fakeManager({
        r: { kind: 'remote', state, activity: NOW - THRESHOLD_MS * 10 },
      });
      await sweepIdleSessions({ sessionManager: sm, loadSettings: settings(20), now: () => NOW });
      expect(closed).toEqual([]);
    },
  );

  it('does NOT reap a session that is idle but within the threshold', async () => {
    const { sm, closed } = fakeManager({
      r: { kind: 'remote', state: 'connected', activity: NOW - THRESHOLD_MS + 1 },
    });
    await sweepIdleSessions({ sessionManager: sm, loadSettings: settings(20), now: () => NOW });
    expect(closed).toEqual([]);
  });

  it('treats a session with no recorded activity (undefined) as idle since 0 (reapable)', async () => {
    const m = fakeManager({ r: { kind: 'remote', state: 'connected', activity: 0 } });
    m.sm.activityOf = () => undefined; // never touched
    await sweepIdleSessions({ sessionManager: m.sm, loadSettings: settings(20), now: () => NOW });
    expect(m.closed).toEqual([{ id: 'r', detail: AGED_OUT_DETAIL }]);
  });
});

describe('sweepIdleSessions off switch (FR5)', () => {
  it('reaps nothing when sessionIdleTimeoutMin is 0', async () => {
    const { sm, closed } = fakeManager({
      r: { kind: 'remote', state: 'connected', activity: NOW - THRESHOLD_MS * 100 },
    });
    await sweepIdleSessions({ sessionManager: sm, loadSettings: settings(0), now: () => NOW });
    expect(closed).toEqual([]);
  });
});

describe('sweepIdleSessions focus race (re-check before close)', () => {
  it('skips a session that becomes active between the scan and the close', async () => {
    const sessions: Record<string, FakeSession> = {
      r: { kind: 'remote', state: 'connected', activity: NOW - THRESHOLD_MS - 1 },
    };
    let active: string | null = null;
    const closed: string[] = [];
    const sm: ReaperSessionManager = {
      listOpen: () => Object.keys(sessions),
      // activeProjectId is read twice: once in the candidate scan, once right
      // before close(). Flip it to 'r' on the second read to model the race.
      activeProjectId: vi
        .fn<[], string | null>()
        .mockImplementationOnce(() => active)
        .mockImplementationOnce(() => 'r'),
      get: (id) => (sessions[id] ? { kind: sessions[id]!.kind } : undefined),
      statusOf: (id) => (sessions[id] ? { state: 'connected', since: '' } : undefined),
      activityOf: (id) => sessions[id]?.activity,
      close: vi.fn(async (id: string) => {
        closed.push(id);
      }),
    };
    void active;
    await sweepIdleSessions({ sessionManager: sm, loadSettings: settings(20), now: () => NOW });
    expect(closed).toEqual([]); // re-check caught the focus race
  });
});

describe('sweepIdleSessions error isolation (FR7)', () => {
  it('continues to other sessions when one close() throws', async () => {
    const sessions: Record<string, FakeSession> = {
      bad: { kind: 'remote', state: 'connected', activity: NOW - THRESHOLD_MS - 1 },
      good: { kind: 'remote', state: 'connected', activity: NOW - THRESHOLD_MS - 1 },
    };
    const closedOk: string[] = [];
    const sm: ReaperSessionManager = {
      listOpen: () => Object.keys(sessions),
      activeProjectId: () => null,
      get: (id) => (sessions[id] ? { kind: sessions[id]!.kind } : undefined),
      statusOf: () => ({ state: 'connected', since: '' }),
      activityOf: (id) => sessions[id]?.activity,
      close: vi.fn(async (id: string) => {
        if (id === 'bad') throw new Error('boom');
        closedOk.push(id);
      }),
    };
    await expect(
      sweepIdleSessions({ sessionManager: sm, loadSettings: settings(20), now: () => NOW }),
    ).resolves.toBeUndefined();
    expect(closedOk).toEqual(['good']); // the failing close did not stop the loop
  });
});

describe('startSessionReaper lifecycle (FR7)', () => {
  it('runs no sweep after stop() and leaks no interval', async () => {
    vi.useFakeTimers();
    try {
      const { sm } = fakeManager({
        r: { kind: 'remote', state: 'connected', activity: 0 },
      });
      const handle = startSessionReaper({ sessionManager: sm, loadSettings: settings(20), now: () => NOW });
      handle.stop();
      vi.advanceTimersByTime(60_000 * 5);
      expect(sm.close).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('attachments to other hosts', () => {
  it('never ages out an attachment of the active project, and ages out another project\'s idle one', async () => {
    const stale = NOW - THRESHOLD_MS * 10;
    const sessions: Record<string, FakeSession> = {
      a: { kind: 'remote', state: 'connected', activity: NOW },
      'a\0h-other': { kind: 'remote', state: 'connected', activity: stale },
      'b\0h-other': { kind: 'remote', state: 'connected', activity: stale },
    };
    const { sm, closed } = fakeManager(sessions, 'a');
    // An attachment is never in listOpen (projects only); the reaper reads every scope.
    sm.listOpen = () => ['a'];
    sm.listScopes = () => Object.keys(sessions);
    await sweepIdleSessions({ sessionManager: sm, loadSettings: settings(20), now: () => NOW });
    expect(closed).toEqual([{ id: 'b\0h-other', detail: AGED_OUT_DETAIL }]);
  });
});

/**
 * The idle clock of a project's attachments over a REAL SessionManager (REL-004): an attachment is in use whenever its
 * project is, so it shares the project's clock, and a project leaving focus starts its idle time (and its
 * attachments') at that moment. Before, an attachment's clock was only its open, so it aged out within a minute of
 * its project going to the background.
 */
describe('attachment idle clock over a real SessionManager', () => {
  const MIN = 60_000;
  const HOME_SPEC: ConnectionSpec = { kind: 'remote', user: 'me', host: 'home', port: 22, remotePath: '/srv/repo' };

  function setup() {
    let at = NOW;
    const registry = new ProviderRegistry();
    for (const kind of ['local', 'remote'] as const) registry.register(kind, ({ projectId }) => new FakeProvider(projectId, kind));
    const sm = new SessionManager(registry, {
      loadSpec: (id) => (id === 'p' || id === 'q' ? HOME_SPEC : null),
      persistActive: () => undefined,
      homeLocation: () => ({ hostId: 'h-home', root: '/srv/repo' }),
      scopeSpec: (_p, hostId, directory) =>
        hostId === 'h-other' ? { kind: 'remote', user: 'me', host: 'other', port: 22, remotePath: directory } : null,
      now: () => at,
    });
    const advance = (ms: number): void => {
      at += ms;
    };
    const sweep = () => sweepIdleSessions({ sessionManager: sm, loadSettings: settings(20), now: () => at });
    return { sm, advance, sweep };
  }

  it('an attachment of a project navigated to again, then left, survives a sweep a minute later', async () => {
    const { sm, advance, sweep } = setup();
    await sm.activate('p');
    const scope = await sm.attach('p', 'h-other', '/work/p');
    advance(60 * MIN);
    await sm.navigate('p');
    sm.touch('p'); // as nav:set does once the project is open
    await sm.activate('q');
    advance(MIN);
    await sweep();
    expect(sm.listScopes()).toEqual(['p', scope, 'q']);
  });

  it('an attachment of a project that was the active one until a minute ago survives a sweep', async () => {
    const { sm, advance, sweep } = setup();
    await sm.activate('p');
    const scope = await sm.attach('p', 'h-other', '/work/p');
    advance(60 * MIN);
    await sm.activate('q'); // p was on screen all along, untouched since its activation
    advance(MIN);
    await sweep();
    expect(sm.listScopes()).toEqual(['p', scope, 'q']);
  });

  it('the project and its attachment still age out once idle past the threshold after leaving', async () => {
    const { sm, advance, sweep } = setup();
    await sm.activate('p');
    await sm.attach('p', 'h-other', '/work/p');
    advance(60 * MIN);
    await sm.navigate('q');
    advance(20 * MIN + 1);
    await sweep();
    expect(sm.listScopes()).toEqual(['q']);
  });

  it('touching an attachment does not touch its project or another project\'s attachment', async () => {
    const { sm, advance } = setup();
    await sm.activate('p');
    const pScope = await sm.attach('p', 'h-other', '/work/p');
    const qScope = await sm.attach('q', 'h-other', '/work/q');
    const opened = sm.activityOf(qScope);
    advance(MIN);
    sm.touch(pScope);
    expect(sm.activityOf(pScope)).toBe(NOW + MIN);
    expect(sm.activityOf('p')).toBe(NOW);
    sm.touch('p');
    expect(sm.activityOf(qScope)).toBe(opened);
  });
});
