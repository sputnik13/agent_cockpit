/**
 * Sent-message history of the agent message box (docs/design/ui-pane-keybindings.md "History"): what is recorded and
 * how much is kept. Shared by main (the store, `electron/main/store/promptHistory.ts`) and the renderer (its read
 * cache), so both apply the same rule. History text is the user's own typing: it is never logged, never put in an
 * error message and never sent anywhere but the app's own profile.
 */

/** Entries kept per project; the oldest leaves first. */
export const PROMPT_HISTORY_LIMIT = 500;

/** A message longer than this (UTF-8 bytes) is not recorded. */
export const PROMPT_HISTORY_MAX_BYTES = 32 * 1024;

/** UTF-8 length of `text` without allocating a buffer (surrogate pairs count as four bytes). */
function utf8Bytes(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      n += 4;
      i += 1;
    } else n += 3;
  }
  return n;
}

/**
 * Whether a sent message is recorded: not blank, not starting with a space (the shell's `ignorespace` habit, a cheap
 * way to keep a pasted secret out), and not longer than {@link PROMPT_HISTORY_MAX_BYTES}.
 */
export function isRecordablePrompt(text: unknown): text is string {
  return (
    typeof text === 'string' &&
    text.trim() !== '' &&
    !text.startsWith(' ') &&
    !text.includes('\0') &&
    utf8Bytes(text) <= PROMPT_HISTORY_MAX_BYTES
  );
}

/** `entries` (newest first) with `text` recorded: a repeat moves to the newest place, the oldest past the limit leave. */
export function withRecordedPrompt(entries: readonly string[], text: string, limit = PROMPT_HISTORY_LIMIT): string[] {
  return [text, ...entries.filter((e) => e !== text)].slice(0, limit);
}
