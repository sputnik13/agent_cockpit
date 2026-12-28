/**
 * One POSIX-shell word: single-quoted, so no byte of an argument is interpreted. The only
 * character a single-quoted word cannot hold is `'` itself, written as `'\''` (close, escaped
 * quote, reopen). This is the one definition used by every main-process command builder.
 */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
