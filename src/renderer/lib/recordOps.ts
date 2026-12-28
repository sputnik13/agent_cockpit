/**
 * Immutable record removals for the renderer's keyed store slices. Each returns the SAME record when
 * nothing is removed (a store update that changes nothing keeps its slice's identity) and a fresh copy
 * otherwise; the input is never mutated.
 */

/** `record` without `key`; the same record when `key` is absent. */
export function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

/** `record` without every key in `keys` that it holds; the same record when none is held. */
export function withoutKeys<T>(record: Record<string, T>, keys: readonly string[]): Record<string, T> {
  let next: Record<string, T> | null = null;
  for (const key of keys) {
    if (!(key in (next ?? record))) continue;
    next ??= { ...record };
    delete next[key];
  }
  return next ?? record;
}

/** The keys of `record` that start with `prefix`. */
export function keysWithPrefix(record: Record<string, unknown>, prefix: string): string[] {
  return Object.keys(record).filter((key) => key.startsWith(prefix));
}

/** `record` without every key that starts with `prefix`; the same record when none does. */
export function withoutPrefix<T>(record: Record<string, T>, prefix: string): Record<string, T> {
  return withoutKeys(record, keysWithPrefix(record, prefix));
}
