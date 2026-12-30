// @vitest-environment jsdom
/**
 * The body of a project's attachment to another host: the same mux panel, every terminal and mux call
 * and every terminal store addressed by the attachment's scope id, never the project's; the home body beside it is
 * unaffected, and keys typed in one body never act in the other.
 */
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MuxTopologySnapshot } from '@shared/providers/types';
import { terminalScopeId } from '@shared/hostProject/scope';

const h = vi.hoisted(() => ({
  topology: vi.fn(),
  destroyWindow: vi.fn(),
  newWindow: vi.fn(),
  list: vi.fn(),
  focusEntry: vi.fn(),
}));

vi.mock('../providerClient', async () => {
  const { create } = await import('zustand');
  const useProjectsStore = create(() => ({ activeId: 'p1' as string | null, projects: [{ id: 'p1', connection: { kind: 'local', rootPath: '/repo' } }] }));
  const useSessionStore = create(() => ({ statuses: { p1: { state: 'connected' } } as Record<string, { state: string }> }));
  const quiet = new Proxy({}, { get: () => vi.fn().mockResolvedValue(undefined) });
  return {
    agentCockpit: {
      terminal: new Proxy({ newWindow: h.newWindow, list: h.list }, { get: (t, k) => (t as never)[k] ?? vi.fn().mockResolvedValue(undefined) }),
      muxSessions: new Proxy({ topology: h.topology, destroyWindow: h.destroyWindow }, { get: (t, k) => (t as never)[k] ?? vi.fn().mockResolvedValue(undefined) }),
      events: { onTerminalExit: () => () => {}, onTerminalData: () => () => {} },
      settings: quiet,
    },
    useProjectsStore,
    useSessionStore,
    usePresenceStore: useSessionStore,
  };
});
vi.mock('./XtermView', () => ({
  // A focusable stand-in inside the terminal scope, so a key event can target a body.
  XtermView: ({ terminalKey }: { terminalKey: string }) => <div className="ac-term" data-key={terminalKey} tabIndex={-1} />,
}));
vi.mock('../sessions', () => ({ SessionsDialog: () => null }));
vi.mock('./terminalRegistry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./terminalRegistry')>()),
  focusEntry: h.focusEntry,
}));

import { useSettingsStore } from '../settings';
import { MuxPanelCatchingUpError, muxTabActionsFor } from './muxTabActions';
import { ScopedTerminalPanel, TerminalPanel } from './TerminalPanel';
import { muxSliceOf, useMuxTopologyStore } from './muxTopologyStore';
import { useTerminalsStore } from './terminalsStore';
import { applyScopeStatus } from '../windows/scopeStatusStore';
import { usePresenceStore, useProjectsStore } from '../providerClient';
import { FOCUS_TERMINAL_EVENT, TERMINAL_OPENED_EVENT } from './terminalRegistry';
import { registerUnifiedClose } from '../workspace/unifiedTabNav';
import { muxPane, muxSession, muxSnapshot, muxWindow } from '../testing/muxFixtures';

const S2 = terminalScopeId('p1', 'h2', 'local') as string;

const snap = (prefix: string, windowIds: string[]): MuxTopologySnapshot =>
  muxSnapshot({
    epoch: `e-${prefix}`,
    sessions: [
      muxSession({
        sessionId: `s-${prefix}`,
        windows: windowIds.map((windowId) =>
          muxWindow({
            windowId,
            panes: [muxPane({ sessionId: `s-${prefix}`, paneId: `pn-${windowId}`, key: `k-${prefix}-${windowId}` })],
          }),
        ),
      }),
    ],
  });

beforeEach(() => {
  h.topology.mockReset();
  h.destroyWindow.mockReset();
  h.newWindow.mockReset();
  h.list.mockReset();
  h.focusEntry.mockReset();
  useProjectsStore.setState({ activeId: 'p1' });
  h.list.mockResolvedValue([]);
  h.topology.mockImplementation(async (id: string) => (id === S2 ? snap('away', ['@1']) : snap('home', ['@1'])));
  useMuxTopologyStore.getState().resetAll();
  useTerminalsStore.setState({ byProject: {} });
  usePresenceStore.setState({ statuses: { p1: { state: 'connected' } } } as never);
  applyScopeStatus({ scopeId: S2, projectId: 'p1', hostId: 'h2', status: { state: 'connected', since: 'x' } as never });
  useSettingsStore.setState((s) => ({ settings: { ...s.settings, terminalRenderer: 'dom' } }));
});
afterEach(() => cleanup());

async function mountBoth(scopedActive = false, scopedFirst = false): Promise<ReturnType<typeof render>> {
  // Each panel's key listener sits on the window and the first to act stops the event: the mount order decides
  // which panel sees a key first, so ownership is checked in both orders.
  const home = <TerminalPanel key="home" hideTabStrip active={!scopedActive} />;
  const away = <ScopedTerminalPanel key="away" scopeId={S2} active={scopedActive} />;
  const r = render(<>{scopedFirst ? [away, home] : [home, away]}</>);
  await act(async () => {});
  await act(async () => {});
  return r;
}
const wait = (ms: number) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
const focusedScopes = (): string[] => h.focusEntry.mock.calls.map((c) => c[0] as string);

describe('ScopedTerminalPanel', () => {
  it('lists, reads and keeps its terminals under the scope id, beside the home body under the project id', async () => {
    await mountBoth();
    expect(h.list).toHaveBeenCalledWith(S2);
    expect(h.list).toHaveBeenCalledWith('p1');
    expect(h.topology).toHaveBeenCalledWith(S2);
    expect(h.topology).toHaveBeenCalledWith('p1');
    // Each scope's topology lands in its own slice; neither leaks into the other.
    expect(muxSliceOf(useMuxTopologyStore.getState(), S2).snapshot.epoch).toBe('e-away');
    expect(muxSliceOf(useMuxTopologyStore.getState(), 'p1').snapshot.epoch).toBe('e-home');
    expect(Object.keys(useTerminalsStore.getState().byProject)).toEqual(expect.arrayContaining(['p1', S2]));
    expect(useTerminalsStore.getState().byProject[S2]?.keys ?? []).not.toContain('k-home-@1');
  });

  it('registers its own mux actions under the scope id; a close destroys the window on that host only', async () => {
    await mountBoth();
    const away = muxTabActionsFor(S2);
    const home = muxTabActionsFor('p1');
    expect(away).toBeDefined();
    expect(away).not.toBe(home);
    h.destroyWindow.mockImplementation(async () => snap('away', ['@1']));
    h.topology.mockImplementation(async (id: string) => (id === S2 ? snap('away', ['@1']) : snap('home', ['@1'])));
    await act(async () => {
      await away!.close('@1').catch(() => {});
    });
    expect(h.destroyWindow).toHaveBeenCalled();
    expect(h.destroyWindow.mock.calls.every((c) => c[0] === S2)).toBe(true);
  });

  it('a first window on the host is a root create in the scope (no home window is its source)', async () => {
    h.topology.mockImplementation(async (id: string) =>
      id === S2 ? ({ epoch: 'e-away', revision: 1, activeSessionId: null, sessions: [] } as MuxTopologySnapshot) : snap('home', ['@1']),
    );
    await mountBoth();
    let key: string | null = null;
    await act(async () => {
      key = await muxTabActionsFor(S2)!.create('/srv/app');
    });
    expect(key).toBeTruthy();
    expect(h.newWindow).not.toHaveBeenCalled();
    expect(useTerminalsStore.getState().byProject[S2]?.keys).toContain(key);
    expect(useTerminalsStore.getState().byProject.p1?.keys ?? []).not.toContain(key);
  });

  it.each([
    ['home mounted first', false],
    ['attachment mounted first', true],
  ])('a key typed in the attachment’s body never reaches the home body (and the reverse; %s)', async (_order, scopedFirst) => {
    await mountBoth(false, scopedFirst);
    const away = document.querySelector('[data-terminal-scope-body] .ac-term') as HTMLElement;
    const home = [...document.querySelectorAll('.ac-term')].find((el) => !el.closest('[data-terminal-scope-body]')) as HTMLElement;
    expect(away).not.toBeNull();
    h.newWindow.mockResolvedValue('k-new');
    // ⌘T in a body: a window next to ITS current one (addressed by its scope), never the other body's. The first key
    // goes to the body whose panel listens second, so a panel that claims the other's key is caught before it acts.
    const press = async (target: HTMLElement, scope: string): Promise<void> => {
      h.newWindow.mockClear();
      await act(async () => {
        target.dispatchEvent(new KeyboardEvent('keydown', { key: 't', code: 'KeyT', metaKey: true, ctrlKey: true, bubbles: true }));
      });
      expect(h.newWindow).toHaveBeenCalledTimes(1);
      expect(h.newWindow.mock.calls[0]![2]).toBe(scope);
    };
    if (scopedFirst) {
      await press(home, 'p1');
      await press(away, S2);
    } else {
      await press(away, S2);
      await press(home, 'p1');
    }
  });

  it('⌘W in the attachment’s body closes ITS window, never asks about the home window with the same daemon id', async () => {
    // Both daemons number their windows alike: the attachment's '@1' and the home's '@1' are different windows.
    const homeClose = vi.fn(() => true);
    const off = registerUnifiedClose('p1', homeClose);
    await mountBoth();
    const away = document.querySelector('[data-terminal-scope-body] .ac-term') as HTMLElement;
    h.destroyWindow.mockImplementation(async () => snap('away', []));
    // The attachment's own closer is asked first (a harness window there gets the confirmation too).
    const awayClose = vi.fn(() => true);
    const offAway = registerUnifiedClose(S2, awayClose);
    await act(async () => {
      away.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', code: 'KeyW', metaKey: true, ctrlKey: true, bubbles: true }));
    });
    expect(awayClose).toHaveBeenCalledWith('@1');
    expect(h.destroyWindow).not.toHaveBeenCalled();
    offAway();
    await act(async () => {
      away.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', code: 'KeyW', metaKey: true, ctrlKey: true, bubbles: true }));
    });
    expect(homeClose).not.toHaveBeenCalled();
    expect(h.destroyWindow).toHaveBeenCalled();
    expect(h.destroyWindow.mock.calls.every((c) => c[0] === S2)).toBe(true);
    // The home body still asks the workspace (a harness window gets its confirmation).
    h.destroyWindow.mockClear();
    const home = [...document.querySelectorAll('.ac-term')].find((el) => !el.closest('[data-terminal-scope-body]')) as HTMLElement;
    await act(async () => {
      home.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', code: 'KeyW', metaKey: true, ctrlKey: true, bubbles: true }));
    });
    expect(homeClose).toHaveBeenCalledWith('@1');
    expect(h.destroyWindow).not.toHaveBeenCalled();
    off();
  });

  it('an attachment’s body polls its daemon only while the attachment is connected', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      applyScopeStatus({ scopeId: S2, projectId: 'p1', hostId: 'h2', status: { state: 'disconnected', since: 'y' } as never });
      await mountBoth();
      const awayReads = (): number => h.topology.mock.calls.filter((c) => c[0] === S2).length;
      const homeReads = (): number => h.topology.mock.calls.filter((c) => c[0] === 'p1').length;
      const [away0, home0] = [awayReads(), homeReads()];
      await act(async () => void vi.advanceTimersByTime(2000));
      expect(awayReads()).toBe(away0);
      expect(homeReads()).toBeGreaterThan(home0);
      act(() => applyScopeStatus({ scopeId: S2, projectId: 'p1', hostId: 'h2', status: { state: 'connected', since: 'z' } as never }));
      await act(async () => void vi.advanceTimersByTime(2000));
      expect(awayReads()).toBeGreaterThan(away0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a close of a window the daemon lists but the body has not rendered says the body is catching up', async () => {
    await mountBoth();
    h.topology.mockImplementation(async (id: string) => (id === S2 ? snap('away', ['@1', '@7']) : snap('home', ['@1'])));
    let error: unknown = null;
    await act(async () => {
      await muxTabActionsFor(S2)!.close('@7').catch((e: unknown) => (error = e));
    });
    expect(error).toBeInstanceOf(MuxPanelCatchingUpError);
  });

  it('never puts the scope id in the DOM', async () => {
    await mountBoth();
    expect(document.body.innerHTML.includes('\0')).toBe(false);
  });

  // Fresh window ids: the mux bookkeeping is per scope for the module's life, and an earlier test retired '@1'.
  const freshTopology = (tag: string, revision = 1): void =>
    void h.topology.mockImplementation(async (id: string) => ({
      ...(id === S2 ? snap(`away${tag}`, ['@9']) : snap(`home${tag}`, ['@9'])),
      revision,
    }));

  it('a hidden body takes no focus: neither the restored selection, nor the terminal focus event, nor a late open', async () => {
    freshTopology('h');
    await mountBoth(false);
    await wait(120);
    // The restored selection (next frame and 75 ms later) focuses the shown home body only.
    expect(focusedScopes()).not.toContain(S2);
    expect(focusedScopes()).toContain('p1');
    h.focusEntry.mockClear();
    act(() => void window.dispatchEvent(new Event(FOCUS_TERMINAL_EVENT)));
    expect(focusedScopes()).toEqual(['p1']);
    h.focusEntry.mockClear();
    // A terminal of the attachment that finishes opening while it is selected there, but its body is hidden.
    // A newer topology, so the open's read commits (an unchanged one is not acted on).
    freshTopology('h', 2);
    await act(async () => {
      window.dispatchEvent(new CustomEvent(TERMINAL_OPENED_EVENT, { detail: { projectId: S2, kind: 'terminal', key: 'k-awayh-@9' } }));
    });
    await wait(40);
    expect(focusedScopes()).not.toContain(S2);
  });

  it('a shown attachment body takes focus and the hidden home body does not', async () => {
    freshTopology('s');
    await mountBoth(true);
    await wait(120);
    expect(focusedScopes()).toContain(S2);
    expect(focusedScopes()).not.toContain('p1');
    h.focusEntry.mockClear();
    act(() => void window.dispatchEvent(new Event(FOCUS_TERMINAL_EVENT)));
    expect(focusedScopes()).toEqual([S2]);
    h.focusEntry.mockClear();
    // A newer topology, so the open's read commits (an unchanged one is not acted on).
    freshTopology('s', 2);
    await act(async () => {
      window.dispatchEvent(new CustomEvent(TERMINAL_OPENED_EVENT, { detail: { projectId: S2, kind: 'terminal', key: 'k-aways-@9' } }));
    });
    await wait(40);
    expect(focusedScopes()).toContain(S2);
  });

  it('a key typed outside every body (a dialog, the page) is no body’s', async () => {
    await mountBoth();
    const outside = document.createElement('div');
    outside.setAttribute('data-terminal-shortcut-scope', '');
    document.body.appendChild(outside);
    h.newWindow.mockResolvedValue('k-new');
    await act(async () => {
      outside.dispatchEvent(new KeyboardEvent('keydown', { key: 't', code: 'KeyT', metaKey: true, ctrlKey: true, bubbles: true }));
    });
    // The home panel owns keys outside every attachment body; the attachment never does.
    expect(h.newWindow).toHaveBeenCalledTimes(1);
    expect(h.newWindow.mock.calls[0]![2]).toBe('p1');
    outside.remove();
  });

  it('a topology the attachment cannot read is a failure only while the ATTACHMENT is connected', async () => {
    applyScopeStatus({ scopeId: S2, projectId: 'p1', hostId: 'h2', status: { state: 'disconnected', since: 'y' } as never });
    h.topology.mockImplementation(async (id: string) => {
      if (id === S2) throw new Error('host gone');
      return snap('home', ['@1']);
    });
    await mountBoth();
    // The home is connected, the attachment is not: nothing is recorded for it.
    expect(useMuxTopologyStore.getState().loadError[S2]).toBeUndefined();
    cleanup();
    useMuxTopologyStore.getState().resetAll();
    applyScopeStatus({ scopeId: S2, projectId: 'p1', hostId: 'h2', status: { state: 'connected', since: 'z' } as never });
    await mountBoth();
    expect(useMuxTopologyStore.getState().loadError[S2]).toContain('host gone');
  });

  it('terminalsStore: an attachment lists only while its project is active, and never moves the home activation', async () => {
    useProjectsStore.setState({ activeId: 'p2' });
    await useTerminalsStore.getState().init(S2);
    expect(useTerminalsStore.getState().byProject[S2]).toBeUndefined();
    useProjectsStore.setState({ activeId: 'p1' });
    let answer!: (k: string[]) => void;
    h.list.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    const listing = useTerminalsStore.getState().init(S2);
    useProjectsStore.setState({ activeId: 'p2' });
    answer(['k1']);
    await listing;
    expect(useTerminalsStore.getState().byProject[S2]).toBeUndefined();
    useProjectsStore.setState({ activeId: 'p1' });
    useTerminalsStore.setState({ projectId: 'p1' });
    h.list.mockResolvedValueOnce(['k1']);
    await useTerminalsStore.getState().init(S2);
    expect(useTerminalsStore.getState().byProject[S2]?.keys).toEqual(['k1']);
    useTerminalsStore.getState().add(undefined, '/d', undefined, S2);
    expect(useTerminalsStore.getState().projectId).toBe('p1');
  });
});
