/**
 * Images in a prompt (docs/design/agent-pane-controls.md "Images in a prompt"). One definition of what an image the
 * pane sends may be, used by the renderer (immediate feedback), main (the check that counts, before a command is
 * issued) and the session engine (`parseCommand`). Pure, and free of Node's `Buffer` so the renderer can use it.
 *
 * Only an image the user picked (the composer's picker, run by main), pasted or dropped reaches a session: no path
 * crosses the IPC boundary, and nothing here reads a file. Limits:
 *  - types: PNG, JPEG, GIF, WebP, told by the file's own first bytes (a name or a claimed type is never trusted);
 *  - at most {@link AGENT_IMAGES_MAX} images in one message;
 *  - each at most {@link AGENT_IMAGE_MAX_BYTES} (3.75 MiB, so its base64 is at most 5 MiB, Claude's limit for one
 *    image), all of them together at most {@link AGENT_IMAGES_TOTAL_MAX_BYTES} (5 MiB: the base64 a harness echoes
 *    back stays well inside the broker's 16 MiB frame and near its 8 MiB replay ring).
 * The bytes go to the harness only; what the transcript keeps is an {@link AgentImageRef}: type, size, a clean name and
 * at most a small thumbnail main made ({@link AGENT_IMAGE_THUMBNAIL_MAX} characters).
 */

export const AGENT_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
export type AgentImageType = (typeof AGENT_IMAGE_TYPES)[number];

export const AGENT_IMAGES_MAX = 4;
export const AGENT_IMAGE_MAX_BYTES = 3_932_160;
export const AGENT_IMAGES_TOTAL_MAX_BYTES = 5_242_880;
/** Longest thumbnail (a `data:` URL) a transcript entry carries. */
export const AGENT_IMAGE_THUMBNAIL_MAX = 48_000;
/** Longest image name kept (the file's base name, cleaned). */
export const AGENT_IMAGE_NAME_MAX = 120;
/** Most image placeholders one replayed message shows. */
const REFS_MAX = 20;

/** One image as it travels to the harness: its type, its bytes (base64) and, from main only, a thumbnail. */
export interface AgentImage {
  mimeType: AgentImageType;
  /** Standard base64, no line breaks. */
  data: string;
  /** What the user knows it as (a file's base name); never a path. */
  name?: string;
  /** Set by main (never trusted from the renderer): a small `data:image/png|jpeg` URL for the transcript. */
  thumbnail?: string;
}

/**
 * What the transcript shows of an image: never its bytes. A replayed message (resume, reattach history) shows a
 * placeholder: the type when the harness recorded one, no size, no thumbnail.
 */
export interface AgentImageRef {
  mimeType?: AgentImageType;
  bytes?: number;
  name?: string;
  thumbnail?: string;
}

export const IMAGE_TYPE_LABELS: Record<AgentImageType, string> = {
  'image/png': 'PNG',
  'image/jpeg': 'JPEG',
  'image/gif': 'GIF',
  'image/webp': 'WebP',
};

export const isAgentImageType = (v: unknown): v is AgentImageType => (AGENT_IMAGE_TYPES as readonly unknown[]).includes(v);

/** The image type a file's first bytes say it is (at least 12 bytes are needed for WebP), or null. */
export function sniffImageType(head: Uint8Array): AgentImageType | null {
  const at = (i: number): number => head[i] ?? -1;
  const ascii = (from: number, text: string): boolean => [...text].every((c, i) => at(from + i) === c.charCodeAt(0));
  if ([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((b, i) => at(i) === b)) return 'image/png';
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'image/jpeg';
  if (ascii(0, 'GIF87a') || ascii(0, 'GIF89a')) return 'image/gif';
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'image/webp';
  return null;
}

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/** The number of bytes a well-formed base64 string holds, or null when it is not one. */
export function base64Bytes(data: string): number | null {
  if (data.length % 4 !== 0 || !BASE64_RE.test(data)) return null;
  const pad = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return (data.length / 4) * 3 - pad;
}

/** The first bytes of a base64 string (enough to sniff the type). */
export function base64Head(data: string, bytes = 16): Uint8Array {
  const chunk = data.slice(0, Math.ceil(bytes / 3) * 4);
  let decoded = '';
  try {
    decoded = atob(chunk);
  } catch {
    return new Uint8Array(0);
  }
  return Uint8Array.from(decoded, (c) => c.charCodeAt(0));
}

/** Bytes as standard base64, in pieces so a large image does not overflow the argument list. */
export function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
}

/** A name to show: the base name, without control or format characters, clipped. Undefined when nothing is left. */
export function cleanImageName(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const base = v.split(/[/\\]/).pop() ?? '';
  const clean = base.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, AGENT_IMAGE_NAME_MAX);
  return clean || undefined;
}

const THUMBNAIL_RE = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/]+={0,2})$/;

/** A thumbnail main made: a short `data:image/png` or `data:image/jpeg` URL whose bytes are that type. */
export function isImageThumbnail(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > AGENT_IMAGE_THUMBNAIL_MAX) return false;
  const m = THUMBNAIL_RE.exec(v);
  return !!m && base64Bytes(m[2]!) !== null && sniffImageType(base64Head(m[2]!)) === m[1];
}

/** "1.2 MB", "340 KB", "900 bytes". */
export function formatImageBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} bytes`;
}

const MB = (n: number): string => `${(n / (1024 * 1024)).toFixed(2).replace(/\.?0+$/, '')} MB`;

/** Why one image cannot be sent, or null when it can. */
export function imageRefusal(mimeType: unknown, data: unknown, name?: string): string | null {
  const what = name ? `"${name}"` : 'The image';
  if (typeof data !== 'string') return `${what} has no data`;
  const bytes = base64Bytes(data);
  if (bytes === null || bytes === 0) return `${what} could not be read`;
  if (bytes > AGENT_IMAGE_MAX_BYTES) return `${what} is larger than ${MB(AGENT_IMAGE_MAX_BYTES)} (${formatImageBytes(bytes)})`;
  const sniffed = sniffImageType(base64Head(data));
  if (!sniffed) return `${what} is not a PNG, JPEG, GIF or WebP image`;
  if (mimeType !== sniffed) return `${what} is not the type it claims to be`;
  return null;
}

/**
 * The images of a message, rebuilt from only their known fields, or why they cannot be sent. An empty list is no
 * images. A thumbnail is kept only when it is well formed (main sets it; the renderer's is dropped before that).
 */
export function checkAgentImages(v: unknown): { images: AgentImage[] } | { error: string } {
  if (!Array.isArray(v)) return { error: 'invalid images' };
  if (v.length > AGENT_IMAGES_MAX) return { error: `At most ${AGENT_IMAGES_MAX} images can go with one message` };
  const images: AgentImage[] = [];
  let total = 0;
  for (const raw of v) {
    const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
    if (!o) return { error: 'invalid images' };
    const name = cleanImageName(o['name']);
    const why = imageRefusal(o['mimeType'], o['data'], name);
    if (why) return { error: why };
    const data = o['data'] as string;
    total += base64Bytes(data)!;
    images.push({
      mimeType: o['mimeType'] as AgentImageType,
      data,
      ...(name ? { name } : {}),
      ...(isImageThumbnail(o['thumbnail']) ? { thumbnail: o['thumbnail'] } : {}),
    });
  }
  if (total > AGENT_IMAGES_TOTAL_MAX_BYTES) {
    return { error: `The images together are larger than ${MB(AGENT_IMAGES_TOTAL_MAX_BYTES)} (${formatImageBytes(total)})` };
  }
  return { images };
}

/** What the transcript keeps of images that were sent: never their bytes. */
export function imageRefs(images: readonly AgentImage[]): AgentImageRef[] {
  return images.map((i) => ({
    mimeType: i.mimeType,
    bytes: base64Bytes(i.data) ?? 0,
    ...(i.name ? { name: i.name } : {}),
    ...(i.thumbnail ? { thumbnail: i.thumbnail } : {}),
  }));
}

/** The characters an entry's image refs hold (for the view's size cap). */
export const imageRefsSize = (refs: readonly AgentImageRef[] | undefined): number =>
  (refs ?? []).reduce((n, r) => n + 40 + (r.name?.length ?? 0) + (r.thumbnail?.length ?? 0), 0);

/**
 * Placeholders for the images of a stored or echoed user message (a resume, a reattach, another view's message):
 * Claude's `{type: image, source: {media_type}}`, Pi's `{type: image, mimeType}`, Codex's `{type: image, url}` (the
 * type read from a `data:` URL) and `localImage` (no type). Only the type is kept, and only one of the four: never
 * the data, a URL or a path.
 */
export function imageRefsOfContent(content: unknown): AgentImageRef[] {
  if (!Array.isArray(content)) return [];
  const refs: AgentImageRef[] = [];
  for (const raw of content) {
    if (refs.length >= REFS_MAX) break;
    const b = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
    if (!b) continue;
    if (b['type'] === 'localImage') {
      refs.push({});
      continue;
    }
    if (b['type'] !== 'image') continue;
    // A block that carries no image at all (no source, URL or data) is nothing to show.
    if (b['source'] === undefined && b['url'] === undefined && b['data'] === undefined) continue;
    const source = b['source'] && typeof b['source'] === 'object' ? (b['source'] as Record<string, unknown>) : null;
    const url = typeof b['url'] === 'string' ? /^data:([^;,]{1,40})[;,]/.exec(b['url'])?.[1] : undefined;
    const type = source?.['media_type'] ?? b['mimeType'] ?? url;
    refs.push(isAgentImageType(type) ? { mimeType: type } : {});
  }
  return refs;
}

/** "an image", "3 images": what a message carries, for a line that cannot show them. */
export const imagesPhrase = (n: number): string => (n === 1 ? 'an image' : `${n} images`);
