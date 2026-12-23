import { describe, expect, it } from 'vitest';
import { AGENT_TEXT_LIMIT } from './types';
import { checkShellCommand, parseShellEscape, SHELL_COMMAND_LIMIT, shellItemInput, shellItemTitle, shellOutputText } from './shell';

describe('checkShellCommand', () => {
  it('takes one plain line, trimmed', () => {
    expect(checkShellCommand('  ls -la  ')).toEqual({ command: 'ls -la' });
    expect(checkShellCommand('printf "a\tb"')).toEqual({ command: 'printf "a\tb"' });
  });

  it.each([
    ['empty', ''],
    ['blank', '   '],
    ['not a string', 42],
    ['LF', 'ls\nrm -rf x'],
    ['CR', 'ls\rrm -rf x'],
    ['NEL', 'ls\u0085rm'],
    ['line separator', 'ls\u2028rm'],
    ['paragraph separator', 'ls\u2029rm'],
    ['ESC', 'echo \u001b[31m'],
    ['NUL', 'echo a\u0000b'],
    ['DEL', 'echo a\u007fb'],
    ['C1', 'echo a\u009bb'],
    ['bidi override', 'echo safe\u202e'],
    ['zero-width space', 'rm\u200b -rf x'],
    ['BOM inside', 'ls\ufeff -la'],
    ['variation selector', 'echo a\ufe0f'],
    ['soft hyphen', 'r\u00adm -rf x'],
    ['Hangul filler', 'echo \u115f'],
    ['combining grapheme joiner', 'rm\u034f -rf x'],
    ['no-break space', 'rm\u00a0-rf x'],
    ['em space', 'rm\u2003-rf x'],
    ['medium mathematical space', 'rm\u205f-rf x'],
    ['ideographic space', 'rm\u3000-rf x'],
  ])('refuses %s', (_name, text) => {
    expect('refused' in checkShellCommand(text)).toBe(true);
  });

  it('refuses a command over the limit', () => {
    expect('refused' in checkShellCommand('x'.repeat(SHELL_COMMAND_LIMIT + 1))).toBe(true);
    expect(checkShellCommand('x'.repeat(SHELL_COMMAND_LIMIT))).toEqual({ command: 'x'.repeat(SHELL_COMMAND_LIMIT) });
  });
});

describe('parseShellEscape', () => {
  it('is null for text that does not start with !', () => {
    expect(parseShellEscape('hello !ls')).toBeNull();
    expect(parseShellEscape('/compact')).toBeNull();
  });

  it('reads ! as in context and !! as kept out', () => {
    expect(parseShellEscape('!ls')).toEqual({ ok: true, command: 'ls', excludeFromContext: false });
    expect(parseShellEscape('  ! git status ')).toEqual({ ok: true, command: 'git status', excludeFromContext: false });
    expect(parseShellEscape('!!ls')).toEqual({ ok: true, command: 'ls', excludeFromContext: true });
  });

  it('refuses an empty or multi-line command', () => {
    expect(parseShellEscape('!')).toMatchObject({ ok: false });
    expect(parseShellEscape('!!  ')).toMatchObject({ ok: false });
    expect(parseShellEscape('!ls\nrm x')).toMatchObject({ ok: false });
  });
});

describe('shellOutputText', () => {
  it('removes terminal escapes and control characters, keeps lines and tabs', () => {
    const raw = 'a\u001b[31mred\u001b[0m\r\nb\u001b]0;title\u0007c\u001b]8;;http://x\u001b\\link\u001b]8;;\u001b\\\rd\te\u0007\u0000\u009b2Jf\u001bPdcs\u001b\\g\u200bh';
    expect(shellOutputText(raw)).toBe('ared\nbclink\nd\tefgh');
  });

  it('never leaves an escape from a chunk cut inside one', () => {
    expect(shellOutputText('x\u001b[3')).toBe('x');
    expect(shellOutputText('x\u001b]0;ti')).toBe('x');
    expect(shellOutputText('x\u001b')).toBe('x');
  });

  it('is bounded, and says the rest is not shown', () => {
    const huge = 'y'.repeat(AGENT_TEXT_LIMIT * 10);
    const out = shellOutputText(huge);
    expect(out.length).toBeLessThan(AGENT_TEXT_LIMIT + 200);
    const colored = '\u001b[31my\u001b[0m'.repeat(AGENT_TEXT_LIMIT);
    const cut = shellOutputText(colored);
    expect(cut).not.toContain('\u001b');
    expect(cut).toMatch(/not shown/);
  });
});

describe('shellOutputText: the bounded prefix and unterminated escapes', () => {
  it('cleans only a bounded prefix: output past it is never read', () => {
    // Only escapes fill the prefix, so nothing of it is kept; what follows it must not appear.
    const raw = '\u001b[31m'.repeat(AGENT_TEXT_LIMIT) + 'PAST THE PREFIX';
    const out = shellOutputText(raw);
    expect(out).not.toContain('PAST THE PREFIX');
    expect(out).toMatch(/the rest of the output is not shown/);
  });

  it('marks where an unterminated OSC or APC removed output, but not a short chunk-cut title', () => {
    const hidden = 'x\u001b]0;' + 'h'.repeat(100);
    expect(shellOutputText(hidden)).toBe('x[104 characters of an unterminated terminal escape removed]');
    expect(shellOutputText('a\u001b_apc\nline two')).toBe('a[14 characters of an unterminated terminal escape removed]');
    expect(shellOutputText('a\u001bPdcs\rmore')).toMatch(/^a\[\d+ characters of an unterminated terminal escape removed\]$/);
    expect(shellOutputText('x\u001b]0;short title')).toBe('x');
    // A terminated one is removed with no mark, however long.
    expect(shellOutputText('x\u001b]0;' + 'h'.repeat(100) + '\u0007y')).toBe('xy');
  });
});

describe('the row', () => {
  it('titles the command as typed and says where it ran and whether the model reads it', () => {
    expect(shellItemTitle('ls')).toBe('! ls');
    expect(shellItemTitle('ls', true)).toBe('!! ls');
    expect(shellItemInput('ls', '/w', true)).toMatch(/^ls\n\(in \/w; your own command, run without a sandbox; the model reads/);
    expect(shellItemInput('ls', '/w', false)).toMatch(/kept out of the conversation/);
  });
});
