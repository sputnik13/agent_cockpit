import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { shellQuote } from '@shared/shell/quote';
import { remoteCommand } from '../../agent/host/broker/spawn';
import { scopedDaemonStart } from './envLauncher';
import { probeRemoteDirectory } from './index';
import { RemoteMuxLauncher, ensureDaemonCommand } from './mux';
import type { ProvisionSession, RemoteTransport } from './transportTypes';

vi.mock('electron', () => ({ app: { isPackaged: false } }));

/** An independent oracle: the literal `'` -> `'\''` rule, written without the code under test. */
const oracle = (s: string): string => `'${s.split(`'`).join(`'\\''`)}'`;

const ADVERSARIAL: [string, string][] = [
  ['empty', ''],
  ['plain', 'abc'],
  ['space', 'a b'],
  ['single quote', `it's`],
  ['only quote', `'`],
  ['adjacent quotes', `''x''`],
  ['double quote', 'say "hi"'],
  ['dollar', '$HOME ${X} $(id)'],
  ['backtick', '`id`'],
  ['backslash', 'a\\b\\\\'],
  ['backslash quote', `\\'`],
  ['newline', 'a\nb\r\nc'],
  ['shell metacharacters', 'a; rm -rf ~ | b && c > d'],
  ['glob and tilde', '*?[a]~'],
  ['unicode', 'héllo 日本語 🚀 ‮'],
  ['control bytes', '\t\u0001\u007f'],
];

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

/** What a POSIX shell reads back from a quoted word (proves it is one inert word). */
function shellReads(word: string): string {
  const r = spawnSync('/bin/sh', ['-c', `printf %s ${word}`], { encoding: 'utf8' });
  return r.stdout;
}

async function muxBridgeCommand(socketPath: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'quote-sites-'));
  roots.push(root);
  const filename = 'cockpit-mux-0.1.0-linux-amd64';
  await writeFile(join(root, filename), 'bin');
  await writeFile(
    join(root, 'manifest.json'),
    JSON.stringify({
      version: '0.1.0',
      binaries: [{ os: 'linux', arch: 'amd64', filename, sha256: createHash('sha256').update('bin').digest('hex') }],
    }),
  );
  const session: ProvisionSession = {
    exists: vi.fn(async () => false),
    mkdirp: vi.fn(async () => {}),
    uploadExecutable: vi.fn(async () => {}),
    replaceExecutable: vi.fn(async () => {}),
    end: vi.fn(),
  };
  const channel = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() };
  const execStream = vi.fn(async (_c: string) => channel);
  const fake = {
    exec: vi.fn(async (c: string) => ({ stdout: c === 'uname -sm' ? 'Linux x86_64\n' : '', stderr: '', code: 0 })),
    beginProvision: vi.fn(async () => session),
    execStream,
  };
  await new RemoteMuxLauncher(fake as unknown as RemoteTransport, root).launch(socketPath);
  return execStream.mock.calls[0]![0];
}

describe('shell quoting at every call site is the one POSIX single-quote rule', () => {
  it.each(ADVERSARIAL)('shared shellQuote: %s', (_n, input) => {
    expect(shellQuote(input)).toBe(oracle(input));
    expect(shellReads(shellQuote(input))).toBe(input);
  });

  it.each(ADVERSARIAL)('broker remoteCommand quotes helper and every argument: %s', (_n, input) => {
    const cmd = remoteCommand(`/h/${input}`, ['agent-stop', input]);
    expect(cmd.endsWith(` ${oracle(`/h/${input}`)} ${oracle('agent-stop')} ${oracle(input)}`)).toBe(true);
    expect(cmd.startsWith('exec /bin/sh -c ')).toBe(true);
  });

  it.each(ADVERSARIAL)('remote directory probe quotes the script and the path: %s', async (_n, input) => {
    const dir = `/${input}`;
    const exec = vi.fn(async (_c: string, _o?: unknown) => ({ stdout: '', stderr: '', code: 1 }));
    await probeRemoteDirectory({ exec } as unknown as Pick<RemoteTransport, 'exec'>, dir);
    expect(exec.mock.calls[0]![0]).toBe(`exec /bin/sh -c ${oracle('cd -- "$0" && pwd -P')} ${oracle(dir)}`);
  });

  it.each(ADVERSARIAL)('env launcher quotes the whole script as one word: %s', (_n, input) => {
    const cmd = scopedDaemonStart({ scopeUnit: 'u', memoryMaxMb: 1 }, `daemon ${input}`);
    expect(cmd.startsWith('sh -c ')).toBe(true);
    const word = cmd.slice('sh -c '.length);
    const script = shellReads(word);
    expect(word).toBe(oracle(script));
    expect(script).toContain(`exec daemon ${input}`);
  });

  it.each(ADVERSARIAL)('mux daemon start quotes the source hash: %s', (_n, input) => {
    const cmd = ensureDaemonCommand('./.agent-cockpit/cockpit-mux-x', `h${input}`);
    expect(cmd).toContain(`!= ${oracle(`h${input}`)}; then exit 42; fi;`);
  });

  it.each(ADVERSARIAL)('mux bridge quotes the socket path: %s', async (_n, input) => {
    const cmd = await muxBridgeCommand(`/${input}`);
    expect(cmd.endsWith(` bridge --socket ${oracle(`/${input}`)}`)).toBe(true);
  });
});
