/** Bounded bookkeeping shared by the adapters. */

/** Set an entry, dropping the oldest ones above `max`. */
export function setCapped<K, V>(map: Map<K, V>, key: K, value: V, max = 500): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value as K);
}

/** Counts dropped messages by type; each type is reported once, totals at the end. */
export class DropCounter {
  readonly counts = new Map<string, number>();

  constructor(private readonly debug: (line: string) => void) {}

  add(type: string): void {
    const key = this.counts.has(type) || this.counts.size < 100 ? type : 'other';
    const n = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, n);
    if (n === 1) this.debug(`dropping ${key}`);
  }

  report(): void {
    if (this.counts.size) this.debug(`dropped ${[...this.counts].map(([k, n]) => `${k}=${n}`).join(' ')}`);
  }
}
