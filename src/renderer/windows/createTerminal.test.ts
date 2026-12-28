// @vitest-environment jsdom
/**
 * A new terminal is created by main; the renderer only shows what main answered (docs/design/unified-tabs.md
 * "Creating a tab"). The real stores, a fake bridge.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MuxTopologySnapshot } from '@shared/providers/types';
import type { TerminalWindowInfo, WindowCreateRequest, WindowCreateResult } from '@shared/windows';
import { terminalScopeId } from '@shared/hostProject/scope';
import { createTerminalAt, tabWhenListed, type CreatedTerminal } from './createTerminal';
import { muxBookkeeping, muxSliceOf, useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { terminalsSliceOf, useTerminalsStore } from '../terminal/terminalsStore';
import { selectOpenedScopes, selectTerminalWindows, useTerminalWindowsStore } from './terminalWindowsStore';
import { selectTerminalFolders, useTerminalFoldersStore } from './terminalFoldersStore';

const S2 = terminalScopeId('p1', 'h2', 'local') as string;

const snapshotWith = (key: string, windowId = '@7'): MuxTopologySnapshot =>
  ({
    epoch: 'e1',
    revision: 3,
    activeSessionId: 's1',
    sessions: [
      {
        sessionId: 's1',
        activeWindowId: windowId,
        windows: [
          { windowId: '@1', panes: [{ paneId: '%1', key: 'older' }], activePaneId: '%1', zoomedPaneId: null, layout: null },
          { windowId, panes: [{ paneId: '%7', key }], activePaneId: '%7', zoomedPaneId: null, layout: null },
        ],
      },
    ],
  }) as unknown as MuxTopologySnapshot;

const record: TerminalWindowInfo = {
  id: 'w7',
  projectId: 'p1',
  kind: 'terminal',
  hostId: 'h2',
  directory: '/srv/app',
  backendRef: 'tnew',
  title: null,
  scopeId: S2,
};

// `agentCockpit` is `window.api` as read when the client module loads: the bridge object is set before any import
// and its calls are swapped per test.
const bridge = vi.hoisted(() => {
  const calls = {
    create: (_r: unknown): Promise<unknown> => Promise.resolve(null),
    topology: (_scope: string): Promise<unknown> => Promise.resolve(null),
    listTerminals: (): Promise<unknown> => Promise.resolve([]),
    terminalFolders: (): Promise<unknown> => Promise.resolve({}),
  };
  (window as unknown as { api: unknown }).api = {
    windows: {
      create: (r: unknown) => calls.create(r),
      listTerminals: () => calls.listTerminals(),
      terminalFolders: () => calls.terminalFolders(),
    },
    muxSessions: { topology: (scope: string) => calls.topology(scope) },
  };
  return calls;
});

let create = vi.fn(async (_r: WindowCreateRequest): Promise<WindowCreateResult> => ({ ok: false, reason: 'failed', message: 'unset' }) as WindowCreateResult);
let topology = vi.fn(async (_scope: string): Promise<MuxTopologySnapshot> => snapshotWith('tnew'));
let terminalFolders = vi.fn(async (): Promise<Record<string, string>> => ({}));

beforeEach(() => {
  useTerminalWindowsStore.setState({ byProject: {}, opened: {} });
  useTerminalFoldersStore.setState({ byProject: {} });
  useTerminalsStore.getState().resetAll();
  useMuxTopologyStore.setState({ byProject: {}, loadError: {} });
  for (const scope of ['p1', S2]) {
    const book = muxBookkeeping(scope);
    book.issuedKeys.clear();
    book.retiredEpochs.clear();
  }
  create = vi.fn(async () => ({ ok: true, scopeId: 'p1', hostId: 'local', directory: '/real/repo', terminalId: 'tnew' }) as WindowCreateResult);
  topology = vi.fn(async () => snapshotWith('tnew'));
  terminalFolders = vi.fn(async () => ({ tnew: '/real/repo' }));
  bridge.create = (r) => create(r as WindowCreateRequest);
  bridge.topology = (scope) => topology(scope);
  bridge.terminalFolders = () => terminalFolders();
  bridge.listTerminals = async () => [];
});

describe('createTerminalAt', () => {
  it('asks main for the terminal with its project, host and folder, and creates nothing itself', async () => {
    await createTerminalAt('p1', 'local', '/repo', () => true);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'local', kind: 'terminal', directory: '/repo' });
  });

  it('on the project folder’s host: the answered pane is listed, marked as the app’s own, and its tab is known at once', async () => {
    const out = await createTerminalAt('p1', 'local', '/repo', () => true);
    expect(out).toEqual({
      ok: true,
      created: { tabId: 'term:mux:e1:@7', terminalId: 'tnew', scopeId: 'p1', hostId: 'local', directory: '/real/repo' },
    });
    expect(terminalsSliceOf(useTerminalsStore.getState(), 'p1').keys).toContain('tnew');
    expect(muxBookkeeping('p1').issuedKeys.has('tnew')).toBe(true);
    // The window is in the model now, not at the panel's next poll.
    expect(topology).toHaveBeenCalledWith('p1');
    expect(muxSliceOf(useMuxTopologyStore.getState(), 'p1').snapshot.sessions[0]?.windows.map((w) => w.windowId)).toContain('@7');
    // Its folder is read again from main (the tab's hint and "a new terminal here").
    await vi.waitFor(() => expect(selectTerminalFolders('p1')(useTerminalFoldersStore.getState())).toEqual({ tnew: '/real/repo' }));
    // Nothing is listed as a window on another host.
    expect(selectOpenedScopes('p1')(useTerminalWindowsStore.getState())).toEqual([]);
  });

  it('on another host: the answered window record is listed at once and names the tab', async () => {
    create = vi.fn(async () => ({ ok: true, scopeId: S2, hostId: 'h2', directory: '/srv/app', terminalId: 'tnew', window: record }) as WindowCreateResult);
    // Main recorded the window before it answered: its list names it too.
    bridge.listTerminals = async () => [record];
    const out = await createTerminalAt('p1', 'h2', '/srv/app', () => true);
    expect(out).toEqual({ ok: true, created: { tabId: 'term:host:h2:w7', terminalId: 'tnew', scopeId: S2, hostId: 'h2', directory: '/srv/app' } });
    expect(selectTerminalWindows('p1')(useTerminalWindowsStore.getState()).map((w) => w.id)).toEqual(['w7']);
    expect(selectOpenedScopes('p1')(useTerminalWindowsStore.getState())).toEqual([{ scopeId: S2, hostId: 'h2', directory: '/srv/app' }]);
    // The attachment's own terminal list and topology, never the project's.
    expect(terminalsSliceOf(useTerminalsStore.getState(), S2).keys).toEqual(['tnew']);
    expect(terminalsSliceOf(useTerminalsStore.getState(), 'p1').keys).toEqual([]);
    expect(topology).toHaveBeenCalledWith(S2);
  });

  it('a refusal is main’s sentence and nothing is listed', async () => {
    create = vi.fn(async () => ({ ok: false, reason: 'missing', message: 'There is no folder /nope on This computer.' }) as WindowCreateResult);
    const out = await createTerminalAt('p1', 'local', '/nope', () => true);
    expect(out).toEqual({ ok: false, message: 'There is no folder /nope on This computer.' });
    expect(terminalsSliceOf(useTerminalsStore.getState(), 'p1').keys).toEqual([]);
    expect(topology).not.toHaveBeenCalled();
  });

  it('an answer that names no terminal is a refusal, never a tab', async () => {
    create = vi.fn(async () => ({ ok: true, scopeId: 'p1', hostId: 'local', directory: '/repo' }) as WindowCreateResult);
    const out = await createTerminalAt('p1', 'local', '/repo', () => true);
    expect(out).toEqual({ ok: false, message: 'The terminal was not opened.' });
    expect(terminalsSliceOf(useTerminalsStore.getState(), 'p1').keys).toEqual([]);
  });

  it('once the user left the project nothing is listed here (the terminal exists and is listed when it is shown again)', async () => {
    const out = await createTerminalAt('p1', 'local', '/repo', () => false);
    expect(out).toEqual({ ok: true, created: { tabId: null, terminalId: 'tnew', scopeId: 'p1', hostId: 'local', directory: '/real/repo' } });
    expect(terminalsSliceOf(useTerminalsStore.getState(), 'p1').keys).toEqual([]);
    expect(muxBookkeeping('p1').issuedKeys.has('tnew')).toBe(false);
    expect(topology).not.toHaveBeenCalled();
  });

  it('a topology read that fails still lists the pane; its tab is known with the next listing', async () => {
    topology = vi.fn(async () => {
      throw new Error('daemon busy');
    });
    const out = await createTerminalAt('p1', 'local', '/repo', () => true);
    expect(out).toEqual({ ok: true, created: { tabId: null, terminalId: 'tnew', scopeId: 'p1', hostId: 'local', directory: '/real/repo' } });
    expect(terminalsSliceOf(useTerminalsStore.getState(), 'p1').keys).toContain('tnew');
  });
});

describe('tabWhenListed (the read after the create failed)', () => {
  afterEach(() => vi.useRealTimers());
  const home: CreatedTerminal = { tabId: null, terminalId: 'tnew', scopeId: 'p1', hostId: 'local', directory: '/repo' };
  const away: CreatedTerminal = { tabId: null, terminalId: 'tnew', scopeId: S2, hostId: 'h2', directory: '/srv/app' };

  it('names the home tab once the project’s topology lists the pane, and not for another pane', async () => {
    const found = tabWhenListed('p1', home, 5000);
    useMuxTopologyStore.getState().commit('p1', snapshotWith('someone-else', '@5'));
    let settled = false;
    void found.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    useMuxTopologyStore.getState().commit('p1', { ...snapshotWith('tnew', '@7'), revision: 9 });
    await expect(found).resolves.toBe('term:mux:e1:@7');
  });

  it('names the tab at once when the listing already has it', async () => {
    useMuxTopologyStore.getState().commit('p1', snapshotWith('tnew', '@7'));
    await expect(tabWhenListed('p1', home, 5000)).resolves.toBe('term:mux:e1:@7');
  });

  it('on another host: names the tab once main’s records hold the window, never by the home topology', async () => {
    const found = tabWhenListed('p1', away, 5000);
    // The same pane key in the HOME daemon is another terminal.
    useMuxTopologyStore.getState().commit('p1', snapshotWith('tnew', '@7'));
    let settled = false;
    void found.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    useTerminalWindowsStore.getState().set('p1', [record]);
    await expect(found).resolves.toBe('term:host:h2:w7');
  });

  it('gives up after the wait: null, and later listings are not followed', async () => {
    vi.useFakeTimers();
    const found = tabWhenListed('p1', home, 5000);
    await vi.advanceTimersByTimeAsync(5000);
    await expect(found).resolves.toBeNull();
  });
});
