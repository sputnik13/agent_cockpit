// @vitest-environment jsdom
/**
 * The feed of presences on other hosts: main's `evt:scope-status` and `scopes:statuses` write the ONE presence
 * store under the presence's own scope id, and a presence's own edges retire and re-acquire only its own terminals.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScopeStatusEvent } from '@shared/windows';
import { terminalScopeId } from '@shared/hostProject/scope';
import { usePresenceStore } from '../providerClient/sessionStore';
import { applyScopeStatus, evictProjectScopes, initScopeStatusSync, otherHostScopesOf } from './scopeStatusStore';
import { useTerminalEpochStore } from '../terminal/terminalEpochStore';
import { useTerminalsStore } from '../terminal/terminalsStore';
import { useMuxTopologyStore } from '../terminal/muxTopologyStore';

const SCOPE = terminalScopeId('p1', 'h2', 'local') as string;
const OTHER = terminalScopeId('p1', 'h3', 'local') as string;
const ev = (state: ScopeStatusEvent['status']['state'], scopeId = SCOPE, since = `t-${state}`): ScopeStatusEvent => ({
  scopeId,
  projectId: 'p1',
  hostId: 'h2',
  status: { state, since } as ScopeStatusEvent['status'],
});
const stateOf = (scopeId: string): string | undefined => usePresenceStore.getState().statuses[scopeId]?.state;

let push: ((e: ScopeStatusEvent) => void) | null = null;
let snapshot: () => Promise<ScopeStatusEvent[]> = async () => [];

beforeEach(() => {
  usePresenceStore.setState({ statuses: {} });
  push = null;
  snapshot = async () => [];
  (window as unknown as { api: unknown }).api = {
    scopes: {
      onStatus: (h: (e: ScopeStatusEvent) => void) => {
        push = h;
        return () => (push = null);
      },
      statuses: () => snapshot(),
    },
  };
});

describe('the feed of presences on other hosts', () => {
  it('is a no-op without the bridge (an older preload)', () => {
    (window as unknown as { api: unknown }).api = {};
    expect(() => initScopeStatusSync()()).not.toThrow();
  });

  it('a push wins over the one-shot read that answers after it', async () => {
    let answer!: (v: ScopeStatusEvent[]) => void;
    snapshot = () => new Promise((r) => (answer = r));
    const off = initScopeStatusSync();
    push!(ev('connected'));
    answer([ev('disconnected')]);
    await Promise.resolve();
    await Promise.resolve();
    expect(stateOf(SCOPE)).toBe('connected');
    off();
  });

  it('never writes a project folder presence (a plain project id is the other feed’s) and runs no teardown for it', () => {
    const retire = vi.spyOn(useTerminalEpochStore.getState(), 'retire');
    usePresenceStore.setState({ statuses: { p1: { state: 'connected', since: 'home' } as never } });
    initScopeStatusSync();
    push!(ev('failed', 'p1'));
    expect(usePresenceStore.getState().statuses).toEqual({ p1: { state: 'connected', since: 'home' } });
    expect(retire).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('writes the one presence store under the presence’s own scope id, leaving every other presence as it was', () => {
    const home = { state: 'connected', since: 'home' } as never;
    const other = { state: 'connected', since: 'h3' } as never;
    usePresenceStore.setState({ statuses: { p1: home, [OTHER]: other, p2: home } });
    applyScopeStatus(ev('disconnected'));
    const statuses = usePresenceStore.getState().statuses;
    expect(statuses[SCOPE]?.state).toBe('disconnected');
    // The same objects: nothing else was rewritten.
    expect(statuses.p1).toBe(home);
    expect(statuses[OTHER]).toBe(other);
    expect(statuses.p2).toBe(home);
  });

  it('a drop retires the presence’s terminals and lists; the next connect re-acquires; the project folder’s and another host’s are untouched', () => {
    const retire = vi.spyOn(useTerminalEpochStore.getState(), 'retire');
    const reconnected = vi.spyOn(useTerminalEpochStore.getState(), 'reconnected');
    const termClear = vi.spyOn(useTerminalsStore.getState(), 'clearForDisconnect');
    const muxClear = vi.spyOn(useMuxTopologyStore.getState(), 'clearForDisconnect');
    initScopeStatusSync();
    push!(ev('connected'));
    expect(reconnected).toHaveBeenCalledWith(SCOPE);
    push!(ev('connected', SCOPE, 'again'));
    // Same state, new `since`: no edge, nothing re-acquired.
    expect(reconnected).toHaveBeenCalledTimes(1);
    push!(ev('failed'));
    expect(retire).toHaveBeenCalledWith(SCOPE);
    expect(termClear).toHaveBeenCalledWith(SCOPE);
    expect(muxClear).toHaveBeenCalledWith(SCOPE);
    for (const spy of [retire, termClear, muxClear, reconnected]) {
      expect(spy).not.toHaveBeenCalledWith('p1');
      expect(spy).not.toHaveBeenCalledWith(OTHER);
    }
    vi.restoreAllMocks();
  });

  it('a removed project’s presences on other hosts leave the store; its own entry and other projects’ stay', () => {
    const P2 = terminalScopeId('p2', 'h2', 'local') as string;
    const up = { state: 'connected', since: 'x' } as never;
    usePresenceStore.setState({ statuses: { p1: up, [SCOPE]: up, [OTHER]: up, [P2]: up } });
    expect(otherHostScopesOf('p1').sort()).toEqual([SCOPE, OTHER].sort());
    evictProjectScopes('p1');
    expect(Object.keys(usePresenceStore.getState().statuses).sort()).toEqual(['p1', P2].sort());
  });
});
