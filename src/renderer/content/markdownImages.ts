import { contentReads, type ContentAddress } from './contentLocation';
import { mimeForImagePath } from './useImageBytes';

/** Resolve an image beside a worktree-relative Markdown file. */
export function markdownImagePath(documentPath: string, source: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(source.split(/[?#]/, 1)[0]);
  } catch {
    return null;
  }
  if (!decoded || decoded.startsWith('/') || /[:\\]/u.test(decoded) ||
      [...decoded].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) return null;
  const parts = documentPath.split('/').slice(0, -1);
  for (const part of decoded.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.pop() === undefined) return null;
    } else {
      parts.push(part);
    }
  }
  return parts.length > 0 ? parts.join('/') : null;
}

export async function readMarkdownImage(
  at: ContentAddress,
  worktreePath: string,
  documentPath: string,
  source: string,
): Promise<string | null> {
  const path = markdownImagePath(documentPath, source);
  const mime = path && mimeForImagePath(path);
  if (!path || !mime) return null;
  const result = await contentReads.readFileBytes(at, path, { worktreePath, confineToWorktree: true });
  return result.reason === null && result.bytesBase64
    ? `data:${mime};base64,${result.bytesBase64}`
    : null;
}
