/**
 * History recall and reverse search (./history.ts), and the kill ring (./killRing.ts): pure state.
 */
import { describe, expect, it } from 'vitest';
import {
  NOT_BROWSING,
  historyDown,
  historyUp,
  matchCount,
  matchRange,
  openSearch,
  searchNewer,
  searchOlder,
  searchQuery,
  searchText,
} from './history';
import { KILL_RING_SIZE, KillRing } from './killRing';

const ENTRIES = ['newest', 'middle Fix', 'oldest fix'];

describe('recall', () => {
  it('Up walks older and sets the draft aside; Down walks back and restores it past the newest', () => {
    const one = historyUp(NOT_BROWSING, ENTRIES, 'my draft')!;
    expect(one.text).toBe('newest');
    expect(one.browse.saved).toBe('my draft');
    const two = historyUp(one.browse, ENTRIES, one.text)!;
    expect(two.text).toBe('middle Fix');
    expect(two.browse.saved).toBe('my draft');
    const back = historyDown(two.browse, ENTRIES, two.text)!;
    expect(back.text).toBe('newest');
    const home = historyDown(back.browse, ENTRIES, back.text)!;
    expect(home.text).toBe('my draft');
    expect(home.browse).toEqual(NOT_BROWSING);
  });

  it('stops at the oldest entry, and Down does nothing when not browsing', () => {
    let step = historyUp(NOT_BROWSING, ENTRIES, '')!;
    step = historyUp(step.browse, ENTRIES, step.text)!;
    step = historyUp(step.browse, ENTRIES, step.text)!;
    expect(historyUp(step.browse, ENTRIES, step.text)).toBeNull();
    expect(historyDown(NOT_BROWSING, ENTRIES, 'typed')).toBeNull();
    expect(historyUp(NOT_BROWSING, [], '')).toBeNull();
  });

  it('editing a recalled message ends the browse: it is the new draft', () => {
    const one = historyUp(NOT_BROWSING, ENTRIES, 'draft')!;
    expect(historyDown(one.browse, ENTRIES, 'newest, edited')).toBeNull();
    const again = historyUp(one.browse, ENTRIES, 'newest, edited')!;
    expect(again.text).toBe('newest');
    expect(again.browse.saved).toBe('newest, edited');
  });
});

describe('search', () => {
  it('matches by substring, ignoring case unless the query has a capital', () => {
    expect(matchRange('middle Fix', 'fix')).toEqual([7, 10]);
    expect(matchRange('oldest fix', 'Fix')).toBeNull();
    expect(matchRange('middle Fix', 'Fix')).toEqual([7, 10]);
    expect(matchRange('anything', '')).toEqual([0, 0]);
  });

  it('an empty query shows the newest entry; typing narrows; C-r older, C-s newer', () => {
    let s = openSearch(ENTRIES, 'draft');
    expect(searchText(s, ENTRIES)).toBe('newest');
    s = searchQuery(s, ENTRIES, 'fix');
    expect(searchText(s, ENTRIES)).toBe('middle Fix');
    expect(matchCount(s, ENTRIES)).toEqual({ position: 1, total: 2 });
    s = searchOlder(s, ENTRIES);
    expect(searchText(s, ENTRIES)).toBe('oldest fix');
    expect(matchCount(s, ENTRIES)).toEqual({ position: 2, total: 2 });
    s = searchNewer(s, ENTRIES);
    expect(searchText(s, ENTRIES)).toBe('middle Fix');
    expect(s.saved).toBe('draft');
  });

  it('no match keeps the last match on screen and says so', () => {
    let s = searchQuery(openSearch(ENTRIES, ''), ENTRIES, 'mid');
    s = searchQuery(s, ENTRIES, 'midx');
    expect(s.failed).toBe(true);
    expect(searchText(s, ENTRIES)).toBe('middle Fix');
    s = searchOlder(searchQuery(s, ENTRIES, 'mid'), ENTRIES);
    expect(s.failed).toBe(true);
    expect(searchText(s, ENTRIES)).toBe('middle Fix');
  });

  it('with nothing remembered there is nothing to show', () => {
    const s = openSearch([], 'draft');
    expect(searchText(s, [])).toBeNull();
    expect(searchQuery(s, [], 'a').failed).toBe(true);
  });
});

describe('kill ring', () => {
  it('consecutive kills join (forward appends, backward prepends); another key ends the run', () => {
    const ring = new KillRing();
    ring.kill('world', 'backward');
    ring.kill('hello ', 'backward');
    expect(ring.at(0)).toBe('hello world');
    ring.kill('!', 'forward');
    expect(ring.at(0)).toBe('hello world!');
    ring.breakRun();
    ring.kill('next', 'forward');
    expect(ring.at(0)).toBe('next');
    expect(ring.at(1)).toBe('hello world!');
    expect(ring.size).toBe(2);
  });

  it(`holds ${KILL_RING_SIZE} entries, the oldest leaving first, and wraps on rotation`, () => {
    const ring = new KillRing();
    for (let i = 0; i < KILL_RING_SIZE + 3; i += 1) {
      ring.kill(`k${i}`, 'forward');
      ring.breakRun();
    }
    expect(ring.size).toBe(KILL_RING_SIZE);
    expect(ring.at(0)).toBe(`k${KILL_RING_SIZE + 2}`);
    expect(ring.at(KILL_RING_SIZE)).toBe(ring.at(0));
  });

  it('a kill in another message box starts an entry of its own', () => {
    const ring = new KillRing();
    ring.kill('a', 'forward', 'box-1');
    ring.kill('b', 'forward', 'box-2');
    expect([ring.at(0), ring.at(1)]).toEqual(['b', 'a']);
  });
});
