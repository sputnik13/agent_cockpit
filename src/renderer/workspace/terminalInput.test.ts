import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  command: vi.fn(),
  controlPeek: vi.fn(),
  termPeek: vi.fn(),
  muxList: vi.fn(),
  paneState: vi.fn(),
}));

vi.mock('../tmux/tmuxStore', () => ({ useTmuxStore: { getState: () => ({ command: h.command }) } }));
vi.mock('../tmux/controlPaneRegistry', () => ({ peek: h.controlPeek }));
vi.mock('../terminal/terminalRegistry', () => ({ peek: h.termPeek }));
vi.mock('../providerClient', () => ({ agentCockpit: { muxSessions: { list: h.muxList }, terminal: { paneState: h.paneState } } }));

import { useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { typeAtPrompt } from './terminalInput';
import type { TabKey } from './workspaceTabsStore';

const key = (backend: 'control' | 'session' | 'mux', id: string): TabKey & { kind: 'terminal' } => ({
  kind: 'terminal',
  backend,
  epoch: 'e',
  id,
});

const renderer = () => ({ ready: vi.fn().mockResolvedValue(undefined), paste: vi.fn(), focus: vi.fn() });

beforeEach(() => {
  vi.useRealTimers();
  h.command.mockReset();
  h.controlPeek.mockReset();
  h.termPeek.mockReset();
  h.muxList.mockReset().mockResolvedValue([]);
  h.paneState.mockReset().mockResolvedValue({ synchronized: false, inMode: false });
  useMuxTopologyStore.setState({ byProject: {} });
});

describe('typeAtPrompt, control-mode', () => {
  it('resolves the tab\'s ACTIVE pane with an explicitly addressed query and pastes into that pane\'s renderer', async () => {
    h.command.mockResolvedValue({ lines: ['%7 0 0'], error: false });
    const r = renderer();
    h.controlPeek.mockReturnValue({ renderer: r });
    const reveal = vi.fn();
    const out = await typeAtPrompt('p1', key('control', '@3'), 'git status', reveal);
    expect(out).toEqual({ ok: true });
    expect(h.command).toHaveBeenCalledWith("display-message -p -t @3 '#{pane_id} #{pane_synchronized} #{pane_in_mode}'", 'p1');
    expect(h.controlPeek).toHaveBeenCalledWith('p1', '%7');
    expect(r.paste).toHaveBeenCalledExactlyOnceWith('git status');
    // Showing already: nothing to reveal.
    expect(reveal).not.toHaveBeenCalled();
  });

  it('a tab that tmux no longer has is gone, and nothing is pasted anywhere', async () => {
    h.command.mockResolvedValue({ lines: [], error: true });
    const out = await typeAtPrompt('p1', key('control', '@3'), 'ls', vi.fn());
    expect(out).toMatchObject({ ok: false, reason: 'tab-gone' });
    expect(h.controlPeek).not.toHaveBeenCalled();
  });

  it('refuses a window whose panes are synchronized (the text would reach several panes)', async () => {
    h.command.mockResolvedValue({ lines: ['%7 1 0'], error: false });
    const r = renderer();
    h.controlPeek.mockReturnValue({ renderer: r });
    const out = await typeAtPrompt('p1', key('control', '@3'), 'ls', vi.fn());
    expect(out).toMatchObject({ ok: false, reason: 'refused' });
    expect(r.paste).not.toHaveBeenCalled();
  });

  it('refuses a pane in copy-mode (the first byte would be a copy-mode command)', async () => {
    h.command.mockResolvedValue({ lines: ['%7 0 1'], error: false });
    const r = renderer();
    h.controlPeek.mockReturnValue({ renderer: r });
    const out = await typeAtPrompt('p1', key('control', '@3'), 'ls', vi.fn());
    expect(out).toMatchObject({ ok: false, reason: 'refused' });
    expect(out.ok ? '' : out.message).toMatch(/copy mode/);
    expect(r.paste).not.toHaveBeenCalled();
  });

  it.each([['%7'], ['%7 0'], ['%7 0 '], ['%7 x 0'], ['%7 0 ?']])(
    'an empty or unreadable state field (%j) refuses instead of passing',
    async (line) => {
      h.command.mockResolvedValue({ lines: [line], error: false });
      const r = renderer();
      h.controlPeek.mockReturnValue({ renderer: r });
      expect(await typeAtPrompt('p1', key('control', '@3'), 'ls', vi.fn())).toMatchObject({ ok: false, reason: 'refused' });
      expect(r.paste).not.toHaveBeenCalled();
    },
  );

  it('re-checks after waiting for the renderer: a pane that entered copy-mode meanwhile is refused', async () => {
    h.command.mockResolvedValueOnce({ lines: ['%7 0 0'], error: false }).mockResolvedValue({ lines: ['%7 0 1'], error: false });
    const r = renderer();
    h.controlPeek.mockReturnValueOnce(undefined).mockReturnValue({ renderer: r });
    const out = await typeAtPrompt('p1', key('control', '@3'), 'ls', vi.fn());
    expect(out).toMatchObject({ ok: false, reason: 'refused' });
    expect(r.paste).not.toHaveBeenCalled();
  });

  it('never builds a command from an id that is not a tmux window id', async () => {
    const out = await typeAtPrompt('p1', key('control', '@3; kill-server'), 'ls', vi.fn());
    expect(out).toMatchObject({ ok: false, reason: 'tab-gone' });
    expect(h.command).not.toHaveBeenCalled();
  });

  it('a pane without a renderer yet: reveals the tab, waits for the renderer, then pastes (never creating one)', async () => {
    h.command.mockResolvedValue({ lines: ['%7 0 0'], error: false });
    const r = renderer();
    h.controlPeek.mockReturnValueOnce(undefined).mockReturnValueOnce(undefined).mockReturnValue({ renderer: r });
    const reveal = vi.fn();
    const out = await typeAtPrompt('p1', key('control', '@3'), 'ls', reveal);
    expect(out).toEqual({ ok: true });
    expect(reveal).toHaveBeenCalledTimes(1);
    expect(r.paste).toHaveBeenCalledWith('ls');
  });

  it('a renderer that never appears is reported, not guessed at', async () => {
    vi.useFakeTimers();
    h.command.mockResolvedValue({ lines: ['%7 0 0'], error: false });
    h.controlPeek.mockReturnValue(undefined);
    const p = typeAtPrompt('p1', key('control', '@3'), 'ls', vi.fn());
    await vi.advanceTimersByTimeAsync(3000);
    expect(await p).toMatchObject({ ok: false, reason: 'failed' });
  });

  it('an unreachable session is reported as unavailable', async () => {
    h.command.mockRejectedValue(new Error('session gone'));
    expect(await typeAtPrompt('p1', key('control', '@3'), 'ls', vi.fn())).toMatchObject({ ok: false, reason: 'unavailable' });
  });
});

describe('typeAtPrompt, session-per-tab', () => {
  it('pastes into the tab\'s own terminal renderer, awaiting its readiness first', async () => {
    const r = renderer();
    const order: string[] = [];
    r.ready.mockImplementation(async () => void order.push('ready'));
    r.paste.mockImplementation(() => void order.push('paste'));
    h.termPeek.mockReturnValue({ renderer: r });
    const out = await typeAtPrompt('p1', key('session', 't2'), 'ls', vi.fn());
    expect(out).toEqual({ ok: true });
    expect(h.termPeek).toHaveBeenCalledWith('p1', 'terminal', 't2');
    expect(order).toEqual(['ready', 'paste']);
    // Main is asked for exactly this session, addressed by project.
    expect(h.paneState).toHaveBeenCalledWith('t2', 'p1');
  });

  it('refuses a pane in copy-mode, or with synchronized panes, without pasting', async () => {
    const r = renderer();
    h.termPeek.mockReturnValue({ renderer: r });
    h.paneState.mockResolvedValue({ synchronized: false, inMode: true });
    expect(await typeAtPrompt('p1', key('session', 't2'), 'ls', vi.fn())).toMatchObject({ ok: false, reason: 'refused' });
    h.paneState.mockResolvedValue({ synchronized: true, inMode: false });
    expect(await typeAtPrompt('p1', key('session', 't2'), 'ls', vi.fn())).toMatchObject({ ok: false, reason: 'refused' });
    expect(r.paste).not.toHaveBeenCalled();
  });

  it('refuses when the state cannot be read (null from main, or a failed call)', async () => {
    const r = renderer();
    h.termPeek.mockReturnValue({ renderer: r });
    h.paneState.mockResolvedValue(null);
    expect(await typeAtPrompt('p1', key('session', 't2'), 'ls', vi.fn())).toMatchObject({ ok: false, reason: 'refused' });
    h.paneState.mockRejectedValue(new Error('ipc'));
    expect(await typeAtPrompt('p1', key('session', 't2'), 'ls', vi.fn())).toMatchObject({ ok: false, reason: 'refused' });
    expect(r.paste).not.toHaveBeenCalled();
  });
});

describe('typeAtPrompt, cockpit-mux', () => {
  const topology = (broadcastKey?: string) => {
    useMuxTopologyStore.setState({
      byProject: {
        p1: {
          loaded: true,
          snapshot: {
            epoch: 'e',
            revision: 1,
            activeSessionId: 's1',
            sessions: [
              {
                sessionId: 's1',
                windowOrder: ['w1'],
                activeWindowId: 'w1',
                windows: [
                  {
                    windowId: 'w1',
                    activePaneId: 'pane-b',
                    zoomedPaneId: null,
                    layout: null,
                    panes: [
                      { sessionId: 's1', paneId: 'pane-a', key: 'ka', exited: false, cols: 80, rows: 24, actualCols: 80, actualRows: 24 },
                      { sessionId: 's1', paneId: 'pane-b', key: 'kb', exited: false, cols: 80, rows: 24, actualCols: 80, actualRows: 24 },
                    ],
                  },
                ],
              },
            ],
          },
        },
      },
    } as never);
    h.muxList.mockResolvedValue(
      ['ka', 'kb'].map((k) => ({ projectId: 'p1', key: k, broadcast: k === broadcastKey, broadcastScope: 'window' })),
    );
  };

  it('types into the window\'s ACTIVE pane (by the topology), not the first', async () => {
    topology();
    const r = renderer();
    h.termPeek.mockReturnValue({ renderer: r });
    expect(await typeAtPrompt('p1', key('mux', 'w1'), 'ls', vi.fn())).toEqual({ ok: true });
    expect(h.termPeek).toHaveBeenCalledWith('p1', 'terminal', 'kb');
    expect(r.paste).toHaveBeenCalledWith('ls');
  });

  it('refuses a pane with input broadcast on: the text would be typed into several panes', async () => {
    topology('kb');
    const r = renderer();
    h.termPeek.mockReturnValue({ renderer: r });
    expect(await typeAtPrompt('p1', key('mux', 'w1'), 'ls', vi.fn())).toMatchObject({ ok: false, reason: 'refused' });
    expect(r.paste).not.toHaveBeenCalled();
  });

  it('fails closed when the daemon inventory cannot be read (broadcast cannot be ruled out)', async () => {
    topology();
    h.muxList.mockRejectedValue(new Error('daemon down'));
    const r = renderer();
    h.termPeek.mockReturnValue({ renderer: r });
    expect(await typeAtPrompt('p1', key('mux', 'w1'), 'ls', vi.fn())).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(r.paste).not.toHaveBeenCalled();
  });

  /** w1 holds a terminal pane `kt` and an agent pane `agent:a1`; `active` is the daemon's active pane. */
  const mixed = (active: 'pane-t' | 'pane-a') => {
    useMuxTopologyStore.setState({
      byProject: {
        p1: {
          loaded: true,
          snapshot: {
            epoch: 'e',
            revision: 1,
            activeSessionId: 's1',
            sessions: [
              {
                sessionId: 's1',
                windowOrder: ['w1'],
                activeWindowId: 'w1',
                windows: [
                  {
                    windowId: 'w1',
                    activePaneId: active,
                    zoomedPaneId: null,
                    layout: null,
                    panes: [
                      { sessionId: 's1', paneId: 'pane-t', key: 'kt', exited: false, cols: 80, rows: 24, actualCols: 80, actualRows: 24, kind: 'terminal', hostRef: null },
                      { sessionId: 's2', paneId: 'pane-a', key: 'agent:a1', exited: false, cols: 80, rows: 24, actualCols: 80, actualRows: 24, kind: 'agent', hostRef: 'h/a1' },
                    ],
                  },
                ],
              },
            ],
          },
        },
      },
    } as never);
    h.muxList.mockResolvedValue([{ projectId: 'p1', key: 'kt', broadcast: false, broadcastScope: 'window' }]);
  };

  it('MAP9: in a mixed split a hand-off types into the terminal pane when that is the active one', async () => {
    mixed('pane-t');
    const r = renderer();
    h.termPeek.mockReturnValue({ renderer: r });
    expect(await typeAtPrompt('p1', key('mux', 'w1'), 'ls', vi.fn())).toEqual({ ok: true });
    expect(h.termPeek).toHaveBeenCalledWith('p1', 'terminal', 'kt');
    expect(r.paste).toHaveBeenCalledWith('ls');
  });

  it('MAP9: an agent pane is never a typing target: refused, nothing pasted, no other pane chosen for it', async () => {
    mixed('pane-a');
    const r = renderer();
    h.termPeek.mockReturnValue({ renderer: r });
    expect(await typeAtPrompt('p1', key('mux', 'w1'), 'ls', vi.fn())).toMatchObject({ ok: false, reason: 'refused' });
    expect(r.paste).not.toHaveBeenCalled();
    expect(h.termPeek).not.toHaveBeenCalled();
  });

  it('a window the topology no longer has is gone', async () => {
    topology();
    expect(await typeAtPrompt('p1', key('mux', 'w9'), 'ls', vi.fn())).toMatchObject({ ok: false, reason: 'tab-gone' });
  });
});

describe('typeAtPrompt, a window on another host (P4.5)', () => {
  it('is refused before anything is read or typed, whatever the home has under the same id', async () => {
    const r = renderer();
    h.termPeek.mockReturnValue({ renderer: r });
    h.controlPeek.mockReturnValue({ renderer: r });
    const tab = { kind: 'terminal', backend: 'host', epoch: 'e', id: 'w1' } as unknown as TabKey & { kind: 'terminal' };
    const result = await typeAtPrompt('p1', tab as never, 'ls', vi.fn());
    expect(result).toEqual({ ok: false, reason: 'unavailable', message: 'That terminal is on another host.' });
    expect(r.paste).not.toHaveBeenCalled();
    expect(h.command).not.toHaveBeenCalled();
    expect(h.paneState).not.toHaveBeenCalled();
    expect(h.muxList).not.toHaveBeenCalled();
  });
});
