/**
 * `/cd <directory>`: move a running agent session to another working directory (docs/design/agent-pane-controls.md
 * "Change directory"). The pane runs it itself, never as a message; main resolves the directory on the session's own
 * host, checks the directory's consent for the harness, and restarts the harness there resuming the same
 * conversation (Claude first moves its own session record there with its `set_cwd` control request).
 *
 * This file is the one definition of what a typed `/cd` is and of what its directory text may be (checked in the
 * pane, again in main and again by the host's `parseCommand`).
 */
import type { AgentCommand, HarnessCapabilities } from './types';

/** Longest directory text taken. */
export const CD_PATH_LIMIT = 4096;

/** The pane's own `/cd` in the `/` list of a session that reports `capabilities.changeDirectory`. */
export const CD_COMMAND: AgentCommand = {
  name: 'cd',
  description: 'Move this session to another directory: the agent restarts there and resumes this conversation',
  argumentHint: '<directory>',
  source: 'builtin',
};

/** How a harness moves a session (`HarnessCapabilities.changeDirectory`). */
export type ChangeDirectoryKind = NonNullable<HarnessCapabilities['changeDirectory']>;

/**
 * The directory text of a typed `/cd`, or null when the text is not `/cd`. `''` for a bare `/cd`. One pair of
 * matching quotes around the whole argument is taken off (`/cd "My Folder"`); anything else is the path as typed.
 */
export function parseCdText(text: string): string | null {
  const m = /^\/cd(?:[ \t]+([\s\S]*))?$/.exec(text.trim());
  if (!m) return null;
  const arg = (m[1] ?? '').trim();
  const quoted = /^(["'])([\s\S]*)\1$/.exec(arg);
  return quoted ? quoted[2]! : arg;
}

/**
 * Why a directory text is refused, or the text (trimmed). One line, no control character, no invisible format or
 * default-ignorable character, no space character but U+0020 (what the user sees is exactly the path resolved), at
 * most {@link CD_PATH_LIMIT} characters.
 */
export function checkCdPath(text: unknown): { path: string } | { refused: string } {
  if (typeof text !== 'string') return { refused: 'Give a directory: /cd <directory>' };
  const path = text.trim();
  if (!path) return { refused: 'Give a directory: /cd <directory>' };
  if (path.length > CD_PATH_LIMIT) return { refused: `A directory is at most ${CD_PATH_LIMIT} characters` };
  if (/[\n\r\u0085\u2028\u2029]/.test(path)) return { refused: 'A directory is one line' };
  // eslint-disable-next-line no-control-regex -- the control characters are exactly what is refused
  if (/[\u0000-\u001f\u007f-\u009f]/.test(path)) return { refused: 'The directory holds a control character: retype it' };
  if (/[\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(path)) {
    return { refused: 'The directory holds an invisible formatting character: retype it' };
  }
  if (/(?:(?! )\p{Zs})/u.test(path)) return { refused: 'The directory holds a space character other than a plain space: retype it' };
  return { path };
}
