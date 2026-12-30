/**
 * What the cockpit's ACP client knows of the Agent Client Protocol (JSON-RPC 2.0, one message per line) and of the
 * helper broker's ACP proxy (docs/design/agent-pane-controls.md "The broker's ACP proxy"). What a harness may send
 * and answer is one row of {@link ACP_TABLES}, keyed by harness id and mirrored by `acpTables` in
 * `remote-helper/agent_acp.go`; a harness with no row may send nothing. `agentRequests` is enforced by the client's
 * answer site: a request of a method outside the row can be answered only with an error, never a result. Rows: agy
 * and grok.
 *
 * The proxy's own frames (`_cockpit/...`) are the frame contract P1 builds in `remote-helper/agent_acp.go`; their
 * names and fields are read from that package as it was being written, and an integration test over the real helper
 * (P3) confirms them.
 */

import { AGY_CONFIG_IDS } from '@shared/agent/agy';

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

/**
 * What one harness's client may send and answer, and the config ids `session/set_config_option` may name. Values
 * only: the rules that read them (`checkConfigParams`, the write site) are the same for every harness.
 */
export interface AcpHarnessTable {
  readonly requests: readonly string[];
  readonly notifications: readonly string[];
  readonly agentRequests: readonly string[];
  readonly configIds: readonly string[];
  /** How the client's refusals name the harness ("the Antigravity adapter ..."); absent: Antigravity. */
  readonly label?: string;
  /** The short name in a timeout ("agy did not answer ..."); absent: agy. */
  readonly short?: string;
  /**
   * Requests whose params are checked by key at the write site: exactly these keys, each a string. The helper
   * checks the same (`acpGrokExtensions` in `remote-helper/agent_acp_grok.go`).
   */
  readonly paramKeys?: Readonly<Record<string, readonly string[]>>;
  /**
   * `session/cancel` carries exactly `{sessionId, _meta: {cancelSubagents: boolean}}` (grok: a plain cancel also
   * cancels every running subagent unless `cancelSubagents` is false).
   */
  readonly cancelMeta?: boolean;
}

/** agy's row: exactly the lists above and `AGY_CONFIG_IDS`. */
const AGY_TABLE: AcpHarnessTable = {
  requests: ACP_CLIENT_REQUESTS,
  notifications: ACP_CLIENT_NOTIFICATIONS,
  agentRequests: ACP_AGENT_REQUESTS,
  configIds: AGY_CONFIG_IDS,
};

/**
 * grok's own extensions the adapter sends, with their exact params (all strings): the background list and stop
 * controls and Send now (proposal "Grok: methods and events"). The helper forwards the same and nothing else.
 */
export const GROK_EXTENSIONS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  '_x.ai/task/list': ['sessionId'],
  '_x.ai/subagent/list_running': ['sessionId'],
  '_x.ai/task/kill': ['sessionId', 'taskId'],
  '_x.ai/subagent/cancel': ['sessionId', 'subagentId'],
  '_x.ai/session/background_work/kill': ['sessionId'],
  '_x.ai/interject': ['sessionId', 'interjectionId', 'text'],
  '_x.ai/interject/withdraw': ['sessionId', 'interjectionId'],
});

/**
 * grok's row (`grok agent stdio`): the ACP methods agy's adapter sends plus {@link GROK_EXTENSIONS}; the model is the
 * only config id; grok's one agent request the adapter answers is a permission request (no forms: the cockpit offers
 * no elicitation capability, and grok's `fs/*` and `terminal/*` requests are never answered with a result).
 */
export const GROK_TABLE: AcpHarnessTable = Object.freeze({
  requests: Object.freeze([...ACP_CLIENT_REQUESTS, ...Object.keys(GROK_EXTENSIONS)]),
  notifications: ACP_CLIENT_NOTIFICATIONS,
  agentRequests: Object.freeze(['session/request_permission']),
  configIds: Object.freeze(['model']),
  label: 'grok',
  short: 'grok',
  paramKeys: GROK_EXTENSIONS,
  cancelMeta: true,
});

/** The row of a harness with no table: nothing is sent, nothing is answered (fail closed). */
export const ACP_NO_TABLE: AcpHarnessTable = { requests: [], notifications: [], agentRequests: [], configIds: [] };

/** One row per harness id, as the helper's `acpTables`. */
export const ACP_TABLES: Readonly<Record<string, AcpHarnessTable>> = Object.freeze({ agy: AGY_TABLE, grok: GROK_TABLE });

/** The table of a harness id, or {@link ACP_NO_TABLE}. */
export function acpTableFor(harness: string): AcpHarnessTable {
  return Object.prototype.hasOwnProperty.call(ACP_TABLES, harness) ? ACP_TABLES[harness]! : ACP_NO_TABLE;
}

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
   * directory on the session's host; absent from a helper that does not report it). grok's state adds `background`
   * (`tasks`: task ids, `subagents`: `{subagentId, childSessionId}`, `overflow`), `selfTurn` (a turn grok started is
   * running), `selfTurnsStopped` (such turns the proxy cancelled with no view attached since the last state line),
   * `dropped` (frames of a session the broker does not know, dropped) and `level` (`ask`, always); a pending entry of a
   * running subagent's request carries its `child` session id.
   */
  sessionState: '_cockpit/session_state',
  /**
   * grok only. Ring frame: grok started a turn by itself (a background task's result arriving while no prompt of the
   * cockpit is open): `sessionId`, `stopped` (true: no view was attached, so the proxy cancelled the turn at once).
   * The turn's own updates follow.
   */
  selfTurnStarted: '_cockpit/self_turn_started',
  /** grok only. Ring frame: that turn ended (`sessionId`). */
  selfTurnEnded: '_cockpit/self_turn_ended',
  /**
   * grok only. Ring frame: the background set after one of grok's live lists replaced it (the helper's own true-up
   * after every load): `sessionId`, `background` as the state line has it.
   */
  background: '_cockpit/background',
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
    /** The error's `data`, as the peer sent it (grok names a held session's holder there [P1]). Never logged. */
    readonly data?: unknown,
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
