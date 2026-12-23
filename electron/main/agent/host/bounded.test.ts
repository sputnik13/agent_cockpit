import { describe, expect, it } from 'vitest';
import { DropCounter, setCapped } from './bounded';

describe('bounded bookkeeping', () => {
  it('caps a map and reports each dropped type once with a total', () => {
    const map = new Map<number, number>();
    for (let i = 0; i < 10; i += 1) setCapped(map, i, i, 3);
    expect([...map.keys()]).toEqual([7, 8, 9]);
    const lines: string[] = [];
    const drops = new DropCounter((l) => lines.push(l));
    drops.add('a');
    drops.add('a');
    drops.report();
    expect(lines).toEqual(['dropping a', 'dropped a=2']);
  });
});
