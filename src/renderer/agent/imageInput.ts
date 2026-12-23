/**
 * Images the user pasted into or dropped on the composer (docs/design/agent-pane-controls.md "Images in a prompt"):
 * read from the browser's own copy of what was pasted or dropped, never through a path, and held to the same limits
 * main checks again before a message goes out. A picked image comes from main's picker instead.
 */
import {
  AGENT_IMAGES_MAX,
  bytesToBase64,
  checkAgentImages,
  cleanImageName,
  sniffImageType,
  AGENT_IMAGE_MAX_BYTES,
  formatImageBytes,
  type AgentImage,
} from '@shared/agent/images';

/** Read one pasted or dropped file as an image, or say why it is not taken (its type is read from its bytes). */
export async function imageFromFile(file: File): Promise<AgentImage | string> {
  const name = cleanImageName(file.name);
  const what = name ? `"${name}"` : 'The pasted image';
  if (file.size > AGENT_IMAGE_MAX_BYTES) return `${what} is larger than 3.75 MB (${formatImageBytes(file.size)})`;
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    return `${what} could not be read`;
  }
  const mimeType = sniffImageType(bytes.subarray(0, 16));
  if (!mimeType) return `${what} is not a PNG, JPEG, GIF or WebP image`;
  return { mimeType, data: bytesToBase64(bytes), ...(name ? { name } : {}) };
}

/**
 * Add files to the images already attached: each is read and checked, and the whole set is held to the count and
 * total limits. Resolves with the new set and why any file was not taken.
 */
export async function addImageFiles(have: readonly AgentImage[], files: readonly File[]): Promise<{ images: AgentImage[]; refused: string[] }> {
  return addImages(have, await Promise.all(files.map(imageFromFile)));
}

/** Add images (or the refusals of files that were not read) to a set, keeping it within the limits. */
export function addImages(have: readonly AgentImage[], incoming: ReadonlyArray<AgentImage | string>): { images: AgentImage[]; refused: string[] } {
  const images = [...have];
  const refused: string[] = [];
  for (const item of incoming) {
    if (typeof item === 'string') {
      refused.push(item);
      continue;
    }
    if (images.length >= AGENT_IMAGES_MAX) {
      refused.push(`At most ${AGENT_IMAGES_MAX} images can go with one message`);
      break;
    }
    const checked = checkAgentImages([...images, item]);
    if ('error' in checked) refused.push(checked.error);
    else images.push(item);
  }
  return { images, refused };
}

/** The image files of a paste or a drop; other files are counted, so the user can be told. */
export function imageFilesOf(list: DataTransfer | null): { files: File[]; others: number } {
  const files: File[] = [];
  let others = 0;
  for (const f of Array.from(list?.files ?? [])) {
    if (f.type.startsWith('image/') || f.type === '') files.push(f);
    else others += 1;
  }
  return { files, others };
}
