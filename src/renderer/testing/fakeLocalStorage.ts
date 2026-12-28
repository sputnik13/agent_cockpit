/**
 * A Map-backed `localStorage` for tests (jsdom under Node 26 has none). It
 * implements the whole `Storage` surface, including `length` and `key()`,
 * which the Content tab persistence's bulk clear uses.
 */
export interface FakeLocalStorageOptions {
  /** Called with the key of every `setItem` and `removeItem`. */
  onWrite?: (key: string) => void;
}

export function createFakeLocalStorage(
  backing: Map<string, string> = new Map<string, string>(),
  opts: FakeLocalStorageOptions = {},
): Storage {
  const storage = {
    getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
    setItem: (k: string, v: string) => {
      opts.onWrite?.(k);
      backing.set(k, String(v));
    },
    removeItem: (k: string) => {
      opts.onWrite?.(k);
      backing.delete(k);
    },
    clear: () => backing.clear(),
    key: (i: number) => [...backing.keys()][i] ?? null,
    get length() {
      return backing.size;
    },
  };
  return storage as unknown as Storage;
}

/** Install a fake on `globalThis`; returns the backing map. */
export function installFakeLocalStorage(
  backing: Map<string, string> = new Map<string, string>(),
  opts: FakeLocalStorageOptions = {},
): Map<string, string> {
  (globalThis as unknown as { localStorage: unknown }).localStorage = createFakeLocalStorage(backing, opts);
  return backing;
}

export function removeFakeLocalStorage(): void {
  delete (globalThis as unknown as { localStorage?: unknown }).localStorage;
}
