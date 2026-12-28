import { createHash } from 'node:crypto';
import { execFile as execFileCallback, spawn } from 'node:child_process';
import { chmodSync, closeSync, openSync } from 'node:fs';
import { access, mkdir, readFile, stat, unlink } from 'node:fs/promises';
import { Socket } from 'node:net';
import { join, resolve as pathResolve } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { app } from 'electron';
import {
  isMuxArtifactFilename,
  loadMuxArtifactManifest,
  selectMuxArtifact,
  verifyMuxArtifact,
} from '../muxArtifacts';
import { withoutCallbackEnv } from '../../callback/envScrub';
import type { DuplexChannel } from '../remote/transportTypes';
import { MUX_IDLE_HANDOFF_REFUSAL, MuxClient, MuxClientError } from '../remote/muxClient';
import {
  MUX_HOLD_REQUEST_TIMEOUT_MS,
  muxHarnessSessions,
  preSpecMarker,
  proveSpecSupport,
} from './muxHarnessWindows';

const execFile = promisify(execFileCallback);
const UPGRADE_TIMEOUT_MS = 12_000;
/** How long a daemon that accepted `mux.shutdown` may keep answering on its socket before the restart is given up. */
const IDLE_STOP_TIMEOUT_MS = 2_000;
const IDLE_STOP_POLL_MS = 50;
const MAX_HOME_SOCKET_PATH = 90;
const ownerLeases = new Map<string, { child: ChildProcess; release: () => void }>();
const ownerStarts = new Map<string, Promise<void>>();

/** Release explicitly ephemeral mux daemons started by this Electron process. */
export async function stopLocalMuxOwners(): Promise<void> {
  await Promise.allSettled([...ownerStarts.values()]);
  const leases = [...ownerLeases.values()];
  ownerLeases.clear();
  for (const lease of leases) lease.release();
  await Promise.all(
    leases.map(
      (lease) =>
        new Promise<void>((resolve) => {
          if (lease.child.exitCode !== null || lease.child.signalCode !== null) {
            resolve();
            return;
          }
          const done = (): void => {
            clearTimeout(timeout);
            lease.child.removeListener('exit', done);
            resolve();
          };
          const timeout = setTimeout(() => {
            lease.child.kill('SIGTERM');
            setTimeout(() => lease.child.kill('SIGKILL'), 1_500).unref();
          }, 2_000);
          lease.child.once('exit', done);
        }),
    ),
  );
}

/**
 * Keep this byte-for-byte compatible with daemon.SocketPath (`cockpit-mux/daemon/home.go`): the daemon is started with
 * `--home` only and derives the same path. The limit is in UTF-8 bytes, as the kernel and the daemon measure it, never
 * in UTF-16 units (`.length`), or a non-ASCII home of 90 characters or fewer but over 90 bytes is dialed beside the home
 * while the daemon listens under `/tmp/acm-<uid>`. Both sides replay `cockpit-mux/daemon/testdata/socket_path.json`.
 */
export function localMuxSocketPath(home: string): string {
  const resolvedHome = pathResolve(home);
  const ordinary = join(resolvedHome, 'mux.sock');
  if (Buffer.byteLength(ordinary, 'utf8') <= MAX_HOME_SOCKET_PATH) return ordinary;
  const uid = process.getuid?.() ?? 0;
  const hash = createHash('sha256').update(resolvedHome).digest('hex').slice(0, 24);
  return join('/tmp', `acm-${uid}`, `${hash}.sock`);
}

function distDir(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'cockpit-mux', 'dist')
    : pathResolve(__dirname, '..', '..', 'cockpit-mux', 'dist');
}

async function localBinary(): Promise<string> {
  const dir = distDir();
  const os = process.platform === 'darwin' ? 'darwin' : 'linux';
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
  const binary = selectMuxArtifact(await loadMuxArtifactManifest(dir), os, arch);
  if (!binary || !isMuxArtifactFilename(binary.filename)) {
    throw new Error(`no valid local cockpit-mux artifact for ${os}-${arch}`);
  }
  const path = join(dir, binary.filename);
  await verifyMuxArtifact(path, binary.sha256);
  return path;
}

/** The local mux home of this app process: one daemon serves every local project of it. */
export function localMuxHome(): string {
  return pathResolve(process.env['COCKPIT_MUX_HOME'] ?? join(app.getPath('userData'), 'mux'));
}

/**
 * A bridge to the local daemon that runs now, or null when positively none runs: no socket file (`ENOENT`) or a
 * socket nothing listens on (`ECONNREFUSED`, a daemon that died without its shutdown path). macOS also answers
 * `ECONNREFUSED` when a live daemon's listen backlog is full, so a refused connect is tried three times 50 ms apart
 * (as the daemon's own socket guard does) before it counts as "none runs"; a daemon whose backlog stays full that long
 * is still read as not running. Any other failure is not an answer and rejects, and so does a connect that takes
 * longer than `timeoutMs`. Never starts a daemon and never removes the socket.
 */
export async function connectRunningLocalMux(
  home: string = localMuxHome(),
  timeoutMs = 5_000,
): Promise<DuplexChannel | null> {
  const socket = await connectRunningSocket(localMuxSocketPath(home), timeoutMs);
  if (!socket) return null;
  const stderr = new PassThrough();
  stderr.end();
  return { stdin: socket, stdout: socket, stderr };
}

/** The connect of {@link connectRunningLocalMux}: a socket to the daemon that answers, or null when positively none runs. */
async function connectRunningSocket(socketPath: string, timeoutMs: number): Promise<Socket | null> {
  for (let attempt = 1; ; attempt += 1) {
    const socket = new Socket();
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`mux connect timed out after ${timeoutMs}ms`)), timeoutMs);
        timer.unref?.();
        socket.once('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
        socket.connect(socketPath, () => {
          clearTimeout(timer);
          resolve();
        });
      });
    } catch (error) {
      socket.destroy();
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') return null;
      if (code === 'ECONNREFUSED') {
        if (attempt >= REFUSED_CONNECT_ATTEMPTS) return null;
        await new Promise((resolve) => setTimeout(resolve, REFUSED_CONNECT_RETRY_MS));
        continue;
      }
      throw error;
    }
    socket.removeAllListeners('error');
    return socket;
  }
}

/** How a refused connect is retried before it counts as "no daemon runs" (the daemon's socket guard does the same). */
const REFUSED_CONNECT_ATTEMPTS = 3;
const REFUSED_CONNECT_RETRY_MS = 50;

/**
 * The live handoff to a new build. A daemon this app cannot prove keeps resume specs (an older one drops them) is
 * still upgraded, since later fixes reach it only this way, but the mux home's marker is written FIRST: the windows
 * it opened keep no spec after the handoff, and the earlier-session gate refuses while one remains
 * (`MuxPreSpecWindowsError`). When the marker cannot be written the handoff is skipped (the old daemon keeps serving
 * and the gate keeps refusing it) and a warning says so. After a handoff the marker's panes are recorded at once
 * (best effort; the gate records them otherwise).
 *
 * A daemon with NO pane refuses the handoff (it has nothing to hand over, `MUX_IDLE_HANDOFF_REFUSAL`). On exactly
 * that answer it is stopped through its own `mux.shutdown` on the same connection, and this returns `idle-stopped`
 * once nothing answers on its socket: the caller then starts the new build's daemon. The daemon's shutdown guard is
 * what proves it holds no live pane: when it refuses (a pane appeared since) the refusal is thrown and the daemon keeps
 * serving. Every other handoff rejection is thrown as it is, with nothing else sent. Nothing is ever signalled.
 */
export async function liveUpgradeLocalMux(
  home: string,
  socketPath: string,
  binaryPath: string,
  sourceHash: string,
  timeouts: { probeMs?: number; upgradeMs?: number; stopMs?: number } = {},
): Promise<'upgraded' | 'skipped' | 'idle-stopped'> {
  const socket = await connectSocket(socketPath);
  const stderr = new PassThrough();
  stderr.end();
  const client = new MuxClient({ stdin: socket, stdout: socket, stderr });
  let lost = false;
  client.onClose(() => {
    lost = true;
  });
  client.open();
  let unproven = false;
  try {
    try {
      await proveSpecSupport(client, timeouts.probeMs ?? MUX_HOLD_REQUEST_TIMEOUT_MS);
    } catch {
      unproven = true;
      const marker = preSpecMarker(home);
      try {
        // Pending, even over a marker an earlier unproven handoff left: every spec-less pane there now counts, which
        // includes that one's and those opened under this daemon since.
        await marker.write(null);
      } catch (error) {
        console.warn(
          `[mux] not updating the running cockpit-mux daemon: it keeps no terminal session records and ${join(home, 'spec-unproven-panes.json')} could not be written (${error instanceof Error ? error.message : String(error)}); archive and delete of earlier sessions stay refused until it is updated`,
        );
        return 'skipped';
      }
    }
    try {
      await requestWithin(
        client.request('mux.upgrade', { binary_path: binaryPath, source_hash: sourceHash }),
        timeouts.upgradeMs ?? UPGRADE_TIMEOUT_MS,
        'live handoff',
      );
    } catch (error) {
      // Only the daemon's own "no pane" answer: a timeout, a dropped channel and every other rejection leave the old
      // daemon serving and reach the caller unchanged.
      if (!(error instanceof MuxClientError && error.message === MUX_IDLE_HANDOFF_REFUSAL)) throw error;
      try {
        await requestWithin(client.request('mux.shutdown', {}), timeouts.upgradeMs ?? UPGRADE_TIMEOUT_MS, 'idle daemon shutdown');
      } catch (refusal) {
        // The daemon stops right after it accepts, so its answer can be lost with the channel: whether it stopped is
        // then read from its socket below. An answer on a channel that is still up is a refusal.
        if (!lost) {
          throw new Error(
            `Cockpit mux was not updated: it had no terminal to hand over and did not stop for the new version (${refusal instanceof Error ? refusal.message : String(refusal)}). It keeps running; try again`,
            { cause: refusal },
          );
        }
      }
      client.close();
      socket.destroy();
      if (!(await noDaemonAnswers(socketPath, timeouts.stopMs ?? IDLE_STOP_TIMEOUT_MS))) {
        throw new Error('Cockpit mux was not updated: it was asked to stop for the new version and still answers; try again');
      }
      return 'idle-stopped';
    }
  } finally {
    client.close();
    socket.destroy();
  }
  if (unproven) await recordPreSpecPanes(home, timeouts.probeMs);
  return 'upgraded';
}

/**
 * Record now, best effort, the spec-less terminal panes a pending marker stands for (the gate's own read, which
 * records them otherwise): a plain terminal opened later then does not count as a window from before.
 */
async function recordPreSpecPanes(home: string, probeMs: number = MUX_HOLD_REQUEST_TIMEOUT_MS): Promise<void> {
  await muxHarnessSessions(() => connectRunningLocalMux(home), probeMs, preSpecMarker(home)).catch(() => undefined);
}

/**
 * Whether the daemon that accepted a shutdown has stopped: true once positively nothing answers on its socket (the
 * socket is gone, or a connect is refused as in {@link connectRunningLocalMux}), false when something still answers,
 * or the state cannot be told, after `timeoutMs`. A stopping daemon can accept one more connect and close it.
 */
async function noDaemonAnswers(socketPath: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let answering: Socket | null | undefined;
    try {
      answering = await connectRunningSocket(socketPath, Math.max(100, deadline - Date.now()));
    } catch {
      answering = undefined;
    }
    if (answering === null) return true;
    answering?.destroy();
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, IDLE_STOP_POLL_MS));
  }
}

/** Starts the local daemon only when needed and returns its raw Unix-socket bridge. */
export class LocalMuxLauncher {
  /** A bridge to the daemon that is running now, or null when none answers. Never starts one. */
  async connectExisting(): Promise<DuplexChannel | null> {
    try {
      const socket = await connectSocket(localMuxSocketPath(localMuxHome()));
      const stderr = new PassThrough();
      stderr.end();
      return { stdin: socket, stdout: socket, stderr };
    } catch {
      return null;
    }
  }

  async launch(): Promise<DuplexChannel> {
    const home = localMuxHome();
    const socketPath = localMuxSocketPath(home);
    const binary = process.env['COCKPIT_MUX_BIN'] ?? (await localBinary());
    await access(binary);
    const sourceHash = await muxSourceHash(binary);
    let starting = ownerStarts.get(home);
    if (!starting) {
      starting = this.ensureDaemon(home, socketPath, binary, sourceHash);
      ownerStarts.set(home, starting);
      const clearStarting = (): void => {
        if (ownerStarts.get(home) === starting) ownerStarts.delete(home);
      };
      void starting.then(clearStarting, clearStarting);
    }
    await starting;
    const socket = await connectSocket(socketPath);
    const stderr = new PassThrough();
    stderr.end();
    return { stdin: socket, stdout: socket, stderr };
  }

  private async ensureDaemon(
    home: string,
    socketPath: string,
    binary: string,
    sourceHash: string,
  ): Promise<void> {
    let socketExists = await this.servingSocket(socketPath);
    let restartedIdle = false;
    if (socketExists && (await recordedMuxHash(home)) !== sourceHash) {
      if ((await liveUpgradeLocalMux(home, socketPath, binary, sourceHash)) === 'idle-stopped') {
        // The daemon of the other build held no pane, so it stopped itself instead of handing over. The new build's
        // daemon is started below exactly as on a home with no daemon. A lease this process held on the stopped one
        // (an ephemeral run) is released first, or its owner pipe would stay open under the new daemon's lease.
        restartedIdle = true;
        ownerLeases.get(home)?.release();
        ownerLeases.delete(home);
        socketExists = await this.servingSocket(socketPath);
      }
    }
    if (!socketExists) {
      await mkdir(home, { recursive: true, mode: 0o700 });
      const logPath = join(home, 'mux.log');
      const logFile = openSync(logPath, 'a', 0o600);
      chmodSync(logPath, 0o600);
      const ephemeral = process.env['COCKPIT_MUX_EPHEMERAL'] === '1';
      let spawnError: Error | null = null;
      let child: ChildProcess | undefined;
      try {
        child = spawn(binary, ['--home', home, ...(ephemeral ? ['--owner-fd=3'] : [])], {
          detached: true,
          stdio: ephemeral ? ['ignore', logFile, logFile, 'pipe'] : ['ignore', logFile, logFile],
          // The daemon is shared by every local project and outlives the app: a callback variable in ITS environment
          // would reach every project's panes. Everything else (PATH, HOME, COCKPIT_MUX_*) is inherited as it was.
          env: withoutCallbackEnv(),
        });
        child.once('error', (error) => {
          spawnError = error;
        });
        if (ephemeral) {
          const owner = child.stdio[3];
          if (!owner || !('end' in owner)) {
            child.kill('SIGTERM');
            throw new Error('local cockpit-mux owner pipe was not created');
          }
          ownerLeases.set(home, {
            child,
            release: () => {
              owner.end();
            },
          });
        } else {
          // Production sessions belong to the mux home, not the Electron
          // process lifetime. The daemon must survive app quit/relaunch.
          child.unref();
        }
      } finally {
        closeSync(logFile);
      }
      for (let attempt = 0; attempt < 20; attempt += 1) {
        if (await this.isSocket(socketPath)) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (!(await this.isSocket(socketPath))) {
        ownerLeases.get(home)?.release();
        ownerLeases.delete(home);
        if (child && child.exitCode === null && child.signalCode === null) {
          child.kill('SIGTERM');
          await new Promise<void>((resolve) => {
            const timeout = setTimeout(() => {
              child?.kill('SIGKILL');
              resolve();
            }, 1_500);
            child?.once('exit', () => {
              clearTimeout(timeout);
              resolve();
            });
          });
        }
        const startupFailure = (): Error | null => spawnError;
        if (startupFailure())
          throw new Error(`failed to start local cockpit-mux daemon: ${startupFailure()?.message}`);
        throw new Error(`local cockpit-mux daemon did not become ready; inspect ${logPath}`);
      }
      // A marker the stopped daemon's handoff attempt left pending is settled against the new daemon at once.
      if (restartedIdle && (await preSpecMarkerPresent(home))) await recordPreSpecPanes(home);
    }
  }

  /**
   * Whether a daemon serves the socket. A socket nothing accepts on is removed (answers false): a daemon killed
   * without its shutdown path leaves the private endpoint behind. It has already been verified as a socket for this
   * mux home, so removing that stale endpoint is safe; the start restores service.
   */
  private async servingSocket(socketPath: string): Promise<boolean> {
    if (!(await this.isSocket(socketPath))) return false;
    if (await this.acceptsConnections(socketPath)) return true;
    await unlink(socketPath);
    return false;
  }

  private async isSocket(path: string): Promise<boolean> {
    try {
      return (await stat(path)).isSocket();
    } catch {
      return false;
    }
  }

  private async acceptsConnections(socketPath: string): Promise<boolean> {
    try {
      const socket = await connectSocket(socketPath);
      socket.destroy();
      return true;
    } catch {
      return false;
    }
  }
}

async function muxSourceHash(binary: string): Promise<string> {
  const { stdout } = await execFile(binary, ['version'], { timeout: 5_000 });
  const sourceHash = stdout.trim();
  if (!sourceHash) throw new Error(`local cockpit-mux did not report a source hash: ${binary}`);
  return sourceHash;
}

/** Whether the mux home holds a pre-spec marker, readable or not. */
async function preSpecMarkerPresent(home: string): Promise<boolean> {
  try {
    return (await preSpecMarker(home).read()) !== null;
  } catch {
    return true;
  }
}

async function recordedMuxHash(home: string): Promise<string | null> {
  try {
    return (await readFile(join(home, 'daemon-source-hash'), 'utf8')).trim() || null;
  } catch {
    return null;
  }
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

async function connectSocket(socketPath: string): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const connection = new Socket();
    connection.once('error', reject);
    connection.connect(socketPath, () => {
      connection.removeListener('error', reject);
      resolve(connection);
    });
  });
}
