// @vitest-environment node
/**
 * `RemoteMuxTerminalManager.createWindow`: the terminal window main makes for a create request that names its
 * directory (`windows:create`). It is a new window of the project's interactive session (never Run's or an agent
 * pane's), started in the named directory under the given key with the callback operands every creation site
 * carries; nothing is attached until the view for the key mounts, and that view attaches the pane instead of
 * creating it again.
 */
import { describe, expect, it, vi } from 'vitest';
import { encodeResumeSpec } from '@shared/agent/terminalCommand';
import { buildCallbackEnvironment } from '@shared/callback/env';
import { RemoteMuxTerminalManager } from './muxTerminal';

interface Pane {
  session_id: string;
  pane_id: string;
  key: string;
  kind?: string;
  exited: boolean;
}

function topologyOf(panes: Pane[], active?: Pane) {
  return {
    epoch: 'e',
    revision: 1,
    ...(active ? { active_session_id: active.session_id } : {}),
    sessions: [...new Set(panes.map((p) => p.session_id))].map((sessionId) => ({
      session_id: sessionId,
      active_window_id: `w-${sessionId}`,
      window_order: [`w-${sessionId}`],
      windows: [
        {
          window_id: `w-${sessionId}`,
          active_pane_id: active?.session_id === sessionId ? active.pane_id : null,
          panes: panes.filter((p) => p.session_id === sessionId),
        },
      ],
    })),
  };
}

function daemon(panes: Pane[] = [], active?: Pane, opts: { staleInventory?: boolean } = {}) {
  const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  const listed = panes.map((p) => ({ ...p }));
  let made = 0;
  const request = vi.fn(async (method: string, params?: Record<string, unknown>): Promise<unknown> => {
    sent.push({ method, params: params ?? {} });
    if (method === 'session.topology') return topologyOf(listed, active);
    // A stale inventory: it lists only what existed before this test created anything.
    if (method === 'session.list') return { sessions: opts.staleInventory ? panes : listed };
    if (method === 'window.new' || method === 'session.create') {
      made += 1;
      const pane = { session_id: `session-new-${made}`, pane_id: `pane-new-${made}`, key: String(params?.['key']), exited: false };
      listed.push(pane);
      return { session_id: pane.session_id, pane_id: pane.pane_id };
    }
    if (method === 'session.attach') return { seed: new Uint8Array(), resume_sequence: 1 };
    if (method === 'pane.output') return { outputs: [] };
    return {};
  });
  const connection = {
    open: vi.fn(async () => {}),
    current: () => ({ request }),
    close: vi.fn(),
    onAttached: new Set<(epoch: number) => void>(),
  } as unknown as ConstructorParameters<typeof RemoteMuxTerminalManager>[0];
  const calls = (method: string): Array<Record<string, unknown>> => sent.filter((s) => s.method === method).map((s) => s.params);
  return { connection, request, calls, creates: () => [...calls('window.new'), ...calls('session.create')] };
}

const ENV = buildCallbackEnvironment({ sock: '/tmp/cb/a.sock', cli: '/tmp/cb/bin/cockpit' })!;
const shell: Pane = { session_id: 'session-1', pane_id: 'pane-1', key: 't1', exited: false };
const second: Pane = { session_id: 'session-2', pane_id: 'pane-2', key: 't2', exited: false };
const run: Pane = { session_id: 'session-run', pane_id: 'pane-run', key: 'run', exited: false };
const agent: Pane = { session_id: 'session-agent', pane_id: 'pane-agent', key: 'agent:a1', kind: 'agent', exited: false };

describe('RemoteMuxTerminalManager.createWindow', () => {
  it("starts a new window of the project's interactive session in the named directory, with no view attached", async () => {
    const d = daemon([shell, second], second);
    const manager = new RemoteMuxTerminalManager(d.connection, '/workspace');
    await expect(manager.createWindow('t-new', '/work/api')).resolves.toEqual({ id: 't-new' });
    expect(d.calls('window.new')).toEqual([expect.objectContaining({ session_id: 'session-2', cwd: '/work/api', key: 't-new' })]);
    expect(d.calls('session.create')).toEqual([]);
    expect(d.calls('session.attach')).toEqual([]);
    expect(manager.has('t-new')).toBe(false);
  });

  it('carries the callback operands of its own key, like every other creation site', async () => {
    const d = daemon([shell]);
    // The values are read when the pane is created, not when the manager is built.
    let environment: typeof ENV | undefined;
    const manager = new RemoteMuxTerminalManager(d.connection, '/workspace', 'project-a', () => true, () => 10_000, () => environment);
    environment = ENV;
    await manager.createWindow('t-new', '/work/api');
    expect(d.calls('window.new')[0]).toMatchObject({
      command: '/usr/bin/env',
      args: [
        'BYOBU_DISABLE=1',
        `COCKPIT_CALLBACK_SOCK=${ENV.vars.COCKPIT_CALLBACK_SOCK}`,
        'COCKPIT_CALLBACK_VERSION=1',
        `COCKPIT_CLI=${ENV.vars.COCKPIT_CLI}`,
        'COCKPIT_CALLBACK_MUX_KEY=t-new',
        '/bin/sh',
        '-c',
        'exec "${SHELL:-/bin/sh}"',
      ],
    });
  });

  it('is the first pane of a session when the project has no terminal yet', async () => {
    const d = daemon([]);
    const manager = new RemoteMuxTerminalManager(d.connection, '/workspace');
    await manager.createWindow('t-new', '/work/api');
    expect(d.calls('window.new')).toEqual([]);
    expect(d.calls('session.create')).toEqual([expect.objectContaining({ cwd: '/work/api', key: 't-new' })]);
  });

  describe('a harness window (Open in terminal with no window to open one next to)', () => {
    const spec = { harness: 'claude' as const, cwd: '/real/api', resume: 'sess-12345' };
    const expected = {
      command: '/usr/bin/env',
      args: ['BYOBU_DISABLE=1', 'claude', '--resume', 'sess-12345'],
      cwd: '/real/api',
      key: 't-new',
      resume_spec: encodeResumeSpec(spec),
    };

    it('with no session is session.create with the harness argv, its stored spec and its directory', async () => {
      const d = daemon([]);
      const manager = new RemoteMuxTerminalManager(d.connection, '/workspace');
      await expect(manager.createWindow('t-new', '/typed/api', spec)).resolves.toEqual({ id: 't-new' });
      expect(d.calls('window.new')).toEqual([]);
      expect(d.calls('session.create')).toEqual([expected]);
    });

    it('with a session is a window.new of it, sent the same way', async () => {
      const d = daemon([shell]);
      const manager = new RemoteMuxTerminalManager(d.connection, '/workspace');
      await manager.createWindow('t-new', '/typed/api', spec);
      expect(d.calls('session.create')).toEqual([]);
      expect(d.calls('window.new')).toEqual([{ session_id: 'session-1', ...expected }]);
      // A split of it starts where the harness runs.
      await manager.open({ key: 't-new', cols: 80, rows: 24 });
      await manager.split('t-new', 't-split', 'horizontal');
      expect(d.calls('pane.split')).toEqual([expect.objectContaining({ cwd: '/real/api' })]);
      manager.close('t-new');
      manager.close('t-split');
    });

    it('a spec that names no usable directory or session creates nothing', async () => {
      const d = daemon([]);
      const manager = new RemoteMuxTerminalManager(d.connection, '/workspace');
      await expect(manager.createWindow('t-a', '/w', { ...spec, cwd: 'relative' })).rejects.toThrow(/absolute directory/);
      await expect(manager.createWindow('t-b', '/w', { ...spec, resume: 'bad id' })).rejects.toThrow(/invalid session id/);
      expect(d.creates()).toEqual([]);
    });
  });

  it('two creates at once on a project with no terminal make ONE session: the second is a window of the first', async () => {
    const d = daemon([]);
    const manager = new RemoteMuxTerminalManager(d.connection, '/workspace');
    await expect(Promise.all([manager.createWindow('t-a', '/work/api'), manager.createWindow('t-b', '/work/web')])).resolves.toEqual([
      { id: 't-a' },
      { id: 't-b' },
    ]);
    expect(d.calls('session.create')).toEqual([expect.objectContaining({ key: 't-a', cwd: '/work/api' })]);
    expect(d.calls('window.new')).toEqual([expect.objectContaining({ session_id: 'session-new-1', key: 't-b', cwd: '/work/web' })]);
  });

  it('a create that fails does not stop the one queued behind it', async () => {
    const d = daemon([]);
    const manager = new RemoteMuxTerminalManager(d.connection, '/workspace');
    const [bad, good] = await Promise.allSettled([manager.createWindow('run', '/work/api'), manager.createWindow('t-b', '/work/web')]);
    expect(bad.status).toBe('rejected');
    expect(good).toEqual({ status: 'fulfilled', value: { id: 't-b' } });
    d.request.mockRejectedValueOnce(new Error('daemon gone'));
    await expect(manager.createWindow('t-c', '/work/api')).rejects.toThrow('daemon gone');
    await expect(manager.createWindow('t-d', '/work/api')).resolves.toEqual({ id: 't-d' });
  });

  it("a terminal a view is opening as the project's first: the create waits for its session and joins it", async () => {
    const d = daemon([]);
    const manager = new RemoteMuxTerminalManager(d.connection, '/workspace');
    await Promise.all([manager.open({ key: 't-root', cols: 80, rows: 24 }), manager.createWindow('t-b', '/work/web')]);
    expect(d.calls('session.create')).toEqual([expect.objectContaining({ key: 't-root' })]);
    expect(d.calls('window.new')).toEqual([expect.objectContaining({ session_id: 'session-new-1', key: 't-b' })]);
  });

  it('an open that fails before it has a session does not hold a create back', async () => {
    const d = daemon([]);
    const manager = new RemoteMuxTerminalManager(d.connection, '/workspace');
    const [opened, created] = await Promise.allSettled([
      manager.open({ key: 't-gone', cols: 80, rows: 24, createIfMissing: false }),
      manager.createWindow('t-b', '/work/web'),
    ]);
    expect(opened.status).toBe('rejected');
    expect(created).toEqual({ status: 'fulfilled', value: { id: 't-b' } });
    expect(d.calls('session.create')).toEqual([expect.objectContaining({ key: 't-b' })]);
  });

  it("the Run panel's own session is never joined, also while it is being opened", async () => {
    const d = daemon([]);
    const manager = new RemoteMuxTerminalManager(d.connection, '/workspace');
    await Promise.all([manager.open({ key: 'run', kind: 'run', cols: 80, rows: 24 }), manager.createWindow('t-b', '/work/web')]);
    expect(d.calls('window.new')).toEqual([]);
    expect(d.calls('session.create').map((c) => c['key']).sort()).toEqual(['run', 't-b']);
  });

  it("never becomes a window of the Run panel's session or of an agent pane's", async () => {
    const d = daemon([run, agent], run);
    const manager = new RemoteMuxTerminalManager(d.connection, '/workspace');
    await manager.createWindow('t-new', '/work/api');
    expect(d.calls('window.new')).toEqual([]);
    expect(d.calls('session.create')).toHaveLength(1);
  });

  it('prefers a live terminal over the selected Run pane and over an exited one', async () => {
    const d = daemon([{ ...shell, exited: true }, second, run], run);
    const manager = new RemoteMuxTerminalManager(d.connection, '/workspace');
    await manager.createWindow('t-new', '/work/api');
    expect(d.calls('window.new')).toEqual([expect.objectContaining({ session_id: 'session-2' })]);
  });

  it('refuses a key that already names a pane, the Run key and an agent key, before anything is created', async () => {
    const d = daemon([shell]);
    const manager = new RemoteMuxTerminalManager(d.connection, '/workspace');
    await expect(manager.createWindow('t1', '/work/api')).rejects.toThrow(/already exists/);
    await expect(manager.createWindow('run', '/work/api')).rejects.toThrow(/cannot name a terminal window/);
    await expect(manager.createWindow('agent:a1', '/work/api')).rejects.toThrow(/cannot name a terminal window/);
    expect(d.creates()).toEqual([]);
  });

  it('refuses the same key a second time', async () => {
    const d = daemon([shell]);
    const manager = new RemoteMuxTerminalManager(d.connection, '/workspace');
    await manager.createWindow('t-new', '/work/api');
    await expect(manager.createWindow('t-new', '/work/api')).rejects.toThrow(/already exists/);
    expect(d.creates()).toHaveLength(1);
  });

  it('the view that mounts for the key attaches the pane and never creates it again', async () => {
    const d = daemon([shell]);
    const manager = new RemoteMuxTerminalManager(d.connection, '/workspace');
    await manager.createWindow('t-new', '/work/api');
    await expect(manager.open({ key: 't-new', cols: 80, rows: 24 })).resolves.toEqual({ id: 't-new' });
    expect(d.creates()).toHaveLength(1);
    expect(d.calls('session.attach')).toEqual([expect.objectContaining({ session_id: 'session-new-1' })]);
    expect(manager.has('t-new')).toBe(true);
    manager.close('t-new');
  });

  it('the pane is known from the create itself: an inventory that does not list it yet starts no second shell under its key', async () => {
    const d = daemon([shell], undefined, { staleInventory: true });
    const manager = new RemoteMuxTerminalManager(d.connection, '/workspace');
    await manager.createWindow('t-new', '/work/api');
    await expect(manager.open({ key: 't-new', cols: 80, rows: 24 })).resolves.toEqual({ id: 't-new' });
    expect(d.creates()).toHaveLength(1);
    expect(d.calls('session.attach')).toEqual([expect.objectContaining({ session_id: 'session-new-1' })]);
    manager.close('t-new');
  });

  it('a split of the created window starts in the window\'s own directory', async () => {
    const d = daemon([shell]);
    const manager = new RemoteMuxTerminalManager(d.connection, '/workspace');
    await manager.createWindow('t-new', '/work/api');
    await manager.open({ key: 't-new', cols: 80, rows: 24 });
    await manager.split('t-new', 't-split', 'right');
    expect(d.calls('pane.split')).toEqual([expect.objectContaining({ cwd: '/work/api', key: 't-split' })]);
    manager.close('t-new');
    manager.close('t-split');
  });
});
