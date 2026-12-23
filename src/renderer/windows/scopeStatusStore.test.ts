// @vitest-environment jsdom
/**
 * The attachments' statuses (step 4, P4.5): main's `evt:scope-status` and `scopes:statuses` reach only this store,
 * and an attachment's own edges retire and re-acquire only its own terminals.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScopeStatusEvent } from '@shared/windows';
import { terminalScopeId } from '@shared/hostProject/scope';
import { initScopeStatusSync, offHomeScopeStatus, useScopeStatusStore } from './scopeStatusStore';
import { useTerminalEpochStore } from '../terminal/terminalEpochStore';
import { useTerminalsStore } from '../terminal/terminalsStore';
import { useMuxTopologyStore } from '../terminal/muxTopologyStore';

const SCOPE = terminalScopeId('p1', 'h2', 'local') as string;
const ev = (state: ScopeStatusEvent['status']['state'], scopeId = SCOPE, since = `t-${state}`): ScopeStatusEvent => ({
  scopeId,
  projectId: 'p1',
  hostId: 'h2',
  status: { state, since } as ScopeStatusEvent['status'],
});

let push: ((e: ScopeStatusEvent) => void) | null = null;
let snapshot: () => Promise<ScopeStatusEvent[]> = async () => [];

beforeEach(() => {
  useScopeStatusStore.setState({ byScope: {} });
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

describe('scopeStatusStore', () => {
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
    expect(offHomeScopeStatus(SCOPE)?.state).toBe('connected');
    off();
  });

  it('never records a home scope id (a project id is the session store’s)', () => {
    initScopeStatusSync();
    push!(ev('connected', 'p1'));
    expect(useScopeStatusStore.getState().byScope).toEqual({});
    expect(offHomeScopeStatus('p1')).toBeNull();
  });

  it('a drop retires the attachment’s terminals and lists; the next connect re-acquires; the home is untouched', () => {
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
    for (const spy of [retire, termClear, muxClear, reconnected]) expect(spy).not.toHaveBeenCalledWith('p1');
    vi.restoreAllMocks();
  });
});
