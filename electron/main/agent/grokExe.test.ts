// @vitest-environment node
/** The grok executable rule (T16) and availability from it (T23), with a stand-in that records every start. */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findGrokExe, GROK_NOT_FOUND } from './grokExe';
import { probeHarnesses } from './harnessInfo';

let root: string;
let ran: string;

/** A stand-in `grok` at `<root>/<dir>/grok`; running it leaves a mark. */
function standIn(dir: string, mode = 0o755): string {
  mkdirSync(join(root, dir), { recursive: true });
  const exe = join(root, dir, 'grok');
  writeFileSync(exe, `#!/bin/sh\necho "$@" >> '${ran}'\n`);
  chmodSync(exe, mode);
  return exe;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ac-grok-exe-'));
  ran = join(root, 'ran');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const env = (...dirs: string[]): NodeJS.ProcessEnv => ({ PATH: dirs.join(':') });

describe('findGrokExe (T16)', () => {
  it('takes PATH first, then only the two fixed directories, and keeps the path as found', async () => {
    const onPath = standIn('bin');
    const own = standIn('home/.grok/bin');
    const local = standIn('home/.local/bin');
    const home = join(root, 'home');
    expect(await findGrokExe(env(join(root, 'bin')), home)).toBe(onPath);
    expect(await findGrokExe(env(), home)).toBe(own);
    rmSync(own);
    expect(await findGrokExe(env(), home)).toBe(local);
    rmSync(local);
    standIn('home/bin');
    expect(await findGrokExe(env(), home)).toBeNull();
  });

  it('skips a relative PATH entry, a directory named grok and a file that cannot be executed', async () => {
    mkdirSync(join(root, 'dir', 'grok'), { recursive: true });
    standIn('noexec', 0o644);
    // Reachable from the working directory, so only the rule skips it.
    standIn('relative');
    const good = standIn('good');
    expect(await findGrokExe(env(relative(process.cwd(), join(root, 'relative')), join(root, 'dir'), join(root, 'noexec'), join(root, 'good')), join(root, 'none'))).toBe(good);
  });
});

describe('grok availability (T23)', () => {
  it('comes from the executable rule, with nothing run', async () => {
    standIn('bin');
    vi.stubEnv('PATH', join(root, 'bin'));
    vi.stubEnv('HOME', join(root, 'none'));
    expect((await probeHarnesses()).grok).toEqual({ available: true });
    expect(existsSync(ran)).toBe(false);
    vi.stubEnv('PATH', join(root, 'none'));
    const found = await probeHarnesses();
    expect(found.grok).toEqual({ available: false, reason: GROK_NOT_FOUND });
    expect(found.codex).toBeDefined();
  });
});
