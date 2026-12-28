/**
 * The one rule for the labels of a harness server's choices (an MCP form's enum or
 * `oneOf`, agy's form properties): what a label may contain, and what is done when
 * two read the same. An answer is found by its label, so the labels of one question
 * must differ.
 *
 * A server's text is untrusted: control characters, every Unicode format character
 * (bidi controls, zero-width characters, tags, BOM, soft hyphen), lone surrogates and
 * the letters that draw as nothing are DELETED (never turned into a space), runs of
 * white space collapse to one space, the result is trimmed and clipped to
 * `CHOICE_LABEL_LIMIT` characters with an ellipsis.
 */

/** The longest choice label shown. */
export const CHOICE_LABEL_LIMIT = 120;

// eslint-disable-next-line no-control-regex
export const HIDDEN_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
/**
 * Every Unicode format character (bidi controls, zero-width characters, word joiners, tags, BOM, soft hyphen), a lone
 * surrogate, and the letters that draw as nothing (Hangul fillers, the braille blank, the Mongolian vowel separator).
 */
export const HIDDEN_FORMAT = /[\p{Cf}\p{Cs}\u115f\u1160\u180e\u2800\u3164\uffa0]/gu;

/** `s` cut to at most `limit` UTF-16 units with an ellipsis, never between the two halves of a character. */
export function clipText(s: string, limit: number): string {
  if (s.length <= limit) return s;
  let cut = Math.max(0, limit - 1);
  const last = s.charCodeAt(cut - 1);
  if (cut > 0 && last >= 0xd800 && last <= 0xdbff) cut -= 1;
  return `${s.slice(0, cut)}…`;
}

/** One label as plain text on one line (empty when nothing visible is left, or `v` is not a string). */
export function cleanChoiceLabel(v: unknown): string {
  if (typeof v !== 'string') return '';
  const s = v.replace(/\r\n?/g, '\n').replace(/\t/g, ' ').replace(HIDDEN_CONTROL, '').replace(HIDDEN_FORMAT, '');
  return clipText(s.replace(/\s+/g, ' ').trim(), CHOICE_LABEL_LIMIT);
}

/**
 * The labelled choices of one question, or null when they cannot be offered. A choice with no visible label is shown
 * as its value; two that read the same are told apart by their value (`Yes (b)`); two that still read the same (equal
 * values, or a label that already ends in that suffix) refuse the whole question. A value must be a string, and unique.
 */
export function labelChoices(raw: readonly { value: unknown; label: unknown }[]): { value: string; label: string }[] | null {
  const out: { value: string; label: string }[] = [];
  const labels = new Set<string>();
  const values = new Set<string>();
  for (const r of raw) {
    if (typeof r.value !== 'string' || values.has(r.value)) return null;
    values.add(r.value);
    let label = cleanChoiceLabel(r.label) || cleanChoiceLabel(r.value);
    if (labels.has(label)) label = cleanChoiceLabel(`${label} (${r.value})`);
    if (!label || labels.has(label)) return null;
    labels.add(label);
    out.push({ value: r.value, label });
  }
  return out;
}
