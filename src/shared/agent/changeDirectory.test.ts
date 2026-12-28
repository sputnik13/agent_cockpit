import { describe, expect, it } from 'vitest';
import { CD_PATH_LIMIT, checkCdPath, parseCdText } from './changeDirectory';

describe('parseCdText', () => {
  it('reads the directory of a typed /cd', () => {
    expect(parseCdText('/cd /work/other')).toBe('/work/other');
    expect(parseCdText('  /cd   ../sibling  ')).toBe('../sibling');
    expect(parseCdText('/cd\tsrc')).toBe('src');
  });

  it('takes one pair of matching quotes off the whole argument, and only that', () => {
    expect(parseCdText('/cd "My Folder"')).toBe('My Folder');
    expect(parseCdText("/cd 'My Folder'")).toBe('My Folder');
    expect(parseCdText('/cd "My Folder\'')).toBe('"My Folder\'');
    expect(parseCdText('/cd a"b"')).toBe('a"b"');
  });

  it('is empty for a bare /cd and null for anything else', () => {
    expect(parseCdText('/cd')).toBe('');
    expect(parseCdText('/cd   ')).toBe('');
    expect(parseCdText('/cdx /tmp')).toBeNull();
    expect(parseCdText('cd /tmp')).toBeNull();
    expect(parseCdText('please /cd /tmp')).toBeNull();
    expect(parseCdText('/compact')).toBeNull();
  });
});

describe('checkCdPath', () => {
  it('takes one plain line, trimmed', () => {
    expect(checkCdPath('  /work/My Folder  ')).toEqual({ path: '/work/My Folder' });
    expect(checkCdPath('x'.repeat(CD_PATH_LIMIT))).toEqual({ path: 'x'.repeat(CD_PATH_LIMIT) });
  });

  it.each([
    ['empty', ''],
    ['blank', '   '],
    ['not a string', 42],
    ['too long', 'x'.repeat(CD_PATH_LIMIT + 1)],
    ['LF', '/a\n/b'],
    ['CR', '/a\r/b'],
    ['NEL', '/a\u0085b'],
    ['line separator', '/a b'],
    ['paragraph separator', '/a b'],
    ['tab', '/a\tb'],
    ['ESC', '/a\u001b[31m'],
    ['NUL', '/a\u0000b'],
    ['DEL', '/a\u007fb'],
    ['C1', '/a\u009bb'],
    ['bidi override', '/safe‮/x'],
    ['zero-width space', '/a​b'],
    ['BOM', '/a﻿b'],
    ['soft hyphen', '/a­b'],
    ['combining grapheme joiner', '/a͏b'],
    ['no-break space', '/a b'],
    ['ideographic space', '/a　b'],
  ])('refuses %s', (_what, text) => {
    expect(checkCdPath(text)).toHaveProperty('refused');
  });
});
