/**
 * Claude adapter: the Claude Agent SDK behind {@link HarnessAdapter}.
 *
 *  - never reads or forwards a credential: the SDK's own CLI finds the login;
 *  - the binary starts in `default` (ask); the requested permission mode (the
 *    per-session choice, else the Preferences default) is then applied with the
 *    SDK's `setPermissionMode` control, and so is a change from the pane. A
 *    session that reports a mode other than the one asked for is ended, except
 *    `default` (asking again, e.g. after the user approved leaving plan mode),
 *    which is adopted with a notice. `bypassPermissions` exists only in a binary
 *    started allowing it (`allowBypass`); the model cannot enter plan mode itself;
 *  - the CLI loads its own configuration (settings, skills, hooks, plugins, MCP
 *    servers; no `strictMcpConfig`). A server the user rejected is left out by
 *    the CLI itself. Server env and header values are never read into an event;
 *  - allow-for-session sends only session-destination allow rules, so no
 *    settings file is written;
 *  - a pending request is settled only by a command, an interrupt, a stop or the
 *    SDK aborting it.
 */
import { execFile, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type {
  CanUseTool,
  ElicitationRequest,
  ElicitationResult,
  McpServerStatus,
  Options,
  PermissionResult,
  PermissionUpdate,
  Query,
  SDKMessage,
  SDKUserMessage,
  SpawnOptions as ClaudeSpawnOptions,
  SpawnedProcess,
} from '@anthropic-ai/claude-agent-sdk';
import {
  clipAgentText,
  SETTING_DEFAULT,
  type AgentEvent,
  type AgentRewindPreview,
  type AgentSetting,
  type McpAction,
  type AgentQuestion,
  type AgentSessionInfo,
  type AgentSetup,
  type ApprovalChoice,
  type HarnessAvailability,
  type HarnessCapabilities,
  type MentionSearch,
} from '@shared/agent/types';
import { ChangeDirectoryStranded, type Emit, type HarnessAdapter, type StartOptions } from '../adapter';
import { DropCounter, setCapped } from '../bounded';
import { spawnGroup, STOP_TIMES, stopGroup } from '../processGroup';
import type { BrokerClient } from '../broker';
import { brokerProcess } from './brokerProcess';
import { limitsFromClaudeUsage } from '@shared/agent/limits';
import type { AgentImage } from '@shared/agent/images';
import type { AgentSessionAction } from '@shared/agent/sessionActions';
import { checkSessionTitle } from '@shared/agent/sessionTitle';
import { rejectedMcpServers } from './rejected';
import { configLayersOf, configuredEffort, configuredFast, type ClaudeSettingsLayer } from './configured';
import { effortShown } from '../levelShown';
import { firstLineVersion } from '../versionProbe';
import { CLAUDE_MIN_VERSION, claudeVersionAtLeast } from '@shared/agent/claude';
import { historyEvents, sdkSessions, type ClaudeSessions, type StoredMessage } from './history';
import { claudeSdkState, loadClaudeSdk } from '../../claudeSdk/loader';
import { claudeSdkReason, type ClaudeSdkState } from '@shared/agent/claudeSdk';
import { reportHistoryFailure } from '../historyFailure';
import {
  CLAUDE_PERMISSION_MODES,
  isClaudePermissionMode,
  PERMISSION_DESCRIPTIONS,
  PERMISSION_LABELS,
  PERMISSION_SETTING,
  permissionTone,
  type ClaudePermissionMode,
} from '@shared/agent/permissions';
import { CD_COMMAND } from '@shared/agent/changeDirectory';
import { ClaudeMapper, LAUNCH_PERMISSION_MODE, formatFullInput, toAgentCommands, type LiveTask } from './mapper';
import { ClaudeFlagChoices, FLAG_SETTING_IDS } from './flagChoices';
import {
  checkExternalUrl,
  cleanServerText,
  ELICIT_LABEL_LIMIT,
  ELICIT_MESSAGE_LIMIT,
  formContent,
  formQuestions,
  formRequestCard,
  openUrlExternally,
  parseElicitationForm,
  URL_CHOICES,
  urlRequestCard,
  type FormField,
  type OpenUrl,
} from '../elicitation';
import { searchMentionFiles } from '../fileMention';
import { CHANGED_SINCE_CONFIRM, checkpointingFrom, failedText, previewFrom, restoredText, sameFiles } from './rewind';

export type ClaudeQueryFn = (args: {
  prompt: AsyncIterable<SDKUserMessage>;
  options: Options;
}) => Query | Promise<Query>;

/** The SDK's `query`, from the install in the app's profile (the repository's `node_modules` in development). */
const sdkQueryFn: ClaudeQueryFn = async (args) => {
  const { query } = await loadClaudeSdk();
  return query(args);
};

/**
 * The Claude CLI is never shipped with the app: every session runs the `claude` on the login PATH of the host it runs
 * on (the helper finds it and checks its version, `CLAUDE_MIN_VERSION`). The SDK still wants an executable to name,
 * and with none set it looks for its own platform package (which the app does not ship) and throws; so it is given
 * the bare name. The helper's broker spawns the binary (`spawnClaudeCodeProcess` is the broker's view), so this name
 * is never run by the SDK; it must not end in `.js`/`.mjs`, or the SDK would run it with node.
 */
export const CLAUDE_EXECUTABLE = 'claude';

/** Whether the CLI reports a login; null when it cannot be told. */
export type ClaudeAuthCheck = () => Promise<boolean | null>;

const cliAuth: ClaudeAuthCheck = () =>
  new Promise((resolve) => {
    // Exits non-zero when signed out, with the same JSON on stdout. The CLI on this computer's PATH.
    execFile(CLAUDE_EXECUTABLE, ['auth', 'status', '--json'], { timeout: 10_000 }, (_e, out) => {
      try {
        const loggedIn = (JSON.parse(out) as { loggedIn?: unknown }).loggedIn;
        resolve(typeof loggedIn === 'boolean' ? loggedIn : null);
      } catch {
        resolve(null);
      }
    });
  });

const claudeVersion = (): Promise<string> => firstLineVersion(CLAUDE_EXECUTABLE);

const SIGNED_OUT = 'Claude is signed out (run `claude auth login`)';
const PROMPT_LIMIT = 20;
/**
 * The background task types an interrupt stopped before the pane declared `perTaskStopAffordance` (agents and
 * workflows), and so still stops unless the pane shows the task with a Stop of its own.
 */
const INTERRUPT_STOPS: ReadonlySet<string> = new Set(['local_agent', 'local_workflow']);
/**
 * How long a view that attached again waits for the binary's set of live tasks (sent right behind the answer to its
 * initialize) before it takes the replayed background subagents for ended, as a CLI that predates the set needs.
 */
export const TRUE_UP_WAIT_MS = 3000;
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** An SDK whose runtime has no `setCwd` (older than the binary's `set_cwd` control request). */
export const SET_CWD_UNSUPPORTED = 'This Claude version cannot move a running session to another directory';

/** Claude Code asks for its own trust of the directory first: the pane never accepts it (that writes Claude's config). */
export const needsTrustText = (dir: string): string =>
  `Claude Code has not trusted ${dir}, and moving there would make it record that trust in its own settings, which ` +
  'this app never writes. Open Claude Code in a terminal there once and accept its trust prompt, or start a new ' +
  'session in that directory from the launcher.';

/** A move that went wrong and could not be taken back: the session is stopped (never left running there). */
export const strandedText = (landed: string, asked: string, from: string): string =>
  (landed === asked
    ? `Claude moved to ${asked} without its conversation and could not be moved back to ${from}`
    : `Claude moved to ${landed} instead of ${asked} and could not be moved back to ${from}`) +
  ', so the session was stopped rather than left running where this app did not check. Its conversation may now be ' +
  `kept under ${landed}; restarting the tab starts it in ${from}.`;

/** The binary's answer to `set_cwd`, read field by field (its shape is not in the SDK's types). */
export function parseSetCwd(v: unknown):
  | { status: 'ok'; cwd: string; changed: boolean; transcriptRelocated: boolean | null }
  | { status: 'needs_trust'; directory: string }
  | { status: 'rejected'; message: string }
  | { status: 'unknown' } {
  const o = v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  const text = (k: string): string => (typeof o[k] === 'string' ? (o[k] as string) : '');
  switch (o['status']) {
    case 'ok':
      return {
        status: 'ok',
        cwd: text('cwd'),
        changed: o['changed'] !== false,
        transcriptRelocated: typeof o['transcript_relocated'] === 'boolean' ? (o['transcript_relocated'] as boolean) : null,
      };
    case 'needs_trust':
      return { status: 'needs_trust', directory: text('directory') };
    case 'rejected':
      return { status: 'rejected', message: text('message') };
    default:
      return { status: 'unknown' };
  }
}

/**
 * A prompt's content: the text alone, or each image as a base64 content block followed by the text (Claude reads an
 * image before the words about it). The bytes go to the SDK only.
 */
export function promptContent(text: string, images?: readonly AgentImage[]): SDKUserMessage['message']['content'] {
  if (!images?.length) return text;
  return [
    ...images.map((i) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: i.mimeType, data: i.data } })),
    { type: 'text' as const, text },
  ];
}

/** The harness rejected a `setPermissionMode` control: the mode it runs in did not change. */
class ModeRefused extends Error {}

/** Bounded FIFO of user prompts, consumed by the SDK as its streaming input. */
class PromptQueue implements AsyncIterable<SDKUserMessage> {
  private readonly items: SDKUserMessage[] = [];
  private waiter: ((r: IteratorResult<SDKUserMessage>) => void) | null = null;
  private ended = false;

  /** `uuid`: the message's own id, which the binary keeps as its transcript uuid and file checkpoint key. */
  push(text: string, priority?: 'next', images?: readonly AgentImage[], uuid?: SDKUserMessage['uuid']): void {
    const msg: SDKUserMessage = {
      type: 'user',
      message: { role: 'user', content: promptContent(text, images) },
      parent_tool_use_id: null,
      origin: { kind: 'human' },
      ...(priority ? { priority } : {}),
      ...(uuid ? { uuid } : {}),
    };
    const w = this.waiter;
    this.waiter = null;
    if (w) w({ value: msg, done: false });
    else if (this.items.length < PROMPT_LIMIT) this.items.push(msg);
    else throw new Error('too many prompts are waiting for Claude');
  }

  end(): void {
    this.ended = true;
    this.waiter?.({ value: undefined, done: true });
    this.waiter = null;
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item) return Promise.resolve({ value: item, done: false });
        if (this.ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => {
          this.waiter = resolve;
        });
      },
    };
  }
}

type Pending = {
  /** The turn the request belongs to; null when it belongs to none. */
  turn: string | null;
} & (
  | {
      type: 'tool';
      input: Record<string, unknown>;
      toolUseId: string;
      rules: PermissionUpdate[];
      choices: ApprovalChoice[];
      done: (r: PermissionResult) => void;
    }
  | {
      type: 'question';
      input: Record<string, unknown>;
      toolUseId: string;
      questions: AgentQuestion[];
      done: (r: PermissionResult) => void;
    }
  /**
   * An MCP server's request for input. `form`: the fields of a form the card shows as questions; `url`: the full
   * address of a page to open (kept here only, never in an event); neither: offered for Decline only.
   */
  | { type: 'elicitation'; form?: FormField[]; url?: string; done: (r: ElicitationResult) => void }
);

type NewPending = Pending extends infer P ? (P extends Pending ? Omit<P, 'turn'> : never) : never;

const DENIED = 'Denied by the user in Agent Cockpit.';

/** Why bypass mode cannot be chosen in a session that was not started in it. */
export const BYPASS_NEEDS_START =
  'Bypass permissions needs a session started in that mode: choose it as the default in Preferences, then start a new session';

const UNSUPPORTED = [
  'MCP server sign-in from the setup panel (a server that asks gets a card)',
  'commands that need an interactive terminal',
];

/** The questions of an AskUserQuestion input, or null when it is not that shape. */
function parseQuestions(input: Record<string, unknown>): AgentQuestion[] | null {
  const raw = input['questions'];
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: AgentQuestion[] = [];
  for (const [i, q] of (raw as Array<Record<string, unknown>>).entries()) {
    if (typeof q?.['question'] !== 'string') return null;
    const options = Array.isArray(q['options']) ? (q['options'] as Array<Record<string, unknown>>) : [];
    out.push({
      id: `q${i}`,
      header: String(q['header'] ?? ''),
      text: q['question'],
      multiSelect: q['multiSelect'] === true,
      isOther: true,
      isSecret: false,
      options: options.map((o) => ({ label: String(o['label'] ?? ''), description: String(o['description'] ?? '') })),
    });
  }
  return out;
}

const mcpState = (status: string): string => (status === 'needs-auth' ? 'needs sign-in' : status);

/** The least time between plan-window reads that rate-limit events cause. */
const LIMITS_NUDGE_MS = 15_000;

export class ClaudeAdapter implements HarnessAdapter {
  readonly harness = 'claude' as const;
  private readonly queryFn: ClaudeQueryFn;
  private readonly auth: ClaudeAuthCheck;
  private readonly version: () => Promise<string>;
  private readonly sessions: ClaudeSessions;
  private readonly sdkState: () => ClaudeSdkState;
  /** Opens an MCP server's page in the system browser; null: this adapter opens none (a URL request is declined). */
  private readonly openUrl: OpenUrl | null;
  /** Ids of the page requests (URL elicitations) this session showed, so only their `elicitation_complete` is told. */
  private readonly urlElicitations = new Set<string>();
  private child: ChildProcess | null = null;
  /** Set when the binary lives in a helper broker: ending the session asks the helper to stop it. */
  private broker: { client: BrokerClient; id: string } | null = null;
  /** A title asked for before the transcript existed; written when a turn ends. */
  private pendingTitle: string | null = null;
  private titleWrites: Promise<boolean> = Promise.resolve(true);
  private readonly debug: (line: string) => void;
  private readonly statusDelayMs: number;
  private readonly prompts = new PromptQueue();
  private mapper = new ClaudeMapper();
  private readonly pending = new Map<string, Pending>();
  private query: Query | null = null;
  /** The models the harness offers, with the full id each alias resolves to. */
  private modelRows: {
    id: string;
    label: string;
    description?: string;
    resolved?: string;
    efforts: string[];
    fast: boolean;
  }[] = [];
  /** What the user chose here for effort and fast mode; `default` (never offered as a choice) means nothing was chosen. */
  private chosen: Record<string, string> = { effort: SETTING_DEFAULT, fast: SETTING_DEFAULT };
  /** The effort the binary says the next message will use (`get_settings` `applied.effort`), or null when it did not say. */
  private reportedEffort: string | null = null;
  /**
   * Claude's own settings layers as the binary read them on its host (`get_settings` `sources` without the
   * session's flag layer), highest precedence first; null until read, or when the binary cannot say.
   */
  private configLayers: ClaudeSettingsLayer[] | null = null;
  /** The model whose configured effort and fast mode were applied to this session (once per model). */
  private configAppliedFor: string | null = null;
  /** The session's flag layer holds an effort level this adapter sent from the configuration (not one the user chose). */
  private configEffortSent = false;
  /** Bumped by every `get_settings` read: an answer to an older read is stale (a newer one was asked after a change). */
  private settingsRead = 0;
  /** This view attached to a binary already running: it shows what runs and applies no configured default. */
  private reattached = false;
  /** Output style, advisor and auto-compact window: flag-layer pickers (`flagChoices.ts`). */
  private readonly flagChoices = new ClaudeFlagChoices();
  /** The sequence number of the turn that ended last (the auto-compact check runs after a turn that began after a pick). */
  private lastEndedSeq = 0;
  private emit: Emit = () => {};
  /** Tool use id -> the turn it started in (a subagent's tools inherit its own). */
  private readonly toolTurn = new Map<string, string | null>();
  /** Live background tasks by task id, with their type (the binary's last `background_tasks_changed`; not ambient). */
  private background = new Map<string, string>();
  /**
   * A view attached again to a running binary: the tasks it saw start (`task_started` in this view), the only subagents
   * its Interrupt may stop when it shows them not running. Null in a view of a binary it started, which saw every task
   * start.
   */
  private seenStarted: Set<string> | null = null;
  /** The view attached again and waits for the binary's set of live tasks to true up its subagents (`trueUp`). */
  private trueUpPending = false;
  private trueUpTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly trueUpWaitMs: number;
  private readonly dropped: DropCounter;
  /** The SDK reported `running` since the current turn began. */
  private sawRunning = false;
  private usage: Extract<AgentEvent, { type: 'usage' }> | null = null;
  private turnSeq = 0;
  private turnId: string | null = null;
  private interrupted = false;
  private stopped = false;
  private sessionId = '';
  private lastLimits = '';
  private limitsReadAt = 0;
  private cwd = '';
  /** The permission mode the session runs in, as asked for here and confirmed by the harness. */
  private mode: ClaudePermissionMode = LAUNCH_PERMISSION_MODE;
  /** The mode the user left for plan mode: approving a plan (ExitPlanMode) may return Claude to it. */
  private beforePlan: ClaudePermissionMode | null = null;
  /** Modes a change in flight may report before its answer arrives. */
  private readonly accepting = new Set<string>();
  /** The binary was started allowing `bypassPermissions`. */
  private allowBypass = false;
  /** `start` finished: a failure from here on ends the session itself. */
  private started = false;
  /** The binary keeps file checkpoints (asked once it started; false until it says so): Rewind restores files. */
  private checkpoints = false;
  private setup: AgentSetup = {
    permissionMode: LAUNCH_PERMISSION_MODE,
    settingSources: ['user', 'project', 'local'],
    mcp: [],
    notLoaded: [],
    unsupported: UNSUPPORTED,
  };

  constructor(
    opts: {
      debug?: (line: string) => void;
      queryFn?: ClaudeQueryFn;
      statusDelayMs?: number;
      auth?: ClaudeAuthCheck;
      sessions?: ClaudeSessions;
      openUrl?: OpenUrl;
      trueUpWaitMs?: number;
      /** The first line of `claude --version` on this computer (tests give a stand-in). */
      version?: () => Promise<string>;
      /** Whether the Claude Agent SDK is installed in the app's profile (the loader's answer by default). */
      sdkState?: () => ClaudeSdkState;
    } = {},
  ) {
    // A test with a fake query must not run the real CLI.
    this.version = opts.version ?? (opts.queryFn ? async () => CLAUDE_MIN_VERSION : claudeVersion);
    this.trueUpWaitMs = opts.trueUpWaitMs ?? TRUE_UP_WAIT_MS;
    // A test with a fake query opens nothing unless it gives an opener.
    this.openUrl = opts.openUrl ?? (opts.queryFn ? null : openUrlExternally);
    // A test with a fake query must not read the user's real session files.
    this.sessions = opts.sessions ?? (opts.queryFn ? { list: async () => [], history: async () => [], rename: async () => true } : sdkSessions);
    this.queryFn = opts.queryFn ?? sdkQueryFn;
    // A test with a fake query must not run the real CLI.
    this.auth = opts.auth ?? (opts.queryFn ? async () => null : cliAuth);
    this.debug = opts.debug ?? (() => {});
    this.dropped = new DropCounter(this.debug);
    this.statusDelayMs = opts.statusDelayMs ?? 2000;
    this.sdkState = opts.sdkState ?? claudeSdkState;
  }

  /**
   * Anthropic's Claude Agent SDK in the app's profile, then this computer's Claude CLI (the one on the PATH): there,
   * at least the floor, signed in. Until the SDK is installed that is the reason, whatever the CLI.
   */
  async probe(): Promise<HarnessAvailability> {
    const sdk = this.sdkState();
    if (sdk.status !== 'installed') return { available: false, reason: claudeSdkReason(sdk), sdk };
    let version: string;
    try {
      version = await this.version();
    } catch {
      return { available: false, reason: 'claude was not found on PATH' };
    }
    if (!claudeVersionAtLeast(version, CLAUDE_MIN_VERSION)) {
      return { available: false, ...(version ? { version } : {}), reason: `Claude Code ${CLAUDE_MIN_VERSION} or newer is required` };
    }
    return (await this.auth()) === false ? { available: false, version, reason: SIGNED_OUT } : { available: true, version };
  }

  capabilities(): HarnessCapabilities {
    return {
      approvals: true,
      interrupt: true,
      approveForSession: true,
      denyWithMessage: true,
      questions: true,
      steer: true,
      fork: true,
      resume: true,
      listSessions: true,
      readHistory: true,
      thinking: 'text',
      subagents: 'nested',
      usage: { tokens: true, contextWindow: true, costUsd: true, rateLimits: true },
      commands: 'slash',
      mcpControl: true,
      // Every Claude model takes images; the SDK lists no input kinds per model.
      images: true,
      stopSubagent: true,
      // Over a helper only: it searches the session's directory on the session's host.
      fileMentions: this.broker !== null,
      ...(this.checkpoints ? { rewind: 'files' as const } : {}),
      // `/cd`: the binary moves its session there first (`set_cwd`), then main restarts it there resuming.
      ...(this.movesDirectory() ? { changeDirectory: 'relocate' as const } : {}),
    };
  }

  /**
   * `/cd` is on offer: over a helper (main restarts the session in the new directory) with an SDK whose runtime can ask
   * the binary to move its session record (`setCwd`). The binary's own `/cd` is a terminal dialog and never offered.
   */
  private movesDirectory(): boolean {
    return this.broker !== null && typeof (this.query as unknown as { setCwd?: unknown } | null)?.setCwd === 'function';
  }

  /** `@` mention: the files of the session's directory matching `query` (paths only; Claude reads `@path` itself). */
  searchFiles(query: string): Promise<MentionSearch> {
    return searchMentionFiles(this.broker?.client, this.cwd, query);
  }

  listSessions(cwd: string, opts?: { archived?: boolean }): Promise<AgentSessionInfo[]> {
    return this.sessions.list(cwd, opts);
  }

  /**
   * Through the SDK on this machine. The SDK finds the session in this directory's transcripts and in those of every
   * git worktree of its repository, so the caller checks that no tab of any project holds it.
   */
  async sessionAction(cwd: string, id: string, action: AgentSessionAction): Promise<void> {
    if (!this.sessions.action) throw new Error('Claude cannot archive or delete sessions here');
    await this.sessions.action(id, cwd, action);
  }

  async start(
    opts: {
      cwd: string;
      resume?: string;
      onSpawn?: (pid: number) => void;
      /** Run over an attach to a binary the helper already runs (H13), from sequence `from`. */
      broker?: { client: BrokerClient; id: string; from: number; sessionId: string; allowBypass?: boolean; fresh?: boolean; fork?: string };
      permissions?: StartOptions['permissions'];
    },
    emit: Emit,
  ): Promise<void> {
    // The pane's own `/cd` heads every command list where the session can move (`movesDirectory`).
    this.emit = (e) => emit(e.type === 'commands' && this.movesDirectory() ? { ...e, commands: [CD_COMMAND, ...e.commands] } : e);
    if (opts.broker) this.broker = { client: opts.broker.client, id: opts.broker.id };
    const wanted = opts.permissions?.permissionMode ?? LAUNCH_PERMISSION_MODE;
    if (!isClaudePermissionMode(wanted)) throw new Error('that permission mode is not on offer');
    // Over a broker the helper started the binary (and says whether bypass was allowed); here the SDK does.
    this.allowBypass = opts.broker ? opts.broker.allowBypass === true : wanted === 'bypassPermissions';
    // A fork is a new session that starts with its source's conversation: the source's history is what it shows.
    const fork = opts.resume === undefined ? opts.broker?.fork : undefined;
    const shown = opts.resume ?? fork;
    // A view attaching again to a binary that already runs (the manager says which). Its subagents that run in the
    // background may still run: the replay leaves them running, through this view's own mapper, until the binary's set
    // of live tasks trues them up. A fork's history is its source's, whose tasks this binary never ran.
    const reattach = opts.broker?.fresh === false;
    const live = reattach && opts.resume !== undefined ? { mapper: this.mapper } : undefined;
    if (reattach) {
      this.trueUpPending = true;
      this.seenStarted = new Set();
    }
    if (shown) {
      // The earlier conversation, so the pane is not empty. A session that cannot be read still
      // resumes, with a notice saying why; one with no transcript yet has nothing to show.
      try {
        if (opts.broker && (opts.broker.client.remote || opts.broker.client.profileBound)) {
          // The host helper reads the transcript in the broker's home.
          const { messages, total, totalExact } = await opts.broker.client.claudeHistory(opts.cwd, shown);
          const omitted = Math.max(0, total - messages.length);
          for (const event of historyEvents(messages as StoredMessage[], omitted, totalExact === false, live)) emit(event);
        } else {
          for (const event of historyEvents(await this.sessions.history(shown, opts.cwd), 0, false, live)) emit(event);
        }
      } catch (err) {
        emit({ type: 'notice', level: 'warn', code: 'history', text: reportHistoryFailure('claude', shown, err) });
        // A replay that failed part way showed nothing, but its mapper holds rows and task ids: start this view's mapper
        // again, so the true-up gives every live subagent a row of its own instead of matching one never shown.
        if (live) this.mapper = new ClaudeMapper();
      }
    }
    const rejected = opts.broker?.client.profileBound ? [] : rejectedMcpServers(opts.cwd);
    this.setup = { ...this.setup, notLoaded: rejected.map((n) => `MCP server ${n}: rejected in your settings`) };
    this.cwd = opts.cwd;
    this.sessionId = opts.resume ?? opts.broker?.sessionId ?? randomUUID();
    const query = await this.queryFn({
      prompt: this.prompts,
      options: {
        cwd: opts.cwd,
        // A fork names its own new session id (the helper's argv is the same, `brokerArgv.test.ts`).
        ...(opts.resume ? { resume: opts.resume } : fork ? { resume: fork, forkSession: true, sessionId: this.sessionId } : { sessionId: this.sessionId }),
        permissionMode: LAUNCH_PERMISSION_MODE,
        ...(this.allowBypass ? { allowDangerouslySkipPermissions: true } : {}),
        disallowedTools: ['EnterPlanMode'],
        settingSources: ['user', 'project', 'local'],
        persistSession: true,
        includePartialMessages: true,
        // Backups of the files the session edits, so Rewind can restore them (docs/design/agent-pane-controls.md
        // "Rewind"). Over a broker the helper sets the same variable (`claudeFixedEnv`, `claude-broker-argv.json`).
        enableFileCheckpointing: true,
        // The pane stops one subagent itself (the Subagents area's Stop, `stopSubagent`). Declaring it makes Interrupt
        // spare running background agents and workflows; `interrupt` stops the ones the pane offers no Stop for.
        // The first client to initialize a binary decides: one started by an older app keeps Interrupt as it was.
        perTaskStopAffordance: true,
        // Replaces the environment, so it is carried over. Asks for session_state_changed.
        // The entrypoint is recorded in every transcript line. The SDK's default, sdk-ts, is
        // filtered out of the terminal's own resume list, so a session started here would be
        // invisible there; a pane is an interactive session, so it records what a terminal does.
        env: { ...process.env, CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1', CLAUDE_CODE_ENTRYPOINT: 'cli' },
        systemPrompt: { type: 'preset', preset: 'claude_code' },
        // The host's own CLI, never a shipped one (`CLAUDE_EXECUTABLE`).
        pathToClaudeCodeExecutable: CLAUDE_EXECUTABLE,
        canUseTool: this.canUseTool,
        // Its own process group, so its MCP servers and hooks end with it.
        spawnClaudeCodeProcess: (o: ClaudeSpawnOptions): SpawnedProcess => {
          if (this.stopped) throw new Error('the session was stopped');
          // The binary is in the helper: this object is a view of it; kill() only detaches.
          if (opts.broker) return brokerProcess(opts.broker.client, opts.broker.id, opts.broker.from) as unknown as SpawnedProcess;
          const child = spawnGroup(o.command, o.args, {
            cwd: o.cwd,
            env: o.env,
            signal: o.signal,
            stdio: ['pipe', 'pipe', 'ignore'],
          });
          child.stdin!.on('error', () => {});
          this.child = child;
          if (child.pid !== undefined) opts.onSpawn?.(child.pid);
          return child as unknown as SpawnedProcess;
        },
        onElicitation: (request, o) => new Promise<ElicitationResult>((resolve) => this.elicit(request, o.signal, resolve)),
      },
    });
    this.query = query;
    void this.consume(query);
    const init = await query.initializationResult();
    const mode = (init as { current_permission_mode?: string }).current_permission_mode;
    // A new binary starts in the launch mode. A view attaching again to a running one (the manager
    // says which) keeps the mode it was last set to, which must still be one the pane offers; it
    // never applies a requested one, so no restore enters a mode the user did not choose for it.
    this.reattached = reattach;
    // A CLI that predates the set of live tasks at initialize sends none: the replayed subagents are then taken for
    // ended (as before the true-up) after a short wait, never left waiting.
    if (this.trueUpPending && !this.stopped) {
      this.trueUpTimer = setTimeout(() => this.trueUp(null), this.trueUpWaitMs);
      this.trueUpTimer.unref?.();
    }
    if (mode && mode !== LAUNCH_PERMISSION_MODE && !(reattach && this.offered(mode))) throw new Error(this.modeMessage(mode));
    if (mode && isClaudePermissionMode(mode)) this.mode = mode;
    this.setup = { ...this.setup, permissionMode: this.mode };
    if (!reattach && wanted !== this.mode) {
      if (wanted === 'bypassPermissions' && !this.allowBypass) {
        this.emit({ type: 'notice', level: 'warn', code: 'permission-mode', text: `${BYPASS_NEEDS_START}. The session asks instead.` });
        if (this.mode !== LAUNCH_PERMISSION_MODE) await this.applyMode(LAUNCH_PERMISSION_MODE);
      } else {
        await this.applyStartMode(wanted);
      }
    }
    this.flagChoices.init(init);
    this.flagChoices.commands(init.commands);
    this.emit({ type: 'commands', commands: toAgentCommands(init.commands) });
    this.modelRows = (init.models ?? []).map((m) => ({
      id: m.value,
      label: m.displayName || m.value,
      ...(m.description ? { description: m.description } : {}),
      ...(m.resolvedModel ? { resolved: m.resolvedModel } : {}),
      efforts: m.supportsEffort === false ? [] : (m.supportedEffortLevels ?? []),
      fast: m.supportsFastMode === true,
    }));
    this.publishSession();
    this.publishModels();
    this.publishSettings();
    this.started = true;
    if (!this.setup.model) void this.fillModel(query);
    void this.probeCheckpoints(query);
    void this.readApplied();
    void this.refreshLimits(query);
    // Not awaited: servers connect in the background.
    void this.watchMcp(query);
    void this.auth().then((ok) => {
      if (ok === false && !this.stopped) this.emit({ type: 'notice', level: 'warn', code: 'signed-out', text: SIGNED_OUT });
    });
  }

  /** The offered row the session's model is, by alias or full id; the model itself when none is. */
  private publishModels(): void {
    if (this.modelRows.length === 0) return;
    const cur = this.setup.model;
    const row = this.modelRows.find((m) => m.id === cur || m.resolved === cur);
    const models = this.modelRows.map(({ id, label, description }) => ({ id, label, ...(description ? { description } : {}) }));
    if (!row && cur) models.unshift({ id: cur, label: cur });
    this.emit({ type: 'models', models, ...(row ? { current: row.id } : cur ? { current: cur } : {}) });
  }

  /**
   * Titles the session where its transcript is: the host's helper for a remote session (this
   * machine has no such file), else the SDK. A session with no saved turn has no transcript to
   * hold a title yet: the title is kept and written when the next turn ends. Both writes take the
   * title cleaned by the one rule (`checkSessionTitle`), so a local and a remote session store the
   * same text (the SDK itself only trims).
   */
  async rename(name: string): Promise<void> {
    const checked = checkSessionTitle(name);
    if ('refused' in checked) throw new Error(checked.text);
    const title = checked.title;
    this.pendingTitle = null;
    if (await this.writeTitle(title)) return;
    this.pendingTitle = title;
    this.emit({ type: 'notice', level: 'info', code: 'rename', text: 'The session takes this name when its first turn is saved' });
  }

  /** One title write at a time, in the order asked, so a later rename is never overwritten by an earlier one. */
  private writeTitle(name: string): Promise<boolean> {
    const broker = this.broker;
    const write = (): Promise<boolean> =>
      broker && (broker.client.remote || broker.client.profileBound)
        ? broker.client.claudeRename(this.cwd, this.sessionId, name)
        : this.sessions.rename(this.sessionId, this.cwd, name);
    const run = this.titleWrites.then(write, write);
    this.titleWrites = run.catch(() => false);
    return run;
  }

  /** A title given before the session had a transcript, written once a turn has ended. */
  private async applyPendingTitle(): Promise<void> {
    const title = this.pendingTitle;
    if (!title || this.stopped) return;
    try {
      if ((await this.writeTitle(title)) && this.pendingTitle === title) this.pendingTitle = null;
    } catch (err) {
      if (this.pendingTitle !== title) return;
      this.pendingTitle = null;
      this.emit({ type: 'notice', level: 'warn', code: 'rename', text: `The session could not be renamed: ${(err as Error).message}` });
    }
  }

  /**
   * The first step of a `/cd` (docs/design/agent-pane-controls.md "Change directory"): the binary's own `set_cwd`
   * control request (the SDK's runtime has `setCwd`; its types do not list it, as `getSettings`) moves the running
   * session and its transcript to `path`, so a resume there finds the conversation. The binary refuses while a turn
   * runs, a path that is not a directory, one a `Cd(...)` rule blocks, and a directory Claude Code has not trusted
   * (`needs_trust`): the pane never accepts trust for it (that writes Claude's own config). A move to another directory
   * than `path`, or one that left the transcript behind, is moved back and refused; a move back that the binary does
   * not confirm (any other answer than "in `from`, transcript with it", or no answer) is `ChangeDirectoryStranded`, and
   * the host stops the session. The same directory asked again (the binary is there already) answers `changed: false`.
   */
  async changeDirectory(path: string): Promise<void> {
    const query = this.query as unknown as { setCwd?: (path: string) => Promise<unknown> } | null;
    if (!query || typeof query.setCwd !== 'function') throw new Error(SET_CWD_UNSUPPORTED);
    const from = this.cwd;
    const answer = parseSetCwd(await query.setCwd(path));
    if (answer.status === 'needs_trust') throw new Error(needsTrustText(answer.directory || path));
    if (answer.status === 'rejected') throw new Error(answer.message || `Claude refused to move to ${path}`);
    if (answer.status !== 'ok') throw new Error('Claude did not say whether it moved; the directory is unchanged');
    if (answer.cwd !== path || answer.transcriptRelocated === false) {
      // Never left somewhere main did not check, nor with the conversation in the old directory: moved back.
      if (answer.changed) {
        const back = await query.setCwd(from).then(parseSetCwd, () => ({ status: 'unknown' as const }));
        if (back.status !== 'ok' || back.cwd !== from || back.transcriptRelocated === false) {
          throw new ChangeDirectoryStranded(strandedText(answer.cwd || path, path, from));
        }
      }
      throw new Error(
        answer.cwd !== path
          ? `Claude moved to ${answer.cwd || 'another directory'} instead of ${path}, so it was moved back`
          : 'Claude could not move the conversation with the session, so it was moved back',
      );
    }
    this.cwd = path;
  }

  async setModel(model: string): Promise<void> {
    const row = this.modelRows.find((m) => m.id === model);
    if (!row || !this.query) throw new Error('that model is not on offer');
    await this.query.setModel(model);
    this.setup = { ...this.setup, model: row.resolved ?? row.id };
    if (!row.efforts.includes(this.chosen['effort']!)) this.chosen['effort'] = SETTING_DEFAULT;
    if (!row.fast) this.chosen['fast'] = SETTING_DEFAULT;
    this.publishSession();
    this.publishModels();
    this.publishSettings();
    // The new model may have its own configured effort (`modelSettings`): applied once the binary says what it runs.
    await this.readApplied();
  }

  /** The offered row of the session's model, by alias or full id. */
  private currentRow(): (typeof this.modelRows)[number] | undefined {
    const cur = this.setup.model;
    return this.modelRows.find((m) => m.id === cur || m.resolved === cur);
  }

  /**
   * Ask the binary what it will use for effort: `get_settings` answers `applied.effort` (after env overrides,
   * session state, org caps and model support) and the settings layers it read on its host (so a remote session's
   * are the host's, with `CLAUDE_CONFIG_DIR` honoured). A session-level choice made before this view attached shows
   * as a flag layer. The control then names the level in use. The SDK's types do not list the call (the runtime
   * has it), so it is optional here: a binary or SDK without it, or an answer of another shape, leaves the control
   * on what it knows. Then the configured default is applied when the session does not run it yet.
   */
  private async readApplied(): Promise<void> {
    const query = this.query as unknown as { getSettings?: () => Promise<unknown> } | null;
    if (!query || typeof query.getSettings !== 'function' || this.stopped) return;
    const read = ++this.settingsRead;
    try {
      const s = (await query.getSettings()) as {
        applied?: { effort?: unknown; model?: unknown };
        sources?: unknown;
      } | null;
      // A newer read was asked (after a choice or a model change): this answer may predate it, so the newer one decides.
      if (read !== this.settingsRead) return;
      const applied = s?.applied?.effort;
      const reported = typeof applied === 'string' && applied.length > 0 ? applied : null;
      let changed = reported !== this.reportedEffort;
      this.reportedEffort = reported;
      const sources = Array.isArray(s?.sources) ? (s.sources as Array<{ source?: unknown; settings?: unknown }>) : null;
      if (sources) {
        const layers = configLayersOf(sources);
        changed ||= JSON.stringify(layers) !== JSON.stringify(this.configLayers);
        this.configLayers = layers;
      }
      // The binary names its model: the controls need it, and the context-usage read may not have answered yet.
      if (typeof s?.applied?.model === 'string' && s.applied.model.length > 0 && !this.setup.model) this.adoptModel(s.applied.model);
      // An effort or fast mode set for the session before this view attached (a reattach): adopt it, so the
      // control shows it as chosen. `max` is session-only and never appears in a layer; it shows as the applied value.
      const flag = sources?.find((x) => x?.source === 'flagSettings')?.settings as { effortLevel?: unknown; fastMode?: unknown } | undefined;
      const row = this.currentRow();
      if (this.reattached && typeof flag?.effortLevel === 'string' && this.chosen['effort'] === SETTING_DEFAULT && row?.efforts.includes(flag.effortLevel)) {
        this.chosen['effort'] = flag.effortLevel;
        changed = true;
      }
      if (this.reattached && typeof flag?.fastMode === 'boolean' && this.chosen['fast'] === SETTING_DEFAULT && row?.fast) {
        this.chosen['fast'] = flag.fastMode ? 'on' : 'off';
        changed = true;
      }
      // The same for an output style, advisor or auto-compact size an earlier view chose.
      if (this.reattached && this.flagChoices.adopt(flag as Record<string, unknown> | undefined)) changed = true;
      if (changed) this.publishSettings();
    } catch {
      this.debug('could not read the applied effort');
      return;
    }
    await this.applyConfigured();
  }

  /**
   * Run the session at the level Claude's own settings name for this model, as the terminal would: the SDK binary
   * starts at the model's default instead (probed: `applied.effort` stayed `medium` with `effortLevel: high` in
   * the user settings). Sent as the session's flag layer, so nothing is written to a settings file; once per
   * model, only on a binary this view started, and never over a choice made (or being made) here: `setSetting`
   * records the choice before it sends it. A model switch to one with no configured level takes back the level this
   * adapter sent for the previous model (the flag layer carries over), so the new model runs its own default.
   */
  private async applyConfigured(): Promise<void> {
    const row = this.currentRow();
    if (!row || this.reattached || !this.query || this.stopped || this.configLayers === null || this.configAppliedFor === row.id) return;
    this.configAppliedFor = row.id;
    const patch: { effortLevel?: 'low' | 'medium' | 'high' | 'xhigh' | null; fastMode?: boolean } = {};
    const configured = configuredEffort(this.configLayers, row);
    const effort = configured && row.efforts.includes(configured) ? configured : null;
    if (this.chosen['effort'] === SETTING_DEFAULT) {
      if (effort && effort !== this.reportedEffort) patch.effortLevel = effort as 'low' | 'medium' | 'high' | 'xhigh';
      else if (!effort && this.configEffortSent) patch.effortLevel = null;
    }
    if (row.fast && this.chosen['fast'] === SETTING_DEFAULT && configuredFast(this.configLayers)) patch.fastMode = true;
    if (Object.keys(patch).length === 0) return;
    try {
      await this.query.applyFlagSettings(patch);
    } catch {
      this.debug('could not apply the configured effort');
      return;
    }
    // A choice made while this was in flight was sent after it, so the flag layer holds the user's level.
    if ('effortLevel' in patch && this.chosen['effort'] === SETTING_DEFAULT) this.configEffortSent = patch.effortLevel !== null;
    await this.readApplied();
  }

  /** Whether the pane offers this mode in this session. */
  private offered(mode: string): mode is ClaudePermissionMode {
    return isClaudePermissionMode(mode) && (mode !== 'bypassPermissions' || this.allowBypass);
  }

  /** The permission mode picker: every mode the session can take, with the one it runs in. */
  private permissionSetting(): AgentSetting {
    return {
      id: PERMISSION_SETTING.claude,
      label: 'Permissions',
      choices: CLAUDE_PERMISSION_MODES.filter((m) => this.offered(m)).map((m) => {
        const tone = permissionTone(PERMISSION_SETTING.claude, m);
        return { id: m, label: PERMISSION_LABELS[m]!, description: PERMISSION_DESCRIPTIONS[m]!, ...(tone ? { tone } : {}) };
      }),
      current: this.mode,
      ...(this.allowBypass ? {} : { note: BYPASS_NEEDS_START }),
    };
  }

  /**
   * The start's own set of the mode a new session is asked to run in. A binary or an account that does not take it
   * (the SDK rejects the control: `auto`, the shipped default, is not available everywhere) leaves the session in the
   * launch mode, which asks, and says so: a start never fails because a looser mode is not available, and the session
   * never runs in a mode other than the one shown. A report of another mode afterwards still ends the session.
   */
  private async applyStartMode(wanted: ClaudePermissionMode): Promise<void> {
    try {
      await this.applyMode(wanted);
    } catch (err) {
      if (!(err instanceof ModeRefused)) throw err;
      this.emit({
        type: 'notice',
        level: 'warn',
        code: 'permission-mode',
        text: `Claude did not take the ${PERMISSION_LABELS[wanted] ?? wanted} mode (${err.message.replace(/\s+/g, ' ').trim().slice(0, 160) || 'no reason given'}): this session asks before tools that are not already allowed (Ask).`,
      });
    }
  }

  /**
   * Put the session in `target` with the SDK's own control (session only; nothing is written). The
   * harness answers with the mode now in effect: anything but `target` or `default` ends the session.
   * A control the harness rejects changes nothing and throws {@link ModeRefused}.
   */
  private async applyMode(target: ClaudePermissionMode): Promise<void> {
    const query = this.query;
    if (!query) throw new Error('the session is not running');
    if (!this.offered(target)) throw new Error(target === 'bypassPermissions' ? BYPASS_NEEDS_START : 'that permission mode is not on offer');
    this.accepting.add(target);
    let now: string;
    try {
      now = (await query.setPermissionMode(target))?.mode ?? target;
    } catch (err) {
      throw new ModeRefused(err instanceof Error ? err.message : String(err));
    } finally {
      this.accepting.delete(target);
    }
    if (now !== target && now !== LAUNCH_PERMISSION_MODE) {
      // During a start the throw ends it; in a running session the session ends here.
      if (this.started) this.end(this.modeMessage(now));
      throw new Error(this.modeMessage(now));
    }
    if (now !== target) {
      this.emit({ type: 'notice', level: 'warn', code: 'permission-mode', text: `Claude kept asking: "${target}" was not applied.` });
    }
    if (now === 'plan' && this.mode !== 'plan') this.beforePlan = this.mode;
    if (now !== 'plan') this.beforePlan = null;
    this.mode = now as ClaudePermissionMode;
    this.setup = { ...this.setup, permissionMode: this.mode };
    this.publishSession();
    this.publishSettings();
  }

  /**
   * A mode the harness reported: the one asked for (or one in flight) is fine; `default` is adopted
   * (it asks for everything not already allowed); anything else is a violation.
   */
  private reportedMode(mode: string): boolean {
    if (mode === this.mode || this.accepting.has(mode)) return true;
    // Leaving plan mode (an approved ExitPlanMode) returns to the mode the user chose before it.
    const leftPlan = this.mode === 'plan' && mode === this.beforePlan;
    if (mode !== LAUNCH_PERMISSION_MODE && !leftPlan) return false;
    this.mode = mode as ClaudePermissionMode;
    this.beforePlan = null;
    this.setup = { ...this.setup, permissionMode: this.mode };
    this.emit({
      type: 'notice',
      level: 'info',
      code: 'permission-mode',
      text: leftPlan ? `Claude left plan mode and runs in "${mode}" again.` : 'Claude switched back to asking for approval.',
    });
    this.publishSession();
    this.publishSettings();
    return true;
  }

  /**
   * The settings the session's current model supports. Each names the value in use, never a "default": the
   * level chosen here, else the one Claude's settings name for the model (applied at start), else the one the
   * binary reports; fast mode is off unless chosen or set in the settings.
   */
  private currentSettings(): AgentSetting[] {
    const row = this.currentRow();
    const settings: AgentSetting[] = [this.permissionSetting()];
    const flags = this.flagChoices.settings(this.configLayers, row, (id) => this.modelRows.find((m) => m.id === id)?.label ?? id);
    if (!row) return [...settings, ...flags];
    if (row.efforts.length > 0) {
      const chosen = this.chosen['effort'] !== SETTING_DEFAULT ? this.chosen['effort']! : null;
      const configured = this.configLayers ? configuredEffort(this.configLayers, row) : null;
      const shown = effortShown(row.efforts, { chosen, configured, reported: this.reportedEffort, reattached: this.reattached });
      settings.push({
        id: 'effort',
        label: 'Effort',
        choices: row.efforts.map((e) => ({ id: e, label: e === shown.current ? shown.label : e })),
        current: shown.current,
      });
    }
    if (row.fast) {
      const configured = this.configLayers !== null && configuredFast(this.configLayers);
      settings.push({
        id: 'fast',
        label: 'Fast mode',
        choices: [
          { id: 'on', label: 'On' },
          { id: 'off', label: 'Off' },
        ],
        current: this.chosen['fast'] !== SETTING_DEFAULT ? this.chosen['fast']! : configured ? 'on' : 'off',
      });
    }
    return [...settings, ...flags];
  }

  private publishSettings(): void {
    this.emit({ type: 'settings', settings: this.currentSettings() });
  }

  async setSetting(id: string, value: string): Promise<void> {
    const setting = this.currentSettings().find((s) => s.id === id);
    if (id === PERMISSION_SETTING.claude && value === 'bypassPermissions' && !this.allowBypass) throw new Error(BYPASS_NEEDS_START);
    if (!setting || !this.query || !setting.choices.some((c) => c.id === value)) throw new Error('that setting is not on offer');
    // Session only: nothing is written to your settings files.
    if (id === PERMISSION_SETTING.claude) return this.applyMode(value as ClaudePermissionMode);
    if (FLAG_SETTING_IDS.includes(id)) return this.applyFlagChoice(id, value);
    // Recorded before it is sent: a settings read answering meanwhile must not apply the configured level over it.
    const before = { chosen: this.chosen[id]!, configEffortSent: this.configEffortSent };
    this.chosen[id] = value;
    if (id === 'effort') this.configEffortSent = false;
    try {
      if (id === 'effort') {
        await this.query.applyFlagSettings({ effortLevel: value as 'low' | 'medium' | 'high' | 'xhigh' | 'max' });
      } else {
        await this.query.applyFlagSettings({ fastMode: value === 'on' });
      }
    } catch (err) {
      // Not applied: back to what was in force, unless another choice was made meanwhile.
      if (this.chosen[id] === value) {
        this.chosen[id] = before.chosen;
        if (id === 'effort') this.configEffortSent = before.configEffortSent;
        this.publishSettings();
      }
      throw err;
    }
    this.publishSettings();
    // What the binary applied, which can differ from what was asked (an org cap, a model without that level).
    if (id === 'effort') await this.readApplied();
  }

  /** An output style, advisor or auto-compact size: recorded, then sent to the session's flag layer; taken back if refused. */
  private async applyFlagChoice(id: string, value: string): Promise<void> {
    const { patch, before } = this.flagChoices.choose(id, value, this.turnSeq);
    try {
      await this.query!.applyFlagSettings(patch);
    } catch (err) {
      this.flagChoices.restore(id, value, before);
      this.publishSettings();
      throw err;
    }
    this.publishSettings();
  }

  async mcpAction(server: string, action: McpAction): Promise<void> {
    // The SDK has no sign-in call: a server that needs one asks itself (an elicitation card).
    if (action === 'sign-in') throw new Error('Claude signs in to an MCP server only when the server asks');
    if (!this.query || !this.setup.mcp.some((m) => m.name === server)) throw new Error('no such MCP server in this session');
    if (action === 'reconnect') await this.query.reconnectMcpServer(server);
    else await this.query.toggleMcpServer(server, action === 'enable');
    void this.watchMcp(this.query);
  }

  send(text: string, images?: AgentImage[], at?: number): void {
    this.beginTurn();
    // The message's own uuid is its rewind point; a message folded into a running turn (steer) gets none.
    const point = randomUUID();
    this.prompts.push(text, undefined, images, point);
    if (at !== undefined) this.emit({ type: 'rewind-point', point, at });
  }

  /**
   * Whether the binary keeps file checkpoints: a dry run for an id no message has. An older helper's binary (or an
   * administrator's setting) answers "not enabled", and no Rewind is offered.
   */
  private async probeCheckpoints(query: Query): Promise<void> {
    if (typeof query.rewindFiles !== 'function') return;
    try {
      const on = checkpointingFrom(await query.rewindFiles(randomUUID(), { dryRun: true }));
      if (on === null) this.debug('rewindFiles probe: the answer says neither on nor off');
      if (on !== true || this.stopped || this.checkpoints) return;
      this.checkpoints = true;
      this.publishSession();
    } catch (err) {
      this.debug(`rewindFiles probe failed: ${errorText(err)}`);
    }
  }

  /**
   * Restore the files to how they were before the message `point` (its uuid). The dry run is asked again on an
   * apply, and nothing is restored when it differs from what the user confirmed (`expect`).
   */
  async rewind(point: string, mode: 'preview' | 'apply', expect?: AgentRewindPreview): Promise<AgentRewindPreview> {
    const query = this.query;
    if (!query || !this.checkpoints) throw new Error('This session keeps no file checkpoints');
    if (this.turnId) throw new Error('A turn is running');
    const preview = previewFrom(await query.rewindFiles(point, { dryRun: true }));
    if (mode === 'preview') return preview;
    if (!expect || !sameFiles(preview, expect)) throw new Error(CHANGED_SINCE_CONFIRM);
    if (preview.files!.length === 0) throw new Error('Nothing to restore: no file changed since this message');
    if (this.turnId || this.stopped) throw new Error('A turn started; nothing was rewound');
    let result: Awaited<ReturnType<Query['rewindFiles']>>;
    try {
      result = await query.rewindFiles(point);
    } catch (err) {
      // Thrown while rewinding (not a refusal): what it wrote before is not reported, so the transcript lists them.
      this.emit({ type: 'notice', level: 'warn', code: 'rewound', text: failedText(errorText(err), preview.files!, this.cwd) });
      throw new Error(`Claude's rewind failed (${errorText(err)}); some files may already be rewound: check them`);
    }
    if (!result.canRewind) throw new Error(result.error || 'Claude could not restore the files');
    const done: AgentRewindPreview = { ...preview, skippedLinks: result.skippedLinks ?? 0 };
    this.emit({ type: 'notice', level: done.skippedLinks ? 'warn' : 'info', code: 'rewound', text: restoredText(done, this.cwd) });
    return done;
  }

  /** Folded into the running turn at its next step (priority 'next'), not an interrupt. */
  async steer(text: string, images?: AgentImage[]): Promise<void> {
    if (!this.turnId) throw new Error('no turn is running');
    this.prompts.push(text, 'next', images);
  }

  async interrupt(): Promise<void> {
    this.declineWhere((p) => p.turn !== null && p.turn === this.turnId);
    // With no turn running there is nothing to interrupt, and nothing may stay latched.
    if (!this.turnId) return;
    this.interrupted = true;
    const query = this.query;
    await query?.interrupt();
    // The binary spares background agents and workflows on an interrupt (`perTaskStopAffordance`). A subagent the
    // pane shows running keeps going and has its own Stop; every other one, and every workflow, is stopped here as
    // an interrupt stopped them before the declaration (the pane has no other way to stop it).
    for (const [task, type] of this.background) {
      if (!INTERRUPT_STOPS.has(type) || this.mapper.showsRunning(task)) continue;
      // A view attached again stops no subagent from before it attached that it does not show running (an older CLI
      // sent no set to true it up): it may still run while the pane shows it ended, and the pane offers no Stop for it.
      if (type === 'local_agent' && this.seenStarted && !this.seenStarted.has(task)) continue;
      void query?.stopTask(task).catch((err: unknown) => this.debug(`stopTask ${task} after interrupt failed: ${errorText(err)}`));
    }
  }

  /** Stop one running subagent: `stopTask` of its task. The harness reports its end (`task_notification` stopped). */
  async stopSubagent(itemId: string): Promise<void> {
    const task = this.mapper.taskOf(itemId);
    if (!task) throw new Error('it is not running, or Claude has not reported its task yet');
    if (!this.query) throw new Error('the session is not running');
    await this.query.stopTask(task);
  }

  approve(requestId: string, choiceId: string, message?: string): void {
    const p = this.pending.get(requestId);
    if (p?.type === 'elicitation' && p.url !== undefined) return this.answerUrl(requestId, p, p.url, choiceId);
    if (p?.type !== 'tool') throw new Error('no such approval request');
    const choice = p.choices.find((c) => c.id === choiceId);
    if (!choice) throw new Error('not one of the choices of this request');
    this.pending.delete(requestId);
    const toolUseID = p.toolUseId;
    if (choice.scope === 'once') {
      p.done({ behavior: 'allow', updatedInput: p.input, toolUseID, decisionClassification: 'user_temporary' });
    } else if (choice.scope === 'session') {
      p.done({
        behavior: 'allow',
        updatedInput: p.input,
        updatedPermissions: p.rules,
        toolUseID,
        decisionClassification: 'user_temporary',
      });
    } else {
      this.mapper.markDeclined(toolUseID);
      const cancel = choice.scope === 'cancel';
      if (cancel && this.turnId && p.turn === this.turnId) this.interrupted = true;
      p.done({
        behavior: 'deny',
        message: message?.trim() || DENIED,
        ...(cancel ? { interrupt: true } : {}),
        toolUseID,
        decisionClassification: 'user_reject',
      });
    }
  }

  answer(requestId: string, answers: Record<string, string[]>): void {
    const p = this.pending.get(requestId);
    if (p?.type === 'elicitation' && p.form) {
      // Checked against the server's schema first: an answer that does not fit leaves the request waiting.
      const content = formContent(p.form, answers);
      this.pending.delete(requestId);
      return p.done({ action: 'accept', content });
    }
    if (p?.type !== 'question') throw new Error('no such question');
    // Keyed by question TEXT; multi-select answers are comma separated.
    const byText: Record<string, string> = {};
    for (const q of p.questions) {
      const picked = answers[q.id];
      if (picked?.length) byText[q.text] = picked.join(', ');
    }
    this.pending.delete(requestId);
    p.done({
      behavior: 'allow',
      updatedInput: { ...p.input, answers: byText },
      toolUseID: p.toolUseId,
      decisionClassification: 'user_temporary',
    });
  }

  decline(requestId: string): void {
    const p = this.pending.get(requestId);
    if (!p) throw new Error('no such request');
    this.pending.delete(requestId);
    this.refuse(p);
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.trueUpTimer) clearTimeout(this.trueUpTimer);
    this.trueUpTimer = null;
    // Over a broker this is a detach: an approval that is waiting stays waiting in the
    // binary (a reattach is asked again). A lost channel, a failed start and an app quit
    // all end here and none of them is the user's answer.
    if (!this.broker) this.declineWhere(() => true);
    this.dropped.report();
    // Let the SDK write the declines before its stream closes.
    await new Promise((r) => setImmediate(r));
    this.prompts.end();
    this.query?.close();
    if (this.child) await stopGroup(this.child, STOP_TIMES.claude);
  }

  /**
   * End the session itself: this view, then the binary in the helper. The only way a broker
   * session ends. `stop()` alone only detaches (a lost channel, a failed start and an app
   * quit all end in `stop()`, and none of them may end the session).
   */
  async stopSession(): Promise<void> {
    if (this.broker && !this.stopped) this.declineWhere(() => true);
    await this.stop();
    if (this.broker) await this.broker.client.stop(this.broker.id);
  }

  private refuse(p: Pending): void {
    if (p.type === 'elicitation') return p.done({ action: 'decline' });
    this.mapper.markDeclined(p.toolUseId);
    p.done({ behavior: 'deny', message: DENIED, toolUseID: p.toolUseId, decisionClassification: 'user_reject' });
  }

  /** Only an interrupt or a stop (both explicit user actions) reach this. */
  private declineWhere(match: (p: Pending) => boolean): void {
    for (const [requestId, p] of [...this.pending]) {
      if (!match(p)) continue;
      this.pending.delete(requestId);
      this.refuse(p);
      this.emit({ type: 'resolved', requestId, outcome: 'declined' });
    }
  }

  /**
   * An MCP server asks for input. A form whose schema the card can show becomes a question card; a URL request whose
   * address may be opened becomes an "Open in browser" card showing the checked address apart from the server's text;
   * anything else (another mode, a form the card cannot show) is offered for Decline only. Nothing is answered without
   * the user.
   */
  private elicit(request: ElicitationRequest, signal: AbortSignal, resolve: (r: ElicitationResult) => void): void {
    const server = request.serverName;
    if (request.mode === 'url') {
      // A remote session's loopback is that host's, not this computer's: only https there.
      const checked: ReturnType<typeof checkExternalUrl> = this.openUrl
        ? checkExternalUrl(request.url, { loopback: this.broker?.client.remote !== true })
        : { error: 'this view cannot open pages' };
      if ('url' in checked) {
        const requestId = this.register({ type: 'elicitation', url: checked.url, done: resolve }, signal);
        if (!requestId) return resolve({ action: 'cancel' });
        if (typeof request.elicitationId === 'string') this.urlElicitations.add(request.elicitationId);
        const card = urlRequestCard(server, request.message, checked);
        this.emit({ type: 'approval', requestId, kind: 'open-url', title: card.title, detail: card.detail, link: card.link, choices: URL_CHOICES });
        return;
      }
      return this.unsupportedElicitation(server, request.message, `The page is not opened: ${checked.error}.`, signal, resolve);
    }
    // Only a form (named, or the default mode) is read as one; a mode this build does not know is not.
    if (request.mode !== undefined && request.mode !== 'form') {
      return this.unsupportedElicitation(server, request.message, 'Its kind of request is not one this view can show.', signal, resolve);
    }
    const form = parseElicitationForm(request.requestedSchema);
    if (!form) return this.unsupportedElicitation(server, request.message, 'Its form is not one this view can show.', signal, resolve);
    const requestId = this.register({ type: 'elicitation', form, done: resolve }, signal);
    if (!requestId) return resolve({ action: 'cancel' });
    const card = formRequestCard(server, request.message);
    this.emit({ type: 'question', requestId, blocking: true, questions: formQuestions(form), title: card.title, ...(card.detail ? { detail: card.detail } : {}) });
  }

  private unsupportedElicitation(server: string, message: string, why: string, signal: AbortSignal, resolve: (r: ElicitationResult) => void): void {
    const requestId = this.register({ type: 'elicitation', done: resolve }, signal);
    if (!requestId) return resolve({ action: 'cancel' });
    this.emit({
      type: 'approval',
      requestId,
      kind: 'unsupported',
      title: `MCP server "${cleanServerText(server, ELICIT_LABEL_LIMIT)}" asks for input this view cannot show`,
      detail: [cleanServerText(message, ELICIT_MESSAGE_LIMIT, true), why].filter(Boolean).join('\n'),
      choices: [],
    });
  }

  /**
   * "Open in browser": the page opens in the system browser and only then does the server hear `accept`; a page that
   * could not be opened answers `cancel`. "Decline" declines.
   */
  private answerUrl(requestId: string, p: Pending & { type: 'elicitation' }, url: string, choiceId: string): void {
    if (choiceId !== 'open' && choiceId !== 'decline') throw new Error('not one of the choices of this request');
    this.pending.delete(requestId);
    if (choiceId === 'decline') return p.done({ action: 'decline' });
    const open = this.openUrl;
    if (!open) return p.done({ action: 'cancel' });
    void open(url).then(
      () => p.done({ action: 'accept' }),
      () => {
        p.done({ action: 'cancel' });
        if (!this.stopped) this.emit({ type: 'notice', level: 'warn', code: 'elicitation', text: 'The page could not be opened in your browser' });
      },
    );
  }

  /** Track a request and its abort; null when it was aborted before it began. */
  private register(request: NewPending, signal: AbortSignal): string | null {
    if (signal.aborted) return null;
    // Unique across hosts: a client may hold an id from before a restart.
    const requestId = `c-${randomUUID()}`;
    const known = 'toolUseId' in request ? this.toolTurn.get(request.toolUseId) : undefined;
    const p = { ...request, turn: known === undefined ? this.turnId : known } as Pending;
    this.pending.set(requestId, p);
    signal.addEventListener(
      'abort',
      () => {
        if (!this.pending.delete(requestId)) return;
        this.refuse(p);
        this.emit({ type: 'resolved', requestId, outcome: 'declined' });
      },
      { once: true },
    );
    return requestId;
  }

  private readonly canUseTool: CanUseTool = (toolName, input, opts) =>
    new Promise<PermissionResult>((resolve) => {
      const toolUseId = opts.toolUseID;
      const aborted = (): void =>
        resolve({ behavior: 'deny', message: 'The request was withdrawn.', toolUseID: toolUseId });
      const questions = toolName === 'AskUserQuestion' ? parseQuestions(input) : null;
      if (questions) {
        const requestId = this.register({ type: 'question', input, toolUseId, questions, done: resolve }, opts.signal);
        if (!requestId) return aborted();
        this.emit({ type: 'question', requestId, itemId: toolUseId, blocking: true, questions });
        return;
      }
      // The user approves exactly what is shown, so what cannot be shown cannot be allowed.
      const shown = formatFullInput(input);
      // Only the suggested allow rules, each for this session only.
      const rules: PermissionUpdate[] = (opts.suggestions ?? []).flatMap((s) =>
        s.type === 'addRules' && s.behavior === 'allow' ? [{ ...s, destination: 'session' as const }] : [],
      );
      const choices: ApprovalChoice[] = [];
      if (shown !== null) {
        choices.push({ id: 'once', label: 'Allow once', scope: 'once' });
        if (rules.length > 0 && !opts.suppressAlwaysAllowRule) {
          const names = rules.flatMap((r) =>
            r.type === 'addRules' ? r.rules.map((x) => (x.ruleContent ? `${x.toolName}(${x.ruleContent})` : x.toolName)) : [],
          );
          choices.push({ id: 'session', label: `Allow for this session: ${names.join(', ')}`, scope: 'session' });
        }
      }
      choices.push({ id: 'deny', label: 'Deny', scope: 'deny' });
      choices.push({ id: 'cancel', label: 'Deny and stop the turn', scope: 'cancel' });
      const requestId = this.register({ type: 'tool', input, toolUseId, rules, choices, done: resolve }, opts.signal);
      if (!requestId) return aborted();
      const why = [
        opts.decisionReason ? `Reason: ${opts.decisionReason}` : '',
        opts.blockedPath ? `Path: ${opts.blockedPath}` : '',
      ].filter(Boolean);
      this.emit({
        type: 'approval',
        requestId,
        itemId: toolUseId,
        kind: shown === null ? 'unsupported' : toolName === 'Bash' ? 'command' : 'tool',
        title: opts.title ?? `Claude wants to use ${toolName}`,
        detail: [shown ?? `${toolName}: the input could not be displayed, so it cannot be allowed.`, ...why].join('\n'),
        ...(toolName === 'Bash' && shown !== null && typeof (input as { command?: unknown })?.command === 'string'
          ? { command: (input as { command: string }).command }
          : {}),
        choices,
      });
    });

  private modeMessage(mode: string): string {
    return `Stopped: the session reported permission mode "${mode}", not "${this.mode}".`;
  }

  private publishSession(): void {
    this.emit({
      type: 'session',
      sessionId: this.sessionId,
      harness: 'claude',
      ...(this.setup.model ? { model: this.setup.model } : {}),
      capabilities: this.capabilities(),
      setup: this.setup,
    });
  }

  private async watchMcp(query: Query): Promise<void> {
    let last = '';
    for (let attempt = 0; attempt < 15 && !this.stopped; attempt += 1) {
      let servers: McpServerStatus[];
      try {
        servers = await query.mcpServerStatus();
      } catch {
        return this.debug('could not read MCP server status');
      }
      // Names and states only: a server's config carries env and header values.
      const mcp = servers.map((s) => ({ name: s.name, state: mcpState(s.status) }));
      const next = JSON.stringify(mcp);
      if (next !== last) {
        last = next;
        this.setup = { ...this.setup, mcp };
        this.publishSession();
      }
      if (!servers.some((s) => s.status === 'pending')) return;
      await new Promise((r) => setTimeout(r, this.statusDelayMs).unref?.());
    }
  }

  private beginTurn(): void {
    if (this.turnId) return;
    this.turnId = `t${(this.turnSeq += 1)}`;
    this.interrupted = false;
    this.sawRunning = false;
    this.emit({ type: 'turn', phase: 'started', turnId: this.turnId });
  }

  private async consume(query: Query): Promise<void> {
    try {
      for await (const msg of query) {
        if (this.stopped) return;
        try {
          if (!(await this.receive(query, msg))) return;
        } catch {
          // A drifted message is skipped, not fatal.
          const type = `malformed:${String((msg as { type?: unknown } | null)?.type)}`;
          this.dropped.add(type);
          if (this.dropped.counts.get(type) === 1) {
            this.emit({ type: 'notice', level: 'warn', code: 'malformed', text: 'A message from Claude could not be processed' });
          }
        }
      }
      if (!this.stopped) this.end('Claude ended the session');
    } catch (err) {
      if (!this.stopped) this.end(err instanceof Error ? err.message : String(err));
    }
  }

  /** False when the session was ended over this message. */
  private async receive(query: Query, msg: SDKMessage): Promise<boolean> {
    if (msg.type === 'system' && msg.subtype === 'session_state_changed') {
      // `idle` is the SDK's turn-over signal. It also trails a `result`, possibly after the next
      // prompt was sent, so it only ends a turn that was seen running.
      if (msg.state === 'running') this.sawRunning = true;
      else if (msg.state === 'idle' && this.turnId && this.sawRunning) this.finishTurn(query);
      return true;
    }
    if (msg.type === 'system' && msg.subtype === 'elicitation_complete') {
      // Only the end of a page request this session showed; any other id says nothing the user saw.
      if (typeof msg.elicitation_id !== 'string' || !this.urlElicitations.delete(msg.elicitation_id)) return true;
      const server = cleanServerText(msg.mcp_server_name, ELICIT_LABEL_LIMIT) || 'An MCP server';
      this.emit({ type: 'notice', level: 'info', code: 'elicitation', text: `MCP server "${server}" says the step in the browser is done` });
      return true;
    }
    if (msg.type === 'system' && msg.subtype === 'background_tasks_changed') {
      // A level signal: the whole set replaces the last one (what Interrupt stops, see `interrupt`).
      this.background = new Map(
        (msg.tasks ?? []).filter((t) => t.ambient !== true).map((t) => [t.task_id, t.task_type] as const),
      );
      // The first set a view attached again receives is the binary's snapshot of what runs now (sent right behind
      // the answer to its initialize): it trues up the replayed subagents.
      if (this.trueUpPending) this.trueUp(msg.tasks ?? []);
      return true;
    }
    if (msg.type === 'system' && msg.subtype === 'task_started') this.seenStarted?.add(msg.task_id);
    const mapped = this.mapper.map(msg);
    if (!mapped.mapped) {
      this.dropped.add(`${msg.type}${'subtype' in msg ? `/${String(msg.subtype)}` : ''}`);
      return true;
    }
    if (mapped.permissionMode !== undefined && !this.reportedMode(mapped.permissionMode)) {
      this.end(this.modeMessage(mapped.permissionMode));
      return false;
    }
    if (mapped.init) {
      const init = mapped.init;
      this.sessionId = init.session_id ?? this.sessionId;
      const errors = init.plugin_errors ?? [];
      this.setup = {
        ...this.setup,
        model: init.model,
        skills: init.skills?.length ?? 0,
        plugins: init.plugins?.map((p) => p.name) ?? [],
        notLoaded: [
          ...this.setup.notLoaded.filter((n) => !n.startsWith('plugin ')),
          ...errors.map((e) => `plugin ${e.plugin}: ${e.type}`),
        ],
      };
      this.publishSession();
      this.publishModels();
      this.publishSettings();
      const commands = await query.supportedCommands();
      if (this.flagChoices.commands(commands)) this.publishSettings();
      this.emit({ type: 'commands', commands: toAgentCommands(commands, init.terminal_slash_commands) });
      return true;
    }
    if (mapped.limitsChanged) this.limitsNudged(query);
    if (mapped.commands && this.flagChoices.commands(mapped.commands)) this.publishSettings();
    if (mapped.model && mapped.model !== this.setup.model) {
      // The binary moved the session to its fallback model after a refusal.
      this.setup = { ...this.setup, model: mapped.model };
      this.publishSession();
      this.publishModels();
      this.publishSettings();
    }
    // A turn the harness started on its own (e.g. a finished background task).
    const main = !(msg as { parent_tool_use_id?: string | null }).parent_tool_use_id;
    if (main && (msg.type === 'assistant' || msg.type === 'stream_event')) this.beginTurn();
    for (const event of mapped.events) {
      if (event.type === 'item' && !this.toolTurn.has(event.item.id)) {
        const { id, parentId } = event.item;
        const inherited = parentId ? this.toolTurn.get(parentId) : undefined;
        setCapped(this.toolTurn, id, inherited === undefined ? this.turnId : inherited, 2000);
      }
      this.emit(event);
    }
    if (msg.type === 'result') this.endTurn(query, msg);
    return true;
  }

  /** Reconcile the replayed background subagents with the binary's live tasks (`null`: it sent none in time), once. */
  private trueUp(live: readonly LiveTask[] | null): void {
    // Once (the mapper's own rule too); `stop` clears the timer, and a stopped view reads no more messages.
    this.trueUpPending = false;
    if (this.trueUpTimer) clearTimeout(this.trueUpTimer);
    this.trueUpTimer = null;
    for (const event of this.mapper.trueUp(live)) this.emit(event);
  }

  /** End the running turn, once. */
  private finishTurn(query: Query, outcome: 'ok' | 'interrupted' | 'failed' = 'ok', error?: string): void {
    const turnId = this.turnId;
    if (!turnId) return;
    const final = this.interrupted ? 'interrupted' : outcome;
    this.interrupted = false;
    this.turnId = null;
    this.lastEndedSeq = Number(turnId.slice(1)) || this.lastEndedSeq;
    this.mapper.endTurn();
    this.emit({ type: 'turn', phase: 'ended', turnId, outcome: final, ...(error && final === 'failed' ? { error } : {}) });
    void this.refreshContext(query);
    if (this.pendingTitle) void this.applyPendingTitle();
  }

  private endTurn(query: Query, msg: Extract<SDKMessage, { type: 'result' }>): void {
    const ok = msg.subtype === 'success' && !msg.is_error;
    const windows = Object.values(msg.modelUsage ?? {}).map((m) => m.contextWindow);
    this.usage = {
      type: 'usage',
      input: (msg.usage?.input_tokens ?? 0) + (msg.usage?.cache_creation_input_tokens ?? 0),
      output: msg.usage?.output_tokens ?? 0,
      cachedInput: msg.usage?.cache_read_input_tokens ?? 0,
      ...(windows.length ? { contextWindow: Math.max(...windows) } : {}),
      costUsd: msg.total_cost_usd,
    };
    this.emit(this.usage);
    // The turn may already have ended on `idle`; then this only reports usage.
    if (!this.turnId) return void this.refreshContext(query);
    this.finishTurn(
      query,
      ok ? 'ok' : 'failed',
      ok ? undefined : clipAgentText(msg.subtype === 'success' ? msg.result : msg.subtype),
    );
  }

  /**
   * A session attached to a running binary never sees its init message, so its model is unknown until
   * something else says: the model the CLI reports is the one in use.
   */
  private adoptModel(model: string | undefined): void {
    if (this.setup.model || !model || this.stopped) return;
    this.setup = { ...this.setup, model };
    this.publishSession();
    this.publishModels();
    this.publishSettings();
    // The configured level is per model: known only now.
    void this.applyConfigured();
  }

  private async fillModel(query: Query): Promise<void> {
    try {
      this.adoptModel((await query.getContextUsage({ detail: 'summary' })).model);
    } catch {
      this.debug('could not read the model');
    }
  }

  /**
   * The plan's rate-limit windows, for the limit items in the composer's bar. The SDK's usage call is experimental, so it is
   * looked for by name and a failure or a missing call just leaves the limits as they were.
   */
  private async refreshLimits(query: Query): Promise<void> {
    try {
      const get = (query as unknown as { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?: (o: { skipBehaviors: boolean }) => Promise<unknown> })
        .usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
      if (typeof get !== 'function') return;
      const limits = limitsFromClaudeUsage(await get.call(query, { skipBehaviors: true }));
      if (this.stopped || !limits) return;
      const key = JSON.stringify(limits);
      if (key === this.lastLimits) return;
      this.lastLimits = key;
      this.emit({ type: 'limits', ...limits });
    } catch {
      this.debug('could not read plan limits');
    }
  }

  /** A rate-limit event from the binary: read the plan windows again, at most once in a while (the events can come in bursts). */
  private limitsNudged(query: Query): void {
    const now = Date.now();
    if (now - this.limitsReadAt < LIMITS_NUDGE_MS) return;
    this.limitsReadAt = now;
    void this.refreshLimits(query);
  }

  /** Context fill and the instruction files the session actually loaded. */
  private async refreshContext(query: Query): Promise<void> {
    void this.refreshLimits(query);
    try {
      const context = await query.getContextUsage();
      if (this.stopped) return;
      if (this.usage) {
        this.usage = { ...this.usage, contextUsed: context.totalTokens, contextWindow: context.maxTokens };
        this.emit(this.usage);
      }
      this.adoptModel(context.model);
      this.setup = { ...this.setup, instructionFiles: context.memoryFiles?.map((f) => f.path) ?? [] };
      this.publishSession();
      const unapplied = this.flagChoices.windowCheck(context as unknown as Record<string, unknown>, this.lastEndedSeq);
      if (unapplied) this.emit({ type: 'notice', level: 'warn', code: 'auto-compact', text: unapplied });
    } catch {
      this.debug('could not read context usage');
    }
  }

  /** The session cannot go on: say why, then let the host stop it. */
  private end(message: string): void {
    this.emit({ type: 'error', message });
    this.emit({ type: 'status', state: 'ended' });
  }
}
