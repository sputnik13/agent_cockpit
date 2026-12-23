// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HarnessAdapter } from './host/adapter';

const adapters: Record<string, Partial<HarnessAdapter>> = {};
vi.mock('./host/adapters', () => ({ adapterFor: (h: string) => adapters[h] }));

const { listHarnessSessions, localSessionAction } = await import('./harnessInfo');

beforeEach(() => {
  for (const k of Object.keys(adapters)) delete adapters[k];
});

describe('local earlier-session actions', () => {
  it('names the actions a harness can take on its local sessions, by archived state, and none when it cannot', async () => {
    const sessionAction = vi.fn(async () => undefined);
    adapters.codex = {
      listSessions: async () => [
        { id: 'a', title: 'one', updatedAt: 1 },
        { id: 'b', title: 'two', updatedAt: 2, archived: true },
      ],
      sessionAction,
    };
    adapters.pi = { listSessions: async () => [{ id: 'c', title: 'three', updatedAt: 3 }] };
    expect((await listHarnessSessions('codex', '/r')).map((s) => [s.id, s.actions])).toEqual([
      ['a', ['archive', 'delete']],
      ['b', ['unarchive', 'delete']],
    ]);
    expect((await listHarnessSessions('pi', '/r'))[0]!.actions).toBeUndefined();
  });

  it('passes the archived view to the adapter and acts through it, refusing a harness that cannot', async () => {
    const listSessions = vi.fn(async () => []);
    const sessionAction = vi.fn(async () => undefined);
    adapters.codex = { listSessions, sessionAction };
    adapters.pi = {};
    await listHarnessSessions('codex', '/r', { archived: true });
    expect(listSessions).toHaveBeenCalledWith('/r', { archived: true });
    await localSessionAction('codex', '/r', 'T1', 'delete', true);
    expect(sessionAction).toHaveBeenCalledWith('/r', 'T1', 'delete', true);
    await expect(localSessionAction('pi', '/r', 'x', 'archive', false)).rejects.toThrow(/Pi sessions cannot be archived or deleted/);
  });
});
