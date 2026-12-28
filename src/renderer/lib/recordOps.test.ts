import { describe, expect, it } from 'vitest';
import { keysWithPrefix, withoutKey, withoutKeys, withoutPrefix } from './recordOps';

describe('recordOps', () => {
  it('withoutKey drops a held key without mutating the input', () => {
    const rec = { a: 1, b: 2 };
    const next = withoutKey(rec, 'a');
    expect(next).toEqual({ b: 2 });
    expect(rec).toEqual({ a: 1, b: 2 });
  });
  it('withoutKey returns the same record when the key is absent', () => {
    const rec = { a: 1 };
    expect(withoutKey(rec, 'z')).toBe(rec);
  });
  it('withoutKeys drops only held keys and keeps identity when none is held', () => {
    const rec = { a: 1, b: 2, c: 3 };
    expect(withoutKeys(rec, ['a', 'c', 'zz'])).toEqual({ b: 2 });
    expect(rec).toEqual({ a: 1, b: 2, c: 3 });
    expect(withoutKeys(rec, ['x'])).toBe(rec);
    expect(withoutKeys(rec, [])).toBe(rec);
  });
  it('withoutPrefix drops every key with the prefix and keeps identity otherwise', () => {
    const rec = { 'p1 a': 1, 'p1 b': 2, 'p10 a': 3, other: 4 };
    expect(withoutPrefix(rec, 'p1 ')).toEqual({ 'p10 a': 3, other: 4 });
    expect(keysWithPrefix(rec, 'p1 ')).toEqual(['p1 a', 'p1 b']);
    expect(withoutPrefix(rec, 'q ')).toBe(rec);
  });
});
