/** UT2/UT3 (store half): free order, persistence under its own key, and pruning only against authoritative lists. */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  composeStrip,
  loadTabsSlice,
  tabKeyId,
  tabsStorageKey,
  useWorkspaceTabsStore,
  type TabKey,
} from './workspaceTabsStore';

const t = (id: string, epoch = 'e1'): TabKey => ({ kind: 'terminal', backend: 'control', epoch, id });
const a = (id: string): TabKey => ({ kind: 'agent', id });
const ids = (ks: TabKey[]): string[] => ks.map(tabKeyId);

// This setup has no usable localStorage, so install a Map-backed fake (as focusMemory.test.ts does).
beforeEach(() => {
  const store = new Map<string, string>();
  (globalThis as unknown as { localStorage: Storage }).localStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  } as unknown as Storage;
  useWorkspaceTabsStore.setState({ byProject: {} });
});

describe('composeStrip ownership', () => {
  it('prunes a stale id owned by an authoritative source even while another source is not', () => {
    const term = (ids: string[], authoritative: boolean) => ({
      keys: ids.map((id) => ({ kind: 'terminal' as const, backend: 'control' as const, epoch: 'e', id })),
      authoritative,
      owns: (id: string) => id.startsWith('term:'),
    });
    const agents = { keys: [], authoritative: false, owns: (id: string) => id.startsWith('agent:') };
    const r = composeStrip(['term:control:old:@1', 'agent:a1', 'term:control:e:@1'], [term(['@1'], true), agents]);
    expect(r.order).toEqual(['agent:a1', 'term:control:e:@1']);
  });
});

describe('composeStrip', () => {
  it('follows the saved order across types and appends unknown tabs at the end', () => {
    const saved = [tabKeyId(a('x')), tabKeyId(t('@1')), tabKeyId(a('y'))];
    const r = composeStrip(saved, [
      { keys: [t('@1'), t('@2')], authoritative: true },
      { keys: [a('x'), a('y')], authoritative: true },
    ]);
    expect(ids(r.strip)).toEqual([tabKeyId(a('x')), tabKeyId(t('@1')), tabKeyId(a('y')), tabKeyId(t('@2'))]);
  });

  it('drops a saved key only when every source is authoritative and it is gone', () => {
    const saved = [tabKeyId(t('@1')), tabKeyId(a('x'))];
    const gone = composeStrip(saved, [
      { keys: [t('@1')], authoritative: true },
      { keys: [], authoritative: true },
    ]);
    expect(gone.order).toEqual([tabKeyId(t('@1'))]);
  });

  it('keeps every saved key while any source is loading, disconnected or in error', () => {
    const saved = [tabKeyId(t('@1')), tabKeyId(a('x'))];
    const r = composeStrip(saved, [
      { keys: [], authoritative: false },
      { keys: [], authoritative: true },
    ]);
    expect(r.order).toEqual(saved);
    expect(r.strip).toEqual([]);
  });

  it('never lets one backend list remove an agent tab it does not own (UT3)', () => {
    const saved = [tabKeyId(a('x')), tabKeyId(t('@1'))];
    const r = composeStrip(saved, [
      { keys: [], authoritative: true }, // terminal window closed
      { keys: [a('x')], authoritative: true },
    ]);
    expect(ids(r.strip)).toEqual([tabKeyId(a('x'))]);
  });

  it('treats a tab with a new session epoch as a different tab', () => {
    const saved = [tabKeyId(t('@1', 'old'))];
    const r = composeStrip(saved, [{ keys: [t('@1', 'new')], authoritative: true }]);
    expect(ids(r.strip)).toEqual([tabKeyId(t('@1', 'new'))]);
  });
});

describe('useWorkspaceTabsStore', () => {
  it('persists order under its own key and restores it after a reset of the in-memory store (UT2)', () => {
    const s = useWorkspaceTabsStore.getState();
    s.setOrder('p1', ['b', 'a']);
    s.setActive('p1', 'a');
    expect(JSON.parse(localStorage.getItem(tabsStorageKey('p1'))!)).toEqual({ order: ['b', 'a'], active: 'a' });
    expect(tabsStorageKey('p1')).not.toMatch(/layout/);
    useWorkspaceTabsStore.setState({ byProject: {} });
    useWorkspaceTabsStore.getState().move('p1', 'a', 0);
    expect(useWorkspaceTabsStore.getState().byProject.p1).toEqual({ order: ['a', 'b'], active: 'a' });
  });

  it('keeps projects separate and evict forgets one', () => {
    const s = useWorkspaceTabsStore.getState();
    s.setOrder('p1', ['a']);
    s.setOrder('p2', ['b']);
    s.evict('p1');
    expect(localStorage.getItem(tabsStorageKey('p1'))).toBeNull();
    expect(useWorkspaceTabsStore.getState().byProject.p2?.order).toEqual(['b']);
  });

  it('ignores a corrupt saved value', () => {
    localStorage.setItem(tabsStorageKey('p1'), '{not json');
    useWorkspaceTabsStore.getState().setActive('p1', 'x');
    expect(useWorkspaceTabsStore.getState().byProject.p1).toEqual({ order: [], active: 'x' });
  });
});

describe('control-mode relaunch: saved order survives keys appearing under the real session id', () => {
  it('keeps the saved order when the epoch-less keys of the cold start give way to the `$0` ones', () => {
    const saved = [ids([t('@2', '$0')])[0]!, ids([t('@1', '$0')])[0]!];
    const owns = (id: string): boolean => id.startsWith('term:');
    // Cold start: attach not read yet (session id unknown -> empty epoch), not authoritative.
    const cold = composeStrip(saved, [{ keys: [t('@1', ''), t('@2', '')], authoritative: false, owns }]);
    expect(cold.order.slice(0, 2)).toEqual(saved); // nothing pruned while not authoritative
    // Persisted by the strip as it stands (another source may already be authoritative).
    const persisted = cold.order;
    // The control session initialized: the real session id, authoritative.
    const warm = composeStrip(persisted, [{ keys: [t('@1', '$0'), t('@2', '$0')], authoritative: true, owns }]);
    expect(warm.order).toEqual(saved);
    expect(ids(warm.strip)).toEqual(saved);
  });
});

describe('replaceKey (a pending agent tab took over by its host)', () => {
  it('swaps the key in the order and the active tab, and persists it', () => {
    const st = useWorkspaceTabsStore.getState();
    st.setOrder('p', ['term:control:e1:@1', 'agent:pending-1', 'agent:a1']);
    st.setActive('p', 'agent:pending-1');
    st.replaceKey('p', 'agent:pending-1', 'agent:a9');
    const slice = useWorkspaceTabsStore.getState().byProject.p!;
    expect(slice.order).toEqual(['term:control:e1:@1', 'agent:a9', 'agent:a1']);
    expect(slice.active).toBe('agent:a9');
    expect(JSON.parse(localStorage.getItem(tabsStorageKey('p'))!)).toEqual(slice);
  });

  it('leaves another active tab alone and ignores an unknown key', () => {
    const st = useWorkspaceTabsStore.getState();
    st.setOrder('p', ['agent:pending-1', 'agent:a1']);
    st.setActive('p', 'agent:a1');
    st.replaceKey('p', 'agent:pending-1', 'agent:a9');
    expect(useWorkspaceTabsStore.getState().byProject.p!.active).toBe('agent:a1');
    const before = useWorkspaceTabsStore.getState().byProject.p;
    st.replaceKey('p', 'agent:nope', 'agent:x');
    expect(useWorkspaceTabsStore.getState().byProject.p).toBe(before);
  });
});

describe('pending agent keys are never persisted', () => {
  it('prunes a stale persisted pending key (and a pending active) on load', () => {
    localStorage.setItem(
      tabsStorageKey('p'),
      JSON.stringify({ order: ['term:control:e1:@1', 'agent:pending-1', 'agent:a1'], active: 'agent:pending-1' }),
    );
    const slice = loadTabsSlice('p');
    expect(slice.order).toEqual(['term:control:e1:@1', 'agent:a1']);
    expect(slice.active).toBeNull();
  });
});
