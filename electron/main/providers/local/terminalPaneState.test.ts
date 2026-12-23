/**
 * `LocalTerminalManager.paneState`: what a session-per-tab terminal's input would reach, read from
 * tmux for exactly that session (the unified-tabs "type into a terminal" hand-off refuses on it).
 * Sessions are made with tmux directly on a private socket (named the way the manager names them), so
 * no pty is needed and the user's tmux is never touched.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LocalTerminalManager } from './terminal';
import { createTmuxSandbox, tmuxInstalled } from './tmuxTestKit';

describe.skipIf(!tmuxInstalled)('LocalTerminalManager.paneState', () => {
  const box = createTmuxSandbox('panestate');
  const mgr = new LocalTerminalManager('/tmp', 'tok', { socket: box.socket, configPath: box.conf });
  const name = (key: string): string => `agent-cockpit-terminal-tok-${key}`;
  const tmux = (...args: string[]): string => box.tmux(...args);

  beforeAll(() => {
    // Two panes in window one of kA (so synchronize-panes is meaningful); kB is a single pane.
    tmux('new-session', '-d', '-s', name('kA'), 'sleep 60');
    tmux('split-window', '-t', `${name('kA')}:`, 'sleep 60');
    tmux('new-session', '-d', '-s', name('kB'), 'sleep 60');
    // A prefix-sharing name must never answer for kB (the `=` exact-match).
    tmux('new-session', '-d', '-s', name('kB2'), 'sleep 60');
    tmux('new-session', '-d', '-s', name('kCx'), 'sleep 60');
  });
  afterAll(() => box.dispose());

  it('reports a plain pane as neither synchronized nor in a mode', () => {
    expect(mgr.paneState('kB')).toEqual({ synchronized: false, inMode: false });
  });

  it('reports synchronize-panes on the session\'s window', () => {
    tmux('set-window-option', '-t', `${name('kA')}:`, 'synchronize-panes', 'on');
    expect(mgr.paneState('kA')).toEqual({ synchronized: true, inMode: false });
  });

  it('reports a pane left in copy-mode, for that session only', () => {
    tmux('copy-mode', '-t', `${name('kB')}:`);
    expect(mgr.paneState('kB')).toEqual({ synchronized: false, inMode: true });
    expect(mgr.paneState('kB2')).toEqual({ synchronized: false, inMode: false });
  });

  it('is null (unknown, so refused) for a session tmux does not have', () => {
    expect(mgr.paneState('nope')).toBeNull();
    // 'kC' is only a PREFIX of the session kCx: an inexact match would answer for the wrong session.
    expect(mgr.paneState('kC')).toBeNull();
  });
});
