/**
 * The one rule for a session title the user gives an agent tab (the pane's `/rename`, a rename from the tab strip):
 * what the tab shows and what the harness's own session is titled are both this cleaned text, the same on this
 * machine and on a remote host.
 *
 * Control and format characters (`\p{Cc}`, `\p{Cf}`: newlines, tabs, C1, bidi and zero-width marks) and a lone
 * surrogate become spaces, every run of white space one space, the ends trimmed. An empty result, or one longer than
 * {@link SESSION_TITLE_LIMIT} UTF-16 units, is refused rather than cut, so what is stored is what was asked for.
 *
 * The remote helper's `agent-rename` (`remote-helper/agent_rename.go` `renameTitle`) applies the same rule to what
 * it is sent; both read `fixtures/session-title.json`, so a cleaned title is stored unchanged there.
 */

/** Longest title taken, in UTF-16 units (what the host command parser accepts, `hostProtocol.ts` `rename`). */
export const SESSION_TITLE_LIMIT = 200;

// Go's `unicode.IsSpace` set, so a title cleaned here is stored unchanged by the helper's `strings.Fields`. The ASCII
// ones and U+0085 are also controls (already a space after the first replace here, listed so the set is Go's whole
// set); the rest (U+00A0, U+1680, U+2000 to U+200A inclusive, U+2028, U+2029, U+202F, U+205F, U+3000) are separators
// no control or format class reaches. U+200B is a format character, not a space, and is replaced by the first step.
const SPACE_RUN = /[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/g;

/** The title as stored: control, format and lone surrogate characters as spaces, white space collapsed, trimmed. */
export function cleanSessionTitle(raw: string): string {
  return raw.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, ' ').replace(SPACE_RUN, ' ').trim();
}

export type SessionTitleCheck = { title: string } | { refused: 'empty' | 'too-long'; text: string };

/** The cleaned title, or why it is refused (nothing left, or over {@link SESSION_TITLE_LIMIT}). */
export function checkSessionTitle(raw: string): SessionTitleCheck {
  const title = cleanSessionTitle(raw);
  if (!title) return { refused: 'empty', text: 'Give the session a name' };
  if (title.length > SESSION_TITLE_LIMIT) {
    return { refused: 'too-long', text: `A session name is at most ${SESSION_TITLE_LIMIT} characters` };
  }
  return { title };
}
