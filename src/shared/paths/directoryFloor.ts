/**
 * The floor under a directory the app adopts as an extra root on a selection's or a session's behalf: the
 * extra watch of a selected directory (`SessionManager.setActiveWorktree`) and the directory an agent session
 * runs in, whose files its transcript links may open (`openLinkTarget` in `confine` mode). Such a directory is
 * never the filesystem root, the user's home directory, or a directory that contains the project root: any of
 * them would put the user's whole tree (dotfiles, keys, other projects) under a watcher or within reach of
 * untrusted text. One definition, so the two uses cannot drift.
 *
 * Lexical POSIX only: no filesystem access, so a symlink is not followed. A path that is not absolute cannot be
 * compared and is refused.
 */

/** Normalize an absolute POSIX path: collapse `//`, `.` and `..` (never above `/`), drop a trailing `/`. */
export function normalizeAbsolute(path: string): string {
  const out: string[] = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return `/${out.join('/')}`;
}

/**
 * Whether `dir` is too broad to adopt: not absolute, `/`, the user's home directory (`home`, when known: the
 * app's own host for a local project; null when unknown, e.g. a remote host's), or an ancestor of the project
 * root. A project root that is not absolute cannot rule out an ancestor, so every `dir` is refused then.
 */
export function isTooBroadDirectory(dir: string, projectRoot: string, home: string | null): boolean {
  if (!dir.startsWith('/') || !projectRoot.startsWith('/')) return true;
  const d = normalizeAbsolute(dir);
  if (d === '/') return true;
  if (home !== null && home.startsWith('/') && d === normalizeAbsolute(home)) return true;
  return normalizeAbsolute(projectRoot).startsWith(`${d}/`);
}
