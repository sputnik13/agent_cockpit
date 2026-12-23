// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_RECENT_COMMANDS,
  loadRecent,
  pushRecent,
  recentStorageKey,
  selectRecent,
  useRunHistoryStore,
} from './runHistoryStore';

// This setup has no usable localStorage, so install a Map-backed fake (as workspaceTabsStore.test.ts does).
function installFakeStorage(): void {
  const store = new Map<string, string>();
  (globalThis as unknown as { localStorage: Storage }).localStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  } as unknown as Storage;
}

beforeEach(() => {
  installFakeStorage();
  useRunHistoryStore.setState({ recent: {}, activity: {} });
});

describe('recent commands', () => {
  it('puts the newest first, without duplicates, capped', () => {
    expect(pushRecent(['b', 'a'], 'a')).toEqual(['a', 'b']);
    const many = Array.from({ length: MAX_RECENT_COMMANDS }, (_, i) => `c${i}`);
    expect(pushRecent(many, 'new')).toHaveLength(MAX_RECENT_COMMANDS);
    expect(pushRecent(many, 'new')[0]).toBe('new');
  });

  it('saves a run under its own key, per project, and reads it back', () => {
    useRunHistoryStore.getState().recordRun('p1', 'npm test', 1000);
    useRunHistoryStore.getState().recordRun('p1', 'npm run build', 2000);
    expect(JSON.parse(localStorage.getItem(recentStorageKey('p1'))!)).toEqual(['npm run build', 'npm test']);
    expect(localStorage.getItem(recentStorageKey('p2'))).toBeNull();
    expect(loadRecent('p1')).toEqual(['npm run build', 'npm test']);
  });

  it('reads anything that is not a list of commands as empty', () => {
    localStorage.setItem(recentStorageKey('p1'), '{"not":"a list"}');
    expect(loadRecent('p1')).toEqual([]);
    localStorage.setItem(recentStorageKey('p1'), 'not json');
    expect(loadRecent('p1')).toEqual([]);
    localStorage.setItem(recentStorageKey('p1'), JSON.stringify(['ok', 3, '', '  ']));
    expect(loadRecent('p1')).toEqual(['ok']);
  });

  it('reads a saved list into the store once, and gives a stable empty list before that', () => {
    localStorage.setItem(recentStorageKey('p3'), JSON.stringify(['make']));
    const before = useRunHistoryStore.getState();
    expect(selectRecent('p3')(before)).toBe(selectRecent('p4')(before));
    expect(selectRecent('p3')(before)).toEqual([]);
    useRunHistoryStore.getState().ensureRecent('p3');
    expect(selectRecent('p3')(useRunHistoryStore.getState())).toEqual(['make']);
    localStorage.setItem(recentStorageKey('p3'), JSON.stringify(['other']));
    useRunHistoryStore.getState().ensureRecent('p3');
    expect(selectRecent('p3')(useRunHistoryStore.getState())).toEqual(['make']);
    expect(selectRecent(null)(useRunHistoryStore.getState())).toEqual([]);
  });

  it('clears and evicts, removing the saved key', () => {
    useRunHistoryStore.getState().recordRun('p1', 'npm test', 1000);
    useRunHistoryStore.getState().clearRecent('p1');
    expect(localStorage.getItem(recentStorageKey('p1'))).toBeNull();
    useRunHistoryStore.getState().recordRun('p1', 'npm test', 1000);
    useRunHistoryStore.getState().evict('p1');
    expect(localStorage.getItem(recentStorageKey('p1'))).toBeNull();
    expect(useRunHistoryStore.getState().activity['p1']).toBeUndefined();
  });
});

describe('activity', () => {
  it('records the last run and a Stop after it; a Stop with no run records nothing', () => {
    useRunHistoryStore.getState().recordStop('p1', 500);
    expect(useRunHistoryStore.getState().activity['p1']).toBeUndefined();
    useRunHistoryStore.getState().recordRun('p1', 'npm test', 1000);
    useRunHistoryStore.getState().recordStop('p1', 3000);
    expect(useRunHistoryStore.getState().activity['p1']).toEqual({ command: 'npm test', ranAt: 1000, stoppedAt: 3000 });
    useRunHistoryStore.getState().recordRun('p1', 'npm test', 4000);
    expect(useRunHistoryStore.getState().activity['p1']?.stoppedAt).toBeNull();
  });
});
