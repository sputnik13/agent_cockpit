import { describe, expect, it, vi } from 'vitest';
import type { TerminalBackend } from '@shared/settings';
import { applyTerminalBackendChange, type TerminalBackendChangeDeps } from './terminalBackendChange';

function deps(remote: string[]): TerminalBackendChangeDeps & {
  evicted: string[];
  closed: { projectId: string; kill: boolean }[];
} {
  const evicted: string[] = [];
  const closed: { projectId: string; kill: boolean }[] = [];
  return {
    evicted,
    closed,
    liveProjects: () => ['local-a', ...remote],
    remoteOf: (projectId) =>
      remote.includes(projectId)
        ? {
            closeTmuxControl: async ({ kill }) => {
              closed.push({ projectId, kill });
            },
          }
        : null,
    evictControl: (projectId) => evicted.push(projectId),
    log: vi.fn(),
  };
}

describe('applyTerminalBackendChange', () => {
  it('switching to Cockpit mux closes every project\'s control wiring and ends each remote control session', async () => {
    const d = deps(['remote-b', 'remote-c']);
    await applyTerminalBackendChange('control-mode', 'cockpit-mux', d);
    expect(d.evicted).toEqual(['local-a', 'remote-b', 'remote-c']);
    expect(d.closed).toEqual([
      { projectId: 'remote-b', kill: true },
      { projectId: 'remote-c', kill: true },
    ]);
  });

  it('leaving control mode for session per tab detaches without ending remote sessions', async () => {
    const d = deps(['remote-b']);
    await applyTerminalBackendChange('control-mode', 'session-per-tab', d);
    expect(d.closed).toEqual([{ projectId: 'remote-b', kill: false }]);
  });

  it.each<[TerminalBackend, TerminalBackend]>([
    ['cockpit-mux', 'cockpit-mux'],
    ['cockpit-mux', 'control-mode'],
    ['session-per-tab', 'control-mode'],
  ])('%s -> %s closes nothing', async (from, to) => {
    const d = deps(['remote-b']);
    await applyTerminalBackendChange(from, to, d);
    expect(d.evicted).toEqual([]);
    expect(d.closed).toEqual([]);
  });

  it('one remote failing does not stop the others', async () => {
    const d = deps(['remote-b', 'remote-c']);
    const failing = d.remoteOf;
    d.remoteOf = (pid) =>
      pid === 'remote-b' ? { closeTmuxControl: () => Promise.reject(new Error('link down')) } : failing(pid);
    await expect(applyTerminalBackendChange('control-mode', 'cockpit-mux', d)).resolves.toBeUndefined();
    expect(d.closed).toEqual([{ projectId: 'remote-c', kill: true }]);
  });

  it('a project whose wiring throws does not stop the others or reject the change', async () => {
    const d = deps(['remote-b', 'remote-c']);
    const evict = d.evictControl;
    d.evictControl = (pid) => {
      if (pid === 'local-a' || pid === 'remote-b') throw new Error('already disposed');
      evict(pid);
    };
    const remoteOf = d.remoteOf;
    d.remoteOf = (pid) => {
      if (pid === 'remote-c') throw new Error('provider gone');
      return remoteOf(pid);
    };
    await expect(applyTerminalBackendChange('control-mode', 'cockpit-mux', d)).resolves.toBeUndefined();
    // remote-b's remote close still ran after its wiring threw.
    expect(d.closed).toEqual([{ projectId: 'remote-b', kill: true }]);
    expect(d.evicted).toEqual(['remote-c']);
    expect(d.log).toHaveBeenCalledWith('warn', expect.stringContaining('local-a'));
  });
});
