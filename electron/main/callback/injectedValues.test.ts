/**
 * Scenario 15 (value handling): a value injected into a terminal environment is
 * never restricted by charset, only rejected when it contains NUL or a line
 * break; and it reaches the pane's shell exactly, because it travels as one argv
 * operand of the pane's `env` trampoline and is never quoted or typed.
 */
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { buildCallbackEnvironment, callbackMuxOperands } from '@shared/callback/env';
import { isInjectableEnvValue } from '@shared/callback/protocol';
import { deriveSocketLocation } from './socketPath';

/** Values with every character class a path or key can legally carry. */
const AWKWARD_VALUES = [
  'plain',
  '/Users/me/Library/Application Support/Agent Cockpit/callback/abc.sock',
  '  leading and trailing  ',
  'dollar $HOME and $(subshell) and ${braces}',
  'semi;colon; and && and || and |',
  'tilde ~ and ~/home and ~user',
  'hash # and #{pane_id} and #(cmd)',
  "single ' quote and 'quoted' and it's",
  'double " quote and `backtick`',
  'back\\slash and \\n and \\\\',
  'braces { } and [brackets] and %if and %endif',
  '日本語 and émoji 🙂',
  'glob * ? and !bang',
];

describe('injected environment values (scenario 15)', () => {
  it('are accepted whatever characters they carry, except NUL and line breaks', () => {
    for (const value of AWKWARD_VALUES) expect(isInjectableEnvValue(value)).toBe(true);
    for (const value of ['a\0b', 'a\nb', 'a\r\nb']) expect(isInjectableEnvValue(value)).toBe(false);
  });

  it('may be a socket path with spaces and shell metacharacters in the userData directory', () => {
    const userDataDir = "/Users/me/My Apps/$HOME;~#'x'";
    const { socketPath } = deriveSocketLocation({ userDataDir, projectId: 'p1' });
    expect(isInjectableEnvValue(socketPath)).toBe(true);
  });
});

describe('a hostile userData directory', () => {
  it('yields an injectable socket path by way of the /tmp fallback instead of disabling callback', () => {
    const { socketPath, fallback } = deriveSocketLocation({
      userDataDir: '/tmp/Apps\nSupport',
      projectId: 'p1',
      tmpRoot: '/tmp/accb-iv-root', // pure derivation: nothing is created
    });
    expect(fallback).toBe(true);
    expect(isInjectableEnvValue(socketPath)).toBe(true);
  });
});

describe('operand round trip (scenario 15)', () => {
  /** Start a process the way a pane is started (operands before the program) and read one variable back. */
  function roundTrip(sock: string): string {
    const environment = buildCallbackEnvironment({ sock, cli: '/tmp/a/bin/cockpit' })!;
    return execFileSync(
      '/usr/bin/env',
      [...callbackMuxOperands(environment, 't1'), '/bin/sh', '-c', 'printf %s "$COCKPIT_CALLBACK_SOCK"'],
      { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
  }

  it.each(AWKWARD_VALUES.map((value) => [value]))('delivers %j exactly', (value) => {
    expect(roundTrip(value)).toBe(value);
  });

  it('delivers a socket path derived from a hostile userData directory exactly', () => {
    const { socketPath } = deriveSocketLocation({
      userDataDir: "/tmp/My Apps/$HOME;~#'x'",
      projectId: 'p1',
    });
    expect(roundTrip(socketPath)).toBe(socketPath);
  });
});
