/**
 * The editing commands (./commands.ts): logical lines, the two word rules (`C-w` to whitespace, `M-Backspace` to a
 * word of letters and digits), kills at a line boundary taking the line break, a selection killed as a whole, `C-d` on
 * an empty box doing nothing, transpose, and the logical line move.
 */
import { describe, expect, it } from 'vitest';
import {
  charBack,
  charForward,
  deleteBack,
  deleteChar,
  killLineEnd,
  killLineStart,
  killWordBack,
  killWordBackToSpace,
  killWordForward,
  lineEnd,
  lineMove,
  lineStart,
  onFirstLine,
  onLastLine,
  transpose,
  wordBack,
  wordForward,
  type CommandResult,
  type TextState,
} from './commands';

/** `|` marks the caret; `[` and `]` a selection. */
function at(marked: string): TextState {
  if (marked.includes('[')) {
    const start = marked.indexOf('[');
    const end = marked.indexOf(']') - 1;
    return { text: marked.replace('[', '').replace(']', ''), start, end };
  }
  const caret = marked.indexOf('|');
  return { text: marked.replace('|', ''), start: caret, end: caret };
}

/** The text after the command, with the caret marked. */
function after(s: TextState, r: CommandResult | null): string {
  if (!r) return 'null';
  const text = r.edit ? s.text.slice(0, r.edit.from) + r.edit.insert + s.text.slice(r.edit.to) : s.text;
  return text.slice(0, r.caret) + '|' + text.slice(r.caret);
}

const run = (marked: string, cmd: (s: TextState) => CommandResult | null): string => after(at(marked), cmd(at(marked)));

describe('moving', () => {
  it('start and end of the LOGICAL line', () => {
    expect(run('one\ntw|o\nthree', lineStart)).toBe('one\n|two\nthree');
    expect(run('one\ntw|o\nthree', lineEnd)).toBe('one\ntwo|\nthree');
  });

  it('a character, a surrogate pair as one', () => {
    expect(run('ab|c', charBack)).toBe('a|bc');
    expect(run('a|😀b', charForward)).toBe('a😀|b');
    expect(run('a😀|b', charBack)).toBe('a|😀b');
  });

  it('a word of letters and digits', () => {
    expect(run('see src/app/main.ts|', wordBack)).toBe('see src/app/main.|ts');
    expect(run('|see src', wordForward)).toBe('see| src');
  });

  it('first and last line', () => {
    expect(onFirstLine('ab\ncd', 1)).toBe(true);
    expect(onFirstLine('ab\ncd', 3)).toBe(false);
    expect(onLastLine('ab\ncd', 4)).toBe(true);
    expect(onLastLine('ab\ncd', 1)).toBe(false);
  });

  it('the logical line move keeps the column and stops at the edges', () => {
    expect(lineMove(at('abcd\nx|y'), -1)).toBe(1);
    expect(lineMove(at('ab\nwxy|z'), -1)).toBe(2);
    expect(lineMove(at('a|bc\nxyz'), 1)).toBe(5);
    expect(lineMove(at('a|bc'), -1)).toBeNull();
    expect(lineMove(at('a|bc'), 1)).toBeNull();
  });
});

describe('killing', () => {
  it('C-w removes back to whitespace, M-Backspace one word (bash’s two rules)', () => {
    const s = at('see src/app/main.ts|');
    expect(after(s, killWordBackToSpace(s))).toBe('see |');
    expect(killWordBackToSpace(s)!.kill).toEqual({ text: 'src/app/main.ts', direction: 'backward' });
    expect(after(s, killWordBack(s))).toBe('see src/app/main.|');
  });

  it('C-k to the end of the line, and at the end the line break', () => {
    expect(run('ab|cd\nef', killLineEnd)).toBe('ab|\nef');
    expect(run('ab|\nef', killLineEnd)).toBe('ab|ef');
    expect(killLineEnd(at('ab|'))).toBeNull();
  });

  it('C-u to the start of the line, and at the start the line break before it', () => {
    expect(run('ab\ncd|ef', killLineStart)).toBe('ab\n|ef');
    expect(run('ab\n|ef', killLineStart)).toBe('ab|ef');
    expect(killLineStart(at('|ab'))).toBeNull();
  });

  it('M-d forward one word', () => {
    expect(run('a| big word', killWordForward)).toBe('a| word');
  });

  it('with a selection, every kill takes the selection', () => {
    for (const cmd of [killLineEnd, killLineStart, killWordBackToSpace, killWordBack, killWordForward]) {
      expect(run('one [two] three', cmd)).toBe('one | three');
    }
  });
});

describe('deleting and swapping', () => {
  it('C-d deletes after the caret and does nothing on an empty box', () => {
    expect(run('a|bc', deleteChar)).toBe('a|c');
    expect(deleteChar(at('|'))).toBeNull();
    expect(deleteChar(at('abc|'))).toBeNull();
  });

  it('C-h deletes before the caret', () => {
    expect(run('ab|c', deleteBack)).toBe('a|c');
    expect(deleteBack(at('|abc'))).toBeNull();
  });

  it('C-t swaps around the caret, and at the end of a line the two before it', () => {
    expect(run('ab|cd', transpose)).toBe('acb|d');
    expect(run('abc|', transpose)).toBe('acb|');
    expect(run('ab|\ncd', transpose)).toBe('ba|\ncd');
    expect(transpose(at('|ab'))).toBeNull();
    expect(transpose(at('a|'))).toBeNull();
  });
});
