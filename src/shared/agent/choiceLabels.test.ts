/** The one choice-label rule shared by the MCP form parser and agy's question parser. */
import { describe, expect, it } from 'vitest';
import { CHOICE_LABEL_LIMIT, cleanChoiceLabel, clipText, labelChoices } from './choiceLabels';

const pick = (raw: { value: unknown; label: unknown }[]) => labelChoices(raw);

describe('cleanChoiceLabel', () => {
  it('deletes control, format and blank-drawing characters (never a space), collapses white space and trims', () => {
    expect(cleanChoiceLabel('  Ye\u200bs\u202e  \t now\u0007 ')).toBe('Yes now');
    expect(cleanChoiceLabel('a\u2800b\u3164c\u115fd')).toBe('abcd');
    expect(cleanChoiceLabel('line\none\r\ntwo')).toBe('line one two');
  });

  it('clips at 120 characters (the documented limit) with an ellipsis, never between a surrogate pair', () => {
    expect(CHOICE_LABEL_LIMIT).toBe(120);
    expect(cleanChoiceLabel('y'.repeat(121))).toBe(`${'y'.repeat(119)}…`);
    expect(cleanChoiceLabel('x'.repeat(CHOICE_LABEL_LIMIT))).toBe('x'.repeat(CHOICE_LABEL_LIMIT));
    expect(cleanChoiceLabel('x'.repeat(CHOICE_LABEL_LIMIT + 1))).toBe(`${'x'.repeat(CHOICE_LABEL_LIMIT - 1)}…`);
    const clipped = cleanChoiceLabel(`${'x'.repeat(CHOICE_LABEL_LIMIT - 2)}\u{1f600}\u{1f600}`);
    expect(clipped.length).toBeLessThanOrEqual(CHOICE_LABEL_LIMIT);
    expect(clipped.endsWith('…')).toBe(true);
    expect(clipText('ab', 5)).toBe('ab');
  });

  it('is empty for a non-string or nothing visible', () => {
    expect(cleanChoiceLabel(undefined)).toBe('');
    expect(cleanChoiceLabel(3)).toBe('');
    expect(cleanChoiceLabel('\u200b\u200b ')).toBe('');
  });
});

describe('labelChoices', () => {
  it('keeps distinct labels as they are', () => {
    expect(pick([{ value: 'a', label: 'First' }, { value: 'b', label: 'Second' }])).toEqual([
      { value: 'a', label: 'First' },
      { value: 'b', label: 'Second' },
    ]);
  });

  it('shows a choice with no visible label as its value', () => {
    expect(pick([{ value: 'a', label: '' }, { value: 'b', label: '\u200b' }, { value: 'c', label: undefined }])).toEqual([
      { value: 'a', label: 'a' },
      { value: 'b', label: 'b' },
      { value: 'c', label: 'c' },
    ]);
  });

  it('tells two labels that read the same apart by their value, the suffix text exactly', () => {
    expect(pick([{ value: 'a', label: 'Yes' }, { value: 'b', label: 'Yes\u200b' }])).toEqual([
      { value: 'a', label: 'Yes' },
      { value: 'b', label: 'Yes (b)' },
    ]);
  });

  it('an invisible title falls back to the value, and a clash after that is suffixed', () => {
    expect(pick([{ value: 'a', label: 'a' }, { value: 'a2', label: '' }, { value: 'x', label: 'a' }])).toEqual([
      { value: 'a', label: 'a' },
      { value: 'a2', label: 'a2' },
      { value: 'x', label: 'a (x)' },
    ]);
  });

  it('refuses labels that still clash after the suffix', () => {
    expect(pick([{ value: 'a', label: 'Yes' }, { value: 'x', label: 'Yes (b)' }, { value: 'b', label: 'Yes' }])).toBeNull();
    // Equal labels whose values differ only where the label is clipped away.
    const long = 'x'.repeat(CHOICE_LABEL_LIMIT + 10);
    expect(pick([{ value: 'a', label: long }, { value: 'b', label: long }])).toBeNull();
  });

  it('refuses a duplicate or non-string value', () => {
    expect(pick([{ value: 'a', label: 'One' }, { value: 'a', label: 'Two' }])).toBeNull();
    expect(pick([{ value: 1, label: 'One' }])).toBeNull();
  });
});
