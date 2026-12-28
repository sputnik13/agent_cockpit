/** A note id from the renderer: a positive integer (never a string, a fraction or NaN reaching the store). */
export function requireNoteId(v: unknown): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) throw new Error('id must be a positive integer');
  return v;
}
