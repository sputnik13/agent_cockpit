/**
 * RemoteProvider wiring of callback injection (scenarios 8 and 11): the project's
 * values reach a terminal only as operands of the mux pane's trampoline, read when
 * the pane is created; a terminal is never a channel on the project's own
 * transport, so nothing is typed into a shell and no variable travels in a remote
 * command. Fake transport; no live SSH.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCallbackEnvironment, type CallbackEnvironmentSource } from '@shared/callback/env';
import type { RemoteConnectionSpec } from '../types';

const hoisted = vi.hoisted(() => ({
  settings: {
    muxPersistScrollback: true,
    muxScrollbackLines: 10_000,
  },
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
const ENV = buildCallbackEnvironment({
  sock: '/run/user/1000/agent-cockpit/callback/h-aaaaaaaaaaaa.sock',
  cli: '/home/deploy/.agent-cockpit/bin/linux-amd64/cockpit',
})!;

/** A transport that records the name of every member anything reads from it. */
function installTransport(): { used: string[] } {
  const used: string[] = [];
  hoisted.transport = new Proxy(
    {},
    {
      get: (_target, name) => {
        if (typeof name !== 'string' || name === 'then') return undefined;
        used.push(name);
        if (name === 'onStateChange') return () => () => undefined;
        if (name === 'exec') return async () => ({ stdout: '', stderr: '', code: 0 });
        return async () => {
          throw new Error(`the project's transport was asked for ${name}`);
        };
      },
    },
  );
  return { used };
}

beforeEach(() => {
  for (const level of ['info', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(() => undefined);
  }
});
afterEach(() => {
  vi.restoreAllMocks();
});

const make = (callbackEnvironment?: CallbackEnvironmentSource): RemoteProvider =>
  new RemoteProvider('proj-r', SPEC, callbackEnvironment ? { callbackEnvironment } : {});

const muxOf = (provider: RemoteProvider): { shellArgs(key: string): string[] } =>
  (provider as unknown as { muxTerminalManager(): { shellArgs(key: string): string[] } }).muxTerminalManager();

describe('RemoteProvider mux injection', () => {
  it("gives its mux manager the provider's environment, as operands before the shell", () => {
    installTransport();
    expect(muxOf(make(() => ENV)).shellArgs('t1')).toEqual([
      'BYOBU_DISABLE=1',
      `COCKPIT_CALLBACK_SOCK=${ENV.vars.COCKPIT_CALLBACK_SOCK}`,
      'COCKPIT_CALLBACK_VERSION=1',
      `COCKPIT_CLI=${ENV.vars.COCKPIT_CLI}`,
      'COCKPIT_CALLBACK_MUX_KEY=t1',
      '/bin/sh',
      '-c',
      'exec "${SHELL:-/bin/sh}"',
    ]);
  });

  it('reads the values at each pane creation, not at construction', () => {
    installTransport();
    const source = vi.fn(() => ENV);
    const mux = muxOf(make(source));
    expect(source).not.toHaveBeenCalled();
    mux.shellArgs('t1');
    mux.shellArgs('t2');
    expect(source).toHaveBeenCalledTimes(2);
  });

  it('injects nothing for a provider with neither a callback handler nor a source', () => {
    installTransport();
    expect(muxOf(make()).shellArgs('t1')).toEqual([
      'BYOBU_DISABLE=1',
      '/bin/sh',
      '-c',
      'exec "${SHELL:-/bin/sh}"',
    ]);
  });
});

describe('a remote terminal is only ever a mux pane', () => {
  it('opening, writing, resizing, listing and closing a terminal ask the project transport for no channel', async () => {
    const { used } = installTransport();
    const provider = make(() => ENV);
    used.length = 0;
    // Not connected: the mux bridge refuses. What matters is that nothing falls back to the transport.
    await expect(provider.openTerminal({ cols: 80, rows: 24, key: 'k1', cwd: '/srv/repo' })).rejects.toThrow();
    await provider.writeTerminal('k1', 'ls\n');
    await provider.resizeTerminal('k1', 100, 30);
    expect(() => provider.onTerminalData('k1', () => undefined)).toThrow(/unknown terminal id/);
    expect(() => provider.onTerminalExit('k1', () => undefined)).toThrow(/unknown terminal id/);
    await provider.listTerminals().catch(() => undefined);
    await provider.closeTerminal('k1').catch(() => undefined);
    expect(used).toEqual([]);
  });
});
