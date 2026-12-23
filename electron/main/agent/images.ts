/**
 * Images in a prompt, main's side (docs/design/agent-pane-controls.md "Images in a prompt").
 *
 * - The picker runs here: main opens the dialog and reads only the files it returned in that same call. The renderer
 *   never names a path, and a path the model or a transcript mentions is never read.
 * - A picked file is opened (non-blocking) and measured on its handle: it must be a regular file within
 *   {@link AGENT_IMAGE_MAX_BYTES}, and its first bytes must be PNG, JPEG, GIF or WebP before anything else of it is read: a file that is not an image is
 *   refused after reading 16 bytes.
 * - Pasted or dropped images arrive as bytes from the composer (the browser's own copy of what the user pasted or
 *   dropped); like picked ones, they are checked again by {@link prepareImages} before a message goes out, and the
 *   renderer's thumbnail, if it sent one, is replaced by main's.
 * - Nothing here logs or stores an image: the bytes go to the session, the transcript keeps a small thumbnail.
 */
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename } from 'node:path';
import { dialog, ipcMain, nativeImage, type BrowserWindow } from 'electron';
import { Channels } from '@shared/ipc/channels';
import {
  AGENT_IMAGE_MAX_BYTES,
  AGENT_IMAGES_MAX,
  checkAgentImages,
  cleanImageName,
  formatImageBytes,
  isImageThumbnail,
  sniffImageType,
  type AgentImage,
} from '@shared/agent/images';

/** What the picker answers: the images read, and why any of the picked files was not taken. */
export interface PickedImages {
  images: AgentImage[];
  refused: string[];
}

/** The longest side of a transcript thumbnail, in pixels. */
const THUMBNAIL_PX = 160;
const HEAD_BYTES = 16;

/**
 * Read one file the user picked in main's dialog, or say why it is not taken. Its first bytes are read alone and
 * sniffed; the rest only when they are an image of an allowed type, and never more than the limit.
 */
export async function readPickedImage(path: string): Promise<AgentImage | string> {
  const name = cleanImageName(basename(path)) ?? 'the file';
  try {
    // Opened first and measured on the handle, so what is checked is what is read (no swap between a stat by path
    // and the open). Non-blocking: a FIFO or a device the dialog returned does not hang main; it is refused below.
    const fh = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await fh.stat();
      if (!info.isFile()) return `"${name}" is not a file`;
      if (info.size > AGENT_IMAGE_MAX_BYTES) return `"${name}" is larger than 3.75 MB (${formatImageBytes(info.size)})`;
      const head = new Uint8Array(HEAD_BYTES);
      const { bytesRead: headRead } = await fh.read(head, 0, HEAD_BYTES, 0);
      const mimeType = sniffImageType(head.subarray(0, headRead));
      if (!mimeType) return `"${name}" is not a PNG, JPEG, GIF or WebP image`;
      // One byte more than allowed: a file that grew since it was measured is refused, not cut.
      const buf = Buffer.alloc(AGENT_IMAGE_MAX_BYTES + 1);
      let at = 0;
      for (;;) {
        const { bytesRead } = await fh.read(buf, at, buf.length - at, at);
        if (bytesRead === 0) break;
        at += bytesRead;
        if (at >= buf.length) break;
      }
      if (at > AGENT_IMAGE_MAX_BYTES) return `"${name}" is larger than 3.75 MB`;
      if (at === 0) return `"${name}" is empty`;
      return { mimeType, data: buf.subarray(0, at).toString('base64'), ...(cleanImageName(basename(path)) ? { name } : {}) };
    } finally {
      await fh.close();
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return `"${name}" could not be read${code ? ` (${code})` : ''}`;
  }
}

/** Read every file the dialog returned (at most {@link AGENT_IMAGES_MAX}). */
export async function readPickedImages(paths: readonly string[]): Promise<PickedImages> {
  const out: PickedImages = { images: [], refused: [] };
  for (const path of paths.slice(0, AGENT_IMAGES_MAX)) {
    const r = await readPickedImage(path);
    if (typeof r === 'string') out.refused.push(r);
    else out.images.push(r);
  }
  if (paths.length > AGENT_IMAGES_MAX) out.refused.push(`Only the first ${AGENT_IMAGES_MAX} were taken: at most ${AGENT_IMAGES_MAX} images go with one message`);
  return out;
}

export type MakeThumbnail = (image: AgentImage) => string | undefined;

/** The most pixels an image may have for main to decode it into a thumbnail (a small file can claim a huge canvas). */
export const THUMBNAIL_MAX_PIXELS = 64_000_000;

/**
 * Width and height as the image's own header states them (PNG IHDR, GIF screen, WebP VP8/VP8L/VP8X, JPEG SOF), or
 * null when the header does not say. Read before anything is decoded.
 */
export function imageDimensions(buf: Buffer, mimeType: AgentImage['mimeType']): { width: number; height: number } | null {
  try {
    if (mimeType === 'image/png') return buf.length >= 24 ? { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) } : null;
    if (mimeType === 'image/gif') return buf.length >= 10 ? { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) } : null;
    if (mimeType === 'image/webp') {
      const chunk = buf.toString('latin1', 12, 16);
      if (chunk === 'VP8 ' && buf.length >= 30) return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
      if (chunk === 'VP8L' && buf.length >= 25) {
        const [b0, b1, b2, b3] = [buf[21]!, buf[22]!, buf[23]!, buf[24]!];
        return { width: 1 + (((b1 & 0x3f) << 8) | b0), height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)) };
      }
      if (chunk === 'VP8X' && buf.length >= 30) return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
      return null;
    }
    // JPEG: walk the markers to the first start-of-frame.
    let i = 2;
    while (i + 9 <= buf.length) {
      if (buf[i] !== 0xff) return null;
      const marker = buf[i + 1]!;
      if (marker === 0xff) {
        i += 1;
        continue;
      }
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
        i += 2;
        continue;
      }
      i += 2 + buf.readUInt16BE(i + 2);
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * A small preview for the transcript, drawn by Electron from the image's own bytes: at most {@link THUMBNAIL_PX} on
 * its longer side, PNG for an image that may be transparent, JPEG for a photo, within
 * the thumbnail limit (`AGENT_IMAGE_THUMBNAIL_MAX` characters). Undefined when the image's header states no size or
 * more than {@link THUMBNAIL_MAX_PIXELS} (checked before decoding), when Electron cannot decode the type (the
 * transcript then shows a placeholder) or the preview would be too large.
 */
export const makeThumbnail: MakeThumbnail = (image) => {
  const bytes = Buffer.from(image.data, 'base64');
  // Only an image whose header states a size within the budget is decoded; any other gets a placeholder.
  const size = imageDimensions(bytes, image.mimeType);
  if (!size || size.width <= 0 || size.height <= 0 || size.width * size.height > THUMBNAIL_MAX_PIXELS) return undefined;
  const img = nativeImage.createFromBuffer(bytes);
  if (img.isEmpty()) return undefined;
  const { width, height } = img.getSize();
  if (width <= 0 || height <= 0) return undefined;
  const scale = Math.min(1, THUMBNAIL_PX / Math.max(width, height));
  const small = scale < 1 ? img.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), quality: 'good' }) : img;
  const tries = image.mimeType === 'image/jpeg' ? [() => small.toJPEG(75)] : [() => small.toPNG(), () => small.toJPEG(75)];
  for (const encode of tries) {
    const out = encode();
    const url = `data:image/${out[0] === 0x89 ? 'png' : 'jpeg'};base64,${out.toString('base64')}`;
    if (isImageThumbnail(url)) return url;
  }
  return undefined;
};

/**
 * The images of a message the renderer sends, checked again here (types by their bytes, sizes, count), each with
 * main's own thumbnail; the renderer's is never kept. Throws with why they cannot be sent.
 */
export function prepareImages(v: unknown, thumbnail: MakeThumbnail = makeThumbnail): AgentImage[] {
  const checked = checkAgentImages(v);
  if ('error' in checked) throw new Error(checked.error);
  return checked.images.map(({ thumbnail: _ignored, ...image }) => {
    let thumb: string | undefined;
    try {
      thumb = thumbnail(image);
    } catch {
      thumb = undefined;
    }
    return thumb && isImageThumbnail(thumb) ? { ...image, thumbnail: thumb } : image;
  });
}

/** The composer's picker: main's dialog, main's reads. */
export function registerAgentImageIpc(getWindow: () => BrowserWindow | null): void {
  ipcMain.handle(Channels.agentPickImages, async (): Promise<PickedImages> => {
    const win = getWindow();
    const options: Electron.OpenDialogOptions = {
      title: 'Images for the message',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Images (PNG, JPEG, GIF, WebP)', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }],
    };
    const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    if (res.canceled || res.filePaths.length === 0) return { images: [], refused: [] };
    return readPickedImages(res.filePaths);
  });
}
