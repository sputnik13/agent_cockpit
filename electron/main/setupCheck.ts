/**
 * The first-run setup check's lookup (docs/design/ui-ux-revamp.md, "First run"). For each tool
 * the app starts by name it walks the PATH main runs with (bootstrapped from the login shell in
 * `bootstrapPath`, so a Dock launch sees what a terminal sees) and reports the first regular,
 * executable file of that name. It runs nothing and changes nothing; the tool list is fixed here,
 * never taken from the renderer.
 */
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { join } from 'node:path';
import { SETUP_TOOLS, type SetupCheckResult } from '@shared/setupCheck';

/** The PATH's directories, in order, empty entries dropped. */
export function pathDirs(env: NodeJS.ProcessEnv): string[] {
  return (env.PATH ?? '').split(':').filter((d) => d.length > 0);
}

/**
 * The first executable called `name` on the PATH, or null. A directory of that name does not
 * count (unlike `resolveBin`, a plain X_OK check that a directory passes).
 */
export function findExecutable(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  for (const dir of pathDirs(env)) {
    const full = join(dir, name);
    try {
      if (!statSync(full).isFile()) continue;
      accessSync(full, fsConstants.X_OK);
      return full;
    } catch {
      /* absent here, or not executable */
    }
  }
  return null;
}

/** Look up every setup tool on the PATH. */
export function runSetupCheck(env: NodeJS.ProcessEnv = process.env): SetupCheckResult {
  return {
    tools: SETUP_TOOLS.map((name) => ({ name, path: findExecutable(name, env) })),
    pathDirs: pathDirs(env).length,
  };
}
