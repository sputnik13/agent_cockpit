/**
 * The Logs window: one at a time, opened plain (the top-bar button, the
 * shortcut, Preferences) or already filtered ("Show in Logs").
 *
 * A filter must reach the window whether it is starting or already open. It is
 * kept as pending, which the window takes once when it starts (`take`), and also
 * sent to an open window directly. A window that receives the push takes the
 * pending copy too, so a later reload never re-applies an old filter. Opening
 * plain never changes the filters of a window that is already open.
 */
import { normalizeLogsFilter, type LogsFilter } from '@shared/logs';
import { Channels } from '@shared/ipc/channels';

export interface LogsWindowLike {
  isDestroyed(): boolean;
  focus(): void;
  close(): void;
  on(event: 'closed', listener: () => void): unknown;
  webContents: { send(channel: string, payload: unknown): void; isDestroyed(): boolean };
}

export interface LogsWindowController {
  open(filter?: unknown): void;
  take(): LogsFilter | null;
  close(): void;
}

export function createLogsWindowController(create: () => LogsWindowLike): LogsWindowController {
  let win: LogsWindowLike | null = null;
  let pending: LogsFilter | null = null;
  const alive = (w: LogsWindowLike | null): w is LogsWindowLike => !!w && !w.isDestroyed();
  return {
    open: (raw) => {
      const filter = normalizeLogsFilter(raw);
      if (alive(win)) {
        if (filter) {
          pending = filter;
          if (!win.webContents.isDestroyed()) win.webContents.send(Channels.evtLogsFilter, filter);
        }
        win.focus();
        return;
      }
      pending = filter;
      const created = create();
      win = created;
      created.on('closed', () => {
        if (win === created) win = null;
      });
    },
    take: () => {
      const filter = pending;
      pending = null;
      return filter;
    },
    close: () => {
      if (alive(win)) win.close();
    },
  };
}
