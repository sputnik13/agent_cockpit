/**
 * Codex adapter: `codex app-server` over stdio behind {@link HarnessAdapter}.
 *
 *  - `thread/start` and `thread/resume` set the requested approval policy,
 *    sandbox (the per-session choice, else the Preferences default; `on-request`
 *    / `workspace-write` when a start names none) and approvals reviewer (the
 *    one the start names: `auto_review` from the shipped Preferences default
 *    or the session's own record, `user` when it names none). A change
 *    from the pane is sent with the next `turn/start`. A session that reports a
 *    looser policy, sandbox or reviewer than asked for is ended; a stricter one
 *    is adopted. The pane offers the three as ONE picker of Codex's presets
 *    (`permissions`). A codex that does not know `auto_review` keeps `user` and
 *    the Auto-review preset is withdrawn;
 *  - Codex loads its own configuration; no MCP override. The chosen root's
 *    project layer is loaded by a process-only override (see trust.ts), and a
 *    rejected project is kept unloaded the same way; no user file is written by
 *    the cockpit;
 *  - a child thread looser than the session is warned about and its turn interrupted;
 *  - a typed `/review [target]` is a review (`review/start`, inline), a turn of its own; the turn's aggregated
 *    diff (`turn/diff/updated`) is shown once when the turn ends; the reasoning summary is a session setting sent
 *    with the next `turn/start`, never written to codex's config;
 *  - a server request is answered only by a command, an interrupt or a stop; an
 *    unknown one stays pending as unsupported until declined.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  clipAgentText,
  isRewindPoint,
  REWIND_UNANSWERED,
  type AgentCommand,
  type AgentEvent,
  type AgentGoal,
  type AgentGoalAction,
  type AgentHistoryRow,
  type AgentItem,
  type AgentItemStatus,
  type AgentQuestion,
  type AgentRewindPreview,
  type AgentSessionInfo,
  type AgentSetting,
  type AgentSetup,
  type ApprovalChoice,
  type HarnessAvailability,
  type HarnessCapabilities,
  type McpAction,
  type MentionSearch,
} from '@shared/agent/types';
import { limitsFromCodexSnapshot } from '@shared/agent/limits';
import type { AgentImage } from '@shared/agent/images';
import type { Emit, HarnessAdapter } from '../adapter';
import { DropCounter, setCapped } from '../bounded';
import { effortShown } from '../levelShown';
import {
  earlierNotice,
  HISTORY_IDS,
  HISTORY_LIMIT,
  HISTORY_PAGES,
  HISTORY_ROWS,
  historyEvents,
  historyRow,
  historyRowsWithPoints,
  markTurnStarts,
  threadInfo,
} from './history';
import { LATE_REVERT_TEXT, revertedText, THREAD_CHANGED_SINCE_CONFIRM, TurnOrder, UNANSWERED_REVERT_WAITS, unansweredText } from './rewind';
import { AGENT_STATUS, changesText, json, mapGoal, mapItem, turnDiffItem } from './mapper';
import { parseReviewCommand, REVIEW_COMMAND, type ReviewTarget } from './review';
import { goalResumeRefusal, goalSentence, goalStatusText } from '@shared/agent/goal';
import {
  CODEX_MIN_VERSION,
  type ConfigReadResponse,
  type FileUpdateChange,
  type McpServerStatus,
  type RequestId,
  type SandboxPolicy,
  type SkillMetadata,
  type ThreadItem,
  type ThreadListResponse,
  type ThreadItemsResponse,
  type ThreadReadResponse,
  type ThreadSessionResponse,
  type UserInputQuestion,
} from './protocol';
import {
  CODEX_PRESETS,
  codexChoiceOf,
  codexPermissionChoice,
  codexPermissionsOfChoice,
  codexReviewerOf,
  ASK_PERMISSIONS,
  DEFAULT_CODEX_REVIEWER,
  isCodexApprovalPolicy,
  isCodexReviewer,
  isCodexSandbox,
  PERMISSION_SETTING,
  type CodexApprovalPolicy,
  type CodexPermissions,
  type CodexReviewer,
  type CodexSandbox,
} from '@shared/agent/permissions';
import type { BrokerClient } from '../broker';
import type { StartOptions } from '../adapter';
import type { AgentSessionAction } from '@shared/agent/sessionActions';
import { brokerCodexTransport } from './brokerTransport';
import { CodexNoAnswer, CodexRpc, spawnCodex, type CodexTransport, type SpawnCodex } from './rpc';
import { codexKeys, findRejection, repoInfo, trustArgs, trustKeys } from './trust';
import { logger } from '../../../logger';
import { reportHistoryFailure, shortReason } from '../historyFailure';
import { SHELL_TIMEOUT_MS, shellOutputText } from '@shared/agent/shell';
import { CD_COMMAND } from '@shared/agent/changeDirectory';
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
  withoutUrlDetails,
  type FormField,
  type OpenUrl,
} from '../elicitation';
import { searchMentionFiles } from '../fileMention';

/**
 * What a start that names no value uses: Ask for approval (never the shipped Preferences default, which main passes
 * as start values for a new session). A record without a reviewer means the user answers.
 */
const DEFAULT_CODEX_PERMISSIONS: CodexPermissions = { ...ASK_PERMISSIONS.codex, approvalsReviewer: DEFAULT_CODEX_REVIEWER };

/** Stricter first: the user answering is stricter than codex's auto-review answering. */
const REVIEWER_RANK: Record<CodexReviewer, number> = { user: 0, auto_review: 1 };

/**
 * A codex older than the `auto_review` reviewer refuses the value while parsing the request
 * (serde: "unknown variant `auto_review`"). Its exact text was not seen live; anything else is
 * reported as it is.
 */
const REVIEWER_UNKNOWN = /unknown variant\W+auto_review/i;
const REVIEWER_UNSUPPORTED_MESSAGE =
  'The codex on this host does not support Auto-review ("Approve for me"), so approval requests still come to you. ' +
  'Update codex to use it.';

/** The protocol's sandbox policy type of each `sandbox` start value. */
const SANDBOX_TYPE: Record<CodexSandbox, string> = {
  'read-only': 'readOnly',
  'workspace-write': 'workspaceWrite',
  'danger-full-access': 'dangerFullAccess',
};
const sandboxOfType = (type: string | undefined): CodexSandbox | null =>
  (Object.keys(SANDBOX_TYPE) as CodexSandbox[]).find((k) => SANDBOX_TYPE[k] === type) ?? null;

/** A `turn/start` sandbox override; workspace-write without extra roots or network. */
function sandboxPolicyOf(sandbox: CodexSandbox): SandboxPolicy {
  if (sandbox === 'workspace-write') {
    return { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
  }
  return { type: SANDBOX_TYPE[sandbox] };
}

/**
 * Codex lets one app-server write a thread at a time: a `thread/resume` of a thread another app-server
 * holds is refused with JSON-RPC -32600 "thread <id> already has an active writer". The holder may be an
 * earlier session on the same host (its broker keeps running after a detach) or any other Codex client.
 */
const ACTIVE_WRITER = /already has an active writer/i;
export const THREAD_IN_USE_MESSAGE =
  'This thread is still open in another Codex process (a session on this host or another Codex client). ' +
  'Close it there, or stop that session, then try again.';

/** Stricter first; an unknown policy ranks above every known one. */
const POLICY_RANK: Record<string, number> = { untrusted: 0, 'on-request': 1, 'on-failure': 1, never: 2 };
const policyRank = (p: unknown): number => (typeof p === 'string' ? (POLICY_RANK[p] ?? 3) : 3);

/** Whether a reported reviewer answers with less of the user than `base` (an unknown one always does). */
function reviewerLooser(reported: unknown, base: CodexReviewer): boolean {
  const r = codexReviewerOf(reported);
  return r === null || REVIEWER_RANK[r] > REVIEWER_RANK[base];
}

/** A codex that does not know the method at all (JSON-RPC method-not-found), as opposed to one that refused a call. */
/**
 * How long the read after an unanswered revert waits: codex's own 60 s request limit plus this stay inside main's
 * 120 s limit for the apply's answer, so the host's answer (and its notice) reaches main first.
 */
const RECONCILE_READ_MS = 15_000;
const isUnknownMethod = (err: unknown): boolean => /method not found|unknown method/i.test(err instanceof Error ? err.message : String(err ?? ''));

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
/** The helper's broker dropped an answer longer than its frame limit (`failOversize`: "the response was too large"). */
const responseTooLarge = (err: unknown): boolean => /response was too large/i.test(errorText(err));
/** Where the history shown ends because one item could not be read (see `readPages`). */
const tooLargeNotice = (): AgentEvent => ({
  type: 'notice',
  level: 'info',
  code: 'history',
  text: 'An earlier item is too large to read here (most likely a message with large images), so the history shown starts after it',
});

/**
 * A codex that does not know `method`. Codex 0.178 refuses an unknown method while parsing the request (-32600
 * "Invalid request: unknown variant `<method>`, expected one of ...", probed); a plain method-not-found counts too.
 */
const lacksMethod = (err: unknown, method: string): boolean =>
  isUnknownMethod(err) || errorText(err).includes(`unknown variant \`${method}\``);

/**
 * A codex that will not keep goals for this thread at all, as opposed to refusing one call: it does not know the
 * methods, or its `features.goals` is off ("goals feature is disabled") or the thread is ephemeral ("ephemeral thread
 * does not support goals"); both texts probed on 0.178 with a throwaway CODEX_HOME.
 */
const GOALS_OFF = /goals feature is disabled|does not support goals/i;

/** Why a typed `!command` is refused once this codex refused `thread/shellCommand` as unknown. */
const SHELL_UNSUPPORTED = 'The codex on this host cannot run shell commands from the pane';
/**
 * How long after codex took a `!command` (`{}`) its turn may take to start (probed on 0.178: at once). Without one by
 * then the pane stops waiting: the session is idle again and the user is told.
 */
export const SHELL_START_TIMEOUT_MS = 15_000;
/**
 * How long after that wait a late start is still taken as the command (its row titled with the text sent, Send now
 * refused into its turn, a latched Interrupt sent to it) and another `!command` is refused, so a retry cannot run the
 * command twice. After it the wait is forgotten.
 */
export const SHELL_LATE_MS = 120_000;
/** What the pane says when codex took a `!command` and started no turn for it in time. */
export const SHELL_NOT_STARTED = `codex did not start the command within ${SHELL_START_TIMEOUT_MS / 1000} s; it may still run`;

/** A `!command` this view sent whose item has not come yet. */
interface ShellAsk {
  text: string;
  /** The start wait, then (once `expired`) the late window. */
  timer: NodeJS.Timeout | null;
  /** The start wait ran out: the pane was told, the session is idle, a late start is still this command. */
  expired: boolean;
  /** An Interrupt was latched for it when the wait ran out: a late turn of its own is interrupted at once. */
  stop: boolean;
}
const goalsUnavailable = (err: unknown, method: string): boolean => lacksMethod(err, method) || GOALS_OFF.test(errorText(err));

const COMPACT_COMMAND: AgentCommand = {
  name: 'compact',
  description: 'Compact the conversation now to free context (when no turn is running)',
  argumentHint: '',
  source: 'builtin',
};
const GOAL_COMMAND: AgentCommand = {
  name: 'goal',
  description:
    'Give Codex an objective to keep working toward across turns; /goal clear removes it, /goal resume restarts a stopped one, /goal alone shows it',
  argumentHint: '<objective> | clear | resume',
  source: 'builtin',
};

/** Codex's reasoning summary values (`ReasoningSummary`), offered for a model with reasoning efforts. */
const SUMMARY_CHOICES: { id: string; label: string; description: string }[] = [
  { id: 'auto', label: 'Auto', description: 'Codex chooses how much of its reasoning to summarize' },
  { id: 'concise', label: 'Concise', description: 'A short summary of the reasoning' },
  { id: 'detailed', label: 'Detailed', description: 'A fuller summary of the reasoning' },
  { id: 'none', label: 'None', description: 'No reasoning summary' },
];
const valueOf = (choices: readonly { id: string }[], v: string | null): string | null =>
  v !== null && choices.some((c) => c.id === v) ? v : null;

/** Stricter first, for the check that a review never runs looser than a permissions change the user is waiting for. */
const SANDBOX_KIND_RANK: Record<CodexSandbox, number> = { 'read-only': 0, 'workspace-write': 1, 'danger-full-access': 2 };

const codexVersion = (): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile('codex', ['--version'], { timeout: 10_000 }, (err, stdout) =>
      err ? reject(err) : resolve(/(\d+\.\d+\.\d+)/.exec(stdout)?.[1] ?? ''),
    );
  });

export function versionAtLeast(version: string, minimum: string): boolean {
  const a = version.split('.').map(Number);
  const b = minimum.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

interface Pending {
  rpcId: RequestId;
  /** The turn the request belongs to; null when it belongs to none. */
  turn: string | null;
  /** Answer for a decline, or null to reply with a JSON-RPC error. */
  declined: unknown;
  /** Result per approval choice id. */
  results?: Record<string, unknown>;
  question?: boolean;
  /** An MCP server's form: the answers are checked against these fields and sent as its content. */
  form?: FormField[];
  /** An MCP server's page to open (the full address, kept here only); `open` opens it, then answers `accept`. */
  url?: string;
}

/** The `projects` table of the user's own config layers, in a stable order. */
function userProjects(config: ConfigReadResponse): Map<string, string> {
  const out = new Map<string, string>();
  for (const layer of config.layers ?? []) {
    if (layer.name.type !== 'user') continue;
    for (const [key, value] of Object.entries(layer.config?.projects ?? {})) out.set(key, JSON.stringify(value));
  }
  return out;
}

/** What the sandbox lets commands write, and whether they reach the network. */
function sandboxFacts(sandbox: SandboxPolicy | undefined, cwd: string): Partial<AgentSetup> {
  if (!sandbox?.type) return {};
  const roots =
    sandbox.type === 'workspaceWrite'
      ? [
          cwd,
          ...(sandbox.writableRoots ?? []),
          ...(sandbox.excludeSlashTmp ? [] : ['/tmp']),
          ...(sandbox.excludeTmpdirEnvVar ? [] : ['$TMPDIR']),
        ]
      : sandbox.type === 'dangerFullAccess'
        ? ['everywhere']
        : sandbox.type === 'readOnly'
          ? []
          : undefined;
  const network =
    sandbox.type === 'dangerFullAccess' ? true : sandbox.networkAccess === true || sandbox.networkAccess === 'enabled';
  return { sandbox: sandbox.type, ...(roots ? { writableRoots: [...new Set(roots)] } : {}), network };
}

const COMMAND_CHOICES: ApprovalChoice[] = [
  { id: 'accept', label: 'Allow once', scope: 'once' },
  { id: 'acceptForSession', label: 'Allow for this session', scope: 'session' },
  { id: 'decline', label: 'Deny', scope: 'deny' },
  { id: 'cancel', label: 'Deny and stop the turn', scope: 'cancel' },
];
const DECISIONS = Object.fromEntries(COMMAND_CHOICES.map((c) => [c.id, { decision: c.id }]));

const SANDBOX_RANK: Record<string, number> = { readOnly: 0, workspaceWrite: 1, dangerFullAccess: 2 };
/** An unknown (e.g. external) sandbox ranks above every known one. */
const sandboxRank = (type: string | undefined): number => SANDBOX_RANK[type ?? ''] ?? 3;

/** Whether `next` lets commands do more than `base` did. */
export function sandboxWider(next: SandboxPolicy, base: SandboxPolicy): boolean {
  const rank = (s: SandboxPolicy): number => sandboxRank(s.type);
  if (rank(next) > rank(base)) return true;
  const online = (s: SandboxPolicy): boolean => s.networkAccess === true || s.networkAccess === 'enabled';
  if (online(next) && !online(base)) return true;
  if (next.type !== 'workspaceWrite' || base.type !== 'workspaceWrite') return false;
  const roots = new Set(base.writableRoots ?? []);
  return (
    (next.writableRoots ?? []).some((r) => !roots.has(r)) ||
    (!next.excludeSlashTmp && base.excludeSlashTmp === true) ||
    (!next.excludeTmpdirEnvVar && base.excludeTmpdirEnvVar === true)
  );
}

const CHANGE_UNKNOWN_CHOICES = COMMAND_CHOICES.filter((c) => c.scope === 'deny' || c.scope === 'cancel');

const APPLIES_NEXT = 'Applies from the next message';

const UNSUPPORTED = [
  'plan mode',
  'MCP server forms in the openai form modes (offered for Decline only)',
  'built-in slash commands other than /cd, /compact, /goal, /rename and /review',
];
/** Listed for a session on another host only: codex's sign-in callback listens where codex runs. */
const UNSUPPORTED_REMOTE_SIGN_IN = 'MCP server sign-in (the session runs on another host)';

type Params = Record<string, unknown>;

type CodexStartOptions = {
  cwd: string;
  resume?: string;
  onSpawn?: (pid: number) => void;
  /**
   * Run over an attach to an app-server the helper already runs (H13), from sequence
   * `from`. The trust decision was made before the broker started: its process-only
   * override is `override` (null: none was needed), checked here as usual.
   */
  broker?: {
    client: BrokerClient;
    id: string;
    from: number;
    sessionId?: string;
    override?: { key: string; level: 'trusted' | 'untrusted' } | null;
    /** False: a view attaching again to an app-server already running (its thread keeps what it runs). */
    fresh?: boolean;
    strictFallback?: boolean;
    /** A new tab forked from this thread: `thread/fork` instead of `thread/start` (first view of the launch only). */
    fork?: string;
  };
  permissions?: StartOptions['permissions'];
};

/**
 * Codex `UserInput` items for images: `image` with a `data:` URL, the same on a local or a remote host (a `localImage`
 * would need the file on the host where codex runs, which is never written). The bytes go to codex only.
 */
export const codexImageInputs = (images: readonly AgentImage[] | undefined): Params[] =>
  (images ?? []).map((i) => ({ type: 'image', url: `data:${i.mimeType};base64,${i.data}` }));

export class CodexAdapter implements HarnessAdapter {
  readonly harness = 'codex' as const;
  private readonly spawn: SpawnCodex;
  private readonly version: () => Promise<string>;
  private readonly debug: (line: string) => void;
  private rpc: CodexRpc | null = null;
  /** Set when the app-server lives in a helper broker: this adapter is only a view of it. */
  private broker: { client: BrokerClient; id: string; from: number } | null = null;
  private emit: Emit = () => {};
  private cwd = '';
  private threadId = '';
  private turnId: string | null = null;
  /** Set only while a `turn/start` of ours has no turn id yet. */
  private interruptWanted = false;
  private starting = false;
  /** The models on offer, and the one chosen for the next turns (the thread's own until then). */
  private modelList: {
    id: string;
    label: string;
    description?: string;
    efforts: { id: string; description: string }[];
    tiers: { id: string; name: string; description: string }[];
    /** The model's own effort and service tier when nothing sets one (`model/list`); null when not said. */
    defaultEffort: string | null;
    defaultTier: string | null;
    /** The model takes images (`inputModalities` lists `image`; a listing without the field does not say no). */
    images: boolean;
  }[] = [];
  /** What the user chose here for the next turns; null: nothing chosen. */
  private chosen: Record<Level, string | null> = { effort: null, speed: null, summary: null };
  /**
   * What the thread reports it uses (start, resume and `thread/settings/updated`; the reasoning summary only in the
   * latter); null when it did not say.
   */
  private reported: Record<Level, string | null> = { effort: null, speed: null, summary: null };
  /** The thread has reported (a null value then means the model's own default, not "unknown"). */
  private reportedKnown = false;
  /** What codex's own configuration names (`config/read` on the host: `model_reasoning_effort`, `service_tier`). */
  private configured: { effort: string | null; speed: string | null; summary: string | null } = { effort: null, speed: null, summary: null };
  /**
   * The thread already runs levels of its own: this view attached to an app-server already running, or the thread
   * was resumed (it keeps the effort and tier it recorded). What the thread runs wins, and no configured value is sent.
   */
  private keepsRecorded = false;
  private chosenModel: string | null = null;
  /** The sandbox the session's thread runs with (the base a looser report is measured against). */
  private sandbox: SandboxPolicy | null = null;
  /** The policy, sandbox and reviewer the thread runs with, as the harness confirmed them. */
  private applied: CodexPermissions = { ...DEFAULT_CODEX_PERMISSIONS };
  /** What the user chose here: sent with the next `turn/start` where it differs from `applied`. */
  private chosenPerms: CodexPermissions = { ...DEFAULT_CODEX_PERMISSIONS };
  /** Set once this codex refused `auto_review`: the reviewer choice is no longer offered. */
  private reviewerUnsupported = false;
  /** Sent with a `turn/start` whose settings report may still be on its way. */
  private inFlight: Partial<CodexPermissions> | null = null;
  private readonly childTurns = new Map<string, string>();
  /** Child threads seen looser than the pins: their turns are interrupted. */
  private readonly looseChildren = new Set<string>();
  private readonly connections = new Set<CodexRpc>();
  /** The latest completed turns, for replies that arrive late. */
  private readonly finished = new Map<string, true>();
  private readonly dropped: DropCounter;
  private stopped = false;
  private lastLimits = '';
  private readonly pending = new Map<string, Pending>();
  /** Child thread id -> the item that spawned it and the turn it was spawned in. */
  private readonly children = new Map<string, { item: string | null; turn: string | null }>();
  /** Child thread id -> its subagent item as last published: the thread's own turns and reports move its status. */
  private readonly subagents = new Map<string, AgentItem>();
  /** Unfinished file-change items' raw changes, for their approval detail. */
  private readonly changes = new Map<string, FileUpdateChange[]>();
  private readonly items = new Map<string, AgentItem>();
  private skills: SkillMetadata[] = [];
  /** False once this codex refused `thread/compact/start` as a method it does not know. */
  private compactSupported = true;
  /** False once this codex refused `review/start` as a method it does not know: `/review` is then plain text. */
  private reviewSupported = true;
  /** False once this codex refused `thread/shellCommand` as a method it does not know: a typed `!` is then refused. */
  private shellSupported = true;
  /**
   * The items of the user's own shell commands (`source: userShell`) still running, with the text this view sent for
   * it ('' for one it did not send): their output deltas are made plain and the row shows the text sent.
   */
  private readonly shellItems = new Map<string, string>();
  /** The `!command` this view sent and whose turn or item has not come yet; `timer` the start watchdog. */
  private shellAsked: ShellAsk | null = null;
  /** The turn codex runs a `!command` of this view's in: nothing is steered into it. */
  private shellTurn: string | null = null;
  /** False once this codex refused `thread/revert` as a method it does not know: no Rewind is offered. */
  private revertSupported = true;
  /** The turns of the session's own thread seen so far, oldest first: what a revert to one of them removes. */
  private readonly turns = new TurnOrder();
  /** A revert codex did not answer, which it may still do: no other rewind is sent until it reports it. */
  private unansweredRevert: { threadId: string; point: string } | null = null;
  /**
   * A turn codex runs inside the session's running turn `root` (a review's own, probed on 0.178: `turn/started` names
   * it with `rootTurnId` = the review's turn, items and the completion name the review's turn). Only this one can be
   * interrupted while it runs.
   */
  private innerTurn: { root: string; id: string } | null = null;
  /**
   * The review run from `review/start` until its turn completes; `turn` is the review's own turn id once the reply (or
   * its inner turn) named it. Codex 0.178 refuses every interrupt of a review before its inner turn runs (probed).
   */
  private review: { turn: string | null } | null = null;
  /** The latest aggregated diff of the session's running turn (`turn/diff/updated`), shown when the turn ends. */
  private turnDiff: { turnId: string; diff: string } | null = null;
  /** The history was read page by page (`thread/items/list`), so earlier pages can be read on request. */
  private pagedHistory = false;
  /** Where the next older page of the shown history starts; null when the thread's start is shown. */
  private earlier: { threadId: string; cursor: string } | null = null;
  /**
   * The session thread's items already shown: every item a history read returned and every item the running thread
   * reported (a user message too, which the transcript shows without its id). A page that overlaps them (a stale
   * cursor, or a late "Show earlier items") adds none of them again. The newest {@link HISTORY_IDS} are kept: an
   * overlap is only ever at the edge of what was read last.
   */
  private readonly historyIds = new Map<string, true>();
  /** The "Show earlier items" read in progress, shared by a second request while it runs. */
  private earlierRead: Promise<void> | null = null;
  /**
   * Whether the thread keeps goals: unknown until the goal read at start answers (a codex that does not know the
   * methods, has `features.goals` off or runs an ephemeral thread answers `no`). Only `yes` lists `/goal`.
   */
  private goalSupport: 'unknown' | 'yes' | 'no' = 'unknown';
  /** The goal last published, so an unchanged report is not published again. */
  private lastGoal = 'null';
  /** A goal resume in flight: a second one (the button and a typed `/goal resume`) gets its outcome, never a second set. */
  private resumingGoal: Promise<string> | null = null;
  private readonly mcp = new Map<string, string>();
  private plugins = new Set<string>();
  private setup: AgentSetup = {
    permissionMode: DEFAULT_CODEX_PERMISSIONS.approvalPolicy,
    sandbox: DEFAULT_CODEX_PERMISSIONS.sandbox,
    reviewer: DEFAULT_CODEX_REVIEWER,
    settingSources: [],
    mcp: [],
    notLoaded: [],
    unsupported: UNSUPPORTED,
  };

  /** Opens an MCP server's page in the system browser; null: this adapter opens none (no sign-in, a URL request declined). */
  private readonly openUrl: OpenUrl | null;
  /** MCP servers the listing reports signed out (`authStatus: notLoggedIn`), until a sign-in completes. */
  private readonly needsSignIn = new Set<string>();
  /** A sign-in that waits for the browser, by server: the login id codex gave (null when it gave none). */
  private readonly signingIn = new Map<string, string | null>();

  constructor(
    opts: { debug?: (line: string) => void; spawn?: SpawnCodex; version?: () => Promise<string>; openUrl?: OpenUrl } = {},
  ) {
    // A test with a fake codex opens nothing unless it gives an opener.
    this.openUrl = opts.openUrl ?? (opts.spawn ? null : openUrlExternally);
    this.debug = opts.debug ?? (() => {});
    this.dropped = new DropCounter(this.debug);
    this.spawn = opts.spawn ?? spawnCodex;
    this.version = opts.version ?? codexVersion;
  }

  async probe(): Promise<HarnessAvailability> {
    let version: string;
    try {
      version = await this.version();
    } catch {
      return { available: false, reason: 'codex was not found on PATH' };
    }
    if (!versionAtLeast(version, CODEX_MIN_VERSION)) {
      return { available: false, version, reason: `codex ${CODEX_MIN_VERSION} or newer is required` };
    }
    const rpc = this.connect([], process.cwd(), true);
    try {
      await rpc.initialize();
      const account = await rpc.request<{ account: unknown; requiresOpenaiAuth: boolean }>('account/read', {});
      if (!account.account && account.requiresOpenaiAuth) {
        return { available: false, version, reason: 'codex is signed out (run `codex login`)' };
      }
      return { available: true, version };
    } catch (err) {
      return { available: false, version, reason: err instanceof Error ? err.message : String(err) };
    } finally {
      await rpc.close();
    }
  }

  capabilities(): HarnessCapabilities {
    return {
      approvals: true,
      interrupt: true,
      approveForSession: true,
      denyWithMessage: false,
      questions: true,
      steer: true,
      fork: true,
      resume: true,
      listSessions: true,
      readHistory: true,
      thinking: 'summary',
      subagents: 'nested',
      usage: { tokens: true, contextWindow: true, costUsd: false, rateLimits: true },
      commands: 'skills',
      mcpControl: false,
      compact: this.compactSupported,
      goal: this.goalSupport === 'yes',
      goalResume: this.goalSupport === 'yes',
      review: this.reviewSupported,
      earlierHistory: this.pagedHistory,
      images: this.modelTakesImages(),
      stopSubagent: true,
      // Codex keeps every shell command's output in the thread: no `!!`.
      shell: this.shellSupported ? { excludeFromContext: false } : { excludeFromContext: false, refusal: SHELL_UNSUPPORTED },
      // The login's callback listens on the host codex runs on, which a browser here reaches only for this computer.
      mcpSignIn: this.openUrl !== null && this.broker !== null && this.broker.client.remote !== true,
      fileMentions: this.broker !== null,
      ...(this.revertSupported ? { rewind: 'history' as const } : {}),
      // `/cd`: main restarts the app-server in the new directory, and `thread/resume` names it as the thread's `cwd`.
      ...(this.broker !== null ? { changeDirectory: 'resume' as const } : {}),
    };
  }

  /** `@` mention: the files of the session's directory matching `query` (paths only; the message names `@path`). */
  searchFiles(query: string): Promise<MentionSearch> {
    return searchMentionFiles(this.broker?.client, this.cwd, query);
  }

  /**
   * Whether the model in use takes images: only a listing that names its input kinds without `image` says no (codex
   * refuses an image for such a model itself). A model not (yet) listed is not refused here.
   */
  private modelTakesImages(): boolean {
    const model = this.setup.model;
    const row = model ? this.modelList.find((m) => m.id === model) : undefined;
    return row ? row.images : true;
  }

  /**
   * What the process-only trust override of a session in `cwd` is: has the user rejected the
   * project (a read with no override first), and which paths at which level codex is then
   * started with. Computed before the app-server exists, here or ahead of a helper broker.
   */
  async trustPlan(cwd: string): Promise<{
    before: ConfigReadResponse;
    rejection: string | null;
    override: { key: string; level: 'trusted' | 'untrusted' } | null;
    keys: string[];
    level: 'trusted' | 'untrusted';
  }> {
    const preflight = this.connect([], cwd, true);
    let before: ConfigReadResponse;
    try {
      await preflight.initialize();
      before = await preflight.request<ConfigReadResponse>('config/read', { cwd, includeLayers: true });
    } finally {
      await preflight.close();
    }
    const projects = before.config?.projects ?? {};
    const rejection = findRejection(cwd, projects);
    const info = repoInfo(cwd);
    // The key the process-only override sets, and the level codex must then report.
    let override: { key: string; level: 'trusted' | 'untrusted' } | null = { key: info.real, level: 'trusted' };
    let keys = trustKeys(cwd);
    let level: 'trusted' | 'untrusted' = 'trusted';
    if (rejection !== null) {
      // With no override, codex records trust unless it recognises a decision itself.
      const recorded =
        (info.top !== null || (before.layers ?? []).some((l) => l.name.type === 'project')) &&
        !codexKeys(cwd).some((k) => projects[k]?.trust_level);
      const key = info.top ?? info.real;
      override = recorded ? { key, level: 'untrusted' } : null;
      keys = recorded ? [key] : [];
      level = 'untrusted';
    }
    return { before, rejection, override, keys, level };
  }

  /**
   * Start or resume the session. A resume puts the thread's earlier conversation back first ({@link readHistory}),
   * on every start with a resume, which includes every view attaching again to a running app-server (its transcript
   * is rebuilt). Everything the adapter would publish from the top of the start until the history is published
   * (what the running thread reports during `initialize`, `config/read`, `thread/resume` and the history read, and
   * the start's own notices) is held and published right after the history, in its order; so no live row is put
   * above the history it follows. A start that throws or is stopped publishes what it held all the same.
   */
  async start(opts: CodexStartOptions, emit: Emit): Promise<void> {
    // A fork shows its new thread's conversation the same way, so it holds live events the same way.
    if (opts.resume === undefined && opts.broker?.fork === undefined) {
      this.emit = emit;
      return this.begin(opts, () => {});
    }
    const held: AgentEvent[] = [];
    let holding = true;
    this.emit = (event) => void held.push(event);
    const release = (): void => {
      if (!holding) return;
      holding = false;
      this.emit = emit;
      for (const event of held.splice(0)) emit(event);
    };
    try {
      await this.begin(opts, (history) => {
        for (const event of history) emit(event);
        release();
      });
    } finally {
      release();
    }
  }

  private async begin(opts: CodexStartOptions, replayed: (history: AgentEvent[]) => void): Promise<void> {
    this.cwd = opts.cwd;
    // A fork is a new thread that carries its source's turns: like a resume, it keeps the levels they recorded.
    const fork = opts.resume === undefined ? opts.broker?.fork : undefined;
    this.keepsRecorded = opts.broker?.fresh === false || opts.resume !== undefined || fork !== undefined;
    let wanted: CodexPermissions = {
      approvalPolicy: opts.permissions?.approvalPolicy ?? DEFAULT_CODEX_PERMISSIONS.approvalPolicy,
      sandbox: opts.permissions?.sandbox ?? DEFAULT_CODEX_PERMISSIONS.sandbox,
      approvalsReviewer: opts.permissions?.approvalsReviewer ?? DEFAULT_CODEX_PERMISSIONS.approvalsReviewer,
    };
    if (!isCodexApprovalPolicy(wanted.approvalPolicy) || !isCodexSandbox(wanted.sandbox) || !isCodexReviewer(wanted.approvalsReviewer)) {
      throw new Error('that approval policy, sandbox or reviewer is not on offer');
    }
    let before: ConfigReadResponse | null = null;
    let override: { key: string; level: 'trusted' | 'untrusted' } | null;
    let args: string[] = [];
    let rejection: string | null = null;
    if (opts.broker) {
      // An absent override must not read as "none needed": that would skip the trust check.
      if (opts.broker.override === undefined) throw new Error('a broker session needs its trust override (or null)');
      this.broker = { client: opts.broker.client, id: opts.broker.id, from: opts.broker.from };
      if (opts.broker.client.remote === true) this.setup.unsupported = [...UNSUPPORTED.slice(0, 2), UNSUPPORTED_REMOTE_SIGN_IN, ...UNSUPPORTED.slice(2)];
      override = opts.broker.override;
    } else {
      const plan = await this.trustPlan(opts.cwd);
      if (this.stopped) return;
      before = plan.before;
      rejection = plan.rejection;
      override = plan.override;
      args = plan.keys.length ? trustArgs(plan.keys, plan.level) : [];
    }

    const rpc = this.connect(args, opts.cwd, false);
    this.rpc = rpc;
    if (rpc.pid !== undefined) opts.onSpawn?.(rpc.pid);
    await rpc.initialize();
    const config = await rpc.request<ConfigReadResponse>('config/read', { cwd: opts.cwd, includeLayers: true });
    // Over a broker there was no preflight: the user's own layers, before any thread, are this read.
    before ??= config;
    // The override is what keeps a writable thread from recording trust: see that codex took it.
    if (override && config.config?.projects?.[override.key]?.trust_level !== override.level) {
      throw new Error(
        'codex did not apply the process-only trust override, so starting a thread could write its trust list. ' +
          'No session was started.',
      );
    }
    // Read where codex runs (CODEX_HOME and project layers honoured by codex itself); never written.
    this.configured = {
      effort: textOrNull(config.config?.model_reasoning_effort),
      speed: textOrNull(config.config?.service_tier),
      summary: valueOf(SUMMARY_CHOICES, textOrNull(config.config?.model_reasoning_summary)),
    };
    const layers = config.layers ?? [];
    const skipped = layers.filter((l) => l.name.type === 'project' && l.disabledReason).length;
    this.setup = {
      ...this.setup,
      settingSources: [...new Set(layers.filter((l) => !l.disabledReason).map((l) => l.name.type))],
      notLoaded: skipped
        ? [
            `project config not loaded (${rejection !== null ? 'untrusted' : 'skipped by codex'}: ` +
              `${skipped} layer${skipped === 1 ? '' : 's'})`,
          ]
        : [],
    };
    // A disabled server is not in the status list; show it all the same.
    for (const [name, server] of Object.entries(config.config?.mcp_servers ?? {})) {
      if (server?.enabled === false) {
        this.mcp.set(name, 'disabled');
        this.setup.notLoaded.push(`MCP server ${name}: disabled in your codex config`);
      }
    }

    const open = (w: CodexPermissions): Promise<ThreadSessionResponse> => {
      const params = { cwd: opts.cwd, approvalPolicy: w.approvalPolicy, approvalsReviewer: w.approvalsReviewer, sandbox: w.sandbox };
      if (opts.resume) return this.resumeThread(rpc, opts.resume, params);
      // The whole thread is forked (no `lastTurnId`); its own turns are read back below, so none are carried here.
      if (fork) return rpc.request<ThreadSessionResponse>('thread/fork', { threadId: fork, excludeTurns: true, ...params });
      return rpc.request<ThreadSessionResponse>('thread/start', params);
    };
    let thread: ThreadSessionResponse;
    try {
      thread = await open(wanted);
    } catch (err) {
      // A codex that does not know auto-review: the session starts with the user answering (stricter), and says so.
      if (wanted.approvalsReviewer !== 'auto_review' || !REVIEWER_UNKNOWN.test(errorText(err))) throw err;
      this.reviewerUnsupported = true;
      wanted = { ...wanted, approvalsReviewer: 'user' };
      thread = await open(wanted);
      this.notice('warn', 'permission-mode', REVIEWER_UNSUPPORTED_MESSAGE);
    }
    this.threadId = thread.thread.id;
    if (fork && this.threadId === fork) throw new Error('codex did not fork the thread (it answered with the same thread)');
    if (opts.resume) replayed(await this.readHistory(rpc, opts.resume));
    else if (fork) replayed(await this.readHistory(rpc, this.threadId));
    this.applied = wanted;
    this.checkPolicy(thread.approvalPolicy, thread.approvalsReviewer);
    // Roots and network access the project's own config adds are shown in setup, not refused; a
    // looser kind of sandbox than asked for is.
    if (thread.sandbox?.type && sandboxRank(thread.sandbox.type) > sandboxRank(SANDBOX_TYPE[wanted.sandbox])) {
      throw new Error(`codex did not apply the sandbox "${wanted.sandbox}" (it reports "${thread.sandbox.type}")`);
    }
    this.applied = { ...this.applied, sandbox: sandboxOfType(thread.sandbox?.type) ?? wanted.sandbox };
    this.chosenPerms = { ...this.applied };
    if (opts.broker?.strictFallback) {
      this.notice(
        'info',
        'permission-mode',
        `This session's approval policy and sandbox were not known, so it runs with the strictest: ${this.applied.approvalPolicy}, ${this.applied.sandbox}. Choose a preset with the Permissions picker below.`,
      );
    } else if (
      this.applied.approvalPolicy !== wanted.approvalPolicy ||
      this.applied.sandbox !== wanted.sandbox ||
      this.applied.approvalsReviewer !== wanted.approvalsReviewer
    ) {
      this.notice(
        'info',
        'permission-mode',
        `Codex runs this session stricter than asked: ${this.applied.approvalPolicy}, ${this.applied.sandbox}, reviewer ${this.applied.approvalsReviewer}`,
      );
    }
    this.setup = { ...this.setup, permissionMode: this.applied.approvalPolicy, reviewer: this.applied.approvalsReviewer };
    this.reported = { ...this.reported, effort: textOrNull(thread.reasoningEffort), speed: textOrNull(thread.serviceTier) };
    this.reportedKnown = true;
    this.sandbox = thread.sandbox ?? null;
    for (const id of thread.disabledPluginIds ?? []) this.setup.notLoaded.push(`plugin ${id}: disabled`);
    this.setup = {
      ...this.setup,
      ...(thread.model ? { model: thread.model } : {}),
      ...sandboxFacts(thread.sandbox, thread.cwd ?? opts.cwd),
      instructionFiles: thread.instructionSources ?? [],
    };
    this.publishSession();
    this.publishSettings();
    await this.reportTrustWrite(userProjects(before), opts.cwd);
    // Not awaited: listings only fill the setup row and completion.
    void this.loadListings();
    void this.readLimits(rpc);
    // Also not awaited: whether this thread keeps goals, and the goal a resumed or reattached thread already has.
    void this.readGoal(rpc);
  }

  /** `thread/resume`, with codex's single-writer refusal said in the pane's words (codex's own text goes to the log). */
  private async resumeThread(rpc: CodexRpc, threadId: string, params: Params): Promise<ThreadSessionResponse> {
    try {
      return await rpc.request<ThreadSessionResponse>('thread/resume', { threadId, excludeTurns: true, ...params });
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      if (!ACTIVE_WRITER.test(text)) throw err;
      logger.warn(`codex refused to resume thread ${threadId}: ${text}`, 'agent');
      throw new Error(THREAD_IN_USE_MESSAGE);
    }
  }

  async listSessions(cwd: string, opts?: { archived?: boolean }): Promise<AgentSessionInfo[]> {
    // A listing only: no thread is started or resumed, so nothing can be recorded as trusted.
    const archived = opts?.archived === true;
    const rpc = this.connect([], cwd, true);
    try {
      await rpc.initialize();
      const found = await rpc.request<ThreadListResponse>('thread/list', {
        cwd,
        limit: 50,
        sortKey: 'updated_at',
        ...(archived ? { archived: true } : {}),
      });
      return (found.data ?? [])
        .map((t) => (archived ? { ...threadInfo(t), archived: true } : threadInfo(t)))
        .sort((a, b) => b.updatedAt - a.updatedAt);
    } finally {
      await rpc.close();
    }
  }

  /**
   * `thread/archive`, `thread/unarchive` or `thread/delete` on a throwaway app-server (no thread is started or resumed).
   * Codex addresses a thread by id alone, so the thread is first looked up among this directory's threads in the state
   * the list showed (`thread/list` with `cwd`, `includedThreadIds` and `archived`): a thread of another directory, or
   * one whose state changed meanwhile, is refused before anything is changed.
   */
  async sessionAction(cwd: string, id: string, action: AgentSessionAction, archived: boolean): Promise<void> {
    const listedArchived = action === 'archive' ? false : action === 'unarchive' ? true : archived;
    const rpc = this.connect([], cwd, true);
    try {
      await rpc.initialize();
      const found = await rpc.request<ThreadListResponse>('thread/list', {
        cwd,
        limit: 1,
        includedThreadIds: [id],
        archived: listedArchived,
      });
      if (!(found.data ?? []).some((t) => t.id === id)) {
        throw new Error(`${listedArchived ? 'No archived' : 'No'} Codex session ${id} in this directory`);
      }
      await rpc.request(`thread/${action}`, { threadId: id });
    } finally {
      await rpc.close();
    }
  }

  /**
   * The earlier conversation, so the pane is not empty. A thread that cannot be read still resumes,
   * with a notice saying why (the detail of both reads is logged).
   */
  private async readHistory(rpc: CodexRpc, threadId: string): Promise<AgentEvent[]> {
    const failed = (err: unknown): AgentEvent[] => [
      { type: 'notice', level: 'warn', code: 'history', text: clipAgentText(reportHistoryFailure('codex', threadId, err)) },
    ];
    // Page by page: reading a whole thread is deprecated for paginated threads (codex says so on every such read).
    let pagedError: unknown;
    try {
      const read = await this.readPages(rpc, threadId, null);
      this.pagedHistory = true;
      this.turns.addOlder(read.turns);
      this.earlier = read.cursor ? { threadId, cursor: read.cursor } : null;
      // An answered page is the answer: an empty one means the thread has nothing to show yet.
      return [...(read.cursor ? [earlierNotice()] : []), ...(read.tooLarge ? [tooLargeNotice()] : []), ...read.rows];
    } catch (err) {
      pagedError = err;
    }
    // Only a codex that has no paged read at all falls back to the whole-thread read. Any other paged failure
    // is reported as it is: the whole-thread read is refused for paginated threads and would hide the cause.
    if (!isUnknownMethod(pagedError)) return failed(pagedError);
    try {
      const { thread } = await rpc.request<ThreadReadResponse>('thread/read', { threadId, includeTurns: true });
      this.turns.addOlder((thread.turns ?? []).flatMap((t) => (t.id ? [t.id] : [])));
      return historyEvents(thread);
    } catch (err) {
      logger.warn(`codex paged history read of ${threadId} failed: ${shortReason(errorText(pagedError))}`, 'agent');
      return failed(err);
    }
  }

  /**
   * Pages of the thread older than `cursor` (null: from the newest item), newest page first, until they make
   * {@link HISTORY_ROWS} rows, the thread's start or {@link HISTORY_PAGES} pages. The rows come back oldest first,
   * with the cursor of the next older page (null: none remain). A first page that fails throws; a later one ends
   * the read with what was read, and its cursor is returned so the next read asks for it again.
   *
   * A page too large for the broker's 16 MiB frame (a stored message with images carries them inline as `data:`
   * URLs) is asked for again with half the items, down to one; the next page goes back up by doubling. When one
   * item alone is too large, the history ends there (`tooLarge`, no cursor): the item cannot be read past, so
   * "Show earlier items" is not offered for what lies before it instead of failing on every try.
   */
  private async readPages(
    rpc: CodexRpc,
    threadId: string,
    cursor: string | null,
  ): Promise<{ rows: AgentHistoryRow[]; cursor: string | null; turns: string[]; tooLarge?: true }> {
    // Every item read with its turn, shown or not: whether a message starts its turn is read from its neighbour.
    const read: { item: ThreadItem; turnId: string }[] = [];
    const shown = new Set<ThreadItem>();
    let rows = 0;
    let next = cursor;
    let limit = HISTORY_LIMIT;
    let tooLarge = false;
    for (let page = 0; page < HISTORY_PAGES; page += 1) {
      let answer: ThreadItemsResponse;
      try {
        for (;;) {
          try {
            answer = await rpc.request<ThreadItemsResponse>('thread/items/list', {
              threadId,
              limit,
              sortDirection: 'desc',
              ...(next ? { cursor: next } : {}),
            });
            break;
          } catch (err) {
            if (!responseTooLarge(err) || limit === 1) throw err;
            limit = Math.max(1, Math.floor(limit / 2));
          }
        }
      } catch (err) {
        if (responseTooLarge(err)) {
          logger.warn(`codex history of ${threadId}: an item is too large to read; the history shown ends there`, 'agent');
          tooLarge = true;
          next = null;
          break;
        }
        if (page === 0) throw err;
        logger.warn(`codex history of ${threadId}: an earlier page was not read: ${shortReason(errorText(err))}`, 'agent');
        break;
      }
      limit = Math.min(HISTORY_LIMIT, limit * 2);
      for (const { item, turnId } of answer.data) {
        read.push({ item, turnId });
        if (this.historyIds.has(item.id)) continue;
        setCapped(this.historyIds, item.id, true, HISTORY_IDS);
        shown.add(item);
        if (historyRow(item)) rows += 1;
      }
      next = answer.nextCursor ?? null;
      if (!next || rows >= HISTORY_ROWS) break;
    }
    const oldestFirst = markTurnStarts(read, next === null && !tooLarge);
    return {
      rows: historyRowsWithPoints(oldestFirst.filter((e) => shown.has(e.item))),
      cursor: next,
      turns: oldestFirst.map((e) => e.turnId),
      ...(tooLarge ? { tooLarge: true as const } : {}),
    };
  }

  /** The next older rows of the history shown ("Show earlier items"); a second request while one reads shares it. */
  earlierHistory(): Promise<void> {
    this.earlierRead ??= this.readEarlier().finally(() => {
      this.earlierRead = null;
    });
    return this.earlierRead;
  }

  private async readEarlier(): Promise<void> {
    const from = this.earlier;
    if (!from || !this.rpc) throw new Error('There are no earlier items to show');
    // A failed read changes nothing: the cursor stays, so asking again reads the same page.
    const read = await this.readPages(this.rpc, from.threadId, from.cursor);
    if (this.stopped) return;
    this.turns.addOlder(read.turns);
    this.earlier = read.cursor ? { threadId: from.threadId, cursor: read.cursor } : null;
    this.emit({ type: 'earlier-history', rows: read.rows, more: read.cursor !== null });
    if (read.tooLarge) this.emit(tooLargeNotice());
  }

  /** Say so if the user's projects table changed over the start. Nothing is rewritten. */
  private async reportTrustWrite(before: Map<string, string>, cwd: string): Promise<void> {
    let after: Map<string, string>;
    try {
      after = userProjects(await this.rpc!.request<ConfigReadResponse>('config/read', { cwd, includeLayers: true }));
    } catch {
      return this.notice('warn', 'trust-check', 'Could not check whether codex changed its trust list');
    }
    const changed = [...new Set([...before.keys(), ...after.keys()])].filter((k) => before.get(k) !== after.get(k));
    if (changed.length === 0) return;
    this.notice(
      'warn',
      'trust-written',
      `The projects table of your codex config.toml changed while this session started (${changed.join(', ')}). ` +
        'Agent Cockpit did not change it back.',
    );
  }

  private notice(level: 'info' | 'warn', code: string, text: string): void {
    this.emit({ type: 'notice', level, code, text: clipAgentText(text) });
  }

  send(text: string, images?: AgentImage[], at?: number): void {
    // `/review [target]` is a review, a turn of its own; once this codex refused the method it is plain text again.
    const review = this.reviewSupported ? parseReviewCommand(text) : null;
    // `review/start` takes no input: images would be dropped, so the review is refused with them.
    if (review && images?.length) throw new Error('a review takes no images: remove them to start the review');
    if (review) return this.startReview(review, at);
    const skill = /^\/(\S+)\s*([\s\S]*)$/.exec(text);
    const found = skill ? this.skills.find((s) => s.name === skill[1]) : undefined;
    const textInput = (t: string): Params => ({ type: 'text', text: t, text_elements: [] });
    const input = found
      ? [{ type: 'skill', name: found.name, path: found.path }, ...codexImageInputs(images), ...(skill![2] ? [textInput(skill![2])] : [])]
      : [...codexImageInputs(images), textInput(text)];
    this.interruptWanted = false;
    this.starting = true;
    // A permission change made here applies from this turn on (codex keeps it for later turns).
    const perms: Partial<CodexPermissions> = {
      ...(this.chosenPerms.approvalPolicy !== this.applied.approvalPolicy ? { approvalPolicy: this.chosenPerms.approvalPolicy } : {}),
      ...(this.chosenPerms.sandbox !== this.applied.sandbox ? { sandbox: this.chosenPerms.sandbox } : {}),
      ...(this.chosenPerms.approvalsReviewer !== this.applied.approvalsReviewer ? { approvalsReviewer: this.chosenPerms.approvalsReviewer } : {}),
    };
    if (Object.keys(perms).length > 0) this.inFlight = perms;
    const next = this.levelsToSend();
    const fresh = this.freshTurnCheck();
    void this.rpc!.request<{ turn: { id: string } }>('turn/start', {
      threadId: this.threadId,
      input,
      ...(this.chosenModel ? { model: this.chosenModel } : {}),
      ...(next.effort ? { effort: next.effort } : {}),
      ...(next.speed ? { serviceTier: next.speed } : {}),
      ...(next.summary ? { summary: next.summary } : {}),
      ...(perms.approvalPolicy ? { approvalPolicy: perms.approvalPolicy } : {}),
      ...(perms.sandbox ? { sandboxPolicy: sandboxPolicyOf(perms.sandbox) } : {}),
      ...(perms.approvalsReviewer ? { approvalsReviewer: perms.approvalsReviewer } : {}),
    }).then(
      (r) => {
        // Accepted: the thread runs with it now (a settings report, if one comes, is checked as well).
        if (Object.keys(perms).length > 0) this.adoptPermissions(perms, true);
        this.adoptLevels(next);
        if (at !== undefined && fresh(r.turn.id)) this.emit({ type: 'rewind-point', point: r.turn.id, at });
        this.turnStarted(r.turn.id);
      },
    ).catch((err: unknown) => {
      if (this.inFlight === perms) this.inFlight = null;
      this.starting = false;
      this.interruptWanted = false;
      this.turnId = null;
      // A codex that does not know auto-review: withdraw the choice, so the next message is not refused again.
      const unsupported = perms.approvalsReviewer === 'auto_review' && REVIEWER_UNKNOWN.test(errorText(err));
      if (unsupported) {
        this.reviewerUnsupported = true;
        this.chosenPerms.approvalsReviewer = this.applied.approvalsReviewer;
        this.publishSettings();
      }
      const error = unsupported ? `${REVIEWER_UNSUPPORTED_MESSAGE} The message was not sent.` : errorText(err);
      this.emit({ type: 'turn', phase: 'ended', turnId: '', outcome: 'failed', error });
    });
  }

  /**
   * `review/start` with delivery `inline`: codex reviews on this thread, as a turn of its own (the reply names the
   * turn, which moves the run status as any turn does). A target that names no branch or commit is refused before
   * anything is sent, and so is a review while a stricter permissions change waits for the next message (a review
   * is not one, so it would run without it). A codex that does not know the method withdraws `/review`, with a notice.
   */
  private startReview(parsed: { target: ReviewTarget } | { error: string }, at?: number): void {
    const fail = (error: string): void => this.emit({ type: 'turn', phase: 'ended', turnId: '', outcome: 'failed', error });
    if ('error' in parsed) return fail(`${parsed.error}. The review was not started.`);
    if (this.stricterChangeWaiting()) {
      return fail(
        'Your Permissions change applies from the next message, and a review is not one: send a message first, so the review runs with it. The review was not started.',
      );
    }
    this.interruptWanted = false;
    this.starting = true;
    const review: { turn: string | null } = { turn: null };
    this.review = review;
    const fresh = this.freshTurnCheck();
    void this.rpc!.request<{ turn: { id: string } }>('review/start', { threadId: this.threadId, target: parsed.target, delivery: 'inline' }).then(
      (r) => {
        if (this.review === review) review.turn ??= r.turn.id;
        if (at !== undefined && fresh(r.turn.id)) this.emit({ type: 'rewind-point', point: r.turn.id, at });
        this.turnStarted(r.turn.id);
      },
    ).catch((err: unknown) => {
      if (this.review === review) this.review = null;
      this.starting = false;
      this.interruptWanted = false;
      this.turnId = null;
      if (!lacksMethod(err, 'review/start')) return fail(`Could not start the review: ${errorText(err)}`);
      this.reviewSupported = false;
      this.publishSession();
      this.publishCommands();
      this.notice('warn', 'review', 'The codex on this host does not support reviews from the pane, so /review is no longer offered here.');
      fail('The codex on this host does not support reviews from the pane. The review was not started.');
    });
  }

  /**
   * Whether the turn a `turn/start` (or `review/start`) answers with is one the message started: not the turn that
   * ran when it was sent, nor one seen before it was sent. A message codex folded into a running turn is no point.
   */
  private freshTurnCheck(): (turnId: string) => boolean {
    const running = this.turnId;
    const seen = this.turns.length;
    return (turnId) => turnId !== running && isRewindPoint(turnId) && (this.turns.removedBy(turnId) ?? 0) <= this.turns.length - seen;
  }

  /**
   * Remove the turn `point` and every later one from the thread (`thread/revert`). Codex has no dry run: the preview
   * is what this session saw of the thread, and an apply refuses when that changed since (`expect`). A codex that
   * does not know the method withdraws Rewind for the session. A revert codex does not answer (its reply timed out,
   * or the app-server went away) is an unknown outcome (`REWIND_UNANSWERED`), never a refusal: the thread is read
   * again to tell what it holds now (`TurnOrder.afterUnanswered`), the transcript says what was found, and until codex
   * reports the revert (`thread/reverted`) or the tab attaches again no other rewind is sent.
   */
  async rewind(point: string, mode: 'preview' | 'apply', expect?: AgentRewindPreview): Promise<AgentRewindPreview> {
    const rpc = this.rpc;
    if (!rpc || !this.threadId || !this.revertSupported) throw new Error('This session cannot rewind');
    if (this.unansweredRevert) throw new Error(UNANSWERED_REVERT_WAITS);
    if (this.turnId || this.starting) throw new Error('A turn is running');
    const turns = this.turns.removedBy(point);
    if (turns === null) throw new Error('That message does not start a turn of this thread');
    const preview: AgentRewindPreview = { kind: 'history', turns };
    if (mode === 'preview') return preview;
    if (!expect || expect.kind !== 'history' || expect.turns !== turns) throw new Error(THREAD_CHANGED_SINCE_CONFIRM);
    const threadId = this.threadId;
    try {
      await rpc.request('thread/revert', { threadId, beforeTurnId: point });
    } catch (err) {
      if (err instanceof CodexNoAnswer) {
        await this.afterUnansweredRevert(rpc, threadId, point, turns);
        throw new Error(REWIND_UNANSWERED);
      }
      if (!lacksMethod(err, 'thread/revert')) throw new Error(`Codex did not rewind: ${errorText(err)}`);
      this.revertSupported = false;
      this.publishSession();
      this.notice('warn', 'rewind', 'The codex on this host cannot rewind its history, so Rewind is no longer offered here.');
      throw new Error('The codex on this host cannot rewind its history; nothing was removed');
    }
    this.turns.revertTo(point);
    this.emit({ type: 'reverted', point, text: revertedText(turns) });
    return preview;
  }

  /**
   * Codex did not answer the revert to `point`: read the thread's newest turn and reconcile what this session knows of
   * its turns. A read that fails (the app-server is gone, or does not answer either) leaves the outcome unknown.
   */
  private async afterUnansweredRevert(rpc: CodexRpc, threadId: string, point: string, turns: number): Promise<void> {
    let newest: string | null | undefined;
    try {
      newest = await this.newestTurn(rpc, threadId);
    } catch (err) {
      logger.warn(`codex thread ${threadId} not read after an unanswered revert: ${shortReason(errorText(err))}`, 'agent');
    }
    const found = this.turns.afterUnanswered(point, newest);
    const text = unansweredText(found, turns);
    if (found === 'reverted') return this.emit({ type: 'reverted', point, text });
    this.unansweredRevert = { threadId, point };
    this.notice('warn', 'rewind', text);
  }

  /** The id of the thread's newest turn (null: it has none), from a one-item read; the whole-thread read on an older codex. */
  private async newestTurn(rpc: CodexRpc, threadId: string): Promise<string | null> {
    try {
      const page = await rpc.request<ThreadItemsResponse>('thread/items/list', { threadId, limit: 1, sortDirection: 'desc' }, RECONCILE_READ_MS);
      return page.data[0]?.turnId ?? null;
    } catch (err) {
      if (!isUnknownMethod(err)) throw err;
    }
    const { thread } = await rpc.request<ThreadReadResponse>('thread/read', { threadId, includeTurns: true }, RECONCILE_READ_MS);
    return thread.turns?.at(-1)?.id ?? null;
  }

  /** The user chose permissions stricter than the thread runs with, in any of the three values, not yet sent. */
  private stricterChangeWaiting(): boolean {
    const c = this.chosenPerms;
    const a = this.applied;
    return (
      policyRank(c.approvalPolicy) < policyRank(a.approvalPolicy) ||
      SANDBOX_KIND_RANK[c.sandbox] < SANDBOX_KIND_RANK[a.sandbox] ||
      REVIEWER_RANK[c.approvalsReviewer] < REVIEWER_RANK[a.approvalsReviewer]
    );
  }

  /** Adds input to the running turn (`turn/steer`); the turn id must be the live one. */
  async steer(text: string, images?: AgentImage[]): Promise<void> {
    const turnId = this.turnId;
    if (!turnId || !this.threadId) throw new Error('no turn is running');
    if (this.reviewSupported && parseReviewCommand(text)) throw new Error('a review is a turn of its own: it is sent when this turn ends');
    // Codex refuses input to a review while it runs ("ActiveTurnNotSteerable { turn_kind: Review }", probed).
    if (this.review) throw new Error('Codex takes no message into a running review: it is sent when the review ends');
    // Codex would take it into the turn it runs the user's command in, and answer it there.
    if (this.shellTurn === turnId) throw new Error('a shell command is running: the message is sent when it has ended');
    await this.rpc!.request('turn/steer', {
      threadId: this.threadId,
      expectedTurnId: turnId,
      input: [...codexImageInputs(images), { type: 'text', text, text_elements: [] }],
    });
  }

  async interrupt(): Promise<void> {
    this.declineWhere((p) => this.inRunningTurn(p));
    // The turn id arrives with the turn/start reply; interrupt it then if needed.
    // With no turn running or starting there is nothing to latch on to.
    if (!this.turnId && !this.starting) return;
    this.interruptWanted = true;
    await this.interruptTurn();
  }

  approve(requestId: string, choiceId: string): void {
    const p = this.pending.get(requestId);
    if (p?.url !== undefined) return this.answerUrl(requestId, p, p.url, choiceId);
    const result = p?.results?.[choiceId];
    if (!p || result === undefined) throw new Error('not one of the choices of this request');
    this.pending.delete(requestId);
    this.rpc?.respond(p.rpcId, result);
  }

  answer(requestId: string, answers: Record<string, string[]>): void {
    const p = this.pending.get(requestId);
    if (p?.form) {
      // Checked against the server's schema first: an answer that does not fit leaves the request waiting.
      const content = formContent(p.form, answers);
      this.pending.delete(requestId);
      this.rpc?.respond(p.rpcId, { action: 'accept', content, _meta: null });
      return;
    }
    if (!p?.question) throw new Error('no such question');
    this.pending.delete(requestId);
    this.rpc?.respond(p.rpcId, {
      answers: Object.fromEntries(Object.entries(answers).map(([id, a]) => [id, { answers: a }])),
    });
  }

  decline(requestId: string): void {
    const p = this.pending.get(requestId);
    if (!p) throw new Error('no such request');
    this.pending.delete(requestId);
    this.refuse(p);
  }

  /**
   * Ends this adapter. Over a broker that is a DETACH: an approval that is waiting stays
   * waiting in the helper (a reattach is shown it again), because a lost channel, a failed
   * start and an app quit all end here and none of them is the user's answer. The session
   * itself ends only through {@link stopSession}.
   */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (!this.broker) this.declineWhere(() => true);
    this.dropped.report();
    await Promise.all([...this.connections].map((c) => c.close()));
  }

  /** End the session itself: decline what waits, detach, then ask the helper to stop the app-server. */
  async stopSession(): Promise<void> {
    if (this.broker && !this.stopped) this.declineWhere(() => true);
    await this.stop();
    if (this.broker) await this.broker.client.stop(this.broker.id);
  }

  private connect(args: string[], cwd: string, quiet: boolean): CodexRpc {
    if (this.stopped) throw new Error('the session was stopped');
    // The broker serves one view at a time: a second attach would end this one.
    if (this.broker && this.rpc) throw new Error('a broker session has one connection');
    const transport: CodexTransport = this.broker
      ? brokerCodexTransport(this.broker.client, this.broker.id, this.broker.from)
      : this.spawn(['app-server', ...args], cwd);
    const rpc = new CodexRpc(transport, {
      notification: (method, params) => {
        if (!quiet) this.notification(method, (params ?? {}) as Params);
      },
      request: (id, method, params) => {
        if (quiet || this.stopped) return;
        try {
          this.serverRequest(id, method, (params ?? {}) as Params);
        } catch (err) {
          // The transport replies with an error; forget anything half registered.
          for (const [requestId, p] of this.pending) if (p.rpcId === id) this.pending.delete(requestId);
          throw err;
        }
      },
      malformed: (what) => {
        this.dropped.add(`malformed:${what}`);
        if (!quiet && this.dropped.counts.get(`malformed:${what}`) === 1) {
          this.notice('warn', 'malformed', `A message from codex could not be processed (${what})`);
        }
      },
      exit: (detail) => {
        if (!quiet && !this.stopped) this.end(detail);
      },
    });
    this.connections.add(rpc);
    return rpc;
  }

  private end(message: string): void {
    this.emit({ type: 'error', message });
    this.emit({ type: 'status', state: 'ended' });
  }

  /**
   * The thread's reported policy and reviewer: one looser than the one asked for (or one in flight)
   * throws, a stricter known one is adopted.
   */
  private checkPolicy(policy: unknown, reviewer: unknown): void {
    if (reviewer !== undefined) this.checkReviewer(reviewer);
    if (policy === undefined || policy === this.applied.approvalPolicy || policy === this.inFlight?.approvalPolicy) {
      if (policy !== undefined && policy !== this.applied.approvalPolicy) this.adoptPermissions({ approvalPolicy: policy as CodexApprovalPolicy }, true);
      return;
    }
    const ceiling = Math.max(policyRank(this.applied.approvalPolicy), this.inFlight?.approvalPolicy ? policyRank(this.inFlight.approvalPolicy) : -1);
    if (!isCodexApprovalPolicy(policy) || policyRank(policy) > ceiling) {
      throw new Error(`codex did not apply the approval policy "${this.applied.approvalPolicy}" (it reports "${String(policy)}")`);
    }
    this.adoptPermissions({ approvalPolicy: policy }, false);
  }

  /** The thread's reported reviewer: `auto_review` only when asked for (or in flight); `user` is always stricter. */
  private checkReviewer(reported: unknown): void {
    const r = codexReviewerOf(reported);
    if (r === this.applied.approvalsReviewer) return;
    if (r !== null && r === this.inFlight?.approvalsReviewer) return this.adoptPermissions({ approvalsReviewer: r }, true);
    if (r === null || REVIEWER_RANK[r] > REVIEWER_RANK[this.applied.approvalsReviewer]) {
      throw new Error(
        this.applied.approvalsReviewer === 'user'
          ? `codex did not route approvals to the user (it reports "${String(reported)}")`
          : `codex did not apply the approvals reviewer "${this.applied.approvalsReviewer}" (it reports "${String(reported)}")`,
      );
    }
    this.adoptPermissions({ approvalsReviewer: r }, false);
  }

  /**
   * The thread now runs with these: what is shown, and what a later change is measured from.
   * `requested`: the value is one this adapter asked for, so the user's choice (possibly newer than
   * that request) is left alone. Otherwise codex narrowed it on its own, and a choice that was not
   * waiting to be sent follows it.
   */
  private adoptPermissions(p: Partial<CodexPermissions>, requested: boolean): void {
    const before = this.applied;
    this.applied = { ...this.applied, ...p };
    if (this.inFlight) {
      const left = Object.fromEntries(
        Object.entries(this.inFlight).filter(([k, v]) => this.applied[k as keyof CodexPermissions] !== v),
      ) as Partial<CodexPermissions>;
      this.inFlight = Object.keys(left).length > 0 ? left : null;
    }
    if (!requested) {
      if (p.sandbox && this.chosenPerms.sandbox === before.sandbox) this.chosenPerms.sandbox = p.sandbox;
      if (p.approvalPolicy && this.chosenPerms.approvalPolicy === before.approvalPolicy) this.chosenPerms.approvalPolicy = p.approvalPolicy;
      if (p.approvalsReviewer && this.chosenPerms.approvalsReviewer === before.approvalsReviewer) {
        this.chosenPerms.approvalsReviewer = p.approvalsReviewer;
      }
    }
    // The base a same-kind report is measured from follows the kind now applied.
    if (p.sandbox && this.sandbox?.type !== SANDBOX_TYPE[p.sandbox]) {
      this.sandbox = sandboxPolicyOf(p.sandbox);
      this.setup = { ...this.setup, ...sandboxFacts(this.sandbox, this.cwd) };
      this.publishSession();
    }
    const next = { ...this.setup, permissionMode: this.applied.approvalPolicy, reviewer: this.applied.approvalsReviewer };
    if (JSON.stringify(next) !== JSON.stringify(this.setup)) {
      this.setup = next;
      this.publishSession();
    }
    this.publishSettings();
  }

  private refuse(p: Pending): void {
    if (p.declined === null) this.rpc?.respondError(p.rpcId, -32601, 'Declined by the user in Agent Cockpit');
    else this.rpc?.respond(p.rpcId, p.declined);
  }

  private inRunningTurn(p: Pending): boolean {
    if (p.turn === null || this.finished.has(p.turn)) return false;
    // A review's inner turn is part of the running review.
    return this.turnId === null || p.turn === this.turnId || p.turn === this.activeInner();
  }

  private declineWhere(match: (p: Pending) => boolean): void {
    for (const [requestId, p] of [...this.pending]) {
      if (!match(p)) continue;
      this.pending.delete(requestId);
      this.refuse(p);
      this.emit({ type: 'resolved', requestId, outcome: 'declined' });
    }
  }

  private async interruptTurn(): Promise<void> {
    if (!this.interruptWanted || !this.turnId) return;
    // A review's own turn cannot be interrupted, only its inner turn once codex runs it: stay latched until then
    // (the inner `turn/started` sends it).
    if (this.review?.turn === this.turnId && !this.activeInner()) return;
    this.interruptWanted = false;
    // While a review runs, codex's active turn is its inner one: interrupting the review's own turn is refused.
    await this.rpc?.request('turn/interrupt', { threadId: this.threadId, turnId: this.activeInner() ?? this.turnId });
  }

  /** The inner turn running inside the session's current turn, if any. */
  private activeInner(): string | null {
    return this.innerTurn && this.innerTurn.root === this.turnId ? this.innerTurn.id : null;
  }

  private turnStarted(turnId: string): void {
    this.turns.add(turnId);
    if (this.turnId === turnId) return;
    // Whether this view asked for a turn (a message, a review, a `!command` still waited for).
    const asked = this.starting;
    // A reply that arrives after its turn already completed must not reopen it.
    if (this.finished.has(turnId)) {
      this.starting = false;
      this.interruptWanted = false;
      return;
    }
    this.starting = false;
    this.turnId = turnId;
    const ask = this.shellAsked;
    // The turn codex runs the command in (a `!command` is only sent while no turn runs or starts). Once the wait ran
    // out, only a turn this view did not ask for is the command's own late turn; a message's turn is not (the command
    // may still join it: see the item).
    if (ask && (!ask.expired || !asked)) {
      this.shellTurn = turnId;
      if (ask.timer) clearTimeout(ask.timer);
      ask.timer = null;
      if (ask.expired) {
        this.notice('warn', 'shell-late', 'codex started the command late; it runs now');
        if (ask.stop) this.interruptWanted = true;
      }
    }
    this.emit({ type: 'turn', phase: 'started', turnId });
    this.interruptLatched();
  }

  /** Sends an interrupt the user asked for before the turn could take it. */
  private interruptLatched(): void {
    void this.interruptTurn().catch((err: unknown) =>
      this.emit({ type: 'error', message: `Interrupt failed: ${(err as Error).message}` }),
    );
  }

  private publishModels(): void {
    if (this.modelList.length === 0) return;
    const cur = this.setup.model;
    const models = this.modelList.map(({ id, label, description }) => ({ id, label, ...(description ? { description } : {}) }));
    if (cur && !models.some((m) => m.id === cur)) models.unshift({ id: cur, label: cur });
    this.emit({ type: 'models', models, ...(cur ? { current: cur } : {}) });
  }

  async rename(name: string): Promise<void> {
    if (!this.rpc || !this.threadId) throw new Error('the session is not running');
    await this.rpc.request('thread/name/set', { threadId: this.threadId, name });
  }

  /**
   * `thread/compact/start`: codex answers at once and is expected to report the compaction as a turn of its own
   * (`turn/*`, a `contextCompaction` item; not seen live, it needs a model call), which moves the run status. Refused while a turn of ours runs or starts. A codex that
   * does not know the method withdraws `/compact` for the session, with a notice.
   */
  async compact(): Promise<void> {
    if (!this.rpc || !this.threadId) throw new Error('the session is not running');
    if (!this.compactSupported) throw new Error('the codex on this host cannot compact from the pane');
    if (this.turnId || this.starting) throw new Error('a turn is running: compact when it has ended');
    try {
      await this.rpc.request('thread/compact/start', { threadId: this.threadId });
    } catch (err) {
      if (!lacksMethod(err, 'thread/compact/start')) throw err;
      this.compactSupported = false;
      this.publishSession();
      this.publishCommands();
      this.notice('warn', 'compact', 'The codex on this host does not support compacting from the pane, so /compact is no longer offered here.');
      throw new Error('the codex on this host does not support compacting from the pane');
    }
  }

  /**
   * The user's own `!command`: `thread/shellCommand`, which codex runs in the thread's shell, unsandboxed with full
   * access (its schema says so), as a turn of its own (probed on 0.178: the reply is `{}`, then `turn/started`, one
   * `commandExecution` item with `source: userShell`, its output deltas, `turn/completed`; `turn/interrupt` stops it;
   * `timeoutMs` ends it with exit 124). Codex keeps the command and its output in the thread, so the model reads them
   * with the next message. Only while no turn of ours runs or starts: codex would put it into the running turn
   * (probed). A codex that does not know the method refuses every later one, with a notice.
   */
  async shell(command: string, opts: { excludeFromContext: boolean }): Promise<void> {
    if (!this.rpc || !this.threadId) throw new Error('the session is not running');
    if (!this.shellSupported) throw new Error(SHELL_UNSUPPORTED);
    if (opts.excludeFromContext) throw new Error("codex keeps a shell command's output in the conversation");
    if (this.turnId || this.starting) throw new Error('a turn is running: run the command when it has ended');
    if (this.shellAsked?.expired) throw new Error('codex has not started the last command and may still run it: wait for it before running another');
    this.interruptWanted = false;
    this.starting = true;
    const asked: ShellAsk = { text: command, timer: null, expired: false, stop: false };
    this.shellAsked = asked;
    try {
      await this.rpc.request('thread/shellCommand', { threadId: this.threadId, command, timeoutMs: SHELL_TIMEOUT_MS });
    } catch (err) {
      // Only while no turn of the command's own was seen: a refusal that comes after it started leaves that turn be.
      if (!this.turnId) {
        this.starting = false;
        this.interruptWanted = false;
        if (this.shellAsked === asked) this.shellAsked = null;
      }
      if (!lacksMethod(err, 'thread/shellCommand')) throw err;
      this.shellSupported = false;
      this.publishSession();
      this.notice('warn', 'shell', `${SHELL_UNSUPPORTED}, so a typed ! is no longer run here.`);
      throw new Error(SHELL_UNSUPPORTED);
    }
    // Taken: its turn should start at once. Without one the session would show running for good.
    if (this.shellAsked === asked && !this.turnId) {
      asked.timer = setTimeout(() => {
        if (this.shellAsked !== asked || this.turnId || this.stopped) return;
        // The session stops showing running, but the ask stays: a late start is still this command.
        asked.expired = true;
        asked.stop = this.interruptWanted;
        this.starting = false;
        this.interruptWanted = false;
        asked.timer = setTimeout(() => {
          if (this.shellAsked === asked && this.shellTurn === null) this.shellAsked = null;
        }, SHELL_LATE_MS);
        asked.timer.unref?.();
        this.emit({
          type: 'turn',
          phase: 'ended',
          turnId: `shell-${randomUUID().slice(0, 8)}`,
          outcome: 'failed',
          error: SHELL_NOT_STARTED,
        });
      }, SHELL_START_TIMEOUT_MS);
      asked.timer.unref?.();
    }
  }

  /**
   * The thread's goal: `set` (the user's objective, `origin: user`), `clear`, `get` or `resume`. What it is now is
   * published as `goal` and said in the returned sentence. A refusal is thrown as codex said it; one that means this
   * thread keeps no goals at all withdraws `/goal` with a notice.
   *
   * `resume` is `thread/goal/set` with `status: active` and no objective (the goal's own stays), as the user. Codex
   * accepts that from every status and an active goal starts a turn of its own (probed on 0.178), so the goal is read
   * from codex first and resumed only from a status in `RESUMABLE_GOAL_STATUSES`: a stale view never starts another
   * turn on a goal already active nor revives a complete one. Single-flight: a resume asked while one is in flight
   * (the Resume button and a typed `/goal resume` both come here) shares that one's outcome.
   */
  async goal(action: AgentGoalAction, objective?: string): Promise<string> {
    if (action === 'resume') {
      if (this.resumingGoal) return this.resumingGoal;
      const run = this.changeGoal(action);
      this.resumingGoal = run;
      const done = (): void => {
        if (this.resumingGoal === run) this.resumingGoal = null;
      };
      run.then(done, done);
      return run;
    }
    return this.changeGoal(action, objective);
  }

  private async changeGoal(action: AgentGoalAction, objective?: string): Promise<string> {
    if (!this.rpc || !this.threadId) throw new Error('the session is not running');
    if (this.goalSupport !== 'yes') throw new Error('this Codex session does not keep goals');
    let method = action === 'resume' ? 'thread/goal/get' : `thread/goal/${action}`;
    const threadId = this.threadId;
    try {
      switch (action) {
        case 'resume': {
          const now = mapGoal((await this.rpc.request<{ goal?: unknown }>(method, { threadId })).goal);
          this.publishGoal(now);
          const refusal = goalResumeRefusal(now);
          if (refusal) throw new Error(refusal);
          method = 'thread/goal/set';
          const r = await this.rpc.request<{ goal?: unknown }>(method, { threadId, status: 'active', origin: 'user' });
          const goal = mapGoal(r.goal);
          this.publishGoal(goal);
          // A codex that ignored `status` answers with the goal as it was: say so rather than "resumed".
          if (goal && goal.status !== 'active') throw new Error(`Codex did not resume the goal: it is ${goalStatusText(goal.status)}.`);
          return goal ? `Goal resumed. ${goalSentence(goal)}` : 'Goal resumed.';
        }
        case 'set': {
          const text = objective?.trim() ?? '';
          if (!text) throw new Error('Give the goal an objective: /goal <objective>');
          const r = await this.rpc.request<{ goal?: unknown }>(method, { threadId, objective: text, origin: 'user' });
          const goal = mapGoal(r.goal);
          this.publishGoal(goal);
          return goal ? `Goal set. ${goalSentence(goal)}` : 'Goal set.';
        }
        case 'clear': {
          const r = await this.rpc.request<{ cleared?: unknown }>(method, { threadId, origin: 'user' });
          this.publishGoal(null);
          return r.cleared === false ? 'No goal was set.' : 'Goal cleared.';
        }
        case 'get': {
          const r = await this.rpc.request<{ goal?: unknown }>(method, { threadId });
          const goal = mapGoal(r.goal);
          this.publishGoal(goal);
          return goalSentence(goal);
        }
      }
    } catch (err) {
      if (!goalsUnavailable(err, method)) throw err;
      this.withdrawGoal(err);
      throw new Error(`Codex does not keep goals for this session (${shortReason(errorText(err))}), so /goal is no longer offered here.`);
    }
  }

  /** At start: does this thread keep goals, and which does it have (a resumed or reattached thread may have one). */
  private async readGoal(rpc: CodexRpc): Promise<void> {
    let goal: AgentGoal | null;
    try {
      goal = mapGoal((await rpc.request<{ goal?: unknown }>('thread/goal/get', { threadId: this.threadId })).goal);
    } catch (err) {
      if (this.stopped) return;
      // Not a goal-keeping thread (old codex, `features.goals` off, ephemeral): /goal is simply not offered.
      // Any other failure leaves it unknown, so not offered either; the reason goes to the log.
      if (goalsUnavailable(err, 'thread/goal/get')) this.goalSupport = 'no';
      this.debug(`codex goal read failed: ${shortReason(errorText(err))}`);
      return;
    }
    if (this.stopped) return;
    this.goalSupport = 'yes';
    this.publishSession();
    this.publishCommands();
    this.publishGoal(goal);
  }

  private withdrawGoal(err: unknown): void {
    if (this.goalSupport === 'no') return;
    this.goalSupport = 'no';
    this.publishSession();
    this.publishCommands();
    this.publishGoal(null);
    this.notice('warn', 'goal', `Codex does not keep goals for this session, so /goal is no longer offered here: ${shortReason(errorText(err))}`);
  }

  private publishGoal(goal: AgentGoal | null): void {
    const key = JSON.stringify(goal);
    if (this.stopped || key === this.lastGoal) return;
    this.lastGoal = key;
    this.emit({ type: 'goal', goal });
  }

  /** The `/` list: the pane's own commands this codex supports, then the enabled skills. */
  private publishCommands(): void {
    const commands: AgentCommand[] = [
      { name: 'rename', description: 'Rename this session and its tab', argumentHint: '<name>', source: 'builtin' },
      ...(this.broker !== null ? [CD_COMMAND] : []),
      ...(this.compactSupported ? [COMPACT_COMMAND] : []),
      ...(this.goalSupport === 'yes' ? [GOAL_COMMAND] : []),
      ...(this.reviewSupported ? [REVIEW_COMMAND] : []),
      ...this.skills.map((s) => ({
        name: s.name,
        description: s.shortDescription ?? s.description,
        argumentHint: '',
        source: (s.pluginId ? 'plugin' : 'skill') as 'plugin' | 'skill',
      })),
    ];
    this.emit({ type: 'commands', commands });
  }

  async setModel(model: string): Promise<void> {
    if (!this.modelList.some((m) => m.id === model)) throw new Error('that model is not on offer');
    this.chosenModel = model;
    this.setup = { ...this.setup, model };
    const row = this.modelList.find((m) => m.id === model)!;
    if (!row.efforts.some((e) => e.id === this.chosen.effort)) this.chosen.effort = null;
    if (this.chosen.speed !== STANDARD_TIER && !row.tiers.some((t) => t.id === this.chosen.speed)) this.chosen.speed = null;
    if (row.efforts.length === 0) this.chosen.summary = null;
    this.publishSession();
    this.publishModels();
    this.publishSettings();
  }

  /**
   * The one permissions picker: Codex's own presets, each standing for its approval policy, sandbox
   * and reviewer together, with what was chosen here for the next turns. Values that match no preset
   * are listed once as themselves (`Custom (...)`), never under a preset's name; they cannot be
   * chosen again once left. Auto-review is left out once this codex refused `auto_review`.
   */
  private permissionSettings(): AgentSetting[] {
    const presets = CODEX_PRESETS.filter((p) => !(this.reviewerUnsupported && p.approvalsReviewer === 'auto_review'));
    const current = codexChoiceOf(this.chosenPerms);
    const choices: AgentSetting['choices'] = presets.map((p) => codexPermissionChoice(p));
    if (!presets.some((p) => p.id === current)) choices.push(codexPermissionChoice(this.chosenPerms));
    return [{ id: PERMISSION_SETTING.codex, label: 'Permissions', choices, current, note: APPLIES_NEXT }];
  }

  /** The offered row of the model the next turn uses. */
  private currentRow(): (typeof this.modelList)[number] | undefined {
    return this.modelList.find((m) => m.id === this.setup.model);
  }

  /**
   * The service tier a value names on this model: its id, or its name (`service_tier = "fast"` in config.toml
   * names the tier codex lists as `priority`, "Fast"); `default`/`standard` and no tier are standard speed.
   */
  private tierOf(row: (typeof this.modelList)[number], v: string | null): string | null {
    if (!v) return null;
    const low = v.toLowerCase();
    if (low === STANDARD_TIER || low === 'standard') return STANDARD_TIER;
    return row.tiers.find((t) => t.id === v || t.name.toLowerCase() === low)?.id ?? null;
  }

  /** The effort and tier the thread runs with now; null before it reported (a null report is the model's own default). */
  private actual(row: (typeof this.modelList)[number]): { effort: string | null; speed: string | null } {
    if (!this.reportedKnown) return { effort: null, speed: null };
    return {
      effort: this.reported.effort ?? row.defaultEffort,
      speed: this.reported.speed ? (this.tierOf(row, this.reported.speed) ?? this.reported.speed) : (this.tierOf(row, row.defaultTier) ?? STANDARD_TIER),
    };
  }

  /**
   * The tier the picker shows: chosen here, else configured, else what runs (what runs first for a resumed or
   * reattached thread), else the model's default, else standard.
   */
  private tierShown(row: (typeof this.modelList)[number]): string {
    const actual = this.actual(row).speed;
    const configured = this.tierOf(row, this.configured.speed);
    const running = actual ? this.tierOf(row, actual) : null;
    return (
      this.tierOf(row, this.chosen.speed) ??
      // A thread that keeps what it runs never runs the configured tier over a reported one, even one not listed.
      (this.keepsRecorded ? (actual ? running : configured) : (configured ?? running)) ??
      this.tierOf(row, row.defaultTier) ??
      STANDARD_TIER
    );
  }

  /**
   * What the next `turn/start` sends: a choice made here, else, on a brand-new thread only, the configured value
   * when the thread runs another, so the level the picker shows is the one that runs. A resumed or reattached thread
   * keeps the level it recorded: the configuration is not sent over it.
   */
  private levelsToSend(): Partial<Record<Level, string>> {
    const row = this.currentRow();
    if (!row) return { ...(this.chosen.effort ? { effort: this.chosen.effort } : {}), ...(this.chosen.speed ? { speed: this.chosen.speed } : {}) };
    const actual = this.actual(row);
    const effortIds = row.efforts.map((e) => e.id);
    const configuredEffort = !this.keepsRecorded && this.configured.effort && effortIds.includes(this.configured.effort) ? this.configured.effort : null;
    const effort = this.chosen.effort ?? (configuredEffort && configuredEffort !== actual.effort ? configuredEffort : null);
    const configuredTier = this.keepsRecorded ? null : this.tierOf(row, this.configured.speed);
    // A chosen tier is sent with every turn, as the effort is; standard speed (codex's id: `default`) only to
    // leave another tier, and a configured one only when the thread runs another.
    const keep = this.chosen.speed !== STANDARD_TIER ? this.chosen.speed : null;
    const wanted = this.chosen.speed ?? configuredTier;
    const speed = keep ?? (wanted && actual.speed !== null && wanted !== actual.speed ? wanted : null);
    // The reasoning summary: only a choice made here, only for a model with reasoning, and only when the thread runs
    // another (codex keeps an accepted one for later turns). Codex's configuration is its own.
    const summary = row.efforts.length > 0 && this.chosen.summary !== this.reported.summary ? this.chosen.summary : null;
    return {
      ...(effort ? { effort } : {}),
      ...(speed && row.tiers.length > 0 ? { speed } : {}),
      ...(summary ? { summary } : {}),
    };
  }

  /** A `turn/start` with these values was accepted: the thread runs with them from now on. */
  private adoptLevels(sent: Partial<Record<Level, string>>): void {
    if (!sent.effort && !sent.speed && !sent.summary) return;
    this.reported = {
      effort: sent.effort ?? this.reported.effort,
      speed: sent.speed ?? this.reported.speed,
      summary: sent.summary ?? this.reported.summary,
    };
    this.reportedKnown = true;
    this.publishSettings();
  }

  /**
   * What the current model offers for effort and speed. Each names the value in use, never a "default": chosen
   * here, else codex's configuration (a brand-new thread; a resumed or reattached one puts what it reports first),
   * else what the thread reports, else the model's own default.
   */
  private currentSettings(): AgentSetting[] {
    const row = this.currentRow();
    const settings: AgentSetting[] = this.threadId ? this.permissionSettings() : [];
    if (!row) return settings;
    const actual = this.actual(row);
    if (row.efforts.length > 0) {
      const shown = effortShown(
        row.efforts.map((e) => e.id),
        {
          chosen: this.chosen.effort,
          configured: this.configured.effort,
          reported: actual.effort,
          modelDefault: row.defaultEffort,
          reattached: this.keepsRecorded,
        },
      );
      settings.push({
        id: 'effort',
        label: 'Reasoning effort',
        choices: row.efforts.map((e) => ({ id: e.id, label: e.id === shown.current ? shown.label : e.id, description: e.description })),
        current: shown.current,
      });
    }
    if (row.tiers.length > 0) {
      const current = this.tierShown(row);
      const name = (id: string): string => (id === STANDARD_TIER ? 'Standard' : (row.tiers.find((t) => t.id === id)?.name ?? id));
      const label = (id: string): string => (id === current && actual.speed && actual.speed !== current ? `${name(id)} (applied: ${name(actual.speed)})` : name(id));
      settings.push({
        id: 'speed',
        label: 'Speed',
        choices: [
          { id: STANDARD_TIER, label: label(STANDARD_TIER), description: 'Standard speed and usage' },
          ...row.tiers.filter((t) => t.id !== STANDARD_TIER).map((t) => ({ id: t.id, label: label(t.id), description: t.description })),
        ],
        current,
      });
    }
    // A model with reasoning: how much of it codex summarizes. What runs: chosen here, else what the thread reported,
    // else, on a brand-new thread only, codex's configuration (codex applies it to a new thread itself), else
    // `Auto (not reported)`. A resumed or reattached thread keeps what it recorded, which it has not reported: the
    // configuration is not claimed for it.
    if (row.efforts.length > 0) {
      // A reported value codex has and this build does not know is named as it is, with no choice checked.
      const known = this.chosen.summary ?? this.reported.summary ?? (this.keepsRecorded ? null : this.configured.summary);
      const current = known ?? 'auto';
      settings.push({
        id: 'summary',
        label: 'Reasoning summary',
        choices: SUMMARY_CHOICES.map((c) => ({ ...c, label: c.id === current && !known ? `${c.label} (not reported)` : c.label })),
        current,
        note: APPLIES_NEXT,
      });
    }
    return settings;
  }

  private publishSettings(): void {
    this.emit({ type: 'settings', settings: this.currentSettings() });
  }

  async setSetting(id: string, value: string): Promise<void> {
    const setting = this.currentSettings().find((s) => s.id === id);
    if (!setting || !setting.choices.some((c) => c.id === value)) throw new Error('that setting is not on offer');
    if (id === PERMISSION_SETTING.codex) {
      // A preset sets all three values at once; the only custom value on offer is the current one.
      const p = codexPermissionsOfChoice(value);
      if (!p) throw new Error('that setting is not on offer');
      this.chosenPerms = { ...p };
    } else this.chosen[id as Level] = value;
    this.publishSettings();
  }

  /**
   * Only `sign-in` (enable and disable exist only as a config write): `mcpServer/oauth/login` for a server the listing
   * reports signed out, on the user's click. Codex runs the login and stores the token; the cockpit opens the
   * authorization page in the system browser and keeps nothing of it. `mcpServer/oauthLogin/completed` ends it.
   */
  async mcpAction(server: string, action: McpAction): Promise<void> {
    if (action !== 'sign-in') throw new Error('Codex sessions cannot change MCP servers from here');
    const open = this.openUrl;
    if (!this.capabilities().mcpSignIn || !open) throw new Error('This session cannot sign in to an MCP server from the pane');
    if (!this.needsSignIn.has(server)) throw new Error('That MCP server does not need a sign-in');
    if (this.signingIn.has(server)) throw new Error('A sign-in to that server is already waiting for your browser');
    const rpc = this.rpc;
    if (!rpc) throw new Error('the session is not running');
    this.signingIn.set(server, null);
    try {
      const r = await rpc.request<{ authorizationUrl?: unknown; loginId?: unknown }>('mcpServer/oauth/login', {
        name: server,
        threadId: this.threadId,
      });
      const checked = checkExternalUrl(r.authorizationUrl, { loopback: this.broker?.client.remote !== true });
      if (!('url' in checked)) throw new Error(`the sign-in page is not opened: ${checked.error}`);
      this.signingIn.set(server, typeof r.loginId === 'string' ? r.loginId : null);
      this.publishSession();
      await open(checked.url);
    } catch (err) {
      this.signingIn.delete(server);
      this.publishSession();
      // The text codex gives may hold the address: never more than its origin is shown.
      throw new Error(cleanServerText(withoutUrlDetails(errorText(err)), 300));
    }
  }

  /** The end of a sign-in this view started (`mcpServer/oauthLogin/completed`). */
  private signInCompleted(params: Params): void {
    const server = typeof params['name'] === 'string' ? params['name'] : '';
    if (!this.signingIn.has(server)) return;
    const waiting = this.signingIn.get(server);
    if (waiting && typeof params['loginId'] === 'string' && params['loginId'] !== waiting) return;
    this.signingIn.delete(server);
    const name = cleanServerText(server, ELICIT_LABEL_LIMIT);
    if (params['success'] === true) {
      this.needsSignIn.delete(server);
      this.notice('info', 'mcp-sign-in', `Signed in to MCP server "${name}"`);
    } else {
      const why = cleanServerText(withoutUrlDetails(typeof params['error'] === 'string' ? params['error'] : ''), 300);
      this.notice('warn', 'mcp-sign-in', `The sign-in to MCP server "${name}" did not finish${why ? `: ${why}` : ''}`);
    }
    this.publishSession();
  }

  /**
   * "Open in browser": the page opens in the system browser and only then does the server hear `accept`; a page that
   * could not be opened answers `cancel`. "Decline" declines.
   */
  private answerUrl(requestId: string, p: Pending, url: string, choiceId: string): void {
    if (choiceId !== 'open' && choiceId !== 'decline') throw new Error('not one of the choices of this request');
    this.pending.delete(requestId);
    const rpc = this.rpc;
    if (choiceId === 'decline') return void rpc?.respond(p.rpcId, p.declined);
    const open = this.openUrl;
    if (!open) return void rpc?.respond(p.rpcId, { action: 'cancel', content: null, _meta: null });
    void open(url).then(
      () => rpc?.respond(p.rpcId, { action: 'accept', content: null, _meta: null }),
      () => {
        rpc?.respond(p.rpcId, { action: 'cancel', content: null, _meta: null });
        if (!this.stopped) this.notice('warn', 'elicitation', 'The page could not be opened in your browser');
      },
    );
  }

  private publishSession(): void {
    if (!this.threadId) return; // published once the thread exists
    this.emit({
      type: 'session',
      sessionId: this.threadId,
      harness: 'codex',
      ...(this.setup.model ? { model: this.setup.model } : {}),
      capabilities: this.capabilities(),
      setup: {
        ...this.setup,
        mcp: [...this.mcp].map(([name, state]) => ({
          name,
          state: this.signingIn.has(name) ? 'signing in' : this.needsSignIn.has(name) ? 'needs sign-in' : state,
        })),
        plugins: [...this.plugins],
      },
    });
  }

  /** The plan's rate-limit windows, for the composer's bar; a build that cannot say leaves the bar without them. */
  private async readLimits(rpc: CodexRpc): Promise<void> {
    try {
      this.publishLimits((await rpc.request<{ rateLimits?: unknown }>('account/rateLimits/read', {})).rateLimits);
    } catch {
      this.debug('could not read plan limits');
    }
  }

  private publishLimits(snapshot: unknown): void {
    const limits = limitsFromCodexSnapshot(snapshot);
    if (this.stopped || !limits) return;
    const key = JSON.stringify(limits);
    if (key === this.lastLimits) return;
    this.lastLimits = key;
    this.emit({ type: 'limits', ...limits });
  }

  private async loadListings(): Promise<void> {
    const rpc = this.rpc!;
    const attempt = async (what: string, run: () => Promise<void>): Promise<void> => {
      try {
        await run();
      } catch {
        if (!this.stopped) {
          this.emit({ type: 'notice', level: 'warn', code: 'listing', text: `Could not list ${what}` });
        }
      }
    };
    await Promise.all([
      attempt('models', async () => {
        const rows: typeof this.modelList = [];
        let cursor: string | null = null;
        do {
          const page: {
            data: {
              model: string;
              displayName: string;
              description: string;
              hidden: boolean;
              supportedReasoningEfforts?: { reasoningEffort: string; description: string }[];
              serviceTiers?: { id: string; name: string; description: string }[];
              defaultReasoningEffort?: string | null;
              defaultServiceTier?: string | null;
              inputModalities?: string[] | null;
            }[];
            nextCursor: string | null;
          } = await rpc.request('model/list', { ...(cursor ? { cursor } : {}) });
          for (const m of page.data) {
            if (m.hidden) continue;
            rows.push({
              id: m.model,
              label: m.displayName || m.model,
              ...(m.description ? { description: m.description } : {}),
              efforts: (m.supportedReasoningEfforts ?? []).map((e) => ({ id: e.reasoningEffort, description: e.description })),
              tiers: m.serviceTiers ?? [],
              defaultEffort: textOrNull(m.defaultReasoningEffort),
              defaultTier: textOrNull(m.defaultServiceTier),
              images: !Array.isArray(m.inputModalities) || m.inputModalities.includes('image'),
            });
          }
          cursor = page.nextCursor;
        } while (cursor);
        this.modelList = rows;
        this.publishModels();
        this.publishSettings();
      }),
      attempt('MCP servers', async () => {
        let cursor: string | null = null;
        do {
          const page: { data: McpServerStatus[]; nextCursor: string | null } = await rpc.request('mcpServerStatus/list', {
            threadId: this.threadId,
            ...(cursor ? { cursor } : {}),
          });
          for (const s of page.data) {
            if (s.pluginId) this.plugins.add(s.pluginId);
            if (s.authStatus === 'notLoggedIn') this.needsSignIn.add(s.name);
            // A startup notification is more precise than the listing.
            if (this.mcp.has(s.name)) continue;
            const status = typeof s.runtimeStatus === 'string' ? s.runtimeStatus : null;
            // "needs sign-in" is laid over this by `publishSession` until a sign-in succeeds.
            this.mcp.set(s.name, status ?? (s.toolsError ? 'failed' : 'listed'));
          }
          cursor = page.nextCursor;
        } while (cursor);
      }),
      attempt('skills', () => this.loadSkills()),
      attempt('hooks', async () => {
        const r = await rpc.request<{ data: Array<{ hooks: unknown[]; errors?: unknown[] }> }>('hooks/list', {
          cwds: [this.cwd],
        });
        this.setup.hooks = r.data.reduce((n, e) => n + e.hooks.length, 0);
      }),
    ]);
    if (!this.stopped) this.publishSession();
  }

  private async loadSkills(): Promise<void> {
    const r = await this.rpc!.request<{ data: Array<{ skills: SkillMetadata[]; errors?: unknown[] }> }>('skills/list', {
      cwds: [this.cwd],
    });
    this.skills = r.data.flatMap((e) => e.skills).filter((s) => s.enabled);
    this.setup.skills = this.skills.length;
    for (const s of this.skills) if (s.pluginId) this.plugins.add(s.pluginId);
    this.publishCommands();
  }

  private putItem(item: AgentItem): void {
    if (item.status === 'running') setCapped(this.items, item.id, item);
    else {
      this.items.delete(item.id);
      this.changes.delete(item.id);
    }
    this.emit({ type: 'item', item });
  }

  /**
   * A subagent's item follows its thread, not the call that spawned it: the spawn returns at once while
   * the agent works on. `status` absent (a state this build does not know) changes nothing.
   */
  private subagentStatus(threadId: string, status: AgentItemStatus | undefined): void {
    const item = this.subagents.get(threadId);
    if (!item || !status || item.status === status) return;
    const next = { ...item, status };
    this.subagents.set(threadId, next);
    this.putItem(next);
  }

  private notification(method: string, params: Params): void {
    if (this.stopped) return;
    const threadId = typeof params['threadId'] === 'string' ? params['threadId'] : null;
    const child = threadId !== null && threadId !== this.threadId;
    const parentId = child ? (this.children.get(threadId)?.item ?? undefined) : undefined;
    // Before anything is dropped: an approval for these changes must be able to show them.
    this.recordChanges(method, params);
    // A looser thread matters whether or not its spawn has been seen.
    if (
      child &&
      this.threadId &&
      !this.children.has(threadId) &&
      method !== 'serverRequest/resolved' &&
      method !== 'thread/settings/updated' &&
      method !== 'turn/started' &&
      method !== 'turn/completed'
    ) {
      return this.dropped.add(`other-thread:${method}`);
    }
    const parent = parentId ? { parentId } : {};
    const notice = (level: 'info' | 'warn', code: string, text: string): void => {
      this.emit({ type: 'notice', level, code, text: clipAgentText(text) });
    };
    const delta = (channel: 'text' | 'reasoning' | 'output'): void =>
      this.emit({ type: 'delta', itemId: String(params['itemId']), channel, text: String(params['delta'] ?? '') });

    switch (method) {
      case 'turn/started': {
        const { id, rootTurnId } = params['turn'] as { id: string; rootTurnId?: string | null };
        const review = this.review;
        if (!child && review && typeof rootTurnId === 'string' && rootTurnId && rootTurnId !== id && (review.turn ?? rootTurnId) === rootTurnId) {
          // The inner turn of the review that runs (or starts): the run stays the review's, which is the one that
          // completes, and an interrupt asked for meanwhile goes to this turn now.
          review.turn = rootTurnId;
          this.innerTurn = { root: rootTurnId, id };
          const already = this.turnId === rootTurnId;
          this.turnStarted(rootTurnId);
          if (already) this.interruptLatched();
          return;
        }
        if (!child) return this.turnStarted(id);
        setCapped(this.childTurns, threadId, id);
        this.subagentStatus(threadId, 'running');
        if (this.looseChildren.has(threadId)) this.interruptChild(threadId);
        return;
      }
      case 'turn/completed': {
        const turn = params['turn'] as { id: string; status: string; error?: { message?: string } | null };
        if (child) {
          this.childTurns.delete(threadId);
          this.subagentStatus(
            threadId,
            turn.status === 'completed' ? 'completed' : turn.status === 'interrupted' ? 'interrupted' : 'failed',
          );
          return;
        }
        setCapped(this.finished, turn.id, true, 16);
        // What the turn changed, once, after its own steps (display only).
        const diff = this.turnDiff?.turnId === turn.id ? turnDiffItem(turn.id, this.turnDiff.diff) : null;
        this.turnDiff = null;
        this.innerTurn = null;
        this.review = null;
        this.shellItems.clear();
        this.shellTurn = null;
        if (this.shellAsked?.timer) clearTimeout(this.shellAsked.timer);
        this.shellAsked = null;
        if (diff) this.putItem(diff);
        this.turnId = null;
        this.starting = false;
        this.interruptWanted = false;
        this.emit({
          type: 'turn',
          phase: 'ended',
          turnId: turn.id,
          outcome: turn.status === 'completed' ? 'ok' : turn.status === 'interrupted' ? 'interrupted' : 'failed',
          ...(turn.error?.message ? { error: clipAgentText(turn.error.message) } : {}),
        });
        return;
      }
      case 'item/started':
      case 'item/completed': {
        const raw = params['item'] as ThreadItem;
        // Before `thread/resume` answers no thread is the session's yet: an item without a known parent counts.
        if (!parentId) setCapped(this.historyIds, raw.id, true, HISTORY_IDS);
        if (raw.type === 'contextCompaction') {
          if (method === 'item/completed') notice('info', 'compaction', 'Conversation compacted');
          return;
        }
        const spawned =
          raw.type === 'collabAgentToolCall'
            ? raw.receiverThreadIds
            : raw.type === 'subAgentActivity'
              ? [raw.agentThreadId]
              : [];
        for (const t of spawned) {
          const known = this.children.get(t);
          if (!known?.item) setCapped(this.children, t, { item: raw.id, turn: known?.turn ?? this.turnId });
        }
        let typed: string | undefined;
        if (raw.type === 'commandExecution' && raw.source === 'userShell') {
          if (!this.shellItems.has(raw.id)) {
            // The first one in the turn of this view's command is that command.
            // Or, once the wait ran out, the first one in any turn: codex puts a command into a running turn.
            const ask = this.shellAsked;
            const mine = ask && this.turnId !== null && (this.turnId === this.shellTurn || ask.expired) ? ask.text : '';
            if (ask && mine) {
              if (ask.timer) clearTimeout(ask.timer);
              this.shellTurn = this.turnId;
              this.shellAsked = null;
            }
            setCapped(this.shellItems, raw.id, mine, 16);
          }
          typed = this.shellItems.get(raw.id) || undefined;
          if (method === 'item/completed') this.shellItems.delete(raw.id);
        }
        const item = mapItem(raw, method === 'item/completed', parentId, typed);
        if (!item) return;
        const states = raw.type === 'collabAgentToolCall' ? (raw.agentsStates ?? {}) : {};
        if (item.kind !== 'subagent') {
          // What a wait, a message or a close reports about agents already shown moves their items.
          for (const [t, state] of Object.entries(states)) this.subagentStatus(t, AGENT_STATUS[state?.status ?? '']);
          return this.putItem(item);
        }
        if (raw.type === 'subAgentActivity') {
          const known = this.subagents.get(raw.agentThreadId);
          // A later record of an agent already shown is its new status, not another row.
          if (known && known.id !== item.id) return this.subagentStatus(raw.agentThreadId, item.status);
        }
        // A spawn returns at once while its agent works on: the item runs until the thread reports its end.
        const working = spawned.some((t) => this.childTurns.has(t) || AGENT_STATUS[states[t]?.status ?? ''] === 'running');
        const shown: AgentItem = item.status === 'completed' && raw.type === 'collabAgentToolCall' && working ? { ...item, status: 'running' } : item;
        for (const t of spawned) setCapped(this.subagents, t, shown);
        this.putItem(shown);
        return;
      }
      case 'item/agentMessage/delta':
        return delta('text');
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        return delta('reasoning');
      case 'item/commandExecution/outputDelta':
        // The user's own command streams the terminal's escapes as they come: shown as plain text, as its final output is.
        if (this.shellItems.has(String(params['itemId']))) {
          return this.emit({ type: 'delta', itemId: String(params['itemId']), channel: 'output', text: shellOutputText(String(params['delta'] ?? '')) });
        }
        return delta('output');
      case 'item/fileChange/patchUpdated': {
        const id = String(params['itemId']);
        const changes = params['changes'] as FileUpdateChange[];
        const item = this.items.get(id);
        if (item) this.putItem({ ...item, paths: changes.map((c) => c.path), output: clipAgentText(changesText(changes)) });
        return;
      }
      case 'turn/plan/updated': {
        const plan = params['plan'] as Array<{ step: string; status: string }>;
        this.emit({
          type: 'plan',
          ...parent,
          steps: plan.map((s) => ({
            text: s.step,
            status: s.status === 'completed' ? 'done' : s.status === 'inProgress' ? 'active' : 'pending',
          })),
        });
        return;
      }
      case 'turn/diff/updated': {
        // The session's own turns only; the latest diff replaces the earlier one (codex sends the turn's whole diff).
        if (child || typeof params['turnId'] !== 'string' || typeof params['diff'] !== 'string') return;
        this.turnDiff = { turnId: params['turnId'], diff: params['diff'] };
        return;
      }
      case 'account/rateLimits/updated':
        this.publishLimits(params['rateLimits']);
        return;
      case 'thread/tokenUsage/updated': {
        type B = { inputTokens: number; cachedInputTokens: number; outputTokens: number; reasoningOutputTokens: number; totalTokens: number };
        const u = params['tokenUsage'] as { total: B; last: B; modelContextWindow: number | null };
        this.emit({
          type: 'usage',
          ...parent,
          input: u.total.inputTokens - u.total.cachedInputTokens,
          output: u.total.outputTokens,
          cachedInput: u.total.cachedInputTokens,
          reasoning: u.total.reasoningOutputTokens,
          contextUsed: u.last.totalTokens,
          ...(u.modelContextWindow ? { contextWindow: u.modelContextWindow } : {}),
        });
        return;
      }
      case 'serverRequest/resolved': {
        for (const [requestId, p] of this.pending) {
          if (p.rpcId !== params['requestId']) continue;
          this.pending.delete(requestId);
          this.emit({ type: 'resolved', requestId, outcome: 'answered' });
        }
        return;
      }
      case 'thread/settings/updated': {
        const s = params['threadSettings'] as {
          approvalPolicy?: unknown;
          approvalsReviewer?: unknown;
          model?: string;
          sandboxPolicy?: SandboxPolicy;
          cwd?: string;
          effort?: unknown;
          serviceTier?: unknown;
          summary?: unknown;
        };
        if (child) {
          const looser = s.sandboxPolicy && this.sandbox ? sandboxWider(s.sandboxPolicy, this.sandbox) : false;
          return this.checkChild(threadId, s.approvalPolicy, s.approvalsReviewer, looser);
        }
        try {
          this.checkPolicy(s.approvalPolicy, s.approvalsReviewer);
          if (s.sandboxPolicy) this.checkSandbox(s.sandboxPolicy);
        } catch (err) {
          return this.end(`Stopped: ${(err as Error).message}`);
        }
        // The thread says what it uses now (a field it leaves out is unchanged).
        const reported = {
          effort: 'effort' in s ? textOrNull(s.effort) : this.reported.effort,
          speed: 'serviceTier' in s ? textOrNull(s.serviceTier) : this.reported.speed,
          summary: 'summary' in s ? textOrNull(s.summary) : this.reported.summary,
        };
        if (JSON.stringify(reported) !== JSON.stringify(this.reported)) {
          this.reported = reported;
          this.publishSettings();
        }
        const next = {
          ...this.setup,
          ...(s.model ? { model: s.model } : {}),
          ...sandboxFacts(s.sandboxPolicy, s.cwd ?? this.cwd),
        };
        if (JSON.stringify(next) !== JSON.stringify(this.setup)) {
          this.setup = next;
          this.publishSession();
        }
        return;
      }
      case 'mcpServer/oauthLogin/completed':
        this.signInCompleted(params);
        return;
      case 'mcpServer/startupStatus/updated': {
        // The error text is left out: it can carry URLs or header values.
        const reason = typeof params['failureReason'] === 'string' ? ` (${params['failureReason']})` : '';
        this.mcp.set(String(params['name']), `${String(params['status'])}${reason}`);
        this.publishSession();
        return;
      }
      case 'skills/changed':
        void this.loadSkills().catch(() => this.debug('could not reload skills'));
        return;
      case 'error': {
        const message = (params['error'] as { message?: string })?.message ?? 'codex error';
        if (params['willRetry']) notice('warn', 'retry', `Retrying: ${message}`);
        else this.emit({ type: 'error', message: clipAgentText(message) });
        return;
      }
      case 'warning':
        return notice('warn', 'harness', String(params['message']));
      case 'configWarning':
        return notice('warn', 'config', String(params['summary']));
      case 'deprecationNotice':
        return notice('info', 'deprecation', String(params['summary'] ?? 'Deprecated codex feature in use'));
      case 'model/rerouted':
        return notice('warn', 'model', `Model changed to ${String(params['toModel'] ?? 'another model')}`);
      case 'thread/started': {
        const thread = params['thread'] as { id?: string; parentThreadId?: string | null } | undefined;
        const parent = thread?.parentThreadId;
        if (!thread?.id || !parent || this.children.has(thread.id)) return;
        if (parent !== this.threadId && !this.children.has(parent)) return;
        const from = this.children.get(parent);
        setCapped(this.children, thread.id, { item: from?.item ?? null, turn: from?.turn ?? this.turnId });
        return;
      }
      case 'thread/status/changed':
        return; // the host derives run status from turns and pending requests
      case 'thread/reverted': {
        // Only this session writes the thread, and its own `rewind` reports what it removed; a revert codex did not
        // answer, which it reports now, is applied here.
        const late = this.unansweredRevert;
        if (!late || child || (params['threadId'] !== undefined && params['threadId'] !== late.threadId)) return;
        this.unansweredRevert = null;
        this.turns.revertTo(late.point);
        this.emit({ type: 'reverted', point: late.point, text: LATE_REVERT_TEXT });
        return;
      }
      case 'thread/goal/updated':
      case 'thread/goal/cleared': {
        if (child) return; // a subagent's own goal is not the session's
        const goal = method === 'thread/goal/updated' ? mapGoal(params['goal']) : null;
        // A goal that changes on its own (codex works toward it, or another client set it) proves goals are kept.
        if (this.goalSupport === 'unknown' && goal) {
          this.goalSupport = 'yes';
          this.publishSession();
          this.publishCommands();
        }
        return this.publishGoal(goal);
      }
      default:
        this.dropped.add(method);
    }
  }

  private recordChanges(method: string, params: Params): void {
    if (method === 'item/fileChange/patchUpdated' && Array.isArray(params['changes'])) {
      setCapped(this.changes, String(params['itemId']), params['changes'] as FileUpdateChange[]);
      return;
    }
    if (method !== 'item/started') return;
    const item = params['item'] as ThreadItem | undefined;
    if (item?.type === 'fileChange') setCapped(this.changes, item.id, item.changes);
  }

  /**
   * The thread's reported sandbox: the kind asked for (or in flight) becomes the new base; a stricter
   * kind is adopted; within the same kind, more roots or network than the base throws.
   */
  private checkSandbox(next: SandboxPolicy): void {
    const kind = sandboxOfType(next.type);
    if (kind && kind === this.inFlight?.sandbox && kind !== this.applied.sandbox) {
      this.sandbox = next;
      return this.adoptPermissions({ sandbox: kind }, true);
    }
    // Measured against what is applied first: a stale report of a looser kind is refused even
    // when it matches an older base.
    if (!kind || sandboxRank(next.type) > sandboxRank(SANDBOX_TYPE[this.applied.sandbox])) {
      throw new Error(`the sandbox became looser ("${next.type}")`);
    }
    const base = this.sandbox;
    if (base && next.type === base.type) {
      if (sandboxWider(next, base)) throw new Error(`the sandbox became looser ("${next.type}")`);
      return;
    }
    this.sandbox = next;
    if (kind !== this.applied.sandbox) this.adoptPermissions({ sandbox: kind }, false);
  }

  /** A child thread never ends the session: it is told off only when it is more permissive. */
  private checkChild(threadId: string, policy: unknown, reviewer: unknown, looserSandbox: boolean): void {
    const looser =
      looserSandbox ||
      (policy !== undefined && policyRank(policy) > policyRank(this.applied.approvalPolicy)) ||
      (reviewer !== undefined && reviewerLooser(reviewer, this.applied.approvalsReviewer));
    if (!looser) return void this.looseChildren.delete(threadId);
    if (this.looseChildren.has(threadId)) return;
    this.looseChildren.add(threadId);
    this.notice('warn', 'child-policy', 'A subagent runs with looser approval or sandbox settings; it was interrupted');
    this.interruptChild(threadId);
  }

  /**
   * Stop one running subagent: `turn/interrupt` of the turn its thread runs now (each thread a spawn call started,
   * when it started several). Its turn's end moves its item, as for any child turn. A subagent whose thread runs no
   * turn now (it waits for a message) has nothing to stop.
   */
  async stopSubagent(itemId: string): Promise<void> {
    const rpc = this.rpc;
    if (!rpc) throw new Error('the session is not running');
    const running: Array<{ threadId: string; turnId: string }> = [];
    for (const [threadId, item] of this.subagents) {
      const turnId = this.childTurns.get(threadId);
      if (item.id === itemId && turnId) running.push({ threadId, turnId });
    }
    if (running.length === 0) throw new Error('it is not working on a turn now');
    await Promise.all(running.map((t) => rpc.request('turn/interrupt', t)));
  }

  private interruptChild(threadId: string): void {
    const turnId = this.childTurns.get(threadId);
    if (!turnId) return; // interrupted when its turn starts
    void this.rpc?.request('turn/interrupt', { threadId, turnId }).catch(() => {
      this.notice('warn', 'child-policy', 'The subagent could not be interrupted');
    });
  }

  /**
   * An MCP server's request for input that is not a tool-call approval: a form the card can show becomes a question
   * card, a page to open an "Open in browser" card showing the checked address apart from the server's text; anything else (the openai form modes, a form
   * the card cannot show, an address that is not opened) is offered for Decline only.
   */
  private elicit(
    requestId: string,
    rpcId: RequestId,
    turn: string | null,
    params: Params,
    decline: unknown,
    unsupported: (declined: unknown, description: string) => void,
  ): void {
    const server = typeof params['serverName'] === 'string' ? params['serverName'] : '';
    const said = (why: string): string =>
      [`MCP server: ${cleanServerText(server, ELICIT_LABEL_LIMIT)}`, cleanServerText(params['message'], ELICIT_MESSAGE_LIMIT, true), why]
        .filter(Boolean)
        .join('\n');
    if (params['mode'] === 'url') {
      // A remote session's loopback is that host's, not this computer's: only https there.
      const checked: ReturnType<typeof checkExternalUrl> = this.openUrl
        ? checkExternalUrl(params['url'], { loopback: this.broker?.client.remote !== true })
        : { error: 'this view cannot open pages' };
      if (!('url' in checked)) return unsupported(decline, said(`The page is not opened: ${checked.error}.`));
      this.pending.set(requestId, { rpcId, turn, declined: decline, url: checked.url });
      const card = urlRequestCard(server, params['message'], checked);
      this.emit({ type: 'approval', requestId, kind: 'open-url', title: card.title, detail: card.detail, link: card.link, choices: URL_CHOICES });
      return;
    }
    const form = params['mode'] === 'form' ? parseElicitationForm(params['requestedSchema']) : null;
    if (!form) return unsupported(decline, said('Its form is not one this view can show.'));
    this.pending.set(requestId, { rpcId, turn, declined: decline, form, question: true });
    const card = formRequestCard(server, params['message']);
    this.emit({
      type: 'question',
      requestId,
      blocking: true,
      questions: formQuestions(form),
      title: card.title,
      ...(card.detail ? { detail: card.detail } : {}),
    });
  }

  private serverRequest(rpcId: RequestId, method: string, params: Params): void {
    // Unique across hosts: a client may hold an id from before a restart.
    const requestId = `x-${randomUUID()}`;
    const threadId = typeof params['threadId'] === 'string' ? params['threadId'] : this.threadId;
    const turn =
      params['turnId'] === null
        ? null
        : threadId !== this.threadId
          ? (this.children.get(threadId)?.turn ?? null)
          : typeof params['turnId'] === 'string'
            ? params['turnId']
            : this.turnId;
    const itemId = typeof params['itemId'] === 'string' ? params['itemId'] : undefined;
    const item = itemId ? { itemId } : {};
    const approval = (
      pending: Omit<Pending, 'rpcId' | 'turn'>,
      kind: Extract<AgentEvent, { type: 'approval' }>['kind'],
      title: string,
      detail: string,
      choices: ApprovalChoice[],
      extra: { command?: string | undefined; cwd?: string | undefined } = {},
    ): void => {
      const { command, cwd } = extra;
      this.pending.set(requestId, { rpcId, turn, ...pending });
      this.emit({ type: 'approval', requestId, ...item, kind, title, detail, ...(command ? { command } : {}), ...(cwd ? { cwd } : {}), choices });
    };
    const cwdOf = (): string | undefined => (typeof params['cwd'] === 'string' && params['cwd'] ? params['cwd'] : undefined);
    const lines = (...parts: unknown[]): string => parts.filter(Boolean).join('\n');
    const unsupported = (declined: unknown, description: string): void =>
      approval({ declined }, 'unsupported', `Unsupported request: ${method}`, description, []);

    switch (method) {
      case 'item/commandExecution/requestApproval': {
        const network = params['networkApprovalContext'];
        const kind = typeof params['kind'] === 'string' ? params['kind'] : 'command';
        const title =
          kind === 'writeStdin'
            ? 'Codex wants to send input to a running command'
            : kind === 'command' || kind === 'humanCommand'
              ? network
                ? 'Codex asks for network access'
                : 'Codex wants to run a command'
              : `Codex asks for approval of an unknown action (${kind})`;
        return approval(
          { declined: { decision: 'decline' }, results: DECISIONS },
          'command',
          title,
          lines(
            kind !== 'command' && `Kind: ${kind}`,
            kind === 'writeStdin' && 'Input:',
            params['command'],
            params['cwd'] && `Directory: ${String(params['cwd'])}`,
            params['environmentId'] && `Environment: ${String(params['environmentId'])}`,
            params['reason'] && `Reason: ${String(params['reason'])}`,
            network && `Network: ${json(network)}`,
          ),
          COMMAND_CHOICES,
          {
            // A plain command only: network access and input to a running command are not typed into a shell.
            command:
              !network && (kind === 'command' || kind === 'humanCommand') && typeof params['command'] === 'string'
                ? params['command']
                : undefined,
            cwd: cwdOf(),
          },
        );
      }
      case 'item/fileChange/requestApproval': {
        const changes = itemId ? this.changes.get(itemId) : undefined;
        // What cannot be shown cannot be allowed.
        const choices = changes?.length ? COMMAND_CHOICES : CHANGE_UNKNOWN_CHOICES;
        return approval(
          {
            declined: { decision: 'decline' },
            results: Object.fromEntries(choices.map((c) => [c.id, DECISIONS[c.id]])),
          },
          'file-change',
          'Codex wants to change files',
          lines(
            params['reason'] && `Reason: ${String(params['reason'])}`,
            params['grantRoot'] && `Allowing for the session grants writes under: ${String(params['grantRoot'])}`,
            changes?.length ? changesText(changes) : 'The changes were not reported, so they cannot be allowed.',
          ),
          choices,
        );
      }
      case 'item/permissions/requestApproval': {
        const asked = (params['permissions'] ?? {}) as Params;
        const permissions = Object.fromEntries(Object.entries(asked).filter(([, v]) => v !== null && v !== undefined));
        const deny = { permissions: {}, scope: 'turn' };
        return approval(
          {
            declined: deny,
            results: { turn: { permissions, scope: 'turn' }, session: { permissions, scope: 'session' }, deny },
          },
          'permissions',
          'Codex asks for more permissions',
          lines(params['reason'], `Directory: ${String(params['cwd'])}`, json(permissions)),
          [
            { id: 'turn', label: 'Grant for this turn', scope: 'once' },
            { id: 'session', label: 'Grant for this session', scope: 'session' },
            { id: 'deny', label: 'Deny', scope: 'deny' },
          ],
          { cwd: cwdOf() },
        );
      }
      case 'item/tool/requestUserInput': {
        const asked = (params['questions'] ?? []) as UserInputQuestion[];
        const questions: AgentQuestion[] = asked.map((q) => ({
          id: q.id,
          header: q.header,
          text: q.question,
          multiSelect: false,
          isOther: q.isOther || !q.options?.length,
          isSecret: q.isSecret,
          ...(q.options ? { options: q.options } : {}),
        }));
        this.pending.set(requestId, { rpcId, turn, declined: { answers: {} }, question: true });
        this.emit({ type: 'question', requestId, ...item, blocking: params['isBlocking'] !== false, questions });
        return;
      }
      case 'mcpServer/elicitation/request': {
        const decline = { action: 'decline', content: null, _meta: null };
        const meta = (params['_meta'] ?? null) as Params | null;
        const description = lines(`MCP server: ${String(params['serverName'])}`, params['message']);
        if (meta?.['codex_approval_kind'] !== 'mcp_tool_call') return this.elicit(requestId, rpcId, turn, params, decline, unsupported);
        const { persist: _never, ...shown } = meta;
        return approval(
          { declined: decline, results: { accept: { action: 'accept', content: {}, _meta: null }, decline } },
          'tool',
          `Codex wants to call a tool of ${String(params['serverName'])}`,
          lines(description, json(shown)),
          [
            { id: 'accept', label: 'Allow once', scope: 'once' },
            { id: 'decline', label: 'Deny', scope: 'deny' },
          ],
        );
      }
      default:
        return unsupported(null, `Codex sent a request Agent Cockpit cannot show (${method}). Decline to continue.`);
    }
  }
}

/** The per-turn levels the adapter sends with `turn/start`. */
type Level = 'effort' | 'speed' | 'summary';

/** Codex's id for standard speed (`serviceTierForTurn`: "Use \"default\" for standard speed"); offered as "Standard". */
const STANDARD_TIER = 'default';

/** A reported value as text, or null when it was not reported. */
function textOrNull(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

