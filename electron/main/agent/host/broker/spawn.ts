import { spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { shellQuote } from '@shared/shell/quote';
import type { RemoteTransport } from '../../../providers/remote/transportTypes';

/** A running helper command: raw bytes in and out. */
export interface BrokerChannel {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  /** Ends the command now (SIGTERM locally; the channel is destroyed remotely). */
  kill(): void;
}

/**
 * How helper subcommands are run: the one place that differs between a local and a
 * remote helper. Both give a duplex channel of raw bytes; nothing else is assumed (a
 * remote exec channel reports no exit code, so success is read from the JSON a command
 * prints).
 */
export interface BrokerSpawn {
  /** The helper runs on another machine (so the files it reads are that machine's). */
  readonly remote?: boolean;
  open(argv: readonly string[]): Promise<BrokerChannel>;
}

/**
 * Runs the helper as a child of the app. It gets the app's own environment, which the
 * broker then hands to the harness; a remote helper gets the user's login environment
 * instead.
 */
export class LocalBrokerSpawn implements BrokerSpawn {
  constructor(
    private readonly helperPath: string,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  open(argv: readonly string[]): Promise<BrokerChannel> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.helperPath, [...argv], { env: this.env, stdio: ['pipe', 'pipe', 'pipe'] });
      child.once('error', reject);
      child.once('spawn', () => {
        child.removeListener('error', reject);
        // Later errors (a write to a command that has ended, a failed kill) are not app errors.
        child.on('error', () => undefined);
        child.stdin.on('error', () => undefined);
        resolve({ stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, kill: () => child.kill() });
      });
    });
  }
}

/**
 * Only the commands in LOGIN_COMMANDS need the
 * user's login PATH (it is what resolves `claude`, `codex` and `agy`, and holds a Pi directory the profile sets; an
 * exec channel's own PATH is minimal). Every other subcommand runs the
 * helper directly, so a profile that prints a banner or reads stdin cannot touch an
 * attach, a list or a stop. The part sshd's shell parses is quote-only (`exec /bin/sh -c
 * '<script>' words`), valid in sh, bash, zsh, csh and fish alike; the script itself is
 * POSIX. A login shell is used only when $SHELL is a POSIX one.
 */
const LOGIN_COMMANDS = new Set([
  'agent-start',
  'agent-trust',
  'agent-threads',
  'agent-profile-resolve',
  'agent-profile-threads',
  'agent-profile-trust',
  'agent-profile-account',
  'agent-profile-login',
  'agent-profile-claude-login',
  'agent-profile-claude-terminal',
  'agent-profile-terminal',
  'agent-profile-pi-login',
  'agent-profile-grok-login',
  'agent-profile-agy-login',
  'agent-profile-agy-fork',
  'agent-profile-agy-usage',
  'agent-thread-action',
  'agent-fork',
  'agent-usage',
  'agent-which',
]);

export const remoteCommand = (helperPath: string, argv: readonly string[]): string => {
  const words = [helperPath, ...argv].map(shellQuote).join(' ');
  const script =
    LOGIN_COMMANDS.has(argv[0] ?? '')
      ? 'case "${SHELL##*/}" in sh|bash|zsh|ksh|dash) sh=$SHELL;; *) sh=/bin/sh;; esac; exec "$sh" -lc \'exec "$0" "$@"\' "$0" "$@"'
      : 'exec "$0" "$@"';
  return `exec /bin/sh -c ${shellQuote(script)} ${words}`;
};

export class RemoteBrokerSpawn implements BrokerSpawn {
  readonly remote = true;
  constructor(
    private readonly transport: RemoteTransport,
    /** Absolute path on the remote (`~` is not expanded inside the quoted word). */
    private readonly helperPath: string,
  ) {}

  async open(argv: readonly string[]): Promise<BrokerChannel> {
    const ch = await this.transport.execStream(remoteCommand(this.helperPath, argv));
    return {
      stdin: ch.stdin,
      stdout: ch.stdout,
      stderr: ch.stderr,
      kill: () => {
        // Closing stdin ends a well-behaved command; a stuck one needs the channel gone.
        ch.stdin.end();
        ch.stdout.destroy();
        ch.stderr.destroy();
      },
    };
  }
}
