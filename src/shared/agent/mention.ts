/**
 * `@` file mentions in the agent composer (docs/design/agent-pane-controls.md "File mentions"). The search runs on
 * the session's host (the helper's `agent-files`, confined to the session's directory); this module is the one place
 * that says what a listed path may look like, how the composer finds the `@word` being typed and what text a chosen
 * file becomes. The message carries only that text: the cockpit never reads or sends a mentioned file's contents.
 */
import type { MentionFile } from './types';

/** Most files one search answers with. */
export const MENTION_RESULTS_LIMIT = 50;
/** Longest search text (what follows the `@`). */
export const MENTION_QUERY_LIMIT = 200;
/** Longest path a mention may name. */
export const MENTION_PATH_LIMIT = 1024;

/**
 * Control characters (C0, DEL, C1), every Unicode format character (bidi controls, zero-width characters, tags, BOM),
 * a lone surrogate, and the letters that draw as nothing (Hangul fillers, the braille blank, the Mongolian vowel
 * separator): a path holding one could show as another path, so it is never offered. The helper refuses the same.
 */
// eslint-disable-next-line no-control-regex
export const HIDDEN_TEXT = /[\u0000-\u001f\u007f-\u009f\p{Cf}\p{Cs}\u115f\u1160\u180e\u2800\u3164\uffa0]/u;

/**
 * The only names starting with `.` a mention may name (repository metadata that holds no credentials); the helper
 * lists no other (`.env`, `.aws`, `.ssh` are never offered). Kept equal to the helper's `filesDotAllowed`.
 */
export const MENTION_DOT_ALLOWED: ReadonlySet<string> = new Set(['.github', '.gitignore', '.gitattributes', '.editorconfig']);

/**
 * A path relative to the session's directory that stays inside it: not empty, no leading `/` or `~`, no `\`, no
 * `.` or `..` or empty segment, no segment starting with `.` other than {@link MENTION_DOT_ALLOWED}, no quote, no
 * colon (Claude reads `@server:resource` as an MCP resource), no hidden character, bounded.
 */
export function isMentionPath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length === 0 || path.length > MENTION_PATH_LIMIT) return false;
  if (path.startsWith('/') || path.startsWith('~') || /[\\":]/.test(path) || HIDDEN_TEXT.test(path)) return false;
  return path.split('/').every((seg) => seg !== '' && (!seg.startsWith('.') || MENTION_DOT_ALLOWED.has(seg)));
}

/** The files of a search answer that are safe to offer, at most {@link MENTION_RESULTS_LIMIT}, duplicates dropped. */
export function checkMentionFiles(raw: unknown): MentionFile[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: MentionFile[] = [];
  for (const f of raw) {
    if (out.length >= MENTION_RESULTS_LIMIT) break;
    const path = (f as { path?: unknown } | null)?.path;
    if (!isMentionPath(path) || seen.has(path)) continue;
    seen.add(path);
    out.push({ path, dir: (f as { dir?: unknown }).dir === true });
  }
  return out;
}

/** The text a chosen file becomes in the message: `@path`, quoted when the path holds a space; a directory ends in `/`. */
export function mentionText(file: MentionFile): string {
  const path = file.dir ? `${file.path}/` : file.path;
  return /\s/.test(path) ? `@"${path}"` : `@${path}`;
}

/**
 * The `@word` the caret is in or right after: an `@` at the start or after whitespace, followed by non-space text up
 * to the caret. Null when the caret is not in one (an e-mail address, `a@b`, is not a mention, nor is `@server:x`).
 */
export function mentionAt(draft: string, caret: number): { start: number; query: string } | null {
  if (caret < 0 || caret > draft.length) return null;
  let i = caret - 1;
  while (i >= 0 && !/\s/.test(draft[i]!) && draft[i] !== '@') i -= 1;
  if (i < 0 || draft[i] !== '@') return null;
  if (i > 0 && !/\s/.test(draft[i - 1]!)) return null;
  const query = draft.slice(i + 1, caret);
  // `@server:resource` is Claude's MCP resource mention, not a file.
  if (query.length > MENTION_QUERY_LIMIT || query.startsWith('"') || query.includes(':')) return null;
  return { start: i, query };
}

/**
 * The draft with the `@word` at `start` (up to the end of that word) replaced by the chosen file's text and one space,
 * and where the caret goes after it.
 */
export function insertMention(draft: string, start: number, file: MentionFile): { text: string; caret: number } {
  let end = start + 1;
  while (end < draft.length && !/\s/.test(draft[end]!)) end += 1;
  const token = `${mentionText(file)} `;
  const rest = draft.slice(end).replace(/^ /, '');
  return { text: `${draft.slice(0, start)}${token}${rest}`, caret: start + token.length };
}
