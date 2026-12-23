/**
 * Export of the Logs view (docs/design/ui-ux-revamp.md, "Logs redesign"): the
 * file name the save dialog suggests, and the write. The write goes through the
 * shared temp-then-rename writer, so a failed write never leaves a partial or
 * truncated destination and an existing file keeps its content.
 */
import { Readable } from 'node:stream';
import { writeStreamToDest } from './providers/exportWrite';

export const DEFAULT_EXPORT_NAME = 'agent-cockpit-logs.log';
export const MAX_EXPORT_NAME_CHARS = 100;
/**
 * A guard against a runaway payload, not a size any real export reaches: the view
 * holds at most 20,000 entries, which come to a few MiB of text in practice (a
 * renderer entry is at most about 12,000 characters, so 20,000 of them at their
 * bounds would still be under this). An export over it is refused with a message.
 */
export const MAX_EXPORT_CHARS = 256 * 1024 * 1024;

/**
 * A safe base name for the save dialog: no directory part, no control or
 * reserved characters, not hidden, at most MAX_EXPORT_NAME_CHARS long.
 */
export function safeExportName(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_EXPORT_NAME;
  const base = raw.slice(0, 1024).split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '-').replace(/^[.\s]+/, '').trim();
  const name = cleaned.slice(0, MAX_EXPORT_NAME_CHARS);
  return name || DEFAULT_EXPORT_NAME;
}

/** Refuse an export over `maxChars`; checked before the save dialog opens, and again before the write. */
export function checkExportSize(text: string, maxChars = MAX_EXPORT_CHARS): void {
  if (text.length > maxChars) throw new Error(`the export is too large (over ${maxChars} characters)`);
}

/** Write `text` to `destPath` via a temp file renamed into place. */
export async function writeExport(destPath: string, text: string, maxChars = MAX_EXPORT_CHARS): Promise<void> {
  checkExportSize(text, maxChars);
  await writeStreamToDest(Readable.from([Buffer.from(text, 'utf8')]), destPath);
}
