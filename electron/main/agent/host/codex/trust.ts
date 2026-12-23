/**
 * Loading a chosen root's project layer WITHOUT writing the user's trust list.
 *
 * Observed with codex-cli 0.173.0: app-server skips an untrusted project's
 * `.codex` layer, and `thread/start` with a writable sandbox records the project
 * as trusted in the user's config.toml by itself. A process-level override
 * (`-c projects={…}`) loads the layer and writes nothing. A per-thread `config`
 * override does not do both. The trust key is the repository root (the main
 * repository's for a linked worktree); the cwd is included because it alone
 * already stops the write.
 *
 * When codex writes (observed): a writable `thread/start` in a git repository
 * or a directory with a `.codex` layer, unless the projects table holds a
 * decision under exactly one of: the real cwd, the repository top level, the
 * main repository of a linked worktree.
 *
 * A project the user marked `untrusted` is an explicit rejection: never trusted.
 * The cockpit matches such entries more widely than codex does (see
 * {@link findRejection}); where codex would not recognise one (an untrusted
 * ancestor) and would record trust, a process-only `untrusted` override for the
 * repository stops the write and leaves the project layer disabled.
 */
import { dirname, sep } from 'node:path';
import { realPath, repoInfo } from '../repo';

export { repoInfo, type RepoInfo } from '../repo';

const unique = (paths: Array<string | null>): string[] => [...new Set(paths.filter((p): p is string => p !== null))];

/** The keys codex looks a project decision up under. */
export function codexKeys(cwd: string): string[] {
  const { real, top, main } = repoInfo(cwd);
  return unique([real, top, main]);
}

/** The keys the override trusts: {@link codexKeys} and the cwd as given. */
export function trustKeys(cwd: string): string[] {
  return unique([cwd, ...codexKeys(cwd)]);
}

type Projects = Record<string, { trust_level?: string } | undefined>;

const FOLD_CASE = process.platform === 'darwin' || process.platform === 'win32';

function normalise(path: string): string {
  let out = realPath(path).normalize('NFC');
  while (out.length > 1 && out.endsWith(sep)) out = out.slice(0, -1);
  return FOLD_CASE ? out.toLowerCase() : out;
}

/**
 * The first `untrusted` entry that covers this directory: equal to, or an
 * ancestor of, the cwd or its repository (including a bare repository and its
 * parent), however the entry spells the path. Null when there is none.
 */
export function findRejection(cwd: string, projects: Projects): string | null {
  const { real, top, main, common } = repoInfo(cwd);
  const targets = unique([real, top, main, common, common && dirname(common)]).map(normalise);
  for (const [key, project] of Object.entries(projects)) {
    if (project?.trust_level !== 'untrusted') continue;
    const k = normalise(key);
    const under = k.endsWith(sep) ? k : k + sep;
    if (targets.some((t) => t === k || t.startsWith(under))) return key;
  }
  return null;
}

/** `codex` arguments that set the trust level of `keys` for this process only. */
export function trustArgs(keys: readonly string[], level: 'trusted' | 'untrusted' = 'trusted'): string[] {
  // A JSON string is a valid TOML basic string.
  return ['-c', `projects={${keys.map((k) => `${JSON.stringify(k)}={trust_level="${level}"}`).join(',')}}`];
}
