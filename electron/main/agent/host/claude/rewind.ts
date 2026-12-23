/**
 * Claude's file rewind (`Query.rewindFiles`, file checkpointing on): docs/design/agent-pane-controls.md "Rewind".
 * Pure helpers; the adapter owns the query.
 */
import { relative, resolve } from 'node:path';
import type { RewindFilesResult } from '@anthropic-ai/claude-agent-sdk';
import type { AgentRewindPreview } from '@shared/agent/types';

/** Most files a list names (main's confirm and the transcript's notices); the rest are counted. */
export const LISTED_FILES = 12;

/** One plain line of harness-provided text (control and invisible characters removed), at most `max` characters. */
export function plainLine(v: string, max: number): string {
  const line = v
    // eslint-disable-next-line no-control-regex -- control characters are what is removed
    .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * The files to name, relative to `root` (the session's directory) and as plain lines: the first {@link LISTED_FILES},
 * then "and N more" when there are more.
 */
export function listedFiles(files: readonly string[], root: string): string[] {
  const shown = files.slice(0, LISTED_FILES).map((f) => plainLine((root ? relative(root, resolve(root, f)) : '') || f, 300));
  return files.length > LISTED_FILES ? [...shown, `and ${files.length - LISTED_FILES} more`] : shown;
}

/** The same list as one line (a transcript notice is one paragraph). */
export const fileListLine = (files: readonly string[], root: string): string => listedFiles(files, root).join(', ');

/** What the binary answers a dry run for a message it has no checkpoint of: checkpointing is on (probed, 2.1.335). */
const NO_CHECKPOINT = /no file checkpoint found/i;
/** What it answers when checkpointing is off (an older helper's binary, an administrator's managed setting). */
const NOT_ENABLED = /not enabled/i;

/** Whether a dry run for an id no message has says checkpointing is on; null when the answer says neither. */
export function checkpointingFrom(result: RewindFilesResult): boolean | null {
  if (result.canRewind) return null;
  const error = result.error ?? '';
  if (NOT_ENABLED.test(error)) return false;
  if (NO_CHECKPOINT.test(error)) return true;
  return null;
}

/** A dry run's answer as what the pane shows; throws with the binary's reason when it cannot rewind. */
export function previewFrom(result: RewindFilesResult): AgentRewindPreview {
  if (!result.canRewind) throw new Error(result.error || 'Claude cannot restore the files to this message');
  return {
    kind: 'files',
    files: [...(result.filesChanged ?? [])],
    ...(Number.isInteger(result.insertions) ? { insertions: result.insertions! } : {}),
    ...(Number.isInteger(result.deletions) ? { deletions: result.deletions! } : {}),
  };
}

/** The same files with the same line counts: what the user confirmed is still what a rewind changes. */
export function sameFiles(a: AgentRewindPreview, b: AgentRewindPreview): boolean {
  const fa = [...(a.files ?? [])].sort();
  const fb = [...(b.files ?? [])].sort();
  return (
    a.kind === 'files' &&
    b.kind === 'files' &&
    fa.length === fb.length &&
    fa.every((f, i) => f === fb[i]) &&
    (a.insertions ?? 0) === (b.insertions ?? 0) &&
    (a.deletions ?? 0) === (b.deletions ?? 0)
  );
}

export const CHANGED_SINCE_CONFIRM = 'The files to restore changed since you confirmed; nothing was rewound';

/**
 * The transcript's notice after a rewind: only what is known, then the files the dry run listed (`root`: the session's
 * directory, which they are shown relative to). Claude answers a rewind with whether it ran and how many paths it left
 * as they are (`skippedLinks`), never which ones, and reports no other per-file failure.
 */
export function restoredText(done: AgentRewindPreview, root: string): string {
  const n = done.files?.length ?? 0;
  const lines = done.insertions !== undefined || done.deletions !== undefined ? ` (+${done.insertions ?? 0} −${done.deletions ?? 0})` : '';
  const listed = `${n} ${n === 1 ? 'file' : 'files'}${lines}`;
  const skipped = done.skippedLinks ?? 0;
  const lead =
    skipped > 0
      ? `Claude rewound the files to before the chosen message, but left ${skipped} as ${skipped === 1 ? 'it is' : 'they are'} ` +
        `(a link or a changed folder where one was) and does not say which: check the ${listed} the dry run listed`
      : `Claude rewound the files to before the chosen message: the ${listed} the dry run listed were put back, ` +
        'and any created after it deleted (Claude does not report each file)';
  return `${lead}: ${fileListLine(done.files ?? [], root)}`;
}

/** The transcript's notice when Claude's rewind threw while running: some of the listed files may be rewound. */
export function failedText(reason: string, files: readonly string[], root: string): string {
  return `Claude's rewind failed (${plainLine(reason, 300)}); some of these files may already be rewound, check them: ${fileListLine(files, root)}`;
}
