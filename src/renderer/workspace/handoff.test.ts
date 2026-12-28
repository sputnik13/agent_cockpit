import { afterEach, describe, expect, it } from 'vitest';
import {
  EMPTY_SELECTION_MESSAGE,
  MAX_ATTACHED_SELECTION_CHARS,
  MAX_TYPED_COMMAND_CHARS,
  MULTILINE_MESSAGE,
  checkCommandForTyping,
  formatQuotedSelection,
  registerHandoffHost,
  requestAskAgent,
  useAskAgentStore,
  type HandoffHost,
} from './handoff';

describe('checkCommandForTyping', () => {
  it('accepts one printable line and returns it unchanged (spaces and quotes included)', () => {
    expect(checkCommandForTyping('git commit -m "a  b"  ')).toEqual({ ok: true, text: 'git commit -m "a  b"  ' });
  });

  it('drops one trailing line break (the command\'s own terminator) and never types a newline', () => {
    expect(checkCommandForTyping('ls -l\n')).toEqual({ ok: true, text: 'ls -l' });
    expect(checkCommandForTyping('ls -l\r\n')).toEqual({ ok: true, text: 'ls -l' });
  });

  it.each([
    ['LF', 'echo a\nrm -rf x'],
    ['CRLF', 'echo a\r\nrm x'],
    ['CR', 'echo a\rrm x'],
    ['line separator', 'echo a rm x'],
    ['NEL', 'echo a\u0085rm x'],
  ])('refuses a multi-line command (%s) with the clear message', (_n, text) => {
    expect(checkCommandForTyping(text)).toEqual({ ok: false, message: MULTILINE_MESSAGE });
  });

  it('refuses control characters, which could end a bracketed paste early or be run as keys', () => {
    for (const text of ['a\x1b[201~b', 'a\x03b', 'a\tb', 'a\x7fb', 'a\u009bb']) {
      const r = checkCommandForTyping(text);
      expect(r.ok).toBe(false);
      expect(!r.ok && r.message).toMatch(/control characters/);
    }
  });

  it.each([
    ['no-break space', 'rm\u00a0-rf x'],
    ['thin space', 'rm\u2009-rf x'],
    ['medium mathematical space', 'rm\u205f-rf x'],
    ['ideographic space', 'rm\u3000-rf x'],
  ])('refuses a space character other than a plain space (%s)', (_n, text) => {
    const r = checkCommandForTyping(text);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.message).toMatch(/other than a plain space/);
  });

  it.each([
    ['right-to-left override', 'ls \u202e txt.exe'],
    ['bidi isolate', 'ls \u2066x\u2069'],
    ['zero-width space', 'rm\u200b -rf x'],
    ['zero-width joiner', 'a\u200db'],
    ['word joiner', 'a\u2060b'],
    ['BOM', '\ufeffls'],
    ['tag character', 'ls \u{e0041}'],
    ['soft hyphen', 'l\u00ads'],
    ['variation selector (default-ignorable, not Cf)', 'echo a\ufe0f'],
    ['Hangul filler (default-ignorable, not Cf)', 'echo \u115f'],
    ['combining grapheme joiner (default-ignorable, not Cf)', 'rm\u034f -rf x'],
  ])('refuses an invisible format character (%s)', (_n, text) => {
    const r = checkCommandForTyping(text);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.message).toMatch(/invisible formatting/);
  });

  it('still types ordinary non-ASCII text', () => {
    expect(checkCommandForTyping('echo héllo 日本語 🙂')).toEqual({ ok: true, text: 'echo héllo 日本語 🙂' });
  });

  it('refuses nothing-to-type and an overlong command', () => {
    expect(checkCommandForTyping('   ').ok).toBe(false);
    expect(checkCommandForTyping(undefined).ok).toBe(false);
    expect(checkCommandForTyping('x'.repeat(MAX_TYPED_COMMAND_CHARS)).ok).toBe(true);
    expect(checkCommandForTyping('x'.repeat(MAX_TYPED_COMMAND_CHARS + 1)).ok).toBe(false);
  });
});

describe('formatQuotedSelection', () => {
  it('quotes the text in a fence under a header naming the source tab', () => {
    const r = formatQuotedSelection('error: boom\n  at x', 'build');
    expect(r).toMatchObject({ ok: true, truncated: false });
    expect(r.ok && r.block).toBe('Terminal output from "build":\n```\nerror: boom\n  at x\n```\n\n');
  });

  it('refuses an empty or whitespace-only selection', () => {
    for (const text of ['', '   ', '\n\n  \t\n', '\x1b\x07']) {
      expect(formatQuotedSelection(text, 't')).toEqual({ ok: false, message: EMPTY_SELECTION_MESSAGE });
    }
  });

  it('strips terminal padding and control characters but keeps the text and indentation', () => {
    const r = formatQuotedSelection('\n\nline one   \r\n\tindented\x1b[0m\x07\n\n', 't');
    expect(r.ok && r.block).toContain('```\nline one\n\tindented[0m\n```');
  });

  it('strips invisible format characters from a quote and from the tab name in its header', () => {
    const r = formatQuotedSelection('safe\u202e evil\u200b text\u{e0041}', 'ta\u2066b');
    expect(r.ok && r.block).toContain('"tab"');
    expect(r.ok && r.block).toContain('safe evil text\n');
    expect(r.ok && /\p{Cf}/u.test(r.block)).toBe(false);
  });

  it('uses a fence longer than any backtick run inside, so the text cannot close it', () => {
    const r = formatQuotedSelection('a ```` b\n```\nstill quoted', 't');
    expect(r.ok && r.block.split('\n')[1]).toBe('`````');
    expect(r.ok && r.block.trimEnd().endsWith('`````')).toBe(true);
  });

  it('cuts past the cap, keeps the start, and says so in the header', () => {
    const text = `${'a'.repeat(MAX_ATTACHED_SELECTION_CHARS)}TAIL`;
    const r = formatQuotedSelection(text, 't');
    expect(r).toMatchObject({ ok: true, truncated: true, total: MAX_ATTACHED_SELECTION_CHARS + 4, kept: MAX_ATTACHED_SELECTION_CHARS });
    expect(r.ok && r.block).not.toContain('TAIL');
    expect(r.ok && r.block.split('\n')[0]).toBe('Terminal output from "t" (cut: the first 16,000 of 16,004 characters):');
    // Exactly at the cap is not cut.
    expect(formatQuotedSelection('a'.repeat(MAX_ATTACHED_SELECTION_CHARS), 't')).toMatchObject({ ok: true, truncated: false });
  });

  it('never splits a surrogate pair at the cut', () => {
    const text = `${'a'.repeat(MAX_ATTACHED_SELECTION_CHARS - 1)}\u{1F600}more`;
    const r = formatQuotedSelection(text, 't');
    expect(r).toMatchObject({ ok: true, truncated: true, kept: MAX_ATTACHED_SELECTION_CHARS - 1 });
  });

  it('keeps the tab name to one short line without quote marks', () => {
    const r = formatQuotedSelection('x', 'a "b"\nc\u001b' + 'z'.repeat(100));
    const header = r.ok ? r.block.split('\n')[0]! : '';
    expect(header.startsWith(`Terminal output from "a 'b' c z`)).toBe(true);
    expect(header.endsWith('…":')).toBe(true);
    expect(header).not.toContain('\u001b');
  });
});

describe('requestAskAgent', () => {
  const host = (label: string | null): HandoffHost => ({
    terminalTabs: () => [],
    terminalHostNote: () => null,
    agentTabs: () => [],
    activeTerminalLabel: () => label,
    canStartAgent: () => true,
    typeInTerminal: async () => ({ ok: true }),
    attachToAgent: async () => ({ ok: true }),
    subscribe: () => () => {},
  });
  afterEach(() => useAskAgentStore.getState().close());

  it('opens only with a mounted workspace and a non-blank selection, snapshotting the text and tab name', () => {
    expect(requestAskAgent('p1', 'text')).toBe(false);
    const off = registerHandoffHost('p1', host('server'));
    expect(requestAskAgent('p1', '  \n ')).toBe(false);
    expect(useAskAgentStore.getState().request).toBeNull();
    expect(requestAskAgent('p1', 'selected')).toBe(true);
    expect(useAskAgentStore.getState().request).toMatchObject({ projectId: 'p1', text: 'selected', sourceLabel: 'server' });
    off();
    expect(requestAskAgent('p1', 'again')).toBe(false);
  });

  it('a host that was replaced is not unregistered by the old host\'s cleanup', () => {
    const a = host('a');
    const b = host('b');
    const offA = registerHandoffHost('p2', a);
    registerHandoffHost('p2', b);
    offA();
    expect(requestAskAgent('p2', 'x')).toBe(true);
    expect(useAskAgentStore.getState().request?.sourceLabel).toBe('b');
  });
});
