// @vitest-environment node
/** The host's directory resolution for agent consent, run through a real local `sh` standing in for the host. */
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ExecResult } from './transportTypes';
import { resolveRemoteDirectory } from './index';

let base: string;
const commands: string[] = [];
const host = {
  exec: (command: string): Promise<ExecResult> =>
    new Promise((resolve) => {
      commands.push(command);
      // The host runs the command string through its shell, as sshd does.
      execFile('/bin/sh', ['-c', command], (err, stdout, stderr) =>
        resolve({ stdout, stderr, code: err ? ((err as { code?: number }).code ?? 1) : 0 }),
      );
    }),
};

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'rdir-')));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe('resolveRemoteDirectory', () => {
  it('resolves a symlink to the real directory, so consent is per real path', async () => {
    const real = join(base, 'real');
    mkdirSync(real);
    symlinkSync(real, join(base, 'link'));
    expect(await resolveRemoteDirectory(host, join(base, 'link'))).toBe(real);
  });

  it('takes any character in the path literally (spaces, quotes, $, backticks, ;)', async () => {
    const odd = join(base, `it's $HOME \`id\`; "x" & y`);
    mkdirSync(odd);
    expect(await resolveRemoteDirectory(host, odd)).toBe(odd);
  });

  it('refuses a missing directory, a file, and a relative path without asking the host', async () => {
    writeFileSync(join(base, 'file'), 'x');
    expect(await resolveRemoteDirectory(host, join(base, 'nope'))).toBeNull();
    expect(await resolveRemoteDirectory(host, join(base, 'file'))).toBeNull();
    const before = commands.length;
    expect(await resolveRemoteDirectory(host, 'relative/dir')).toBeNull();
    expect(commands.length).toBe(before);
  });
});
