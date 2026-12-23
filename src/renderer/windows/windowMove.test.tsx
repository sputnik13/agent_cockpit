// @vitest-environment jsdom
/**
 * Moving a window to another project, renderer side (step 4, P4.6): which tabs are offered, which targets take them,
 * the follow-up each refusal offers, the remembered window refusals, and the one-update apply after a move.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';

const api = vi.hoisted(() => {
  const fake = {
    windows: { list: vi.fn(), listTerminals: vi.fn(), move: vi.fn(), onChanged: vi.fn(() => () => {}) },
    muxSessions: { topology: vi.fn() },
    agent: { list: vi.fn() },
    events: {},
  };
  (globalThis as unknown as { window: Record<string, unknown> }).window.api = fake;
  return fake;
});

import type { MuxTopologySnapshot } from '@shared/providers/types';
import type { TerminalWindowInfo, WindowMoveResult } from '@shared/windows';
import { useProjectsStore, useSessionStore } from '../providerClient';
import { useMuxTopologyStore, muxSliceOf } from '../terminal/muxTopologyStore';
import { useAgentWindowsStore } from '../agent/agentWindowsStore';
import { useHarnessStore } from '../agent/harnessStore';
import { useTerminalWindowsStore } from './terminalWindowsStore';
import { useScopeStatusStore } from './scopeStatusStore';
import { useNameOnlyProjectsStore } from './projectsAsNames';
import { useTerminalTabLabelsStore, tabLabelsOf } from '../workspace/terminalTabLabelsStore';
import type { StripTab } from '../workspace/useUnifiedStrip';
import { useToastStore } from '../ui/Toast';
import { moveByDrop } from './moveOutcome';
import { localProject, seedProjects } from '../testing/locationFixtures';
import {
  OTHER_HOST_REASON,
  TMUX_NOT_MOVABLE,
  applyMoveResult,
  moveAvailability,
  moveTargets,
  MOVE_REFUSAL_SENTENCES,
  moveWindowToProject,
  refreshWindowsOf,
  refusalAction,
  refusalSentence,
  resetRememberedMoveRefusalsForTest,
} from './windowMove';

const connected = { state: 'connected', since: 1 } as never;
const down = { state: 'disconnected', since: 2 } as never;

const pane = (key: string, kind: 'terminal' | 'agent' = 'terminal') => ({
  sessionId: 's1',
  paneId: `p-${key}`,
  key,
  exited: false,
  cols: 80,
  rows: 24,
  actualCols: 80,
  actualRows: 24,
  kind,
  hostRef: null,
});
const win = (windowId: string, panes: ReturnType<typeof pane>[]) => ({ windowId, panes, activePaneId: null, zoomedPaneId: null, layout: null });
const snap = (epoch: string, revision: number, windows: ReturnType<typeof win>[]): MuxTopologySnapshot => ({
  epoch,
  revision,
  activeSessionId: 's1',
  sessions: [{ sessionId: 's1', windowOrder: windows.map((w) => w.windowId), windows, activeWindowId: windows[0]?.windowId ?? null }],
});

const muxTab = (id: string, epoch = 'e1', label = id): StripTab => ({
  key: { kind: 'terminal', backend: 'mux', epoch, id },
  id: `term:mux:${epoch}:${id}`,
  label,
  type: 'terminal',
  backend: 'mux',
});
const tmuxTab = (backend: 'control' | 'session'): StripTab => ({
  key: { kind: 'terminal', backend, epoch: 'x', id: '@1' },
  id: `term:${backend}:x:@1`,
  label: 'shell',
  type: 'terminal',
  backend,
});
const agentTab = (id: string, extra: Partial<StripTab> = {}): StripTab => ({
  key: { kind: 'agent', id },
  id: `agent:${id}`,
  label: 'Agent',
  type: 'agent',
  harness: 'claude',
  ...extra,
});

const remoteProject = (id: string, hostId: string) => ({ ...localProject(id, `/${id}`), kind: 'remote', home: { hostId, root: `/${id}` } }) as never;

beforeEach(() => {
  resetRememberedMoveRefusalsForTest();
  seedProjects([localProject('A', '/a'), localProject('B', '/b'), remoteProject('R', 'h1')], 'A');
  useSessionStore.setState({ statuses: { A: connected, B: connected } });
  useMuxTopologyStore.setState({ byProject: {}, loadError: {} });
  useScopeStatusStore.setState({ byScope: {} });
  useTerminalWindowsStore.setState({ byProject: {} } as never);
  useNameOnlyProjectsStore.setState({ projects: [], loaded: true, error: null } as never);
  api.windows.list.mockReset().mockResolvedValue([]);
  api.windows.listTerminals.mockReset().mockResolvedValue([]);
  api.windows.move.mockReset();
  api.muxSessions.topology.mockReset();
  api.agent.list.mockReset().mockResolvedValue([]);
});
afterEach(cleanup);

describe('which tabs offer Move to project…', () => {
  it('a tmux window (control mode or session-per-tab) is never offered (T18)', () => {
    for (const b of ['control', 'session'] as const) {
      expect(moveAvailability('A', tmuxTab(b))).toEqual({ offered: false, reason: TMUX_NOT_MOVABLE });
    }
  });

  it('an agent tab names its agent; a pending one is offered disabled with the reason', () => {
    expect(moveAvailability('A', agentTab('a1'))).toMatchObject({ offered: true, hostId: 'local', target: { kind: 'agent', agentId: 'a1' } });
    const pending = moveAvailability('A', agentTab('pending-1', { pending: true }));
    expect(pending).toMatchObject({ offered: true, disabled: expect.stringMatching(/still starting/) });
    expect(pending).not.toHaveProperty('target');
  });

  it("a home mux tab names its scope, its first terminal pane and the window; an agent-only window waits", () => {
    useMuxTopologyStore.getState().commit('A', snap('e1', 1, [win('w1', [pane('ag', 'agent'), pane('k1')]), win('w2', [pane('run')])]));
    expect(moveAvailability('A', muxTab('w1'))).toMatchObject({
      offered: true,
      scopeId: 'A',
      target: { kind: 'terminal', scopeId: 'A', paneKey: 'k1', windowIdHint: 'w1' },
    });
    expect(moveAvailability('A', muxTab('w9'))).toMatchObject({ offered: true, disabled: expect.stringMatching(/not listed by its host/) });
  });

  it("a mux tab whose host is not connected is disabled, and says so (Reconnect follows from the reason)", () => {
    useMuxTopologyStore.getState().commit('A', snap('e1', 1, [win('w1', [pane('k1')])]));
    useSessionStore.setState({ statuses: { A: down } });
    expect(moveAvailability('A', muxTab('w1'))).toMatchObject({
      offered: true,
      disabled: expect.stringMatching(/not connected/),
      refusal: 'host-not-connected',
    });
  });

  it("an off-home tab is named by its record's scope and pane, and is disabled while its attachment is down", () => {
    const record: TerminalWindowInfo = { id: 'r1', projectId: 'A', kind: 'terminal', hostId: 'h2', directory: '/x', backendRef: 'k7', title: null, scopeId: 'A\u0000h2' };
    useTerminalWindowsStore.getState().set('A', [record]);
    const tab: StripTab = { key: { kind: 'terminal', backend: 'host', epoch: 'h2', id: 'r1' }, id: 'term:host:h2:r1', label: 'far', type: 'terminal', backend: 'host' };
    expect(moveAvailability('A', tab)).toMatchObject({ offered: true, disabled: expect.stringMatching(/not connected/) });
    useScopeStatusStore.getState().apply({ scopeId: 'A\u0000h2', projectId: 'A', hostId: 'h2', status: connected });
    expect(moveAvailability('A', tab)).toMatchObject({
      offered: true,
      hostId: 'h2',
      target: { kind: 'terminal', scopeId: 'A\u0000h2', paneKey: 'k7' },
    });
  });
});

describe('which projects take it', () => {
  it('lists every other project; one homed on another host with the reason; a name-only one always takes it', () => {
    const { projects } = useProjectsStore.getState();
    const targets = moveTargets('A', 'local', projects, [{ id: 'N', label: 'new', sortOrder: 9 }]);
    expect(targets).toEqual([
      { projectId: 'B', label: 'B', nameOnly: false, refusal: null },
      { projectId: 'R', label: 'R', nameOnly: false, refusal: OTHER_HOST_REASON },
      { projectId: 'N', label: 'new', nameOnly: true, refusal: null },
    ]);
  });
});

describe('the follow-up each refusal offers', () => {
  const term = { type: 'terminal' as const, harness: null };
  it('other host: a new terminal there, or a new session of the same harness', () => {
    expect(refusalAction('other-host', term, true)).toMatchObject({ kind: 'new-there', label: 'Open a new terminal there', newTab: 'terminal' });
    expect(refusalAction('other-host', { type: 'agent', harness: 'codex' }, true)).toMatchObject({
      kind: 'new-there',
      label: 'Start a new Codex session there',
      newTab: 'codex',
    });
  });
  it('an older daemon: Reconnect to update at the home, the Hosts dialog for another host', () => {
    expect(refusalAction('mux-update-required', term, true)).toEqual({ kind: 'reconnect', label: 'Reconnect to update' });
    expect(refusalAction('mux-update-required', term, false)).toEqual({ kind: 'hosts', label: 'Open Hosts' });
    expect(refusalAction('host-not-connected', term, true)).toEqual({ kind: 'reconnect', label: 'Reconnect' });
  });
  it('an ended window: Refresh tabs (its host or not); a target whose tabs all ended: Choose another project', () => {
    for (const home of [true, false]) {
      expect(refusalAction('exited', term, home)).toEqual({ kind: 'refresh', label: 'Refresh tabs' });
      expect(refusalAction('target-exited', term, home)).toEqual({ kind: 'choose-another', label: 'Choose another project' });
    }
  });
  it('every other reason has only its sentence (the Run window never moves: nothing to do)', () => {
    for (const r of ['first-tab', 'legacy-primary', 'tmux-window', 'run-window', 'invalid', 'unknown-project', 'unknown-window', 'same-project', 'failed'] as const) {
      expect(refusalAction(r, term, true)).toBeNull();
    }
  });
  it("main's message is said; a blank one falls back to the renderer's sentence for the new reasons", () => {
    expect(refusalSentence('exited', 'Main says it ended.')).toBe('Main says it ended.');
    for (const r of ['run-window', 'exited', 'target-exited'] as const) {
      expect(MOVE_REFUSAL_SENTENCES[r]).toBeTruthy();
      expect(refusalSentence(r, '  ')).toBe(MOVE_REFUSAL_SENTENCES[r]);
    }
    expect(MOVE_REFUSAL_SENTENCES['run-window']).toMatch(/Run panel/);
    expect(MOVE_REFUSAL_SENTENCES.exited).toMatch(/ended.*Close the tab/);
    expect(MOVE_REFUSAL_SENTENCES['target-exited']).toMatch(/Choose another project/);
    expect(refusalSentence('failed', '')).toBe('The window could not be moved.');
  });
  it('Refresh tabs reads the scope and the project again and commits what was read', async () => {
    useMuxTopologyStore.getState().commit('A', snap('e1', 1, [win('w1', [pane('k1')])]));
    const ended = { ...pane('k1'), exited: true };
    api.muxSessions.topology.mockResolvedValue(snap('e1', 2, [win('w1', [ended])]));
    await refreshWindowsOf('A', 'A');
    expect(api.muxSessions.topology).toHaveBeenCalledWith('A');
    expect(api.windows.list).toHaveBeenCalledWith('A');
    expect(muxSliceOf(useMuxTopologyStore.getState(), 'A').snapshot.revision).toBe(2);
    // An agent window (no scope) reads only the records.
    api.muxSessions.topology.mockClear();
    await refreshWindowsOf('A', null);
    expect(api.muxSessions.topology).not.toHaveBeenCalled();
  });
});

describe("a drop's follow-up depends on where the window runs", () => {
  const record: TerminalWindowInfo = { id: 'r1', projectId: 'A', kind: 'terminal', hostId: 'h2', directory: '/x', backendRef: 'k7', title: null, scopeId: 'A\u0000h2' };
  const farTab: StripTab = { key: { kind: 'terminal', backend: 'host', epoch: 'h2', id: 'r1' }, id: 'term:host:h2:r1', label: 'far', type: 'terminal', backend: 'host' };
  beforeEach(() => {
    useToastStore.setState({ toasts: [] });
    useMuxTopologyStore.getState().commit('A', snap('e1', 1, [win('w1', [pane('k1')])]));
    useTerminalWindowsStore.getState().set('A', [record]);
    useScopeStatusStore.getState().apply({ scopeId: 'A\u0000h2', projectId: 'A', hostId: 'h2', status: connected });
    useNameOnlyProjectsStore.setState({ projects: [{ id: 'N', label: 'new', sortOrder: 1 }] } as never);
  });

  it.each([
    ['a window on another host', 'Open Hosts', farTab],
    ['a window at the home', 'Reconnect to update', muxTab('w1')],
  ] as const)('an older daemon for %s offers %s', async (_what, label, tab) => {
    api.windows.move.mockResolvedValue({ ok: false, reason: 'mux-update-required', message: 'old daemon' });
    // A name-only target takes a window of any host, so the refusal is main's.
    await moveByDrop('A', tab, 'N');
    expect(api.windows.move).toHaveBeenCalled();
    expect(useToastStore.getState().toasts.at(-1)!.actions!.map((a) => a.label)).toEqual([label]);
  });
});

describe('remembered window refusals', () => {
  beforeEach(() => {
    useMuxTopologyStore.getState().commit('A', snap('e1', 1, [win('w1', [pane('k1')])]));
  });

  it.each(['first-tab', 'legacy-primary', 'mux-update-required', 'run-window', 'exited'] as const)(
    "%s is remembered for the tab: the item is then disabled with main's reason until the topology changes",
    async (reason) => {
      api.windows.move.mockResolvedValue({ ok: false, reason, message: `main says ${reason}` });
      const r = await moveWindowToProject('A', muxTab('w1'), 'B');
      expect(r).toEqual({ ok: false, reason, message: `main says ${reason}` });
      expect(moveAvailability('A', muxTab('w1'))).toMatchObject({ disabled: `main says ${reason}`, refusal: reason });
      // A real change of the scope's topology (a new snapshot object) asks main again.
      useMuxTopologyStore.getState().commit('A', snap('e1', 2, [win('w1', [pane('k1')]), win('w2', [pane('k2')])]));
      expect(moveAvailability('A', muxTab('w1'))).toMatchObject({ target: { paneKey: 'k1' } });
    },
  );

  it('a change of the connection status forgets it too', async () => {
    api.windows.move.mockResolvedValue({ ok: false, reason: 'mux-update-required', message: 'old daemon' });
    await moveWindowToProject('A', muxTab('w1'), 'B');
    useSessionStore.setState({ statuses: { A: { state: 'connected', since: 5 } as never } });
    expect(moveAvailability('A', muxTab('w1'))).toMatchObject({ target: { paneKey: 'k1' } });
  });

  it.each([
    ['other-host', 'R'],
    ['target-exited', 'B'],
  ] as const)("a target's refusal (%s) is not the window's: it is never remembered", async (reason, target) => {
    api.windows.move.mockResolvedValue({ ok: false, reason, message: reason });
    await moveWindowToProject('A', muxTab('w1'), target);
    expect(moveAvailability('A', muxTab('w1'))).toMatchObject({ target: { paneKey: 'k1' } });
  });

  it('a failed call is a failed refusal with its reason, never a throw', async () => {
    api.windows.move.mockRejectedValue(new Error('ipc gone'));
    await expect(moveWindowToProject('A', muxTab('w1'), 'B')).resolves.toEqual({
      ok: false,
      reason: 'failed',
      message: 'The window could not be moved: ipc gone',
    });
  });
});

describe('after a move: one update, never twice or nowhere', () => {
  it('reads every scope main names and both projects first, then shows the window in exactly one strip', async () => {
    useMuxTopologyStore.getState().commit('A', snap('e1', 1, [win('w1', [pane('k1')]), win('w0', [pane('k0')])]));
    useMuxTopologyStore.getState().commit('B', snap('e2', 1, [win('v1', [pane('j1')])]));
    useTerminalTabLabelsStore.getState().rename('A', 'term:mux:e1:w1', 'build');
    // The source answers at once; the target's topology comes later.
    let releaseTarget!: () => void;
    api.muxSessions.topology.mockImplementation((scopeId: string) =>
      scopeId === 'A'
        ? Promise.resolve(snap('e1', 2, [win('w0', [pane('k0')])]))
        : new Promise((resolve) => {
            releaseTarget = () => resolve(snap('e2', 2, [win('v1', [pane('j1')]), win('w1', [pane('k1')])]));
          }),
    );
    const seen: number[] = [];
    function Probe(): null {
      const a = useMuxTopologyStore((s) => muxSliceOf(s, 'A').snapshot);
      const b = useMuxTopologyStore((s) => muxSliceOf(s, 'B').snapshot);
      const count = [a, b].flatMap((s) => s.sessions.flatMap((x) => x.windows)).filter((w) => w.windowId === 'w1').length;
      seen.push(count);
      return null;
    }
    render(<Probe />);
    const result: Extract<WindowMoveResult, { ok: true }> = {
      ok: true,
      kind: 'terminal',
      windowId: 'w1',
      projectId: 'A',
      targetProjectId: 'B',
      hostId: 'local',
      promoted: false,
      scopes: ['A', 'B'],
    };
    let done!: Promise<void>;
    await act(async () => {
      done = applyMoveResult(result, { tabId: 'term:mux:e1:w1' });
      await Promise.resolve();
    });
    await act(async () => {
      releaseTarget();
      await done;
    });
    expect(seen.every((n) => n === 1)).toBe(true);
    expect(seen.at(-1)).toBe(1);
    expect(muxSliceOf(useMuxTopologyStore.getState(), 'B').snapshot.sessions[0]!.windows.map((w) => w.windowId)).toEqual(['v1', 'w1']);
    // The tab's name went with it.
    expect(tabLabelsOf(useTerminalTabLabelsStore.getState(), 'B')['term:mux:e2:w1']).toBe('build');
  });

  it("a moved agent's tab leaves the source strip in the same update as the records", async () => {
    useHarnessStore.setState({
      byProject: { A: { tabs: [{ agentId: 'a1', title: 'Agent', harness: 'claude', sessionId: null }], active: 'a1', loaded: true } },
    } as never);
    useAgentWindowsStore.getState().set('A', new Set(['a1']));
    api.windows.list.mockImplementation((p: string) => Promise.resolve(p === 'B' ? [{ id: 'a1', projectId: 'B' }] : []));
    await applyMoveResult(
      { ok: true, kind: 'agent', windowId: 'a1', projectId: 'A', targetProjectId: 'B', hostId: 'local', promoted: false, scopes: [] },
      { tabId: 'agent:a1' },
    );
    expect(useHarnessStore.getState().byProject.A!.tabs).toEqual([]);
    expect([...(useAgentWindowsStore.getState().byProject.B ?? [])]).toEqual(['a1']);
  });
});
