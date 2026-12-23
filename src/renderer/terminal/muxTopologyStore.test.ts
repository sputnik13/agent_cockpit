import { beforeEach, describe, expect, it } from 'vitest';
import type { MuxTopologySnapshot, MuxTopologyWindow } from '@shared/providers/types';
import { muxBookkeeping, muxSliceOf, useMuxTopologyStore } from './muxTopologyStore';

function win(windowId: string, key: string): MuxTopologyWindow {
  return {
    windowId,
    activePaneId: `p-${key}`,
    zoomedPaneId: null,
    layout: null,
    panes: [
      {
        sessionId: `ps-${key}`,
        paneId: `p-${key}`,
        key,
        exited: false,
        cols: 80,
        rows: 24,
        actualCols: 80,
        actualRows: 24,
      },
    ],
  };
}

function snap(epoch: string, revision: number, windows: MuxTopologyWindow[]): MuxTopologySnapshot {
  return {
    epoch,
    revision,
    activeSessionId: 's1',
    sessions: [
      {
        sessionId: 's1',
        windowOrder: windows.map((w) => w.windowId),
        activeWindowId: windows[0]?.windowId ?? null,
        windows,
      },
    ],
  };
}

const slice = (projectId: string) => muxSliceOf(useMuxTopologyStore.getState(), projectId);

beforeEach(() => {
  useMuxTopologyStore.getState().evict('a');
  useMuxTopologyStore.getState().evict('b');
});

describe('muxTopologyStore', () => {
  it('reconciles per project: a stale revision never replaces a newer one', () => {
    const { commit } = useMuxTopologyStore.getState();
    expect(commit('a', snap('e1', 5, [win('w1', 't1'), win('w2', 't2')]))).toBe(true);
    expect(commit('a', snap('e1', 4, [win('w1', 't1')]))).toBe(false);
    expect(slice('a').snapshot.sessions[0]?.windows.map((w) => w.windowId)).toEqual(['w1', 'w2']);
    expect(slice('a').loaded).toBe(true);
  });

  it('keeps projects isolated', () => {
    const { commit } = useMuxTopologyStore.getState();
    commit('a', snap('e1', 1, [win('w1', 't1')]));
    commit('b', snap('e9', 1, [win('w7', 't7')]));
    expect(slice('a').snapshot.epoch).toBe('e1');
    expect(slice('b').snapshot.sessions[0]?.windows[0]?.windowId).toBe('w7');
    useMuxTopologyStore.getState().evict('b');
    expect(slice('b').loaded).toBe(false);
    expect(slice('a').snapshot.epoch).toBe('e1');
  });

  it('retires a replaced epoch and rejects a late snapshot from it', () => {
    const { commit } = useMuxTopologyStore.getState();
    commit('a', snap('e1', 9, [win('w1', 't1')]));
    expect(commit('a', snap('e2', 1, [win('w5', 't5')]))).toBe(true);
    expect(muxBookkeeping('a').retiredEpochs.has('e1')).toBe(true);
    expect(commit('a', snap('e1', 10, [win('w1', 't1')]))).toBe(false);
    expect(slice('a').snapshot.epoch).toBe('e2');
    // Retired epochs are per project.
    expect(muxBookkeeping('b').retiredEpochs.has('e1')).toBe(false);
  });

  it('filters sessions holding only the Run pane', () => {
    useMuxTopologyStore.getState().commit('a', snap('e1', 1, [win('w-run', 'run')]));
    expect(slice('a').snapshot.sessions).toEqual([]);
  });

  it('a disconnect keeps the model but drops authority until a same-epoch read re-proves it', () => {
    const { commit } = useMuxTopologyStore.getState();
    const s = snap('e1', 3, [win('w1', 't1')]);
    commit('a', s);
    useMuxTopologyStore.getState().clearForDisconnect('a');
    expect(slice('a')).toMatchObject({ loaded: false });
    expect(slice('a').snapshot.sessions).toHaveLength(1);
    // Unchanged content: commit reports no change but the model is authoritative again.
    expect(commit('a', { ...s, revision: 3 })).toBe(false);
    expect(slice('a').loaded).toBe(true);
  });

  it('a higher-revision poll re-proves the model after a disconnect', () => {
    const { commit } = useMuxTopologyStore.getState();
    commit('a', snap('e1', 3, [win('w1', 't1')]));
    useMuxTopologyStore.getState().clearForDisconnect('a');
    expect(slice('a').loaded).toBe(false);
    commit('a', snap('e1', 4, [win('w1', 't1')]));
    expect(slice('a').loaded).toBe(true);
  });

  it('bookkeeping survives (it is not component state) and resetAll keeps issued keys', () => {
    const book = muxBookkeeping('a');
    book.issuedKeys.add('t123');
    book.pendingKeys.add('t123');
    book.ensuringRoot = true;
    useMuxTopologyStore.getState().commit('a', snap('e1', 1, [win('w1', 't1')]));
    useMuxTopologyStore.getState().resetAll();
    expect(muxBookkeeping('a')).toMatchObject({ ensuringRoot: false });
    expect(muxBookkeeping('a').pendingKeys.size).toBe(0);
    expect(muxBookkeeping('a').issuedKeys.has('t123')).toBe(true);
    expect(slice('a').snapshot.sessions).toEqual([]);
  });
});

describe('muxTopologyStore start failure', () => {
  it('records why the topology was never read, and the first snapshot clears it', () => {
    const store = useMuxTopologyStore.getState();
    store.failLoad('pf', 'read mux artifact directory');
    expect(useMuxTopologyStore.getState().loadError.pf).toBe('read mux artifact directory');
    useMuxTopologyStore.getState().commit('pf', snap('e1', 1, [win('@1', 'k1')]));
    expect(useMuxTopologyStore.getState().loadError.pf).toBeUndefined();
  });

  it('does not record a refresh failure once a model is loaded (the model stays)', () => {
    useMuxTopologyStore.getState().commit('pg', snap('e1', 1, [win('@1', 'k1')]));
    useMuxTopologyStore.getState().failLoad('pg', 'daemon went away');
    expect(useMuxTopologyStore.getState().loadError.pg).toBeUndefined();
  });

  it('a retry, an eviction or another backend forget it', () => {
    const s = () => useMuxTopologyStore.getState();
    s().failLoad('ph', 'boom');
    s().clearLoadError('ph');
    expect(s().loadError.ph).toBeUndefined();
    s().failLoad('ph', 'boom');
    s().evict('ph');
    expect(s().loadError.ph).toBeUndefined();
    s().failLoad('ph', 'boom');
    s().resetAll();
    expect(s().loadError).toEqual({});
  });
});
