import { describe, expect, it } from 'vitest';
import { requireNoteId } from './noteId';

describe('requireNoteId', () => {
  it('accepts a positive integer', () => {
    expect(requireNoteId(7)).toBe(7);
  });
  it.each([undefined, null, '7', 1.5, NaN, Infinity, 0, -3, {}])('refuses %s', (v) => {
    expect(() => requireNoteId(v)).toThrow('id must be a positive integer');
  });
});
