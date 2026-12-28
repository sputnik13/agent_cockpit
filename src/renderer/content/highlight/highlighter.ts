/**
 * Public highlight entrypoint for the read-only Content panel: a content-
 * addressed token cache in front of a Web-Worker tokenizer (with an inline
 * fallback). Callers keep importing `tokenizeLines` / the token types from here.
 *
 * - The actual Shiki work lives in {@link tokenizeCore} and runs in
 *   {@link tokenizeWorker} so the main thread never blocks on it. If the worker
 *   can't start (or under test), it transparently falls back to inline tokenize —
 *   identical output, since both call `tokenizeInline`.
 * - Tokenizing is pure in (code, lang): token colours are the scheme's CSS
 *   variables, so a re-opened file, a diff↔raw toggle, or a scheme change hits
 *   the cache instead of paying the tokenize again. Bounded by entry count
 *   (oldest evicted).
 */
import type { LangId } from './languages';
import { createWorkerClient } from '../workerClient';
import { tokenizeInline, resetTokenizeCore, type TokenizeResult } from './tokenizeCore';

export type { ThemedToken, TokenLine, TokenizeResult } from './tokenizeCore';

const MAX_TOKEN_CACHE_ENTRIES = 32;
const tokenCache = new Map<string, TokenizeResult>();

const client = createWorkerClient<{ code: string; lang: LangId }, TokenizeResult>(
  // Dynamic import so the `?worker` virtual module is never evaluated under test.
  async () => new (await import('./tokenizeWorker?worker')).default(),
  (data) => data.result as TokenizeResult | undefined,
);

/**
 * Tokenize `code` for `lang`. Served from the content-addressed
 * cache when possible; otherwise tokenized in the worker (falling back to inline
 * if the worker is unavailable or errors). Throws only if even the inline path
 * fails — callers render plain text on rejection.
 */
export async function tokenizeLines(code: string, lang: LangId): Promise<TokenizeResult> {
  const cacheKey = `${lang}\x1f${code.length}\x1f${code}`;
  const cached = tokenCache.get(cacheKey);
  if (cached) return cached;

  const fromWorker = await client.request({ code, lang });
  const out = fromWorker ?? (await tokenizeInline(code, lang));

  // Re-insert at the end for insertion-order eviction of the oldest entry.
  tokenCache.delete(cacheKey);
  tokenCache.set(cacheKey, out);
  while (tokenCache.size > MAX_TOKEN_CACHE_ENTRIES) {
    const oldest = tokenCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    tokenCache.delete(oldest);
  }
  return out;
}

/** Test-only reset of the memoized core/grammars + token cache. */
export function __resetHighlighterForTest(): void {
  resetTokenizeCore();
  tokenCache.clear();
}
