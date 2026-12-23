/**
 * Pure helpers for telling WHICH terminal backend payload is running on a remote
 * host, and for killing the one that is not selected. Only one backend runs per
 * host at a time (tmux server for session-per-tab / control-mode, the
 * cockpit-mux daemon for cockpit-mux), and the dev-env memory cap's single
 * systemd scope holds exactly that payload. No electron/ssh2 imports: unit
 * testable with a fake transport.
 */

/** Mux home relative to the remote $HOME (shared with mux.ts). */
export const MUX_REMOTE_HOME = '.agent-cockpit/mux';
export const MUX_REMOTE_SOCKET = `${MUX_REMOTE_HOME}/mux.sock`;

export type HostBackend = 'tmux' | 'mux';

/** Map the `terminalBackend` setting to the payload that runs on the host. */
export function backendForSetting(terminalBackend: string): HostBackend {
  return terminalBackend === 'cockpit-mux' ? 'mux' : 'tmux';
}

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
 * caller must then not act as if no daemon ran). Shared by the backend probe, the
 * backend kill and the launcher's stale-socket check (mux.ts `ensureDaemonCommand`).
 */
export const MUX_DAEMON_PGREP = `pgrep -u "$(id -u)" -f "${MUX_DAEMON_REGEX}"`;

export interface HostBackendState {
  tmux: boolean;
  mux: boolean;
  /** The dev-env scope unit is active (holds the capped payload). */
  scope: boolean;
}

/** One exec reporting `tmux=<0|1> mux=<0|1> scope=<0|1>` lines. */
export function backendProbeCommand(opts: { tmuxSocket: string; scopeUnit: string }): string {
  return [
    `tmux -L ${opts.tmuxSocket} show-options -g >/dev/null 2>&1 && echo tmux=1 || echo tmux=0`,
    `${MUX_DAEMON_PGREP} >/dev/null 2>&1 && echo mux=1 || echo mux=0`,
    `systemctl --user is-active ${opts.scopeUnit}.scope >/dev/null 2>&1 && echo scope=1 || echo scope=0`,
  ].join('; ');
}

/** Parse the probe; null when any fact is missing (unknown ⇒ caller skips switching). */
export function parseBackendProbe(stdout: string): HostBackendState | null {
  const get = (k: string): boolean | null => {
    const m = new RegExp(`^${k}=([01])$`, 'm').exec(stdout);
    return m ? m[1] === '1' : null;
  };
  const tmux = get('tmux');
  const mux = get('mux');
  const scope = get('scope');
  if (tmux === null || mux === null || scope === null) return null;
  return { tmux, mux, scope };
}

export interface BackendSwitchPlan {
  /** The running payload that is NOT the selected backend and must be killed. */
  kill: HostBackend | null;
  /** The selected backend already runs but outside the cap scope (pre-fix leftover):
   *  left running, never killed silently. */
  sameBackendUncapped: boolean;
}

export function planBackendSwitch(state: HostBackendState, wanted: HostBackend): BackendSwitchPlan {
  const other: HostBackend = wanted === 'tmux' ? 'mux' : 'tmux';
  return {
    kill: state[other] ? other : null,
    sameBackendUncapped: state[wanted] && !state.scope,
  };
}

/** Shell command that stops the given backend payload on the host (idempotent). */
export function killBackendCommand(backend: HostBackend, tmuxSocket: string): string {
  if (backend === 'tmux') return `tmux -L ${tmuxSocket} kill-server 2>/dev/null; true`;
  // No pidfile exists and `mux.shutdown` refuses while panes are live, so signal
  // the daemon by command line, escalate if it lingers, then remove the stale
  // socket (the launcher also checks that no daemon process remains before it
  // treats a leftover socket as stale).
  const pat = `"${MUX_DAEMON_REGEX}"`;
  return [
    `pkill -TERM -u "$(id -u)" -f ${pat}`,
    'for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do',
    `  ${MUX_DAEMON_PGREP} >/dev/null 2>&1 || break`,
    '  sleep 0.1',
    'done',
    `pkill -KILL -u "$(id -u)" -f ${pat}`,
    `rm -f "$HOME/${MUX_REMOTE_SOCKET}"`,
    'true',
  ].join('\n');
}

export interface BackendSwitchInfo {
  host: string;
  /** The backend that will be killed. */
  from: HostBackend;
  to: HostBackend;
}

const NAMES: Record<HostBackend, string> = { tmux: 'tmux', mux: 'cockpit-mux' };

/** Confirmation copy: names the host and says open panes will end. */
export function backendSwitchPrompt(info: BackendSwitchInfo): { message: string; detail: string } {
  return {
    message: `Switch terminal backend on ${info.host}?`,
    detail:
      `${NAMES[info.from]} is running on ${info.host} but the selected backend is ${NAMES[info.to]}. ` +
      `Switching stops ${NAMES[info.from]} and ENDS ALL OPEN TERMINAL PANES on that host ` +
      `(every project, and any other Cockpit install using it). ${NAMES[info.to]} then starts ` +
      `inside the dev-environment memory cap. Cancel to leave everything running and not connect.`,
  };
}
