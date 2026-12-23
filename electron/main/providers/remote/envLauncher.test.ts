import { describe, it, expect, vi } from 'vitest';
import type { DevEnvConfig } from '@shared/settings';
import {
  effectiveMemoryMaxMb,
  parseHostMemKb,
  createEnvLauncher,
  systemdScopeWrap,
  preflightReason,
  EnvLauncherError,
  DEV_ENV_SCOPE_UNIT,
  type EnvLauncherContext,
} from './envLauncher';

const SERVER_CMD = 'tmux -L agent-cockpit start-server \\; set -g exit-empty off \\; set -g history-limit 5000';

function fakeCtx(probeStdout: string): { ctx: EnvLauncherContext; calls: string[] } {
  const calls: string[] = [];
  const exec = vi.fn(async (cmd: string) => {
    calls.push(cmd);
    if (cmd.includes('stat -fc')) return { stdout: probeStdout, stderr: '', code: 0 };
    return { stdout: '', stderr: '', code: 0 };
  });
  return {
    ctx: { transport: { exec }, scopeUnit: DEV_ENV_SCOPE_UNIT, hostLabel: 'me@host', serverStartCmd: SERVER_CMD, backend: 'tmux', tmuxSocket: 'agent-cockpit' },
    calls,
  };
}

const CAPABLE = 'cg=cgroup2fs\nVersion=257\nLinger=yes\n';

describe('systemdScopeWrap', () => {
  it('builds the --user scope wrapper with cap + OOMPolicy + bus-denial', () => {
    const s = systemdScopeWrap({ scopeUnit: 'cockpit-devenv', memoryMaxMb: 16384 }, SERVER_CMD);
    expect(s).toContain('systemd-run --user --scope --unit=cockpit-devenv');
    expect(s).toContain('-p MemoryMax=16384M');
    expect(s).toContain('-p MemorySwapMax=0');
    expect(s).toContain('-p TasksMax=4096');
    // surgical OOM: kill the runaway, keep the server alive
    expect(s).toContain('-p OOMPolicy=continue');
    // deny tmux the systemd bus so panes can't escape into tmux-spawn-*.scope
    expect(s).toContain('env -u DBUS_SESSION_BUS_ADDRESS -u XDG_RUNTIME_DIR BYOBU_DISABLE=1');
    expect(s.endsWith(SERVER_CMD)).toBe(true);
  });
});

describe('preflightReason', () => {
  it('passes (null) on a capable host', () => {
    expect(preflightReason(CAPABLE)).toBeNull();
  });
  it('flags missing cgroup v2', () => {
    expect(preflightReason('cg=tmpfs\nVersion=257\nLinger=yes')).toMatch(/cgroup v2/);
  });
  it('flags unreachable user bus', () => {
    expect(preflightReason('cg=cgroup2fs\nVersion=\nLinger=yes')).toMatch(/user bus/);
  });
  it('flags lingering off with the fix', () => {
    expect(preflightReason('cg=cgroup2fs\nVersion=257\nLinger=no')).toMatch(/enable-linger/);
  });
});

describe('createEnvLauncher', () => {
  const dev = (mode: string, memoryMaxMb = 16384): DevEnvConfig =>
    ({ mode, memoryMaxMb }) as DevEnvConfig;

  it('tmux mode: ensure is a no-op, wrapExec is identity', async () => {
    const { ctx, calls } = fakeCtx(CAPABLE);
    const l = createEnvLauncher(dev('tmux'), ctx);
    await l.ensure();
    expect(calls).toEqual([]); // no exec at all
    expect(l.wrapExec('X')).toBe('X');
  });

  it('systemd-scope on a capable host: probes then issues the capped server start', async () => {
    const { ctx, calls } = fakeCtx(CAPABLE);
    const l = createEnvLauncher(dev('systemd-scope', 16384), ctx);
    await l.ensure();
    expect(calls).toHaveLength(4);
    expect(calls[0]).toContain('stat -fc'); // preflight probe
    expect(calls[1]).toContain('show-options -g'); // running-backend probe
    expect(calls[2]).toContain('set-property --runtime cockpit-devenv.scope MemoryMax=16384M TasksMax=4096');
    expect(calls[3]).toContain('is-active cockpit-devenv.scope');
    expect(calls[3]).toContain('systemd-run --user --scope --unit=cockpit-devenv');
    expect(calls[3]).toContain('-p MemoryMax=16384M');
    expect(l.wrapExec('X')).toBe('X'); // identity (cap is on the server)
  });

  it('systemd-scope on an uncapable host: falls back (no systemd-run) without throwing', async () => {
    const { ctx, calls } = fakeCtx('cg=cgroup2fs\nVersion=257\nLinger=no\n');
    const l = createEnvLauncher(dev('systemd-scope'), ctx);
    await expect(l.ensure()).resolves.toBeUndefined();
    expect(calls).toHaveLength(1); // only the probe; no scope start
    expect(calls[0]).toContain('stat -fc');
  });

  it('devcontainer (reserved) throws not-implemented', async () => {
    const { ctx } = fakeCtx(CAPABLE);
    const l = createEnvLauncher(dev('devcontainer'), ctx);
    await expect(l.ensure()).rejects.toBeInstanceOf(EnvLauncherError);
    await expect(l.ensure()).rejects.toMatchObject({ phase: 'not-implemented' });
  });
});

describe('single-scope backend payload + backend switch', () => {
  const dev = { mode: 'systemd-scope', memoryMaxMb: 8192 } as DevEnvConfig;

  function build(
    backend: 'tmux' | 'mux',
    probe: string,
    confirm?: (i: unknown) => Promise<boolean>,
  ) {
    const calls: string[] = [];
    const exec = vi.fn(async (cmd: string) => {
      calls.push(cmd);
      if (cmd.includes('stat -fc')) return { stdout: CAPABLE, stderr: '', code: 0 };
      if (cmd.includes('show-options -g')) return { stdout: probe, stderr: '', code: 0 };
      return { stdout: '', stderr: '', code: 0 };
    });
    const l = createEnvLauncher(dev, {
      transport: { exec },
      scopeUnit: DEV_ENV_SCOPE_UNIT,
      hostLabel: 'me@host',
      serverStartCmd: SERVER_CMD,
      backend,
      tmuxSocket: 'agent-cockpit',
      confirmBackendSwitch: confirm as never,
    });
    return { l, calls };
  }
  const NONE = 'tmux=0\nmux=0\nscope=0\n';

  it('daemon wrap: same cap flags, NO bus denial, no tmux env prefix', () => {
    const s = systemdScopeWrap({ scopeUnit: 'cockpit-devenv', memoryMaxMb: 1024, denyBus: false }, 'DAEMON');
    expect(s).toContain('-p MemoryMax=1024M');
    expect(s).toContain('-p OOMPolicy=continue');
    expect(s).not.toContain('env -u');
    expect(s.endsWith(' DAEMON')).toBe(true);
  });

  it('mux backend: starts NO tmux server; wrapDaemonStart enters the scope after preflight', async () => {
    const { l, calls } = build('mux', NONE);
    expect(l.wrapDaemonStart('D')).toBe('D'); // before ensure(): uncapped
    await l.ensure();
    expect(calls.some((c) => c.includes('start-server'))).toBe(false);
    expect(calls.some((c) => c.includes('systemd-run'))).toBe(false);
    const w = l.wrapDaemonStart('D');
    expect(w).toContain('systemd-run --user --scope --unit=cockpit-devenv');
    expect(w).toContain('-p MemoryMax=8192M');
    expect(w).not.toContain('env -u');
  });

  it('mux backend on an uncapable host: stays uncapped (identity), no throw', async () => {
    const calls: string[] = [];
    const l = createEnvLauncher(dev, {
      transport: { exec: vi.fn(async (c: string) => (calls.push(c), { stdout: 'cg=tmpfs', stderr: '', code: 0 })) },
      scopeUnit: DEV_ENV_SCOPE_UNIT, hostLabel: 'h', serverStartCmd: SERVER_CMD, backend: 'mux', tmuxSocket: 's',
    });
    await l.ensure();
    expect(l.wrapDaemonStart('D')).toBe('D');
    // The preflight, then the read-only backend probe for the leftover-tmux WARN; nothing started or killed.
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain('show-options -g');
  });

  it('tmux backend over a running mux daemon: confirms, kills the daemon, stops the scope, then starts capped tmux', async () => {
    const confirm = vi.fn(async () => true);
    const { l, calls } = build('tmux', 'tmux=0\nmux=1\nscope=1\n', confirm);
    await l.ensure();
    expect(confirm).toHaveBeenCalledWith({ host: 'me@host', from: 'mux', to: 'tmux' });
    const kill = calls.findIndex((c) => c.includes('pkill -TERM'));
    const stop = calls.findIndex((c) => c.includes('systemctl --user stop cockpit-devenv.scope'));
    const start = calls.findIndex((c) => c.includes('systemd-run --user --scope'));
    expect(kill).toBeGreaterThan(-1);
    expect(stop).toBeGreaterThan(kill);
    expect(start).toBeGreaterThan(stop);
  });

  it('mux backend over a running tmux server (uncapped leftover): confirms and kill-servers it', async () => {
    const confirm = vi.fn(async () => true);
    const { l, calls } = build('mux', 'tmux=1\nmux=0\nscope=0\n', confirm);
    await l.ensure();
    expect(confirm).toHaveBeenCalledOnce();
    expect(calls.some((c) => c.includes('tmux -L agent-cockpit kill-server'))).toBe(true);
    // scope was not active: nothing to stop
    expect(calls.some((c) => c.includes('systemctl --user stop'))).toBe(false);
  });

  it('declined confirmation: throws backend-switch-declined and kills NOTHING', async () => {
    const confirm = vi.fn(async () => false);
    const { l, calls } = build('mux', 'tmux=1\nmux=0\nscope=1\n', confirm);
    await expect(l.ensure()).rejects.toMatchObject({ phase: 'backend-switch-declined' });
    expect(calls.some((c) => c.includes('kill-server') || c.includes('pkill') || c.includes('stop'))).toBe(false);
    expect(l.wrapDaemonStart('D')).toBe('D');
  });

  it('no confirm callback wired: a needed switch is declined, nothing killed', async () => {
    const { l, calls } = build('tmux', 'tmux=0\nmux=1\nscope=0\n');
    await expect(l.ensure()).rejects.toMatchObject({ phase: 'backend-switch-declined' });
    expect(calls.some((c) => c.includes('pkill'))).toBe(false);
  });

  it('same-backend uncapped leftover: never asks, never kills, still proceeds', async () => {
    const confirm = vi.fn(async () => true);
    const { l, calls } = build('tmux', 'tmux=1\nmux=0\nscope=0\n', confirm);
    await l.ensure();
    expect(confirm).not.toHaveBeenCalled();
    expect(calls.some((c) => c.includes('kill-server') || c.includes('pkill'))).toBe(false);
  });

  it('same backend already capped: no prompt, no kill', async () => {
    const confirm = vi.fn(async () => true);
    const { l, calls } = build('mux', 'tmux=0\nmux=1\nscope=1\n', confirm);
    await l.ensure();
    expect(confirm).not.toHaveBeenCalled();
    expect(calls.some((c) => c.includes('pkill'))).toBe(false);
  });

  it('unparseable backend probe: skips switching (no prompt/kill) and continues', async () => {
    const confirm = vi.fn(async () => true);
    const { l, calls } = build('tmux', 'garbage', confirm);
    await l.ensure();
    expect(confirm).not.toHaveBeenCalled();
    expect(calls.some((c) => c.includes('pkill') || c.includes('kill-server'))).toBe(false);
  });
});

describe('effectiveMemoryMaxMb', () => {
  const gb = (n: number) => n * 1024 * 1024; // KiB
  it('caps the 32 GB default at 50% of host RAM', () => {
    expect(effectiveMemoryMaxMb(32768, gb(16))).toBe(8192);
    expect(effectiveMemoryMaxMb(32768, gb(32))).toBe(16384);
    expect(effectiveMemoryMaxMb(32768, gb(64))).toBe(32768);
    expect(effectiveMemoryMaxMb(32768, gb(128))).toBe(32768);
  });
  it('uses an explicit user value verbatim', () => {
    expect(effectiveMemoryMaxMb(60000, gb(32))).toBe(60000);
    expect(effectiveMemoryMaxMb(4096, gb(128))).toBe(4096);
  });
  it('falls back to 16 GB when host RAM is unknown', () => {
    expect(effectiveMemoryMaxMb(32768, null)).toBe(16384);
    expect(parseHostMemKb('memkb=\n')).toBeNull();
    expect(parseHostMemKb('cg=x\nmemkb=33554432\n')).toBe(33554432);
  });
});

describe('configurable TasksMax', () => {
  it('threads devEnv.tasksMax into the scope wrap', () => {
    expect(systemdScopeWrap({ scopeUnit: 'u', memoryMaxMb: 1024, tasksMax: 9000 }, 'x')).toContain('-p TasksMax=9000');
  });
});

describe('running-scope limit update', () => {
  const dev = { mode: 'systemd-scope', memoryMaxMb: 4096, tasksMax: 9000 } as DevEnvConfig;
  it('a failed set-property does not fail ensure() and the capped start still runs', async () => {
    const { ctx, calls } = fakeCtx(CAPABLE);
    const base = ctx.transport.exec as unknown as (c: string) => Promise<unknown>;
    (ctx.transport as { exec: unknown }).exec = vi.fn(async (c: string) =>
      c.includes('set-property') ? { stdout: 'failed\n', stderr: '', code: 0 } : base(c),
    );
    await expect(createEnvLauncher(dev, ctx).ensure()).resolves.toBeUndefined();
    expect(calls.some((c) => c.includes('systemd-run --user --scope'))).toBe(true);
  });
  it('uses the configured values', async () => {
    const { ctx, calls } = fakeCtx(CAPABLE);
    await createEnvLauncher(dev, ctx).ensure();
    expect(calls.find((c) => c.includes('set-property'))).toContain('MemoryMax=4096M TasksMax=9000');
  });
});

/**
 * A connect under Cockpit mux that cannot end a leftover tmux server (straight-tmux dev environment, or a host that
 * cannot run the scope) says so in a WARN and kills nothing: ending the other backend stays behind the confirm.
 */
describe('tmux left running under Cockpit mux', () => {
  function build(mode: 'tmux' | 'systemd-scope', backend: 'tmux' | 'mux', backendProbe: string, preflight = CAPABLE) {
    const calls: string[] = [];
    const exec = vi.fn(async (cmd: string) => {
      calls.push(cmd);
      if (cmd.includes('stat -fc')) return { stdout: preflight, stderr: '', code: 0 };
      if (cmd.includes('show-options -g')) return { stdout: backendProbe, stderr: '', code: 0 };
      return { stdout: '', stderr: '', code: 0 };
    });
    const confirm = vi.fn(async () => true);
    const l = createEnvLauncher({ mode, memoryMaxMb: 8192 } as DevEnvConfig, {
      transport: { exec },
      scopeUnit: DEV_ENV_SCOPE_UNIT,
      hostLabel: 'me@host',
      serverStartCmd: SERVER_CMD,
      backend,
      tmuxSocket: 'agent-cockpit',
      confirmBackendSwitch: confirm,
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    return { l, calls, confirm, warn };
  }
  const warned = (warn: ReturnType<typeof vi.spyOn>): boolean =>
    warn.mock.calls.some((c) => String(c[0]).includes('still running on me@host'));
  const killed = (calls: string[]): boolean => calls.some((c) => c.includes('kill-server') || c.includes('pkill'));

  it('straight-tmux dev environment: warns about the leftover server, kills nothing, asks nothing', async () => {
    const { l, calls, confirm, warn } = build('tmux', 'mux', 'tmux=1\nmux=1\nscope=0\n');
    await l.ensure();
    expect(warned(warn)).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    expect(killed(calls)).toBe(false);
    warn.mockRestore();
  });

  it('a host that cannot run the scope: warns about the leftover server, kills nothing', async () => {
    const { l, calls, confirm, warn } = build('systemd-scope', 'mux', 'tmux=1\nmux=0\nscope=0\n', 'cg=tmpfs\n');
    await l.ensure();
    expect(warned(warn)).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    expect(killed(calls)).toBe(false);
    warn.mockRestore();
  });

  it('says nothing when no tmux server runs, or under a tmux backend', async () => {
    const none = build('tmux', 'mux', 'tmux=0\nmux=1\nscope=0\n');
    await none.l.ensure();
    expect(warned(none.warn)).toBe(false);
    none.warn.mockRestore();
    const tmuxBackend = build('tmux', 'tmux', 'tmux=1\nmux=0\nscope=0\n');
    await tmuxBackend.l.ensure();
    expect(tmuxBackend.calls).toEqual([]);
    tmuxBackend.warn.mockRestore();
  });
});
