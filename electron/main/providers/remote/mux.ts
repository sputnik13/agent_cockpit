import { access } from 'node:fs/promises';
import { join, resolve as pathResolve } from 'node:path';
import { app } from 'electron';
import {
  isMuxArtifactFilename,
  loadMuxArtifactManifest,
  selectMuxArtifact,
  verifyMuxArtifact,
  type MuxArtifactManifest,
} from '../muxArtifacts';
import { shellQuote } from '@shared/shell/quote';
import { logger } from '../../logger';
import { MUX_IDLE_HANDOFF_REFUSAL, MuxClient, MuxClientError } from './muxClient';
import type { DuplexChannel, ProvisionSession, RemoteTransport } from './transportTypes';

/** Mux home relative to the remote $HOME. */
export const MUX_REMOTE_HOME = '.agent-cockpit/mux';
export const MUX_REMOTE_SOCKET = `${MUX_REMOTE_HOME}/mux.sock`;

/**
 * `$HOME` as an ERE, expanded by the remote shell: a backslash and every ERE
 * metacharacter escaped (`[` last in the bracket: `[.` would open a collating
 * symbol), trailing slashes dropped (the regex follows it with `/+`,
 * so a daemon started under `HOME=/h/` and a probe under `HOME=/h` still agree).
 */
const HOME_ERE =
  `$(printf '%s' "$HOME" | sed -e 's#/*$##' -e 's/\\\\/\\\\\\\\/g' ` +
  `-e 's/[]*.^$+?(){}|[]/\\\\&/g')`;

/**
 * ERE matching the mux DAEMON (and its handoff child, which appends
 * `--persist-scrollback=…`), never a short-lived `… bridge` client. The leading
 * `[c]` keeps the probing shell's own command line (which contains this text)
 * from matching itself under `pgrep -f`.
 */
const MUX_DAEMON_REGEX =
  `[c]ockpit-mux[^ ]* --home ${HOME_ERE}/+${MUX_REMOTE_HOME.replace(/\./g, '\\.')}` +
  `( --persist-scrollback.*)?\\$`;

/**
 * The ONE shell test for "a mux daemon of this user and home is running": exit 0
 * when one is, 1 when none is, any other status when `pgrep` itself failed (the
 * caller must then not act as if no daemon ran). Shared by the launcher's
 * stale-socket check (`ensureDaemonCommand`) and the dev-env scope check
 * (envLauncher.ts).
 */
export const MUX_DAEMON_PGREP = `pgrep -u "$(id -u)" -f "${MUX_DAEMON_REGEX}"`;

const REMOTE_HOME = MUX_REMOTE_HOME;
const REMOTE_SOCKET = MUX_REMOTE_SOCKET;
const UPGRADE_TIMEOUT_MS = 12_000;
/** Printed by `ensureDaemonCommand` when it removed a stale socket. */
export const MUX_STALE_SOCKET_MARKER = 'cockpit-mux-stale-socket-removed';
/** Printed (with the recorded machine name) by `ensureDaemonCommand` before exit 44. */
export const MUX_FOREIGN_HOST_MARKER = 'cockpit-mux-home-of-other-host';
/** The tail of each host's daemon check in this process (see `ensureDaemon`). */
const daemonChecks = new Map<string, Promise<void>>();

export class MuxLaunchError extends Error {
  constructor(
    readonly phase: 'manifest' | 'detect' | 'select' | 'upload' | 'launch' | 'upgrade',
    message: string,
    cause?: unknown,
  ) {
    super(message, { cause });
    this.name = 'MuxLaunchError';
  }
}

function distDir(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'cockpit-mux', 'dist')
    : pathResolve(__dirname, '..', '..', 'cockpit-mux', 'dist');
}

function platformToken(value: string): string {
  const token = value.trim().toLowerCase();
  return token === 'darwin' ? 'darwin' : token === 'linux' ? 'linux' : token;
}

function archToken(value: string): string {
  const token = value.trim().toLowerCase();
  return token === 'x86_64' || token === 'amd64'
    ? 'amd64'
    : token === 'aarch64' || token === 'arm64'
      ? 'arm64'
      : token;
}

function remoteBinaryPath(filename: string): string {
  if (!isMuxArtifactFilename(filename)) {
    throw new MuxLaunchError('select', `invalid mux artifact filename: ${filename}`);
  }
  return `./.agent-cockpit/${filename}`;
}

export class RemoteMuxLauncher {
  constructor(
    private readonly transport: RemoteTransport,
    private readonly artifacts?: string,
    /** Wraps the bare daemon start command (identity when uncapped); evaluated
     *  on every launch so a reconnect re-enters the dev-env cap scope. */
    private readonly wrapDaemonStart: (command: string) => string = (c) => c,
    /** `user@host` for log lines and the per-host daemon-start serialization. */
    private readonly hostLabel?: string,
  ) {}

  async launch(socketPath?: string): Promise<{ channel: DuplexChannel; remotePath: string }> {
    const manifest = await this.manifest();
    const detected = await this.detect();
    const binary = selectMuxArtifact(manifest, detected.os, detected.arch);
    if (!binary)
      throw new MuxLaunchError('select', `no mux artifact for ${detected.os}-${detected.arch}`);
    const remotePath = remoteBinaryPath(binary.filename);
    const localPath = join(this.artifactDir(), binary.filename);
    try {
      await access(localPath);
    } catch (cause) {
      throw new MuxLaunchError('upload', `mux artifact missing: ${localPath}`, cause);
    }
    await this.verifyArtifact(localPath, binary.sha256);
    let session: ProvisionSession;
    try {
      session = await this.transport.beginProvision();
    } catch (cause) {
      throw new MuxLaunchError('upload', 'open mux provisioning session', cause);
    }
    try {
      const exists = await session.exists(remotePath);
      if (!exists) {
        await session.mkdirp('./.agent-cockpit');
        await session.uploadExecutable(localPath, remotePath, 0o755);
      } else if (
        manifest.sourceHash &&
        (await this.remoteHash(remotePath)) !== manifest.sourceHash
      ) {
        await session.replaceExecutable(localPath, remotePath, 0o755);
      }
    } finally {
      session.end();
    }
    await this.ensureStableCommandPath(remotePath);
    const daemonState = await this.ensureDaemon(remotePath, manifest.sourceHash);
    if (daemonState === 'upgrade-required') {
      const upgrade = await this.upgradeDaemon(remotePath, manifest.sourceHash);
      if (upgrade === 'idle-restart') await this.restartIdleDaemon(remotePath);
      if ((await this.ensureDaemon(remotePath, manifest.sourceHash)) !== 'ready') {
        throw new MuxLaunchError(
          'upgrade',
          'remote Cockpit mux still reports a different build after live handoff',
        );
      }
      await this.repointStableCommandPath(remotePath);
    }
    try {
      const attach = socketPath
        ? `bridge --socket ${shellQuote(socketPath)}`
        : `--home "$HOME/${REMOTE_HOME}" bridge`;
      return {
        channel: await this.transport.execStream(`exec "$HOME/${remotePath.slice(2)}" ${attach}`),
        remotePath,
      };
    } catch (cause) {
      throw new MuxLaunchError('launch', 'launch remote mux attach bridge', cause);
    }
  }

  private async repointStableCommandPath(remotePath: string): Promise<void> {
    const stable = '"$HOME/.agent-cockpit/cockpit-mux"';
    const temporary = '"$HOME/.agent-cockpit/cockpit-mux.next"';
    const target = `"$HOME/${remotePath.slice(2)}"`;
    const result = await this.transport.exec(
      [
        `if test ! -L ${stable}; then exit 43; fi`,
        `ln -s ${target} ${temporary}`,
        `mv -f ${temporary} ${stable}`,
      ].join('; '),
      { timeoutMs: 2_000 },
    );
    if (result.code !== 0)
      throw new MuxLaunchError(
        'upgrade',
        `repoint stable remote mux command after handoff: ${result.stderr.trim() || result.stdout.trim()}`,
      );
  }

  private async upgradeDaemon(
    remotePath: string,
    sourceHash?: string,
  ): Promise<'handoff' | 'idle-restart'> {
    if (!sourceHash) {
      throw new MuxLaunchError('upgrade', 'mux manifest is missing a source hash for live handoff');
    }
    const executable = `"$HOME/${remotePath.slice(2)}"`;
    const home = `"$HOME/${REMOTE_HOME}"`;
    let channel: DuplexChannel;
    try {
      channel = await this.transport.execStream(`exec ${executable} --home ${home} bridge`);
    } catch (cause) {
      throw new MuxLaunchError('upgrade', 'open remote mux live-upgrade bridge', cause);
    }
    const client = new MuxClient(channel);
    client.open();
    try {
      await requestWithin(
        client.request('mux.upgrade', {
          binary_path: `~/${remotePath.slice(2)}`,
          source_hash: sourceHash,
        }),
        UPGRADE_TIMEOUT_MS,
        'live handoff',
      );
      return 'handoff';
    } catch (cause) {
      // An idle daemon has no PTYs to transfer, so the daemon deliberately
      // rejects descriptor handoff. Its own shutdown guard proves there are no
      // live panes; restart it below instead of turning a harmless stale binary
      // into a remote connection failure. Every other upgrade rejection leaves
      // the old daemon serving and remains visible to the caller.
      if (cause instanceof MuxClientError && cause.message === MUX_IDLE_HANDOFF_REFUSAL) {
        return 'idle-restart';
      }
      throw new MuxLaunchError('upgrade', 'remote Cockpit mux rejected live handoff', cause);
    } finally {
      client.close();
    }
  }

  private async restartIdleDaemon(remotePath: string): Promise<void> {
    const executable = `"$HOME/${remotePath.slice(2)}"`;
    const home = `"$HOME/${REMOTE_HOME}"`;
    let channel: DuplexChannel;
    try {
      channel = await this.transport.execStream(`exec ${executable} --home ${home} bridge`);
    } catch (cause) {
      throw new MuxLaunchError('upgrade', 'open remote mux idle-restart bridge', cause);
    }
    const client = new MuxClient(channel);
    client.open();
    try {
      await requestWithin(client.request('mux.shutdown', {}), UPGRADE_TIMEOUT_MS, 'idle daemon shutdown');
    } catch (cause) {
      throw new MuxLaunchError('upgrade', 'remote Cockpit mux refused idle daemon restart', cause);
    } finally {
      client.close();
    }
    const socket = `"$HOME/${REMOTE_SOCKET}"`;
    let result;
    try {
      result = await this.transport.exec(
        [
          'for attempt in 1 2 3 4 5 6 7 8 9 10; do',
          `  if test ! -S ${socket}; then exit 0; fi`,
          '  sleep 0.1',
          'done',
          'exit 1',
        ].join('\n'),
        { timeoutMs: 2_000 },
      );
    } catch (cause) {
      throw new MuxLaunchError('upgrade', 'wait for idle remote mux shutdown', cause);
    }
    if (result.code !== 0) {
      throw new MuxLaunchError(
        'upgrade',
        `idle remote mux did not stop: ${result.stderr.trim() || result.stdout.trim()}`,
      );
    }
  }

  /**
   * The fallback contract uses a stable command name. It is intentionally
   * create-only: changing an existing link belongs to the verified handoff
   * transaction, not routine artifact provisioning.
   */
  private async ensureStableCommandPath(remotePath: string): Promise<void> {
    const stable = '"$HOME/.agent-cockpit/cockpit-mux"';
    const target = `"$HOME/${remotePath.slice(2)}"`;
    const command = [
      `if test -L ${stable}; then exit 0; fi; if test -e ${stable}; then exit 43; fi`,
      `ln -s ${target} ${stable}`,
    ].join('; ');
    let result;
    try {
      result = await this.transport.exec(command, { timeoutMs: 2_000 });
    } catch (cause) {
      throw new MuxLaunchError('launch', 'create stable remote mux command', cause);
    }
    if (result.code === 43) {
      throw new MuxLaunchError(
        'launch',
        'remote ~/.agent-cockpit/cockpit-mux exists and is not a symlink; refusing to replace it',
      );
    }
    if (result.code !== 0) {
      throw new MuxLaunchError(
        'launch',
        `create stable remote mux command: ${result.stderr.trim() || result.stdout.trim()}`,
      );
    }
  }

  /**
   * Make sure exactly one daemon serves this host's mux home, then wait a bounded
   * interval for readiness (see `ensureDaemonCommand`). A healthy running daemon
   * is never replaced, restarted or signalled here. Serialized per host within
   * this app process, so projects reconnecting together after a host reboot do
   * not both find "no daemon" and start two.
   */
  private async ensureDaemon(
    remotePath: string,
    sourceHash?: string,
  ): Promise<'ready' | 'upgrade-required'> {
    if (!this.hostLabel) return this.ensureDaemonNow(remotePath, sourceHash);
    const key = this.hostLabel;
    const previous = daemonChecks.get(key) ?? Promise.resolve();
    const run = previous.then(
      () => this.ensureDaemonNow(remotePath, sourceHash),
      () => this.ensureDaemonNow(remotePath, sourceHash),
    );
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    daemonChecks.set(key, settled);
    void settled.then(() => {
      if (daemonChecks.get(key) === settled) daemonChecks.delete(key);
    });
    return run;
  }

  private async ensureDaemonNow(
    remotePath: string,
    sourceHash?: string,
  ): Promise<'ready' | 'upgrade-required'> {
    const command = ensureDaemonCommand(remotePath, sourceHash, this.wrapDaemonStart);
    let result;
    try {
      result = await this.transport.exec(command, { timeoutMs: 2_000 });
    } catch (cause) {
      throw new MuxLaunchError('launch', 'start remote mux daemon', cause);
    }
    if (result.stdout.split('\n').some((line) => line.trim() === MUX_STALE_SOCKET_MARKER)) {
      logger.warn(
        `mux: removed a stale daemon socket on ${this.hostLabel ?? 'remote host'} (no daemon was running, ` +
          'e.g. after a host restart); starting the daemon',
        'mux',
      );
    }
    if (result.code === 42) {
      return 'upgrade-required';
    }
    if (result.code === 44) {
      const line = result.stdout
        .split('\n')
        .find((l) => l.startsWith(`${MUX_FOREIGN_HOST_MARKER} `));
      const owner = line ? line.slice(MUX_FOREIGN_HOST_MARKER.length + 1).trim() : 'unknown';
      throw new MuxLaunchError(
        'launch',
        `mux home ~/${REMOTE_HOME} on ${this.hostLabel ?? 'the remote host'} belongs to another host (${owner}): ` +
          `its daemon socket was left in place and no daemon was started. If no Cockpit mux daemon runs on ` +
          `${owner}, remove ~/${REMOTE_SOCKET} there.`,
      );
    }
    if (result.code !== 0) {
      throw new MuxLaunchError(
        'launch',
        `remote mux daemon did not become ready: ${result.stderr.trim() || result.stdout.trim()}`,
      );
    }
    return 'ready';
  }

  private async manifest(): Promise<MuxArtifactManifest> {
    try {
      return await loadMuxArtifactManifest(this.artifactDir());
    } catch (cause) {
      throw new MuxLaunchError('manifest', 'read mux artifact manifest', cause);
    }
  }

  private artifactDir(): string {
    return this.artifacts ?? distDir();
  }

  private async verifyArtifact(path: string, expectedSha256: string): Promise<void> {
    try {
      await verifyMuxArtifact(path, expectedSha256);
    } catch (cause) {
      if (cause instanceof MuxLaunchError) throw cause;
      const detail = cause instanceof Error ? `: ${cause.message}` : '';
      throw new MuxLaunchError('manifest', `verify mux artifact checksum: ${path}${detail}`, cause);
    }
  }

  private async remoteHash(remotePath: string): Promise<string | null> {
    try {
      const result = await this.transport.exec(`"$HOME/${remotePath.slice(2)}" version`, {
        timeoutMs: 5_000,
      });
      return result.code === 0 ? result.stdout.trim() || null : null;
    } catch {
      return null;
    }
  }
  private async detect(): Promise<{ os: string; arch: string }> {
    let result;
    try {
      result = await this.transport.exec('uname -sm');
    } catch (cause) {
      throw new MuxLaunchError('detect', 'detect remote mux platform', cause);
    }
    const [os, arch] = result.stdout.trim().split(/\s+/);
    if (!os || !arch || (result.code !== 0 && result.code !== null))
      throw new MuxLaunchError('detect', 'invalid uname result for mux');
    return { os: platformToken(os), arch: archToken(arch) };
  }
}

/**
 * The one remote shell command that brings the host's mux daemon up. Exit 0:
 * ready; 42: a running daemon recorded a different build (`upgrade-required`);
 * 44: the socket is left by a daemon of ANOTHER machine sharing this `$HOME`
 * (prints `MUX_FOREIGN_HOST_MARKER <name>`); anything else: not ready. Each case
 * keys on whether a daemon PROCESS of this user and home runs
 * (`MUX_DAEMON_PGREP`, bounded to ~1 s; a
 * failure or timeout counts as unknown), not only on the socket file, which a
 * host crash or reboot leaves behind:
 *
 * - socket present and a daemon process runs (or unknown): the daemon is
 *   running; only the recorded-build check applies (unchanged behaviour).
 * - socket present, `pgrep` positively finds no daemon AND a connect to the
 *   socket file is refused (the binary's own `ls` client, reading only its
 *   stderr, reports ECONNREFUSED): the socket is stale, IF it belongs to this
 *   machine. The start path records `uname -n` in the home's `host-name`; when
 *   that file names another machine (a `$HOME` shared over NFS, where the other
 *   machine's daemon is invisible to `pgrep` and refuses a connect from here),
 *   nothing is removed or started (exit 44). Absent file (a daemon started by an
 *   older build): removal is allowed. Otherwise remove that socket path only,
 *   print `MUX_STALE_SOCKET_MARKER` (only if the removal succeeded) and start the
 *   daemon as on a fresh host. Any other probe answer keeps the socket and
 *   treats the daemon as running.
 * - socket absent and a daemon process runs: it is starting (or exiting after an
 *   idle restart). Wait for its socket and never start a second one; start only
 *   once `pgrep` positively reports that it has gone.
 * - socket absent and no daemon (or unknown, as before): start it.
 *
 * A daemon of a build before the live-socket guard removes any existing socket
 * when it starts listening, so a second start would orphan a live daemon; with a
 * daemon process alive nothing starts. A guarded daemon refuses a socket that
 * still answers (cockpit-mux/daemon/socket_guard.go), but this script's own `rm`
 * runs outside the daemon's start lock, so two app processes racing after a host
 * reboot can still orphan one (docs/ARCHITECTURE.md "Cockpit-mux backend").
 */
export function ensureDaemonCommand(
  remotePath: string,
  sourceHash: string | undefined,
  wrapDaemonStart: (command: string) => string = (c) => c,
): string {
  const executable = `"$HOME/${remotePath.slice(2)}"`;
  const home = `"$HOME/${REMOTE_HOME}"`;
  const parent = '"$HOME/.agent-cockpit"';
  const socket = `"$HOME/${REMOTE_SOCKET}"`;
  const recordedHash = `"$HOME/${REMOTE_HOME}/daemon-source-hash"`;
  const hostName = `"$HOME/${REMOTE_HOME}/host-name"`;
  const runningHashCheck = sourceHash
    ? `if test -r ${recordedHash} && test "$(cat ${recordedHash})" != ${shellQuote(sourceHash)}; then exit 42; fi;`
    : '';
  return [
    // `alive`: 0 a daemon runs, 1 none, anything else unknown (pgrep failed or
    // took over a second: the watchdog kills it, so a slow pgrep cannot hang this).
    'probe_daemon() {',
    `  ${MUX_DAEMON_PGREP} >/dev/null 2>&1 < /dev/null &`,
    '  pg=$!',
    '  ( sleep 1; kill "$pg" ) >/dev/null 2>&1 < /dev/null &',
    '  wd=$!',
    '  wait "$pg"; alive=$?',
    '  kill "$wd" >/dev/null 2>&1',
    '}',
    'probe_daemon',
    `if test -S ${socket}; then`,
    // Only the probe's stderr: never a pipe after `>/dev/null`, which zsh (MULTIOS)
    // would also feed the client's stdout (pane and session names).
    '  refused=0',
    '  if test "$alive" -eq 1; then',
    `    case "$(${executable} --socket ${socket} ls < /dev/null 2>&1 >/dev/null)" in`,
    "      *'connect: connection refused'*) refused=1 ;;",
    '    esac',
    '  fi',
    '  if test "$refused" -eq 1; then',
    `    if test -e ${hostName}; then`,
    `      owner=$(cat ${hostName} 2>/dev/null)`,
    '      if test "$owner" != "$(uname -n)"; then',
    `        echo "${MUX_FOREIGN_HOST_MARKER} $owner"`,
    '        exit 44',
    '      fi',
    '    fi',
    `    rm -f ${socket} || exit 1`,
    `    echo ${MUX_STALE_SOCKET_MARKER}`,
    '  else',
    `    ${runningHashCheck}`,
    '    exit 0',
    '  fi',
    'fi',
    // pgrep unknown on the first probe: start when the socket is absent, as before.
    'if test "$alive" -ne 0 && test "$alive" -ne 1; then alive=1; fi',
    `mkdir -p ${parent} ${home}`,
    `chmod 700 ${parent} ${home}`,
    'started=0',
    'for attempt in 1 2 3 4 5 6 7 8 9 10 11 12; do',
    `  if test -S ${socket}; then`,
    `    if test "$started" -eq 0; then ${runningHashCheck} :; fi`,
    '    exit 0',
    '  fi',
    '  if test "$started" -eq 0 && test "$alive" -eq 1; then',
    `    uname -n > ${home}/host-name.next && mv -f ${home}/host-name.next ${hostName}`,
    `    nohup ${wrapDaemonStart(`${executable} --home ${home}`)} > ${home}/mux.log 2>&1 < /dev/null &`,
    '    started=1',
    '  fi',
    '  sleep 0.1',
    '  if test "$started" -eq 0; then probe_daemon; fi',
    'done',
    'exit 1',
  ].join('\n');
}

function requestWithin<T>(request: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`mux ${label} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    timer.unref?.();
    request.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
