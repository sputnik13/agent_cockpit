/**
 * Dev-environment launcher seam. Selected per the global `devEnv.mode` setting,
 * it decides HOW the control-mode tmux server is started on the host so a runaway
 * dev workload can be bounded. The provider depends on the {@link EnvLauncher}
 * interface, not the mode — new modes (devcontainer) are additive launchers
 * behind {@link createEnvLauncher}.
 *
 * NOTE on granularity: the cockpit tmux server runs on the shared `-L
 * agent-cockpit` socket — one server per HOST, with one session per project. So
 * the systemd-scope cap bounds the host's whole cockpit dev workload (a global
 * limit), not a single project. True per-project isolation would need a
 * per-project socket and is a deferred follow-up.
 */
import type { RemoteTransport } from './transportTypes';
import { DEFAULT_DEV_ENV_MEMORY_MB, DEFAULT_DEV_ENV_TASKS_MAX, type DevEnvConfig } from '@shared/settings';
import { logger } from '../../logger';
import {
  backendProbeCommand,
  killBackendCommand,
  parseBackendProbe,
  planBackendSwitch,
  type BackendSwitchInfo,
  type HostBackend,
} from './hostBackend';

/** Stable systemd scope unit for the per-host active backend (the shared cockpit
 *  tmux server OR the cockpit-mux daemon — only one backend runs at a time). */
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
  /** Provision prerequisites before the control session is opened. */
  ensure(): Promise<void>;
  /** Wrap a per-invocation host command (identity for the shipped modes; the
   *  reserved devcontainer mode would inject `docker exec …`). */
  wrapExec(command: string): string;
  /** Wrap the bare cockpit-mux DAEMON start command so it runs inside the cap
   *  scope (identity when uncapped). Called at every daemon launch. */
  wrapDaemonStart(command: string): string;
}

export class EnvLauncherError extends Error {
  readonly phase: 'not-implemented' | 'unsupported-host' | 'backend-switch-declined';
  constructor(message: string, phase: 'not-implemented' | 'unsupported-host' | 'backend-switch-declined') {
    super(message);
    this.name = 'EnvLauncherError';
    this.phase = phase;
  }
}

export interface EnvLauncherContext {
  transport: Pick<RemoteTransport, 'exec'>;
  /** systemd scope unit (per host/socket, stable). */
  scopeUnit: string;
  /** Host label for log messages. */
  hostLabel: string;
  /** The bare `tmux -L <socket> start-server \; set …` command (NO shell env
   *  prefix — systemd-run execs it directly; env is passed via --setenv). */
  serverStartCmd: string;
  /** Which payload the selected terminal backend runs on the host. */
  backend: HostBackend;
  /** tmux socket of the cockpit server (for probing / kill-server). */
  tmuxSocket: string;
  /** Asked before the OTHER backend is killed (ends every pane on the host).
   *  Absent or false ⇒ ensure() throws `backend-switch-declined`, nothing killed. */
  confirmBackendSwitch?: (info: BackendSwitchInfo) => Promise<boolean>;
}

/** Pure builder for the systemd-run scope wrapper around the server-start cmd.
 *  Unit-testable without a host. */
export function systemdScopeWrap(
  opts: { scopeUnit: string; memoryMaxMb: number; tasksMax?: number; denyBus?: boolean },
  serverStartCmd: string,
): string {
  const denyBus = opts.denyBus ?? true;
  const tasks = opts.tasksMax ?? DEFAULT_DEV_ENV_TASKS_MAX;
  return (
    `systemd-run --user --scope --unit=${opts.scopeUnit} ` +
    `-p MemoryMax=${opts.memoryMaxMb}M -p MemorySwapMax=0 -p TasksMax=${tasks} ` +
    // OOMPolicy=continue: when the cap is hit, let the kernel OOM-kill only the
    // offending process(es) (MemoryOOMGroup defaults to no → per-process, not a
    // cgroup-wide group kill) and KEEP the scope + tmux server running. Without
    // it, systemd's default scope OOMPolicy marks the scope `failed` and tears
    // the whole server down — every session/pane on the host dies, not just the
    // runaway. Validated on a systemd-enabled Linux host (oom_kill>0, oom_group_kill=0, scope active).
    `-p OOMPolicy=continue ` +
    // denyBus=false is the cockpit-mux DAEMON payload: it spawns panes itself
    // (never via systemd), so there is no scope-escape to gate, and denying the bus
    // would only strip DBUS_SESSION_BUS_ADDRESS/XDG_RUNTIME_DIR from every user
    // pane's environment for no benefit.
    // `env -u …` denies the tmux SERVER the systemd user bus so a systemd-enabled
    // tmux cannot move each new pane into its own uncapped `tmux-spawn-*.scope`
    // (which escapes this cap, leaving only the idle server inside it). Panes then
    // inherit the server's cgroup = the cap. BYOBU_DISABLE stays. The `-CC`
    // opener client may keep its bus — only the server gates scope creation.
    `${denyBus ? 'env -u DBUS_SESSION_BUS_ADDRESS -u XDG_RUNTIME_DIR BYOBU_DISABLE=1 ' : ''}${serverStartCmd}`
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
 * Under Cockpit mux, say so (WARN) when the host still runs the cockpit tmux server
 * and this connect does not remove it: only the systemd-scope launcher ends the
 * other backend, after the per-host confirm, so with straight tmux or a host that
 * cannot run the scope a leftover server (and every pane in it) keeps running
 * outside the app. Nothing is killed here: a kill without the confirm is not
 * allowed. Best-effort: a failed probe says nothing.
 */
export async function warnTmuxLeftUnderMux(ctx: EnvLauncherContext, why: string): Promise<void> {
  if (ctx.backend !== 'mux') return;
  const probe = await ctx.transport
    .exec(backendProbeCommand({ tmuxSocket: ctx.tmuxSocket, scopeUnit: ctx.scopeUnit }), { timeoutMs: 5_000 })
    .catch(() => null);
  const state = probe ? parseBackendProbe(probe.stdout) : null;
  if (!state?.tmux) return;
  logger.warn(
    `dev-env: the cockpit tmux server is still running on ${ctx.hostLabel} although the terminal backend is ` +
      `cockpit-mux; it was not stopped (${why}), so its panes keep running outside the app. ` +
      `To end it: tmux -L ${ctx.tmuxSocket} kill-server on that host, or use the systemd-scope dev environment ` +
      'and reconnect (it asks before it ends the other backend)',
    'dev-env',
  );
}

/** Straight tmux — no cap. The shipped default fallback and an explicit choice. */
class TmuxLauncher implements EnvLauncher {
  constructor(private readonly ctx: EnvLauncherContext) {}

  async ensure(): Promise<void> {
    // The opener starts an uncapped server itself; this mode never ends the other backend.
    await warnTmuxLeftUnderMux(this.ctx, 'the straight-tmux dev environment does not switch backends');
  }
  wrapExec(command: string): string {
    return command;
  }
  wrapDaemonStart(command: string): string {
    return command;
  }
}

/**
 * Start the shared cockpit tmux server inside a memory-capped systemd transient
 * scope. Preflight first; on ANY failure fall back to uncapped tmux with a
 * surfaced WARN (never a hard block, never silent). `wrapExec` is identity: the
 * cap is on the server, so every `-CC` attach and pane inherits it.
 */
class SystemdScopeLauncher implements EnvLauncher {
  /** Set by ensure() once preflight passed: the daemon start may enter the scope. */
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

  /** The scope holds the daemon only when preflight passed. No `is-active` guard:
   *  the daemon is only started when its socket is absent (no live daemon), and a
   *  scope with no processes is garbage-collected by systemd. */
  wrapDaemonStart(command: string): string {
    if (!this.capActive) return command;
    return systemdScopeWrap(
      { scopeUnit: this.ctx.scopeUnit, memoryMaxMb: this.memoryMaxMb, tasksMax: this.tasksMax, denyBus: false },
      command,
    );
  }

  /**
   * One scope, payload = the selected backend. If the OTHER backend's process is
   * running on the host (capped or a pre-cap leftover), stop it first (after the
   * user confirms: it ends every pane on the host) so the new backend starts
   * inside the scope. An uncapped process of the SAME backend is left alone.
   */
  private async reconcileBackend(): Promise<void> {
    const { transport, scopeUnit, hostLabel, backend, tmuxSocket } = this.ctx;
    const probe = await transport
      .exec(backendProbeCommand({ tmuxSocket, scopeUnit }), { timeoutMs: 5_000 })
      .catch(() => null);
    const state = probe ? parseBackendProbe(probe.stdout) : null;
    if (!state) {
      logger.warn(`dev-env: could not probe running backend on ${hostLabel}; not switching`, 'dev-env');
      return;
    }
    const plan = planBackendSwitch(state, backend);
    if (plan.kill) {
      const ok = this.ctx.confirmBackendSwitch
        ? await this.ctx.confirmBackendSwitch({ host: hostLabel, from: plan.kill, to: backend })
        : false;
      if (!ok) {
        throw new EnvLauncherError(
          `backend switch on ${hostLabel} declined: ${plan.kill} left running`,
          'backend-switch-declined',
        );
      }
      logger.warn(`dev-env: stopping ${plan.kill} on ${hostLabel} to switch to ${backend}`, 'dev-env');
      const killed = await transport
        .exec(killBackendCommand(plan.kill, tmuxSocket), { timeoutMs: 10_000 })
        .catch(() => null);
      if (!killed || (killed.code !== 0 && killed.code !== null)) {
        logger.warn(`dev-env: stopping ${plan.kill} on ${hostLabel} failed; continuing`, 'dev-env');
      }
      // The scope held the old payload (the wanted one was absent): release it so
      // the new payload can claim the unit name.
      if (state.scope && !state[backend]) {
        await transport
          .exec(`systemctl --user stop ${scopeUnit}.scope 2>/dev/null; true`, { timeoutMs: 10_000 })
          .catch(() => null);
      }
    } else if (plan.sameBackendUncapped) {
      logger.warn(
        `dev-env: ${backend} already running on ${hostLabel} outside ${scopeUnit}.scope ` +
          `(started before the cap); it stays uncapped until it is restarted`,
        'dev-env',
      );
    }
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
      logger.warn(`dev-env: could not update limits of running ${unit} on ${hostLabel}; they apply after the server is restarted`, 'dev-env');
    }
  }

  async ensure(): Promise<void> {
    const { transport, scopeUnit, hostLabel, serverStartCmd, backend } = this.ctx;
    const probe = await transport.exec(PREFLIGHT_PROBE, { timeoutMs: 5_000 }).catch(() => null);
    const reason = probe ? preflightReason(probe.stdout) : 'preflight probe failed';
    if (reason) {
      logger.warn(`dev-env uncapped on ${hostLabel}: ${reason}`, 'dev-env');
      // The backend switch below needs the scope, so it is skipped too.
      await warnTmuxLeftUnderMux(this.ctx, `the host cannot run the capped dev environment: ${reason}`);
      return; // graceful fallback — the opener / daemon launcher starts uncapped.
    }
    this.memoryMaxMb = effectiveMemoryMaxMb(this.configuredMemoryMaxMb, parseHostMemKb(probe?.stdout ?? ''));
    await this.reconcileBackend();
    await this.applyToRunningScope();
    if (backend === 'mux') {
      // The daemon is started lazily by RemoteMuxLauncher (through
      // wrapDaemonStart); NO tmux server is started under the mux backend.
      this.capActive = true;
      logger.info(
        `dev-env capped on ${hostLabel}: cockpit-mux daemon will start in ${scopeUnit}.scope MemoryMax=${this.memoryMaxMb}M`,
        'dev-env',
      );
      return;
    }
    // Idempotent: only create the capped server if the scope isn't already up.
    // (If a server is already running OUTSIDE a scope — e.g. started uncapped by
    // a prior connect — this no-ops the start and leaves it uncapped until the
    // server is restarted; logged below when the scope didn't come up.)
    const cmd =
      `systemctl --user is-active ${scopeUnit}.scope >/dev/null 2>&1 || ` +
      systemdScopeWrap({ scopeUnit, memoryMaxMb: this.memoryMaxMb, tasksMax: this.tasksMax }, serverStartCmd);
    const res = await transport.exec(cmd, { timeoutMs: 10_000 }).catch((e: unknown) => {
      logger.warn(`dev-env uncapped on ${hostLabel}: scope start failed (${String(e)})`, 'dev-env');
      return null;
    });
    if (res && res.code !== 0 && res.code !== null) {
      logger.warn(
        `dev-env uncapped on ${hostLabel}: scope start exited ${res.code}: ` +
          `${res.stderr.trim() || res.stdout.trim()}`,
        'dev-env',
      );
    } else if (res) {
      logger.info(`dev-env capped on ${hostLabel}: ${scopeUnit}.scope MemoryMax=${this.memoryMaxMb}M`, 'dev-env');
    }
  }
}

/** Reserved: a future Docker/devcontainer mode. Not runtime-supported yet. */
class DevcontainerLauncher implements EnvLauncher {
  private fail(): never {
    throw new EnvLauncherError('devcontainer mode is not yet supported', 'not-implemented');
  }
  async ensure(): Promise<void> {
    this.fail();
  }
  wrapExec(): string {
    return this.fail();
  }
  wrapDaemonStart(): string {
    return this.fail();
  }
}

/** Select the launcher for the (global) dev-env config. */
export function createEnvLauncher(devEnv: DevEnvConfig, ctx: EnvLauncherContext): EnvLauncher {
  switch (devEnv.mode) {
    case 'tmux':
      return new TmuxLauncher(ctx);
    case 'systemd-scope':
      return new SystemdScopeLauncher(ctx, devEnv.memoryMaxMb, devEnv.tasksMax);
    default:
      // 'devcontainer' (reserved) or any unexpected value.
      return new DevcontainerLauncher();
  }
}
