import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import type { DevEnvConfig } from '@shared/settings';

vi.mock('electron', () => ({ app: { isPackaged: false } }));

import {
  effectiveMemoryMaxMb,
  parseHostMemKb,
  parseScopeState,
  createEnvLauncher,
  scopeStateCommand,
  scopedDaemonStart,
  systemdScopeWrap,
  preflightReason,
  DEV_ENV_SCOPE_UNIT,
  type EnvLauncherContext,
} from './envLauncher';
import { MUX_DAEMON_PGREP } from './mux';

const CAPABLE = 'cg=cgroup2fs\nVersion=257\nLinger=yes\n';
/** The scope unit is free (no daemon either). */
const FREE = 'scope=0\nunitcg=\ndaemon=0\n';
/** The unit's cgroup on a systemd user manager. */
const UNIT_CG = '/user.slice/user-1000.slice/user@1000.service/app.slice/cockpit-devenv.scope';
/** The unit is active and the daemon runs in it. */
const INSIDE = `scope=1\nunitcg=${UNIT_CG}\ndaemon=1\ndcg=${UNIT_CG}\n`;
/** The unit is active (an older payload holds it) and the daemon runs OUTSIDE it (the held-scope uncapped start, T-H8). */
const HELD_DAEMON_OUTSIDE =
  `scope=1\nunitcg=${UNIT_CG}\ndaemon=1\ndcg=/user.slice/user-1000.slice/session-4.scope\n`;
/** The unit is free and a daemon runs (started before the cap). */
const FREE_DAEMON_OUTSIDE = 'scope=0\nunitcg=\ndaemon=1\ndcg=/user.slice/user-1000.slice/session-4.scope\n';

/** A host whose preflight prints `preflight` and whose scope probe prints `scope`. */
function fakeHost(preflight: string, scope = FREE): { ctx: EnvLauncherContext; calls: string[] } {
  const calls: string[] = [];
  const exec = vi.fn(async (cmd: string) => {
    calls.push(cmd);
    if (cmd.includes('stat -fc')) return { stdout: preflight, stderr: '', code: 0 };
    if (cmd.includes('echo scope=')) return { stdout: scope, stderr: '', code: 0 };
    if (cmd.includes('set-property')) return { stdout: 'applied\n', stderr: '', code: 0 };
    return { stdout: '', stderr: '', code: 0 };
  });
  return { ctx: { transport: { exec }, scopeUnit: DEV_ENV_SCOPE_UNIT, hostLabel: 'me@host' }, calls };
}

const dev = (mode: string, memoryMaxMb = 16384, tasksMax?: number): DevEnvConfig =>
  ({ mode, memoryMaxMb, ...(tasksMax === undefined ? {} : { tasksMax }) }) as DevEnvConfig;

/** What a launcher started a host command with: never a terminal server, never a kill or a stop. */
const startedOrStopped = (calls: string[]): string[] =>
  calls.filter((c) => /new-session|start-server|kill|pkill|systemctl --user stop|systemd-run/.test(c));

describe('systemdScopeWrap', () => {
  it('wraps the daemon start in the --user scope with the cap and OOMPolicy=continue, and no bus denial', () => {
    const s = systemdScopeWrap({ scopeUnit: 'cockpit-devenv', memoryMaxMb: 16384 }, 'DAEMON --home h');
    expect(s).toContain('systemd-run --user --scope --unit=cockpit-devenv');
    expect(s).toContain('-p MemoryMax=16384M');
    expect(s).toContain('-p MemorySwapMax=0');
    expect(s).toContain('-p TasksMax=4096');
    // surgical OOM: kill the runaway, keep the daemon alive
    expect(s).toContain('-p OOMPolicy=continue');
    // the daemon spawns its panes itself: the user bus stays in their environment
    expect(s).not.toContain('env -u');
    expect(s.endsWith(' DAEMON --home h')).toBe(true);
  });

  it('threads devEnv.tasksMax into the scope wrap', () => {
    expect(systemdScopeWrap({ scopeUnit: 'u', memoryMaxMb: 1024, tasksMax: 9000 }, 'x')).toContain('-p TasksMax=9000');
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

/** A fake `systemctl` (is-active exit status, the unit's ControlGroup) and `pgrep` (exit status, pids). */
function fakeTools(bin: string, o: { active: number; unitCg: string; pgrep: number; pids: string[] }): void {
  writeFileSync(
    join(bin, 'systemctl'),
    '#!/bin/sh\n' +
      `case "$*" in *is-active*) exit ${o.active} ;; *ControlGroup*) printf '%s\\n' '${o.unitCg}' ;; esac\n`,
  );
  writeFileSync(join(bin, 'pgrep'), `#!/bin/sh\nprintf '${o.pids.map((p) => `${p}\\n`).join('')}'\nexit ${o.pgrep}\n`);
  chmodSync(join(bin, 'systemctl'), 0o755);
  chmodSync(join(bin, 'pgrep'), 0o755);
}

describe('the scope probe', () => {
  it('asks systemd about the unit and its cgroup, and pgrep for the daemon', () => {
    const c = scopeStateCommand('cockpit-devenv');
    expect(c).toContain('systemctl --user is-active -q cockpit-devenv.scope');
    expect(c).toContain('show -p ControlGroup --value cockpit-devenv.scope');
    expect(c).toContain(MUX_DAEMON_PGREP);
    expect(c).toContain('"/proc/$p/cgroup"');
    // An unquoted `?` is a glob: zsh refuses an unmatched one ("no matches found") and prints nothing.
    expect(c).toContain("echo 'daemon=?'");
  });

  it('runs in sh, bash and zsh and tells inside, outside, none and unknown apart from real cgroup files', () => {
    const bin = mkdtempSync(join(tmpdir(), 'scope-probe-'));
    const proc = mkdtempSync(join(tmpdir(), 'scope-proc-'));
    try {
      const pidCg = (pid: string, cg: string): void => {
        mkdirSync(join(proc, pid), { recursive: true });
        writeFileSync(join(proc, pid, 'cgroup'), `0::${cg}\n`);
      };
      pidCg('101', UNIT_CG); // the daemon, in the unit
      pidCg('102', `${UNIT_CG}/sub`); // a handoff child below it
      pidCg('201', '/user.slice/user-1000.slice/session-4.scope'); // a daemon outside the unit
      const cases: Array<[string, Parameters<typeof fakeTools>[1], ReturnType<typeof parseScopeState>]> = [
        ['free, none', { active: 3, unitCg: '', pgrep: 1, pids: [] }, { held: false, daemon: 'none' }],
        ['held, none', { active: 0, unitCg: UNIT_CG, pgrep: 1, pids: [] }, { held: true, daemon: 'none' }],
        ['held, inside', { active: 0, unitCg: UNIT_CG, pgrep: 0, pids: ['101'] }, { held: true, daemon: 'inside' }],
        ['held, child inside', { active: 0, unitCg: UNIT_CG, pgrep: 0, pids: ['201', '102'] }, { held: true, daemon: 'inside' }],
        ['held, outside', { active: 0, unitCg: UNIT_CG, pgrep: 0, pids: ['201'] }, { held: true, daemon: 'outside' }],
        ['free, outside', { active: 3, unitCg: '', pgrep: 0, pids: ['201'] }, { held: false, daemon: 'outside' }],
        ['held, pid gone', { active: 0, unitCg: UNIT_CG, pgrep: 0, pids: ['999'] }, { held: true, daemon: 'unknown' }],
        ['held, pgrep failed', { active: 0, unitCg: UNIT_CG, pgrep: 2, pids: [] }, { held: true, daemon: 'unknown' }],
      ];
      for (const [name, tools, want] of cases) {
        fakeTools(bin, tools);
        for (const shell of ['/bin/sh', '/bin/bash', '/bin/zsh']) {
          const out = execFileSync(shell, ['-c', scopeStateCommand('cockpit-devenv', proc)], {
            env: { ...process.env, PATH: `${bin}:${process.env['PATH'] ?? ''}`, HOME: bin },
          }).toString();
          expect(parseScopeState(out), `${shell} ${name}: ${out}`).toEqual(want);
        }
      }
    } finally {
      rmSync(bin, { recursive: true, force: true });
      rmSync(proc, { recursive: true, force: true });
    }
  });

  it('reads `daemon=1` as inside only when a daemon cgroup is the unit or below it', () => {
    expect(parseScopeState(FREE)).toEqual({ held: false, daemon: 'none' });
    expect(parseScopeState(INSIDE)).toEqual({ held: true, daemon: 'inside' });
    expect(parseScopeState(HELD_DAEMON_OUTSIDE)).toEqual({ held: true, daemon: 'outside' });
    expect(parseScopeState(FREE_DAEMON_OUTSIDE)).toEqual({ held: false, daemon: 'outside' });
    // A sibling whose name only starts with the unit's is not in it.
    expect(parseScopeState(`scope=1\nunitcg=${UNIT_CG}\ndaemon=1\ndcg=${UNIT_CG}-other\n`)).toEqual({
      held: true,
      daemon: 'outside',
    });
    // The bare `daemon=1` of the older probe (no cgroups) is never read as inside.
    expect(parseScopeState('scope=1\ndaemon=1\n')).toEqual({ held: true, daemon: 'unknown' });
    expect(parseScopeState(`scope=1\nunitcg=\ndaemon=1\ndcg=${UNIT_CG}\n`)).toEqual({ held: true, daemon: 'unknown' });
    expect(parseScopeState(`scope=1\nunitcg=${UNIT_CG}\ndaemon=1\ndcg=\n`)).toEqual({ held: true, daemon: 'unknown' });
    expect(parseScopeState('scope=1\nunitcg=x\ndaemon=0\n')).toEqual({ held: true, daemon: 'none' });
    expect(parseScopeState('scope=1\ndaemon=?\n')).toEqual({ held: true, daemon: 'unknown' });
    expect(parseScopeState('scope=1\n')).toEqual({ held: true, daemon: 'unknown' });
    expect(parseScopeState('garbage')).toBeNull();
  });
});

describe('scopedDaemonStart (decides the scope when the daemon starts)', () => {
  /** Runs the wrapped start under `shell` with a fake systemctl (is-active exit `active`) and systemd-run. */
  function startWith(shell: string, active: number): string {
    const bin = mkdtempSync(join(tmpdir(), 'scoped-start-'));
    try {
      writeFileSync(join(bin, 'systemctl'), `#!/bin/sh\nexit ${active}\n`);
      // systemd-run --scope execs its command after the options; the fake records that it ran, then does the same.
      writeFileSync(
        join(bin, 'systemd-run'),
        '#!/bin/sh\necho "systemd-run $*"\nwhile test $# -gt 0; do case "$1" in -p) shift 2 ;; --*) shift ;; *) break ;; esac; done\nexec "$@"\n',
      );
      writeFileSync(join(bin, 'daemon'), '#!/bin/sh\necho "daemon $*"\n');
      for (const f of ['systemctl', 'systemd-run', 'daemon']) chmodSync(join(bin, f), 0o755);
      const cmd = scopedDaemonStart(
        { scopeUnit: 'cockpit-devenv', memoryMaxMb: 2048 },
        `"$HOME/daemon" --home "$HOME/it's here"`,
      );
      return execFileSync(shell, ['-c', cmd], {
        env: { ...process.env, PATH: `${bin}:${process.env['PATH'] ?? ''}`, HOME: bin },
      }).toString();
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  }

  it('a free unit: the daemon starts in the capped scope, with OOMPolicy=continue', () => {
    for (const shell of ['/bin/sh', '/bin/bash', '/bin/zsh']) {
      const out = startWith(shell, 3);
      expect(out, shell).toMatch(/^systemd-run --user --scope --unit=cockpit-devenv .*-p MemoryMax=2048M/m);
      expect(out, shell).toContain('-p OOMPolicy=continue');
      expect(out, shell).toMatch(/^daemon --home .*\/it's here$/m);
    }
  });

  it('an active unit (an older payload, a foreign process): the daemon still starts, uncapped, never via systemd-run', () => {
    for (const shell of ['/bin/sh', '/bin/bash', '/bin/zsh']) {
      const out = startWith(shell, 0);
      expect(out, shell).not.toContain('systemd-run');
      expect(out, shell).toMatch(/^daemon --home .*\/it's here$/m);
    }
  });
});

describe('createEnvLauncher', () => {
  it('no cap: ensure runs nothing on the host, every wrap is identity', async () => {
    const { ctx, calls } = fakeHost(CAPABLE);
    const l = createEnvLauncher(dev('none'), ctx);
    await l.ensure();
    expect(calls).toEqual([]);
    expect(l.wrapExec('X')).toBe('X');
    expect(l.wrapDaemonStart('D')).toBe('D');
  });

  it('any mode but systemd-scope (an older value read raw) is no cap', async () => {
    for (const mode of ['none', 'devcontainer', 'x']) {
      const { ctx, calls } = fakeHost(CAPABLE);
      const l = createEnvLauncher(dev(mode), ctx);
      await l.ensure();
      expect(calls, mode).toEqual([]);
      expect(l.wrapDaemonStart('D'), mode).toBe('D');
    }
  });

  it('systemd-scope on a capable host with a free scope: probes, starts nothing, and the daemon start enters the scope', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const { ctx, calls } = fakeHost(CAPABLE);
    const l = createEnvLauncher(dev('systemd-scope', 8192), ctx);
    expect(l.wrapDaemonStart('D')).toBe('D'); // before ensure(): uncapped
    await l.ensure();
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain('stat -fc'); // preflight
    expect(calls[1]).toContain('is-active -q cockpit-devenv.scope'); // scope probe
    expect(startedOrStopped(calls)).toEqual([]);
    const w = l.wrapDaemonStart('D');
    expect(w).toBe(scopedDaemonStart({ scopeUnit: 'cockpit-devenv', memoryMaxMb: 8192 }, 'D'));
    expect(w).toContain('systemd-run --user --scope --unit=cockpit-devenv');
    expect(w).toContain('-p MemoryMax=8192M');
    info.mockRestore();
    expect(l.wrapExec('X')).toBe('X'); // identity (the cap is on the daemon)
  });

  it('systemd-scope on a host that cannot run the scope: uncapped with a WARN, only the preflight runs', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { ctx, calls } = fakeHost('cg=cgroup2fs\nVersion=257\nLinger=no\n');
    const l = createEnvLauncher(dev('systemd-scope'), ctx);
    await expect(l.ensure()).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('stat -fc');
    expect(l.wrapDaemonStart('D')).toBe('D');
    expect(warn.mock.calls.some((c) => String(c[0]).includes('dev-env uncapped on me@host'))).toBe(true);
    warn.mockRestore();
  });
});

/** The WARN and INFO lines logged during `run`. */
async function logsDuring(run: () => Promise<void>): Promise<{ warns: string[]; infos: string[] }> {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
  try {
    await run();
    const lines = (m: typeof warn): string[] => m.mock.calls.map((c) => c.map(String).join(' '));
    return { warns: lines(warn), infos: lines(info) };
  } finally {
    warn.mockRestore();
    info.mockRestore();
  }
}

/** The WARN lines logged during `run`. */
async function warnsDuring(run: () => Promise<void>): Promise<string[]> {
  return (await logsDuring(run)).warns;
}

/**
 * The decision follows where OUR daemon runs, not merely whether one runs: only a daemon inside the unit's cgroup
 * makes the scope ours (limits pushed, "capped"). A daemon outside it is WARNed on every connect and nothing is
 * pushed onto a unit it is not in. A unit held by something else is never stopped. Every daemon start after a passed
 * preflight decides at start time (scopedDaemonStart), so a restart never fails on a held unit.
 */
describe('where the daemon runs decides (never a foreign scope)', () => {
  it('daemon inside the unit: capped, the current limits pushed onto it, no WARN', async () => {
    const { ctx, calls } = fakeHost(CAPABLE, INSIDE);
    const l = createEnvLauncher(dev('systemd-scope', 4096, 9000), ctx);
    expect(await warnsDuring(() => l.ensure())).toEqual([]);
    expect(calls.find((c) => c.includes('set-property'))).toContain(
      'set-property --runtime cockpit-devenv.scope MemoryMax=4096M TasksMax=9000',
    );
    expect(l.wrapDaemonStart('D')).toContain('systemd-run --user --scope');
    expect(startedOrStopped(calls)).toEqual([]);
  });

  it('unit held by an older payload, daemon outside it (after the uncapped start): WARN, no set-property, no capped line', async () => {
    const { ctx, calls } = fakeHost(CAPABLE, HELD_DAEMON_OUTSIDE);
    const l = createEnvLauncher(dev('systemd-scope', 4096), ctx);
    const { warns, infos } = await logsDuring(() => l.ensure());
    expect(calls.some((c) => c.includes('set-property'))).toBe(false);
    expect(startedOrStopped(calls)).toEqual([]);
    expect(warns.some((w) => w.includes('dev-env uncapped on me@host') && w.includes('runs outside cockpit-devenv.scope'))).toBe(true);
    expect(warns.some((w) => w.includes('nothing was stopped'))).toBe(true);
    expect(infos.some((i) => i.includes('dev-env capped'))).toBe(false);
  });

  it('WARNs again on every connect while the daemon runs outside the unit', async () => {
    for (let connect = 0; connect < 3; connect++) {
      const { ctx } = fakeHost(CAPABLE, HELD_DAEMON_OUTSIDE);
      const warns = await warnsDuring(() => createEnvLauncher(dev('systemd-scope'), ctx).ensure());
      expect(warns.some((w) => w.includes('runs outside cockpit-devenv.scope')), `connect ${connect}`).toBe(true);
    }
  });

  it('unit free, a daemon running from before the cap: WARN (an uncapped leftover), no set-property', async () => {
    const { ctx, calls } = fakeHost(CAPABLE, FREE_DAEMON_OUTSIDE);
    const l = createEnvLauncher(dev('systemd-scope'), ctx);
    const { warns, infos } = await logsDuring(() => l.ensure());
    expect(warns.some((w) => w.includes('runs outside cockpit-devenv.scope') && w.includes('until it is restarted'))).toBe(true);
    expect(calls.some((c) => c.includes('set-property'))).toBe(false);
    expect(infos.some((i) => i.includes('dev-env capped'))).toBe(false);
    // A restart of that daemon enters the free unit.
    expect(l.wrapDaemonStart('D')).toContain('systemd-run --user --scope');
  });

  it('a restart of an uncapped daemon never fails on the held unit: the start decides at start time', async () => {
    const { ctx } = fakeHost(CAPABLE, HELD_DAEMON_OUTSIDE);
    const l = createEnvLauncher(dev('systemd-scope', 4096), ctx);
    await warnsDuring(() => l.ensure());
    const w = l.wrapDaemonStart('D');
    expect(w).toBe(scopedDaemonStart({ scopeUnit: 'cockpit-devenv', memoryMaxMb: 4096 }, 'D'));
    // The plain start comes first, under the unit's is-active test (the shell behavior is pinned above).
    expect(w.indexOf('is-active -q cockpit-devenv.scope; then exec D;')).toBeGreaterThan(-1);
  });

  it('scope active and no daemon: uncapped, WARN, nothing stopped and no limit pushed onto it', async () => {
    const { ctx, calls } = fakeHost(CAPABLE, `scope=1\nunitcg=${UNIT_CG}\ndaemon=0\n`);
    const l = createEnvLauncher(dev('systemd-scope', 8192), ctx);
    const warns = await warnsDuring(() => l.ensure());
    expect(startedOrStopped(calls)).toEqual([]);
    expect(calls.some((c) => c.includes('set-property'))).toBe(false);
    expect(warns.some((w) => w.includes('dev-env uncapped on me@host') && w.includes('nothing was stopped'))).toBe(true);
    // Its start is plain while the unit stays held, and capped once it is free.
    expect(l.wrapDaemonStart('D')).toContain('is-active -q cockpit-devenv.scope; then exec D;');
  });

  it('scope active and the daemon could not be placed: WARN, no limit pushed', async () => {
    for (const probe of ['scope=1\ndaemon=?\n', 'scope=1\ndaemon=1\n', `scope=1\nunitcg=${UNIT_CG}\ndaemon=1\ndcg=\n`]) {
      const { ctx, calls } = fakeHost(CAPABLE, probe);
      const l = createEnvLauncher(dev('systemd-scope'), ctx);
      const warns = await warnsDuring(() => l.ensure());
      expect(startedOrStopped(calls), probe).toEqual([]);
      expect(calls.some((c) => c.includes('set-property')), probe).toBe(false);
      expect(warns.some((w) => w.includes('could not tell')), probe).toBe(true);
    }
  });

  it('a failed set-property does not fail ensure() and the cap stays on', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { ctx } = fakeHost(CAPABLE, INSIDE);
    const base = ctx.transport.exec as unknown as (c: string) => Promise<unknown>;
    (ctx.transport as { exec: unknown }).exec = vi.fn(async (c: string) =>
      c.includes('set-property') ? { stdout: 'failed\n', stderr: '', code: 0 } : base(c),
    );
    const l = createEnvLauncher(dev('systemd-scope', 4096), ctx);
    await expect(l.ensure()).resolves.toBeUndefined();
    expect(l.wrapDaemonStart('D')).toContain('systemd-run --user --scope');
    expect(warn.mock.calls.some((c) => String(c[0]).includes('could not update limits'))).toBe(true);
    warn.mockRestore();
  });

  it('an unreadable scope probe keeps the start-time cap, pushes nothing and says so', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { ctx, calls } = fakeHost(CAPABLE, 'garbage');
    const l = createEnvLauncher(dev('systemd-scope'), ctx);
    await l.ensure();
    expect(l.wrapDaemonStart('D')).toContain('systemd-run --user --scope');
    expect(startedOrStopped(calls)).toEqual([]);
    expect(calls.some((c) => c.includes('set-property'))).toBe(false);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('could not read the state'))).toBe(true);
    warn.mockRestore();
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
