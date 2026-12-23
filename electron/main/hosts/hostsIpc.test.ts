/**
 * The hosts IPC: ids only from the renderer (validated), each call routed to the
 * service, and a service change pushed as `evt:hosts-changed`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Channels } from '@shared/ipc/channels';

const h = vi.hoisted(() => ({ handlers: new Map<string, (e: unknown, req?: unknown) => unknown>() }));
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: (e: unknown, req?: unknown) => unknown) => h.handlers.set(channel, fn) },
}));
vi.mock('../logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

import { registerHostsIpc } from './hostsIpc';
import { hostOfProject, resetHostIndexForTest } from './hostIndex';

const call = (channel: string, req?: unknown): unknown => h.handlers.get(channel)!({}, req);

describe('hosts IPC', () => {
  let changed: (() => void) | null;
  const service = {
    list: vi.fn(() => []),
    connect: vi.fn(async () => ({ projectIds: ['p'], failures: [{ projectId: 'p', message: 'no' }] })),
    disconnect: vi.fn(async () => ({ projectIds: [], failures: [] })),
    rename: vi.fn((hostId: string) => ({ hostId })),
    add: vi.fn(() => ({ hostId: 'h9', address: 'u@h:22' })),
    previewEdit: vi.fn(() => ({ token: 't' })),
    editAddress: vi.fn(async () => ({ host: { hostId: 'h1', address: 'u@h2:22' }, projectIds: ['p'], disconnected: [] })),
    remove: vi.fn(),
    onChanged: vi.fn((l: () => void) => {
      changed = l;
      return () => (changed = null);
    }),
  };
  const send = vi.fn();

  beforeEach(() => {
    h.handlers.clear();
    vi.clearAllMocks();
    changed = null;
    registerHostsIpc({ service: service as never, send });
  });

  it('routes each call to the service by host id', async () => {
    expect(call(Channels.hostsList)).toEqual({ hosts: [] });
    await expect(call(Channels.hostsConnect, { hostId: 'h1' })).resolves.toEqual({
      result: { projectIds: ['p'], failures: [{ projectId: 'p', message: 'no' }] },
    });
    expect(service.connect).toHaveBeenCalledWith('h1');
    await call(Channels.hostsDisconnect, { hostId: 'h1' });
    expect(service.disconnect).toHaveBeenCalledWith('h1');
    expect(call(Channels.hostsRename, { hostId: 'h1', name: 'n' })).toEqual({ host: { hostId: 'h1' } });
    expect(service.rename).toHaveBeenCalledWith('h1', 'n');
  });

  it('routes Add host, the edit preview and the confirmed edit with the token as sent', async () => {
    const address = { user: 'u', host: 'h2', port: 22 };
    expect(call(Channels.hostsAdd, { name: 'n', address })).toEqual({ host: { hostId: 'h9', address: 'u@h:22' } });
    expect(service.add).toHaveBeenCalledWith('n', address);
    expect(call(Channels.hostsPreviewEdit, { hostId: 'h1', address })).toEqual({ preview: { token: 't' } });
    expect(service.previewEdit).toHaveBeenCalledWith('h1', address);
    await expect(call(Channels.hostsEdit, { hostId: 'h1', address, confirm: 't' })).resolves.toMatchObject({
      result: { projectIds: ['p'] },
    });
    expect(service.editAddress).toHaveBeenCalledWith('h1', address, 't');
    // A missing confirmation is the service's to refuse: the IPC never invents one.
    await call(Channels.hostsEdit, { hostId: 'h1', address });
    expect(service.editAddress).toHaveBeenLastCalledWith('h1', address, undefined);
  });

  it('routes a removal with the confirmed address as sent; a refusal reaches the renderer', () => {
    expect(call(Channels.hostsRemove, { hostId: 'h1', address: 'u@h:22' })).toEqual({ hostId: 'h1' });
    expect(service.remove).toHaveBeenCalledWith('h1', 'u@h:22');
    // A missing address is the service's to refuse (it is the confirmation): the IPC never fills one in.
    call(Channels.hostsRemove, { hostId: 'h1' });
    expect(service.remove).toHaveBeenLastCalledWith('h1', undefined);
    service.remove.mockImplementationOnce(() => {
      throw new Error('a project uses this host');
    });
    expect(() => call(Channels.hostsRemove, { hostId: 'h1', address: 'u@h:22' })).toThrow(/a project uses this host/);
  });

  it('refuses a missing, empty, non-string or oversized host id before reaching the service', async () => {
    for (const req of [undefined, {}, { hostId: '' }, { hostId: 7 }, { hostId: 'x'.repeat(513) }]) {
      await expect(Promise.resolve().then(() => call(Channels.hostsConnect, req))).rejects.toThrow(/invalid hostId/);
      expect(() => call(Channels.hostsRename, req)).toThrow(/invalid hostId/);
      expect(() => call(Channels.hostsPreviewEdit, req)).toThrow(/invalid hostId/);
      await expect(Promise.resolve().then(() => call(Channels.hostsEdit, req))).rejects.toThrow(/invalid hostId/);
      expect(() => call(Channels.hostsRemove, req)).toThrow(/invalid hostId/);
    }
    expect(service.remove).not.toHaveBeenCalled();
    expect(service.previewEdit).not.toHaveBeenCalled();
    expect(service.editAddress).not.toHaveBeenCalled();
    expect(service.connect).not.toHaveBeenCalled();
    expect(service.rename).not.toHaveBeenCalled();
  });

  it('a listing teaches the host index which host each project is on (package 15), replacing the last', () => {
    resetHostIndexForTest();
    service.list.mockReturnValueOnce([{ hostId: 'h1', name: 'build', projectIds: ['p1', 'p2'] }] as never);
    call(Channels.hostsList);
    expect(hostOfProject('p2')).toEqual({ hostId: 'h1', name: 'build' });
    service.list.mockReturnValueOnce([{ hostId: 'h2', name: 'ci', projectIds: ['p1'] }] as never);
    call(Channels.hostsList);
    expect(hostOfProject('p1')).toEqual({ hostId: 'h2', name: 'ci' });
    expect(hostOfProject('p2')).toBeUndefined();
  });

  it('pushes evt:hosts-changed when the service changes, and stops when disposed', () => {
    changed!();
    expect(send).toHaveBeenCalledWith({ at: expect.any(String) });
    h.handlers.clear();
    const off = registerHostsIpc({ service: service as never, send });
    off();
    expect(changed).toBeNull();
  });
});
