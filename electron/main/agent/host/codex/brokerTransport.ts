import type { BrokerAttach, BrokerClient } from '../broker';
import type { CodexTransport } from './rpc';

/**
 * A {@link CodexTransport} that is a view of a `codex app-server` the helper broker runs
 * (H13). The process lives in the helper; this object only attaches to it, so it can be
 * dropped and made again (an app restart) without the session noticing.
 *
 * - Both kinds of line the broker sends reach `onLine`: frames (notifications, server
 *   requests) and direct lines (the answers to this client's own requests).
 * - `exit N`, a lost channel, a refused attach, or a desync (frames dropped, or this
 *   client dropped) end the VIEW: `onExit` says why and every request in flight fails.
 *   The session may still be alive; only the caller's explicit stop (agent-stop) ends it.
 * - `close()` only detaches.
 */
export interface BrokerCodexTransport extends CodexTransport {
  /** Resolves once attached; rejects when the attach is refused. */
  readonly attached: Promise<void>;
}

export function brokerCodexTransport(client: BrokerClient, id: string, from: number): BrokerCodexTransport {
  let attach: BrokerAttach | undefined;
  let exit: string | null = null;
  let detached = false;
  const early: string[] = []; // lines written before the attach resolved
  const lineHandlers: Array<(line: string) => void> = [];
  const exitHandlers: Array<(detail: string) => void> = [];

  const finish = (detail: string): void => {
    if (exit !== null) return;
    exit = detail;
    for (const h of exitHandlers) h(detail);
  };
  /** The view ended for a reason that is not the binary's exit. */
  const lose = (detail: string): void => {
    detached = true;
    attach?.close();
    finish(detail);
  };

  const attached = client
    .attach(id, from, {
      onEvent: (e) => {
        if (e.type === 'frame' || e.type === 'direct') {
          if (exit === null && !detached) for (const h of lineHandlers) h(e.line);
        }
        else if (e.type === 'exit') finish(`codex app-server exited (${e.code})`);
        else if (e.type === 'gap') lose('the broker dropped output this client had not read');
        else if (e.type === 'input-full') lose('the broker dropped this client: its input was not being read');
      },
      onClose: (reason) => {
        if (!detached) lose(reason ?? 'the connection to the helper was lost');
        else finish('detached from the helper');
      },
    })
    .then((a) => {
      attach = a;
      if (detached) return a.close(); // nothing written before a detach is sent after it
      for (const l of early.splice(0)) a.send(l);
    })
    .catch((e: unknown) => {
      finish(`could not attach to the helper: ${e instanceof Error ? e.message : String(e)}`);
      throw e;
    });
  attached.catch(() => undefined); // a caller that does not look still must not crash

  return {
    attached,
    write: (line) => {
      if (exit !== null || detached) return;
      if (!attach) return void early.push(line);
      try {
        attach.send(line);
      } catch (e) {
        lose(e instanceof Error ? e.message : String(e));
      }
    },
    onLine: (h) => void lineHandlers.push(h),
    onExit: (h) => {
      if (exit !== null) h(exit);
      else exitHandlers.push(h);
    },
    close: async () => {
      if (detached) return;
      detached = true;
      attach?.close();
      finish('detached from the helper');
    },
  };
}
