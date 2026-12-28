import { execFile } from 'node:child_process';

/** The first line of `<bin> --version`, trimmed ('' when there is no output); rejects when it cannot run. */
export function firstLineVersion(bin: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(bin, ['--version'], { timeout: 10_000 }, (err, stdout) =>
      err ? reject(err) : resolve(String(stdout).trim().split('\n')[0] ?? ''),
    );
  });
}
