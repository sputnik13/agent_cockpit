/**
 * The line transport of the ACP client: a view of the `agy acp` a helper broker runs. Unlike the Codex and Pi views,
 * a ring gap does NOT end this view: the broker's ACP proxy sends the session state again after a gap
 * (`_cockpit/session_state`), so the adapter resets what it shows, takes the state and reads the history once
 * (proposal "Sessions: resume, history, restore, one writer").
 *
 * - Ring frames carry their sequence number (the session state says up to which one it is current); direct lines
 *   (answers to this view's requests, the session state, a request raised while no prompt is open) carry none.
 * - `exit N`, a lost channel, a refused attach or this client dropped for not reading end the view: `onExit` says
 *   why, once. The session may still be alive in the helper; only an explicit stop ends it.
 * - `close()` only detaches.
 */
import type { BrokerAttach, BrokerClient } from '../broker';

export type AcpLine = { kind: 'frame'; seq: number; line: string } | { kind: 'direct'; line: string };

export interface AcpViewEnd {
  /** The binary exited (its exit code); false: the view was lost or closed. */
  exited: boolean;
  detail: string;
}

export interface AcpTransport {
  /** Resolves once attached; rejects when the attach is refused. */
  readonly attached: Promise<void>;
  write(line: string): void;
  onLine(handler: (line: AcpLine) => void): void;
  /** The broker dropped frames this view had not read; frames go on from `firstSeq`. */
  onGap(handler: (firstSeq: number) => void): void;
  onExit(handler: (why: AcpViewEnd) => void): void;
  close(): Promise<void>;
}

export function brokerAcpTransport(client: BrokerClient, id: string, from: number): AcpTransport {
  let attach: BrokerAttach | undefined;
  let ended: AcpViewEnd | null = null;
  let detached = false;
  const early: string[] = [];
  const lineHandlers: Array<(line: AcpLine) => void> = [];
  const gapHandlers: Array<(firstSeq: number) => void> = [];
  const exitHandlers: Array<(why: AcpViewEnd) => void> = [];
  const finish = (why: AcpViewEnd): void => {
    if (ended) return;
    ended = why;
    for (const h of exitHandlers) h(why);
  };
  const lose = (detail: string): void => {
    detached = true;
    attach?.close();
    finish({ exited: false, detail });
  };
  const live = (): boolean => !ended && !detached;
  const attached = client
    .attach(id, from, {
      onEvent: (e) => {
        if (e.type === 'frame') {
          if (live()) for (const h of lineHandlers) h({ kind: 'frame', seq: e.seq, line: e.line });
        } else if (e.type === 'direct') {
          if (live()) for (const h of lineHandlers) h({ kind: 'direct', line: e.line });
        } else if (e.type === 'gap') {
          if (live()) for (const h of gapHandlers) h(e.firstSeq);
        } else if (e.type === 'exit') finish({ exited: true, detail: `agy exited (${e.code})` });
        else if (e.type === 'input-full') lose('the broker dropped this client: its input was not being read');
      },
      onClose: (reason) => {
        if (!detached) lose(reason ?? 'the connection to the helper was lost');
        else finish({ exited: false, detail: 'detached from the helper' });
      },
    })
    .then((a) => {
      attach = a;
      if (detached) return a.close(); // nothing written before a detach is sent after it
      for (const l of early.splice(0)) a.send(l);
    })
    .catch((e: unknown) => {
      finish({ exited: false, detail: `could not attach to the helper: ${e instanceof Error ? e.message : String(e)}` });
      throw e;
    });
  attached.catch(() => undefined); // a caller that does not look still must not crash
  return {
    attached,
    write: (line) => {
      if (!live()) throw new Error('the Antigravity session is not attached');
      if (!attach) return void early.push(line);
      try {
        attach.send(line);
      } catch (e) {
        lose(e instanceof Error ? e.message : String(e));
        throw e;
      }
    },
    onLine: (h) => void lineHandlers.push(h),
    onGap: (h) => void gapHandlers.push(h),
    onExit: (h) => {
      if (ended) h(ended);
      else exitHandlers.push(h);
    },
    close: async () => {
      if (detached) return;
      detached = true;
      attach?.close();
      finish({ exited: false, detail: 'detached from the helper' });
    },
  };
}
