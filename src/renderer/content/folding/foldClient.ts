/**
 * Public fold-model entrypoint for the Content panel: a content-addressed
 * model cache in front of a Web-Worker fold computation (with an inline
 * fallback). Callers use `computeFoldModel` (via the `useFoldModel` hook).
 * Mirrors highlight/highlighter.ts's cache + worker-client pattern exactly,
 * so there is one recognizable worker-offload shape in this codebase.
 *
 * - The actual parse work lives in {@link computeFoldModelSync} (foldCore.ts)
 *   and runs in {@link foldWorker} so the main thread never blocks on it for
 *   a large file. If the worker can't start (or under test), it
 *   transparently falls back to inline computation — identical output,
 *   since both call `computeFoldModelSync`.
 * - Folding is pure in (text, format), so re-selecting the same file/format
 *   hits the cache instead of re-parsing. Bounded by entry count (oldest
 *   evicted first).
 */
import { computeFoldModelSync } from './foldCore';
import type { FoldFormat, FoldModel } from './foldModel';
import { createWorkerClient } from '../workerClient';

// Fold cache entries are dominated by the cache KEY, which embeds the full
// source text (same content-addressing shape as highlighter.ts's token
// cache). Ordinary source files rarely approach highlighter.ts's cap of
// MAX_TOKEN_CACHE_ENTRIES = 32 at any notable size, but this folding view
// specifically targets JSON/YAML files up to a near-threshold size (~10MB —
// see .4's size-threshold setting and this issue's Validation timing
// fixtures), and a user realistically has several such files open/recently
// viewed in one session. At 32 entries, a worst case of 32 * ~10MB ≈ 320MB of
// retained source text alone is an unreasonable budget for a convenience
// cache. 8 entries bounds the worst case to ~80MB — still enough hit
// behavior across tab/reselect churn for the handful of large structured
// files a user actually juggles at once — while staying a small, clearly
// intentional fraction of the sibling cache's cap.
const MAX_FOLD_CACHE_ENTRIES = 8;
const foldCache = new Map<string, FoldModel>();

const client = createWorkerClient<{ text: string; format: FoldFormat }, FoldModel>(
  // Dynamic import so the `?worker` virtual module is never evaluated under test.
  async () => new (await import('./foldWorker?worker')).default(),
  (data) => data.model as FoldModel | undefined,
);

/**
 * Computes the fold model for `text`/`format`. Served from the content-
 * addressed cache when possible; otherwise computed in the worker (falling
 * back to inline if the worker is unavailable or errors). Never rejects: the
 * inline path only throws on a genuinely unexpected failure in .1's
 * extractors, which are themselves documented to not throw for malformed
 * input.
 */
export async function computeFoldModel(text: string, format: FoldFormat): Promise<FoldModel> {
  const cacheKey = `${format}\x1f${text.length}\x1f${text}`;
  const cached = foldCache.get(cacheKey);
  if (cached) return cached;

  const fromWorker = await client.request({ text, format });
  const out = fromWorker ?? computeFoldModelSync(text, format);

  // Re-insert at the end for insertion-order eviction of the oldest entry.
  foldCache.delete(cacheKey);
  foldCache.set(cacheKey, out);
  while (foldCache.size > MAX_FOLD_CACHE_ENTRIES) {
    const oldest = foldCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    foldCache.delete(oldest);
  }
  return out;
}

/** Test-only reset of the fold model cache. */
export function __resetFoldClientForTest(): void {
  foldCache.clear();
}

/** Test-only: obtain the Worker from `factory` (see `WorkerClient.setFactoryForTest`); `null` restores the default. */
export function __setWorkerFactoryForTest(factory: (() => Worker) | null): void {
  client.setFactoryForTest(factory);
}
