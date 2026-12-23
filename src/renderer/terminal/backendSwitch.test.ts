import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  settings: { terminalBackend: 'control-mode', terminalRenderer: 'dom' } as Record<string, string>,
  activeId: 'p1' as string | null,
  set: vi.fn(async (patch: Record<string, string>) => {
    Object.assign(h.settings, patch);
    return true;
  }),
  teardown: vi.fn(),
  acquire: vi.fn(),
}));

vi.mock('../settings', () => ({
  useSettingsStore: { getState: () => ({ settings: h.settings, set: h.set }) },
}));
vi.mock('../providerClient', () => ({
  agentCockpit: {},
  useProjectsStore: { getState: () => ({ activeId: h.activeId }) },
}));
vi.mock('../tmux/controlSession', () => ({
  acquireControlSession: h.acquire,
  teardownControlSession: h.teardown,
  controlBridgeReady: () => true,
}));
vi.mock('../tmux/controlPaneRegistry', () => ({ invalidateCellSize: () => undefined }));
vi.mock('../tmux/tmuxStore', () => ({ useTmuxStore: { getState: () => ({ reset: () => undefined }) } }));
vi.mock('./terminalsStore', () => ({ useTerminalsStore: { getState: () => ({ resetAll: () => undefined }) } }));
vi.mock('./muxTopologyStore', () => ({ useMuxTopologyStore: { getState: () => ({ resetAll: () => undefined }) } }));
vi.mock('./terminalRegistry', () => ({ disposeAll: () => undefined }));

import { switchTerminalRenderer } from './backendSwitch';

beforeEach(() => {
  h.settings.terminalBackend = 'control-mode';
  h.settings.terminalRenderer = 'dom';
  h.activeId = 'p1';
  h.set.mockClear();
  h.teardown.mockClear();
  h.acquire.mockClear();
});

describe('switchTerminalRenderer', () => {
  it('under tmux control mode rebuilds the active project\'s control session on the new renderer', async () => {
    await switchTerminalRenderer('wterm');
    expect(h.set).toHaveBeenCalledWith({ terminalRenderer: 'wterm' });
    expect(h.teardown).toHaveBeenCalledWith('p1');
    expect(h.acquire).toHaveBeenCalledWith('p1');
  });

  it.each(['cockpit-mux', 'session-per-tab'])(
    'under %s only saves the renderer and never touches a tmux control session',
    async (backend) => {
      h.settings.terminalBackend = backend;
      await switchTerminalRenderer('wterm');
      expect(h.set).toHaveBeenCalledWith({ terminalRenderer: 'wterm' });
      expect(h.teardown).not.toHaveBeenCalled();
      expect(h.acquire).not.toHaveBeenCalled();
    },
  );
});
