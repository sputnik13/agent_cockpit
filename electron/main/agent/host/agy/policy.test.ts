// @vitest-environment node
/** The wire-free rules of an agy session: mode strictness, the watched kinds, the plan-file exclusion, one writer. */
import { describe, expect, it } from 'vitest';
import type { BrokerListing } from '../broker';
import { isOwnPlanEdit, judgeReportedMode, modeOfLevel, modeRank, watchedKinds } from './policy';
import { AGY_HELD_OTHER_ROOT, AGY_LIST_FAILED, agyStartDecision } from './singleWriter';
import { agyVersionAtLeast, isAgySessionId, parseAgyVersion } from '@shared/agent/agy';

const SID = '3f2a9c4e-5b6d-4e7f-8a9b-0c1d2e3f4a5b';
const OTHER = '9e8d7c6b-5a49-4382-a1b0-c9d8e7f6a5b4';
const DATA = '/home/u/.gemini/antigravity-cli';

describe('modes', () => {
  it('rank strict to loose; an unknown mode is the loosest', () => {
    expect(['plan', 'default', 'accept-edits', 'auto'].map(modeRank)).toEqual([0, 1, 2, 3]);
    expect(modeRank('yolo')).toBe(Number.POSITIVE_INFINITY);
  });

  it('judges a reported mode against the applied one and what is in flight', () => {
    expect(judgeReportedMode('default', 'default')).toBe('same');
    expect(judgeReportedMode('plan', 'default')).toBe('stricter');
    expect(judgeReportedMode('accept-edits', 'default')).toBe('looser');
    expect(judgeReportedMode('auto', 'accept-edits')).toBe('looser');
    expect(judgeReportedMode('yolo', 'auto')).toBe('looser');
    expect(judgeReportedMode('accept-edits', 'default', new Set(['accept-edits']))).toBe('same');
  });

  it('Skip permissions runs agy mode default', () => {
    expect(modeOfLevel('skip-permissions')).toBe('default');
    expect(modeOfLevel('plan')).toBe('plan');
  });

  it('watched kinds per level', () => {
    expect([...watchedKinds('plan')]).toEqual(['execute', 'edit', 'delete', 'move']);
    expect([...watchedKinds('default')]).toEqual(['execute', 'edit', 'delete', 'move']);
    expect([...watchedKinds('accept-edits')]).toEqual(['execute', 'delete', 'move']);
    // At Auto agy's own reviewer decides what runs un-asked: nothing proves agy's settings decided (probed, agy 1.6.4).
    expect([...watchedKinds('auto')]).toEqual([]);
    expect([...watchedKinds('skip-permissions')]).toEqual([]);
  });
});

describe('isOwnPlanEdit (AT31)', () => {
  const own = `${DATA}/brain/${SID}/implementation_plan.md`;
  it.each([
    ['own plan', [own], true],
    ['own nested', [`${DATA}/brain/${SID}/a/b.md`], true],
    ['another session', [`${DATA}/brain/${OTHER}/implementation_plan.md`], false],
    ['through ..', [`${DATA}/brain/${SID}/../${OTHER}/x.md`], false],
    ['through . inside', [`${DATA}/brain/${SID}/./x.md`], false],
    ['double slash', [`${DATA}/brain/${SID}//x.md`], false],
    ['the directory itself', [`${DATA}/brain/${SID}/`], false],
    ['agy settings', [`${DATA}/settings.json`], false],
    ['hooks', [`${DATA}/hooks/pre.sh`], false],
    ['mcp config', [`${DATA}/mcp_config.json`], false],
    ['brain prefix of the id', [`${DATA}/brain/${SID}x/plan.md`], false],
    ['relative', [`brain/${SID}/plan.md`], false],
    ['one inside, one outside', [own, '/w/a.txt'], false],
    ['no path', [], false],
  ])('%s', (_name, paths, want) => {
    expect(isOwnPlanEdit(paths as string[], DATA, SID)).toBe(want);
  });

  it('no data directory, an odd one, or a session id agy does not make: no exclusion', () => {
    expect(isOwnPlanEdit([own], null, SID)).toBe(false);
    expect(isOwnPlanEdit([own], `${DATA}/`, SID)).toBe(false);
    expect(isOwnPlanEdit([own], 'relative/dir', SID)).toBe(false);
    expect(isOwnPlanEdit([`${DATA}/brain/x/p.md`], DATA, 'x')).toBe(false);
  });
});

describe('agyStartDecision (U4)', () => {
  const b = (over: Partial<BrokerListing>): BrokerListing =>
    ({ id: 'b', harness: 'agy', projectId: 'p', root: '/w', sessionId: SID, live: true, exited: false, startedAt: '2026-01-02T00:00:00Z', ...over }) as BrokerListing;
  const want = { root: '/w', sessionId: SID };

  it('a new session launches whatever the listing', () => {
    expect(agyStartDecision(new Error('x'), { root: '/w' })).toEqual({ kind: 'launch' });
  });
  it('a resume with no listing is refused (fail closed)', () => {
    expect(agyStartDecision(new Error('timeout'), want)).toEqual({ kind: 'refuse', message: AGY_LIST_FAILED });
  });
  it('a session id agy does not make is refused', () => {
    expect(agyStartDecision([], { ...want, sessionId: '--help' }).kind).toBe('refuse');
  });
  it('attaches to the oldest live, not exited holder of the same root and session, of any project on the host', () => {
    const list = [
      b({ id: 'new', startedAt: '2026-01-03T00:00:00Z' }),
      b({ id: 'old', startedAt: '2026-01-01T00:00:00Z' }),
      b({ id: 'exited', startedAt: '2025-01-01T00:00:00Z', exited: true }),
      b({ id: 'dead', startedAt: '2025-01-01T00:00:00Z', live: false }),
      b({ id: 'pi', startedAt: '2025-01-01T00:00:00Z', harness: 'pi' as never }),
    ];
    expect(agyStartDecision(list, want)).toEqual({ kind: 'attach', id: 'old' });
    // Another project's broker on the host holds it too (its stored project is only its origin): never a second writer.
    expect(agyStartDecision([...list, b({ id: 'otherproj', startedAt: '2025-01-01T00:00:00Z', projectId: 'q' })], want)).toEqual({
      kind: 'attach',
      id: 'otherproj',
    });
    expect(agyStartDecision([b({ sessionId: OTHER })], want)).toEqual({ kind: 'launch' });
  });
  it('a holder of the session in another root is still a holder: refused, never a second writer', () => {
    // A symlinked root retargeted since, or a resume naming another directory: the session id names the conversation.
    expect(agyStartDecision([b({ id: 'otherroot', root: '/x' })], want)).toEqual({ kind: 'refuse', message: AGY_HELD_OTHER_ROOT });
    // The oldest holder decides: an older one elsewhere refuses even when a newer one runs here.
    expect(
      agyStartDecision([b({ id: 'here', startedAt: '2026-01-03T00:00:00Z' }), b({ id: 'there', root: '/x', startedAt: '2026-01-01T00:00:00Z' })], want),
    ).toEqual({ kind: 'refuse', message: AGY_HELD_OTHER_ROOT });
  });
});

describe('versions and ids', () => {
  it('compares versions; an unreadable one is not enough', () => {
    expect(agyVersionAtLeast('1.5.30')).toBe(true);
    expect(agyVersionAtLeast('agy 1.6.1')).toBe(true);
    expect(agyVersionAtLeast('1.5.29')).toBe(false);
    expect(agyVersionAtLeast('2.0.0')).toBe(true);
    expect(agyVersionAtLeast('dev')).toBe(false);
    expect(parseAgyVersion('v1.2.3')).toEqual([1, 2, 3]);
  });
  it('session ids are lowercase UUIDs only', () => {
    expect(isAgySessionId(SID)).toBe(true);
    expect(isAgySessionId(SID.toUpperCase())).toBe(false);
    expect(isAgySessionId(`${SID}/..`)).toBe(false);
  });
});
