// @vitest-environment jsdom
/**
 * Windows on other hosts: main's records in the renderer and the tab ids they get. Creating one is
 * `createTerminal.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TerminalWindowInfo } from '@shared/windows';
import type { MuxTopologySnapshot } from '@shared/providers/types';
import { terminalScopeId } from '@shared/hostProject/scope';
import {
  initTerminalWindowsSync,
  refreshTerminalWindows,
  scopesOf,
  selectTerminalWindows,
  useTerminalWindowsStore,
} from './terminalWindowsStore';
import { isOffHomeTabId, offHomeLabel, offHomeTabId, recordOfTab, windowIdOfRecord } from './offHomeTabs';
import { isOffHomeScope, projectOfScope } from './scopes';
import { useProjectsStore } from '@renderer/providerClient/projectsStore';
import { applyScopeStatus } from './scopeStatusStore';
import { usePresenceStore } from '../providerClient';
import { useTerminalsStore } from '../terminal/terminalsStore';
import { useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { useTerminalEpochStore } from '../terminal/terminalEpochStore';

const S2 = terminalScopeId('p1', 'h2', 'local') as string;
const rec = (id: string, over: Partial<TerminalWindowInfo> = {}): TerminalWindowInfo => ({
  id,
  projectId: 'p1',
  kind: 'terminal',
  hostId: 'h2',
  directory: '/srv/app',
  backendRef: `key-${id}`,
  title: null,
  scopeId: S2,
  ...over,
});

let listTerminals = vi.fn(async (_p: string): Promise<TerminalWindowInfo[]> => []);
let changed: ((e: { projectId: string }) => void) | null = null;

beforeEach(() => {
  useTerminalWindowsStore.setState({ byProject: {}, opened: {} });
  listTerminals = vi.fn(async () => []);
  changed = null;
  (window as unknown as { api: unknown }).api = {
    windows: {
      listTerminals: (p: string) => listTerminals(p),
      onChanged: (h: (e: { projectId: string }) => void) => {
        changed = h;
        return () => (changed = null);
      },
    },
  };
});
afterEach(() => vi.useRealTimers());

describe('scope helpers', () => {
  it('a scope id maps to its project; a project id is its own home scope', () => {
    expect(projectOfScope(S2)).toBe('p1');
    expect(projectOfScope('p1')).toBe('p1');
    expect(isOffHomeScope(S2)).toBe(true);
    expect(isOffHomeScope('p1')).toBe(false);
    expect(isOffHomeScope(null)).toBe(false);
  });
});

describe('off-home tab ids', () => {
  it('names the record (never a scope id or a daemon window id) and finds it back', () => {
    const r = rec('w1');
    const id = offHomeTabId(r);
    expect(id).toBe('term:host:h2:w1');
    expect(id.includes('\0')).toBe(false);
    expect(isOffHomeTabId(id)).toBe(true);
    expect(isOffHomeTabId('term:mux:e:w1')).toBe(false);
    expect(recordOfTab([rec('w0'), r], id)).toBe(r);
    expect(recordOfTab([r], 'term:mux:e:w1')).toBeNull();
  });

  it('finds the daemon window holding the record’s first pane; labels by title, else directory basename', () => {
    const snap = {
      epoch: 'e',
      revision: 1,
      sessions: [
        {
          sessionId: 's',
          windowOrder: ['@1', '@2'],
          activeWindowId: '@1',
          windows: [
            { windowId: '@1', panes: [{ paneId: '%1', key: 'other' }], activePaneId: '%1', zoomedPaneId: null, layout: null },
            { windowId: '@2', panes: [{ paneId: '%2', key: 'key-w1' }], activePaneId: '%2', zoomedPaneId: null, layout: null },
          ],
        },
      ],
    } as unknown as MuxTopologySnapshot;
    expect(windowIdOfRecord(snap, rec('w1'))).toBe('@2');
    expect(windowIdOfRecord(snap, rec('w9'))).toBeNull();
    expect(windowIdOfRecord(snap, rec('w1', { backendRef: null }))).toBeNull();
    expect(offHomeLabel(rec('w1', { title: 'build' }))).toBe('build');
    // Never the folder's name: the folder is the tab's hint, shown only where it tells two tabs apart.
    expect(offHomeLabel(rec('w1', { directory: '/srv/app/' }))).toBe('shell');
  });
});

describe('terminalWindowsStore', () => {
  it('a failed read keeps the slice; an equal read keeps the same array', async () => {
    listTerminals.mockResolvedValueOnce([rec('w1')]);
    await refreshTerminalWindows('p1');
    const first = selectTerminalWindows('p1')(useTerminalWindowsStore.getState());
    expect(first.map((w) => w.id)).toEqual(['w1']);
    listTerminals.mockRejectedValueOnce(new Error('gone'));
    expect(await refreshTerminalWindows('p1')).toBeNull();
    listTerminals.mockResolvedValueOnce([rec('w1')]);
    await refreshTerminalWindows('p1');
    expect(selectTerminalWindows('p1')(useTerminalWindowsStore.getState())).toBe(first);
  });

  it('scopes: records first, then opened attachments not recorded yet, each once', () => {
    const S3 = terminalScopeId('p1', 'h3', 'local') as string;
    expect(
      scopesOf([rec('w1'), rec('w2')], [
        { scopeId: S2, hostId: 'h2', directory: '/x' },
        { scopeId: S3, hostId: 'h3', directory: '/y' },
      ]).map((s) => [s.hostId, s.directory]),
    ).toEqual([
      ['h2', '/srv/app'],
      ['h3', '/y'],
    ]);
    // A record whose scope id is not an attachment (a home or a non-scope id) contributes no body.
    expect(scopesOf([rec('w1', { scopeId: 'bad' }), rec('w2', { scopeId: 'p1' })], [])).toEqual([]);
  });

  it('sync: reads the active project when it becomes active, re-reads on a change event, evicts a removed project', async () => {
    useProjectsStore.setState({ projects: [{ id: 'p1' }, { id: 'p2' }] as never, activeId: null, loaded: true });
    const off = initTerminalWindowsSync();
    useProjectsStore.setState({ activeId: 'p1' });
    expect(listTerminals).toHaveBeenLastCalledWith('p1');
    changed!({ projectId: 'p2' });
    expect(listTerminals).toHaveBeenLastCalledWith('p2');
    useTerminalWindowsStore.getState().set('p2', [rec('w1', { projectId: 'p2' })]);
    useTerminalWindowsStore.getState().open('p2', { scopeId: S2, hostId: 'h2', directory: '/x' });
    useProjectsStore.setState({ projects: [{ id: 'p1' }] as never });
    expect(useTerminalWindowsStore.getState().byProject.p2).toBeUndefined();
    expect(useTerminalWindowsStore.getState().opened.p2).toBeUndefined();
    off();
    expect(changed).toBeNull();
  });

  it('sync: a failed activation read is retried on the next change; a read that worked is not repeated', async () => {
    useProjectsStore.setState({ projects: [{ id: 'p1' }] as never, activeId: null, loaded: true });
    const off = initTerminalWindowsSync();
    listTerminals.mockRejectedValueOnce(new Error('not yet'));
    useProjectsStore.setState({ activeId: 'p1' });
    await Promise.resolve();
    await Promise.resolve();
    expect(listTerminals).toHaveBeenCalledTimes(1);
    useProjectsStore.setState({ projects: [{ id: 'p1' }] as never });
    expect(listTerminals).toHaveBeenCalledTimes(2);
    await Promise.resolve();
    await Promise.resolve();
    useProjectsStore.setState({ projects: [{ id: 'p1' }] as never });
    expect(listTerminals).toHaveBeenCalledTimes(2);
    off();
  });

  it('sync: a removed project takes its attachments’ status, terminals, topology and epoch with it', () => {
    const S9 = terminalScopeId('p9', 'h2', 'local') as string;
    useProjectsStore.setState({ projects: [{ id: 'p1' }, { id: 'p9' }] as never, activeId: null, loaded: true });
    const off = initTerminalWindowsSync();
    applyScopeStatus({ scopeId: S9, projectId: 'p9', hostId: 'h2', status: { state: 'connected', since: 'x' } as never });
    applyScopeStatus({ scopeId: S2, projectId: 'p1', hostId: 'h2', status: { state: 'connected', since: 'x' } as never });
    useTerminalsStore.setState((st) => ({ byProject: { ...st.byProject, [S9]: { keys: ['k'], activeKey: 'k', loaded: true } } }));
    useMuxTopologyStore.getState().commit(S9, { epoch: 'e9', revision: 1, activeSessionId: null, sessions: [] });
    useTerminalEpochStore.setState((st) => ({ epochs: { ...st.epochs, [S9]: 3 } }));
    expect(useMuxTopologyStore.getState().byProject[S9]).toBeDefined();
    useProjectsStore.setState({ projects: [{ id: 'p1' }] as never });
    expect(usePresenceStore.getState().statuses[S9]).toBeUndefined();
    expect(useTerminalsStore.getState().byProject[S9]).toBeUndefined();
    expect(useMuxTopologyStore.getState().byProject[S9]).toBeUndefined();
    expect(useTerminalEpochStore.getState().epochs[S9]).toBeUndefined();
    // The project that stays keeps its attachment.
    expect(usePresenceStore.getState().statuses[S2]).toBeDefined();
    off();
  });
});
