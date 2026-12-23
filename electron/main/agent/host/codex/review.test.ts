import { describe, expect, it } from 'vitest';
import { historyRows } from './history';
import { TURN_DIFF_PATHS, turnDiffItem } from './mapper';
import { parseReviewCommand } from './review';

describe('parseReviewCommand', () => {
  it('is null for any text that is not /review', () => {
    for (const text of ['review', '/reviewer x', 'please /review', '/rev', '']) expect(parseReviewCommand(text)).toBeNull();
  });

  it('reads the uncommitted changes by default', () => {
    for (const text of ['/review', '  /review  ', '/review Uncommitted']) {
      expect(parseReviewCommand(text)).toEqual({ target: { type: 'uncommittedChanges' } });
    }
  });

  it('takes a base branch or a commit only as one name, and anything longer as instructions', () => {
    expect(parseReviewCommand('/review base release/2.0')).toEqual({ target: { type: 'baseBranch', branch: 'release/2.0' } });
    expect(parseReviewCommand('/review COMMIT DEADBEEF')).toEqual({ target: { type: 'commit', sha: 'DEADBEEF', title: null } });
    expect(parseReviewCommand('/review base the parser changes')).toEqual({ target: { type: 'custom', instructions: 'base the parser changes' } });
    expect(parseReviewCommand('/review look at\nthe tests')).toEqual({ target: { type: 'custom', instructions: 'look at\nthe tests' } });
  });

  it('refuses a name that git would read as an option, or that names no branch or commit', () => {
    for (const name of ['-p', '--output=x', 'a..b', 'x.lock', 'a@{1}', 'trailing/', 'semi;colon']) {
      expect(parseReviewCommand(`/review base ${name}`)).toMatchObject({ error: expect.stringMatching(/Not a branch name/) });
    }
    for (const sha of ['HEAD', 'abc', 'xyz1234', '-1234']) {
      expect(parseReviewCommand(`/review commit ${sha}`)).toMatchObject({ error: expect.stringMatching(/Not a commit id/) });
    }
    expect(parseReviewCommand('/review commit')).toEqual({ error: 'Name the commit: /review commit <sha>' });
  });
});

describe('a review in a resumed thread', () => {
  it('replays the review step and its findings', () => {
    const events = historyRows([
      { type: 'enteredReviewMode', id: 'e', review: 'commit abc1234' },
      { type: 'exitedReviewMode', id: 'x', review: 'No issues found.' },
    ]);
    expect(events).toEqual([
      { type: 'item', item: { id: 'e', kind: 'tool', title: 'Code review: commit abc1234', status: 'completed' } },
      { type: 'item', item: { id: 'x', kind: 'tool', title: 'Code review finished', status: 'completed', output: 'No issues found.' } },
    ]);
  });
});

describe('turnDiffItem', () => {
  it('lists each file once and at most TURN_DIFF_PATHS of them, saying so', () => {
    const one = (i: number) => `diff --git a/f${i} b/f${i}\n--- a/f${i}\n+++ b/f${i}\n@@ -1 +1 @@\n+x`;
    const many = turnDiffItem('U', [...Array.from({ length: TURN_DIFF_PATHS + 1 }, (_, i) => one(i)), one(0)].join('\n'))!;
    expect(many.paths).toHaveLength(TURN_DIFF_PATHS);
    expect(many.meta).toMatchObject({ files: TURN_DIFF_PATHS + 1, added: TURN_DIFF_PATHS + 2 });
    expect(many.title).toBe(`Changed in this turn: ${TURN_DIFF_PATHS + 1} files (first ${TURN_DIFF_PATHS} listed), +${TURN_DIFF_PATHS + 2} -0`);
    expect(turnDiffItem('U', `${one(3)}\n${one(3)}`)!).toMatchObject({ paths: ['f3'], title: 'Changed in this turn: f3, +2 -0' });
  });
});
