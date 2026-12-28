import { describe, expect, it } from 'vitest';
import { lcsIndexPairs } from './lcs';

const eq = (x: string, y: string): boolean => x === y;

describe('lcsIndexPairs', () => {
  it('returns strictly increasing matched index pairs', () => {
    expect(lcsIndexPairs(['a', 'b', 'c', 'd'], ['b', 'x', 'd', 'c'], eq)).toEqual([
      [1, 0],
      [3, 2],
    ]);
  });
  it('handles empty and disjoint sides', () => {
    expect(lcsIndexPairs([], ['a'], eq)).toEqual([]);
    expect(lcsIndexPairs(['a'], ['b'], eq)).toEqual([]);
  });
  it('matches through the supplied equality', () => {
    expect(lcsIndexPairs([{ t: 'a', n: 1 }], [{ t: 'a', n: 2 }], (x, y) => x.t === y.t)).toEqual([[0, 0]]);
  });
  it('is the full diagonal for identical sides', () => {
    expect(lcsIndexPairs(['a', 'b'], ['a', 'b'], eq)).toEqual([[0, 0], [1, 1]]);
  });
});
