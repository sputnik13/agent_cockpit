// @vitest-environment node
/**
 * Images in a prompt, main's side (docs/design/agent-pane-controls.md "Images in a prompt"): a picked file is read
 * only when it is a regular image file within the limit, and only its first bytes before that is known; a message's
 * images are checked again and carry main's thumbnail, never the renderer's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { AGENT_IMAGE_MAX_BYTES } from '@shared/agent/images';
import { PNG_1PX, TEXT_FILE, pngImage } from '@shared/agent/fixtures/images';

const handlers = vi.hoisted(() => new Map<string, (e: unknown, req?: unknown) => unknown>());
const decodes = vi.hoisted(() => vi.fn(() => ({ isEmpty: () => true })));
const dialogAnswer = vi.hoisted(() => ({ value: { canceled: false, filePaths: [] as string[] } }));
vi.mock('electron', () => ({
  ipcMain: { handle: (ch: string, fn: (e: unknown, req?: unknown) => unknown) => handlers.set(ch, fn) },
  dialog: { showOpenDialog: vi.fn(async () => dialogAnswer.value) },
  nativeImage: { createFromBuffer: decodes },
}));
vi.mock('node:fs/promises', async (orig) => {
  const real = await orig<typeof import('node:fs/promises')>();
  return { ...real, open: vi.fn(real.open) };
});

import { Channels } from '@shared/ipc/channels';
import { imageDimensions, makeThumbnail, prepareImages, readPickedImage, readPickedImages, registerAgentImageIpc, THUMBNAIL_MAX_PIXELS } from './images';

let base: string;
const file = (name: string, bytes: Buffer): string => {
  const p = join(base, name);
  writeFileSync(p, bytes);
  return p;
};
const png = (): Buffer => Buffer.from(PNG_1PX, 'base64');
/** Record the bytes each read of the next opened file returns. */
async function countReads(): Promise<number[]> {
  const reads: number[] = [];
  const real = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(fsp.open).mockImplementationOnce(async (p, flags) => {
    const fh = await real.open(p, flags);
    const read = fh.read.bind(fh) as (...a: unknown[]) => Promise<{ bytesRead: number }>;
    (fh as unknown as { read: unknown }).read = async (...a: unknown[]) => {
      const r = await read(...a);
      reads.push(r.bytesRead);
      return r;
    };
    return fh;
  });
  return reads;
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'agent-images-'));
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('readPickedImage', () => {
  it('reads a picked PNG as base64 with its type from its bytes and its name', async () => {
    const r = await readPickedImage(file('shot.png', png()));
    expect(r).toEqual({ mimeType: 'image/png', data: PNG_1PX, name: 'shot.png' });
  });

  it('takes the type from the bytes, not the name, and reads a symlink to its real file', async () => {
    const real = file('photo.dat', png());
    symlinkSync(real, join(base, 'link.jpg'));
    expect(await readPickedImage(join(base, 'link.jpg'))).toMatchObject({ mimeType: 'image/png', name: 'link.jpg' });
  });

  it('refuses a file that is not an image after reading only its first 16 bytes', async () => {
    const path = file('id_ed25519.png', Buffer.concat([Buffer.from(TEXT_FILE, 'base64'), Buffer.alloc(4096, 0x41)]));
    const reads = await countReads();
    expect(await readPickedImage(path)).toBe('"id_ed25519.png" is not a PNG, JPEG, GIF or WebP image');
    expect(reads).toEqual([16]);
  });

  it('refuses a directory, a missing file and a file over the limit without reading it', async () => {
    mkdirSync(join(base, 'dir.png'));
    expect(await readPickedImage(join(base, 'dir.png'))).toBe('"dir.png" is not a file');
    expect(await readPickedImage(join(base, 'gone.png'))).toBe('"gone.png" could not be read (ENOENT)');
    const big = Buffer.alloc(AGENT_IMAGE_MAX_BYTES + 1);
    png().copy(big);
    const path = file('big.png', big);
    const reads = await countReads();
    expect(await readPickedImage(path)).toMatch(/^"big.png" is larger than 3.75 MB/);
    expect(reads).toEqual([]);
    const exact = Buffer.alloc(AGENT_IMAGE_MAX_BYTES);
    png().copy(exact);
    expect(await readPickedImage(file('exact.png', exact))).toMatchObject({ mimeType: 'image/png' });
  });
});

it.skipIf(process.platform === 'win32')('refuses a FIFO without waiting for a writer', async () => {
  const fifo = join(base, 'pipe.png');
  execFileSync('mkfifo', [fifo]);
  expect(await readPickedImage(fifo)).toBe('"pipe.png" is not a file');
});

describe('readPickedImages and the picker', () => {
  it('takes the first four picks and says why the others were not taken', async () => {
    const paths = [1, 2, 3, 4, 5].map((i) => file(`${i}.png`, png()));
    paths.splice(1, 0, file('notes.txt', Buffer.from('hello')));
    const r = await readPickedImages(paths);
    expect(r.images.map((i) => i.name)).toEqual(['1.png', '2.png', '3.png']);
    expect(r.refused).toEqual(['"notes.txt" is not a PNG, JPEG, GIF or WebP image', 'Only the first 4 were taken: at most 4 images go with one message']);
  });

  it('reads only what main\'s own dialog returned; the request names no path', async () => {
    registerAgentImageIpc(() => null);
    const pick = handlers.get(Channels.agentPickImages)!;
    dialogAnswer.value = { canceled: false, filePaths: [file('a.png', png())] };
    const outside = file('secret.png', png());
    const r = (await pick(null, { paths: [outside] })) as { images: Array<{ name?: string }> };
    expect(r.images.map((i) => i.name)).toEqual(['a.png']);
    dialogAnswer.value = { canceled: true, filePaths: [outside] };
    expect(await pick(null)).toEqual({ images: [], refused: [] });
  });
});

describe('prepareImages', () => {
  it('replaces the renderer\'s thumbnail with main\'s, and drops a thumbnail that is not one', () => {
    const forged = 'data:image/png;base64,' + PNG_1PX;
    const fromMain = 'data:image/png;base64,' + PNG_1PX;
    const make = vi.fn(() => fromMain);
    expect(prepareImages([{ ...pngImage(), thumbnail: 'data:text/html;base64,AAAA' }], make)).toEqual([{ ...pngImage(), thumbnail: fromMain }]);
    expect(prepareImages([{ ...pngImage(), thumbnail: forged }], () => undefined)).toEqual([pngImage()]);
    expect(prepareImages([pngImage()], () => 'data:text/html,<b>')).toEqual([pngImage()]);
    expect(
      prepareImages([pngImage()], () => {
        throw new Error('cannot decode');
      }),
    ).toEqual([pngImage()]);
  });

  it('refuses images whose bytes are not their type, too many, or over the limits', () => {
    expect(() => prepareImages([{ mimeType: 'image/png', data: TEXT_FILE, name: 'key' }])).toThrow(/not the type it claims|not a PNG/);
    expect(() => prepareImages([1, 2, 3, 4, 5].map(() => pngImage()))).toThrow('At most 4 images can go with one message');
    expect(() => prepareImages('nope')).toThrow('invalid images');
  });
});

describe('the thumbnail is decoded only within a pixel budget', () => {
  const png = (w: number, h: number): Buffer => {
    const b = Buffer.from(PNG_1PX, 'base64');
    b.writeUInt32BE(w, 16);
    b.writeUInt32BE(h, 20);
    return b;
  };

  it('reads the size each header states', () => {
    expect(imageDimensions(png(640, 480), 'image/png')).toEqual({ width: 640, height: 480 });
    const gif = Buffer.from('GIF89a\x20\x03\x58\x02', 'latin1');
    expect(imageDimensions(gif, 'image/gif')).toEqual({ width: 800, height: 600 });
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x03]);
    expect(imageDimensions(jpeg, 'image/jpeg')).toEqual({ width: 640, height: 480 });
    const vp8x = Buffer.alloc(30);
    vp8x.write('RIFF', 0, 'latin1');
    vp8x.write('WEBPVP8X', 8, 'latin1');
    vp8x.writeUIntLE(1023, 24, 3);
    vp8x.writeUIntLE(767, 27, 3);
    expect(imageDimensions(vp8x, 'image/webp')).toEqual({ width: 1024, height: 768 });
    const vp8l = Buffer.alloc(25);
    vp8l.write('RIFF', 0, 'latin1');
    vp8l.write('WEBPVP8L', 8, 'latin1');
    // 100 x 50: width-1 = 99 in 14 bits, height-1 = 49 in the next 14.
    const bits = 99 | (49 << 14);
    vp8l.writeUInt32LE(bits, 21);
    expect(imageDimensions(vp8l, 'image/webp')).toEqual({ width: 100, height: 50 });
    expect(imageDimensions(Buffer.from([0xff, 0xd8]), 'image/jpeg')).toBeNull();
  });

  it('never decodes an image over the budget or one whose header states no size', () => {
    decodes.mockClear();
    expect(makeThumbnail({ mimeType: 'image/png', data: png(10_000, 10_000).toString('base64') })).toBeUndefined();
    expect(makeThumbnail({ mimeType: 'image/jpeg', data: Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64') })).toBeUndefined();
    expect(decodes).not.toHaveBeenCalled();
    expect(makeThumbnail({ mimeType: 'image/png', data: png(8000, 8000).toString('base64') })).toBeUndefined();
    expect(decodes).toHaveBeenCalledTimes(1);
    expect(8000 * 8000).toBeLessThanOrEqual(THUMBNAIL_MAX_PIXELS);
  });
});
