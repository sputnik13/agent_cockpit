/**
 * The harness windows of the cockpit-mux daemon on another host, read for the gates of a session that runs there
 * (archive, delete, rewind). A one-off read over the host's own transport, apart from the host's mux bridge: it
 * connects only to a daemon ALREADY RUNNING there and never provisions, starts, upgrades or restarts one (listing
 * sessions must not change what runs on a host, and a connected project need not have opened the bridge).
 *
 * - "No daemon runs" means nothing is held, and is concluded only from the command having run on the host: the
 *   account has no mux home, or the binary's own connect to the socket answered "no such file or directory" or
 *   "connection refused" (`cockpit-mux bridge` dials the socket and nothing else: it cannot start a daemon).
 *   And, as the launcher decides a socket is stale (`ensureDaemonCommand`), only when the mux home's `host-name` is
 *   absent or names this machine (`uname -n`): a `$HOME` shared over a network may hold another machine's daemon,
 *   which refuses a connect from here while it holds sessions.
 * - Everything else rejects: a channel or transport failure, a timeout, a missing binary beside a mux home, any
 *   other exit, and whatever `muxHarnessPanes` refuses (an answer that cannot be read, spec support not proven).
 */
import { posix } from 'node:path';
import { shellQuote } from '@shared/shell/quote';
import {
  MUX_HOLD_REQUEST_TIMEOUT_MS,
  MuxSpecUnsupportedError,
  muxHarnessPanes,
  type MuxHarnessPane,
} from '../local/muxHarnessWindows';
import { MUX_REMOTE_HOME } from './mux';
import type { DuplexChannel, ExecOptions, ExecResult } from './transportTypes';

/** What the read uses of the host's transport. */
export interface RemoteMuxAccess {
  exec(command: string, opts?: ExecOptions): Promise<ExecResult>;
  execStream(command: string): Promise<DuplexChannel>;
}

export type RemoteMuxState = 'running' | 'stopped' | 'stopped-with-store';

/** Printed by the probe when the account has no mux home: no daemon of it ever ran. */
export const MUX_NO_HOME_MARKER = 'cockpit-mux-no-home';
/** Printed by the probe when the mux home keeps a store. */
export const MUX_STORE_MARKER = 'cockpit-mux-home-has-store';
/** Printed, with the recorded name, when the mux home's `host-name` names another machine. */
export const MUX_OTHER_MACHINE_MARKER = 'cockpit-mux-home-of-other-host';
/** Printed when the mux home's `host-name`, or this machine's name, cannot be read. */
export const MUX_OWNER_UNKNOWN_MARKER = 'cockpit-mux-home-owner-unknown';

/** How a refused connect is retried before it counts as "no daemon runs" (as the local connect does). */
const REFUSED_ATTEMPTS = 3;
const REFUSED_RETRY_MS = 50;

/** The line `cockpit-mux bridge` writes when its connect to the daemon socket finds nothing (cmd/cockpit-mux/main.go). */
const NOTHING_ANSWERS = /^cockpit-mux: connect mux socket: dial unix .+: connect: (no such file or directory|connection refused)$/;

/** The base directory, the mux home under it and the launcher's stable link to the binary. */
const DIRECTORIES = `base="$HOME/${posix.dirname(MUX_REMOTE_HOME)}"; mux="$HOME/${MUX_REMOTE_HOME}"`;
const BRIDGE = '"$base/cockpit-mux" --home "$mux" bridge';

/**
 * Asks whether a daemon answers, changing nothing on the host. A directory is called absent only below a directory
 * that can be searched, so a permission problem is never read as "no mux home" (exit 70 instead). One line, each
 * statement complete: a csh-family login shell cannot pass a quoted newline on to `sh`.
 */
export function remoteMuxProbeCommand(): string {
  return [
    'if test -z "$HOME" || test ! -d "$HOME" || test ! -x "$HOME"; then exit 70; fi',
    DIRECTORIES,
    `if test ! -e "$base" && test ! -L "$base"; then echo ${MUX_NO_HOME_MARKER}; exit 0; fi`,
    'if test ! -d "$base" || test ! -x "$base"; then exit 70; fi',
    `if test ! -e "$mux" && test ! -L "$mux"; then echo ${MUX_NO_HOME_MARKER}; exit 0; fi`,
    'if test ! -d "$mux" || test ! -x "$mux"; then exit 70; fi',
    `if test -e "$mux/state.db"; then echo ${MUX_STORE_MARKER}; fi`,
    // Only said here; it decides nothing while a daemon answers.
    'if test -e "$mux/host-name" || test -L "$mux/host-name"; then ' +
      `if owner=$(cat "$mux/host-name") && here=$(uname -n); then ` +
      `if test "$owner" != "$here"; then echo "${MUX_OTHER_MACHINE_MARKER} $owner"; fi; ` +
      `else echo ${MUX_OWNER_UNKNOWN_MARKER}; fi; fi`,
    `${BRIDGE} < /dev/null > /dev/null`,
  ].join('; ');
}

export function remoteMuxBridgeCommand(): string {
  return `sh -c ${shellQuote(`${DIRECTORIES}; exec ${BRIDGE}`)}`;
}

function within<T>(run: Promise<T>, timeoutMs: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();
    run.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

export async function probeRemoteMux(access: RemoteMuxAccess, timeoutMs: number): Promise<RemoteMuxState> {
  for (let attempt = 1; ; attempt += 1) {
    const result = await within(
      access.exec(`sh -c ${shellQuote(remoteMuxProbeCommand())}`, { timeoutMs }),
      timeoutMs,
      'the check for a running cockpit-mux',
    );
    const out = result.stdout.split('\n').map((line) => line.trim());
    if (result.code === 0) return out.includes(MUX_NO_HOME_MARKER) ? 'stopped' : 'running';
    const nothing =
      result.code === 1
        ? result.stderr.split('\n').map((line) => NOTHING_ANSWERS.exec(line.trim())).find((match) => match !== null)
        : undefined;
    if (!nothing) {
      const said = result.stderr.trim().split('\n')[0]?.slice(0, 200) ?? '';
      throw new Error(`could not tell whether cockpit-mux runs (exit ${result.code ?? 'unknown'}${said ? `: ${said}` : ''})`);
    }
    if (nothing[1] === 'connection refused' && attempt < REFUSED_ATTEMPTS) {
      await new Promise((resolve) => setTimeout(resolve, REFUSED_RETRY_MS));
      continue;
    }
    const other = out.find((line) => line.startsWith(`${MUX_OTHER_MACHINE_MARKER} `));
    if (other !== undefined || out.includes(MUX_OTHER_MACHINE_MARKER)) {
      const name = other?.slice(MUX_OTHER_MACHINE_MARKER.length + 1).replace(/[^\w.-]/g, '').slice(0, 100);
      throw new Error(
        `its terminal multiplexer home is in use by another machine${name ? ` (${name})` : ''}, ` +
          'which may be running terminal tabs that cannot be seen from here',
      );
    }
    if (out.includes(MUX_OWNER_UNKNOWN_MARKER)) {
      throw new Error('which machine its terminal multiplexer home belongs to could not be read');
    }
    return out.includes(MUX_STORE_MARKER) ? 'stopped-with-store' : 'stopped';
  }
}

/** A channel to the daemon that runs on the host, or null when positively none does. Never starts one. */
export async function connectRunningRemoteMux(access: RemoteMuxAccess, timeoutMs: number): Promise<DuplexChannel | null> {
  if ((await probeRemoteMux(access, timeoutMs)) !== 'running') return null;
  const opening = access.execStream(remoteMuxBridgeCommand());
  let channel: DuplexChannel;
  try {
    channel = await within(opening, timeoutMs, 'the cockpit-mux channel');
  } catch (error) {
    // One that opens after the wait gave up is not left open.
    void opening.then((late) => late.close?.()).catch(() => undefined);
    throw error;
  }
  channel.stdin.on('error', () => undefined);
  channel.stderr.on('error', () => undefined);
  channel.stderr.resume();
  return channel;
}

/** Every harness window of the daemon running on `host`, of every project there, with its pane. */
export async function remoteMuxHarnessPanes(
  access: RemoteMuxAccess,
  host: string,
  timeoutMs: number = MUX_HOLD_REQUEST_TIMEOUT_MS,
): Promise<MuxHarnessPane[]> {
  const opened: DuplexChannel[] = [];
  try {
    // No pre-spec marker: this app opens no harness window on another host under a daemon without spec support.
    const panes = await muxHarnessPanes(async () => {
      const channel = await connectRunningRemoteMux(access, timeoutMs);
      if (channel) opened.push(channel);
      return channel;
    }, timeoutMs);
    if (panes.some((pane) => pane.paneId === '')) throw new Error('the mux daemon listed a pane without its id');
    return panes;
  } catch (error) {
    if (error instanceof MuxSpecUnsupportedError) {
      throw new Error(
        `the terminal multiplexer on ${host} is older than this app and cannot tell which session a terminal tab ` +
          'runs; open a terminal on that host to update it',
      );
    }
    const why = error instanceof Error ? error.message : String(error);
    throw new Error(`the terminal tabs on ${host} could not be read: ${why}`);
  } finally {
    for (const channel of opened) channel.close?.();
  }
}
