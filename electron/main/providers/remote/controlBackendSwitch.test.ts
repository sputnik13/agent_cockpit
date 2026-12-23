/**
 * A remote project's tmux control manager under a terminal backend change, through the real provider wiring
 * (`RemoteProvider.tmuxControl()` / `closeTmuxControl`) over a fake transport; no live SSH. Under Cockpit mux the
 * manager must never run its opener (`start-server` + `new-session -A` on the host): not on open, not on a
 * scheduled reattach. This is how tmux "came back" on remotes after a switch to Cockpit mux.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteConnectionSpec } from '../types';

const hoisted = vi.hoisted(() => ({
  settings: {
    deterministicSessionNames: false,
    muxPersistScrollback: true,
    muxScrollbackLines: 10_000,
    terminalBackend: 'control-mode' as string,
  },
  transport: null as unknown,
}));
vi.mock('../../config', () => ({ loadSettings: () => hoisted.settings }));
vi.mock('./transportFactory', () => ({ createRemoteTransport: () => hoisted.transport }));

import { RemoteProvider } from './index';
import { TmuxControlNotAllowedError } from './tmuxControl';

const SPEC: RemoteConnectionSpec = {
  kind: 'remote',
  host: 'example.invalid',
  user: 'deploy',
  port: 22,
  remotePath: '/srv/repo',
};

/** A tmux control stream that answers every command; `drop()` ends it as a lost link would. */
class FakePty {
  private onDataCb: ((chunk: Uint8Array) => void) | null = null;
  private onCloseCb: (() => void) | null = null;
  private seq = 1;
  closed = false;
  write(): void {
    this.seq += 1;
    this.onDataCb?.(new Uint8Array(Buffer.from(`%begin 1700000000 ${this.seq} 1\r\n%end 1700000000 ${this.seq} 1\r\n`, 'latin1')));
  }
  onData(cb: (chunk: Uint8Array) => void): void {
    this.onDataCb = cb;
    cb(new Uint8Array(Buffer.from('%begin 1699999999 1 0\r\n%end 1699999999 1 0\r\n', 'latin1')));
  }
  onClose(cb: () => void): void {
    this.onCloseCb = cb;
  }
  close(): void {
    this.drop();
  }
  drop(): void {
    if (this.closed) return;
    this.closed = true;
    this.onCloseCb?.();
  }
  resize(): void {}
}

interface FakeTransport {
  onStateChange: () => () => void;
  openPty: ReturnType<typeof vi.fn>;
  exec: ReturnType<typeof vi.fn>;
  ptys: FakePty[];
}

function installTransport(): FakeTransport {
  const ptys: FakePty[] = [];
  const t: FakeTransport = {
    ptys,
    onStateChange: () => () => undefined,
    openPty: vi.fn(async () => {
      const pty = new FakePty();
      ptys.push(pty);
      return pty;
    }),
    exec: vi.fn(async () => ({ stdout: '', stderr: '', code: 0 })),
  };
  hoisted.transport = t;
  return t;
}

/** A provider whose link is up (helper ready), as after `connect()`. */
function connectedProvider(): RemoteProvider {
  const provider = new RemoteProvider('proj-switch', SPEC, {});
  const internals = provider as unknown as {
    machine: { toConnecting(): void; toConnected(): void };
    phase: string;
    host: { isUp(): boolean };
  };
  internals.machine.toConnecting();
  internals.machine.toConnected();
  // The project is up on a host whose helper is alive.
  internals.phase = 'ready';
  vi.spyOn(internals.host, 'isUp').mockReturnValue(true);
  return provider;
}

let provider: RemoteProvider | null = null;
beforeEach(() => {
  vi.useFakeTimers();
  hoisted.settings.terminalBackend = 'control-mode';
  for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => {
  provider?.tmuxControl().close();
  provider = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('remote tmux control and the Cockpit mux backend', () => {
  it('never opens a control channel under Cockpit mux', async () => {
    const t = installTransport();
    hoisted.settings.terminalBackend = 'cockpit-mux';
    provider = connectedProvider();
    await expect(provider.tmuxControl().open()).rejects.toBeInstanceOf(TmuxControlNotAllowedError);
    expect(t.openPty).not.toHaveBeenCalled();
  });

  it('a reattach scheduled before the switch does not run once the backend is Cockpit mux', async () => {
    const t = installTransport();
    provider = connectedProvider();
    await provider.tmuxControl().open();
    expect(t.openPty).toHaveBeenCalledTimes(1);
    t.ptys[0]!.drop(); // the link flaps: a reattach is scheduled, status reconnecting
    expect(provider.status().state).toBe('reconnecting');
    hoisted.settings.terminalBackend = 'cockpit-mux';
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.openPty).toHaveBeenCalledTimes(1);
    // The manager stopped for good, and the drop it surfaced is undone: the link itself is up.
    expect(provider.status().state).toBe('connected');
  });

  it('a channel lost under Cockpit mux schedules no reattach and reports no reconnecting', async () => {
    const t = installTransport();
    provider = connectedProvider();
    await provider.tmuxControl().open();
    hoisted.settings.terminalBackend = 'cockpit-mux';
    const states: string[] = [];
    provider.onStatusChange((s) => states.push(s.state));
    t.ptys[0]!.drop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.openPty).toHaveBeenCalledTimes(1);
    expect(states).not.toContain('reconnecting');
  });

  it('closeTmuxControl({kill}) detaches, cancels a pending reattach, ends the session on the host and drops the manager', async () => {
    const t = installTransport();
    provider = connectedProvider();
    const first = provider.tmuxControl();
    await first.open();
    t.ptys[0]!.drop();
    expect(first.reattachPending()).toBe(true);

    await provider.closeTmuxControl({ kill: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.openPty).toHaveBeenCalledTimes(1); // no reattach ran
    expect(provider.status().state).toBe('connected');
    const kills = t.exec.mock.calls.map((c) => String(c[0])).filter((c) => c.includes('kill-session'));
    expect(kills).toEqual([`tmux -L agent-cockpit kill-session -t '=${provider.tmuxControlSessionName()}' 2>/dev/null; true`]);
    // Never the whole server: that stays behind the per-host confirm at connect.
    expect(t.exec.mock.calls.some((c) => String(c[0]).includes('kill-server'))).toBe(false);
    expect(provider.tmuxControl()).not.toBe(first);
  });

  it('a switch that lands while a reattach is opening its channel leaves the project connected', async () => {
    const t = installTransport();
    provider = connectedProvider();
    await provider.tmuxControl().open();
    let release!: (pty: FakePty) => void;
    t.openPty.mockImplementationOnce(() => new Promise<FakePty>((resolve) => (release = resolve)));
    t.ptys[0]!.drop();
    await vi.advanceTimersByTimeAsync(60_000); // the reattach timer fired; its channel open hangs
    expect(t.openPty).toHaveBeenCalledTimes(2);
    expect(provider.status().state).toBe('reconnecting');

    await provider.closeTmuxControl({ kill: true });
    expect(provider.status().state).toBe('connected');
    const late = new FakePty();
    release(late);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(provider.status().state).toBe('connected');
  });

  it('closeTmuxControl without kill only detaches', async () => {
    const t = installTransport();
    provider = connectedProvider();
    await provider.tmuxControl().open();
    await provider.closeTmuxControl({ kill: false });
    expect(t.ptys[0]!.closed).toBe(true);
    expect(t.exec).not.toHaveBeenCalled();
  });
});
