/**
 * Terminal tabs in the earlier-session gate (docs/design/agent-pane-controls.md "Earlier sessions: archive, delete
 * and Pi's list"). Main reads the harness windows of this profile's local cockpit-mux daemon, every project it serves
 * (`muxHarnessSessions`). What the delete dialog says about windows that could not be read is decided here.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { connectRunningLocalMux, localMuxHome } from '../providers/local/mux';
import { MUX_HOLD_REQUEST_TIMEOUT_MS, muxHarnessSessions, preSpecMarker } from '../providers/local/muxHarnessWindows';

/** The harness sessions this profile's cockpit-mux terminal windows hold, of any project. Rejects when unreadable. */
export function terminalHeldSessions(): Promise<Array<{ harness: string; sessionId: string }>> {
  const home = localMuxHome();
  return muxHarnessSessions(() => connectRunningLocalMux(home), MUX_HOLD_REQUEST_TIMEOUT_MS, preSpecMarker(home));
}

/** What the delete dialog must say about terminal tabs main did not read. */
export interface TerminalCaveats {
  /**
   * No cockpit-mux daemon answers but its home keeps a store: the windows it recorded come back when it starts, and
   * a harness started in one may still run (a pane can outlive a daemon that was killed).
   */
  muxStopped: boolean;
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
  return { muxStopped: await muxStoppedWithStore() };
}
