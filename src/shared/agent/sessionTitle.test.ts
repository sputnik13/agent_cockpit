/**
 * The one session title rule, over the fixture the remote helper's `agent-rename` replays too
 * (`remote-helper/agent_rename_test.go`): a title cleaned here is what a remote host stores.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SESSION_TITLE_LIMIT, checkSessionTitle, cleanSessionTitle } from './sessionTitle';

interface TitleCase {
  name: string;
  input?: string;
  parts?: Array<[string, number]>;
  title?: string;
  same?: boolean;
  refused?: 'empty' | 'too-long';
}

const fixture = JSON.parse(readFileSync(join(process.cwd(), 'src/shared/agent/fixtures/session-title.json'), 'utf8')) as {
  limit: number;
  cases: TitleCase[];
};
const inputOf = (c: TitleCase): string => c.input ?? (c.parts ?? []).map(([t, n]) => t.repeat(n)).join('');

describe('session title (shared fixture)', () => {
  it('has the limit the fixture states', () => {
    expect(SESSION_TITLE_LIMIT).toBe(fixture.limit);
  });

  for (const c of fixture.cases) {
    it(c.name, () => {
      const input = inputOf(c);
      const checked = checkSessionTitle(input);
      if (c.refused) {
        expect(checked).toMatchObject({ refused: c.refused });
        return;
      }
      const want = c.same ? input : c.title!;
      expect(checked).toEqual({ title: want });
      // A cleaned title is cleaned again to itself: what the helper is sent, it stores unchanged.
      expect(cleanSessionTitle(want)).toBe(want);
    });
  }

  it('a lone surrogate (no valid UTF-8 exists for it) becomes a space', () => {
    expect(cleanSessionTitle(`a${String.fromCharCode(0xd800)}b${String.fromCharCode(0xdfff)}`)).toBe('a b');
    // A pair is kept whole.
    expect(cleanSessionTitle(String.fromCodePoint(0x1f680))).toBe(String.fromCodePoint(0x1f680));
  });

  it('says why a title is refused', () => {
    expect(checkSessionTitle(' ')).toEqual({ refused: 'empty', text: 'Give the session a name' });
    expect(checkSessionTitle('x'.repeat(SESSION_TITLE_LIMIT + 1))).toEqual({
      refused: 'too-long',
      text: `A session name is at most ${SESSION_TITLE_LIMIT} characters`,
    });
  });
});
