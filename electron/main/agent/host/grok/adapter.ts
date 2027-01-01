/**
 * Grok Build (`grok agent stdio`) as a native harness (docs/proposals/_active_grok-harness.md). grok runs as the child
 * of the helper's broker on the session's host, behind the broker's ACP proxy with grok's row of the tables
 * (`acpGrokTable` in `remote-helper/agent_acp_grok.go`, `GROK_TABLE` in `../acp/protocol.ts`). This adapter is a view
 * of it, as the agy adapter is: it attaches, takes the proxy's state, opens or loads the session, and maps grok's
 * updates, its `_x.ai/` frames and its requests onto the pane's events. Registered in `../adapters.ts`.
 *
 * The rules it holds (each with a test that fails when the rule is broken):
 *
 * - **Ask is the process's.** grok was started with `GROK_AUTO_PERMISSION_MODE=false` by the helper (`grokEnv`), so it
 *   asks before it acts [P1]. The adapter sends no `_meta` on `session/new` or `session/load` (no Auto, OQ4), offers
 *   no other approval level, and refuses a level change (a restart main does, P4). grok reports no approval level.
 * - **Approvals by the option rule** (`grokOptionScope`): a card offers and answers only an option of kind
 *   `allow_once` or `reject_once`, and `allow-edits-session` by its exact id; every other option is neither offered nor
 *   answered, and a request with none of them is cancelled. The helper refuses any other answer too. A rejection that
 *   ends the turn `cancelled` reads as the user's denial, never as an error or an Interrupt.
 * - **Un-asked actions end the session** (GT39, OQ18's default): at Ask, a tool call this view saw start live, whose
 *   `_meta["x.ai/tool"].read_only` is not `true` (or is missing), that ran (completed, or failed after it ran) with no
 *   `session/request_permission` for it (or completed after it was denied) ends the session with a notice naming
 *   grok's own rules, since the cockpit cannot tell a held rule from a skipped prompt. Not watched: `search_tool` and
 *   `spawn_subagent` (they act through calls that ask), grok's read of its own output (`get_command_or_subagent_output`,
 *   only when every frame of the call has its exact shape: `isOwnReadFrame`), and a file change after
 *   `allow-edits-session` (this view's answer, or the helper's `editsSession`). A child session's update that grok marks
 *   `_meta.isReplay` is history, never judged, whenever it arrives (`childHistory`).
 * - **Interrupt** sends `session/cancel` with `_meta.cancelSubagents: false` from every route; background rows stay as
 *   grok reports them. Stop this subagent and Stop this task send `_x.ai/subagent/cancel` and `_x.ai/task/kill`; a row
 *   ends only on grok's report. Stop all (only with a non-empty set) sends `session/cancel` with `cancelSubagents:
 *   true`, then `_x.ai/session/background_work/kill`; ending the session does the same first. After a turn that ended
 *   interrupted, the rows of work still running are published again (the view marks running rows with the turn), and
 *   so are the steps still running of each subagent that runs on.
 * - **Turns grok starts itself** (`_cockpit/self_turn_started`/`ended`) run as turns: the host is not idle, a message
 *   waits, Interrupt cancels them. One the proxy cancelled with no view attached is told by a notice.
 * - **grok's own reminders** (a live `user_message_chunk`) are notices, never a user turn; the user's own text comes
 *   from the proxy's prompt frames. In a load's replay a hidden or reminder chunk is not a user turn either.
 * - **Child sessions** (a running subagent's): their updates nest under the subagent's row, their requests are cards
 *   on it, and Interrupt leaves them waiting; frames of a session neither bound nor a known child are dropped.
 * - **Typed configuration commands** (`GROK_REFUSED_COMMANDS`) are refused here, never listed in the `/` list.
 * - **One writer**: a load grok refuses as held by another process (-32600 `held_by_other_process`) fails the start
 *   naming the holder; it is never retried and never read as a gone session.
 * - **Send now** is `_x.ai/interject` with a fresh id, only while a turn runs; withdraw is `_x.ai/interject/withdraw`.
 *   The messages grok has not settled are published (`send-now`); one leaves on `steer_settled` or on a `not_pending`
 *   answer, never on `_x.ai/session/interjection`.
 * - **Model**: grok's `model` config option, offered only with more than one listed model, never an unlisted id; the
 *   pick is kept by session id and set again after this view's own load. No effort or thinking control (2.0.31 has none).
 * - **Rate limit** (-32003, or the `rate_limit` stop reason): a notice naming grok's limit; the turn ends; nothing is
 *   retried.
 *
 * Nothing grok sends is logged: not an answer, not an update, not the cached `initialize` answer (which names the
 * host and directory). Unknown update kinds and method names are counted by a bounded name.
 */
import { randomUUID } from 'node:crypto';
import {
  clipAgentText,
  type AgentCommand,
  type AgentEvent,
  type AgentPlanStatus,
  type AgentRequestKind,
  type AgentSetting,
  type AgentSetup,
  type ApprovalChoice,
  type HarnessAvailability,
  type HarnessCapabilities,
  type HarnessId,
  type MentionSearch,
} from '@shared/agent/types';
import { isAgentImageType, type AgentImage, type AgentImageRef } from '@shared/agent/images';
import { checkMentionFiles, isMentionPath } from '@shared/agent/mention';
import {
  GROK_HARNESS,
  GROK_LEVEL_LABELS,
  GROK_LEVEL_SETTING,
  GROK_MIN_VERSION,
  GROK_MODE_LABELS,
  GROK_MODE_SETTING,
  GROK_PROTOCOL_VERSION,
  GROK_EDITS_SESSION_OPTION,
  grokOptionScope,
  grokRefusedCommand,
  grokRefusedCommandText,
  grokVersionAtLeast,
  isGrokConversationMode,
  isGrokSessionId,
  type GrokConversationMode,
} from '@shared/agent/grok';
import type { Emit, HarnessAdapter, StartOptions } from '../adapter';
import { isNoSuchBroker, type BrokerClient } from '../broker';
import { DropCounter } from '../bounded';
import { shortReason } from '../historyFailure';
import { searchMentionFiles } from '../fileMention';
import { AcpClient } from '../acp/client';
import { ACP_ERR, AcpError, acpTableFor, boundedName, COCKPIT, type JsonRpcId } from '../acp/protocol';
import { brokerAcpTransport, type AcpTransport, type AcpViewEnd } from '../acp/transport';
import { AgyMapper, commandLine, diffText, mergeTool, obj, plainLine, replayRow, str, visibleText, type AgyRecord, type AgyTool } from '../agy/mapper';
import { configOf, type ConfigSelect } from '../agy/controls';
import { memoryAgyChoices, type AgyChoiceStore } from '../agy/choices';
import { GrokBackground } from './background';
import { acpKindOf, grokCommandsOf, heldBy, isGrokReminder, isOwnReadFrame, rateLimitText, toolClassOf, watchesTool, type GrokToolClass } from './policy';

/** grok's harness id. */
export const GROK_HARNESS_ID: HarnessId = GROK_HARNESS;

export const GROK_SIGN_IN_MESSAGE = 'grok is not signed in on this host: run `grok` in a terminal there to sign in, then start the session again';
export const GROK_TRUST_MESSAGE =
  "grok asks for this folder to be trusted. The cockpit does not trust folders for grok: run grok in this folder in a terminal to decide, then start the session again";
const PROFILE_TRUST_MESSAGE =
  "Open Grok Build on this host with this window's profile home and working directory. Review and approve its folder trust prompt, then reload this window.";
const PROFILE_SIGN_IN_MESSAGE =
  'Grok Build needs sign-in for this profile. Open New agent, select this host and profile, and sign in there before reloading this window.';
export const GROK_SESSION_GONE = 'grok-session-gone';
export const GROK_SESSION_GONE_MESSAGE = `${GROK_SESSION_GONE}: grok no longer has this conversation on this host`;
export const GROK_NO_STATE_MESSAGE = 'the helper did not report the grok session state';
export const GROK_INVALID_SESSION = 'the helper reported a session id the cockpit does not accept';
export const GROK_LEVEL_RESTART = 'the approval level is set when grok starts: a change restarts grok on this session (not offered yet)';
export const GROK_NO_TURN_TO_STEER = 'no turn is running: the message is sent as the next turn';
export const GROK_STEER_HELD = 'grok is not ready for Send now: wait until the turn shows running, then try again';
export const GROK_IMAGES_NOT_ANNOUNCED = 'grok does not take images in this session';
export const GROK_NOTHING_TO_STOP = 'no background work is running';
export const GROK_NOT_WAITING = 'that message is not waiting to be read';
export const GROK_ALREADY_READ = 'grok already read that message';
export const GROK_NOT_WITHDRAWN = 'grok did not withdraw the message';
export const GROK_HISTORY_GAP = 'Part of this conversation was missed; it is read again from grok once the turn ends';

export const heldText = (holder: string): string =>
  `this grok conversation is open in another grok process on this host (${plainLine(holder, 60) || 'another grok process'}): close it there, then start the session again`;

export const rateLimitNotice = (detail: string): string =>
  `grok's usage limit was reached${detail ? `: ${plainLine(detail, 200)}` : ''}. The turn ended; nothing is retried by itself.`;

export const unaskedNotice = (what: string, named: string): string =>
  `grok ran ${what} (${named}) without asking, at Ask. A rule in grok's own settings on this host (a folder rule kept from an earlier "always" answer, ` +
  "an administrator's requirements, or Claude allow rules grok imports) may have allowed it, and the cockpit cannot tell such a rule from a skipped " +
  'prompt, so the session was stopped. Check grok\'s permission rules on this host before starting it again.';

const UNSUPPORTED = [
  'approve or deny always (an "always" option grok sends is not offered: grok keeps it in its own settings)',
  'Auto, always approve and skip permissions (grok asks before it acts)',
  "grok's configuration commands (/always-approve, /hooks-*, /auto-review)",
  'fork, rewind, compact, archive and delete of earlier sessions (not yet)',
  'effort and thinking levels (grok offers none)',
];

const START_STATE_TIMEOUT_MS = 15_000;
const LOAD_TIMEOUT_MS = 120_000;
const READY_WAIT_MS = 120_000;
const SETTLE_WAIT_MS = 2000;
const GAP_LOADS_MAX = 2;
const MENTION_LINKS_MAX = 20;
const OFFERED_FILES_MAX = 2000;

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

interface SessionState {
  attach: number;
  asOf: number;
  sessionId: string;
  invalidSession: boolean;
  prompts: { attach: number; id: JsonRpcId }[];
  pending: Map<string, string> | null;
  loadInFlight: boolean;
  newInFlight: boolean;
  ready: AgyRecord | null;
  background: unknown;
  selfTurn: boolean;
  selfTurnsStopped: number;
  editsSession: boolean;
}

function parseState(v: unknown): SessionState | null {
  const p = obj(v);
  if (!p || typeof p['attach'] !== 'number' || typeof p['asOf'] !== 'number') return null;
  const prompts: SessionState['prompts'] = [];
  for (const raw of Array.isArray(p['prompts']) ? p['prompts'] : []) {
    const r = obj(raw);
    const id = r?.['id'];
    if (r && typeof r['attach'] === 'number' && (typeof id === 'string' || typeof id === 'number')) prompts.push({ attach: r['attach'], id });
  }
  let pending: Map<string, string> | null = null;
  if (Array.isArray(p['pending'])) {
    pending = new Map();
    for (const raw of p['pending']) {
      const r = obj(raw);
      const id = r?.['id'];
      if (typeof id === 'string' || typeof id === 'number') pending.set(JSON.stringify(id), str(r!['child']) ?? '');
    }
  }
  const sid = str(p['sessionId']) ?? '';
  return {
    attach: p['attach'],
    asOf: p['asOf'],
    sessionId: isGrokSessionId(sid) ? sid : '',
    invalidSession: sid !== '' && !isGrokSessionId(sid),
    prompts,
    pending,
    loadInFlight: p['loadInFlight'] === true,
    newInFlight: p['newInFlight'] === true,
    ready: obj(p['ready']),
    background: p['background'],
    selfTurn: p['selfTurn'] === true,
    selfTurnsStopped: typeof p['selfTurnsStopped'] === 'number' ? p['selfTurnsStopped'] : 0,
    editsSession: p['editsSession'] === true,
  };
}

const promptKey = (attach: unknown, id: unknown): string => `${String(attach)} ${JSON.stringify(id)}`;

function promptOf(frame: AgyRecord): { text: string; images: AgentImageRef[] } {
  if (frame['truncated'] === true) return { text: '(a message too long to show)', images: [] };
  const texts: string[] = [];
  const images: AgentImageRef[] = [];
  for (const raw of Array.isArray(frame['prompt']) ? frame['prompt'] : []) {
    const b = obj(raw);
    if (b?.['type'] === 'text' && typeof b['text'] === 'string') texts.push(b['text']);
    else if (b?.['type'] === 'image' && images.length < 20) images.push(isAgentImageType(b['mimeType']) ? { mimeType: b['mimeType'] } : {});
  }
  return { text: texts.join('\n'), images };
}

function fileUri(cwd: string, path: string): string {
  const abs = `${cwd.replace(/\/+$/, '')}/${path}`;
  return `file://${abs.split('/').map(encodeURIComponent).join('/')}`;
}

function mentionWords(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?<!\S)@(?:"([^"\n]+)"|([^\s"]+))/g)) out.push(m[1] ?? m[2] ?? '');
  return out;
}

interface Card {
  rpcId: JsonRpcId;
  /** The tool call it asks about ({@link toolKey}: session and call id); '' when grok named none. */
  toolKey: string;
  /** The option ids the rule lets this card answer with, and the reject one, if any. */
  allowed: Map<string, 'once' | 'deny' | 'session'>;
  /** A running subagent's child session the request names: Interrupt leaves it waiting. */
  child: string | null;
}

export interface GrokAdapterOptions {
  debug?: (line: string) => void;
  /** grok's version as a probe reads it. Absent: the adapter never runs grok to ask (D4); the start reads `initialize`. */
  version?: () => Promise<string>;
  transport?: (client: BrokerClient, id: string, from: number) => AcpTransport;
  settleWaitMs?: number;
  stateTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** Where the model pick is kept by session id (default: in memory; P4 names the profile's file). */
  choices?: AgyChoiceStore;
}

/** A start that failed and must not stop the broker: it may hold another tab's session. */
class KeepBrokerError extends Error {}

/** A grok that cannot be used (its version or protocol): the one start failure that stops a reattached broker. */
class GrokRefusedError extends Error {}

/** One tool call of one session: the un-asked-action rule's key. */
const toolKey = (sessionId: string, toolCallId: string): string => `${sessionId}\u0000${toolCallId}`;

export class GrokAdapter implements HarnessAdapter {
  readonly harness: HarnessId = GROK_HARNESS_ID;
  private readonly debug: (line: string) => void;
  private readonly version: (() => Promise<string>) | undefined;
  private readonly makeTransport: (client: BrokerClient, id: string, from: number) => AcpTransport;
  private readonly settleWaitMs: number;
  private readonly stateTimeoutMs: number;
  private readonly requestTimeoutMs: number | undefined;
  private readonly dropped: DropCounter;
  private readonly choices: AgyChoiceStore;

  private emit: Emit = () => {};
  private broker: { client: BrokerClient; id: string } | null = null;
  private client: AcpClient | null = null;
  private mapper = new AgyMapper('');
  /** One mapper per running child session, its items nested under the subagent's row. */
  private readonly childMappers = new Map<string, AgyMapper>();
  private background = new GrokBackground('');
  private nonce = '';
  private cwd = '';
  private sessionId = '';
  private model: string | undefined;
  private started = false;
  private stopped = false;
  private ending: string | null = null;
  private gone = false;
  private exitDetail: string | null = null;

  private myAttach = -1;
  private asOf = -1;
  private stateLoadInFlight = false;
  private pendingIds: Map<string, string> | null = null;
  private firstState: { resolve: (s: SessionState) => void; reject: (e: Error) => void } | null = null;
  private readyWaiters: Array<(failed: string | null) => void> = [];
  private readySeen = false;
  private readonly prompts = new Set<string>();
  private readonly ownPrompts = new Set<string>();
  private readonly ownStarted = new Set<string>();
  /** A turn grok started by itself runs (the proxy's frames, or the state). */
  private selfTurn = false;
  private promptImages = false;
  private readonly offeredFiles = new Map<string, boolean>();
  private turnId: string | null = null;
  private turnN = 0;
  private turnOutcome: { outcome: 'interrupted' | 'failed'; error?: string } | null = null;
  /** The user asked for an Interrupt in this turn; a rejection in it otherwise reads as the user's denial. */
  private interruptAsked = false;
  /** The user denied a request in this turn. */
  private deniedInTurn = false;
  private settleWaiters: Array<() => void> = [];
  private awaitingState = false;
  private gapLoads = 0;
  private loadAfterGap = false;
  private ownLoading = false;
  private gapLoading = false;
  private replay: { rows: Map<string, AgyRecord[]>; lastKind: string; run: number; reflected: boolean } | null = null;

  private readonly cards = new Map<string, Card>();
  private readonly cardOf = new Map<string, string>();
  private cardN = 0;
  /**
   * The un-asked-action rule's bookkeeping, every set keyed by session AND tool call id ({@link toolKey}): a child
   * session numbers its calls on its own, so a parent's answer never covers a child's call of the same id.
   * `allowedTools`: calls an allow answer covers (this view's allow-once or allow-edits-session, or another view's
   * answer the proxy reported). An asked request is not an allow: one nobody answered, or one cancelled (by the rule,
   * Interrupt, Stop all or the proxy), is not.
   */
  private readonly allowedTools = new Set<string>();
  private readonly deniedTools = new Set<string>();
  private readonly seenStart = new Set<string>();
  private readonly ranTools = new Set<string>();
  private readonly toolClass = new Map<string, GrokToolClass | null>();
  /** Calls every frame of which so far had grok's own-read shape (`isOwnReadFrame`): grok's read of its own output. */
  private readonly ownReads = new Set<string>();
  /** Calls with a frame of another shape: never taken for grok's own read again. */
  private readonly otherShapes = new Set<string>();
  /** The user allowed edits for the session (`allow-edits-session`, here or in the helper's state). */
  private editsAllowed = false;
  private unasked = false;
  /** The first state line showed a session already open in the broker: this view did not launch it. */
  private reattached = false;
  /** The un-asked-action rule ended the session (it stops the broker itself). */
  private endedByRule = false;

  /** The conversation mode grok reports (never an approval level). */
  private mode: GrokConversationMode = 'default';
  private availableModes = new Set<string>();
  private modePicks = 0;
  private modelConfig: ConfigSelect | undefined;
  private configPicks = 0;
  private commands: AgentCommand[] = [];
  private commandsKey = '';
  private modelsKey = '';
  private settingsKey = '';
  private sessionName: string | null = null;
  /** This view's Send now ids, until grok settled or delivered them. */
  private readonly interjections = new Set<string>();
  /** This view's Send now messages grok has not settled (read or withdrawn), by interjection id: the text of each. */
  private readonly unread = new Map<string, string>();

  constructor(opts: GrokAdapterOptions = {}) {
    this.debug = opts.debug ?? (() => {});
    this.version = opts.version;
    this.makeTransport = opts.transport ?? brokerAcpTransport;
    this.settleWaitMs = opts.settleWaitMs ?? SETTLE_WAIT_MS;
    this.stateTimeoutMs = opts.stateTimeoutMs ?? START_STATE_TIMEOUT_MS;
    this.requestTimeoutMs = opts.requestTimeoutMs;
    this.dropped = new DropCounter(this.debug);
    this.choices = opts.choices ?? memoryAgyChoices();
  }

  async probe(): Promise<HarnessAvailability> {
    // grok's subcommands are not run to probe it (D4: `--help` once started model turns); its version is read from the
    // session's `initialize` answer, which the start checks.
    if (!this.version) return { available: true, reason: `grok's version (${GROK_MIN_VERSION} or newer) is checked when a session starts` };
    let version: string;
    try {
      version = await this.version();
    } catch {
      return { available: false, reason: 'grok was not found on this host' };
    }
    if (!grokVersionAtLeast(version)) return { available: false, ...(version ? { version } : {}), reason: `grok ${GROK_MIN_VERSION} or newer is required` };
    return { available: true, version };
  }

  capabilities(): HarnessCapabilities {
    return {
      approvals: true,
      interrupt: true,
      approveForSession: false,
      denyWithMessage: false,
      questions: false,
      steer: true,
      fork: false,
      resume: true,
      listSessions: false,
      readHistory: true,
      thinking: 'text',
      subagents: 'none',
      usage: { tokens: false, contextWindow: false, costUsd: false, rateLimits: false },
      commands: 'slash',
      mcpControl: false,
      images: this.promptImages,
      fileMentions: this.broker !== null,
      stopSubagent: true,
      stopBackground: true,
      withdrawSendNow: true,
    };
  }

  sessionGone(): boolean {
    return this.gone;
  }

  /** Every child session id (a subagent's own session) grok named to this view: never opened on its own (main's one-writer decision). */
  childSessions(): readonly string[] {
    return [...this.background.knownChildren().keys()];
  }

  refusesMessage(text: string): string | null {
    const c = grokRefusedCommand(text);
    return c ? grokRefusedCommandText(c) : null;
  }

  async start(opts: StartOptions, emit: Emit): Promise<void> {
    const broker = opts.broker;
    if (!broker) throw new Error('a grok session runs only under the helper');
    this.emit = emit;
    this.broker = { client: broker.client, id: broker.id };
    try {
      await this.startView(opts, broker);
    } catch (err) {
      // A view attaching to a broker whose session is already open (this view did not launch it) only detaches when it
      // fails before it started: grok and its background work run on for the next view. Only a grok this build cannot
      // use is stopped.
      const keep = err instanceof KeepBrokerError || (this.reattached && !(err instanceof GrokRefusedError) && !this.endedByRule);
      if (!this.stopped && !keep) {
        this.ending ||= errorText(err) || 'the session did not start';
        await broker.client.stop(broker.id).catch(() => undefined);
      }
      if (keep && this.reattached && !this.stopped) await this.stop().catch(() => undefined);
      throw err;
    }
  }

  private async startView(opts: StartOptions, broker: NonNullable<StartOptions['broker']>): Promise<void> {
    if (opts.resume) throw new Error('a grok session is named by its session id at launch, never resumed by `resume`');
    this.cwd = opts.cwd;
    this.nonce = randomUUID().slice(0, 8);
    this.mapper = new AgyMapper(`${this.nonce}.`);
    this.background = new GrokBackground(`${this.nonce}.`);
    const transport = this.makeTransport(broker.client, broker.id, broker.from);
    const state = new Promise<SessionState>((resolve, reject) => (this.firstState = { resolve, reject }));
    state.catch(() => undefined);
    const client = new AcpClient(
      transport,
      this.nonce,
      {
        notification: (method, params, seq) => this.notification(method, params, seq),
        request: (id, method, params, seq) => this.request(id, method, params, seq),
        record: (r) => this.record(r),
        gap: () => this.gap(),
        exit: (why) => this.viewEnded(why),
      },
      this.requestTimeoutMs,
      acpTableFor(GROK_HARNESS),
    );
    this.client = client;
    await transport.attached;
    const first = await this.withTimeout(state, this.stateTimeoutMs, GROK_NO_STATE_MESSAGE);
    this.reattached = first.ready !== null && isGrokSessionId(first.sessionId);
    // No file system, no terminal, no forms: grok keeps its tools to itself, and asks only by permission requests.
    const init = obj(await client.request('initialize', { protocolVersion: GROK_PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: 'agent-cockpit', title: 'Agent Cockpit', version: '1' } }));
    this.checkVersion(init);
    this.promptImages = obj(obj(init?.['agentCapabilities'])?.['promptCapabilities'])?.['image'] === true;
    const loaded = await this.openSession(broker.sessionId, first);
    this.publishSession();
    this.publishCommands(true);
    if (loaded) await this.reapplyModel();
    if (this.ending) throw new Error(this.ending);
    this.started = true;
    this.publishSettings();
    this.publishModels();
    this.syncTurn('ok');
  }

  /** grok sends no `agentInfo`: its version is `_meta.agentVersion` [P0]. Another protocol or an older grok refuses. */
  private checkVersion(init: AgyRecord | null): void {
    const protocol = init?.['protocolVersion'];
    const version = str(obj(init?.['_meta'])?.['agentVersion']) ?? '';
    if (protocol === GROK_PROTOCOL_VERSION && version.length <= 64 && grokVersionAtLeast(version)) return;
    throw new GrokRefusedError(
      `This grok cannot be used: it is version ${plainLine(version, 40) || 'unknown'} speaking ACP protocol version ${typeof protocol === 'number' ? protocol : 'unknown'}; ` +
        `the cockpit needs grok ${GROK_MIN_VERSION} or newer speaking protocol version ${GROK_PROTOCOL_VERSION}`,
    );
  }

  private async openSession(launched: string, state: SessionState): Promise<boolean> {
    if (state.invalidSession) throw new KeepBrokerError(GROK_INVALID_SESSION);
    if (state.ready && state.sessionId) {
      if (isGrokSessionId(launched) && launched !== state.sessionId) throw new KeepBrokerError('this helper broker holds another grok session');
      this.sessionId = state.sessionId;
      this.adoptReady(state.ready);
      return false;
    }
    if (state.newInFlight || state.loadInFlight) {
      let failed: string | null = null;
      if (!this.readySeen) failed = await this.withTimeout(new Promise<string | null>((resolve) => this.readyWaiters.push(resolve)), READY_WAIT_MS, 'grok did not open the session');
      if (failed !== null) throw new Error(`grok did not open the session: another window's load of it failed (${failed})`);
      if (!this.sessionId) throw new Error('grok did not open the session');
      return state.loadInFlight;
    }
    if (isGrokSessionId(launched)) {
      try {
        await this.load(launched);
      } catch (err) {
        if (err instanceof AcpError && err.code === ACP_ERR.notFound) this.gone = true;
        throw this.sessionError(err);
      }
      return true;
    }
    let r: AgyRecord | null;
    try {
      // No `_meta`: Ask is the process's environment (no `autoMode`, OQ4), and the helper refuses any other key.
      r = obj(await this.live().request('session/new', { cwd: this.cwd, mcpServers: [] }));
    } catch (err) {
      throw this.sessionError(err);
    }
    const id = str(r?.['sessionId']);
    if (!isGrokSessionId(id)) throw new Error('grok answered with a session id the cockpit does not accept');
    this.sessionId = id;
    if (r) this.adoptReady(r);
    return false;
  }

  private async load(sessionId: string): Promise<void> {
    this.sessionId = sessionId;
    this.ownLoading = true;
    try {
      await this.live().request('session/load', { sessionId, cwd: this.cwd, mcpServers: [] }, { timeoutMs: LOAD_TIMEOUT_MS });
    } finally {
      this.ownLoading = false;
      if (this.replay && !this.replay.reflected) this.flushReplay();
    }
  }

  /**
   * What a refused `session/new` or `session/load` means. A held session (another grok process has it) is never a
   * gone session and never retried; a trust request is the user's to answer in grok, never the cockpit's.
   *
   * None of these keeps the broker: the refusal answered THIS view's own open, so the broker's grok holds no session
   * (a view of a broker whose session is open never sends one), and `start` stops it. A broker left running would be
   * listed under the session id it was launched for and read as that session's holder by every later start.
   */
  private sessionError(err: unknown): Error {
    if (err instanceof AcpError) {
      const holder = heldBy(err.data);
      if (holder !== null) return new Error(heldText(holder));
      if (err.code === ACP_ERR.authRequired) return new Error(this.signInMessage());
      if (err.code === ACP_ERR.notFound) return new Error(GROK_SESSION_GONE_MESSAGE);
      if (/workspace trust required/i.test(err.message)) {
        return new Error(this.broker?.client.profileBound ? PROFILE_TRUST_MESSAGE : GROK_TRUST_MESSAGE);
      }
    }
    return new Error(`grok did not open the session: ${shortReason(errorText(err)) || 'no reason given'}`);
  }

  private signInMessage(): string {
    return this.broker?.client.profileBound ? PROFILE_SIGN_IN_MESSAGE : GROK_SIGN_IN_MESSAGE;
  }

  send(text: string, images?: AgentImage[]): void {
    if (this.ending) throw new Error(this.ending);
    const client = this.live();
    if (!this.started) throw new Error('the grok session is starting');
    if (this.replay?.reflected) this.flushReplay();
    if (this.busy()) throw new Error('a turn is running: the message is sent when it ends');
    const refused = this.refusesMessage(text);
    if (refused) throw new Error(refused);
    if (images?.length && !this.promptImages) throw new Error(GROK_IMAGES_NOT_ANNOUNCED);
    this.prompt(client, text, images);
    this.startTurn();
  }

  /**
   * Send now: `_x.ai/interject` with a fresh id, only while a turn runs (grok steers the running turn [P0]). Resolves
   * once grok queued it; withdraw with {@link withdraw} until grok delivered it.
   */
  async steer(text: string, images?: AgentImage[]): Promise<void> {
    if (this.ending) throw new Error(this.ending);
    const client = this.live();
    if (!this.started) throw new Error('the grok session is starting');
    const refused = this.refusesMessage(text);
    if (refused) throw new Error(refused);
    if (images?.length) throw new Error('Send now takes text only for grok');
    if (this.turnHeld()) throw new Error(GROK_STEER_HELD);
    if (this.prompts.size === 0 && !this.selfTurn) throw new Error(GROK_NO_TURN_TO_STEER);
    const interjectionId = randomUUID();
    this.interjections.add(interjectionId);
    // Before the request: grok's settle can arrive ahead of the answer's continuation.
    this.unread.set(interjectionId, text);
    try {
      const r = obj(obj(await client.request('_x.ai/interject', { sessionId: this.sessionId, interjectionId, text }))?.['result']);
      if (str(r?.['status']) !== 'queued') throw new Error('grok did not take the message');
    } catch (err) {
      this.interjections.delete(interjectionId);
      // Another message's settle or withdraw may have published this one while its answer was awaited.
      if (this.unread.delete(interjectionId)) this.publishUnread();
      throw new Error(`grok did not take the message: ${shortReason(errorText(err)) || 'no reason given'}`);
    }
    if (this.unread.has(interjectionId)) this.publishUnread();
  }

  /**
   * Withdraw a Send now grok has not delivered yet; it leaves the waiting list on grok's `steer_settled`, or on a
   * `not_pending` answer (grok delivered it already).
   */
  async withdraw(interjectionId: string): Promise<void> {
    if (!this.unread.has(interjectionId)) throw new Error(GROK_NOT_WAITING);
    const r = obj(obj(await this.live().request('_x.ai/interject/withdraw', { sessionId: this.sessionId, interjectionId }))?.['result']);
    const status = str(r?.['status']);
    if (status === 'withdrawing') return;
    if (status !== 'not_pending') throw new Error(GROK_NOT_WITHDRAWN);
    if (this.unread.delete(interjectionId)) this.publishUnread();
    throw new Error(GROK_ALREADY_READ);
  }

  private publishUnread(): void {
    this.emit({ type: 'send-now', items: [...this.unread].map(([id, text]) => ({ id, text: clipAgentText(text) })) });
  }

  private prompt(client: AcpClient, text: string, images?: AgentImage[]): void {
    const blocks: AgyRecord[] = (images ?? []).map((i) => ({ type: 'image', data: i.data, mimeType: i.mimeType }));
    if (text || blocks.length === 0) blocks.push({ type: 'text', text });
    for (const path of this.linkedFiles(text)) blocks.push({ type: 'resource_link', uri: fileUri(this.cwd, path), name: path });
    let id = '';
    const answer = client.request('session/prompt', { sessionId: this.sessionId, prompt: blocks }, {
      timeoutMs: null,
      onId: (i) => {
        id = i;
        this.ownPrompts.add(i);
      },
    });
    answer.then(
      (r: unknown) => this.ownAnswered(id, null, r),
      (err: unknown) => this.ownAnswered(id, err),
    );
  }

  private turnHeld(): boolean {
    for (const id of this.ownPrompts) if (!this.ownStarted.has(id)) return true;
    return this.gapLoading || this.awaitingState || this.modePicks > 0 || this.configPicks > 0 || (this.started && this.replay !== null && !this.replay.reflected);
  }

  private linkedFiles(text: string): string[] {
    const out: string[] = [];
    for (const path of mentionWords(text)) {
      if (out.length >= MENTION_LINKS_MAX) break;
      if (!isMentionPath(path) || this.offeredFiles.get(path) !== false || out.includes(path)) continue;
      out.push(path);
    }
    return out;
  }

  async searchFiles(query: string): Promise<MentionSearch> {
    const found = await searchMentionFiles(this.broker?.client, this.cwd, query);
    const files = checkMentionFiles(found.files);
    for (const f of files) {
      this.offeredFiles.delete(f.path);
      this.offeredFiles.set(f.path, f.dir);
      if (this.offeredFiles.size > OFFERED_FILES_MAX) this.offeredFiles.delete(this.offeredFiles.keys().next().value!);
    }
    return { files, truncated: found.truncated === true };
  }

  private ownAnswered(id: string, err: unknown, result?: unknown): void {
    const started = this.ownStarted.delete(id);
    this.ownPrompts.delete(id);
    if (this.stopped || this.ending) return;
    if (!started && err) {
      const limited = err instanceof AcpError ? rateLimitText(err.code, err.data) : null;
      const why = limited !== null ? rateLimitNotice(limited) : `grok did not take the message: ${shortReason(errorText(err))}`;
      if (limited !== null) this.notice('warn', 'rate-limit', why);
      else this.emit({ type: 'error', message: why });
      this.syncTurn('failed', why);
      return;
    }
    // grok's own record of why a cancelled turn ended: a rejection the user gave (another view's, too).
    if (obj(obj(result)?.['_meta'])?.['cancellationCategory'] === 'PermissionRejected') this.deniedInTurn = true;
    this.syncTurn('ok');
  }

  async setModel(model: string): Promise<void> {
    const offered = this.modelConfig;
    if (!offered || offered.options.length < 2) throw new Error('grok offers one model in this session');
    if (!offered.options.some((o) => o.value === model)) throw new Error('that model is not one grok offered');
    if (this.ending) throw new Error(this.ending);
    if (!this.started) throw new Error('the grok session is starting');
    this.configPicks += 1;
    try {
      await this.setConfig(model);
    } finally {
      this.configPicks -= 1;
      if (!this.stopped && !this.ending) this.syncTurn('ok');
    }
    if (this.sessionId) this.choices.set(this.sessionId, { model });
  }

  async rename(): Promise<void> {
    throw new Error('grok sessions do not support this');
  }

  async mcpAction(): Promise<void> {
    throw new Error('grok sessions do not support this');
  }

  /**
   * The conversation mode (Agent, Plan, Questions only): a plain `session/set_mode`, never a restart and never an
   * approval level. The approval level is the process's: a change is a restart (P4), refused here.
   */
  async setSetting(id: string, value: string): Promise<void> {
    if (id === GROK_LEVEL_SETTING) throw new Error(value === 'ask' ? 'the session already runs at Ask' : GROK_LEVEL_RESTART);
    if (id !== GROK_MODE_SETTING) throw new Error('that setting is not on offer');
    if (!isGrokConversationMode(value) || !this.availableModes.has(value)) throw new Error('that mode is not on offer for this session');
    if (this.ending) throw new Error(this.ending);
    if (!this.started) throw new Error('the grok session is starting');
    this.modePicks += 1;
    try {
      await this.live().request('session/set_mode', { sessionId: this.sessionId, modeId: value });
      this.mode = value;
    } finally {
      this.modePicks -= 1;
      if (!this.stopped && !this.ending) {
        this.publishSettings();
        this.syncTurn('ok');
      }
    }
  }

  /** Interrupt: the turn only. Background agents and shell tasks keep running (`cancelSubagents: false`). */
  async interrupt(): Promise<void> {
    const client = this.live();
    this.interruptAsked = true;
    if (this.sessionId) client.notify('session/cancel', { sessionId: this.sessionId, _meta: { cancelSubagents: false } });
    this.cancelCards(false);
  }

  /** Stop this subagent: `_x.ai/subagent/cancel`; its row ends only on grok's report. */
  async stopSubagent(itemId: string): Promise<void> {
    const subagentId = this.background.subagentOf(itemId);
    if (!subagentId) throw new Error('that is not a running subagent of this session');
    await this.live().request('_x.ai/subagent/cancel', { sessionId: this.sessionId, subagentId });
  }

  /** Stop this task: `_x.ai/task/kill`; its row ends only on grok's report. */
  async stopTask(itemId: string): Promise<void> {
    const taskId = this.background.taskOf(itemId);
    if (!taskId) throw new Error('that is not a running background command of this session');
    await this.live().request('_x.ai/task/kill', { sessionId: this.sessionId, taskId });
  }

  /** Whether there is background work Stop all would stop. */
  hasBackground(): boolean {
    return this.background.busy();
  }

  /** Stop all: every subagent (`session/cancel` with `cancelSubagents: true`), then every shell task. */
  async stopAll(): Promise<void> {
    if (!this.background.busy()) throw new Error(GROK_NOTHING_TO_STOP);
    const client = this.live();
    // The turn this cancels is the user's stop, never a denial they gave.
    this.interruptAsked = true;
    this.stopAllLines(client);
    await client.request('_x.ai/session/background_work/kill', { sessionId: this.sessionId });
  }

  /** The cancel of Stop all (the kill is the caller's, so it can wait for it or not). */
  private stopAllLines(client: AcpClient): void {
    client.notify('session/cancel', { sessionId: this.sessionId, _meta: { cancelSubagents: true } });
    this.cancelCards(true);
  }

  approve(requestId: string, choiceId: string): void {
    if (this.ending) throw new Error(this.ending);
    const card = this.cards.get(requestId);
    if (!card) throw new Error('that request is no longer open');
    const scope = card.allowed.get(choiceId);
    if (!scope) throw new Error('not one of the choices of this request');
    this.live().respond(card.rpcId, { outcome: { outcome: 'selected', optionId: choiceId } });
    if (scope === 'deny') {
      this.deniedTools.add(card.toolKey);
      this.deniedInTurn = true;
    } else this.allowedTools.add(card.toolKey);
    if (scope === 'session' && choiceId === GROK_EDITS_SESSION_OPTION) this.editsAllowed = true;
    this.dropCard(requestId);
  }

  answer(): void {
    throw new Error('grok asks no questions in this session');
  }

  /** Deny: the request's "reject once" option, else cancelled; never an "always" option. */
  decline(requestId: string): void {
    const card = this.cards.get(requestId);
    if (!card) throw new Error('that request is no longer open');
    const client = this.live();
    const reject = [...card.allowed].find(([, s]) => s === 'deny')?.[0];
    client.respond(card.rpcId, reject ? { outcome: { outcome: 'selected', optionId: reject } } : { outcome: { outcome: 'cancelled' } });
    this.deniedTools.add(card.toolKey);
    this.deniedInTurn = true;
    this.dropCard(requestId);
  }

  /** A detach: grok keeps running in the helper; what it asked stays waiting for the next view. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.dropped.report();
    this.firstState?.reject(new Error('detached from the helper'));
    await this.client?.close();
  }

  /**
   * Ends the session: Stop all first (subagents, then shell tasks), the open prompt cancelled and its answer awaited
   * (bounded), then the helper stops grok (which sends Stop all again before its own stop).
   */
  async stopSession(): Promise<void> {
    const client = this.client;
    if (client && !this.stopped && this.sessionId) {
      const settled = this.prompts.size > 0 || this.selfTurn ? this.waitSettled(this.settleWaitMs) : Promise.resolve();
      try {
        this.stopAllLines(client);
        await this.withTimeout(client.request('_x.ai/session/background_work/kill', { sessionId: this.sessionId }), this.settleWaitMs, 'no answer').catch(() => undefined);
      } catch {
        /* the view is gone: the helper's own stop sends Stop all first */
      }
      await settled;
    }
    if (!this.stopped) this.cancelCards(true);
    await this.stop();
    if (!this.broker) return;
    try {
      await this.broker.client.stop(this.broker.id);
    } catch (err) {
      if (!(this.ending !== null && isNoSuchBroker(err))) throw err;
    }
  }

  private live(): AcpClient {
    if (!this.client || this.stopped) throw new Error('the grok session is not attached');
    return this.client;
  }

  /** A turn runs (this view's, another view's, or one grok started), or the session is not ready for a message. */
  private busy(): boolean {
    return this.prompts.size > 0 || this.selfTurn || this.turnHeld();
  }

  // ---- What grok and the proxy send ----------------------------------------------------------------------------------

  private notification(method: string, params: unknown, seq: number | null): void {
    if (this.stopped || this.ending) return;
    const p = obj(params) ?? {};
    if (method === COCKPIT.sessionState) {
      if (seq === null) this.sessionState(p);
      return;
    }
    const reflected = seq !== null && seq <= this.asOf;
    if (!reflected && this.replay?.reflected) this.flushReplay();
    switch (method) {
      case COCKPIT.promptStarted:
        return this.promptStarted(p, reflected);
      case COCKPIT.promptEnded:
        return this.promptEnded(p, reflected);
      case COCKPIT.loadStarted:
        return this.loadStarted(reflected);
      case COCKPIT.loadFailed:
        return this.loadFailed(p, reflected);
      case COCKPIT.sessionReady:
        return this.sessionReady(p, reflected);
      case COCKPIT.requestAnswered:
        if (!reflected) this.requestAnswered(p);
        return;
      case COCKPIT.selfTurnStarted:
        if (reflected) return;
        this.selfTurn = true;
        if (p['stopped'] === true) this.notice('info', 'self-turn', 'grok started a turn by itself while no window was attached; it was stopped');
        return this.syncTurn('ok');
      case COCKPIT.selfTurnEnded:
        if (reflected) return;
        this.selfTurn = false;
        return this.syncTurn('ok');
      case COCKPIT.background:
        // The set after grok's live lists replaced it (the helper's true-up after a load): what runs now.
        if (reflected) return;
        for (const e of this.background.trueUp(p['background'])) this.emit(e);
        return this.syncTurn('ok');
      case 'session/update': {
        const sid = str(p['sessionId']);
        const u = obj(p['update']);
        if (!u) return this.dropped.add('update:unreadable');
        if (sid && this.sessionId && sid !== this.sessionId) return this.childUpdate(sid, u, reflected, this.childHistory(p));
        if (this.replay) return this.replayUpdate(u);
        return this.update(u, false, reflected);
      }
      case '_x.ai/session/interjection': {
        const id = str(p['interjectionId']);
        const text = str(p['text']);
        // This view's own Send now is shown by the host; another view's is shown here.
        if (id && this.interjections.has(id)) return void this.interjections.delete(id);
        if (text && !reflected) this.emit({ type: 'user', text: clipAgentText(text) });
        return;
      }
      case '_x.ai/session/steer_settled': {
        const id = str(p['interjectionId']);
        const text = id ? this.unread.get(id) : undefined;
        if (!id || text === undefined) return;
        this.unread.delete(id);
        if (str(p['state']) === 'cancelled') {
          this.interjections.delete(id);
          this.notice('info', 'send-now', `The message was withdrawn before grok read it: ${plainLine(text, 200)}`);
        }
        this.publishUnread();
        return;
      }
      case '_x.ai/models/update':
        return; // the model config option is the one source (a config update carries it)
      default: {
        const sid = str(p['sessionId']);
        if (sid && this.sessionId && sid !== this.sessionId && !this.background.knownChildren().has(sid)) return this.dropped.add('notification:other-session');
        const events = this.background.notification(method, p);
        if (events.length === 0) return this.dropped.add(`notification:${boundedName(method)}`);
        for (const e of events) this.emit(e);
        return this.syncTurn('ok');
      }
    }
  }

  private sessionState(p: AgyRecord): void {
    const s = parseState(p);
    if (!s) return this.dropped.add('state:unreadable');
    this.myAttach = s.attach;
    this.asOf = s.asOf;
    this.stateLoadInFlight = s.loadInFlight;
    this.pendingIds = s.pending;
    this.awaitingState = false;
    this.selfTurn = s.selfTurn;
    if (s.editsSession) this.editsAllowed = true;
    if (s.selfTurnsStopped > 0) {
      this.notice('info', 'self-turn', `grok started ${s.selfTurnsStopped === 1 ? 'a turn' : `${s.selfTurnsStopped} turns`} by itself while no window was attached; ${s.selfTurnsStopped === 1 ? 'it was' : 'they were'} stopped`);
    }
    if (s.invalidSession) this.dropped.add('state:session-id');
    if (s.sessionId && !isGrokSessionId(this.sessionId)) this.sessionId = s.sessionId;
    if (s.ready) this.adoptReady(s.ready);
    for (const e of this.background.trueUp(s.background)) this.emit(e);
    this.prompts.clear();
    for (const pr of s.prompts) {
      if (pr.attach === this.myAttach && typeof pr.id === 'string' && this.ownPrompts.has(pr.id)) this.ownStarted.add(pr.id);
      this.prompts.add(promptKey(pr.attach, pr.id));
    }
    if (this.replay && !s.loadInFlight && !this.ownLoading) this.flushReplay();
    if (this.firstState) {
      const f = this.firstState;
      this.firstState = null;
      f.resolve(s);
    }
    this.syncTurn('ok');
  }

  private promptStarted(p: AgyRecord, reflected: boolean): void {
    this.flushReplay();
    for (const e of this.mapper.segment()) this.emit(e);
    const own = p['attach'] === this.myAttach && this.client?.isOwn(p['id']) === true;
    if (own) this.ownStarted.add(p['id'] as string);
    else {
      const { text, images } = promptOf(p);
      if (text || images.length) this.emit({ type: 'user', text: clipAgentText(text), ...(images.length ? { images } : {}) });
    }
    if (reflected) return;
    this.prompts.add(promptKey(p['attach'], p['id']));
    this.syncTurn('ok');
  }

  private promptEnded(p: AgyRecord, reflected: boolean): void {
    const stop = str(p['stopReason']);
    const err = obj(p['error']);
    for (const e of this.mapper.segment()) this.emit(e);
    if (stop === 'cancelled' || err) for (const e of this.mapper.settle(true)) this.emit(e);
    if (reflected) {
      if (this.prompts.size === 0) this.resolveCards();
      return;
    }
    let outcome: 'ok' | 'interrupted' | 'failed' = 'ok';
    let why: string | undefined;
    const limited = err ? rateLimitText(typeof err['code'] === 'number' ? err['code'] : undefined, err['data']) : stop === 'rate_limit' ? '' : null;
    if (limited !== null) {
      outcome = 'failed';
      why = rateLimitNotice(limited);
      this.notice('warn', 'rate-limit', why);
    } else if (err) {
      outcome = 'failed';
      why = err['code'] === ACP_ERR.authRequired ? this.signInMessage() : `The turn failed: ${shortReason(str(err['message']) ?? 'grok reported an error') || 'grok reported an error'}`;
      this.emit({ type: 'error', message: clipAgentText(why) });
    } else if (stop === 'cancelled') {
      // A denial the user gave ends grok's turn `cancelled` [P1]: that is the user's answer, not an Interrupt.
      if (this.deniedInTurn && !this.interruptAsked) this.notice('info', 'denied', 'You denied the request: grok stopped the turn');
      else outcome = 'interrupted';
    } else if (stop === 'max_tokens') this.notice('warn', 'turn', 'The answer was cut off: the model reached its output limit');
    else if (stop === 'refusal') this.notice('warn', 'turn', 'The model refused to go on');
    this.prompts.delete(promptKey(p['attach'], p['id']));
    if (outcome !== 'ok' && !this.turnOutcome) this.turnOutcome = { outcome, ...(why ? { error: why } : {}) };
    this.syncTurn(outcome, why);
  }

  private loadStarted(reflected: boolean): void {
    this.flushReplay();
    for (const e of this.mapper.segment()) this.emit(e);
    this.resetView();
    const live = !reflected || this.stateLoadInFlight;
    this.replay = { rows: new Map(), lastKind: '', run: 0, reflected: !live };
    this.syncTurn('ok');
  }

  private loadFailed(p: AgyRecord, reflected: boolean): void {
    this.flushReplay();
    const own = p['attach'] === this.myAttach && this.client?.isOwn(p['id']) === true;
    if (!reflected && !own) {
      const why = shortReason(str(obj(p['error'])?.['message']) ?? '') || 'no reason given';
      for (const w of this.readyWaiters.splice(0)) w(why);
    }
    this.syncTurn('ok');
  }

  private sessionReady(p: AgyRecord, reflected: boolean): void {
    this.flushReplay();
    const sid = str(p['sessionId']);
    if (isGrokSessionId(sid) && !isGrokSessionId(this.sessionId)) this.sessionId = sid;
    this.adoptReady(p);
    if (!reflected) this.readySeen = true;
    for (const w of this.readyWaiters.splice(0)) w(null);
    this.syncTurn('ok');
  }

  private requestAnswered(p: AgyRecord): void {
    const id = p['id'];
    if (typeof id !== 'string' && typeof id !== 'number') return;
    const requestId = this.cardOf.get(JSON.stringify(id));
    if (!requestId) return;
    const card = this.cards.get(requestId);
    // Another view answered (which answer is not told): an allow for the rule. The proxy's own decline (attach 0: the
    // subagent ended, nobody could answer) is not.
    const by = p['attach'];
    if (card?.toolKey) {
      if (typeof by === 'number' && by > 0 && by !== this.myAttach) this.allowedTools.add(card.toolKey);
      else this.deniedTools.add(card.toolKey);
    }
    this.dropCard(requestId);
    this.emit({ type: 'resolved', requestId, outcome: 'answered' });
  }

  private adoptReady(ready: AgyRecord): void {
    const model = str(obj(ready['models'])?.['currentModelId']);
    if (model) this.model = plainLine(model, 100);
    const modes = obj(ready['modes']);
    if (Array.isArray(modes?.['availableModes'])) {
      this.availableModes = new Set(modes['availableModes'].map((m) => str(obj(m)?.['id'])).filter((x): x is string => !!x && isGrokConversationMode(x)));
    }
    const current = str(modes?.['currentModeId']);
    if (isGrokConversationMode(current)) this.mode = current;
    this.adoptConfig(ready['configOptions']);
    if (this.started) this.publishSettings();
  }

  /** grok's `configOptions`: the model option only (any other id is not read; a `mode` id is not grok's [P0]). */
  private adoptConfig(list: unknown): void {
    const c = configOf(list);
    if (!c) return;
    this.modelConfig = c.model;
    const label = c.model?.options.find((o) => o.value === c.model!.current)?.name ?? c.model?.current;
    const before = this.model;
    if (label) this.model = plainLine(label, 100);
    if (!this.started) return;
    if (this.model !== before) this.publishSession();
    this.publishModels();
  }

  private update(u: AgyRecord, inReplay: boolean, reflected = false): void {
    const kind = str(u['sessionUpdate']) ?? '';
    switch (kind) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk':
        for (const e of this.mapper.update(u)) this.emit(e);
        return;
      case 'user_message_chunk':
        return this.userChunk(u, inReplay);
      case 'tool_call':
      case 'tool_call_update':
        return this.tool(this.mapper, u, inReplay, reflected, null, this.sessionId);
      case 'current_mode_update': {
        const mode = str(u['currentModeId']);
        // A conversation mode, never an approval level: adopted as it is.
        if (isGrokConversationMode(mode)) {
          this.mode = mode;
          if (this.started) this.publishSettings();
        }
        return;
      }
      case 'session_info_update': {
        const title = str(u['title']);
        const name = title ? plainLine(title) || null : null;
        if (name !== this.sessionName) {
          this.sessionName = name;
          this.emit({ type: 'name', name });
        }
        return;
      }
      case 'available_commands_update': {
        const list = grokCommandsOf(u['availableCommands']);
        if (!list) return this.dropped.add('update:commands-unreadable');
        this.commands = list;
        if (this.started) this.publishCommands();
        return;
      }
      case 'config_option_update':
        return this.adoptConfig(u['configOptions']);
      case 'plan':
        return this.plan(u);
      default:
        this.dropped.add(`update:${boundedName(kind)}`);
    }
  }

  /**
   * A `user_message_chunk`: live it is grok's own (a reminder of a background task's end, a timestamp), never the
   * user's turn: a reminder is a notice, anything else is dropped. In a load's replay it is the user's message, unless
   * grok hid it or it is a reminder.
   */
  private userChunk(u: AgyRecord, inReplay: boolean): void {
    const text = str(obj(u['content'])?.['text']) ?? '';
    const hidden = obj(u['_meta'])?.['hideFromScrollback'] === true;
    if (inReplay && !hidden && !isGrokReminder(text)) {
      for (const e of this.mapper.update(u)) this.emit(e);
      return;
    }
    if (isGrokReminder(text)) {
      const plain = plainLine(text.replace(/<\/?[a-z_-]+>/gi, ' '), 300);
      if (plain) this.notice('info', 'grok-notice', `grok: ${plain}`);
      return;
    }
    this.dropped.add('update:grok-user-chunk');
  }

  private plan(u: AgyRecord): void {
    const steps: { text: string; status: AgentPlanStatus }[] = [];
    for (const raw of Array.isArray(u['entries']) ? u['entries'].slice(0, 50) : []) {
      const e = obj(raw);
      const text = plainLine(str(e?.['content']) ?? '', 300);
      const s = str(e?.['status']);
      if (text) steps.push({ text, status: s === 'completed' ? 'done' : s === 'in_progress' ? 'active' : 'pending' });
    }
    if (steps.length) this.emit({ type: 'plan', steps });
  }

  /**
   * Whether a child session's update is history, never judged: grok marks it `_meta.isReplay`, which it does not do to
   * a live one. grok replays each child's history on its own, after the spawn and often after the load's answer [P5:
   * before it on one host, after `_cockpit/session_ready` on another], so the load's own window cannot bound it. A call
   * whose start this view saw live was judged by its live frames; one it missed proves nothing anyway.
   */
  private childHistory(p: AgyRecord): boolean {
    return obj(p['_meta'])?.['isReplay'] === true;
  }

  /** A child session's update: nested under its subagent's row, or dropped when no running subagent names it. */
  private childUpdate(sid: string, u: AgyRecord, reflected: boolean, history: boolean): void {
    // Every child grok ever named, running or not: a call it completes after its subagent finished is judged too.
    const parent = this.background.knownChildren().get(sid);
    if (!parent) return this.dropped.add('update:other-session');
    const kind = str(u['sessionUpdate']) ?? '';
    let m = this.childMappers.get(sid);
    if (!m) {
      m = new AgyMapper(`${this.nonce}.c${this.childMappers.size + 1}.`);
      this.childMappers.set(sid, m);
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') return this.tool(m, u, history, reflected, parent, sid);
    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
      for (const e of m.update(u)) this.emit(e.type === 'item' ? { ...e, item: { ...e.item, parentId: parent } } : e);
      return;
    }
    this.dropped.add(`child-update:${boundedName(kind)}`);
  }

  /**
   * One tool update (the bound session's, or a child session `sid`'s under `parent`), watched by the un-asked-action
   * rule.
   */
  private tool(m: AgyMapper, raw: AgyRecord, inReplay: boolean, reflected: boolean, parent: string | null, sid: string): void {
    const id = str(raw['toolCallId']);
    const key = id ? toolKey(sid, id) : '';
    const cls = toolClassOf(raw);
    if (key && cls) this.toolClass.set(key, cls);
    // grok's first `tool_call` names no ACP kind [P0]: read from its own classification, so the row reads right.
    const u = typeof raw['kind'] === 'string' || !id ? raw : { ...raw, kind: acpKindOf(cls ?? this.toolClass.get(key) ?? null) };
    if (key) this.trackOwnRead(key, raw, str(u['sessionUpdate']) === 'tool_call');
    if (key && str(u['sessionUpdate']) === 'tool_call' && !inReplay && !reflected) this.seenStart.add(key);
    for (const e of m.update(u)) this.emit(parent && e.type === 'item' ? { ...e, item: { ...e.item, parentId: parent } } : e);
    const t = id ? m.tools.get(id) : undefined;
    if (!t) return;
    if (t.status === 'in_progress' && !inReplay) this.ranTools.add(key);
    if (t.status !== 'pending') this.resolveCardOf(key);
    if (!inReplay && !reflected) this.watch(t, raw, key);
  }

  /** A call is grok's own read only while EVERY frame of it has that shape: one other frame rules it out for good. */
  private trackOwnRead(key: string, raw: AgyRecord, start: boolean): void {
    if (!isOwnReadFrame(raw, start)) {
      this.otherShapes.add(key);
      this.ownReads.delete(key);
    } else if (start && !this.otherShapes.has(key)) this.ownReads.add(key);
  }

  private replayUpdate(u: AgyRecord): void {
    const r = this.replay!;
    const kind = str(u['sessionUpdate']) ?? '';
    const key = replayRow(u, () => (r.lastKind === kind ? r.run : (r.run += 1)));
    r.lastKind = kind;
    if (key === null) return this.update(u, true);
    const row = r.rows.get(key);
    if (row) row.push(u);
    else r.rows.set(key, [u]);
  }

  private flushReplay(): void {
    const r = this.replay;
    if (!r) return;
    this.replay = null;
    for (const updates of r.rows.values()) for (const u of updates) this.update(u, true);
    for (const e of this.mapper.segment()) this.emit(e);
  }

  private request(id: JsonRpcId, method: string, params: unknown, seq: number | null): void {
    if (this.stopped || this.ending) return;
    const reflected = seq !== null && seq <= this.asOf;
    if (!reflected && this.replay?.reflected) this.flushReplay();
    const p = obj(params) ?? {};
    const key = JSON.stringify(id);
    if (method !== 'session/request_permission') {
      // Any other request (`fs/*`, `terminal/*`, an unknown `_x.ai/` one, a plan request): answered at once, so a turn
      // never waits on it. The client refuses a result to it anyway.
      this.dropped.add(`request:${boundedName(method)}`);
      return this.respondSafely(id, { error: { code: ACP_ERR.methodNotFound, message: 'method not found' } });
    }
    const call = obj(p['toolCall']) ?? {};
    if (this.cardOf.has(key)) return;
    if (reflected && this.pendingIds && !this.pendingIds.has(key)) return;
    this.permission(id, key, p, call);
  }

  private permission(id: JsonRpcId, key: string, p: AgyRecord, call: AgyRecord): void {
    // A running subagent's request belongs to its row (`x.ai/requestingSessionId` [P1]), and its call to its session.
    const requesting = str(obj(call['_meta'])?.['x.ai/requestingSessionId']) ?? str(p['sessionId']);
    const childRow = requesting && requesting !== this.sessionId ? (this.background.knownChildren().get(requesting) ?? null) : null;
    const callId = str(call['toolCallId']);
    const tkey = callId ? toolKey(childRow ? requesting! : this.sessionId, callId) : '';
    // Every request the adapter cancels itself is a denial for the rule: a call that runs after it ran un-asked.
    const cancel = (): void => {
      if (tkey) this.deniedTools.add(tkey);
      this.respondSafely(id, { result: { outcome: { outcome: 'cancelled' } } });
    };
    const cls = toolClassOf(call);
    const withKind = typeof call['kind'] === 'string' ? call : { ...call, kind: acpKindOf(cls) };
    const t: AgyTool | null = mergeTool(undefined, withKind);
    if (!t) return cancel();
    const allowed = new Map<string, 'once' | 'deny' | 'session'>();
    const choices: ApprovalChoice[] = [];
    const seenIds = new Set<string>();
    for (const raw of Array.isArray(p['options']) ? p['options'] : []) {
      const o = obj(raw);
      const optionId = str(o?.['optionId']);
      if (!o || !optionId) continue;
      // Two options with one id: which one an answer means is not known.
      if (seenIds.has(optionId)) return cancel();
      seenIds.add(optionId);
      const scope = grokOptionScope(optionId, o['kind']);
      if (!scope) continue;
      allowed.set(optionId, scope);
      const fallback = scope === 'deny' ? 'Deny' : scope === 'session' ? 'Allow edits for this session' : 'Allow';
      choices.push({ id: optionId, label: plainLine(str(o['name']) ?? '', 60) || fallback, scope });
    }
    if (choices.length === 0) return cancel();
    const requestId = `${this.nonce}.ask${(this.cardN += 1)}`;
    this.cards.set(requestId, { rpcId: id, toolKey: tkey || toolKey(childRow ? requesting! : this.sessionId, t.id), allowed, child: childRow ? requesting! : null });
    this.cardOf.set(key, requestId);
    const fileChange = t.kind === 'edit' || t.kind === 'delete' || t.kind === 'move';
    const kind: AgentRequestKind = t.kind === 'execute' ? 'command' : fileChange ? 'file-change' : 'tool';
    const command = t.kind === 'execute' ? visibleText(commandLine(t)) : undefined;
    const detail =
      t.kind === 'execute' ? command! : fileChange ? visibleText([t.paths.join('\n'), diffText(t.diffs)].filter(Boolean).join('\n\n')) : visibleText(JSON.stringify(t.rawInput ?? {}, null, 2));
    this.emit({
      type: 'approval',
      requestId,
      itemId: childRow ?? `${this.nonce}.tool.${plainLine(t.id, 120)}`,
      kind,
      title: `${childRow ? '[a subagent asks] ' : ''}${plainLine(t.title || cls?.name || 'grok asks to use a tool')}`,
      detail,
      ...(command ? { command } : {}),
      choices,
    });
  }

  private respondSafely(id: JsonRpcId, body: { result?: unknown; error?: { code: number; message: string } }): void {
    try {
      if (body.error) this.client?.respondError(id, body.error.code, body.error.message);
      else this.client?.respond(id, body.result);
    } catch {
      /* the view is gone, or another view answered: the proxy settles it */
    }
  }

  private record(r: Record<string, unknown> | null): void {
    if (r && r['type'] === 'broker_exit') {
      this.exitDetail = shortReason(str(r['stderr']) ?? '') || null;
      return;
    }
    this.dropped.add(r && r['type'] === 'broker_error' ? 'broker-error' : 'unreadable');
  }

  private gap(): void {
    if (this.stopped || this.ending) return;
    const duringLoad = this.replay !== null || this.ownLoading || this.gapLoading;
    this.flushReplay();
    for (const e of this.mapper.segment()) this.emit(e);
    this.resetView();
    this.loadAfterGap = this.loadAfterGap || (!duringLoad && this.gapLoads < GAP_LOADS_MAX && isGrokSessionId(this.sessionId));
    this.notice('warn', 'history-gap', GROK_HISTORY_GAP);
    this.awaitingState = true;
    this.syncTurn('ok');
  }

  private maybeLoadAfterGap(): void {
    if (!this.started || !this.loadAfterGap || this.stopped || this.ending || this.awaitingState) return;
    if (this.prompts.size > 0 || this.selfTurn || this.gapLoading || this.ownLoading || (this.replay !== null && !this.replay.reflected)) return;
    for (const id of this.ownPrompts) if (!this.ownStarted.has(id)) return;
    if (!isGrokSessionId(this.sessionId)) return;
    this.loadAfterGap = false;
    this.gapLoads += 1;
    this.gapLoading = true;
    this.syncTurn('ok');
    this.load(this.sessionId)
      .then(() => this.reapplyModel())
      .catch((err: unknown) => {
        this.notice('warn', 'history', `The conversation could not be read again: ${shortReason(errorText(err)) || 'grok gave no reason'}`);
      })
      .finally(() => {
        this.gapLoading = false;
        if (!this.stopped && !this.ending) this.syncTurn('ok');
      });
  }

  private viewEnded(why: AcpViewEnd): void {
    this.firstState?.reject(new Error(why.detail));
    this.firstState = null;
    if (this.stopped || this.ending) return;
    this.ending = why.detail;
    this.flushReplay();
    for (const e of this.mapper.settle(true)) this.emit(e);
    // grok exited: nothing it ran in the background keeps running (P0). A detach leaves it all to grok.
    if (why.exited) for (const e of this.background.ended()) this.emit(e);
    if (this.turnId) this.endTurn('interrupted');
    for (const w of this.settleWaiters.splice(0)) w();
    const detail = why.exited && this.exitDetail ? `grok exited: ${this.exitDetail}` : why.detail;
    if (why.exited && this.exitDetail) this.emit({ type: 'error', message: detail });
    this.emit({ type: 'status', state: 'ended', detail });
  }

  // ---- Turns ---------------------------------------------------------------------------------------------------------

  private syncTurn(outcome: 'ok' | 'interrupted' | 'failed', error?: string): void {
    if (this.ending) return;
    const running = this.busy();
    if (running && !this.turnId) this.startTurn();
    else if (!running && this.turnId) {
      const kept = outcome === 'ok' ? this.turnOutcome : null;
      if (kept) this.endTurn(kept.outcome, kept.error);
      else this.endTurn(outcome, error);
      this.resolveCards();
      for (const w of this.settleWaiters.splice(0)) w();
    }
    this.maybeLoadAfterGap();
  }

  private startTurn(): void {
    if (this.turnId) return;
    this.interruptAsked = false;
    this.deniedInTurn = false;
    this.turnId = `${this.nonce}.t${(this.turnN += 1)}`;
    this.emit({ type: 'turn', phase: 'started', turnId: this.turnId });
  }

  private endTurn(outcome: 'ok' | 'interrupted' | 'failed', error?: string): void {
    this.turnOutcome = null;
    const turnId = this.turnId ?? `${this.nonce}.t${(this.turnN += 1)}`;
    this.turnId = null;
    this.emit({ type: 'turn', phase: 'ended', turnId, outcome, ...(error ? { error } : {}) });
    // The view marks every running row interrupted with the turn; grok's background work runs on (R10), so its rows
    // are said again. An ending session's are not: it stops them.
    if (outcome !== 'interrupted' || this.ending) return;
    for (const e of this.background.running()) this.emit(e);
    // So are the steps of a subagent still running: Interrupt leaves it (and the command it runs) going.
    for (const [child, row] of this.background.children()) {
      const m = this.childMappers.get(child);
      if (!m) continue;
      for (const e of m.running()) this.emit(e.type === 'item' ? { ...e, item: { ...e.item, parentId: row } } : e);
    }
  }

  private waitSettled(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
      this.settleWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  // ---- Cards ---------------------------------------------------------------------------------------------------------

  private dropCard(requestId: string): void {
    const card = this.cards.get(requestId);
    if (!card) return;
    this.cards.delete(requestId);
    this.cardOf.delete(JSON.stringify(card.rpcId));
  }

  private resolveCardOf(key: string): void {
    for (const [requestId, card] of [...this.cards]) {
      if (card.toolKey !== key) continue;
      this.dropCard(requestId);
      this.emit({ type: 'resolved', requestId, outcome: 'answered' });
    }
  }

  /** The turn ended: its cards are settled with it; a running subagent's stay (the helper keeps them waiting). */
  private resolveCards(): void {
    for (const [requestId, card] of [...this.cards]) {
      if (card.child && this.background.children().has(card.child)) continue;
      this.dropCard(requestId);
      this.emit({ type: 'resolved', requestId, outcome: 'declined' });
    }
  }

  /** Interrupt (`withChildren` false) leaves a running subagent's requests waiting; Stop all and a stop cancel them too. */
  private cancelCards(withChildren: boolean): void {
    for (const [requestId, card] of [...this.cards]) {
      if (!withChildren && card.child) continue;
      this.respondSafely(card.rpcId, { result: { outcome: { outcome: 'cancelled' } } });
      if (card.toolKey) this.deniedTools.add(card.toolKey);
      this.dropCard(requestId);
      this.emit({ type: 'resolved', requestId, outcome: 'declined' });
    }
  }

  // ---- The un-asked-action rule --------------------------------------------------------------------------------------

  private watch(t: AgyTool, raw: AgyRecord, key: string): void {
    if (this.unasked) return;
    const notRun = obj(raw['_meta'])?.['toolNotRun'] !== undefined;
    const ran = t.status === 'completed' || (t.status === 'failed' && this.ranTools.has(key) && !notRun);
    if (!ran) return;
    if (!watchesTool(this.toolClass.get(key) ?? null, t.kind, this.editsAllowed, this.ownReads.has(key))) return;
    const denied = this.deniedTools.has(key);
    // Only an allow answer exempts a call: asked and unanswered, or cancelled, is not an allow.
    if (this.allowedTools.has(key) && !denied) return;
    // Only a call this view saw start: one whose start (and request) it missed proves nothing.
    if (!this.seenStart.has(key)) return;
    this.unasked = true;
    this.endedByRule = true;
    const what = t.kind === 'execute' ? 'a command' : t.kind === 'edit' || t.kind === 'delete' || t.kind === 'move' ? 'a file change' : 'a tool';
    const named = plainLine(t.kind === 'execute' ? commandLine(t) : t.paths.join(', ') || t.title || t.name, 120).replace(/`/g, "'");
    const text = denied ? `grok ran ${what} (${named}) after it was denied, at Ask. The session was stopped.` : unaskedNotice(what, named);
    this.notice('warn', 'unasked-action', text);
    this.endSession(text, 'stopped: grok acted without asking');
  }

  /** The adapter ends the session: Stop all, then the helper stops grok. Nothing more is sent. */
  private endSession(message: string, detail: string): void {
    if (this.ending || this.stopped) return;
    try {
      if (this.sessionId && this.client) {
        this.stopAllLines(this.client);
        void this.client.request('_x.ai/session/background_work/kill', { sessionId: this.sessionId }).catch(() => undefined);
      }
    } catch {
      /* the view is gone */
    }
    this.ending = message;
    if (this.started) this.emit({ type: 'error', message });
    this.cancelCards(true);
    this.flushReplay();
    if (this.turnId) this.endTurn('interrupted');
    for (const w of this.settleWaiters.splice(0)) w();
    if (!this.started) return;
    void (async () => {
      try {
        if (this.broker) await this.broker.client.stop(this.broker.id);
      } catch (err) {
        this.notice('warn', 'unasked-action', `The session could not be stopped: ${shortReason(errorText(err))}. Close its tab to end it.`);
      }
      this.emit({ type: 'status', state: 'ended', detail });
    })();
  }

  // ---- Publishing ----------------------------------------------------------------------------------------------------

  private publishSession(): void {
    if (!isGrokSessionId(this.sessionId)) return;
    const setup: AgentSetup = {
      ...(this.model ? { model: this.model } : {}),
      permissionMode: GROK_LEVEL_LABELS.ask,
      settingSources: [],
      mcp: [],
      notLoaded: [],
      unsupported: UNSUPPORTED,
    };
    this.emit({ type: 'session', sessionId: this.sessionId, harness: GROK_HARNESS_ID, ...(this.model ? { model: this.model } : {}), capabilities: this.capabilities(), setup });
  }

  private publishSettings(): void {
    const settings: AgentSetting[] = [
      {
        id: GROK_LEVEL_SETTING,
        label: 'Permissions',
        choices: [{ id: 'ask', label: GROK_LEVEL_LABELS.ask, description: 'grok asks before it edits a file or runs a command' }],
        current: 'ask',
        note: "grok's own permission rules on this host can still allow an action without asking; the session stops if this tab sees one run",
      },
    ];
    const modes = [...this.availableModes].filter(isGrokConversationMode);
    if (modes.length > 1) {
      settings.push({
        id: GROK_MODE_SETTING,
        label: 'Mode',
        choices: modes.map((id) => ({ id, label: GROK_MODE_LABELS[id], description: id === 'default' ? 'grok works on the task' : 'grok is told not to act; it still asks before it does' })),
        current: this.mode,
        note: 'What grok is told to do. Not a permission level: grok asks before it acts in every mode',
      });
    }
    const key = JSON.stringify(settings);
    if (key === this.settingsKey) return;
    this.settingsKey = key;
    this.emit({ type: 'settings', settings });
  }

  private publishCommands(force = false): void {
    const key = JSON.stringify(this.commands);
    if (!force && key === this.commandsKey) return;
    this.commandsKey = key;
    this.emit({ type: 'commands', commands: this.commands });
  }

  /** The model picker: only with more than one listed model (GT21). */
  private publishModels(): void {
    const c = this.modelConfig;
    const event: AgentEvent =
      c && c.options.length > 1
        ? { type: 'models', models: c.options.map((o) => ({ id: o.value, label: o.name, ...(o.description ? { description: o.description } : {}) })), current: c.current }
        : { type: 'models', models: [] };
    const key = JSON.stringify(event);
    if (key === this.modelsKey) return;
    this.modelsKey = key;
    this.emit(event);
  }

  private async setConfig(value: string): Promise<void> {
    const r = obj(await this.live().request('session/set_config_option', { sessionId: this.sessionId, configId: 'model', value }));
    if (r) this.adoptConfig(r['configOptions']);
  }

  /** After this view's load: the model picked for this session is set again, when grok still lists it. */
  private async reapplyModel(): Promise<void> {
    const want = this.sessionId ? this.choices.get(this.sessionId)?.model : undefined;
    const c = this.modelConfig;
    if (!want || !c || c.current === want) return;
    if (!c.options.some((o) => o.value === want)) {
      this.notice('warn', 'model', "The model picked for this session is no longer offered by grok: it runs grok's default");
      return;
    }
    this.configPicks += 1;
    try {
      await this.setConfig(want);
    } catch (err) {
      this.notice('warn', 'model', `The model picked for this session could not be set again: ${shortReason(errorText(err))}`);
    } finally {
      this.configPicks -= 1;
    }
  }

  /** The pane is cleared; the background rows still running are kept and shown again. */
  private resetView(): void {
    const kept = this.background.reset();
    this.emit({ type: 'reset' });
    for (const e of kept) this.emit(e);
  }

  private notice(level: 'info' | 'warn', code: string, text: string): void {
    if (text) this.emit({ type: 'notice', level, code, text: clipAgentText(text) });
  }

  private withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(message)), ms);
      timer.unref?.();
      p.then(
        (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        (e: unknown) => {
          clearTimeout(timer);
          reject(e instanceof Error ? e : new Error(String(e)));
        },
      );
    });
  }
}
