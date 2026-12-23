/**
 * RemoteProvider's connection status when its tmux control channel cannot stay up, through the real provider wiring
 * (`RemoteProvider.tmuxControl()` and its manager hooks) over a fake transport; no live SSH. Main does not forward a
 * remote control-mode `exit`, so the status is the renderer's only signal: a channel the manager gives up on must
 * leave the project `failed` (the offline state with Reconnect), never `connected` over a dead terminal.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteConnectionSpec } from '../types';

const hoisted = vi.hoisted(() => ({
  settings: { deterministicSessionNames: false, muxPersistScrollback: true, muxScrollbackLines: 10_000 },
  transport: null as unknown,
}));
vi.mock('../../config', () => ({ loadSettings: () => hoisted.settings }));
vi.mock('./transportFactory', () => ({ createRemoteTransport: () => hoisted.transport }));

import { RemoteProvider } from './index';

const SPEC: RemoteConnectionSpec = {
  kind: 'remote',
  host: 'example.invalid',
  user: 'deploy',
  port: 22,
  remotePath: '/srv/repo',
};

/** A tmux control stream that answers every command and, when `flap` is set, drops on the next tick. */
class FakePty {
  private onDataCb: ((chunk: Uint8Array) => void) | null = null;
  private onCloseCb: (() => void) | null = null;
  private seq = 1;
  private closed = false;
  constructor(flap: boolean) {
    if (flap) setTimeout(() => this.drop(), 0);
  }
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

function installTransport(open: () => Promise<FakePty>): void {
  hoisted.transport = {
    onStateChange: () => () => undefined,
    openPty: vi.fn(open),
    openShell: vi.fn(async () => new FakePty(false)),
    exec: vi.fn(async () => ({ stdout: '', stderr: '', code: 0 })),
  };
}

/** A provider whose link is up (helper ready), as after `connect()`. */
function connectedProvider(): RemoteProvider {
  const provider = new RemoteProvider('proj-flap', SPEC, {});
  const machine = (provider as unknown as { machine: { toConnecting(): void; toConnected(): void } }).machine;
  machine.toConnecting();
  machine.toConnected();
  return provider;
}

let provider: RemoteProvider | null = null;
beforeEach(() => {
  vi.useFakeTimers();
  for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => {
  provider?.tmuxControl().close();
  provider = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('RemoteProvider status when its control channel cannot stay up', () => {
  it('a channel that opens and drops until the manager gives up ends in failed, not connected', async () => {
    installTransport(async () => new FakePty(true));
    provider = connectedProvider();
    const states: string[] = [];
    provider.onStatusChange((s) => states.push(s.state));
    await provider.tmuxControl().open();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(provider.status().state).toBe('failed');
    expect(states.at(-1)).toBe('failed');
    // Each successful reattach reported connected again before the next drop.
    expect(states).toContain('connected');
  });

  it('a reattach whose opener keeps failing ends in failed', async () => {
    let opens = 0;
    installTransport(async () => {
      opens += 1;
      if (opens === 1) return new FakePty(false);
      throw new Error('ssh channel refused');
    });
    provider = connectedProvider();
    await provider.tmuxControl().open();
    // The live channel drops; every reattach is refused.
    const pty = (await (hoisted.transport as { openPty: { mock: { results: Array<{ value: Promise<FakePty> }> } } }).openPty
      .mock.results[0]!.value) as FakePty;
    pty.drop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(provider.status().state).toBe('failed');
  });

  it('leaves a project that is no longer up as it is (no failed over a disconnect)', () => {
    installTransport(async () => new FakePty(false));
    provider = connectedProvider();
    const machine = (provider as unknown as { machine: { toDisconnected(): void } }).machine;
    machine.toDisconnected();
    provider.tmuxControl().onReattachExhausted?.();
    expect(provider.status().state).toBe('disconnected');
  });
});
