/**
 * What the cockpit's ACP client knows of the Agent Client Protocol (JSON-RPC 2.0, one message per line) and of the
 * helper broker's ACP proxy (docs/proposals/_active_agy-harness.md "The broker's ACP proxy"). Written for agy alone,
 * not offered as a general "any ACP agent" client.
 *
 * The proxy's own frames (`_cockpit/...`) are the frame contract P1 builds in `remote-helper/agent_acp.go`; their
 * names and fields are read from that package as it was being written, and an integration test over the real helper
 * (P3) confirms them.
 */

export type JsonRpcId = string | number;

/** One parsed line: a request (method and id), a notification (method), or an answer (id with result or error). */
export interface AcpMessage {
  jsonrpc?: string;
  id?: JsonRpcId | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown } | null;
}

/**
 * The only requests the adapter sends (proposal "Adapter: methods and events"); everything else is refused in
 * {@link AcpClient} before it is written. The helper's proxy forwards the same list and nothing else (AT33), so
 * "never sent" holds against a bug on either side. `session/set_config_option` (wave A1, rank 29) only for the config
 * ids of `AGY_CONFIG_IDS` (`model`, `thought_level`; never `mode`), checked at the client's write site and again by
 * the helper. Never: `authenticate`, `logout`, `session/resume`, `session/fork`, `session/close`, `session/list`,
 * `session/set_model` (the config option is the one path), any `fs/*` or `terminal/*`. Wave A3 deliberately keeps
 * `session/list` and `session/fork` out of this list and out of the proxy's: the earlier-sessions list and a Fork are
 * sent only by the helper's own short `agy acp` (`acpOneShot` in remote-helper/agent_agy_oneshot.go: `initialize`,
 * `session/list`, `session/fork`), never on a session's own connection.
 */
export const ACP_CLIENT_REQUESTS = ['initialize', 'session/new', 'session/load', 'session/prompt', 'session/set_mode', 'session/set_config_option'] as const;
export type AcpClientRequest = (typeof ACP_CLIENT_REQUESTS)[number];

/** The only notification the adapter sends. */
export const ACP_CLIENT_NOTIFICATIONS = ['session/cancel'] as const;
export type AcpClientNotification = (typeof ACP_CLIENT_NOTIFICATIONS)[number];

/** The requests agy makes of a client that the adapter answers; any other is answered "method not found". */
export const ACP_AGENT_REQUESTS = ['session/request_permission', 'elicitation/create'] as const;

/** The proxy's frames: methods the cockpit owns, which agy never sends (the proxy drops a line from agy that uses one). */
export const COCKPIT_PREFIX = '_cockpit/';
export const COCKPIT = {
  /** Ring frame: a `session/prompt` was forwarded (`sessionId`, `attach`, `id`, `prompt` or `truncated`). */
  promptStarted: '_cockpit/prompt_started',
  /** Ring frame: the answer to a `session/prompt` (`sessionId`, `attach`, `id`, `stopReason` or `error`). */
  promptEnded: '_cockpit/prompt_ended',
  /** Ring frame: a `session/load` was forwarded (`sessionId`, `attach`, `id`). The replay follows. */
  loadStarted: '_cockpit/load_started',
  /** Ring frame: agy answered a `session/load` with an error, or exited during it (`sessionId`, `attach`, `id`, `error`). */
  loadFailed: '_cockpit/load_failed',
  /** Ring frame: the answer to `session/new` or `session/load` (`sessionId`, `method`, `models`, `modes`, `configOptions`). */
  sessionReady: '_cockpit/session_ready',
  /** Ring frame: a view's answer to agy's request raised during a prompt was forwarded (`id`: agy's id, `attach`: who answered). */
  requestAnswered: '_cockpit/request_answered',
  /**
   * Direct line, on every attach before the ring replay and again after every gap: `attach` (this view's number),
   * `asOf` (the ring position it is current at), `sessionId`, `prompts` (the open ones), `loadInFlight`,
   * `newInFlight`, `ready` (the last session-ready payload or null), `pending` (agy's requests raised during a prompt
   * and still waiting: `id` agy's own, `method`, `seq`; absent from an older helper), and `dataDir` (agy's data
   * directory on the session's host; absent from a helper that does not report it).
   */
  sessionState: '_cockpit/session_state',
} as const;

/**
 * Error codes. agy's own: -32000 "Authentication required" on `session/new` or `session/load` [P]; -32002 "not found"
 * on `session/load` of a conversation agy no longer has [D]. The helper's (never agy's numbers): -32010 refused while
 * a prompt is open or a load is in flight, -32011 the broker holds another session or directory, -32012 a client
 * capability the cockpit never offers, -32013 the helper could not carry it.
 */
export const ACP_ERR = {
  methodNotFound: -32601,
  invalidParams: -32602,
  authRequired: -32000,
  notFound: -32002,
  helperBusy: -32010,
  helperSession: -32011,
  helperCapability: -32012,
  helperCarry: -32013,
} as const;

/** A JSON-RPC error answer, as an Error carrying its code. Its message is the peer's text: shown, never logged raw. */
export class AcpError extends Error {
  constructor(
    readonly code: number | undefined,
    message: string,
  ) {
    super(message);
    this.name = 'AcpError';
  }
}

const NAME_RE = /^[A-Za-z0-9_./-]{1,64}$/;

/**
 * A harness-controlled name (an update kind, a request method) as it may reach a log: at most 64 characters from
 * `[A-Za-z0-9_./-]`, anything else is "other" (proposal "What the cockpit stores and logs", AT32).
 */
export function boundedName(name: unknown): string {
  return typeof name === 'string' && NAME_RE.test(name) ? name : 'other';
}
