// @vitest-environment jsdom
/**
 * The mounted mux panel's daemon transactions as the unified strip drives them (muxTabActions): `close` must settle
 * only when the daemon has destroyed the window and reject when it did not, and a harness `create` must name the
 * window it made even when the project changed while the daemon was creating it.
 */
import { act, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { MuxTopologySnapshot } from '@shared/providers/types';

const h = vi.hoisted(() => ({
  topology: vi.fn(),
  destroyWindow: vi.fn(),
  newWindow: vi.fn(),
  windowsCreate: vi.fn(),
}));

vi.mock('../providerClient', async () => {
  const mock = await (await import('../testing/muxPanelMocks')).providerClientMock({
    terminal: { newWindow: h.newWindow },
    muxSessions: { topology: h.topology, destroyWindow: h.destroyWindow },
  });
  return {
    ...mock,
    agentCockpit: { ...mock.agentCockpit, windows: { create: h.windowsCreate, terminalFolders: async () => ({}) } },
  };
});
vi.mock('./XtermView', () => ({ XtermView: () => null }));
vi.mock('../sessions', () => ({ SessionsDialog: () => null }));

import { useProjectsStore } from '../providerClient';
import { muxTabActionsFor } from './muxTabActions';
import { TerminalPanel } from './TerminalPanel';
import { useMuxTopologyStore } from './muxTopologyStore';
import { useTerminalsStore } from './terminalsStore';
import { registerUnifiedClose } from '../workspace/unifiedTabNav';
import { terminalTabsSource } from '../workspace/terminalTabsSource';
import { mountMuxPanel, setupMuxPanelTest, windowsSnapshot as snap } from '../testing/muxPanelHarness';

async function mount(windowIds: string[]) {
  await mountMuxPanel(h.topology, windowIds);
  const actions = muxTabActionsFor('p1');
  if (!actions) throw new Error('the mux panel did not register its actions');
  return actions;
}

setupMuxPanelTest({
  reset: () => {
    h.topology.mockReset();
    h.destroyWindow.mockReset();
    h.newWindow.mockReset();
    h.windowsCreate.mockReset();
  },
});

describe('MuxTabActions.close', () => {
  it('settles only after the daemon destroyed the window', async () => {
    const actions = await mount(['w1', 'w2']);
    let finish!: (s: MuxTopologySnapshot) => void;
    h.destroyWindow.mockReturnValue(new Promise<MuxTopologySnapshot>((r) => (finish = r)));
    let done = false;
    const closing = actions.close('w2').then(() => (done = true));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(h.destroyWindow).toHaveBeenCalled();
    expect(done).toBe(false); // the daemon has not finished: the window is not confirmed gone
    await act(async () => {
      finish(snap(2, ['w1']));
      await closing;
    });
    expect(done).toBe(true);
  });

  it('rejects when the daemon destroy fails, instead of only logging it', async () => {
    const actions = await mount(['w1', 'w2']);
    h.destroyWindow.mockRejectedValue(new Error('destroy refused'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(actions.close('w2')).rejects.toThrow('destroy refused');
    spy.mockRestore();
  });

  it('a window the panel does not know and the daemon does not list is already gone: resolves, destroys nothing', async () => {
    const actions = await mount(['w1']);
    await expect(actions.close('nope')).resolves.toBeUndefined();
    expect(h.destroyWindow).not.toHaveBeenCalled();
  });

  it('a window the daemon lists but the panel has not committed yet rejects (never reported as gone)', async () => {
    const actions = await mount(['w1']);
    h.topology.mockResolvedValue(snap(2, ['w1', 'w2']));
    await expect(actions.close('w2')).rejects.toThrow('try again');
    expect(h.destroyWindow).not.toHaveBeenCalled();
  });
});

describe('closing the last mux window (U12, UT17)', () => {
  const keysOf = (): string[] => useTerminalsStore.getState().byProject.p1?.keys ?? [];

  it('leaves the project with no window: nothing respawns it, also after the topology is read again', async () => {
    const actions = await mount(['w1']);
    // The close reads the topology first (still one window), destroys it, and later reads see none.
    h.destroyWindow.mockImplementation(async () => {
      h.topology.mockResolvedValue(snap(2, []));
      return snap(2, []);
    });
    await act(async () => {
      await actions.close('w1');
      await new Promise((r) => setTimeout(r, 120));
    });
    expect(keysOf()).toEqual([]);
    expect(h.newWindow).not.toHaveBeenCalled();
    // A topology refresh that follows the key removal (the panel re-reads on every key change) stays empty.
    h.topology.mockResolvedValue(snap(3, [])); // a newer revision, so the panel commits it and looks at it again
    await act(async () => {
      useTerminalsStore.setState({ byProject: { p1: { keys: [], activeKey: null, loaded: true } } });
      await new Promise((r) => setTimeout(r, 120));
    });
    expect(keysOf()).toEqual([]);
    // ...and the user can still start one: a window appears (the earlier "not respawned" check alone is vacuous).
    await act(async () => {
      await muxTabActionsFor('p1')!.create();
      await new Promise((r) => setTimeout(r, 80));
    });
    expect(keysOf().length).toBe(1);
  });

  it('create after the last window closed starts a root shell (the empty state New terminal, primary+T)', async () => {
    const actions = await mount(['w1']);
    h.destroyWindow.mockImplementation(async () => {
      h.topology.mockResolvedValue(snap(2, []));
      return snap(2, []);
    });
    await act(async () => {
      await actions.close('w1');
      await new Promise((r) => setTimeout(r, 120));
    });
    expect(keysOf()).toEqual([]);
    let created: string | null = null;
    await act(async () => {
      created = await actions.create();
      await new Promise((r) => setTimeout(r, 120));
    });
    expect(created).not.toBeNull();
    expect(keysOf()).toEqual([created]);
    expect(h.windowsCreate).not.toHaveBeenCalled();
  });

  it('a first look whose empty topology was already committed by someone else starts no shell', async () => {
    // A refresh committed the same empty snapshot first, so this panel's own read is "unchanged" (commit is false).
    h.topology.mockResolvedValue(snap(1, []));
    useMuxTopologyStore.getState().commit('p1', snap(1, []));
    useTerminalsStore.setState({ byProject: { p1: { keys: [], activeKey: null, loaded: true } } });
    render(<TerminalPanel hideTabStrip />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 120));
    });
    expect(keysOf().length).toBe(0);
  });

  it('starts no shell for a project opened with no window: the cockpit mux needs none to stay alive', async () => {
    h.topology.mockResolvedValue(snap(1, []));
    useTerminalsStore.setState({ byProject: { p1: { keys: [], activeKey: null, loaded: true } } });
    render(<TerminalPanel hideTabStrip />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 80));
    });
    expect(keysOf().length).toBe(0);
  });
});

describe('MuxTabActions.create with a harness', () => {
  const spec = { harness: 'claude' as const, cwd: '/repo', resume: 'sess-1' };

  it('resolves to the new pane key', async () => {
    const actions = await mount(['w1']);
    h.newWindow.mockResolvedValue('k-w2');
    h.topology.mockResolvedValue(snap(2, ['w1', 'w2']));
    await expect(actions.create('/repo', spec)).resolves.toBe('k-w2');
  });

  it('still names the window when the project changed while the daemon created it', async () => {
    const actions = await mount(['w1']);
    let created!: (id: string) => void;
    h.newWindow.mockReturnValue(new Promise<string>((r) => (created = r)));
    const creating = actions.create('/repo', spec);
    await act(async () => {
      useProjectsStore.setState({ activeId: 'p2' }); // the user switched away; the window now exists in p1's daemon
      created('k-w2');
    });
    await expect(creating).resolves.toBe('k-w2');
  });

  it('still names the window when the topology cannot be read after the daemon created it', async () => {
    const actions = await mount(['w1']);
    h.newWindow.mockResolvedValue('k-w2');
    h.topology.mockRejectedValue(new Error('mux channel closed'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(actions.create('/repo', spec)).resolves.toBe('k-w2');
    spy.mockRestore();
  });

  const made = { ok: true, kind: 'terminal', hostId: 'local', scopeId: 'p1', directory: '/repo', terminalId: 'k-w1' };

  it('with no window to open one next to, asks main to create it and resolves to its pane key', async () => {
    const actions = await mount([]);
    h.windowsCreate.mockResolvedValue(made);
    h.topology.mockResolvedValue(snap(2, ['w1']));
    let id: string | null = null;
    await act(async () => {
      id = await actions.create('/repo', { ...spec, toolAccess: 'tools-read-only' });
    });
    expect(id).toBe('k-w1');
    expect(h.windowsCreate).toHaveBeenCalledWith({
      projectId: 'p1',
      hostId: 'local',
      kind: 'terminal',
      directory: '/repo',
      harnessTerminal: { harness: 'claude', resume: 'sess-1' },
    });
    expect(useTerminalsStore.getState().byProject.p1?.keys).toEqual(['k-w1']);
    expect(h.newWindow).not.toHaveBeenCalled();
  });

  it('after the last window closed it is created the same way, and the strip source names its window', async () => {
    const actions = await mount(['w1']);
    h.destroyWindow.mockImplementation(async () => {
      h.topology.mockResolvedValue(snap(2, []));
      return snap(2, []);
    });
    await act(async () => {
      await actions.close('w1');
      await new Promise((r) => setTimeout(r, 120));
    });
    // The window main creates, and its pane key as `windowsSnapshot` names it.
    const after = snap(3, ['w9']);
    const key = after.sessions[0]!.windows[0]!.panes[0]!.key;
    h.windowsCreate.mockResolvedValue({ ...made, terminalId: key });
    h.topology.mockResolvedValue(after);
    let windowId: string | null = null;
    await act(async () => {
      windowId = await terminalTabsSource('p1').create('/repo', spec);
    });
    expect(windowId).toBe('w9');
  });

  it("rejects with main's own reason when main refuses the create, through the strip source too", async () => {
    await mount([]);
    h.windowsCreate.mockResolvedValue({ ok: false, reason: 'failed', message: 'The terminal could not be opened: daemon down' });
    await act(async () => {
      await expect(terminalTabsSource('p1').create('/repo', spec)).rejects.toThrow('daemon down');
    });
    expect(useTerminalsStore.getState().byProject.p1?.keys ?? []).toEqual([]);
  });

  it('rejects with the daemon refusal and creates nothing', async () => {
    const actions = await mount(['w1']);
    h.newWindow.mockRejectedValue(new Error('consent required'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(actions.create('/repo', spec)).rejects.toThrow('consent required');
    spy.mockRestore();
  });
});

describe('the mux ⌘W shortcut', () => {
  function pressCmdW(): void {
    const scope = document.createElement('div');
    scope.setAttribute('data-terminal-shortcut-scope', '');
    document.body.appendChild(scope);
    scope.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', metaKey: true, ctrlKey: true, bubbles: true, cancelable: true }));
    scope.remove();
  }

  it('hands a harness window to the workspace (which asks first) and closes nothing itself', async () => {
    await mount(['w1', 'w2']);
    h.destroyWindow.mockResolvedValue(snap(2, ['w2']));
    const asked: string[] = [];
    const off = registerUnifiedClose('p1', (windowId) => (asked.push(windowId), true));
    await act(async () => pressCmdW());
    off();
    expect(asked).toEqual(['w1']);
    expect(h.destroyWindow).not.toHaveBeenCalled();
  });

  it('a window the workspace does not claim closes as before', async () => {
    await mount(['w1', 'w2']);
    h.destroyWindow.mockResolvedValue(snap(2, ['w2']));
    const off = registerUnifiedClose('p1', () => false);
    await act(async () => pressCmdW());
    off();
    expect(h.destroyWindow).toHaveBeenCalled();
  });
});
