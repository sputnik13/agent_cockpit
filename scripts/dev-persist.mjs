/**
 * The persistent isolated dev mode: a temporary profile, a dedicated tmux socket
 * and mux home, all under one directory and KEPT across app quit and relaunch.
 * `--cleanup` ends what runs in them and removes the directory.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const MARKER = '.agent-cockpit-persist';
// `<profile>/agents/<16 hex>.sock` must fit a unix socket path.
const SOCKET_PATH_LIMIT = 103;

export function persistResources(dir) {
  const root = existsSync(dir) ? realpathSync(dir) : resolve(dir);
  return {
    root,
    profile: join(root, 'profile'),
    muxHome: join(root, 'mux-home'),
    tmuxSocket: `ac-persist-${createHash('sha256').update(root).digest('hex').slice(0, 10)}`,
  };
}

/** Create (or accept an earlier) persistent directory. Never adopts one that holds other things. */
export function preparePersist(dir) {
  if (existsSync(dir) && !existsSync(join(dir, MARKER)) && readdirSync(dir).length > 0) {
    throw new Error(`${dir} is not empty and was not made by --persist`);
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const resources = persistResources(dir);
  const socket = join(resources.profile, 'agents', `${'0'.repeat(16)}.sock`);
  if (Buffer.byteLength(socket) > SOCKET_PATH_LIMIT) {
    throw new Error(`${resources.root} is too long for agent sockets; use a shorter directory`);
  }
  writeFileSync(join(resources.root, MARKER), '');
  mkdirSync(resources.profile, { recursive: true, mode: 0o700 });
  return resources;
}

function commandLines() {
  return execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(.*)$/.exec(line))
    .filter(Boolean)
    .map((m) => ({ pid: Number(m[1]), command: m[2] }))
    .filter((p) => p.pid !== process.pid);
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

export async function cleanupPersist(dir) {
  if (!existsSync(join(dir, MARKER))) throw new Error(`${dir} was not made by --persist; nothing was removed`);
  const { root, profile, muxHome, tmuxSocket } = persistResources(dir);
  if (commandLines().some((p) => p.command.includes(`--user-data-dir=${profile}`))) {
    throw new Error('the app of this directory is still running; quit it first');
  }
  try {
    execFileSync('tmux', ['-L', tmuxSocket, 'kill-server'], { stdio: 'ignore' });
  } catch {
    // No server was running.
  }
  // Agent hosts end on the hangup; the mux daemon of this home is ended by name.
  const owned = () =>
    commandLines().filter(
      (p) => p.command.includes(`--home ${muxHome}`) || p.command.includes(`--dir=${join(profile, 'agents')}`),
    );
  const mux = () => owned().filter((p) => p.command.includes(`--home ${muxHome}`));
  const signal = (list, name) => {
    for (const p of list) {
      try {
        process.kill(p.pid, name);
      } catch {
        // Already gone.
      }
    }
  };
  signal(mux(), 'SIGTERM');
  for (let i = 0; i < 100 && owned().length > 0; i += 1) await pause(100);
  signal(owned(), 'SIGKILL');
  rmSync(root, { recursive: true, force: true });
}
