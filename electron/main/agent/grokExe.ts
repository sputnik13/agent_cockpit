/**
 * Where grok is on THIS computer (docs/design/unified-tabs.md "Grok in a terminal tab"): `grok` in the `PATH` the app
 * bootstrapped first, then grok's own install directory and `~/.local/bin`, and nothing else. The first regular,
 * executable file wins, and the path is kept as found (never resolved: grok's launcher points at a versioned file
 * that a self-update replaces). Only when no `grok` is found anywhere, `agent` is looked for in the same places and
 * taken only when its real path says what it is ({@link classifyAgentReal}): under `<home>/.grok/` it is the unified
 * product, grok itself; in the older Cursor agent's install layout it is that agent, which runs only in a terminal tab
 * (`legacyCursorAgent`); anything else is another program and ignored. `cursor-agent` is never looked up. Nothing is
 * ever run here. The helper holds the same rule (`findGrokInstall` in `remote-helper/agent_grok.go`).
 */
import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';

export const GROK_NOT_FOUND = 'grok was not found on this computer';

/** grok as found: the path a pane runs, and whether it is the older Cursor agent (a terminal tab only). */
export interface GrokExe {
  exe: string;
  legacyCursorAgent?: true;
}

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * What an `agent` is, from its real path alone: `grok` (the unified product, under `<home>/.grok/`), `legacy` (the
 * older Cursor agent: `…/cursor-agent/versions/<version starting with a digit>/cursor-agent`), or null (another
 * program). `homes` are the home directory as given and as resolved. The helper's `classifyAgent` is the same rule.
 */
export function classifyAgentReal(real: string, homes: readonly string[]): 'grok' | 'legacy' | null {
  for (const home of homes) {
    if (isAbsolute(home) && real.startsWith(`${home.replace(/\/+$/, '')}/.grok/`)) return 'grok';
  }
  if (basename(real) !== 'cursor-agent') return null;
  const version = dirname(real);
  const versions = dirname(version);
  return basename(versions) === 'versions' && basename(dirname(versions)) === 'cursor-agent' && /^[0-9]/.test(basename(version))
    ? 'legacy'
    : null;
}

/** The candidates for a name, in order. A relative or empty `PATH` entry is skipped. */
function candidates(name: string, env: NodeJS.ProcessEnv, home: string): string[] {
  const dirs = [
    ...(env.PATH ?? '').split(delimiter),
    ...(isAbsolute(home) ? [join(home, '.grok', 'bin'), join(home, '.local', 'bin')] : []),
  ];
  // Not `join`: it would rewrite a directory with `..` behind a link into another file.
  return dirs.filter((dir) => isAbsolute(dir)).map((dir) => `${dir.replace(/\/+$/, '')}/${name}`);
}

/** The grok executable by the rule above, or null. */
export async function findGrokExe(env: NodeJS.ProcessEnv = process.env, home: string = env.HOME || homedir()): Promise<GrokExe | null> {
  for (const candidate of candidates('grok', env, home)) {
    if (await isExecutableFile(candidate)) return { exe: candidate };
  }
  const homes = isAbsolute(home) ? [home, await realpath(home).catch(() => home)] : [];
  for (const candidate of candidates('agent', env, home)) {
    if (!(await isExecutableFile(candidate))) continue;
    const real = await realpath(candidate).catch(() => null);
    const kind = real === null ? null : classifyAgentReal(real, homes);
    if (kind === 'grok') return { exe: candidate };
    if (kind === 'legacy') return { exe: candidate, legacyCursorAgent: true };
  }
  return null;
}
