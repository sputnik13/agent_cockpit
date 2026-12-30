// @vitest-environment node
/**
 * A grok pane on the mux (T14, T17, T31): its start carries no other operand, it is marked in the topology, it never
 * takes broadcast input, and it is never resumed in place.
 */
import { describe, expect, it, vi } from 'vitest';
import { encodeResumeSpec } from '@shared/agent/terminalCommand';
import { RemoteMuxTerminalManager } from './muxTerminal';

const ID = '01a26c9d-ae60-71a3-9155-e81e6ededac8';
const EXE = '/opt/grok/bin/grok';
const GROK = { harness: 'grok' as const, cwd: '/proj', exe: EXE, newSessionId: ID };

function setup(harness: 'grok' | 'claude' = 'grok') {
  const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  const stored = encodeResumeSpec(harness === 'grok' ? GROK : { harness: 'claude', cwd: '/proj', newSessionId: ID });
  const request = vi.fn(async (method: string, params?: Record<string, unknown>): Promise<unknown> => {
    sent.push({ method, params: params ?? {} });
    if (method === 'session.create') return { session_id: 'session-root', pane_id: 'pane-root' };
    if (method === 'session.attach') return { seed: new Uint8Array(), resume_sequence: 1 };
    if (method === 'pane.output') return { outputs: [] };
    if (method === 'session.list') return { sessions: [] };
    if (method === 'session.topology') {
      const pane = { session_id: 'session-root', pane_id: 'pane-root', key: 'h1', exited: true, cols: 80, rows: 24, resume_spec: stored };
      return { revision: 1, sessions: [{ session_id: 'session-root', windows: [{ window_id: 'w1', panes: [pane] }] }] };
    }
    return {};
  });
  const connection = {
    open: vi.fn(async () => {}),
    current: () => ({ request }),
    close: vi.fn(),
    onAttached: new Set<(epoch: number) => void>(),
  } as unknown as ConstructorParameters<typeof RemoteMuxTerminalManager>[0];
  const manager = new RemoteMuxTerminalManager(connection, '/workspace', 'project-a', () => true);
  const of = (method: string) => sent.filter((s) => s.method === method).map((s) => s.params);
  return { manager, of };
}

describe('a grok pane', () => {
  it('starts exactly the executable with -s and the id, with no other variable (T17)', async () => {
    const { manager, of } = setup();
    await manager.open({ key: 'h1', cols: 80, rows: 24, harness: GROK });
    expect(of('session.create')[0]!.args).toEqual(['BYOBU_DISABLE=1', EXE, '-s', ID]);
    expect(of('session.create')[0]!.cwd).toBe('/proj');
  });

  it('is marked in the topology; another harness is not', async () => {
    const panes = async (harness: 'grok' | 'claude') => (await setup(harness).manager.listMuxTopology()).sessions[0]!.windows[0]!.panes[0]!;
    expect((await panes('grok')).vendor).toBe('grok');
    expect(await panes('claude')).not.toHaveProperty('vendor');
  });

  it('never has input broadcast turned on; it can be turned off (T14)', async () => {
    const { manager, of } = setup();
    await manager.open({ key: 'h1', cols: 80, rows: 24 });
    const before = of('broadcast.set').length + of('pane.broadcast').length;
    await expect(manager.setBroadcast('h1', true)).rejects.toThrow('grok terminal');
    expect(of('broadcast.set').length + of('pane.broadcast').length).toBe(before);
    await manager.setBroadcast('h1', false);
  });

  it('is never reported recovered or resumed in place (T31)', async () => {
    const { manager, of } = setup();
    await manager.open({ key: 'h1', cols: 80, rows: 24 });
    expect(await manager.harnessInfo('h1')).toMatchObject({ harness: 'grok', resume: ID, recovered: false });
    await expect(manager.resumeHarness('h1')).rejects.toThrow('cannot be resumed in place');
    expect(of('pane.respawn').filter((p) => p['command'])).toEqual([]);
  });
});
