/** Where a directory sits in git, read from the filesystem (no git process). */
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const read = (path: string): string | null => {
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    return null;
  }
};

/** Symlinks resolved and, on macOS, the on-disk letter case. */
export function realPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

export interface RepoInfo {
  real: string;
  /** Repository top level (a submodule's own), or null outside git. */
  top: string | null;
  /** Main repository of a linked worktree. */
  main: string | null;
  /** The shared git directory (a bare repository itself, for its worktrees). */
  common: string | null;
}

export function repoInfo(cwd: string): RepoInfo {
  const real = realPath(cwd);
  const info: RepoInfo = { real, top: null, main: null, common: null };
  for (let dir = real; ; dir = dirname(dir)) {
    const dot = join(dir, '.git');
    let stat;
    try {
      stat = statSync(dot);
    } catch {
      if (dirname(dir) === dir) return info;
      continue;
    }
    info.top = dir;
    if (stat.isDirectory()) info.common = dot;
    const gitDir = stat.isFile() ? /^gitdir:\s*(.+)$/m.exec(read(dot) ?? '')?.[1] : undefined;
    if (gitDir) {
      const abs = resolve(dir, gitDir);
      const common = read(join(abs, 'commondir'));
      info.common = common ? resolve(abs, common) : abs;
      if (common && basename(info.common) === '.git') info.main = dirname(info.common);
    }
    return info;
  }
}
