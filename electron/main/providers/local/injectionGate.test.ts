/**
 * LocalProvider wiring of callback injection: the project's values reach a
 * terminal only as operands of its mux pane's trampoline, read when the pane is
 * created. No setting gates it: a mux session is namespaced by the raw project
 * id, so two projects never share a pane.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCallbackEnvironment } from '@shared/callback/env';

const hoisted = vi.hoisted(() => ({
  settings: {
    muxPersistScrollback: true,
    muxScrollbackLines: 10_000,
  } as Record<string, unknown>,
}));
vi.mock('electron', () => ({ app: { isPackaged: false } }));
vi.mock('../../config', () => ({ loadSettings: () => hoisted.settings }));

import { LocalProvider } from './index';

const ENV = buildCallbackEnvironment({
  sock: '/tmp/a/aaaaaaaaaaaa.sock',
  cli: '/tmp/a/bin/cockpit',
})!;

interface Internals {
  muxTerminalManager(): { shellArgs(key: string): string[] };
}
const internals = (p: LocalProvider): Internals => p as unknown as Internals;

beforeEach(() => {
  for (const level of ['info', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(() => undefined);
  }
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('LocalProvider mux injection', () => {
  it("gives the local mux manager the project's environment", () => {
    const provider = new LocalProvider('p1', '/repo', { callbackEnvironment: () => ENV });
    const args = internals(provider).muxTerminalManager().shellArgs('t1');
    expect(args).toEqual([
      'BYOBU_DISABLE=1',
      'COCKPIT_CALLBACK_SOCK=/tmp/a/aaaaaaaaaaaa.sock',
      'COCKPIT_CALLBACK_VERSION=1',
      'COCKPIT_CLI=/tmp/a/bin/cockpit',
      'COCKPIT_CALLBACK_MUX_KEY=t1',
      '/bin/sh',
      '-c',
      'exec "${SHELL:-/bin/sh}"',
    ]);
  });

  it('reads the values at each pane creation, not at construction', () => {
    const source = vi.fn(() => ENV);
    const mux = internals(new LocalProvider('p1', '/repo', { callbackEnvironment: source })).muxTerminalManager();
    expect(source).not.toHaveBeenCalled();
    mux.shellArgs('t1');
    mux.shellArgs('t2');
    expect(source).toHaveBeenCalledTimes(2);
  });

  it('is gated by no setting: a retired key left in the settings changes nothing', () => {
    hoisted.settings.deterministicSessionNames = true;
    try {
      const provider = new LocalProvider('p1', '/repo', { callbackEnvironment: () => ENV });
      expect(internals(provider).muxTerminalManager().shellArgs('t1')).toContain('COCKPIT_CALLBACK_MUX_KEY=t1');
    } finally {
      delete hoisted.settings.deterministicSessionNames;
    }
  });

  it('injects nothing when the provider has no callback environment', () => {
    const provider = new LocalProvider('p1', '/repo');
    expect(internals(provider).muxTerminalManager().shellArgs('t1')).toEqual([
      'BYOBU_DISABLE=1',
      '/bin/sh',
      '-c',
      'exec "${SHELL:-/bin/sh}"',
    ]);
  });
});
