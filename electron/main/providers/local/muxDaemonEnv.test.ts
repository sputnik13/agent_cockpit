/**
 * The environment the local mux daemon is started with. The daemon is shared by every local project of the profile
 * and outlives the app, so a callback variable in ITS environment would reach every project's panes: the launcher
 * spawns it with `withoutCallbackEnv()`, which drops `COCKPIT_CALLBACK_*` and `COCKPIT_CLI` (even ones put into
 * `process.env` after the startup scrub) and keeps everything else, the isolation overrides `COCKPIT_MUX_HOME`,
 * `COCKPIT_MUX_BIN` and `COCKPIT_MUX_EPHEMERAL` included.
 *
 * `spawn` and `execFile` are replaced: no daemon or binary runs. The spawn records its options and refuses, so the
 * launch stops there. The mux home is a temporary directory owned by this test.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  spawns: [] as Array<{ file: string; args: readonly string[]; options: { env?: NodeJS.ProcessEnv } }>,
}));

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => '/nonexistent-profile' } }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    // `muxSourceHash` runs `<binary> version` through a promisified execFile.
    execFile: (_file: string, _args: readonly string[], _opts: unknown, cb: (err: null, out: { stdout: string; stderr: string }) => void) =>
      cb(null, { stdout: 'source-hash\n', stderr: '' }),
    spawn: (file: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
      h.spawns.push({ file, args, options });
      throw new Error('spawn refused by test');
    },
  };
});

import { LocalMuxLauncher } from './mux';

const NAMES = [
  'COCKPIT_MUX_HOME',
  'COCKPIT_MUX_BIN',
  'COCKPIT_MUX_EPHEMERAL',
  'COCKPIT_CALLBACK_SOCK',
  'COCKPIT_CALLBACK_VERSION',
  'COCKPIT_CALLBACK_MUX_KEY',
  'COCKPIT_CLI',
  'AC_MUX_ENV_PROBE',
];
let saved: Record<string, string | undefined>;
let root: string;

beforeEach(async () => {
  h.spawns.length = 0;
  saved = Object.fromEntries(NAMES.map((n) => [n, process.env[n]]));
  root = await mkdtemp(join(tmpdir(), 'cockpit-mux-daemon-env-'));
  const binary = join(root, 'cockpit-mux');
  await writeFile(binary, '');
  process.env['COCKPIT_MUX_HOME'] = join(root, 'mux');
  process.env['COCKPIT_MUX_BIN'] = binary;
  process.env['COCKPIT_MUX_EPHEMERAL'] = '1';
  process.env['AC_MUX_ENV_PROBE'] = 'kept';
  // Values put into process.env after the startup scrub (an outer app's, or a bug's).
  process.env['COCKPIT_CALLBACK_SOCK'] = '/tmp/outer.sock';
  process.env['COCKPIT_CALLBACK_VERSION'] = '1';
  process.env['COCKPIT_CALLBACK_MUX_KEY'] = 'outer-key';
  process.env['COCKPIT_CLI'] = '/outer/cockpit';
});

afterEach(async () => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(root, { recursive: true, force: true });
});

describe('the local mux daemon environment', () => {
  it('carries no callback variable and keeps the mux overrides and everything else', async () => {
    await expect(new LocalMuxLauncher().launch()).rejects.toThrow('spawn refused by test');
    expect(h.spawns).toHaveLength(1);
    const env = h.spawns[0]!.options.env;
    expect(env).toBeDefined();
    expect(Object.keys(env!).filter((n) => n.startsWith('COCKPIT_CALLBACK_') || n === 'COCKPIT_CLI')).toEqual([]);
    expect(env).toMatchObject({
      COCKPIT_MUX_HOME: join(root, 'mux'),
      COCKPIT_MUX_BIN: join(root, 'cockpit-mux'),
      COCKPIT_MUX_EPHEMERAL: '1',
      AC_MUX_ENV_PROBE: 'kept',
    });
    if (process.env['PATH'] !== undefined) expect(env!['PATH']).toBe(process.env['PATH']);
    if (process.env['HOME'] !== undefined) expect(env!['HOME']).toBe(process.env['HOME']);
    // A copy: process.env itself is left as it was.
    expect(process.env['COCKPIT_CALLBACK_SOCK']).toBe('/tmp/outer.sock');
  });
});
