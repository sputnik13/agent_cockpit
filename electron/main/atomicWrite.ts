/**
 * The one way a profile JSON file is replaced: write a temp file of its own beside the target, then rename it into
 * place (same directory, so the rename is atomic). The temp name is unique per write, so two writers (two processes
 * on one profile, or two stores on one file) never share a half-written temp; the temp is created exclusively (`wx`)
 * so a leftover or planted file is never written through, and it is removed when the write or the rename fails.
 * `mode` applies to a newly created file (the temp, which becomes the target); omitted, the process umask decides,
 * as with a plain `writeFileSync`. The caller creates the parent directory when it needs to.
 */
import { randomUUID } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';

export interface AtomicWriteOptions {
  mode?: number;
}

export function writeFileAtomicSync(path: string, text: string, options: AtomicWriteOptions = {}): void {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, text, { encoding: 'utf8', flag: 'wx', ...(options.mode === undefined ? {} : { mode: options.mode }) });
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}
