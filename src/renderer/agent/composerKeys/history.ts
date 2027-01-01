/**
 * Recall of sent messages in the message box (docs/design/ui-pane-keybindings.md "History recall" and "Reverse
 * search"), as pure state. Entries are newest first, the project's own (main keeps them, `prompt-history:*`).
 *
 * Browsing: Up takes the box to the previous sent message, setting the draft aside; Down walks back towards the newest
 * and, past it, restores the draft as it was. Editing a recalled message ends the browse (the edited text is the new
 * draft; undo can still bring the recalled text back). The navigator only says WHAT the box should hold; the hook
 * puts it there through the edit seam, so every recall is a step of the box's own undo history.
 */

export interface Browse {
  /** The entry shown (an index into the entries, newest first), or -1: the box holds the user's own draft. */
  index: number;
  /** The draft set aside by the first Up. */
  saved: string;
  /** The text the navigator last put in the box: a box that holds anything else was edited. */
  shown: string;
}

export const NOT_BROWSING: Browse = { index: -1, saved: '', shown: '' };

/** Whether the box still holds, unedited, the entry the navigator put there. */
export function isUneditedRecall(b: Browse, text: string): boolean {
  return b.index >= 0 && text === b.shown;
}

export interface Step {
  browse: Browse;
  /** What the box should now hold. */
  text: string;
}

/** Up: the previous (older) sent message, or null when there is none (the key is then left alone). */
export function historyUp(b: Browse, entries: readonly string[], text: string): Step | null {
  const browsing = isUneditedRecall(b, text);
  const from = browsing ? b.index : -1;
  const next = from + 1;
  if (next >= entries.length) return null;
  const entry = entries[next]!;
  return { browse: { index: next, saved: browsing ? b.saved : text, shown: entry }, text: entry };
}

/** Down: the next (newer) message, the draft set aside past the newest, or null when not browsing. */
export function historyDown(b: Browse, entries: readonly string[], text: string): Step | null {
  if (!isUneditedRecall(b, text)) return null;
  const next = b.index - 1;
  if (next < 0) return { browse: NOT_BROWSING, text: b.saved };
  const entry = entries[next];
  if (entry === undefined) return { browse: NOT_BROWSING, text: b.saved };
  return { browse: { index: next, saved: b.saved, shown: entry }, text: entry };
}

// ---- Reverse search

/** Smart case: a query with a capital letter matches case; one without does not. */
function caseFold(query: string): boolean {
  return query === query.toLowerCase();
}

/** Where `query` first occurs in `entry` (smart case), or null. An empty query matches at 0 with length 0. */
export function matchRange(entry: string, query: string): [number, number] | null {
  if (query.length === 0) return [0, 0];
  const at = caseFold(query)
    ? entry.toLowerCase().indexOf(query.toLowerCase())
    : entry.indexOf(query);
  return at === -1 ? null : [at, at + query.length];
}

/** The first entry at or after `from` (going older) that matches, or null. */
export function findOlder(entries: readonly string[], query: string, from: number): number | null {
  for (let i = Math.max(0, from); i < entries.length; i += 1)
    if (matchRange(entries[i]!, query)) return i;
  return null;
}

/** The first entry at or before `from` (going newer) that matches, or null. */
export function findNewer(entries: readonly string[], query: string, from: number): number | null {
  for (let i = Math.min(entries.length - 1, from); i >= 0; i -= 1)
    if (matchRange(entries[i]!, query)) return i;
  return null;
}

export interface Search {
  query: string;
  /** The entry shown, or -1: none yet (no entries, or nothing ever matched). */
  index: number;
  /** The query has no match from where the search stands: the last match stays on screen. */
  failed: boolean;
  /** The draft as it was when the search opened (Escape restores it). */
  saved: string;
}

/** Open a search: with an empty query the newest entry is shown. */
export function openSearch(entries: readonly string[], draft: string): Search {
  return { query: '', index: entries.length > 0 ? 0 : -1, failed: false, saved: draft };
}

/** The query changed: keep the shown entry when it still matches, else the next older one that does. */
export function searchQuery(s: Search, entries: readonly string[], query: string): Search {
  const at = findOlder(entries, query, Math.max(0, s.index));
  if (at === null) return { ...s, query, failed: true };
  return { ...s, query, index: at, failed: false };
}

/** C-r / Up: the next older match. With none, the search stays where it is and says no match. */
export function searchOlder(s: Search, entries: readonly string[]): Search {
  const at = findOlder(entries, s.query, s.index + 1);
  return at === null ? { ...s, failed: true } : { ...s, index: at, failed: false };
}

/** C-s / Down: the next newer match. */
export function searchNewer(s: Search, entries: readonly string[]): Search {
  if (s.index <= 0) return { ...s, failed: s.index < 0 || !matchRange(entries[0] ?? '', s.query) };
  const at = findNewer(entries, s.query, s.index - 1);
  return at === null ? { ...s, failed: true } : { ...s, index: at, failed: false };
}

/** The text a search shows and would put in the box, or null (nothing matched yet). */
export function searchText(s: Search, entries: readonly string[]): string | null {
  return s.index >= 0 ? (entries[s.index] ?? null) : null;
}

/** "3 of 12": the shown match's place among all matches, newest first. */
export function matchCount(
  s: Search,
  entries: readonly string[],
): { position: number; total: number } {
  let total = 0;
  let position = 0;
  entries.forEach((e, i) => {
    if (!matchRange(e, s.query)) return;
    total += 1;
    if (i === s.index) position = total;
  });
  return { position, total };
}
