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
import type { DuplexChannel } from '../remote/transportTypes';
import { MuxClient } from '../remote/muxClient';
import {
  MUX_HOLD_REQUEST_TIMEOUT_MS,
  muxHarnessSessions,
  preSpecMarker,
  proveSpecSupport,
} from './muxHarnessWindows';

const execFile = promisify(execFileCallback);
const UPGRADE_TIMEOUT_MS = 12_000;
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

/** Keep this byte-for-byte compatible with daemon.SocketPath. */
export function localMuxSocketPath(home: string): string {
  const resolvedHome = pathResolve(home);
  const ordinary = join(resolvedHome, 'mux.sock');
  if (ordinary.length <= MAX_HOME_SOCKET_PATH) return ordinary;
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
        socket.connect(localMuxSocketPath(home), () => {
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
    const stderr = new PassThrough();
    stderr.end();
    return { stdin: socket, stdout: socket, stderr };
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
 */
export async function liveUpgradeLocalMux(
  home: string,
  socketPath: string,
  binaryPath: string,
  sourceHash: string,
  timeouts: { probeMs?: number; upgradeMs?: number } = {},
): Promise<'upgraded' | 'skipped'> {
  const socket = await connectSocket(socketPath);
  const stderr = new PassThrough();
  stderr.end();
  const client = new MuxClient({ stdin: socket, stdout: socket, stderr });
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
    await requestWithin(
      client.request('mux.upgrade', { binary_path: binaryPath, source_hash: sourceHash }),
      timeouts.upgradeMs ?? UPGRADE_TIMEOUT_MS,
      'live handoff',
    );
  } finally {
    client.close();
    socket.destroy();
  }
  if (unproven) {
    await muxHarnessSessions(() => connectRunningLocalMux(home), timeouts.probeMs ?? MUX_HOLD_REQUEST_TIMEOUT_MS, preSpecMarker(home)).catch(
      () => undefined,
    );
  }
  return 'upgraded';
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
    let socketExists = await this.isSocket(socketPath);
    if (socketExists && !(await this.acceptsConnections(socketPath))) {
      // A daemon killed without its shutdown path leaves the private endpoint
      // behind. It has already been verified as a socket for this mux home, so
      // removing that stale endpoint is safe; spawn below restores service.
      await unlink(socketPath);
      socketExists = false;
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
    } else if ((await recordedMuxHash(home)) !== sourceHash) {
      await liveUpgradeLocalMux(home, socketPath, binary, sourceHash);
    }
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
