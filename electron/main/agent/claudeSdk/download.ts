/**
 * The Claude Agent SDK's tarball from the npm registry, verified both ways before anything is unpacked: its sha512
 * must equal the integrity pinned in this build (`pin.json`) AND the integrity the registry publishes for that version
 * (its version document's `dist.integrity`, which must itself equal the pin). Bounded: a size cap on each answer, a
 * timeout to the first byte, a stall timeout between chunks and an overall one; a redirect is followed only to the
 * registry's own origin. Only the one package's tarball is fetched: never its optional per-platform packages, never
 * its peers, and nothing of it is run (no npm, no install scripts).
 *
 * `fetch` is Electron's `net.fetch` in the app (Chromium's network stack: the system proxy settings apply as they do
 * to the app's windows), and Node's `fetch` against a local stand-in registry in the tests.
 */
import { createHash } from 'node:crypto';
import type { ClaudeSdkFailure } from '@shared/agent/claudeSdk';
import { CLAUDE_SDK_PACKAGE, metadataUrl, tarballUrl, type ClaudeSdkPin } from './pin';

export type FetchFn = (
  url: string,
  init: { redirect: 'manual'; signal: AbortSignal; headers: Record<string, string> },
) => Promise<Response>;

export interface DownloadLimits {
  /** Largest version document read. */
  maxMetadataBytes: number;
  /** Largest tarball read. */
  maxTarballBytes: number;
  /** Until the answer's headers arrive. */
  connectTimeoutMs: number;
  /** Between two chunks of a body. */
  stallTimeoutMs: number;
  /** For one whole answer. */
  totalTimeoutMs: number;
}

const MiB = 1024 * 1024;
export const DOWNLOAD_LIMITS: DownloadLimits = {
  maxMetadataBytes: 2 * MiB,
  maxTarballBytes: 32 * MiB,
  connectTimeoutMs: 30_000,
  stallTimeoutMs: 30_000,
  totalTimeoutMs: 10 * 60_000,
};

const MAX_REDIRECTS = 3;

/** A download that did not produce verified bytes; `kind` is what the pane says, `message` the detail for the log. */
export class ClaudeSdkDownloadError extends Error {
  constructor(
    readonly kind: ClaudeSdkFailure,
    message: string,
  ) {
    super(message);
  }
}

const fail = (kind: ClaudeSdkFailure, message: string): ClaudeSdkDownloadError => new ClaudeSdkDownloadError(kind, message);

/** `sha512-<base64>` of the bytes. */
export const sha512Integrity = (bytes: Buffer): string => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

/** The sha512 entries of an SRI string (npm may list several hashes, space-separated). */
const sha512Entries = (sri: string): string[] => sri.split(/\s+/).filter((s) => s.startsWith('sha512-'));

/** One GET, a redirect followed only within the registry's origin; the answer is a 2xx. */
async function get(fetchFn: FetchFn, url: string, accept: string, limits: DownloadLimits, signal: AbortSignal): Promise<Response> {
  const origin = new URL(url).origin;
  let at = url;
  for (let hop = 0; ; hop++) {
    // Only until the headers: the body has its own stall and total timeouts.
    const connect = new AbortController();
    const timer = setTimeout(() => connect.abort(), limits.connectTimeoutMs);
    let res: Response;
    try {
      res = await fetchFn(at, { redirect: 'manual', signal: AbortSignal.any([signal, connect.signal]), headers: { accept } });
    } catch (err) {
      const why = connect.signal.aborted ? 'timed out' : errorText(err);
      throw fail('offline', `the npm registry could not be reached: ${why}`);
    } finally {
      clearTimeout(timer);
    }
    if (res.url && new URL(res.url).origin !== origin) {
      await res.body?.cancel().catch(() => {});
      throw fail('refused', `the answer came from ${new URL(res.url).host}, not the npm registry`);
    }
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      await res.body?.cancel().catch(() => {});
      const location = res.headers.get('location');
      if (!location) throw fail('refused', 'the registry redirected to an address that cannot be read');
      const next = new URL(location, at);
      if (next.origin !== origin) throw fail('refused', `the registry redirected to ${next.host}; only ${new URL(origin).host} is used`);
      if (hop >= MAX_REDIRECTS) throw fail('refused', 'too many redirects');
      at = next.href;
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw fail('http', `the npm registry answered ${res.status}`);
    }
    return res;
  }
}

/** The whole body, at most `max` bytes, each chunk within the stall timeout and the whole within the total one. */
async function readCapped(res: Response, max: number, limits: DownloadLimits, what: string): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => {});
    throw fail('refused', `the ${what} is larger than ${Math.round(max / MiB)} MB`);
  }
  if (!res.body) throw fail('interrupted', `the ${what} has no body`);
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  const deadline = Date.now() + limits.totalTimeoutMs;
  try {
    for (;;) {
      const wait = Math.min(limits.stallTimeoutMs, deadline - Date.now());
      if (wait <= 0) throw fail('interrupted', `the ${what} took too long`);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stalled = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(fail('interrupted', `the ${what} stalled`)), wait);
      });
      let step: Awaited<ReturnType<typeof reader.read>>;
      try {
        step = await Promise.race([reader.read(), stalled]);
      } catch (err) {
        if (err instanceof ClaudeSdkDownloadError) throw err;
        throw fail('interrupted', `the ${what} was cut short: ${errorText(err)}`);
      } finally {
        clearTimeout(timer);
      }
      if (step.done) break;
      size += step.value.byteLength;
      if (size > max) throw fail('refused', `the ${what} is larger than ${Math.round(max / MiB)} MB`);
      chunks.push(Buffer.from(step.value));
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  }
  const body = Buffer.concat(chunks, size);
  // Under a content encoding (gzip, br) fetch hands back the decoded body but keeps the encoded length, so the two are
  // compared only for an unencoded answer; the caps above count decoded bytes either way.
  const encoding = (res.headers.get('content-encoding') ?? '').trim().toLowerCase();
  const encoded = encoding !== '' && encoding !== 'identity';
  if (!encoded && Number.isFinite(declared) && declared !== size) throw fail('interrupted', `the ${what} was cut short`);
  return body;
}

/**
 * The tarball's bytes, verified against the pin and the registry's published integrity. Throws
 * {@link ClaudeSdkDownloadError} for everything else.
 */
export async function downloadVerified(o: {
  fetch: FetchFn;
  registry: string;
  pin: ClaudeSdkPin;
  limits?: DownloadLimits;
  signal?: AbortSignal;
}): Promise<Buffer> {
  const limits = o.limits ?? DOWNLOAD_LIMITS;
  const signal = o.signal ?? new AbortController().signal;
  // The registry's own record of this version.
  const metaRes = await get(o.fetch, metadataUrl(o.registry, o.pin.version), 'application/json', limits, signal);
  const metaBytes = await readCapped(metaRes, limits.maxMetadataBytes, limits, 'version document');
  let meta: { name?: unknown; version?: unknown; dist?: { integrity?: unknown } };
  try {
    meta = JSON.parse(metaBytes.toString('utf8')) as typeof meta;
  } catch {
    throw fail('refused', 'the registry answered something that is not a version document');
  }
  if (meta?.name !== CLAUDE_SDK_PACKAGE || meta.version !== o.pin.version) {
    throw fail('refused', 'the registry answered a document of another package or version');
  }
  const published = typeof meta.dist?.integrity === 'string' ? sha512Entries(meta.dist.integrity) : [];
  if (published.length === 0) throw fail('integrity', 'the registry publishes no sha512 integrity for this version');
  if (!published.includes(o.pin.integrity)) {
    throw fail('integrity', 'the integrity the registry publishes is not the one this app pins');
  }
  const tarRes = await get(o.fetch, tarballUrl(o.registry, o.pin.version), 'application/octet-stream', limits, signal);
  const tgz = await readCapped(tarRes, limits.maxTarballBytes, limits, 'download');
  // The bytes are the pinned ones, which the registry was checked above to publish for this version: so they are
  // the registry's too. Neither the pin alone nor the registry alone decides.
  if (sha512Integrity(tgz) !== o.pin.integrity) throw fail('integrity', 'the download does not match the integrity this app pins');
  return tgz;
}

function errorText(err: unknown): string {
  const cause = (err as { cause?: { code?: string; message?: string } } | null)?.cause;
  const base = err instanceof Error ? err.message : String(err);
  return cause?.code ? `${base} (${cause.code})` : base;
}
