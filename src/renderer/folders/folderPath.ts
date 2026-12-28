/**
 * Path arithmetic of the folder field (docs/design/unified-tabs.md "Choosing a folder"): what a typed path lists,
 * what a completion or "go to the parent" turns it into, and how a listing is narrowed by what was typed. Absolute
 * POSIX paths only; nothing here reads anything.
 */

/** Most completions shown at once (the list scrolls; a longer listing is narrowed by typing). */
export const COMPLETION_LIMIT = 50;

/** `/a/b/` and `/a/b` are one folder; `/` stays `/`. */
export const trimFolder = (path: string): string => path.trim().replace(/\/+$/, '') || '/';

/**
 * What a typed path lists: the folder up to its last `/` and the name being typed after it. `/a/b` lists `/a`
 * narrowed by `b`; `/a/b/` lists `/a/b`; null for a path that is not absolute (nothing to list).
 */
export function splitTyped(typed: string): { parent: string; prefix: string } | null {
  const path = typed.trimStart();
  if (!path.startsWith('/')) return null;
  const at = path.lastIndexOf('/');
  return { parent: path.slice(0, at).replace(/\/+$/, '') || '/', prefix: path.slice(at + 1) };
}

/** `name` inside `parent`, ending in `/` so the field lists what is inside it next. */
export const completeTo = (parent: string, name: string): string => `${parent === '/' ? '' : parent}/${name}/`;

/** The parent of what is typed, ending in `/` (its folders are listed); `/` is its own parent. */
export function parentOfTyped(typed: string): string {
  const cur = trimFolder(typed);
  if (!cur.startsWith('/') || cur === '/') return '/';
  const up = cur.slice(0, cur.lastIndexOf('/'));
  return up === '' ? '/' : `${up}/`;
}

/**
 * The folder names a typed name narrows a listing to: names that start with it first, then names that contain it,
 * each group in the listing's order, ignoring case. A dot name is offered only once a dot is typed.
 */
export function narrowFolders(names: readonly string[], prefix: string): string[] {
  const want = prefix.toLowerCase();
  const shown = names.filter((n) => prefix.startsWith('.') || !n.startsWith('.'));
  const starts = shown.filter((n) => n.toLowerCase().startsWith(want));
  const holds = want ? shown.filter((n) => !n.toLowerCase().startsWith(want) && n.toLowerCase().includes(want)) : [];
  return [...starts, ...holds].slice(0, COMPLETION_LIMIT);
}

/** The last name of a folder, for a short label; the whole path when it has none. */
export function folderName(path: string): string {
  const cur = trimFolder(path);
  return cur === '/' ? '/' : cur.slice(cur.lastIndexOf('/') + 1);
}
