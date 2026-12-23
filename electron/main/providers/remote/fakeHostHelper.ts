/**
 * Test double for a host's helper: a `HostHelperLauncher` (the `createLauncher`
 * seam of `HostConnectionManager`) that opens the helper's long-lived exec stream
 * on the host's transport, as the real launcher does, and puts a real
 * `HelperRpcClient` (real framing) on an in-memory helper. The stream ending (the
 * connection dropped, or the channel closed) ends the client. The in-memory helper
 * answers `callback.bind` with a socket and CLI per project, `callback.unbind`,
 * `watch.subscribe`/`watch.unsubscribe`, and anything else with `{}`; every request
 * is recorded. No network, no Go.
 */
import { PassThrough } from 'node:stream';
import type { RemoteHelperLauncherOptions, LaunchedHelper } from './helper';
import type { HostHelperLauncher } from './hostConnection';
import { FrameDecoder, HelperRpcClient, encodeFrame } from './rpcClient';
import type { RemoteTransport } from './transportTypes';

export interface FakeHostHelper {
  readonly launched: LaunchedHelper;
  /** Requests the client sent, in order. */
  readonly seen: Array<{ method: string; params: Record<string, unknown> }>;
  /** Push a helper event (e.g. a forwarded `callback`). */
  pushEvent(event: string, data: unknown): void;
  /** The helper process exits on its own (its stream ends). */
  exit(): void;
  /** Requests for one method. */
  calls(method: string): Array<Record<string, unknown>>;
}

export interface FakeHostHelperOptions {
  /** Answer `callback.bind` with nothing (the helper cannot serve a socket). */
  noCallback?: boolean;
  /** Runs when `callback.bind` arrives, before it is answered. */
  onBind?: (projectId: string) => void | Promise<void>;
  /** Fails `launch()` (after the stream opened) with this error. */
  failLaunch?: () => Error | null;
}

export function callbackSockFor(projectId: string): string {
  return `/run/user/1000/agent-cockpit/callback/host-${projectId}.sock`;
}
export const FAKE_CLI = '/home/deploy/.agent-cockpit/bin/linux-amd64/cockpit';

/** A launcher factory recording every helper it launched. */
export function fakeHelperLauncher(opts: FakeHostHelperOptions = {}): {
  createLauncher: (
    transport: RemoteTransport,
    options: RemoteHelperLauncherOptions,
  ) => HostHelperLauncher;
  helpers: FakeHostHelper[];
} {
  const helpers: FakeHostHelper[] = [];
  const createLauncher = (
    transport: RemoteTransport,
    options: RemoteHelperLauncherOptions,
  ): HostHelperLauncher => ({
    launch: async () => {
      const stream = await transport.execStream('./.agent-cockpit/helper-fake --rpc');
      const toClient = new PassThrough();
      const toServer = new PassThrough();
      const decoder = new FrameDecoder();
      const seen: FakeHostHelper['seen'] = [];
      const answer = (id: number, result: unknown): void => {
        if (!toClient.writableEnded) toClient.write(encodeFrame({ id, result, error: null }));
      };
      toServer.on('data', (chunk: Buffer) => {
        for (const msg of decoder.push(chunk)) {
          const req = msg as { id: number; method: string; params: Record<string, unknown> };
          seen.push({ method: req.method, params: req.params });
          if (req.method === 'callback.bind') {
            const projectId = String(req.params['projectId']);
            void Promise.resolve(opts.onBind?.(projectId)).then(() =>
              answer(
                req.id,
                opts.noCallback
                  ? {}
                  : { callbackSock: callbackSockFor(projectId), cliPath: FAKE_CLI },
              ),
            );
          } else if (req.method === 'callback.unbind') {
            answer(req.id, { unbound: true });
          } else {
            answer(req.id, {});
          }
        }
      });
      const end = (): void => {
        if (!toClient.writableEnded) toClient.end();
      };
      stream.stdout.once('end', end);
      stream.stdout.once('close', end);
      const client = new HelperRpcClient({ stdin: toServer, stdout: toClient });
      const launched: LaunchedHelper = {
        client,
        handshake: { protocolVersion: 2, pid: 4242 },
        channel: { close: () => stream.stdin.end() },
        remotePath: './.agent-cockpit/helper-fake',
        version: '0.0.0-test',
      };
      const helper: FakeHostHelper = {
        launched,
        seen,
        pushEvent: (event, data) => {
          if (!toClient.writableEnded) toClient.write(encodeFrame({ event, data }));
        },
        exit: () => stream.stdin.end(),
        calls: (method) => seen.filter((s) => s.method === method).map((s) => s.params),
      };
      helpers.push(helper);
      // Like the real launcher: the hook sees the client BEFORE the handshake.
      options.onClient?.(client);
      const failure = opts.failLaunch?.();
      if (failure) {
        stream.stdin.end();
        throw failure;
      }
      return launched;
    },
  });
  return { createLauncher, helpers };
}

/** A dev-environment launcher that does nothing (no cap, nothing probed). */
export function noopEnvLauncher(): {
  ensure: () => Promise<void>;
  wrapExec: (cmd: string) => string;
  wrapDaemonStart: (cmd: string) => string;
} {
  return {
    ensure: async () => undefined,
    wrapExec: (cmd) => cmd,
    wrapDaemonStart: (cmd) => cmd,
  };
}
