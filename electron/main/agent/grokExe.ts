/**
 * Where grok is on THIS computer (docs/design/unified-tabs.md "Grok in a terminal tab"): the `PATH` the app
 * bootstrapped first, then grok's own install directory and `~/.local/bin`, and nothing else. The first regular,
 * executable file wins, and the path is kept as found (never resolved: grok's launcher points at a versioned file
 * that a self-update replaces). `agent` and `cursor-agent`, other names of the same binary, are never looked up.
 * Nothing is ever run here.
 */
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';

export const GROK_NOT_FOUND = 'grok was not found on this computer';

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The grok executable's path, or null. A relative or empty `PATH` entry is skipped. */
export async function findGrokExe(
  env: NodeJS.ProcessEnv = process.env,
  home: string = env.HOME || homedir(),
): Promise<string | null> {
  const dirs = [
    ...(env.PATH ?? '').split(delimiter),
    ...(isAbsolute(home) ? [join(home, '.grok', 'bin'), join(home, '.local', 'bin')] : []),
  ];
  for (const dir of dirs) {
    if (!isAbsolute(dir)) continue;
    // Not `join`: it would rewrite a directory with `..` behind a link into another file.
    const candidate = `${dir.replace(/\/+$/, '')}/grok`;
    if (await isExecutableFile(candidate)) return candidate;
  }
  return null;
}
