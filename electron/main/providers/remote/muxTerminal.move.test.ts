// @vitest-environment node
/**
 * `RemoteMuxTerminalManager.moveWindow` (step 4, P4.6): the old project's manager lets the moved panes go without an
 * exit, never creates a shell under a moved key again (a remount would otherwise start a second shell with the same
 * key in the old project), attaches it again once its project lists it (moved back), and an older daemon's
 * "unknown mux operation" is the typed `MuxMoveUnsupportedError`.
 */
import { describe, expect, it, vi } from 'vitest';
import { MuxMoveUnsupportedError, RemoteMuxTerminalManager } from './muxTerminal';

const emptyTopology = { epoch: 'e', revision: 1, sessions: [] };

function daemon(opts: { unknown?: boolean } = {}) {
  /** What the project's `session.list` answers (its namespace). */
  const listed: Array<{ session_id: string; pane_id: string; key: string; exited: boolean }> = [];
  let created = 0;
  const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === 'session.list') return { sessions: listed };
    if (method === 'session.create') {
      created += 1;
      const id = `session-${10 + created}`;
      listed.push({ session_id: id, pane_id: `pane-${created}`, key: String(params?.['key']), exited: false });
      return { session_id: id, pane_id: `pane-${created}` };
    }
    if (method === 'session.attach') return { seed: new Uint8Array(), resume_sequence: 1 };
    if (method === 'pane.output') return { outputs: [] };
    if (method === 'window.move') {
      if (opts.unknown) throw new Error('unknown mux operation: window.move');
      const moved = listed.splice(0, listed.length).map((s) => s.session_id);
      return { window_id: params?.['window_id'], target_project_id: params?.['target_project_id'], moved_session_ids: moved, source: emptyTopology, target: emptyTopology };
    }
    return {};
  });
  const connection = { open: vi.fn(async () => {}), current: () => ({ request }), close: vi.fn(), onAttached: new Set<(epoch: number) => void>() };
  return { request, connection, listed, created: () => created };
}

describe('RemoteMuxTerminalManager.moveWindow', () => {
  it('lets the moved panes go without an exit and never creates their key again here', async () => {
    const d = daemon();
    const manager = new RemoteMuxTerminalManager(d.connection, '/workspace');
    await manager.open({ key: 'k-1', cols: 80, rows: 24 });
    const exits: unknown[] = [];
    manager.onExit('k-1', (e) => exits.push(e));
    const moved = await manager.moveWindow('w-2', 'p-b');
    expect(d.request).toHaveBeenCalledWith('window.move', { window_id: 'w-2', target_project_id: 'p-b', private_keys: ['run'] });
    expect(moved.movedKeys).toEqual(['k-1']);
    expect(manager.has('k-1')).toBe(false);
    expect(exits).toEqual([]);
    // A remount in the old project must not start a second shell with the same key.
    await expect(manager.open({ key: 'k-1', cols: 80, rows: 24 })).rejects.toThrow(/moved to another project/);
    expect(d.created()).toBe(1);
  });

  it('attaches the key again once this project lists it (the window moved back)', async () => {
    const d = daemon();
    const manager = new RemoteMuxTerminalManager(d.connection, '/workspace');
    await manager.open({ key: 'k-1', cols: 80, rows: 24 });
    await manager.moveWindow('w-2', 'p-b');
    d.listed.push({ session_id: 'session-11', pane_id: 'pane-1', key: 'k-1', exited: false });
    await expect(manager.open({ key: 'k-1', cols: 80, rows: 24 })).resolves.toEqual({ id: 'k-1' });
    expect(d.created()).toBe(1);
    expect(manager.has('k-1')).toBe(true);
  });

  it("an older daemon's unknown operation is the typed refusal; the panes stay", async () => {
    const d = daemon({ unknown: true });
    const manager = new RemoteMuxTerminalManager(d.connection, '/workspace');
    await manager.open({ key: 'k-1', cols: 80, rows: 24 });
    await expect(manager.moveWindow('w-2', 'p-b')).rejects.toBeInstanceOf(MuxMoveUnsupportedError);
    expect(manager.has('k-1')).toBe(true);
  });

  it('a moved key this manager only knew as detached (listed, never opened) is never created again either', async () => {
    const d = daemon();
    d.listed.push({ session_id: 'session-5', pane_id: 'pane-5', key: 'k-2', exited: false });
    const manager = new RemoteMuxTerminalManager(d.connection, '/workspace');
    await manager.open({ key: 'k-1', cols: 80, rows: 24 });
    const moved = await manager.moveWindow('w-2', 'p-b');
    expect([...moved.movedKeys].sort()).toEqual(['k-1', 'k-2']);
    await expect(manager.open({ key: 'k-2', cols: 80, rows: 24 })).rejects.toThrow(/moved to another project/);
    expect(d.created()).toBe(1);
  });

  it('a refused move resumes the polling it paused', async () => {
    const d = daemon({ unknown: true });
    const manager = new RemoteMuxTerminalManager(d.connection, '/workspace');
    await manager.open({ key: 'k-1', cols: 80, rows: 24 });
    const polls = (): number => d.request.mock.calls.filter(([m]) => m === 'pane.output').length;
    await vi.waitFor(() => expect(polls()).toBeGreaterThan(0));
    await expect(manager.moveWindow('w-2', 'p-b')).rejects.toBeInstanceOf(MuxMoveUnsupportedError);
    const after = polls();
    await vi.waitFor(() => expect(polls()).toBeGreaterThan(after + 1), { timeout: 2000 });
    manager.close('k-1');
  });
});
