import { describe, expect, it, vi } from 'vitest';
import type { DirEntry } from '@shared/providers/types';
import { walkTree } from './treeWalk';

const d = (path: string): DirEntry => ({ name: path.split('/').pop()!, path, isDir: true });
const f = (path: string): DirEntry => ({ name: path.split('/').pop()!, path, isDir: false });

describe('walkTree', () => {
  const TREE: Record<string, DirEntry[]> = {
    '': [d('a'), d('skip'), f('top.txt')],
    a: [d('a/b'), f('a/one.ts')],
    'a/b': [f('a/b/two.ts')],
    skip: [f('skip/hidden.ts')],
  };
  const list = (dir: string): Promise<DirEntry[]> => Promise.resolve(TREE[dir] ?? []);
  const skip = (e: DirEntry): boolean => e.name === 'skip';

  it('lists every folder below the base, not entering skipped names', async () => {
    const listDir = vi.fn(list);
    const walk = await walkTree(listDir, { skip, cancelled: () => false });
    expect(walk.files.map((e) => e.path).sort()).toEqual(['a/b/two.ts', 'a/one.ts', 'top.txt']);
    expect(walk.dirs.map((e) => e.path).sort()).toEqual(['a', 'a/b']);
    expect(listDir.mock.calls.map((c) => c[0]).sort()).toEqual(['', 'a', 'a/b']);
    expect(walk).toMatchObject({ done: true, truncated: false });
    expect(walk.finishedAt).toBeInstanceOf(Date);
  });

  it('stops at the folder cap and says it was cut short', async () => {
    const walk = await walkTree(list, { skip, cancelled: () => false, cap: 2 });
    expect(walk.truncated).toBe(true);
    expect(walk.files.map((e) => e.path)).not.toContain('a/b/two.ts');
  });

  it('a folder that cannot be listed is left out; the walk goes on', async () => {
    const walk = await walkTree((dir) => (dir === 'a/b' ? Promise.reject(new Error('EACCES')) : list(dir)), {
      skip,
      cancelled: () => false,
    });
    expect(walk.files.map((e) => e.path).sort()).toEqual(['a/one.ts', 'top.txt']);
    expect(walk.done).toBe(true);
  });

  it('stops listing once cancelled', async () => {
    let cancelled = false;
    const listDir = vi.fn(async (dir: string) => {
      cancelled = true;
      return list(dir);
    });
    await walkTree(listDir, { skip, cancelled: () => cancelled });
    expect(listDir).toHaveBeenCalledTimes(1);
  });
});

describe('walkTree concurrency', () => {
  it('keeps more than one and at most six listings in flight', async () => {
    // A wide tree: the top level holds 20 folders, each holding 3 more.
    const tree: Record<string, DirEntry[]> = { '': [] };
    for (let i = 0; i < 20; i += 1) {
      tree[''].push(d(`d${i}`));
      tree[`d${i}`] = [d(`d${i}/a`), d(`d${i}/b`), d(`d${i}/c`)];
    }
    let inFlight = 0;
    let maxInFlight = 0;
    const listDir = async (dir: string): Promise<DirEntry[]> => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight -= 1;
      return tree[dir] ?? [];
    };
    const walk = await walkTree(listDir, { skip: () => false, cancelled: () => false });
    expect(walk.dirs).toHaveLength(80);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(6);
    expect(inFlight).toBe(0);
  });

  it('finishes only after every listing in flight has settled', async () => {
    const releases: Array<() => void> = [];
    const listDir = (dir: string): Promise<DirEntry[]> =>
      new Promise((r) => releases.push(() => r(dir === '' ? [d('a'), d('b')] : [])));
    let finished = false;
    const done = walkTree(listDir, { skip: () => false, cancelled: () => false }).then((w) => {
      finished = true;
      return w;
    });
    await Promise.resolve();
    releases.shift()!();
    await new Promise((r) => setTimeout(r, 0));
    // The two folders found are listed together.
    expect(releases).toHaveLength(2);
    releases.shift()!();
    await new Promise((r) => setTimeout(r, 0));
    expect(finished).toBe(false);
    releases.shift()!();
    const walk = await done;
    expect(walk.dirs.map((e) => e.path)).toEqual(['a', 'b']);
  });
});
