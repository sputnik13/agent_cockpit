import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import type { BrokerAttach, BrokerClient } from '../broker';

/**
 * What the SDK sees as "the claude process": the SDK's own `SpawnedProcess` shape,
 * backed by a broker attach. The binary lives in the helper; this object is only a
 * view of it, so it can be dropped and made again (an app restart) without the session
 * noticing.
 *
 * - stdout carries each broker frame as one line; the SDK reads the same stream-json it
 *   would from a child.
 * - stdin lines go to the broker. The SDK ends stdin and later calls `kill()` when it
 *   closes: both only DETACH here. Stopping the session is `agent-stop`, by the caller.
 * - The binary's exit (`exit N`) ends stdout and emits 'exit'. A lost channel, a refused
 *   attach, or a desync (the broker dropped frames or the client) emits 'error' with the
 *   reason and then 'exit' with 1: the VIEW ended, the session may still be alive, and
 *   only the caller's explicit stop ends it.
 */
export interface BrokerProcess extends EventEmitter {
  stdin: Writable;
  stdout: PassThrough;
  readonly killed: boolean;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals): boolean;
  /** Resolves with the attach reply once attached; rejects when the attach is refused. */
  readonly attached: Promise<void>;
}

export function brokerProcess(client: BrokerClient, id: string, from: number): BrokerProcess {
  const proc = new EventEmitter() as BrokerProcess & { exitCode: number | null; killed: boolean };
  const stdout = new PassThrough();
  let attach: BrokerAttach | undefined;
  let detached = false;
  let finished = false;
  const early: string[] = []; // lines the SDK wrote before the attach resolved
  let partial = '';
  const decoder = new StringDecoder('utf8');

  /** The view ended for a reason that is not the binary's exit: say why, then end it. */
  const fail = (reason: Error): void => {
    if (finished) return;
    if (!detached && proc.listenerCount('error') > 0) proc.emit('error', reason);
    detached = true;
    attach?.close();
    finish(1);
  };
  const finish = (code: number): void => {
    if (finished) return;
    finished = true;
    proc.exitCode = code;
    stdout.end();
    proc.emit('exit', code, null);
  };
  const sendLine = (line: string): void => {
    if (attach) attach.send(line);
    else early.push(line);
  };
  const stdin = new Writable({
    write(chunk: Buffer, _enc, cb) {
      partial += decoder.write(chunk);
      let i: number;
      while ((i = partial.indexOf('\n')) >= 0) {
        const line = partial.slice(0, i);
        partial = partial.slice(i + 1);
        if (line) {
          try {
            sendLine(line);
          } catch (e) {
            return cb(e as Error);
          }
        }
      }
      cb();
    },
    final(cb) {
      detach(); // the SDK closing its input is a detach
      cb();
    },
  });
  stdin.on('error', () => undefined);
  const detach = (): void => {
    if (detached) return;
    detached = true;
    attach?.close();
  };

  proc.stdin = stdin;
  proc.stdout = stdout;
  proc.killed = false;
  proc.exitCode = null;
  (proc as { signalCode: NodeJS.Signals | null }).signalCode = null;
  proc.kill = () => {
    proc.killed = true;
    detach();
    return true;
  };
  (proc as { attached: Promise<void> }).attached = client
    .attach(id, from, {
      onEvent: (e) => {
        if (e.type === 'frame') stdout.write(`${e.line}\n`);
        else if (e.type === 'exit') finish(e.code);
        // Frames were dropped (a gap) or this client was (input-full): a request among them
        // would never be answered. End the view; a new attach makes the binary redeliver it.
        else if (e.type === 'gap') fail(new Error('the broker dropped output this client had not read'));
        else if (e.type === 'input-full') fail(new Error('the broker dropped this client: its input was not being read'));
        // direct lines carry nothing the SDK reads
      },
      onClose: (reason) => (detached ? finish(0) : fail(new Error(reason ?? 'the connection to the helper was lost'))),
    })
    .then((a) => {
      attach = a;
      for (const l of early.splice(0)) a.send(l);
      if (detached) a.close();
    })
    .catch((e: unknown) => {
      fail(e instanceof Error ? e : new Error(String(e)));
      throw e;
    });
  proc.attached.catch(() => undefined); // a caller that does not look still must not crash
  return proc;
}
