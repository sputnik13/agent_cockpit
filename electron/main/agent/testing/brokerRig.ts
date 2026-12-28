/**
 * Shared test support for the suites that run a REAL helper broker (`remote-helper`, built here) with a stand-in
 * harness script on a test-only PATH: the build of the helper, the install of a fake binary, the polling wait,
 * the broker clean-up and the remote stand-in (a fake login shell over a local exec channel). Each test file keeps
 * its own fake harness script; only what was copied between files lives here.
 */
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { RemoteTransport } from '../../providers/remote/transportTypes';
import { BrokerClient, RemoteBrokerSpawn } from '../host/broker';
import { CLAUDE_MIN_VERSION } from '@shared/agent/claude';

/** The repository root, from this file (`electron/main/agent/testing`). */
const REPO = resolve(__dirname, '../../../..');

/** Build the helper from `remote-helper` into `out` (the Go build cache is shared by every suite). */
export function buildHelper(out: string): void {
  execFileSync('go', ['build', '-o', out, '.'], {
    cwd: join(REPO, 'remote-helper'),
    env: { ...process.env, GOCACHE: '/tmp/gocache-broker' },
  });
}

/**
 * What a stand-in `claude` prints for `--version`: the floor this app sends, which the helper checks at every start
 * (`checkClaude`). Every stand-in `claude` a real helper starts answers it before anything else.
 */
export const FAKE_CLAUDE_VERSION = `${CLAUDE_MIN_VERSION} (Claude Code)`;
/** That answer as the first line of a stand-in `claude` written in sh. */
export const FAKE_CLAUDE_VERSION_SH = `[ "$1" = --version ] && { echo '${FAKE_CLAUDE_VERSION}'; exit 0; }`;
/** And of one written for node. */
export const FAKE_CLAUDE_VERSION_NODE = `if (process.argv[2] === '--version') { console.log('${FAKE_CLAUDE_VERSION}'); process.exit(0); }`;

/** Write an executable stand-in harness script as `dir/name`. */
export function installFake(dir: string, name: string, script: string): void {
  writeFileSync(join(dir, name), script);
  chmodSync(join(dir, name), 0o755);
}

/** Poll until `pred` holds; throw `timed out waiting for <what>` (plus `detail()`) after `ms`. */
export const until = async (
  pred: () => boolean | Promise<boolean>,
  what: string,
  ms = 12_000,
  intervalMs = 25,
  detail?: () => string,
): Promise<void> => {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}${detail ? detail() : ''}`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
};

/** Stop every broker the client's profile still lists (a failed test must not leave one running). */
export async function stopBrokers(client: BrokerClient): Promise<void> {
  for (const b of await client.list().catch(() => [])) await client.stop(b.id).catch(() => undefined);
}

/** Remove the helper's state directory of a profile hash. */
export function removeBrokerState(hash: string): void {
  rmSync(join(`/tmp/cockpit-agent-${process.getuid?.()}`, hash.slice(0, 16)), { recursive: true, force: true });
}

/**
 * The remote stand-in: the exact command line a remote exec channel runs, on this machine, with the minimal PATH of an
 * exec channel. A fake login shell (named like a POSIX one, as the helper requires) puts `harnessBin` on PATH, as a
 * profile does, and appends a line to `<work>/shell.log` each time it is asked to be a login shell.
 */
export function remoteStandIn(work: string, helper: string, hash: string, harnessBin: string): { remoteEnv: NodeJS.ProcessEnv; remoteClient: BrokerClient } {
  const shbin = join(work, 'shbin');
  mkdirSync(shbin);
  const loginShell = join(shbin, 'bash');
  writeFileSync(
    loginShell,
    `#!/bin/sh\n[ "$1" = -lc ] || exit 9\nshift\necho login >> ${join(work, 'shell.log')}\nexport PATH="${harnessBin}:$PATH"\nexec /bin/sh -c "$@"\n`,
  );
  chmodSync(loginShell, 0o755);
  const remoteEnv: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin', HOME: work, SHELL: loginShell };
  const transport = {
    execStream: async (command: string) => {
      const child = spawn('/bin/sh', ['-c', command], { env: remoteEnv, stdio: ['pipe', 'pipe', 'pipe'] });
      child.stdin.on('error', () => undefined);
      return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr };
    },
  } as unknown as RemoteTransport;
  return { remoteEnv, remoteClient: new BrokerClient(new RemoteBrokerSpawn(transport, helper), hash) };
}
