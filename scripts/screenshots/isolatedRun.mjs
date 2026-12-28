// Isolation for the app-launching verify and capture scripts: a private mux home (short, because a unix socket path is
// limited to ~104 bytes), an ephemeral daemon, a scrubbed environment, and a stop that signals only processes that name
// this run's mux home. Never touches the user's profile, mux home or running daemon.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A new private mux home under /tmp (short path). The caller owns it and passes it to {@link stopMux}. */
export function makeMuxHome(label) {
  return mkdtempSync(join('/tmp', `ac-${label}-`));
}

/**
 * The environment of an isolated app: nothing inherited from another instance (a script run from a terminal inside a
 * dev-launched cockpit would otherwise point the app at the live dev server or its exit marker), plus this run's private
 * mux home and an ephemeral daemon.
 */
export function isolatedEnv(muxHome, extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(ELECTRON_|AC_|COCKPIT_|NODE_ENV_ELECTRON_VITE$|TMUX$|TMUX_PANE$)/.test(key)) delete env[key];
  }
  return {
    ...env,
    COCKPIT_MUX_HOME: muxHome,
    COCKPIT_MUX_EPHEMERAL: '1',
    AC_ISOLATED_RUN: '1',
    ...extra,
  };
}

/** Only a home makeMuxHome made may be scanned for or removed: an empty or short needle would match every process. */
function assertOwnHome(muxHome) {
  if (typeof muxHome !== 'string' || !/^\/tmp\/ac-[a-z0-9-]+-[A-Za-z0-9]{6}$/.test(muxHome)) {
    throw new Error(`refusing to stop or remove ${JSON.stringify(muxHome)}: not a mux home made by makeMuxHome`);
  }
}

function ownedProcesses(muxHome) {
  assertOwnHome(muxHome);
  const needle = basename(muxHome);
  const out = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' });
  return out
    .split('\n')
    .map((line) => line.trim().match(/^(\d+)\s+(.*)$/))
    .filter((m) => m && Number(m[1]) !== process.pid && m[2].includes(needle))
    .map((m) => Number(m[1]));
}

/** Stop the mux daemon (and anything else) naming this run's mux home, then remove the home. */
export async function stopMux(muxHome) {
  assertOwnHome(muxHome);
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    const deadline = Date.now() + 3000;
    let pids = ownedProcesses(muxHome);
    while (pids.length && Date.now() < deadline) {
      await sleep(100);
      pids = ownedProcesses(muxHome);
    }
    for (const pid of pids) {
      try {
        process.kill(pid, signal);
      } catch {
        /* gone meanwhile */
      }
    }
  }
  rmSync(muxHome, { recursive: true, force: true });
}
