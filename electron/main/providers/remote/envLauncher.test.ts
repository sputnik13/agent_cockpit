import { describe, it, expect, vi } from 'vitest';
import type { DevEnvConfig } from '@shared/settings';
import {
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
    expect(s).toContain('-p TasksMax=512');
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
    expect(calls).toHaveLength(3);
    expect(calls[0]).toContain('stat -fc'); // preflight probe
    expect(calls[1]).toContain('show-options -g'); // running-backend probe
    expect(calls[2]).toContain('is-active cockpit-devenv.scope');
    expect(calls[2]).toContain('systemd-run --user --scope --unit=cockpit-devenv');
    expect(calls[2]).toContain('-p MemoryMax=16384M');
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
    expect(calls).toHaveLength(1);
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
