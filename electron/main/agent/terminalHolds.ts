/**
 * Terminal tabs in the earlier-session gate (docs/design/agent-pane-controls.md "Earlier sessions: archive, delete
 * and Pi's list"). Main reads harness windows of ONE terminal backend: this profile's local cockpit-mux daemon, every
 * project it serves (`muxHarnessSessions`). A session-per-tab harness window runs in a tmux session that keeps no
 * spec main reads, so it is not counted; what the delete dialog says instead is decided here.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadSettings } from '../config';
import { tmuxSocket } from '../instanceConfig';
import { connectRunningLocalMux, localMuxHome } from '../providers/local/mux';
import { MUX_HOLD_REQUEST_TIMEOUT_MS, muxHarnessSessions, preSpecMarker } from '../providers/local/muxHarnessWindows';
import { TERMINAL_SESSION_PREFIX } from '../providers/sessionKey';

/** The harness sessions this profile's cockpit-mux terminal windows hold, of any project. Rejects when unreadable. */
export function terminalHeldSessions(): Promise<Array<{ harness: string; sessionId: string }>> {
  const home = localMuxHome();
  return muxHarnessSessions(() => connectRunningLocalMux(home), MUX_HOLD_REQUEST_TIMEOUT_MS, preSpecMarker(home));
}

/** What the delete dialog must say about terminal tabs main did not read. */
export interface TerminalCaveats {
  /** A session-per-tab terminal tab may run a harness (the backend in force, or such a tab exists, or unknown). */
  sessionPerTab: boolean;
  /**
   * No cockpit-mux daemon answers but its home keeps a store: the windows it recorded come back when it starts, and
   * a harness started in one may still run (a pane can outlive a daemon that was killed).
   */
  muxStopped: boolean;
}

/** How long the tmux listing may take; past it the answer is unknown (the caveat is shown). */
export const TMUX_LS_TIMEOUT_MS = 3_000;

/** Whether any session-per-tab terminal session may exist on this machine. Unknown answers true. */
function sessionPerTabTabsMayExist(): Promise<boolean> {
  if (loadSettings().terminalBackend === 'session-per-tab') return Promise.resolve(true);
  return new Promise((resolve) => {
    execFile('tmux', ['-L', tmuxSocket(), 'ls', '-F', '#{session_name}'], { timeout: TMUX_LS_TIMEOUT_MS }, (error, stdout, stderr) => {
      if (error) {
        // No tmux: no session-per-tab tab can exist. No server, or no socket file: none runs. Anything else
        // (a socket this user cannot reach, a timeout) says nothing.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return resolve(false);
        return resolve(!/no server running on |error connecting to .*\(No such file or directory\)/.test(String(stderr)));
      }
      resolve(String(stdout).split('\n').some((line) => line.trim().startsWith(TERMINAL_SESSION_PREFIX)));
    });
  });
}

async function muxStoppedWithStore(): Promise<boolean> {
  let channel;
  try {
    channel = await connectRunningLocalMux();
  } catch {
    // Not an answer (the gate refuses then, unless the daemon became unreachable since it was read): say so.
    return true;
  }
  if (channel) {
    // Only asked whether it runs: nothing is sent. A late socket error must not go unhandled.
    channel.stdin.on('error', () => undefined);
    channel.stdin.destroy();
    return false;
  }
  return existsSync(join(localMuxHome(), 'state.db'));
}

export async function terminalCaveats(): Promise<TerminalCaveats> {
  const [sessionPerTab, muxStopped] = await Promise.all([sessionPerTabTabsMayExist(), muxStoppedWithStore()]);
  return { sessionPerTab, muxStopped };
}
