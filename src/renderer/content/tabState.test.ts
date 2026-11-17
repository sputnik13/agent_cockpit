// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import type { ProjectInfo } from '@shared/ipc/channels';
import {
  EMPTY_TABS,
  activateTab,
  bulkCloseIds,
  closeTab,
  closeTabs,
  openTab,
  parseTabs,
  tabIdFor,
  type ContentTabsSlice,
} from './tabState';
import type { ContentSelection } from './selectionStore';

const project = {
  id: 'p',
  connection: { kind: 'local', rootPath: '/repo' },
} as unknown as ProjectInfo;

const file = (path: string, over: Partial<ContentSelection> = {}): ContentSelection => ({
  path,
  worktreePath: '',
  kind: 'file',
  ...over,
});

describe('tabIdFor (fully-qualified identity)', () => {
  it('is the same for a file however it was opened', () => {
    const fromExplorer = tabIdFor(file('src/a.ts'), project);
    const fromChanges = tabIdFor(file('src/a.ts', { kind: 'change', baseline: 'HEAD' }), project);
    const fromRootWorktree = tabIdFor(file('src/a.ts', { worktreePath: '/repo' }), project);
    const fromExternal = tabIdFor(file('/repo/src/a.ts', { kind: 'external-file' }), project);
    expect(fromExplorer).toBe('/repo/src/a.ts');
    expect(fromChanges).toBe(fromExplorer);
    expect(fromRootWorktree).toBe(fromExplorer);
    expect(fromExternal).toBe(fromExplorer);
  });

  it('distinguishes the same relative path in different worktrees', () => {
    expect(tabIdFor(file('a.ts', { worktreePath: '/wt/one' }), project)).toBe('/wt/one/a.ts');
    expect(tabIdFor(file('a.ts', { worktreePath: '/wt/two' }), project)).toBe('/wt/two/a.ts');
  });
});

describe('openTab / closeTab / activateTab', () => {
  it('adds a tab and activates it', () => {
    const s = openTab(EMPTY_TABS, '/repo/a', file('a'));
    expect(s.tabs.map((t) => t.id)).toEqual(['/repo/a']);
    expect(s.activeId).toBe('/repo/a');
  });

  it('reuses and activates an existing tab; the latest opener wins', () => {
    let s = openTab(EMPTY_TABS, '/repo/a', file('a'));
    s = openTab(s, '/repo/b', file('b'));
    const change = file('a', { kind: 'change', baseline: 'HEAD' });
    s = openTab(s, '/repo/a', change);
    expect(s.tabs.map((t) => t.id)).toEqual(['/repo/a', '/repo/b']);
    expect(s.activeId).toBe('/repo/a');
    expect(s.tabs[0]?.selection).toEqual(change);
  });

  it('closing the active tab activates the right neighbour, else the left', () => {
    let s: ContentTabsSlice = EMPTY_TABS;
    for (const id of ['a', 'b', 'c']) s = openTab(s, id, file(id));
    s = activateTab(s, 'b');
    s = closeTab(s, 'b');
    expect(s.activeId).toBe('c');
    s = closeTab(s, 'c');
    expect(s.activeId).toBe('a');
    s = closeTab(s, 'a');
    expect(s).toEqual({ tabs: [], activeId: null });
  });

  it('closing an inactive tab keeps the active one', () => {
    let s: ContentTabsSlice = EMPTY_TABS;
    for (const id of ['a', 'b']) s = openTab(s, id, file(id));
    s = closeTab(s, 'a');
    expect(s.activeId).toBe('b');
    expect(closeTab(s, 'missing')).toBe(s);
  });

  it('ignores activating an unknown tab', () => {
    const s = openTab(EMPTY_TABS, 'a', file('a'));
    expect(activateTab(s, 'zzz')).toBe(s);
  });
});

function slice(ids: string[], active: string | null): ContentTabsSlice {
  let s: ContentTabsSlice = EMPTY_TABS;
  for (const id of ids) s = openTab(s, id, file(id));
  return activeId(s, active);
}
function activeId(s: ContentTabsSlice, id: string | null): ContentTabsSlice {
  return { tabs: s.tabs, activeId: id };
}
const ids = (s: ContentTabsSlice): string[] => s.tabs.map((t) => t.id);

describe('bulkCloseIds + closeTabs (TP1)', () => {
  const abcd = (active: string | null): ContentTabsSlice => slice(['a', 'b', 'c', 'd'], active);

  it('derives others/right/left/all relative to the pivot from first, middle, last', () => {
    const s = abcd('a');
    expect([...bulkCloseIds(s, 'a', 'others')]).toEqual(['b', 'c', 'd']);
    expect([...bulkCloseIds(s, 'b', 'others')]).toEqual(['a', 'c', 'd']);
    expect([...bulkCloseIds(s, 'a', 'right')]).toEqual(['b', 'c', 'd']);
    expect([...bulkCloseIds(s, 'b', 'right')]).toEqual(['c', 'd']);
    expect([...bulkCloseIds(s, 'd', 'right')]).toEqual([]);
    expect([...bulkCloseIds(s, 'a', 'left')]).toEqual([]);
    expect([...bulkCloseIds(s, 'c', 'left')]).toEqual(['a', 'b']);
    expect([...bulkCloseIds(s, 'd', 'left')]).toEqual(['a', 'b', 'c']);
    expect([...bulkCloseIds(s, 'c', 'all')]).toEqual(['a', 'b', 'c', 'd']);
    expect([...bulkCloseIds(s, 'zzz', 'others')]).toEqual([]);
  });

  it('close others / right / left leave the expected tabs', () => {
    expect(ids(closeTabs(abcd('a'), bulkCloseIds(abcd('a'), 'b', 'others'), 'b'))).toEqual(['b']);
    expect(ids(closeTabs(abcd('a'), bulkCloseIds(abcd('a'), 'b', 'right'), 'b'))).toEqual(['a', 'b']);
    expect(ids(closeTabs(abcd('a'), bulkCloseIds(abcd('a'), 'c', 'left'), 'c'))).toEqual(['c', 'd']);
    expect(closeTabs(abcd('a'), bulkCloseIds(abcd('a'), 'a', 'all'), 'a')).toEqual(EMPTY_TABS);
  });

  it('keeps the active tab when it survives', () => {
    const s = abcd('d');
    const out = closeTabs(s, new Set(['a', 'b']), 'c');
    expect(out.activeId).toBe('d');
    expect(ids(out)).toEqual(['c', 'd']);
  });

  it('activates keepActive when the active tab is closed and keepActive survives', () => {
    // nearest-surviving fallback would pick 'c'; keepActive must win with 'd'
    const out = closeTabs(abcd('a'), new Set(['a', 'b']), 'd');
    expect(out).toMatchObject({ activeId: 'd' });
    expect(ids(out)).toEqual(['c', 'd']);
  });

  it('falls back to the right neighbour, then the left, then null', () => {
    expect(closeTabs(abcd('b'), new Set(['b', 'c'])).activeId).toBe('d');
    expect(closeTabs(abcd('c'), new Set(['c', 'd'])).activeId).toBe('b');
    // keepActive closed too: ignored, falls back
    expect(closeTabs(abcd('b'), new Set(['b', 'c']), 'c').activeId).toBe('d');
    expect(closeTabs(abcd('b'), new Set(['a', 'b', 'c', 'd']))).toEqual({ tabs: [], activeId: null });
  });

  it('ignores unknown ids (same slice reference when nothing closes)', () => {
    const s = abcd('a');
    expect(closeTabs(s, new Set(['zzz']))).toBe(s);
    const out = closeTabs(s, new Set(['zzz', 'b']));
    expect(ids(out)).toEqual(['a', 'c', 'd']);
    expect(out.activeId).toBe('a');
  });
});

describe('parseTabs (persisted shape)', () => {
  it('round-trips a valid slice', () => {
    const s = openTab(
      openTab(EMPTY_TABS, '/r/a', file('a')),
      '/r/b',
      file('b', { kind: 'change', baseline: 'HEAD', oldPath: null }),
    );
    expect(parseTabs(JSON.stringify(s))).toEqual(s);
  });

  it('drops malformed and duplicate tabs and repairs a dangling active id', () => {
    const raw = JSON.stringify({
      tabs: [
        { id: '/r/a', selection: file('a') },
        { id: '/r/a', selection: file('a') },
        { id: '/r/x', selection: { path: 1 } },
        'junk',
      ],
      activeId: '/r/gone',
    });
    expect(parseTabs(raw)).toEqual({
      tabs: [{ id: '/r/a', selection: file('a') }],
      activeId: '/r/a',
    });
  });

  it('returns null for absent or unparseable input', () => {
    expect(parseTabs(null)).toBeNull();
    expect(parseTabs('not json')).toBeNull();
    expect(parseTabs(JSON.stringify({ tabs: 'nope' }))).toBeNull();
  });
});
