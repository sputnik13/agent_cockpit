// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

import type { TerminalDataEvent, TerminalExitEvent } from '@shared/ipc/channels';

// `agentCockpit` captures `window.api` at import time, so the fake bridge must be
// installed before the registry/view are imported (mirrors beads.test.tsx).
const api = vi.hoisted(() => {
  const dataHandlers = new Set<(e: TerminalDataEvent) => void>();
  const exitHandlers = new Set<(e: TerminalExitEvent) => void>();
  const terminal = {
    open: vi.fn().mockResolvedValue('t1'),
    write: vi.fn().mockResolvedValue(undefined),
    resize: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    list: vi.fn().mockResolvedValue([]),
    scrollback: vi.fn().mockResolvedValue([]),
  };
  const events = {
    onTerminalData: (h: (e: TerminalDataEvent) => void) => {
      dataHandlers.add(h);
      return () => dataHandlers.delete(h);
    },
    onTerminalExit: (h: (e: TerminalExitEvent) => void) => {
      exitHandlers.add(h);
      return () => exitHandlers.delete(h);
    },
  };
  const fake = {
    terminal,
    events,
    emitData: (e: TerminalDataEvent) => dataHandlers.forEach((h) => h(e)),
    emitExit: (e: TerminalExitEvent) => exitHandlers.forEach((h) => h(e)),
    dataHandlerCount: () => dataHandlers.size,
  };
  const w = (globalThis as unknown as { window: Record<string, unknown> }).window;
  w.api = fake;
  // jsdom lacks these; xterm.open() needs matchMedia and XtermView uses ResizeObserver.
  w.matchMedia ??= (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  });
  w.ResizeObserver ??= class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
  return fake;
});

import * as registry from './terminalRegistry';
import { XtermView } from './XtermView';
import { useTerminalEpochStore } from './terminalEpochStore';
import { useSettingsStore } from '../settings';
import { XtermPaneRenderer } from './paneRenderer/xtermAdapter';
import { registerHandoffHost, useAskAgentStore } from '../workspace/handoff';
import { muxWindowCloseTarget, orderedMuxWindows } from './TerminalPanel';

beforeEach(() => {
  api.terminal.open.mockClear();
  api.terminal.write.mockReset().mockResolvedValue(undefined);
  api.terminal.close.mockClear();
  api.terminal.scrollback.mockReset().mockResolvedValue([]);
});

async function settleRendererOpen(): Promise<void> {
  // `ready()` is shared with async WTerm. Wait for the provider boundary rather
  // than encoding a renderer-specific promise-chain depth.
  await vi.waitFor(() => expect(api.terminal.open).toHaveBeenCalled());
}

afterEach(() => {
  cleanup();
  registry.stopReaper(); // acquire() starts a real interval; clear it between tests
});

describe('terminalRegistry', () => {
  it('never retargets a deferred window close to a surviving window', () => {
    const delayedTopology = [
      {
        sessionId: 'session-1',
        windowOrder: ['window-b'],
        activeWindowId: 'window-b',
        windows: [
          {
            windowId: 'window-b',
            activePaneId: 'pane-b',
            zoomedPaneId: null,
            layout: null,
            panes: [{ sessionId: 'session-1', paneId: 'pane-b', key: 'b', exited: false }],
          },
        ],
      },
    ];

    // The user clicked window-a, but it disappeared before the fresh topology
    // response arrived. The live survivor must not become a substitute target.
    expect(muxWindowCloseTarget(delayedTopology, 'session-1', 'window-a')).toBeNull();
  });

  it('uses daemon window placement rather than the incidental snapshot array order', () => {
    const pane = (paneId: string) => ({ sessionId: paneId, paneId, key: paneId, exited: false });
    const windows = [
      { windowId: 'window-10', activePaneId: 'pane-10', zoomedPaneId: null, layout: null, panes: [pane('pane-10')] },
      { windowId: 'window-9', activePaneId: 'pane-9', zoomedPaneId: null, layout: null, panes: [pane('pane-9')] },
    ];
    expect(orderedMuxWindows({
      sessionId: 'session-1',
      windowOrder: ['window-9', 'window-10'],
      activeWindowId: 'window-9',
      windows,
    }).map((window) => window.windowId)).toEqual(['window-9', 'window-10']);
  });

  it('acquire is idempotent per (projectId, kind, key) and opens the PTY once', async () => {
    const a = registry.acquire('projA', 'terminal', 'idem1');
    const b = registry.acquire('projA', 'terminal', 'idem1');
    expect(b).toBe(a);
    await settleRendererOpen();
    expect(api.terminal.open).toHaveBeenCalledTimes(1);
    registry.dispose('projA', 'terminal', 'idem1');
  });

  it('opens a harness terminal with its spec once, never inheriting it under a reused key', async () => {
    const spec = { harness: 'claude' as const, cwd: '/repo', resume: 'sess-1' };
    registry.setTerminalHarness('projH', 'h1', spec);
    registry.acquire('projH', 'terminal', 'h1');
    await vi.waitFor(() => expect(api.terminal.open).toHaveBeenCalledTimes(1));
    expect(api.terminal.open.mock.calls[0]![0]).toMatchObject({ key: 'h1', harness: spec });
    expect(registry.pendingTerminalHarness('projH', 'h1')).toBeUndefined();
    registry.dispose('projH', 'terminal', 'h1');
    // A later tab under the same key opens as a plain terminal.
    api.terminal.open.mockClear();
    registry.acquire('projH', 'terminal', 'h1');
    await vi.waitFor(() => expect(api.terminal.open).toHaveBeenCalledTimes(1));
    expect(api.terminal.open.mock.calls[0]![0]).not.toHaveProperty('harness');
    registry.dispose('projH', 'terminal', 'h1');
  });

  it('records how a harness terminal opened: opening, open, failed with why, ended; reset when the key is reused', async () => {
    const spec = { harness: 'claude' as const, cwd: '/repo', resume: 'sess-1' };
    registry.setTerminalHarness('projO', 'o1', spec);
    expect(registry.openOutcome('projO', 'terminal', 'o1')).toBeUndefined();
    registry.acquire('projO', 'terminal', 'o1');
    expect(registry.openOutcome('projO', 'terminal', 'o1')).toEqual({ state: 'opening' });
    await vi.waitFor(() => expect(registry.openOutcome('projO', 'terminal', 'o1')).toEqual({ state: 'open' }));
    api.emitExit({ projectId: 'projO', terminalId: 'o1', info: { exitCode: 0, signal: null } } as never);
    expect(registry.openOutcome('projO', 'terminal', 'o1')).toEqual({ state: 'ended' });
    registry.dispose('projO', 'terminal', 'o1');
    expect(registry.openOutcome('projO', 'terminal', 'o1')).toBeUndefined(); // disposed: nothing is kept for the key
    // A refused open (the main-side gate rejects) is recorded with its reason, not only drawn into the terminal.
    api.terminal.open.mockRejectedValueOnce(new Error('agent-consent-required: not approved'));
    registry.setTerminalHarness('projO', 'o2', spec);
    registry.acquire('projO', 'terminal', 'o2');
    await vi.waitFor(() => expect(registry.openOutcome('projO', 'terminal', 'o2')?.state).toBe('failed'));
    expect(registry.openOutcome('projO', 'terminal', 'o2')?.detail).toContain('agent-consent-required');
    registry.dispose('projO', 'terminal', 'o2');
    // A new tab under the same key starts clean: it never inherits the earlier failure.
    registry.setTerminalHarness('projO', 'o2', spec);
    expect(registry.openOutcome('projO', 'terminal', 'o2')).toBeUndefined();
    registry.clearTerminalHarness('projO', 'o2');
  });

  it('announces provider-open completion with its terminal identity', async () => {
    const opened = vi.fn();
    window.addEventListener(registry.TERMINAL_OPENED_EVENT, opened);

    registry.acquire('projOpened', 'terminal', 'open1');
    await vi.waitFor(() => expect(opened).toHaveBeenCalledTimes(1));
    expect((opened.mock.calls[0]![0] as CustomEvent<registry.TerminalOpenedDetail>).detail).toEqual(
      {
        projectId: 'projOpened',
        kind: 'terminal',
        key: 'open1',
      },
    );
    window.removeEventListener(registry.TERMINAL_OPENED_EVENT, opened);
    registry.dispose('projOpened', 'terminal', 'open1');
  });

  it('writes only events whose projectId AND terminalId match', () => {
    const entry = registry.acquire('projX', 'terminal', 'filt1');
    const write = vi.spyOn(entry.renderer, 'write');

    api.emitData({ projectId: 'projX', terminalId: 'filt1', data: 'yes' });
    api.emitData({ projectId: 'other', terminalId: 'filt1', data: 'wrong-project' });
    api.emitData({ projectId: 'projX', terminalId: 'other', data: 'wrong-id' });

    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(new TextEncoder().encode('yes'));
    registry.dispose('projX', 'terminal', 'filt1');
  });

  it('uses the xterm adapter for a Cockpit mux session when the renderer is dom', async () => {
    const previous = useSettingsStore.getState().settings;
    useSettingsStore.setState({
      settings: { ...previous, terminalRenderer: 'dom' },
    });
    const entry = registry.acquire('projMuxXterm', 'terminal', 'mux-xterm');
    await settleRendererOpen();

    expect(entry.renderer).toBeInstanceOf(XtermPaneRenderer);
    expect(api.terminal.open).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'mux-xterm', hydrateScrollback: true }),
      'projMuxXterm',
    );

    registry.dispose('projMuxXterm', 'terminal', 'mux-xterm');
    useSettingsStore.setState({ settings: previous });
  });

  it('rehydrates a retained mux renderer from daemon history', async () => {
    const previous = useSettingsStore.getState().settings;
    useSettingsStore.setState({
      settings: { ...previous, terminalRenderer: 'dom' },
    });
    const entry = registry.acquire('projMuxHistory', 'terminal', 'history-pane');
    await settleRendererOpen();
    api.terminal.open.mockClear();
    const write = vi.spyOn(entry.renderer, 'write');

    await registry.rehydrateMuxTerminal(entry);

    expect(write).toHaveBeenCalledWith(new TextEncoder().encode('\x1b[3J\x1b[2J\x1b[H'));
    expect(api.terminal.open).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'history-pane', hydrateScrollback: true }),
      'projMuxHistory',
    );
    registry.dispose('projMuxHistory', 'terminal', 'history-pane');
    useSettingsStore.setState({ settings: previous });
  });

  it('serializes per-terminal writes so rapid input cannot overtake itself', async () => {
    let finishFirst: (() => void) | undefined;
    api.terminal.write
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishFirst = resolve;
          }),
      )
      .mockResolvedValueOnce(undefined);
    const entry = registry.acquire('projOrdered', 'terminal', 'ordered');
    await settleRendererOpen();

    entry.renderer.onData(() => {});
    // Drive the renderer-neutral subscription through a fake adapter callback
    // by calling the public terminal bridge through its registered source.
    // The first request stays in flight; the second must wait for it.
    (entry.renderer as unknown as { term?: { input(data: string): void } }).term?.input('a');
    (entry.renderer as unknown as { term?: { input(data: string): void } }).term?.input('b');
    await vi.waitFor(() => expect(api.terminal.write).toHaveBeenCalledTimes(1));
    finishFirst?.();
    await vi.waitFor(() => expect(api.terminal.write).toHaveBeenCalledTimes(2));
    expect(api.terminal.write.mock.calls.map((call: unknown[]) => call[1])).toEqual(['a', 'b']);
    registry.dispose('projOrdered', 'terminal', 'ordered');
  });

  it('dispose tears down the subscription and removes the instance', async () => {
    const entry = registry.acquire('projD', 'terminal', 'disp1');
    const write = vi.spyOn(entry.renderer, 'write');
    expect(api.dataHandlerCount()).toBeGreaterThan(0);

    registry.dispose('projD', 'terminal', 'disp1');

    // Subscription is gone: a matching event no longer reaches the disposed term.
    api.emitData({ projectId: 'projD', terminalId: 'disp1', data: 'after-dispose' });
    expect(write).not.toHaveBeenCalled();

    // Re-acquiring builds a fresh instance (PTY opened again).
    api.terminal.open.mockClear();
    const fresh = registry.acquire('projD', 'terminal', 'disp1');
    expect(fresh).not.toBe(entry);
    await settleRendererOpen();
    expect(api.terminal.open).toHaveBeenCalledTimes(1);
    registry.dispose('projD', 'terminal', 'disp1');
  });

  it('never lets a disposed late open close a same-key successor', async () => {
    let resolveFirstOpen: (() => void) | undefined;
    api.terminal.open.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveFirstOpen = resolve;
        }),
    );
    const first = registry.acquire('projLate', 'terminal', 'reused-key');
    const firstFocus = vi.spyOn(first.renderer, 'focus');
    await vi.waitFor(() => expect(api.terminal.open).toHaveBeenCalledTimes(1));

    // A reopened renderer can reuse this daemon key before the former client's
    // in-flight open resolves. The former client must neither focus nor destroy
    // the new renderer's pane.
    registry.dispose('projLate', 'terminal', 'reused-key');
    const successor = registry.acquire('projLate', 'terminal', 'reused-key');
    await vi.waitFor(() => expect(api.terminal.open).toHaveBeenCalledTimes(2));
    resolveFirstOpen?.();
    await vi.waitFor(() => expect(successor.opened).toBe(true));

    expect(firstFocus).not.toHaveBeenCalled();
    expect(api.terminal.close).not.toHaveBeenCalled();
    registry.dispose('projLate', 'terminal', 'reused-key');
  });

  it('tracks one renderer-neutral focused terminal per project and kind', () => {
    const first = registry.acquire('projFocus', 'terminal', 'one');
    const second = registry.acquire('projFocus', 'terminal', 'two');

    registry.focus(first);
    expect(first.container).toHaveClass('focused');
    registry.focus(second);
    expect(first.container).not.toHaveClass('focused');
    expect(second.container).toHaveClass('focused');

    registry.dispose('projFocus', 'terminal', 'one');
    registry.dispose('projFocus', 'terminal', 'two');
  });
});

describe('terminalRegistry reset + reaping', () => {
  it('reset detaches the host PTY (no kill) then re-acquire reopens a fresh one', async () => {
    const entry = registry.acquire('projR', 'terminal', 'rst1');
    await settleRendererOpen();
    api.terminal.open.mockClear();
    api.terminal.close.mockClear();

    await registry.reset('projR', 'terminal', 'rst1');
    // Detach the old attachment (kill:false keeps the mux session) before re-open,
    // so the reattach is a single clean client like a fresh app launch.
    expect(api.terminal.close).toHaveBeenCalledWith('rst1', false, 'projR');

    const fresh = registry.acquire('projR', 'terminal', 'rst1');
    expect(fresh).not.toBe(entry);
    await settleRendererOpen();
    expect(api.terminal.open).toHaveBeenCalledTimes(1); // reopened -> reattaches the mux session
    registry.dispose('projR', 'terminal', 'rst1');
  });

  it('sweepIdle reaps detached idle terminals but keeps connected ones', () => {
    // Detached: freshly acquired containers are not in the document.
    const idle = registry.acquire('projS', 'terminal', 'reapIdle');
    idle.lastTouched = 0;
    expect(idle.container.isConnected).toBe(false);

    // Connected + recently touched: attached into the live document.
    const host = document.createElement('div');
    document.body.appendChild(host);
    const live = registry.acquire('projS', 'terminal', 'reapLive');
    registry.attach(live, host);
    expect(live.container.isConnected).toBe(true);

    const reaped = registry.sweepIdle(1000, 5000); // now=5000, threshold=1000ms
    expect(reaped).toBe(1); // only the detached, stale one
    expect(live.container.isConnected).toBe(true);

    registry.dispose('projS', 'terminal', 'reapLive');
    host.remove();
  });
});

describe('XtermView', () => {
  it('reuses the registry instance across remounts (no second open, no dispose)', async () => {
    const props = { projectId: 'projV', terminalKey: 'view1', visible: true } as const;
    const first = render(<XtermView {...props} />);
    await settleRendererOpen();
    expect(api.terminal.open).toHaveBeenCalledTimes(1);

    // Unmount must detach, not dispose: the instance and its subscription persist.
    first.unmount();
    expect(api.dataHandlerCount()).toBeGreaterThan(0);

    render(<XtermView {...props} />);
    expect(api.terminal.open).toHaveBeenCalledTimes(1); // still once: reused

    registry.dispose('projV', 'terminal', 'view1');
  });

  it('re-acquires (reattaches) when resetToken changes after a reset', async () => {
    const base = { projectId: 'projT', terminalKey: 'rtok', visible: true } as const;
    const view = render(<XtermView {...base} resetToken={0} />);
    await settleRendererOpen();
    expect(api.terminal.open).toHaveBeenCalledTimes(1);

    // Mirror the panel's reset flow: await the detach, then bump the token.
    await registry.reset('projT', 'terminal', 'rtok');
    view.rerender(<XtermView {...base} resetToken={1} />);
    await settleRendererOpen();
    expect(api.terminal.open).toHaveBeenCalledTimes(2); // reopened -> reattached

    registry.dispose('projT', 'terminal', 'rtok');
  });
});

describe('XtermView failed open (shared state blocks)', () => {
  it('shows why the terminal could not start, over the host, and Retry opens it again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    (api as unknown as { openDiagnostics: () => Promise<void> }).openDiagnostics = vi.fn().mockResolvedValue(undefined);
    api.terminal.open.mockRejectedValueOnce(
      new Error("Error invoking remote method 'terminal:open': Error: cockpit-mux could not start"),
    );
    const { container } = render(<XtermView projectId="projF" terminalKey="f1" visible />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The terminal could not start');
    expect(alert).toHaveTextContent('cockpit-mux could not start');
    expect(alert).not.toHaveTextContent('invoking remote method');
    // The host stays mounted under the overlay: nothing about its size changes.
    expect(container.querySelector('[data-terminal-key="f1"]')).toContainElement(alert);
    fireEvent.click(screen.getByRole('button', { name: 'Show in Logs' }));
    expect((api as unknown as { openDiagnostics: ReturnType<typeof vi.fn> }).openDiagnostics).toHaveBeenCalled();

    const opens = api.terminal.open.mock.calls.length;
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    });
    await vi.waitFor(() => expect(api.terminal.open.mock.calls.length).toBe(opens + 1));
    await vi.waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    registry.dispose('projF', 'terminal', 'f1');
  });

  it('does not draw the failure over a hidden terminal', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    api.terminal.open.mockRejectedValueOnce(new Error('no mux'));
    render(<XtermView projectId="projF" terminalKey="f2" visible={false} />);
    await vi.waitFor(() => expect(registry.openOutcome('projF', 'terminal', 'f2')?.state).toBe('failed'));
    // The open reached main, which logs every open it refuses: the failure counts as logged.
    expect(registry.openOutcome('projF', 'terminal', 'f2')?.logged).toBe(true);
    expect(screen.queryByRole('alert')).toBeNull();
    registry.dispose('projF', 'terminal', 'f2');
  });
});

describe('XtermView after a disconnect (UT17)', () => {
  it('re-acquires and reopens when its project was retired by a disconnect and is connected again', async () => {
    useTerminalEpochStore.setState({ epochs: {}, retired: {} });
    const props = { projectId: 'projE', terminalKey: 'ep1', visible: true } as const;
    render(<XtermView {...props} />);
    await settleRendererOpen();
    const before = registry.peek('projE', 'terminal', 'ep1');
    expect(api.terminal.open).toHaveBeenCalledTimes(1);

    // Disconnect edge: main closed the terminal, the renderer side is retired; nothing reopens yet.
    act(() => useTerminalEpochStore.getState().retire('projE'));
    expect(registry.peek('projE', 'terminal', 'ep1')).toBeUndefined();
    expect(api.terminal.open).toHaveBeenCalledTimes(1);

    // Connected again: the mounted view acquires a fresh entry, which opens (attaches) in main again.
    act(() => useTerminalEpochStore.getState().reconnected('projE'));
    await vi.waitFor(() => expect(api.terminal.open).toHaveBeenCalledTimes(2));
    const after = registry.peek('projE', 'terminal', 'ep1');
    expect(after).toBeDefined();
    expect(after).not.toBe(before);

    // A project that was not retired is never re-acquired.
    act(() => useTerminalEpochStore.getState().reconnected('projE'));
    expect(api.terminal.open).toHaveBeenCalledTimes(2);
    registry.dispose('projE', 'terminal', 'ep1');
  });

  it('a view mounted while the project is still retired (open failed) is given a fresh entry once it is connected again', async () => {
    useTerminalEpochStore.setState({ epochs: {}, retired: {} });
    act(() => useTerminalEpochStore.getState().retire('projR'));
    api.terminal.open.mockRejectedValueOnce(new Error('project is disconnected'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<XtermView projectId="projR" terminalKey="k1" visible />);
    await vi.waitFor(() => expect(registry.openOutcome('projR', 'terminal', 'k1')?.state).toBe('failed'));
    const failed = registry.peek('projR', 'terminal', 'k1');
    const opens = api.terminal.open.mock.calls.length;
    act(() => useTerminalEpochStore.getState().reconnected('projR'));
    await vi.waitFor(() => expect(api.terminal.open.mock.calls.length).toBe(opens + 1));
    expect(registry.peek('projR', 'terminal', 'k1')).not.toBe(failed);
    expect(registry.openOutcome('projR', 'terminal', 'k1')?.state).not.toBe('failed');
    registry.dispose('projR', 'terminal', 'k1');
  });

  it('disposeProject retires only that project\'s terminals', () => {
    registry.acquire('projP1', 'terminal', 'a');
    registry.acquire('projP1', 'run', 'run');
    registry.acquire('projP2', 'terminal', 'a');
    registry.disposeProject('projP1');
    expect(registry.peek('projP1', 'terminal', 'a')).toBeUndefined();
    expect(registry.peek('projP1', 'run', 'run')).toBeUndefined();
    expect(registry.peek('projP2', 'terminal', 'a')).toBeDefined();
    registry.dispose('projP2', 'terminal', 'a');
  });
});

describe('terminal geometry pushes (UT13)', () => {
  it('sends a size once: refitting at an unchanged size (a tab switch, an agent tab hiding and showing the body) pushes nothing', async () => {
    api.terminal.resize.mockClear();
    const entry = registry.acquire('projG', 'terminal', 'geo1');
    await settleRendererOpen();
    await vi.waitFor(() => expect(entry.opened).toBe(true));
    api.terminal.resize.mockClear();
    entry.syncGeometry();
    entry.syncGeometry();
    await new Promise((r) => setTimeout(r, 20));
    expect(api.terminal.resize.mock.calls.length).toBeLessThanOrEqual(1);
    const sent = api.terminal.resize.mock.calls.length;
    entry.syncGeometry();
    entry.syncGeometry();
    await new Promise((r) => setTimeout(r, 20));
    expect(api.terminal.resize.mock.calls.length).toBe(sent);
    // A real change still goes out.
    (entry.renderer as unknown as { term: { resize(c: number, r: number): void } }).term.resize(100, 30);
    entry.syncGeometry();
    await vi.waitFor(() => expect(api.terminal.resize).toHaveBeenLastCalledWith('geo1', 100, 30, 'projG'));
    registry.dispose('projG', 'terminal', 'geo1');
  });
});

describe('a hidden host never sizes (default xterm renderer)', () => {
  it('a zero-box (display:none) host gets no fit and no geometry push; a laid-out one does', async () => {
    const entry = registry.acquire('projH', 'terminal', 'hid1');
    await settleRendererOpen();
    await vi.waitFor(() => expect(entry.opened).toBe(true));
    const fit = vi.spyOn(entry.renderer, 'fit');
    const sync = vi.spyOn(entry, 'syncGeometry');
    api.terminal.resize.mockClear();
    // jsdom has no layout: clientWidth/clientHeight are 0, as for a display:none host.
    registry.fit(entry);
    expect(fit).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
    expect(api.terminal.resize).not.toHaveBeenCalled();
    // Shown: a non-zero box is fitted and its size pushed.
    Object.defineProperty(entry.container, 'clientWidth', { configurable: true, value: 800 });
    Object.defineProperty(entry.container, 'clientHeight', { configurable: true, value: 400 });
    registry.fit(entry);
    expect(fit).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledTimes(1);
    registry.dispose('projH', 'terminal', 'hid1');
  });
});

describe('XtermView hand-off entry (UT9, mux terminals)', () => {
  const host = {
    terminalTabs: () => [],
    terminalHostNote: () => null,
    agentTabs: () => [],
    activeTerminalLabel: () => 'tab one',
    canStartAgent: () => true,
    typeInTerminal: async () => ({ ok: true as const }),
    attachToAgent: async () => ({ ok: true as const }),
    subscribe: () => () => {},
  };

  it('a right-click on a terminal with a selection offers Ask an agent with that selection; without one it leaves the click alone', async () => {
    const off = registerHandoffHost('projA', host);
    useAskAgentStore.setState({ request: null });
    const view = render(<XtermView projectId="projA" terminalKey="ask1" visible />);
    await settleRendererOpen();
    const entry = registry.peek('projA', 'terminal', 'ask1')!;
    const hostEl = view.container.querySelector('[data-terminal-key="ask1"]')!;
    entry.renderer.write(new TextEncoder().encode('echo hi'));
    await new Promise((r) => setTimeout(r, 30));

    expect(fireEvent.contextMenu(hostEl)).toBe(true); // nothing selected: untouched
    expect(screen.queryByRole('menu')).toBeNull();

    (entry.renderer as unknown as { term: { selectAll(): void } }).term.selectAll();
    expect(fireEvent.contextMenu(hostEl, { clientX: 5, clientY: 5 })).toBe(false);
    fireEvent.click(await screen.findByRole('menuitem', { name: /Ask an agent/ }));
    expect(useAskAgentStore.getState().request).toMatchObject({ projectId: 'projA', sourceLabel: 'tab one' });
    expect(useAskAgentStore.getState().request!.text).toContain('echo hi');

    useAskAgentStore.setState({ request: null });
    registry.dispose('projA', 'terminal', 'ask1');
    off();
  });
});
