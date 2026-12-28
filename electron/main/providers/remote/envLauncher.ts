/**
 * Dev-environment launcher seam. Selected per the global `devEnv.mode` setting,
 * it decides HOW a remote host's Cockpit mux daemon (and so every pane it starts)
 * is started, so a runaway dev workload can be bounded. The provider depends on
 * the {@link EnvLauncher} interface, not the mode.
 *
 * NOTE on granularity: one daemon serves every project on a host, so the
 * systemd-scope cap bounds the host's whole cockpit dev workload (a global
 * limit), not a single project. True per-project isolation is a deferred
 * follow-up.
 */
import type { RemoteTransport } from './transportTypes';
import { DEFAULT_DEV_ENV_MEMORY_MB, DEFAULT_DEV_ENV_TASKS_MAX, type DevEnvConfig } from '@shared/settings';
import { shellQuote } from '@shared/shell/quote';
import { logger } from '../../logger';
import { MUX_DAEMON_PGREP } from './mux';

/** Stable systemd scope unit of the host's capped Cockpit mux daemon. */
export const DEV_ENV_SCOPE_UNIT = 'cockpit-devenv';

/** Host-RAM fallback when /proc/meminfo can't be read: the previous fixed default. */
const UNKNOWN_HOST_MEMORY_MB = 16384;

/** Effective MemoryMax (MB). An explicit user value (anything but the default) is
 *  used verbatim; the default 32 GB is capped at 50% of the host's RAM so a small
 *  host keeps headroom (32 GB host → 16 GB). Unknown host RAM → 16 GB. */
export function effectiveMemoryMaxMb(configuredMb: number, hostMemKb: number | null): number {
  if (configuredMb !== DEFAULT_DEV_ENV_MEMORY_MB) return configuredMb;
  if (hostMemKb === null) return Math.min(configuredMb, UNKNOWN_HOST_MEMORY_MB);
  return Math.min(configuredMb, Math.floor(hostMemKb / 1024 / 2));
}

export function parseHostMemKb(probeStdout: string): number | null {
  const m = /memkb=(\d+)/.exec(probeStdout);
  return m ? Number(m[1]) : null;
}

export interface EnvLauncher {
  /** Provision prerequisites before the project's terminals start. */
  ensure(): Promise<void>;
  /** Wrap a per-invocation host command (identity for the shipped modes). */
  wrapExec(command: string): string;
  /** Wrap the bare cockpit-mux DAEMON start command so it runs inside the cap
   *  scope (identity when uncapped). Called at every daemon launch. */
  wrapDaemonStart(command: string): string;
}

export interface EnvLauncherContext {
  transport: Pick<RemoteTransport, 'exec'>;
  /** systemd scope unit (per host, stable). */
  scopeUnit: string;
  /** Host label for log messages. */
  hostLabel: string;
}

/** Pure builder for the systemd-run scope wrapper around the daemon start command.
 *  Unit-testable without a host. */
export function systemdScopeWrap(
  opts: { scopeUnit: string; memoryMaxMb: number; tasksMax?: number },
  command: string,
): string {
  const tasks = opts.tasksMax ?? DEFAULT_DEV_ENV_TASKS_MAX;
  return (
    `systemd-run --user --scope --unit=${opts.scopeUnit} ` +
    `-p MemoryMax=${opts.memoryMaxMb}M -p MemorySwapMax=0 -p TasksMax=${tasks} ` +
    // OOMPolicy=continue: when the cap is hit, let the kernel OOM-kill only the
    // offending process(es) (MemoryOOMGroup defaults to no → per-process, not a
    // cgroup-wide group kill) and KEEP the scope + daemon running. Without it,
    // systemd's default scope OOMPolicy marks the scope `failed` and tears the
    // whole daemon down — every pane on the host dies, not just the runaway.
    // Validated on a systemd-enabled Linux host (oom_kill>0, oom_group_kill=0, scope active).
    // The daemon spawns its panes itself (never via systemd), so they stay in the
    // scope with no bus denial; the user bus stays in every pane's environment.
    `-p OOMPolicy=continue ${command}`
  );
}

/** Parse the preflight probe output; return a human reason when the host CANNOT
 *  enforce a scope cap, or null when it can. Pure (unit-testable). */
export function preflightReason(probeStdout: string): string | null {
  const cg = /cg=(\S+)/.exec(probeStdout)?.[1] ?? '';
  if (cg !== 'cgroup2fs') return `cgroup v2 not present (got '${cg || 'none'}')`;
  if (!/Version=\S/.test(probeStdout)) return 'systemd --user bus not reachable';
  if (!/Linger=yes/.test(probeStdout)) return "lingering off — run 'loginctl enable-linger <user>'";
  return null;
}

/** One probe that prints the three preflight facts for {@link preflightReason}. */
const PREFLIGHT_PROBE =
  'printf "cg=%s\\n" "$(stat -fc %T /sys/fs/cgroup 2>/dev/null)"; ' +
  'systemctl --user show -p Version 2>/dev/null || echo Version=; ' +
  'loginctl show-user "$(id -u)" -p Linger 2>/dev/null || echo Linger=; ' +
  'printf "memkb=%s\\n" "$(awk \'/^MemTotal:/{print $2}\' /proc/meminfo 2>/dev/null)"';

/**
 * Where the host's Cockpit mux daemon runs relative to the scope unit. `daemon=1` alone only says that a mux daemon
 * of this user and home runs SOMEWHERE (`MUX_DAEMON_PGREP`); whether it runs IN the unit is read by comparing each
 * daemon pid's cgroup (`/proc/<pid>/cgroup`, the cgroup v2 `0::` line) with the unit's `ControlGroup`. A failed
 * `pgrep` prints `daemon=?` (quoted: an unquoted `?` is a glob, and zsh refuses an unmatched one).
 */
const SCOPE_STATE_PROBE =
  'if systemctl --user is-active -q ${UNIT}; then echo scope=1; else echo scope=0; fi; ' +
  'printf "unitcg=%s\\n" "$(systemctl --user show -p ControlGroup --value ${UNIT} 2>/dev/null)"; ' +
  `pids=$(${MUX_DAEMON_PGREP} 2>/dev/null </dev/null); rc=$?; ` +
  'case $rc in ' +
  '0) echo daemon=1; printf "%s\\n" "$pids" | while read -r p; do ' +
  'test -n "$p" && printf "dcg=%s\\n" "$(sed -n "s/^0:://p" "${PROC}/$p/cgroup" 2>/dev/null)"; done ;; ' +
  "1) echo daemon=0 ;; *) echo 'daemon=?' ;; esac";

/**
 * Where the mux daemon runs: `inside` the unit's cgroup, `outside` it (running, but not in the unit), `none` (no
 * daemon of this user and home), or `unknown` (pgrep failed, or the cgroups could not be compared).
 */
export type DaemonPlacement = 'inside' | 'outside' | 'none' | 'unknown';

export interface ScopeState {
  /** The scope unit is active. */
  held: boolean;
  daemon: DaemonPlacement;
}

/** The command that prints {@link parseScopeState}'s input for `scopeUnit`. `procRoot` exists for tests only. */
export function scopeStateCommand(scopeUnit: string, procRoot = '/proc'): string {
  return SCOPE_STATE_PROBE.split('${UNIT}').join(`${scopeUnit}.scope`).split('${PROC}').join(procRoot);
}

/** `cgroup` is the unit's cgroup or a cgroup below it. */
function withinCgroup(cgroup: string, unitCgroup: string): boolean {
  return cgroup === unitCgroup || cgroup.startsWith(`${unitCgroup}/`);
}

/** Parse the scope probe; null when its scope line is missing. Pure. */
export function parseScopeState(stdout: string): ScopeState | null {
  const scope = /^scope=([01])$/m.exec(stdout)?.[1];
  if (scope === undefined) return null;
  const held = scope === '1';
  const daemon = /^daemon=([01?])$/m.exec(stdout)?.[1];
  if (daemon === '0') return { held, daemon: 'none' };
  if (daemon !== '1') return { held, daemon: 'unknown' };
  // A daemon runs. With the unit inactive it cannot be in it.
  if (!held) return { held, daemon: 'outside' };
  const unitCgroup = /^unitcg=(.*)$/m.exec(stdout)?.[1]?.trim() ?? '';
  const cgroups = [...stdout.matchAll(/^dcg=(.*)$/gm)].map((m) => (m[1] ?? '').trim());
  if (unitCgroup !== '' && cgroups.some((cg) => cg !== '' && withinCgroup(cg, unitCgroup))) {
    return { held, daemon: 'inside' };
  }
  // Every daemon's cgroup was read and none is in the unit: it runs outside. Anything less is unknown.
  if (unitCgroup !== '' && cgroups.length > 0 && cgroups.every((cg) => cg !== '')) return { held, daemon: 'outside' };
  return { held, daemon: 'unknown' };
}

/**
 * The daemon start command with the scope decided AT START TIME: when the unit is already active (held by an older
 * payload, a foreign process, or leftover panes) `systemd-run --unit` would fail and the host would get no daemon,
 * so the daemon starts plainly (uncapped; the next connect's `ensure()` warns); otherwise it starts in the scope.
 * One `sh -c` that `exec`s the daemon, so the started process is the daemon itself. Pure.
 */
export function scopedDaemonStart(
  opts: { scopeUnit: string; memoryMaxMb: number; tasksMax?: number },
  command: string,
): string {
  const script =
    `if systemctl --user is-active -q ${opts.scopeUnit}.scope; then exec ${command}; fi; ` +
    `exec ${systemdScopeWrap(opts, command)}`;
  return `sh -c ${shellQuote(script)}`;
}

/** No cap: the daemon starts as a plain process. An explicit choice. */
class NoCapLauncher implements EnvLauncher {
  async ensure(): Promise<void> {}
  wrapExec(command: string): string {
    return command;
  }
  wrapDaemonStart(command: string): string {
    return command;
  }
}

/**
 * Start the host's Cockpit mux daemon inside a memory-capped systemd transient
 * scope. Preflight first; on ANY failure the daemon starts uncapped with a
 * surfaced WARN (never a hard block, never silent). `wrapExec` is identity: the
 * cap is on the daemon, so every pane it starts inherits it.
 */
class SystemdScopeLauncher implements EnvLauncher {
  /** Set by ensure() once preflight passed: a daemon start may enter the scope (decided when it starts). */
  private capActive = false;

  constructor(
    private readonly ctx: EnvLauncherContext,
    private readonly configuredMemoryMaxMb: number,
    private readonly tasksMax: number = DEFAULT_DEV_ENV_TASKS_MAX,
  ) {
    this.memoryMaxMb = configuredMemoryMaxMb;
  }

  /** Resolved in ensure() from the probed host RAM; the configured value until then. */
  private memoryMaxMb: number;

  wrapExec(command: string): string {
    return command;
  }

  /** Once preflight passed every daemon start decides the scope itself, when it runs ({@link scopedDaemonStart}):
   *  a free unit is entered, an active one (whoever holds it) is left alone and the daemon starts uncapped rather
   *  than not at all. The daemon is only started when no daemon runs (its socket is absent or stale). */
  wrapDaemonStart(command: string): string {
    if (!this.capActive) return command;
    return scopedDaemonStart(
      { scopeUnit: this.ctx.scopeUnit, memoryMaxMb: this.memoryMaxMb, tasksMax: this.tasksMax },
      command,
    );
  }

  /** A scope that is already running keeps the limits it was created with, so push the
   *  current ones onto it (`set-property --runtime` changes a live scope; nothing is
   *  restarted or killed). Best-effort: a failure only warns. */
  private async applyToRunningScope(): Promise<void> {
    const { transport, scopeUnit, hostLabel } = this.ctx;
    const unit = `${scopeUnit}.scope`;
    const cmd =
      `if systemctl --user is-active -q ${unit}; then ` +
      `systemctl --user set-property --runtime ${unit} MemoryMax=${this.memoryMaxMb}M TasksMax=${this.tasksMax} ` +
      `&& echo applied || echo failed; else echo inactive; fi`;
    const res = await transport.exec(cmd, { timeoutMs: 10_000 }).catch(() => null);
    const out = res?.stdout.trim() ?? '';
    if (out === 'applied') {
      logger.info(`dev-env limits applied to running ${unit} on ${hostLabel}: MemoryMax=${this.memoryMaxMb}M TasksMax=${this.tasksMax}`, 'dev-env');
    } else if (out !== 'inactive') {
      logger.warn(`dev-env: could not update limits of running ${unit} on ${hostLabel}; they apply after the daemon is restarted`, 'dev-env');
    }
  }

  async ensure(): Promise<void> {
    const { transport, scopeUnit, hostLabel } = this.ctx;
    const probe = await transport.exec(PREFLIGHT_PROBE, { timeoutMs: 5_000 }).catch(() => null);
    const reason = probe ? preflightReason(probe.stdout) : 'preflight probe failed';
    if (reason) {
      logger.warn(`dev-env uncapped on ${hostLabel}: ${reason}`, 'dev-env');
      return; // graceful fallback — the daemon launcher starts uncapped.
    }
    this.memoryMaxMb = effectiveMemoryMaxMb(this.configuredMemoryMaxMb, parseHostMemKb(probe?.stdout ?? ''));
    const unit = `${scopeUnit}.scope`;
    // From here every daemon start goes through scopedDaemonStart, which enters the unit only when it is free.
    this.capActive = true;
    const read = await transport.exec(scopeStateCommand(scopeUnit), { timeoutMs: 5_000 }).catch(() => null);
    const state = read ? parseScopeState(read.stdout) : null;
    const nothingStopped = 'nothing was stopped';
    if (!state) {
      logger.warn(
        `dev-env: could not read the state of ${unit} on ${hostLabel}; no limit was pushed onto it, and a daemon ` +
          'started from now enters it only if it is free',
        'dev-env',
      );
      return;
    }
    switch (state.daemon) {
      case 'inside':
        // Our daemon runs in the unit: the limits it was created with are pushed up to date.
        await this.applyToRunningScope();
        logger.info(`dev-env capped on ${hostLabel}: the cockpit-mux daemon runs in ${unit} MemoryMax=${this.memoryMaxMb}M`, 'dev-env');
        return;
      case 'outside':
        // Started before the cap, or while the unit was held by something else. Warned on every connect until the
        // daemon is restarted; the unit (if active) is not ours, so nothing is pushed onto it.
        logger.warn(
          `dev-env uncapped on ${hostLabel}: the cockpit-mux daemon already runs outside ${unit}` +
            `${state.held ? `, and ${unit} is active without it` : ''}; it stays uncapped until it is restarted and ` +
            `${nothingStopped}. To cap it, stop the daemon ` +
            `${state.held ? `and end what holds the scope ('systemctl --user status ${unit}' on that host) ` : ''}` +
            'and reconnect',
          'dev-env',
        );
        return;
      case 'unknown':
        logger.warn(
          `dev-env: could not tell on ${hostLabel} whether the cockpit-mux daemon runs in ${unit}; no limit was ` +
            `pushed onto it, ${nothingStopped}, and a daemon started from now enters it only if it is free`,
          'dev-env',
        );
        return;
      case 'none':
        if (state.held) {
          // The unit name is taken and no daemon of ours runs: something else holds it. The daemon starts without the
          // cap (scopedDaemonStart) and whatever holds the scope is not ours to stop.
          logger.warn(
            `dev-env uncapped on ${hostLabel}: ${unit} is already active and no Cockpit mux daemon runs in it; the ` +
              `daemon starts without the memory cap and ${nothingStopped}. To cap it again, end what holds the scope ` +
              `('systemctl --user status ${unit}' on that host) and reconnect`,
            'dev-env',
          );
          return;
        }
        // The daemon is started lazily by RemoteMuxLauncher (through wrapDaemonStart).
        logger.info(
          `dev-env capped on ${hostLabel}: cockpit-mux daemon will start in ${unit} MemoryMax=${this.memoryMaxMb}M`,
          'dev-env',
        );
        return;
    }
  }
}

/** Select the launcher for the (global) dev-env config: the cap, or none. */
export function createEnvLauncher(devEnv: DevEnvConfig, ctx: EnvLauncherContext): EnvLauncher {
  if (devEnv.mode === 'systemd-scope') return new SystemdScopeLauncher(ctx, devEnv.memoryMaxMb, devEnv.tasksMax);
  return new NoCapLauncher();
}
