/**
 * The remote half of the callback reply path (requirement 8 of
 * docs/requirements/terminal-callback-socket.md).
 *
 * One helper serves every remote project of its host (step 3 of
 * docs/ARCHITECTURE.md "Terminal Callback Socket"): each project binds its own socket on it
 * (`callback.bind`), and the helper forwards every request that passes its own
 * socket-level and allowlist checks as a `callback` event naming the project whose
 * socket it arrived on. This demultiplexer, one per helper client and registered
 * BEFORE the handshake, turns each such event into the SAME decision the local
 * listener makes (`CallbackBroker.handle`: bounds, rate limit, connection status,
 * then `dispatched` replied before the path is classified asynchronously) for THAT
 * project, and answers with the `callback.reply` RPC, which the helper relays to the
 * waiting CLI.
 *
 * Addressing is explicit by construction: the project is the one the helper names,
 * and only a project registered on this demultiplexer (its socket bound on this
 * helper by this app) is answered through; any other is refused `not-connected`,
 * never routed to whichever project is ambiently active. Callback traffic never
 * feeds a ConnectionMachine; the broker's `handle` only READS the session's status.
 */
import { errorReply, type CallbackReply } from '@shared/callback/protocol';
import { logger } from '../logger';

const LOG_CONTEXT = 'callback';

/** The slice of `HelperRpcClient` the bridge needs (a fake in tests). */
export interface RemoteCallbackClient {
  onEvent(event: string, handler: (data: unknown) => void): () => void;
  callbackReply(connId: number, reply: CallbackReply): Promise<unknown>;
}

/** The broker's decision function for a request that arrived on one project's socket. */
export type RemoteCallbackHandler = (request: unknown) => CallbackReply;

/** One helper client's callback demultiplexer. */
export interface RemoteCallbackDemux {
  /**
   * Answer `projectId`'s forwarded requests with `handle` until the returned
   * function is called (idempotent). Register BEFORE asking the helper to bind the
   * project's socket: the helper serves it before it answers the bind. A second
   * registration for the same project replaces the first.
   */
  register(projectId: string, handle: RemoteCallbackHandler): () => void;
  /** Whether `projectId` is answered through this helper right now. */
  has(projectId: string): boolean;
  /** Stop answering anything (the helper is retired). Idempotent. */
  stop(): void;
}

interface ForwardedRequest {
  connId: number;
  projectId: string | null;
  request: unknown;
}

/** The helper's correlation id is a positive integer; anything else is not ours to answer. */
function parseForwarded(data: unknown): ForwardedRequest | null {
  if (typeof data !== 'object' || data === null) return null;
  const { connId, projectId, request } = data as { connId?: unknown; projectId?: unknown; request?: unknown };
  if (typeof connId !== 'number' || !Number.isSafeInteger(connId) || connId < 1) return null;
  return { connId, projectId: typeof projectId === 'string' && projectId !== '' ? projectId : null, request };
}

/** The request's own id when it has a usable one, so a refusal correlates for the CLI. */
function requestId(request: unknown): number {
  const id = (request as { id?: unknown } | null)?.id;
  return typeof id === 'number' && Number.isSafeInteger(id) ? id : 0;
}

/**
 * Start demultiplexing `client`'s forwarded callback requests by project. Call it
 * with the client BEFORE its handshake (the launcher's `onClient` hook).
 */
export function demuxRemoteCallbacks(client: RemoteCallbackClient): RemoteCallbackDemux {
  const handlers = new Map<string, RemoteCallbackHandler>();
  let stopped = false;
  const reply = (projectId: string, connId: number, answer: CallbackReply): void => {
    client.callbackReply(connId, answer).catch((err: unknown) => {
      // The stream is gone or the helper rejected the reply; the CLI is (or will be)
      // answered by the helper's own timeout / shutdown path.
      logger.warn(
        `callback reply not delivered project=${projectId} connId=${connId} detail=${JSON.stringify(
          err instanceof Error ? err.message : String(err),
        )}`,
        LOG_CONTEXT,
      );
    });
  };
  const off = client.onEvent('callback', (data) => {
    if (stopped) return;
    const forwarded = parseForwarded(data);
    if (!forwarded) {
      logger.warn('callback event dropped reason=malformed detail="no usable connId"', LOG_CONTEXT);
      return;
    }
    const { connId, projectId, request } = forwarded;
    const handle = projectId === null ? undefined : handlers.get(projectId);
    if (!handle || projectId === null) {
      // A socket this app did not bind on this helper (or an event that names no
      // project): never answered through another project.
      logger.warn(
        `callback request refused project=${projectId ?? '(none)'} connId=${connId} reason=not-bound`,
        LOG_CONTEXT,
      );
      reply(projectId ?? '(none)', connId, errorReply(requestId(request), 'not-connected', 'project is not connected'));
      return;
    }
    let answer: CallbackReply;
    try {
      answer = handle(request);
    } catch (err) {
      logger.error(
        `callback request failed project=${projectId}: ${err instanceof Error ? err.message : String(err)}`,
        LOG_CONTEXT,
      );
      answer = errorReply(0, 'internal', 'internal error');
    }
    reply(projectId, connId, answer);
  });
  return {
    register(projectId, handle) {
      handlers.set(projectId, handle);
      return () => {
        if (handlers.get(projectId) === handle) handlers.delete(projectId);
      };
    },
    has: (projectId) => !stopped && handlers.has(projectId),
    stop() {
      if (stopped) return;
      stopped = true;
      handlers.clear();
      off();
    },
  };
}
