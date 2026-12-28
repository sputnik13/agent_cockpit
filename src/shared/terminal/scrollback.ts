/**
 * Single source of truth for the terminal scrollback depth.
 *
 * The cockpit-mux daemon's embedded policy (`cockpit-mux/daemon/scrollback-policy.json`, `max_lines`) is the
 * cross-language source: the daemon retains that many lines of history per pane, and the renderer's pane renderers
 * (xterm `scrollback`, wterm's retained history) keep the same depth, so what the user can scroll back through
 * matches what the daemon replays on attach.
 */
import muxScrollbackPolicy from '../../../cockpit-mux/daemon/scrollback-policy.json';

export const TERMINAL_SCROLLBACK = muxScrollbackPolicy.max_lines;
