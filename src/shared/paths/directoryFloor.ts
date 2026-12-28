/**
 * The floor under a directory the app adopts as an extra root on a selection's behalf: the extra watch of a
 * selected directory (`SessionManager.setActiveWorktree`). Such a directory is never the filesystem root, the
 * user's home directory, or a directory that contains the project root: any of them would put the user's whole
 * tree (dotfiles, keys, other projects) under a watcher. One definition, so its uses cannot drift.
 *
 * {@link isTooBroadWatchRoot} is the same floor for the watch of a location a project's panels show (a terminal's
 * folder, a pin, an agent's directory): held through `SessionManager.holdPanelLocation`, read, never watched.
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

/**
 * On a host whose home directory cannot be known (a remote one), a directory with fewer path segments than this is
 * too broad to watch as a panel location: `/`, `/home`, `/home/u`, `/Users/u`.
 */
export const UNKNOWN_HOME_MIN_SEGMENTS = 3;

/** The number of path segments of an absolute POSIX path (`/` is 0, `/home/u` is 2). */
export function segmentCount(dir: string): number {
  const d = normalizeAbsolute(dir);
  return d === '/' ? 0 : d.split('/').length - 1;
}

/**
 * Whether `dir` is too broad to WATCH as a location a project's panels show without it being a project's own folder
 * (a terminal's folder, a pin, an agent's directory): not absolute, `/`, the home directory when it is known (`home`,
 * the app's own host), an ancestor of ANY project folder on that host (`projectRoots`), or, where the home directory
 * cannot be known (`homeUnknown`, a remote host), a directory of fewer than {@link UNKNOWN_HOME_MIN_SEGMENTS}
 * segments. Such a location is still read; it only gets no watcher, which would walk the whole tree under it.
 *
 * A project root that is not absolute cannot be compared and is skipped (it never widens what is watched: the other
 * rules still apply).
 */
export function isTooBroadWatchRoot(
  dir: string,
  projectRoots: readonly string[],
  host: { home: string | null; homeUnknown: boolean },
): boolean {
  if (!dir.startsWith('/')) return true;
  const d = normalizeAbsolute(dir);
  if (d === '/') return true;
  if (host.home !== null && host.home.startsWith('/') && d === normalizeAbsolute(host.home)) return true;
  if (host.homeUnknown && segmentCount(d) < UNKNOWN_HOME_MIN_SEGMENTS) return true;
  return projectRoots.some((root) => root.startsWith('/') && normalizeAbsolute(root).startsWith(`${d}/`));
}
