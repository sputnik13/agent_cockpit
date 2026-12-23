/** Image bytes for tests: real headers, tiny bodies. */
import { bytesToBase64, type AgentImage } from '../images';

/** A real 1x1 PNG. */
export const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const withHead = (head: number[], size: number): string => {
  const bytes = new Uint8Array(size);
  bytes.set(head);
  return bytesToBase64(bytes);
};
const ascii = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));

export const JPEG_HEAD = withHead([0xff, 0xd8, 0xff, 0xe0], 32);
export const GIF_HEAD = withHead(ascii('GIF89a'), 32);
export const WEBP_HEAD = withHead([...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WEBP')], 32);
export const TEXT_FILE = bytesToBase64(new TextEncoder().encode('-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n'));

/** Base64 of `size` bytes that start like a PNG. */
export const pngOfSize = (size: number): string => withHead([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], size);

export const pngImage = (name = 'shot.png'): AgentImage => ({ mimeType: 'image/png', data: PNG_1PX, name });
