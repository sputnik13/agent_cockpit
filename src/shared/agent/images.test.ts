import { describe, expect, it } from 'vitest';
import {
  AGENT_IMAGE_MAX_BYTES,
  AGENT_IMAGE_THUMBNAIL_MAX,
  AGENT_IMAGES_MAX,
  AGENT_IMAGES_TOTAL_MAX_BYTES,
  base64Bytes,
  base64Head,
  checkAgentImages,
  cleanImageName,
  imageRefs,
  imageRefsOfContent,
  isImageThumbnail,
  sniffImageType,
} from './images';
import { GIF_HEAD, JPEG_HEAD, PNG_1PX, pngImage, pngOfSize, TEXT_FILE, WEBP_HEAD } from './fixtures/images';

describe('images in a prompt: what may be sent', () => {
  it('tells the four types by their first bytes, nothing else', () => {
    expect(sniffImageType(base64Head(PNG_1PX))).toBe('image/png');
    expect(sniffImageType(base64Head(JPEG_HEAD))).toBe('image/jpeg');
    expect(sniffImageType(base64Head(GIF_HEAD))).toBe('image/gif');
    expect(sniffImageType(base64Head(WEBP_HEAD))).toBe('image/webp');
    expect(sniffImageType(base64Head(TEXT_FILE))).toBeNull();
    expect(sniffImageType(new Uint8Array([0x89, 0x50]))).toBeNull();
  });

  it('counts the bytes of well-formed base64 only', () => {
    expect(base64Bytes('QUJD')).toBe(3);
    expect(base64Bytes('QUI=')).toBe(2);
    expect(base64Bytes('QQ==')).toBe(1);
    expect(base64Bytes('QUJ')).toBeNull();
    expect(base64Bytes('QU\nJD')).toBeNull();
    expect(base64Bytes('data:image/png;base64,QUJD')).toBeNull();
  });

  it('accepts images whose bytes are the type they claim, keeping only known fields', () => {
    const r = checkAgentImages([{ mimeType: 'image/png', data: PNG_1PX, name: '/Users/me/Desktop/shot.png', path: '/etc/passwd', extra: 1 }]);
    expect(r).toEqual({ images: [{ mimeType: 'image/png', data: PNG_1PX, name: 'shot.png' }] });
    expect(checkAgentImages([])).toEqual({ images: [] });
  });

  it('refuses a type that does not match the bytes, a file that is no image, and bad data', () => {
    expect(checkAgentImages([{ mimeType: 'image/jpeg', data: PNG_1PX }])).toEqual({ error: 'The image is not the type it claims to be' });
    expect(checkAgentImages([{ mimeType: 'image/png', data: TEXT_FILE, name: 'id_ed25519' }])).toEqual({
      error: '"id_ed25519" is not a PNG, JPEG, GIF or WebP image',
    });
    expect(checkAgentImages([{ mimeType: 'image/svg+xml', data: PNG_1PX }])).toMatchObject({ error: expect.stringContaining('claims') });
    expect(checkAgentImages([{ mimeType: 'image/png', data: 'not base64!' }])).toMatchObject({ error: expect.stringContaining('could not be read') });
    expect(checkAgentImages([{ mimeType: 'image/png' }])).toMatchObject({ error: expect.stringContaining('no data') });
    expect(checkAgentImages('x')).toEqual({ error: 'invalid images' });
    expect(checkAgentImages([null])).toEqual({ error: 'invalid images' });
  });

  it('holds a message to the count, per-image and total limits', () => {
    const many = Array.from({ length: AGENT_IMAGES_MAX + 1 }, () => pngImage());
    expect(checkAgentImages(many)).toEqual({ error: `At most ${AGENT_IMAGES_MAX} images can go with one message` });
    expect(checkAgentImages(many.slice(0, AGENT_IMAGES_MAX))).toMatchObject({ images: expect.any(Array) });
    expect(checkAgentImages([{ mimeType: 'image/png', data: pngOfSize(AGENT_IMAGE_MAX_BYTES) }])).toMatchObject({ images: expect.any(Array) });
    expect(checkAgentImages([{ mimeType: 'image/png', data: pngOfSize(AGENT_IMAGE_MAX_BYTES + 1) }])).toMatchObject({
      error: expect.stringContaining('larger than 3.75 MB'),
    });
    const half = Math.floor(AGENT_IMAGES_TOTAL_MAX_BYTES / 2) + 1;
    expect(checkAgentImages([{ mimeType: 'image/png', data: pngOfSize(half) }, { mimeType: 'image/png', data: pngOfSize(half) }])).toMatchObject({
      error: expect.stringContaining('together are larger than 5 MB'),
    });
  });

  it('keeps a thumbnail only when it is a short PNG or JPEG data URL of that type', () => {
    const ok = `data:image/png;base64,${PNG_1PX}`;
    expect(isImageThumbnail(ok)).toBe(true);
    expect(isImageThumbnail(`data:image/jpeg;base64,${PNG_1PX}`)).toBe(false);
    expect(isImageThumbnail(`data:image/svg+xml;base64,${PNG_1PX}`)).toBe(false);
    expect(isImageThumbnail('javascript:alert(1)')).toBe(false);
    expect(isImageThumbnail(`data:image/png;base64,${pngOfSize(AGENT_IMAGE_THUMBNAIL_MAX)}`)).toBe(false);
    expect(checkAgentImages([{ ...pngImage(), thumbnail: 'https://example.com/x.png' }])).toEqual({ images: [pngImage()] });
  });

  it('names an image by its base name, without control or format characters', () => {
    expect(cleanImageName('C:\\Users\\me\\a.png')).toBe('a.png');
    expect(cleanImageName('/tmp/\u202Egnp.exe')).toBe('gnp.exe');
    expect(cleanImageName('/a/')).toBeUndefined();
    expect(cleanImageName(5)).toBeUndefined();
  });

  it('keeps no bytes in what the transcript shows', () => {
    const [ref] = imageRefs([{ ...pngImage(), thumbnail: `data:image/png;base64,${PNG_1PX}` }]);
    expect(ref).toEqual({ mimeType: 'image/png', bytes: base64Bytes(PNG_1PX), name: 'shot.png', thumbnail: `data:image/png;base64,${PNG_1PX}` });
    expect(JSON.stringify(imageRefs([{ mimeType: 'image/png', data: pngOfSize(3000) }]))).not.toContain(pngOfSize(3000));
  });

  it('turns a stored message of any harness into placeholders: a type at most, never data, a URL or a path', () => {
    const refs = imageRefsOfContent([
      { type: 'text', text: 'see' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_1PX } },
      { type: 'image', data: PNG_1PX, mimeType: 'image/webp' },
      { type: 'image', url: `data:image/jpeg;base64,${JPEG_HEAD}` },
      { type: 'image', url: 'https://example.com/a.png' },
      { type: 'localImage', path: '/Users/me/secret.png' },
      { type: 'image', source: { media_type: 'image/svg+xml' } },
    ]);
    expect(refs).toEqual([{ mimeType: 'image/png' }, { mimeType: 'image/webp' }, { mimeType: 'image/jpeg' }, {}, {}, {}]);
    expect(imageRefsOfContent('text only')).toEqual([]);
    expect(imageRefsOfContent(Array.from({ length: 50 }, () => ({ type: 'image', data: 'AAAA' })))).toHaveLength(20);
    expect(imageRefsOfContent([{ type: 'image' }])).toEqual([]);
  });
});
