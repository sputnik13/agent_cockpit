/**
 * Harness panels (EXPERIMENTAL; local). See
 * docs/design/unified-tabs.md and docs/design/agent-pane-controls.md.
 * The cockpit's own harness-agnostic types, shared by the session host, main and
 * the renderer. A harness's raw events never leave the session host.
 */

import type { AgentImage, AgentImageRef } from './images';
import type { AgentSessionAction } from './sessionActions';

export type HarnessId = 'claude' | 'codex' | 'pi' | 'agy' | 'grok';
export const HARNESS_IDS: readonly HarnessId[] = ['claude', 'codex', 'pi', 'agy', 'grok'];
export const HARNESS_LABELS: Record<HarnessId, string> = { claude: 'Claude', codex: 'Codex', pi: 'Pi', agy: 'Antigravity', grok: 'Grok' };

/** A harness the cockpit runs as a native agent pane: every one. */
export type NativeHarnessId = HarnessId;
/**
 * The harnesses that have a native pane: what every loop that starts or probes a native session uses. Every harness
 * has one today; the list stays its own name so a harness that runs in a terminal pane only can be left out of it.
 */
export const NATIVE_HARNESS_IDS: readonly NativeHarnessId[] = HARNESS_IDS;

/**
 * Where an exhaustive `switch` over {@link HarnessId} ends: a harness added to the union and not handled is a compile
 * error there, and a value that is not a harness at run time (a cast, a file, the wire) is refused, never given
 * another harness's behaviour.
 */
export function unknownHarness(harness: never): never {
  throw new Error(`unknown harness: ${String(harness)}`);
}

/**
 * Whether a session of this harness can be resumed before a turn was seen in it. Codex resumes any real thread; a
 * Claude or Pi session id names a session file only once it had a turn. agy makes its session (a SQLite file of its
 * own) at `session/new`, before any turn, and loads one that never had a turn [P]. grok keeps a session on disk before
 * any turn too; its own lister does not show one that never had a turn.
 */
export function resumesWithoutTurn(harness: HarnessId): boolean {
  switch (harness) {
    case 'claude':
    case 'pi':
      return false;
    case 'codex':
    case 'agy':
    case 'grok':
      return true;
    default:
      return unknownHarness(harness);
  }
}

export type AgentRunState = 'starting' | 'idle' | 'running' | 'waiting' | 'ended';

export interface HarnessAvailability {
  available: boolean;
  reason?: string;
  version?: string;
  /** The answer is not in yet (grok on a remote host): ask `availability` again for it. */
  pending?: boolean;
  /**
   * Grok only, with `available`: the host's only grok is the older Cursor agent, which runs only in a terminal tab
   * ("Open in terminal"). The sentence the dialog shows in place of Start; no earlier session is listed. Main and the
   * helper refuse every native run of it whatever the renderer does.
   */
  terminalOnly?: string;
  /**
   * Claude only, while Anthropic's Claude Agent SDK is not installed in the app's profile: why not, so the launcher
   * can offer Install (or Retry). Absent once it is installed, and for every other harness.
   */
  sdk?: import('./claudeSdk').ClaudeSdkState;
}
export type AgentAvailability = Record<HarnessId, HarnessAvailability>;

export interface HarnessCapabilities {
  approvals: boolean;
  interrupt: boolean;
  approveForSession: boolean;
  denyWithMessage: boolean;
  questions: boolean;
  steer: boolean;
  /**
   * The session can be forked into a new tab (`agent.fork`: a new agent id in the same directory, under the same
   * consent, with the source's permissions). Claude and Codex; Pi reports false (its own fork moves the running
   * process to another session, see docs/design/agent-harness-inventory.md "Pi vs the cockpit invariants").
   */
  fork: boolean;
  resume: boolean;
  listSessions: boolean;
  readHistory: boolean;
  thinking: 'text' | 'summary' | 'none';
  subagents: 'nested' | 'none';
  usage: { tokens: boolean; contextWindow: boolean; costUsd: boolean; rateLimits: boolean };
  commands: 'slash' | 'skills';
  /** MCP servers can be enabled, disabled and reconnected from the pane. */
  mcpControl: boolean;
  /**
   * The pane runs `/compact` itself (`op: compact`) instead of sending it as text. Absent from an older host and
   * from a harness whose `/compact` is a typed command (Claude): the text is then sent as it always was.
   */
  compact?: boolean;
  /**
   * `/compact <instructions>` is run with the instructions (`op: compact` with `instructions`; Pi's `compact` takes
   * them). Absent: the pane refuses text after `/compact` (Codex compacts without instructions), and an older host
   * never receives instructions it would drop.
   */
  compactInstructions?: boolean;
  /**
   * The thread can hold a goal (`op: goal`; the view's `goal`). Absent from an older host, and false while the
   * harness has not answered (or refused) its goal read: `/goal` is then neither listed nor run by the pane.
   */
  goal?: boolean;
  /**
   * The thread's goal can be resumed (`op: goal`, `action: resume`: Codex `thread/goal/set` with `status: active` for
   * the goal it has). Absent from an older host: the goal row then offers no Resume and the pane refuses
   * `/goal resume` instead of setting a goal named "resume".
   */
  goalResume?: boolean;
  /**
   * The session runs a typed `/review [target]` as a review (Codex `review/start`, a turn of its own) instead of a
   * message; the adapter does it, so the pane sends the text as typed. False once the harness refused the method
   * (`/review` is then unlisted and plain text). Absent from an older host and from Claude and Pi.
   */
  review?: boolean;
  /**
   * The pane runs a typed `/model` itself, through the model picker's `op: model`, instead of sending it as text (Pi,
   * whose own `/model` is a terminal-only command). Absent from an older host and from a harness whose typed `/model`
   * is left as it was (Claude, Codex): the text is then sent as it always was.
   */
  modelCommand?: boolean;
  /**
   * The pane runs a typed `/thinking [level]` itself, through the `thinking` setting ({@link THINKING_SETTING}),
   * instead of sending it as text (Pi, whose own `/thinking` is a terminal-only command). Absent from an older host
   * and from Claude and Codex: the text is then sent as it always was.
   */
  thinkingCommand?: boolean;
  /**
   * The notice that earlier items of the thread are not shown ({@link EARLIER_HISTORY_CODE}) offers "Show earlier
   * items" (`op: earlier-history`, answered by an `earlier-history` event). Codex with a paged history read only.
   * Absent from an older host and from the other harnesses: the notice stays text only.
   */
  earlierHistory?: boolean;
  /**
   * A message can carry images (`op: send` with `images`; docs/design/agent-pane-controls.md "Images in a prompt"):
   * Claude always, Codex unless the model in use lists no `image` input, Pi only while the model in use lists `image`
   * in its `input`. Absent from an older host: the pane offers no image attach, paste or drop.
   */
  images?: boolean;
  /**
   * One running subagent can be stopped from the Subagents area (`op: subagent-stop`; Claude `stopTask`, Codex
   * `turn/interrupt` on the child thread). Absent from an older host and from Pi: no Stop is shown.
   */
  stopSubagent?: boolean;
  /**
   * Background work can be stopped from the pane: one background command (`op: task-stop`, the item of a running row
   * with `meta.background`) and everything at once (`op: background-stop`: the running turn, every subagent and every
   * background command). Grok only. Absent from an older host and from the other harnesses: no such control.
   */
  stopBackground?: boolean;
  /**
   * A Send now the harness has not read yet is listed (the `send-now` event) and can be withdrawn
   * (`op: send-now-withdraw`). Grok only. Absent: a Send now cannot be taken back.
   */
  withdrawSendNow?: boolean;
  /**
   * A typed `!command` is the user's own shell command (`op: shell`; Codex `thread/shellCommand`, Pi `bash`), run
   * outside any turn and outside the session's sandbox or tool level, after the pane's confirm
   * (docs/design/agent-pane-controls.md "Shell escape"). `excludeFromContext`: a `!!command` keeps the output out of
   * the conversation (Pi). `refusal`: the session refuses every one, with this reason (Pi at the read-only tool level;
   * a codex without the method); the pane says so rather than send the text to the model. Absent from an older host
   * and from Claude: `!` is sent as typed.
   */
  shell?: { excludeFromContext: boolean; refusal?: string };
  /**
   * An MCP server that needs a sign-in can be signed in to from the setup panel (`op: mcp` with `sign-in`): the harness
   * runs the login and stores what it gets, the authorization page opens in the system browser. Codex on this
   * computer only (`mcpServer/oauth/login`, whose callback listens on the host codex runs on). Absent from an older
   * host, from Claude (no SDK call) and Pi: no Sign in button.
   */
  mcpSignIn?: boolean;
  /**
   * The composer offers `@` file mentions (`op: files`, answered with the files of the session's directory that
   * match): the chosen file's path goes into the message as `@path` text, never its contents
   * (docs/design/agent-pane-controls.md "File mentions"). Claude and Codex over a helper. Absent from an older host
   * and from Pi: `@` is plain text.
   */
  fileMentions?: boolean;
  /**
   * A typed `/cd <directory>` moves the session to another working directory (`agent.changeDirectory`;
   * docs/design/agent-pane-controls.md "Change directory"): main checks the directory's consent, then restarts the
   * harness there under the same agent id, resuming the same conversation. `relocate`: the harness first moves its own
   * session record to the directory while it runs (Claude `set_cwd`, op `cd`), which also refuses what it would not
   * move to; `resume`: a resume in the new directory is all it takes (Codex `thread/resume` with `cwd`). Absent from an
   * older host and from Pi and agy: the pane refuses `/cd` with why, unless the session lists a `cd` command of its own.
   */
  changeDirectory?: 'relocate' | 'resume';
  /**
   * A user message row that carries a `point` can be rewound to (`op: rewind`; docs/design/agent-pane-controls.md
   * "Rewind"): `files` restores the files the session edited since it (Claude, file checkpointing on), `history`
   * removes it and every later turn from the thread (Codex `thread/revert`). Absent from an older host, from Pi, and
   * while the harness has not shown it can: no Rewind is offered.
   */
  rewind?: 'files' | 'history';
}

/** What an `agent:rewind` came to: `nothing` (the dry run found nothing to change) and `cancelled` change nothing. */
export interface AgentRewindResult {
  status: 'done' | 'nothing' | 'cancelled';
  note: string;
}

/**
 * What a `/cd` came to (`agent.changeDirectory`): `consent` (the directory's real path on the session's host) when it
 * is not approved for the harness, nothing changed; else the directory the session runs in, `changed` false when it
 * was already there.
 */
export type AgentChangeDirectoryResult = { consent: string } | { cwd: string; changed: boolean };

/** A rewind point as a harness names it: a Claude message uuid or a Codex turn id. */
export const isRewindPoint = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);

/**
 * The error of a rewind apply whose outcome is not known: it was sent and no answer came back (main's reply timeout, a
 * closed connection, or codex not answering `thread/revert`). The harness may have done it, so it is never a refusal.
 */
export const REWIND_UNANSWERED = 'the rewind was sent but no answer came back';

/** What a rewind dry run found (`op: rewind`, `mode: 'preview'`), and what an apply must still find. */
export interface AgentRewindPreview {
  kind: 'files' | 'history';
  /** Claude: the absolute paths whose content would be replaced, as the harness reported them. */
  files?: string[];
  insertions?: number;
  deletions?: number;
  /** Codex: how many turns of the thread the revert removes (the point's turn and every later one). */
  turns?: number;
  /** Claude, after an apply: files left alone for link safety. */
  skippedLinks?: number;
}

/** A file or directory of the session's directory a `@` mention can name: its path relative to that directory. */
export interface MentionFile {
  path: string;
  dir: boolean;
}

/** One search for a mention: the best matches, and whether the walk stopped at a bound before it had seen everything. */
export interface MentionSearch {
  files: MentionFile[];
  truncated: boolean;
}

/**
 * The page an `open-url` request opens, as main checked it (https, or loopback http for a session on this computer;
 * no credentials; printable ASCII). Held in memory for the card only: never logged, stored or put in a notice.
 */
export interface AgentPageLink {
  /** The full address, shown whole on the card for the user to examine before opening it. */
  url: string;
  origin: string;
  /** The host as the browser will contact it (a non-ASCII name in its punycode form). */
  host: string;
  /** A label of the host is punycode (`xn--`): an international name, which can imitate another site's name. */
  punycode: boolean;
}

/**
 * The code of the notice that marks where the shown history starts while older items of the thread remain unread.
 * An `earlier-history` event puts the next older rows right after it, and removes it once the thread's start is shown.
 */
export const EARLIER_HISTORY_CODE = 'earlier-history';

/** A row an `earlier-history` event puts back: a user message or an item, as a live event carries them. */
export type AgentHistoryRow =
  | { type: 'user'; text: string; images?: AgentImageRef[]; point?: string }
  | { type: 'item'; item: AgentItem };

/** The id of a harness's thinking-level setting (Pi's `set_thinking_level`), the setting a typed `/thinking` changes. */
export const THINKING_SETTING = 'thinking';

/** Where a thread's goal stands, as the harness reports it (Codex: `ThreadGoalStatus`; another value is shown as it is). */
export type AgentGoalStatus = 'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete' | (string & {});

/**
 * The objective a thread keeps working toward across turns (Codex `thread/goal/*`). The objective is the user's
 * text, shown as plain text and clipped with {@link clipAgentText}.
 */
export interface AgentGoal {
  objective: string;
  status: AgentGoalStatus;
  /** Token budget the goal may spend, when one was set. */
  tokenBudget?: number;
  tokensUsed?: number;
  timeUsedSeconds?: number;
}

/** What `op: goal` asks of the thread's goal (`resume`: make a stopped goal active again, its objective unchanged). */
export type AgentGoalAction = 'set' | 'clear' | 'get' | 'resume';

/** Generated by the adapter per request. `cancel`: deny and end the turn. */
export interface ApprovalChoice {
  id: string;
  label: string;
  scope: 'once' | 'session' | 'deny' | 'cancel';
}

export interface AgentQuestion {
  id: string;
  header: string;
  text: string;
  multiSelect: boolean;
  /** A free-text answer is accepted. */
  isOther: boolean;
  /** Masked input; the answer is never logged or kept. */
  isSecret: boolean;
  options?: { label: string; description: string }[];
  /** May be left without an answer (an MCP form's optional field). Absent: an answer is needed. */
  optional?: boolean;
}

export type AgentItemKind = 'message' | 'reasoning' | 'command' | 'file-change' | 'tool' | 'subagent' | 'web';
export type AgentItemStatus = 'running' | 'completed' | 'failed' | 'declined' | 'interrupted';

export interface AgentItem {
  id: string;
  /** Enclosing subagent item (nesting). */
  parentId?: string;
  kind: AgentItemKind;
  title: string;
  status: AgentItemStatus;
  /** Clipped display text. For messages and reasoning the text is `output`. */
  input?: string;
  output?: string;
  /** Files touched. */
  paths?: string[];
  meta?: Record<string, string | number | boolean>;
}

/** A prior session of a harness that can be resumed, started anywhere (terminal, app, cockpit). */
export interface AgentSessionInfo {
  /** What the harness takes back to resume it. */
  id: string;
  title: string;
  /** Last activity, ms since epoch. */
  updatedAt: number;
  branch?: string;
  /** Started by this app (set by main, never by the harness). */
  fromCockpit?: boolean;
  /** Archived by the harness's own archive (a list of archived sessions holds only these). */
  archived?: boolean;
  /**
   * What the resume list may do with it (set by main, never by the harness): none for a session a tab holds, on a
   * side whose harness cannot, or from a helper that predates the actions. See `sessionActions.ts`.
   */
  actions?: AgentSessionAction[];
  /**
   * Why main offers no action on it although the harness could (set by main): what holds sessions could not be read,
   * so every action is refused. The same text on every row of one list.
   */
  actionsUnavailable?: string;
}

/**
 * A session host of a project, as its metadata file on this machine records it:
 * live, ended or crashed, but not closed by a person. One harness tab each.
 */
export interface AgentHostInfo {
  agentId: string;
  harness: HarnessId;
  root: string;
  /** What the tab is called before the harness names the session. */
  title: string | null;
  /** Epoch milliseconds of the host's start; orders the tabs. */
  startedAt: number | null;
  /** The harness's own session id, once it reported one. */
  sessionId: string | null;
}

/** A slash command or skill the harness offers; typed as `/name`. */
export interface AgentCommand {
  name: string;
  description: string;
  argumentHint: string;
  source?: 'builtin' | 'skill' | 'command' | 'plugin';
  /**
   * What the command costs or risks, in the pane's words (agy's `/swarm`: several agents, quota heavy), shown with it
   * in the `/` list. Absent: nothing to say (and from an older host).
   */
  hint?: string;
  /**
   * The pane does not run this command, and why (agy's `/goal`). It is listed so the user learns why; the pane refuses
   * a message that starts with it and keeps the text, and the adapter refuses it too. Absent from an older host.
   */
  refused?: string;
}

/**
 * A plan step's state. `skipped` and `failed` (agy's `update_steps`) are shown as their word, never as done; an older
 * view draws them as pending.
 */
export type AgentPlanStatus = 'pending' | 'active' | 'done' | 'skipped' | 'failed';

/** A model the harness offers; `id` is what the harness takes back. */
export interface AgentModel {
  id: string;
  label: string;
  description?: string;
}

/** A session setting the user can change; `default` clears the choice made here. */
export interface AgentSetting {
  /** Stable key, e.g. `effort`. */
  id: string;
  label: string;
  /**
   * `tone`: how a choice differs from today's behaviour (`danger`: runs tools with no approval or no
   * sandbox, so the pane asks for an explicit confirm and main checks consent). Absent from older hosts.
   */
  choices: { id: string; label: string; description?: string; tone?: 'changed' | 'danger' }[];
  current: string;
  /** When a change takes effect, if not at once (e.g. "from the next message"). */
  note?: string;
}

/**
 * An adapter's internal "nothing chosen here" marker. It is never offered as a choice: the effort, fast mode and
 * speed pickers always name the value in use (docs/design/agent-pane-controls.md "Effort in use").
 */
export const SETTING_DEFAULT = 'default';
/** `sign-in` only where the session reports `capabilities.mcpSignIn`. */
export type McpAction = 'enable' | 'disable' | 'reconnect' | 'sign-in';

/** Names, states and counts only, never contents or server env/header values. */
export interface AgentSetup {
  model?: string;
  permissionMode: string;
  sandbox?: string;
  reviewer?: string;
  /** Where the sandbox lets commands write, as the harness reported it. */
  writableRoots?: string[];
  /** Whether sandboxed commands may use the network. */
  network?: boolean;
  settingSources: string[];
  instructionFiles?: string[];
  skills?: number;
  hooks?: number;
  mcp: { name: string; state: string }[];
  plugins?: string[];
  /** Things that did not load, with why. */
  notLoaded: string[];
  unsupported: string[];
}

/**
 * What a harness's extensions report for the pane to show (Pi's fire-and-forget `setTitle`, `setStatus`, `setWidget`).
 * Plain text only: control characters and terminal escapes are removed, every string is bounded. Keyed by the
 * extension's own key, in the order first reported.
 */
export interface AgentExtensionStatus {
  title?: string;
  statuses: { key: string; text: string }[];
  widgets: { key: string; lines: string[] }[];
}

/** A message waiting for the current turn to end. `id` is stable while it waits. */
export interface AgentQueuedMessage {
  id: string;
  /** Clipped to {@link AGENT_TEXT_LIMIT}; the session keeps the full text and a cancel returns it. */
  text: string;
  /** How many images go with it (absent: none, or an older host). */
  images?: number;
}

/**
 * `open-url`: an MCP server asks for a page to be opened in the system browser (a sign-in, a payment); the card names
 * only the page's origin. Absent from an older host.
 */
export type AgentRequestKind = 'tool' | 'command' | 'file-change' | 'permissions' | 'open-url' | 'unsupported';

export type AgentEvent =
  | {
      type: 'session';
      sessionId: string;
      harness: HarnessId;
      model?: string;
      capabilities: HarnessCapabilities;
      setup: AgentSetup;
    }
  | { type: 'status'; state: AgentRunState; detail?: string }
  | { type: 'turn'; phase: 'started' | 'ended'; turnId: string; outcome?: 'ok' | 'interrupted' | 'failed'; error?: string }
  /** `images`: what the message carried, never the bytes (absent from an older host and for a text-only message). */
  /** `point`: the rewind point of this message (see {@link HarnessCapabilities.rewind}); absent: none. */
  | { type: 'user'; text: string; images?: AgentImageRef[]; point?: string }
  /**
   * The rewind point of the message the session handed the harness last. The host sets `at`, the sequence of that
   * message's `user` event, and drops a point reported with no message outstanding; the fold puts it on that row.
   */
  | { type: 'rewind-point'; point: string; at?: number }
  /** A history rewind removed the row of `point` and every row after it from the thread (Codex `thread/revert`). */
  | { type: 'reverted'; point: string; text: string }
  /** First sight or full replacement. */
  | { type: 'item'; item: AgentItem }
  | { type: 'delta'; itemId: string; channel: 'text' | 'reasoning' | 'output'; text: string }
  | { type: 'plan'; parentId?: string; steps: { text: string; status: AgentPlanStatus }[] }
  | {
      type: 'approval';
      requestId: string;
      itemId?: string;
      kind: AgentRequestKind;
      title: string;
      /** The complete input, never clipped. */
      detail: string;
      /**
       * The exact shell command text of a command approval, when the harness reports one (absent from an
       * older host, and from every other kind). The view's "Type in terminal tab" hand-off reads only this.
       */
      command?: string;
      /**
       * The directory the request applies in, when the harness reports one with it (Codex command and permissions
       * approvals). The view names it on the card; without it the card names the session's directory.
       */
      cwd?: string;
      /**
       * The page of an `open-url` request, drawn by the card apart from (and above) `detail`, which is then only the
       * server's own text. Absent from an older host (whose `detail` carries an `Opens: <origin>` line).
       */
      link?: AgentPageLink;
      choices: ApprovalChoice[];
    }
  | {
      type: 'question';
      requestId: string;
      itemId?: string;
      blocking: boolean;
      questions: AgentQuestion[];
      /**
       * Who asks, when it is not the harness itself (an MCP server's form: `MCP server "x" asks`), and what it says,
       * both plain text, cleaned and bounded by the adapter. Absent from an older host: the card says "<harness> asks".
       */
      title?: string;
      detail?: string;
    }
  | { type: 'resolved'; requestId: string; outcome: 'answered' | 'declined'; choiceId?: string }
  | { type: 'reset'; reason?: string }
  | {
      type: 'usage';
      parentId?: string;
      input: number;
      output: number;
      cachedInput: number;
      reasoning?: number;
      contextUsed?: number;
      contextWindow?: number;
      costUsd?: number;
    }
  | { type: 'commands'; commands: AgentCommand[] }
  /** The plan's rate-limit windows (full replacement; `used` is 0-100, `resetsAt` epoch seconds). */
  | { type: 'limits'; fiveHour?: { used: number; resetsAt?: number }; sevenDay?: { used: number; resetsAt?: number } }
  /** The messages waiting to be sent, in the order they will be (full replacement; empty when none). */
  | { type: 'queue'; items: AgentQueuedMessage[] }
  /**
   * The Send now messages the harness holds and has not read yet, which can still be withdrawn (full replacement;
   * empty when none; only where the session reports `capabilities.withdrawSendNow`).
   */
  | { type: 'send-now'; items: AgentQueuedMessage[] }
  /** The models the harness offers and the one in use (full replacement). */
  | { type: 'models'; models: AgentModel[]; current?: string }
  /** The settings that can be changed now (full replacement). */
  | { type: 'settings'; settings: AgentSetting[] }
  /** The thread's goal as it is now (full replacement; null: none). */
  | { type: 'goal'; goal: AgentGoal | null }
  /**
   * The session's name as the harness reports it (Pi: `get_state.sessionName` at attach, `session_info_changed`; full
   * replacement; null: none, or cleared). The pane names the tab after a change it sees (see `useHarnessSessionName`).
   */
  | { type: 'name'; name: string | null }
  /** What the harness's extensions report about themselves, as plain text (full replacement; null: nothing). */
  | { type: 'extensions'; status: AgentExtensionStatus | null }
  /**
   * Older rows of the thread, oldest first, to go right after the {@link EARLIER_HISTORY_CODE} notice (before every
   * row shown so far). `more`: older items still remain (the notice stays); false removes the notice.
   */
  | { type: 'earlier-history'; rows: AgentHistoryRow[]; more: boolean }
  | { type: 'notice'; level: 'info' | 'warn'; code: string; text: string }
  | { type: 'error'; message: string };

/** One event with the host's sequence number, within one host start (`epoch`). */
export interface AgentLogEntry {
  epoch: string;
  seq: number;
  event: AgentEvent;
}

/** `evt:agent` payload: one event for exactly one harness session of one project. */
export interface AgentEventPush extends AgentLogEntry {
  projectId: string;
  agentId: string;
}

/** Main's view of a session changed as a whole (attach, replay, link state): read the snapshot again. */
export interface AgentReloadPush {
  projectId: string;
  agentId: string;
  reload: true;
}

export type AgentPushEvent = AgentEventPush | AgentReloadPush;

/**
 * How main stands towards a pane's session host.
 *  - `other-profile`: the pane's host was not started by this app profile (or its
 *    record is gone): nothing is started or restarted;
 *  - `upgrade`: the host speaks another protocol version; only pending requests
 *    can be answered, declined or the session stopped.
 */
export type AgentLink = 'connecting' | 'attached' | 'not-running' | 'other-profile' | 'upgrade';

/** What a command a client issued came to; sent to that client only. */
export interface AgentReply {
  ok: boolean;
  error?: string;
  note?: string;
  /** The full text of a queued message a `queue-cancel` took back. */
  text?: string;
  /** The images of the queued message a `queue-cancel` took back (absent: none). */
  images?: AgentImage[];
  /** The files a `files` command found (sent to the asking client only, never logged). */
  files?: MentionFile[];
  /** With `files`: the search stopped at a bound, so a file not listed may still exist. */
  truncated?: boolean;
  /** What a `rewind` found (preview) or did (apply). */
  rewind?: AgentRewindPreview;
  /** How many queued messages a `queue-send-all-now` sent together (an older host never sets it). */
  sent?: number;
}

/**
 * The code main puts at the start of the error it throws when an agent start or restart
 * names a directory the user has not approved for the harness. The message crosses IPC
 * wrapped, so a consumer matches with {@link isConsentRequired}, never by equality.
 */
export const AGENT_CONSENT_REQUIRED = 'agent-consent-required';

export function isConsentRequired(e: unknown): boolean {
  return (e instanceof Error ? e.message : String(e)).includes(AGENT_CONSENT_REQUIRED);
}

/** Longest item input/output text carried; the rest is cut with a note. */
export const AGENT_TEXT_LIMIT = 20_000;

export function clipAgentText(text: string): string {
  if (text.length <= AGENT_TEXT_LIMIT) return text;
  return `${text.slice(0, AGENT_TEXT_LIMIT)}\n… (${text.length - AGENT_TEXT_LIMIT} more characters not shown)`;
}
