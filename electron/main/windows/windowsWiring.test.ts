/**
 * Production wiring of windows on other hosts (P4.5): `createTerminalWindows` reads an attachment's connection from
 * the real session status and forgets what its listings said when its provider ends; `windows:forget-terminal`
 * answers the recorder's typed refusal at the IPC.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Channels } from '@shared/ipc/channels';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (e: unknown, req?: unknown) => unknown>(),
  statuses: new Map<string, string>(),
  evictions: [] as Array<(id: string) => void>,
}));

vi.mock('electron', () => ({
  app: { getPath: () => '/nonexistent' },
  ipcMain: { handle: (channel: string, fn: (e: unknown, req?: unknown) => unknown) => h.handlers.set(channel, fn) },
}));
vi.mock('../providers', () => ({
  sessionManager: {
    setScopeSpec: () => undefined,
    attachmentSpec: () => undefined,
    statusOf: (id: string) => (h.statuses.has(id) ? { state: h.statuses.get(id), since: '' } : undefined),
    onEviction: (fn: (id: string) => void) => {
      h.evictions.push(fn);
      return () => undefined;
    },
    homeLocationOf: () => ({ hostId: 'h-home', root: '/srv' }),
    get: () => undefined,
    attach: async () => 'x',
  },
}));
vi.mock('../providers/remote', () => ({ RemoteProvider: class {} }));
vi.mock('../store/sqlite', () => ({ getDb: () => ({}) }));
vi.mock('../config', () => ({ loadSettings: () => ({ terminalBackend: 'cockpit-mux' }), saveSettings: () => undefined }));
vi.mock('../agent', () => ({ consentScopeOf: () => ({}) }));
vi.mock('../agent/consent', () => ({ consentedRoot: async () => '/x', LOCAL_SCOPE: { resolve: async (d: string) => d } }));
vi.mock('../logger', () => ({ logger: { warn: () => undefined, info: () => undefined, error: () => undefined } }));

import { createTerminalWindows, registerWindowsCreateIpc } from './index';

const SCOPE = 'p1\0h-other';

beforeEach(() => {
  h.statuses.clear();
  h.evictions.length = 0;
});

describe('createTerminalWindows wiring', () => {
  it('reads an attachment\'s connection from its real session status', () => {
    const { recorder } = createTerminalWindows({ list: () => [] }, () => undefined);
    const deps = (recorder as unknown as { deps: { scopeConnected: (id: string) => boolean } }).deps;
    expect(deps.scopeConnected(SCOPE)).toBe(false);
    h.statuses.set(SCOPE, 'connected');
    expect(deps.scopeConnected(SCOPE)).toBe(true);
    h.statuses.set(SCOPE, 'connecting');
    expect(deps.scopeConnected(SCOPE)).toBe(false);
  });

  it('forgets an attachment\'s listings when its provider is evicted', () => {
    const { recorder } = createTerminalWindows({ list: () => [] }, () => undefined);
    const ended = vi.spyOn(recorder, 'scopeEnded');
    for (const fn of h.evictions) fn(SCOPE);
    expect(ended).toHaveBeenCalledWith(SCOPE);
  });
});

describe('windows:forget-terminal', () => {
  it('answers the recorder\'s typed refusal, and ok only for a marked record', async () => {
    const forget = vi.fn();
    registerWindowsCreateIpc({
      ...createTerminalWindows({ list: () => [] }, () => undefined).deps,
      recorder: { records: () => [], forget },
    });
    const call = (req: unknown) => h.handlers.get(Channels.windowsForgetTerminal)!({}, req);
    for (const reason of ['host-can-destroy', 'unknown', 'not-found'] as const) {
      forget.mockReturnValueOnce(reason);
      expect(call({ projectId: 'p1', windowId: 'w1' })).toEqual({ ok: false, reason });
    }
    forget.mockReturnValueOnce('closed');
    expect(call({ projectId: 'p1', windowId: 'w1' })).toEqual({ ok: true });
    expect(() => call({ projectId: 'p1' })).toThrow(/windowId/);
  });
});
