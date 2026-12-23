/**
 * The first-run setup check's lookup (docs/design/ui-ux-revamp.md, "First run"). For each tool
 * the app starts by name it walks the PATH main runs with (bootstrapped from the login shell in
 * `bootstrapPath`, so a Dock launch sees what a terminal sees) and reports the first regular,
 * executable file of that name. It runs nothing and changes nothing; the tool list is fixed here,
 * never taken from the renderer.
 */
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { SETUP_TOOLS, type SetupCheckResult } from '@shared/setupCheck';

/** The PATH's directories, in order, empty entries dropped. */
export function pathDirs(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const raw = env.PATH ?? env['Path'] ?? '';
  return raw.split(platform === 'win32' ? ';' : ':').filter((d) => d.length > 0);
}

/**
 * The first executable called `name` on the PATH, or null. A directory of that name does not
 * count (unlike `resolveBin`, a plain X_OK check that a directory passes). On Windows the names
 * in PATHEXT are tried and no execute bit is required.
 */
export function findExecutable(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const join = platform === 'win32' ? win32.join : posix.join;
  const exts =
    platform === 'win32'
      ? (env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((e) => e.length > 0)
      : [''];
  for (const dir of pathDirs(env, platform)) {
    for (const ext of exts) {
      const full = join(dir, name + ext);
      try {
        if (!statSync(full).isFile()) continue;
        if (platform !== 'win32') accessSync(full, fsConstants.X_OK);
        return full;
      } catch {
        /* absent here, or not executable */
      }
    }
  }
  return null;
}

/** Look up every setup tool on the PATH. */
export function runSetupCheck(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): SetupCheckResult {
  return {
    tools: SETUP_TOOLS.map((name) => ({ name, path: findExecutable(name, env, platform) })),
    pathDirs: pathDirs(env, platform).length,
  };
}
