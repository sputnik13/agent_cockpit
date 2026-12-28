import { describe, expect, it, vi } from 'vitest';
import { freshMuxTerminal, RemoteMuxTerminalManager } from './muxTerminal';

describe('freshMuxTerminal', () => {
  it('starts at sequence 1, open, with its own feature copy and empty handler sets', () => {
    const features = ['a'];
    const opening = Promise.resolve(true);
    const term = freshMuxTerminal({
      id: 'k',
      sessionId: 's',
      paneId: 'p',
      cwd: '/w',
      cols: 80,
      rows: 24,
      cellWidth: 0,
      cellHeight: 0,
      rendererFeatures: features,
      opening,
    });
    expect(term).toMatchObject({
      id: 'k',
      sessionId: 's',
      paneId: 'p',
      nextSequence: 1,
      closed: false,
      recovered: false,
      stolen: false,
      waitingForReconnect: false,
      finalizingExit: false,
      pollTimer: null,
      pollGeneration: 0,
      resizeGeneration: 0,
      opening,
    });
    expect(term.rendererFeatures).toEqual(['a']);
    expect(term.rendererFeatures).not.toBe(features);
    expect(term.dataHandlers.size + term.exitHandlers.size + term.buffered.length).toBe(0);
  });
});

describe('listed daemon sessions', () => {
  it('listSessions keeps terminal keys and drops agent panes and keyless ones', async () => {
    const request = vi.fn(async (method: string) => {
      if (method === 'session.list')
        return {
          sessions: [
            { session_id: 's1', pane_id: 'p1', key: 'term-1', exited: false },
            { session_id: 's2', pane_id: 'p2', key: 'agent-1', kind: 'agent', exited: false },
            { session_id: 's3', pane_id: 'p3', exited: false },
          ],
        };
      return {};
    });
    const connection = {
      open: vi.fn(async () => {}),
      current: () => ({ request }),
      close: vi.fn(),
      onAttached: new Set<(epoch: number) => void>(),
    };
    const manager = new RemoteMuxTerminalManager(connection, '/workspace');
    expect(await manager.listSessions()).toEqual(['term-1']);
  });
});
