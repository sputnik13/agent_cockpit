/**
 * Main creates a terminal window and answers with it (./createTerminal.ts): the order that keeps a local pane's
 * callback variables, where the folder is kept, what the answer carries on the project folder's host and on
 * another one, and that neither a failed listing nor a failed recent-folder write fails a create that happened.
 */
import { describe, expect, it, vi } from 'vitest';
import { terminalScopeId } from '@shared/hostProject/scope';
import type { MuxTopologySnapshot } from '@shared/providers/types';
import type { TerminalWindowInfo } from '@shared/windows';
import { newTerminalKey, terminalCreator, type CreateTerminalDeps } from './createTerminal';

const HOME = 'p1';
const AWAY = terminalScopeId('p1', 'host-2', 'local');
const SNAPSHOT = { sessions: [] } as unknown as MuxTopologySnapshot;

function setup(over: Partial<CreateTerminalDeps> = {}, kind: 'local' | 'remote' = 'local') {
  const order: string[] = [];
  const provider = {
    kind,
    projectId: 'p1',
    createMuxWindow: vi.fn(async (id: string, _cwd: string) => {
      order.push('create');
      return { id };
    }),
    listMuxTopology: vi.fn(async () => {
      order.push('list');
      return SNAPSHOT;
    }),
  };
  const records: TerminalWindowInfo[] = [];
  const deps: CreateTerminalDeps = {
    provider: vi.fn(() => provider) as unknown as CreateTerminalDeps['provider'],
    callbackReady: vi.fn(async () => {
      await Promise.resolve();
      order.push('callback-ready');
    }),
    recorder: {
      created: vi.fn(() => void order.push('recorded')),
      listed: vi.fn(() => {
        records.push({
          id: 'w-9',
          projectId: 'p1',
          kind: 'terminal',
          hostId: 'host-2',
          directory: '/srv/app',
          backendRef: 't-new',
          title: null,
          scopeId: AWAY,
        });
      }),
    },
    windowsOf: vi.fn(() => records),
    homeHostOf: vi.fn(() => 'local'),
    folderUsed: vi.fn(() => void order.push('folder-used')),
    newKey: () => 't-new',
    warn: vi.fn(),
    ...over,
  };
  return { deps, provider, order, create: terminalCreator(deps) };
}

describe('main creates a terminal window', () => {
  it('creates it in the folder under a key of its own and answers with that key', async () => {
    const s = setup();
    await expect(s.create(HOME, '/work/api')).resolves.toEqual({ terminalId: 't-new' });
    expect(s.deps.provider).toHaveBeenCalledWith(HOME);
    expect(s.provider.createMuxWindow).toHaveBeenCalledWith('t-new', '/work/api');
  });

  it('hands a harness spec to the provider with the window', async () => {
    const s = setup();
    const spec = { harness: 'codex' as const, cwd: '/work/api' };
    await s.create(HOME, '/work/api', spec);
    expect(s.provider.createMuxWindow).toHaveBeenCalledWith('t-new', '/work/api', spec);
  });

  it('checks the effective profile after waiting for callbacks and before making a harness terminal', async () => {
    let named = false;
    const s = setup({
      callbackReady: async () => { named = true; },
      assertOrdinaryHarnessLaunch: () => { if (named) throw new Error('named default'); },
    });
    await expect(s.create(HOME, '/work/api', { harness: 'codex', cwd: '/work/api' })).rejects.toThrow('named default');
    expect(s.provider.createMuxWindow).not.toHaveBeenCalled();
    await expect(s.create(HOME, '/work/api')).resolves.toMatchObject({ terminalId: 't-new' });
  });

  it("waits for a local project's callback socket before the pane exists", async () => {
    const s = setup();
    await s.create(HOME, '/work/api');
    expect(s.deps.callbackReady).toHaveBeenCalledWith('p1');
    expect(s.order.indexOf('callback-ready')).toBeGreaterThanOrEqual(0);
    expect(s.order.indexOf('callback-ready')).toBeLessThan(s.order.indexOf('create'));
  });

  it('never waits for a callback socket on a remote session', async () => {
    const s = setup({}, 'remote');
    await s.create(HOME, '/work/api');
    expect(s.deps.callbackReady).not.toHaveBeenCalled();
  });

  it("keeps the folder by pane key and makes it a recent folder of the project folder's host", async () => {
    const s = setup({ homeHostOf: vi.fn(() => 'host-1') });
    await s.create(HOME, '/work/api');
    expect(s.deps.recorder.created).toHaveBeenCalledWith(HOME, 't-new', '/work/api');
    expect(s.deps.folderUsed).toHaveBeenCalledWith('host-1', '/work/api');
    // The project folder's host has no window record: nothing is listed for one.
    expect(s.provider.listMuxTopology).not.toHaveBeenCalled();
    expect(s.deps.recorder.listed).not.toHaveBeenCalled();
  });

  it('on another host lists once and answers with the window record', async () => {
    const s = setup({}, 'remote');
    const answer = await s.create(AWAY, '/srv/app');
    expect(s.provider.listMuxTopology).toHaveBeenCalledTimes(1);
    expect(s.deps.recorder.listed).toHaveBeenCalledWith(AWAY, SNAPSHOT);
    expect(answer).toEqual({ terminalId: 't-new', window: expect.objectContaining({ id: 'w-9', backendRef: 't-new', scopeId: AWAY }) });
    expect(s.deps.folderUsed).toHaveBeenCalledWith('host-2', '/srv/app');
    expect(s.order).toEqual(['create', 'recorded', 'list', 'folder-used']);
  });

  it('answers without a record when the listing fails: the window stays', async () => {
    const s = setup({}, 'remote');
    s.provider.listMuxTopology.mockRejectedValueOnce(new Error('channel closed'));
    await expect(s.create(AWAY, '/srv/app')).resolves.toEqual({ terminalId: 't-new' });
    expect(s.deps.warn).toHaveBeenCalledWith(expect.stringContaining('channel closed'));
    expect(s.deps.folderUsed).toHaveBeenCalledWith('host-2', '/srv/app');
  });

  it('never answers with a record of another window or scope', async () => {
    const other: TerminalWindowInfo = {
      id: 'w-1',
      projectId: 'p1',
      kind: 'terminal',
      hostId: 'host-2',
      directory: '/srv/app',
      backendRef: 't-old',
      title: null,
      scopeId: AWAY,
    };
    const s = setup({ windowsOf: () => [other, { ...other, id: 'w-2', backendRef: 't-new', scopeId: 'p1\0host-3' }], recorder: { created: vi.fn(), listed: vi.fn() } }, 'remote');
    await expect(s.create(AWAY, '/srv/app')).resolves.toEqual({ terminalId: 't-new' });
  });

  it('notes no recent folder for a Claude, Codex or Pi window on a remote host, and notes a grok one', async () => {
    for (const [scope, kind, noted] of [
      [HOME, 'local', ['claude', 'codex', 'pi', 'grok']],
      [HOME, 'remote', ['grok']],
      [AWAY, 'local', ['grok']],
      [AWAY, 'remote', ['grok']],
    ] as const) {
      for (const harness of ['claude', 'codex', 'pi', 'grok'] as const) {
        const s = setup({}, kind);
        await s.create(scope, '/work/api', { harness, cwd: '/work/api' });
        expect(s.deps.folderUsed, `${harness} ${kind} ${JSON.stringify(scope)}`).toHaveBeenCalledTimes(
          (noted as readonly string[]).includes(harness) ? 1 : 0,
        );
      }
    }
  });

  it('a recent folder that cannot be saved never fails the create', async () => {
    const s = setup({
      folderUsed: vi.fn(() => {
        throw new Error('database is locked');
      }),
    });
    await expect(s.create(HOME, '/work/api')).resolves.toEqual({ terminalId: 't-new' });
    expect(s.deps.warn).toHaveBeenCalledWith(expect.stringContaining('database is locked'));
  });

  it('records nothing and saves no folder when the host refused the window', async () => {
    const s = setup();
    s.provider.createMuxWindow.mockRejectedValueOnce(new Error('no such directory'));
    await expect(s.create(HOME, '/work/gone')).rejects.toThrow('no such directory');
    expect(s.deps.recorder.created).not.toHaveBeenCalled();
    expect(s.deps.folderUsed).not.toHaveBeenCalled();
  });

  it('refuses when the scope has no live provider, before anything is created', async () => {
    const s = setup({ provider: () => undefined });
    await expect(s.create(HOME, '/work/api')).rejects.toThrow('no longer connected');
    expect(s.deps.callbackReady).not.toHaveBeenCalled();
    expect(s.deps.recorder.created).not.toHaveBeenCalled();
  });

  it('a new key has the shape every terminal key has and is not handed out twice', () => {
    const keys = new Set(Array.from({ length: 50 }, newTerminalKey));
    for (const k of keys) expect(k).toMatch(/^t\d+$/);
    expect(keys.size).toBeGreaterThan(1);
  });
});
