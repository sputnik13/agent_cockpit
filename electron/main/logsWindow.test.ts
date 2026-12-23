import { describe, expect, it, vi } from 'vitest';
import { Channels } from '@shared/ipc/channels';
import { createLogsWindowController, type LogsWindowLike } from './logsWindow';

function fakeWindow() {
  let closed: (() => void) | null = null;
  let destroyed = false;
  const w = {
    isDestroyed: () => destroyed,
    focus: vi.fn(),
    close: vi.fn(() => {
      destroyed = true;
      closed?.();
    }),
    on: (_event: 'closed', listener: () => void) => {
      closed = listener;
    },
    webContents: { send: vi.fn(), isDestroyed: () => destroyed },
  };
  return w satisfies LogsWindowLike;
}

describe('createLogsWindowController', () => {
  it('a new window takes the filter it was opened with, once', () => {
    const w = fakeWindow();
    const c = createLogsWindowController(() => w);
    c.open({ levels: ['error'], project: { id: 'p1', name: 'api' } });
    expect(c.take()).toEqual({ levels: ['error'], project: { id: 'p1', name: 'api' } });
    expect(c.take()).toBeNull();
  });

  it('an open window gets the filter pushed and is focused, not created again', () => {
    const w = fakeWindow();
    const create = vi.fn(() => w);
    const c = createLogsWindowController(create);
    c.open();
    c.open({ sources: ['terminal'] });
    expect(create).toHaveBeenCalledTimes(1);
    expect(w.focus).toHaveBeenCalled();
    expect(w.webContents.send).toHaveBeenCalledWith(Channels.evtLogsFilter, { sources: ['terminal'] });
  });

  it('opening plain does not change the filters of an open window', () => {
    const w = fakeWindow();
    const c = createLogsWindowController(() => w);
    c.open({ levels: ['error'] });
    c.take();
    c.open();
    expect(w.webContents.send).not.toHaveBeenCalled();
    expect(c.take()).toBeNull();
  });

  it('opening plain after a closed filtered window starts unfiltered', () => {
    const first = fakeWindow();
    const second = fakeWindow();
    const create = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
    const c = createLogsWindowController(create);
    c.open({ levels: ['error'] });
    c.close();
    c.open();
    expect(create).toHaveBeenCalledTimes(2);
    expect(c.take()).toBeNull();
  });

  it('ignores a filter that names nothing usable', () => {
    const c = createLogsWindowController(() => fakeWindow());
    c.open({ levels: ['loud'] });
    expect(c.take()).toBeNull();
  });
});
