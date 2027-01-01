/**
 * Harness panel sessions (experimental). A session belongs to the helper's broker (H12, H13):
 * the harness binary and its frame ring live there, and main keeps only a VIEW of it, a
 * {@link BrokerHost} (the session engine over a broker-mode adapter) and the fold of its
 * events for a (re)mounting tab. Nothing main holds is needed to find, stop, reap or restore
 * a session: `agent-list` finds them, `agent-stop` ends them, and attaching again rebuilds
 * the view from the ring. Detaching (disconnect, eviction, quit, crash) closes the view and
 * changes nothing in the helper; only closing a tab, a restart and an isolated run's quit end
 * a session. Every method is addressed by an explicit `(projectId, agentId)`; main keys the session it holds by
 * `(hostId, agentId)`, so one harness session on one host has one view (docs/ARCHITECTURE.md "Unified Terminal and
 * Agent Tabs"). The host is the one the address names (`hostId`: a start, a listing, a presence's own calls), else
 * the host main's window record of that agent id names, else the project folder's (`hostOf`). It is never a function
 * of the project alone for an agent that has a record, and every helper call, directory check and listing goes to
 * that host's presence of the project (docs/ARCHITECTURE.md "Agents on any host").
 *
 * Which project a broker belongs to is its window record's (`windowRegistry.ts`); the project a broker stores is only
 * its origin label, used when it has no record (one an older build started). The single-writer lookup
 * (`liveHolder`) matches per host, never by the stored project: after a move or an import the broker still carries
 * its origin, and a project-keyed lookup would start a second writer. For Claude and Codex it matches whatever the
 * broker's root (a `/cd` moves a session to another directory).
 *
 * The helper forgets a session whose broker is gone (it ends itself when nothing is attached and
 * nothing happens for its idle period). The app's memory of the project's tabs ({@link SessionMemory},
 * `restore.ts`) is what such a session is started again from (`revive`, and a restart of a tab that is
 * not running): the same agent id, resuming the harness's own session.
 *
 * The same pane protocol as the earlier Node-host manager (attach, commands, snapshot,
 * link states), so the IPC layer and the renderer are unchanged.
 */
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { attentionOf, type AgentAttention, type AgentStatusEntry, type AgentStatusPush } from '@shared/agent/attention';
import { emptyAgentView, foldAgentEvent, type AgentSnapshot, type AgentView } from '@shared/agent/fold';
import { HOST_PROTOCOL, type CommandFrame, type HostFrame } from '@shared/agent/hostProtocol';
import {
  HARNESS_IDS,
  HARNESS_LABELS,
  resumesWithoutTurn,
  unknownHarness,
  type AgentEvent,
  type AgentGoalAction,
  type AgentHostInfo,
  type AgentLink,
  type AgentPushEvent,
  type AgentReply,
  type AgentRewindPreview,
  type AgentSessionInfo,
  type HarnessId,
  type McpAction,
} from '@shared/agent/types';
import {
  NO_START_CHOICES,
  effortSettingOf,
  resumeKeepsApproval,
  resumePermissionsOf,
  startChoiceRefusal,
  type AgentStartChoices,
  type UnappliedStartOption,
} from '@shared/agent/startOptions';
import {
  ASK_PERMISSIONS,
  DEFAULT_PI_TOOL_ACCESS,
  PI_FALLBACK_TOOL_ACCESS,
  codexPermissionsOfChoice,
  isPiToolAccess,
  isClaudePermissionMode,
  PERMISSION_SETTING,
  PERMISSION_SETTING_IDS,
  CODEX_APPROVAL_POLICIES,
  CODEX_SANDBOXES,
  startPermissionsFor,
  type AgentPermissions,
  type StartPermissions,
} from '@shared/agent/permissions';
import { isPiSessionId, PI_MIN_VERSION } from '@shared/agent/pi';
import { CLAUDE_MIN_VERSION } from '@shared/agent/claude';
import { AGY_FALLBACK_LEVEL, AGY_OFFERED_MODES, isAgyLevel, isAgySessionId, type AgyLevel } from '@shared/agent/agy';
import { restartBlockedText, restartBlocker, restartCommandBlockedText } from '@shared/agent/restartGate';
import { GROK_FALLBACK_LEVEL, isGrokLevel, isGrokSessionId } from '@shared/agent/grok';
import { agyStartDecision } from './host/agy/singleWriter';
import { grokStartDecision } from './host/grok/singleWriter';
import type { AgentImage } from '@shared/agent/images';
import type { AgentSessionAction } from '@shared/agent/sessionActions';
import { memoryPermissionRecord, parseStartPermissions, sessionRecordKey, type PermissionRecord } from './permissionRecord';
import { memoryEffortRecord, type EffortRecord } from './effortRecord';
import { piRefusal } from './host/pi/refusal';
import { claudeRefusal } from './host/claude/refusal';
import { conversationMark, ForkFailed, forkSource } from './fork';
import { CLAUDE_SDK_NAME, CLAUDE_SDK_REQUIRED } from '@shared/agent/claudeSdk';
import type { HarnessAdapter } from './host/adapter';
import { parseHarnessStatus, type ParsedHarnessStatus } from '@shared/agent/harnessStatus';
import { STOP_REASON_BACKGROUND_BOUND, isNoSuchBroker, type BrokerClient, type BrokerListing, type BrokerSpec, type BrokerStopRecord } from './host/broker';
import { BROKER_ID_RE } from './host/broker/profile';
import { BrokerHost, type ViewConnection } from './host/brokerHost';
import { LOCAL_HOST_ID } from '@shared/hosts';
import { REWIND_UNANSWERED } from './rewind';
import { AgyUsageReader, agyLimitsWanted, type AgyUsageRead, type AgyUsageSource } from './host/agy/limits';

/** What the app remembers of a session's tab once the helper no longer has it. */
export interface RecalledSession {
  harness: HarnessId;
  root: string;
  /** The harness's own session id; null when it never reported one. */
  sessionId: string | null;
  title: string | null;
  /** A turn was seen in it: Claude has a conversation to resume. */
  conversed: boolean;
  /** Why it is not running, for its tab; null when all that is known is that the helper does not have it. */
  reason: string | null;
}

/** The app's memory of each session's tab (`restore.ts`). The helper knows none of it. */
export interface SessionMemory {
  recall(ref: PaneRef): RecalledSession | null;
  /** A session was started under this agent id (a start, a restart, a start again). */
  started(ref: PaneRef, facts: { harness: HarnessId; root: string; sessionId: string | null; title: string; resumed: boolean }): void;
  /** The session now belongs in `root` (a `/cd`): a restart or a restore resumes it there, also if its start there fails. */
  moved?(ref: PaneRef, root: string): void;
  /** What main sees of an attached session changed: its harness is `up` or has `ended`; `conversed` when its view holds a turn. */
  seen(ref: PaneRef, state: 'up' | 'ended', conversed: boolean): void;
  /**
   * Main is starting this session again on its project's connect (planned or in flight): it is shown `restoring`,
   * and nothing else may start or close it until that settles.
   */
  restoring?(ref: PaneRef): boolean;
  /** A session of the project being started again resumes this harness session. */
  restoringSession?(projectId: string, harness: HarnessId, sessionId: string, hostId?: string, namespace?: string, cwd?: string): boolean;
}

/** One session as the helper lists it, with what a restore needs to know of its broker. */
export interface ListedSession extends AgentHostInfo {
  /** The broker process is there. */
  live: boolean;
  /** Its harness binary has ended. */
  exited: boolean;
}

export interface BrokerManagerDeps {
  profileHash: () => string;
  /**
   * The helper of the project's presence on `hostId` (this machine's, or that host's), for everything except a start.
   * Throws when it cannot be reached now (the presence is not connected).
   */
  client: (projectId: string, hostId: string) => BrokerClient;
  /** Whether the directory exists on that host; local files by default. */
  isDirectory?: (projectId: string, root: string, hostId: string) => Promise<boolean>;
  /** The helper for a start: on the project folder's host the harness inherits the project's callback environment from it. */
  startClient: (projectId: string, hostId: string) => Promise<BrokerClient>;
  /** Route a saved window's operations through its own broker namespace. */
  scopeClient?: (ref: PaneRef & { hostId: string }, client: BrokerClient) => BrokerClient;
  namedListings?: (projectId: string, hostId: string) => Promise<BrokerListing[]>;
  namespaceOf?: (ref: PaneRef & { hostId: string }) => string | undefined;
  forkLaunchSelection?: (source: PaneRef & { hostId: string }) => Promise<ResolvedAgentLaunch>;
  /** Resolve the saved home on the host and recheck it immediately before starting the broker. */
  verifyScopedWindow?: (ref: PaneRef & { hostId: string }) => Promise<() => void>;
  /** The owner of a named broker must be established by its saved window binding. */
  namedOwner?: (hostId: string, broker: BrokerListing) => string | null | undefined;
  adapter: (harness: HarnessId) => HarnessAdapter;
  /**
   * Anthropic's Claude Agent SDK in the app's profile (`claudeSdk/installer.ts`): every Claude launch ensures it first
   * (`start`: may ask and download; `background`, a restore: neither, refused while it is missing), and a Claude view
   * attaches only once it is `ready` (until then the tab says so and waits). Absent: always there (development).
   */
  claudeSdk?: { ready(): boolean; ensure(how: 'start' | 'background'): Promise<unknown> };
  /** The Preferences default a session starts with when it has no choice of its own (today's behaviour if absent). */
  permissions?: () => AgentPermissions;
  /** Each session's confirmed permission values, kept across app runs (in memory when absent). */
  permissionRecord?: PermissionRecord;
  /**
   * What each Claude and Codex harness session last ran with, by `sessionRecordKey` (host, harness, session id),
   * kept after its tab closed: what a resume of the conversation under a new agent id starts with (in memory when
   * absent).
   */
  sessionPermissionRecord?: PermissionRecord;
  /**
   * The effort each Claude and Codex agent id was started with or last changed to, kept across app runs: set again
   * when the agent id starts again (`reapplyEffort`). In memory when absent.
   */
  effortRecord?: EffortRecord;
  /** The app's memory of the project's agent tabs (nothing is remembered when absent). */
  memory?: SessionMemory;
  /**
   * The host an address that names none is on (`local` or a host record id): the host main's window record of
   * `agentId` names, else the project folder's host. All projects on this machine when absent.
   */
  hostOf?: (projectId: string, agentId?: string) => string;
  /**
   * The window records. `owner`: the project an agent's record on `hostId` names, null when it has none THERE.
   * `elsewhere`: whether the agent has a record on ANOTHER host (then a broker listed on `hostId` under that id is
   * that host's session, reached a second time through another host record of the same account, and never this
   * presence's). With neither, only the origin label a broker stores is known.
   */
  windows?: { owner(hostId: string, agentId: string): string | null; elsewhere?(hostId: string, agentId: string): boolean };
  /**
   * The Preferences idle period a NEW broker is started with, as the helper's `idleMinutes` (0: its default; see
   * `AGENT_IDLE_NEVER`). Read at each start; a running broker keeps the one it was started with.
   */
  idleMinutes?: () => number;
  /** A host's name as the Hosts list shows it, for a refusal that names the host (null: unknown, "this host"). */
  hostName?: (hostId: string) => string | null;
  /**
   * The harness sessions terminal panes hold where a native grok session of this presence would run (this computer's
   * daemon and, for a remote presence, that host's too), of ANY project, with the grok terminal opens starting now.
   * Rejects when it cannot be read: a native grok start, restart or restore of an earlier session is then refused
   * (one writer per grok session, both ways). Absent: nothing can hold one in a terminal pane (a build with no
   * terminal, tests).
   */
  grokTerminals?: (projectId: string, hostId: string) => Promise<Array<{ harness: string; sessionId: string }>>;
  warn?: (message: string) => void;
  retryMs?: number;
  slowRetryMs?: number;
  /** A view that ends sooner than this after opening is a failing attach, not a lost one. */
  quickEndMs?: number;
  /** How long a command waits for the session's reply (15 s by default). */
  replyTimeoutMs?: number;
  /** The shortest time between two reads of agy's plan limits on one host (60 s by default; tests shorten it). */
  agyLimitsMinMs?: number;
  /** How long a rewind's apply may take before its outcome is reported unknown (tests shorten it). */
  rewindApplyTimeoutMs?: number;
  /** How long a `/cd`'s move (Claude's `set_cwd`) may take before its outcome is reported unknown (tests shorten it). */
  cdReplyTimeoutMs?: number;
  /** How long a fork waits for its new session to run (60 s by default). */
  forkStartMs?: number;
  /** How long a start waits for its new session to report the model or effort it named (20 s by default). */
  startOptionsMs?: number;
  /** Told of every stop main makes and of every end the helper reports (the attention inbox). */
  ends?: SessionEndObserver;
}

/**
 * Who is told how a session ended (the attention inbox's ledger). An end is reported only from the helper's answer
 * (a listing that says the harness exited, or that the helper no longer has the session), never from a view that
 * ended: a lost channel ends the view too while the session lives on.
 */
export interface SessionEndObserver {
  /** Main is about to stop this session itself: the end that follows is not a problem. */
  expectEnd(ref: PaneRef): void;
  /** The stop main announced did not happen. */
  cancelExpectEnd(ref: PaneRef): void;
  /** The helper says the session ended (`why` is shown to the user). */
  ended(ref: PaneRef, why: string): void;
}

/**
 * One harness session of one project: one harness tab. `hostId` names the host it runs on (a new session's host, or
 * what main read from its own window record); absent, main resolves it from that record (`BrokerManagerDeps.hostOf`).
 * The renderer never supplies it for an existing agent.
 */
export interface PaneRef {
  projectId: string;
  agentId: string;
  hostId?: string;
}

/** A project's presence on a host; `hostId` absent: the project folder's host. */
interface Presence {
  projectId: string;
  hostId?: string;
}

/** What a session started by this run attaches with the first time: from the start of its ring. */
interface Prepared {
  harness: HarnessId;
  root: string;
  /** The harness's own session to resume (a restart). */
  resume?: string;
  /** Codex: the trust override the app-server was started with (null: none was needed). */
  override?: { key: string; level: 'trusted' | 'untrusted' } | null;
  /** The permission mode the session starts with. */
  permissions: StartPermissions;
  /** Codex: the session's mode was unknown, so it starts with the strictest values (the pane says so). Pi: its record could not be read. */
  strictFallback?: boolean;
  /** Pi: a turn was seen in the session this launch resumes. */
  conversed?: boolean;
  /** A fork: the harness session of the same directory this new session starts from (`fork`). */
  fork?: string;
}

interface Session extends PaneRef {
  /** The host it runs on, as resolved when it was attached. */
  hostId: string;
  /** The named broker namespace of the attached view, when it has one. */
  launchNamespace?: string;
  /** The key main holds it under: `(hostId, agentId)` as resolved when it was attached. */
  key: string;
  link: AgentLink;
  linkDetail: string | null;
  harness: HarnessId | null;
  root: string;
  view: AgentView;
  connection: ViewConnection | null;
  host: BrokerHost | null;
  /** grok: the child session ids (a subagent's own session) the attached view's adapter was told of; absent with no view. */
  children?: () => readonly string[];
  /** The newest sequence number seen from the view. */
  seen: number;
  /** How many views in a row ended soon after opening. */
  quickEnds: number;
  openedAt: number;
  /** A connect loop is running for this session. */
  looping: boolean;
  /** A reconnect was asked for while the loop was running. */
  again: boolean;
  replies: Map<number, (reply: AgentReply) => void>;
  /** The last status published for this session (the per-host feed). */
  attention: AgentAttention | null;
  /** What the tab memory was last told of this view: `up`, and whether it had a conversation by then. */
  toldUp: 'up' | 'conversed' | null;
  /** The helper does not have it and main is starting it again (`SessionMemory.restoring`): shown restoring. */
  restoring: boolean;
}

type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;
type Command = DistributiveOmit<CommandFrame, 'id'>;

const RETRY_MS = 150;
const SLOW_RETRY_MS = 2000;
const QUICK_END_MS = 3000;
const FORK_START_MS = 60_000;

/**
 * A session forked in this run (`fork`), keyed like `sessions`. Until its harness runs (`started`), every view of it
 * starts it as the fork again, never as a fresh session: a Codex view that attached again after a failed
 * `thread/fork` would otherwise start an empty thread under the "(fork)" tab. `turned`: a turn of its own has started
 * (Claude starts one as it accepts a message). A view opened as the fork (`ownView` false) shows the source's
 * conversation, so it says nothing about whether the new session has a transcript to resume (Claude writes it only
 * with the first turn); a view opened on the fork's own session id shows only what that transcript holds.
 */
interface ForkState {
  source: string;
  /** The source's tab: a restart that forks again checks it is still idle. */
  sourceRef: PaneRef;
  started: boolean;
  turned: boolean;
  ownView: boolean;
  /** agy: the fork is a session of its own already (the helper's `session/fork`), which every view loads by id. */
  byId?: true;
  settle?: { resolve: () => void; reject: (err: Error) => void };
}
const MAX_QUICK_ENDS = 3;
const REPLY_TIMEOUT_MS = 15_000;
/** A rewind's apply restores or deletes every file, or rewrites a thread: it gets longer than other commands. */
const REWIND_APPLY_TIMEOUT_MS = 120_000;
/** A `/cd`'s move relocates the transcript on the session's host: it gets longer than other commands. */
const CD_REPLY_TIMEOUT_MS = 60_000;
/** Stops tried after a `/cd` moved the binary (the session must be restarted there; a failed stop is tried again). */
const CD_STOP_ATTEMPTS = 3;
const NO_ANSWER = 'the agent session did not answer';
/** A Claude tab's link detail while the SDK is not installed (the pane offers Install beside it). */
export const CLAUDE_SDK_WAIT_DETAIL = `${CLAUDE_SDK_REQUIRED}: ${CLAUDE_SDK_NAME} is not installed`;
/** A Codex session's id before its thread exists; never something to resume. */
const PENDING_PREFIX = 'pending-';
const key = (hostId: string, agentId: string): string => `${hostId} ${agentId}`;
const choiceKey = (hostId: string, harness: HarnessId, namespace?: string): string =>
  namespace === undefined ? `${hostId} ${harness}` : JSON.stringify([namespace, hostId, harness]);
/** A Claude, Codex or Pi session the start found running in another project's tab (never a second writer). */
export const HELD_ELSEWHERE = 'this conversation is open in a tab of another project; use that tab';
/** A resume of a session whose live broker is another host's tab: two host records reach the same account. */
export const HELD_OTHER_HOST = 'this conversation is open in a tab on another host that reaches the same account; use that tab';
export const NAMED_THREAD_HELD = 'This conversation is already running in another tab that uses this launch profile.';
/** An agy restart whose session another tab's broker runs: never started a second time. */
export const HELD_ELSEWHERE_TAB = 'this Antigravity conversation is running in another tab; use that tab, or close it first';
/** A `/cd` asked while the session works, asks or holds queued messages. */
export const CD_NOT_IDLE = 'Change the directory once the session is idle, with nothing waiting or queued';
/** The notice a resumed session shows when it did not start at the level main recorded for it. */
export const RESUME_LEVEL_CODE = 'permission-mode';
/** A resume whose recorded level is dangerous and is not the Preferences default: not restored without the user. */
export const resumeWithheldText = (was: string, now: string): string =>
  `This conversation last ran at ${was}. Resuming it does not restore a level that runs tools without asking you or without a sandbox, ` +
  `so it runs at ${now}. Choose ${was} again with the Permissions picker below.`;
/** A resume whose recorded level cannot be read: Ask, never the Preferences default. */
export const RESUME_RECORD_UNREADABLE =
  "The app's record of the approval level this conversation last ran at could not be read, so it was resumed at Ask. " +
  'Choose another level with the Permissions picker below.';
/** The notice a session started again under its agent id shows when the effort it had could not be set again. */
export const EFFORT_NOT_RESTORED_CODE = 'effort-not-restored';
export const effortNotRestoredText = (harness: HarnessId, effort: string): string =>
  `This session ran at effort ${effort} before it was started again, and that level could not be set again. ` +
  `It runs at the level the ${harness === 'codex' ? 'Reasoning effort' : 'Effort'} picker shows; choose another there.`;
/** The harnesses whose effort main remembers by agent id and sets again on a new start of it (`reapplyEffort`). */
const remembersEffort = (harness: HarnessId): boolean => harness === 'claude' || harness === 'codex';
/** The notice the view after a `/cd` shows. */
export const CD_NOTICE_CODE = 'cd';
/** What that notice says: where the session is now, and that it was restarted there. */
export const movedText = (harness: HarnessId, root: string, resumed: boolean): string =>
  `Moved to ${root}. ${HARNESS_LABELS[harness]} was restarted there${resumed ? ' and resumed this conversation' : ''}.`;
/** A `/cd` whose move went to the harness and got no answer (timed out, or the view's connection closed). */
export const cdUnanswered = (harness: HarnessId, root: string): string =>
  `${HARNESS_LABELS[harness]} was asked to move to ${root} and did not answer, so whether it moved is not known. ` +
  `Type /cd ${root} again to finish the move (asking again is safe).`;
/** The notice the view after a typed `/restart` shows. */
export const RESTART_NOTICE_CODE = 'restart';
/** What that notice says: the harness was started again in this tab, and whether it resumed the conversation. */
export const restartedText = (harness: HarnessId, resumed: boolean): string =>
  resumed
    ? `${HARNESS_LABELS[harness]} was restarted and resumed this conversation.`
    : `${HARNESS_LABELS[harness]} was restarted. This session had no conversation yet, so it started a new one.`;
/** A `/cd` whose move the harness made, and whose broker could not be stopped to restart it there. */
export const cdNotRestarted =(harness: HarnessId, root: string, why: string): string =>
  `${HARNESS_LABELS[harness]} moved to ${root} but could not be restarted there (${why}). ` +
  `Type /cd ${root} again to finish the move.`;

/**
 * The permission mode a view shows for its session, as start values: what a restart or a
 * reattach within this run keeps. Null when the view has none (a fresh run, or an older view).
 */
export function viewPermissions(view: AgentView, harness: HarnessId): StartPermissions | null {
  const cur = (id: string): string | undefined => view.settings.find((st) => st.id === id)?.current;
  switch (harness) {
    case 'claude': {
      const mode = cur(PERMISSION_SETTING.claude);
      return isClaudePermissionMode(mode) ? { permissionMode: mode } : null;
    }
    case 'codex': {
      // The one Codex setting: a preset id or a custom id, each standing for all three values.
      const p = codexPermissionsOfChoice(cur(PERMISSION_SETTING.codex));
      return p ? { ...p } : null;
    }
    case 'pi':
      // Never from a view: a Pi session's tool level is its record (written only when the user picks a level).
      return null;
    case 'agy':
      // Never from a view: the view shows Skip permissions from the live process's flag and adopts a stricter mode
      // agy reported, neither of which the user chose. The record is what a restart, a restore or a reattach uses.
      return null;
    case 'grok':
      // Never from a view: the level is the grok process's (its start environment). The record is what a start reads.
      return null;
    default:
      return unknownHarness(harness);
  }
}

/** A resume or restore of a grok session names a session id grok makes (a lowercase UUID), never anything else. */
const NOT_GROK_SESSION = 'not a grok session id';
/** A helper older than the grok harness refuses it by name (`parseAgentSpec`). */
const OLD_HELPER_GROK = /harness "grok" is not supported/;
export const GROK_HELPER_TOO_OLD = "This host's helper is older than this app and cannot run Grok. Reconnect the project to update it.";
/** A grok session another agent tab runs on the host (any project): never a second writer. */
export const GROK_HELD_ELSEWHERE_TAB = 'this grok conversation is running in another tab; use that tab, or close it first';
/** A grok session a terminal tab holds (any project on the host): the native pane never opens it beside that pane. */
export const GROK_IN_TERMINAL = 'this grok conversation is open in a terminal tab; use that tab, or close it first';
export const GROK_TERMINALS_UNREADABLE =
  'grok was not started: the cockpit could not check whether a terminal tab holds this conversation, and a second grok on it would be a second writer';
/**
 * A start refused only for now, which says nothing about the session itself: a grok terminal tab holds it, or the
 * terminal tabs could not be read. A restore that meets one writes nothing (no `halted`, no try counted), so a later
 * connect starts the tab once the terminal tab is closed or the read works again.
 */
export const isHeldForNow = (err: unknown): boolean => {
  const text = errorText(err);
  // Main's own two messages as `grokDecision` throws them (the second with its cause behind it), nothing looser.
  return text === NAMED_THREAD_HELD || text === GROK_IN_TERMINAL || text.startsWith(GROK_TERMINALS_UNREADABLE);
};
export const GROK_SESSIONS_UNREADABLE =
  "grok was not started: grok's list of this directory's sessions could not be read, so the session could not be checked. Try again.";
/** The helper ended a grok session whose background work outlived its hard bound with no tab attached. */
export const GROK_BOUND_CODE = 'grok-background-bound';
export const grokBoundText = (stoppedAt: string): string =>
  `grok was stopped with background work still running (${stoppedAt}): no tab was attached to it for the longest time ` +
  'the cockpit lets a session run on unattended. Its background commands and subagents ended with it.';
/** A grok stop that had to SIGKILL grok (the helper's stop record). */
export const GROK_STOP_KILLED_CODE = 'grok-stop-killed';
export const grokStopKilled = (stoppedAt: string): string =>
  `grok did not stop in time and was killed (${stoppedAt}): a command it was running may still be running on this host. ` +
  'Check for it before you go on.';

/** The notice code, and text, of an agy stop that had to SIGKILL agy (the helper's stop record). */
export const AGY_STOP_KILLED_CODE = 'agy-stop-killed';
export const agyStopKilled = (stoppedAt: string): string =>
  `agy did not stop in time and was killed (${stoppedAt}): a command it was running may still be running on this host. ` +
  'Check for it before you go on.';

/** A resume or restore of an agy session names a session id agy makes (a lowercase UUID), never anything else. */
const NOT_AGY_SESSION = 'not an Antigravity session id';
/** A helper older than the agy harness refuses it by name (`parseAgentSpec`). */
const OLD_HELPER_AGY = /harness "agy" is not supported/;
export const AGY_HELPER_TOO_OLD =
  "This host's helper is older than this app and cannot run Antigravity. Reconnect the project to update it.";
/** A helper older than the `allowBypass` spec field refuses it by name. */
const OLD_HELPER_BYPASS = /unknown field "allowBypass"/;
/** And one older than `forkFrom` (a Claude fork): the fork is refused with how to update the helper. */
const OLD_HELPER_FORK = /unknown field "forkFrom"/;
/** So does one older than `idleMinutes`: the start is sent again without it (that broker keeps the default). */
const OLD_HELPER_IDLE = /unknown field "idleMinutes"/;
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
/** A second restart or start-again of one agent id while the first is in flight. */
const START_IN_FLIGHT = 'this agent session is already being started';
export const isStartInFlight = (err: unknown): boolean => errorText(err) === START_IN_FLIGHT;
/** A setting or model change while main stops and starts the session (a restart, `/cd`, a level change). */
export const SETTING_WHILE_RESTARTING = 'this agent session is being restarted: change it once it has started again';
/** A close while main stops and starts the session: the start would bring it back with no tab. */
export const CLOSE_WHILE_RESTARTING = 'this agent session is being restarted; close it once it has started again';
/** What a restoring session's link says to a view that does not know `restoring`. */
const RESTORING_DETAIL = 'it is being started again';
/**
 * The session id a launch names and how it resumes. Claude names its session up front and resumes by argument
 * (`resume`); Codex only has a thread id once the thread exists (the helper is told then) and resumes over its
 * protocol, except that a resumed thread is recorded at once, so an attach that is retried before the adapter reports
 * one resumes it too, never starting a new thread beside it. Bypass mode exists only in a Claude binary started
 * allowing it; nothing else asks for that.
 */
export function launchIdentity(
  harness: HarnessId,
  resume: string | undefined,
  permissions: StartPermissions,
): { sessionId: string; resume: boolean; allowBypass: boolean } {
  switch (harness) {
    case 'claude':
      return {
        sessionId: resume ?? randomUUID(),
        resume: resume !== undefined,
        allowBypass: permissions.permissionMode === 'bypassPermissions',
      };
    case 'codex':
      return { sessionId: resume ?? `${PENDING_PREFIX}${randomUUID()}`, resume: false, allowBypass: false };
    case 'pi':
      // Pi opens (or creates) exactly the id it is given (`--session-id`): every start names it, none "resumes".
      if (resume !== undefined && !isPiSessionId(resume)) throw new Error('not a Pi session id');
      return { sessionId: resume ?? randomUUID(), resume: false, allowBypass: false };
    case 'agy':
      // agy makes its session id at `session/new`: a new session launches `pending-` until then (main records agy's
      // UUID with `agent-session`); a restore or a resume names the recorded id at once, so `liveHolder` sees the
      // holder before `session/load` is answered. Never `resume` (the helper refuses it for agy). Skip permissions is
      // the launch flag `--dangerously-skip-permissions`, which the helper adds for `allowBypass`.
      if (resume !== undefined && !isAgySessionId(resume)) throw new Error(NOT_AGY_SESSION);
      return { sessionId: resume ?? `${PENDING_PREFIX}${randomUUID()}`, resume: false, allowBypass: permissions.agyLevel === 'skip-permissions' };
    case 'grok':
      // As agy: grok makes its session id at `session/new`, so a new session launches `pending-` until then, and a
      // restore or a resume names the recorded id at once (the one-writer lookup sees the holder before
      // `session/load` is answered). Never `resume`, never a bypass flag (the helper refuses both for grok): every
      // start is Ask, set by the helper in grok's environment.
      if (resume !== undefined && !isGrokSessionId(resume)) throw new Error(NOT_GROK_SESSION);
      return { sessionId: resume ?? `${PENDING_PREFIX}${randomUUID()}`, resume: false, allowBypass: false };
    default:
      return unknownHarness(harness);
  }
}

/** What a launch is started with. */
/** How long a start waits for its new session to report the list holding the model or effort it named. */
const START_OPTIONS_MS = 20_000;

/** What `start` takes: where and what to start, and the New agent dialog's options (each absent: as before it). */
export interface StartRequest {
  projectId: string;
  /** The host to start on (checked by the caller against the hosts main lists); absent: the project folder's host. */
  hostId?: string;
  harness: HarnessId;
  root: string;
  resume?: string;
  title: string;
  /**
   * The session's start values and permission record, in place of the Preferences default (a new session) or of the
   * level recorded for the harness session (a Claude or Codex resume).
   */
  permissions?: StartPermissions;
  model?: string;
  effort?: string;
  launchSelection?: ResolvedAgentLaunch;
}

/** Resolved and checked by main before reading launch options or spawning a harness. */
export interface ResolvedAgentLaunch {
  revalidate(): void;
  replaceAgentId?: string;
  named?: {
    client: BrokerClient;
    reserve(ref: PaneRef & { hostId: string }, facts: { harness: HarnessId; cwd: string; title: string }): () => Promise<void>;
  };
}

/** What a start answers: the tab's agent id, the named options that were not applied, and whether it only joined a running session. */
export interface StartOutcome {
  agentId: string;
  unapplied: UnappliedStartOption[];
  attached?: true;
}

interface LaunchOptions {
  harness: HarnessId;
  root: string;
  title: string;
  resume?: string;
  permissions: StartPermissions;
  strictFallback?: boolean;
  /** Pi: a turn was seen in the session this resumes. */
  conversed?: boolean;
  /** A fork of this harness session (never with `resume`). */
  fork?: string;
  /** The agent id is new (a start or a resume from `start`), not a restart, restore or level change of one main has. */
  newAgent?: boolean;
  revalidateSelection?: () => void;
  expectedNamespace?: string;
}

/** The helper takes at most 200 bytes and no control characters; clip on a code point, never mid-character. */
export function clipTitle(title: string): string {
  const plain = [...title]
    .map((ch) => {
      const c = ch.codePointAt(0)!;
      return c < 0x20 || (c >= 0x7f && c <= 0x9f) ? ' ' : ch;
    })
    .join('')
    .trim();
  let out = '';
  let bytes = 0;
  for (const ch of plain) {
    bytes += Buffer.byteLength(ch);
    if (bytes > 200) break;
    out += ch;
  }
  return out;
}

export class BrokerAgentManager {
  private readonly sessions = new Map<string, Session>();
  private readonly prepared = new Map<string, Prepared>();
  private readonly forks = new Map<string, ForkState>();
  /** agy's plan limits: one read per host, shared by every agy view on it (wave A3, rank 35; `host/agy/limits.ts`). */
  private readonly agyUsage: AgyUsageReader;
  /** Sessions this app run started and has not closed: what an isolated run stops on quit. */
  private readonly own = new Map<string, PaneRef>();
  private listener: ((push: AgentPushEvent) => void) | null = null;
  private statusListener: ((push: AgentStatusPush) => void) | null = null;
  private sessionListener: ((ref: PaneRef, sessionId: string) => void) | null = null;
  /** Agent ids with a restart or a start-again in flight: a second one for the same id is refused. */
  private readonly starting = new Set<string>();
  /** The work holding each of those (`exclusive`): an isolated run's quit waits for it before it stops what it started. */
  private readonly holds = new Map<string, Promise<unknown>>();
  /**
   * By session key: a stop-and-start (`relaunchAt`) from its stop until its start settled. The old view's end in that
   * window is main's own stop, never the harness ending (`viewEnded` reads nothing from it: read as an end it would
   * report the session ended, or halt its tab, when the helper lists the stopped broker exited or gone). An attach then
   * is left to the relaunch's own attach at its end: a view opened in that window would find the stopped broker still
   * listed (it goes away a moment after the stop) and attach to it, or find nothing and report the session ended.
   */
  private readonly relaunching = new Map<string, { projectId: string; hostId: string }>();
  /**
   * Relaunches whose presence ended (or the app is quitting) while they ran (`detachProject`, `detachAll`): their end
   * attaches no view, since nothing of that presence may be held any more.
   */
  private readonly abandoned = new Set<string>();
  /**
   * By session key: the setting and model changes sent and not answered yet. A stop-and-start waits for them before it
   * reads what the session runs with, and refuses new ones while it holds the agent (`starting`), so no change made
   * in that window is applied to the old process and then lost, or overwritten by older values, in the new one.
   */
  private readonly changesInFlight = new Map<string, Set<Promise<unknown>>>();
  /** The last start of each Pi or agy session id (`oneStart`). */
  private readonly piStarts = new Map<string, Promise<void>>();
  /** Resumes in flight from `start`, by `harness sessionId` (any project): the archive/delete gate refuses those. */
  private readonly resuming = new Map<string, number>();
  /** What sessions of each harness reported they offer on each host in this run, by `hostId harness` (`startChoices`). */
  private readonly offered = new Map<string, AgentStartChoices>();
  private commandId = 0;
  /** Monotonic over this run (never reset by a detach), so a consumer can drop stale or duplicate statuses. */
  private attentionRev = 0;
  /** The helper's stop records already shown (`id stoppedAt`), this run: each is told once (contract point 9). */
  private readonly shownStops = new Set<string>();
  /**
   * By session key: what the next view of the agent id tells (an agy stop main asked for reached SIGKILL; a `/cd` that
   * restarted the session in another directory; a resume that did not start at the level recorded for its session).
   */
  private readonly stopNotices = new Map<string, { level: 'info' | 'warn'; code: string; text: string }>();
  /**
   * By session key: a `/cd` whose move went to the harness and that has not been restarted in its directory yet (this
   * run). `confirmed`: the harness said it moved there (its session record is there now), so the session is listed,
   * restarted and remembered there, whatever its broker's own root says; unconfirmed: the move got no answer (where
   * the record is is not known; a `/cd` there again finds out). Ends with the next start of the agent id, or its close.
   */
  private readonly relocations = new Map<string, { root: string; confirmed: boolean }>();

  private readonly record: PermissionRecord;
  /** By harness session, not by agent id: see `BrokerManagerDeps.sessionPermissionRecord`. */
  private readonly sessionRecord: PermissionRecord;
  /** By agent id: the effort a Claude or Codex session took (`setSetting`), set again by `reapplyEffort`. */
  private readonly efforts: EffortRecord;

  constructor(private readonly deps: BrokerManagerDeps) {
    this.record = deps.permissionRecord ?? memoryPermissionRecord();
    this.sessionRecord = deps.sessionPermissionRecord ?? memoryPermissionRecord();
    this.efforts = deps.effortRecord ?? memoryEffortRecord();
    this.agyUsage = new AgyUsageReader(deps.agyLimitsMinMs);
  }

  /**
   * agy's plan limits for a view of `projectId`: the newest read of its host. `agy usage` runs only when the host's
   * `harness.yaml` names an agy limit (D2): the config read that decides is part of the bounded read. A config that
   * cannot be read now fails the read (the figures shown stay, asked again after the bound); only a host with no file,
   * or a file naming no agy limit, is "not wanted".
   */
  private agyLimits(at: Session, now: number): AgyUsageRead {
    const { hostId, launchNamespace } = at;
    const cacheKey = launchNamespace === undefined ? hostId : JSON.stringify([hostId, launchNamespace]);
    return this.agyUsage.read(cacheKey, now, async () => {
      const client = this.clientOf(at);
      // The host controls whether the row is shown; the account reading belongs to the window.
      const configClient = client.profileBound ? this.clientOf({ projectId: at.projectId, hostId }) : client;
      const r = await configClient.harnessConfig();
      const status = r.found ? parseHarnessStatus(r.text) : { config: null, notices: [] };
      return agyLimitsWanted(status) ? client.agyUsage() : null;
    });
  }

  /**
   * The host an address is on: the one it names, else the host main's record of its agent names, else the project
   * folder's. An address whose host cannot be read now is a scope of its own (nothing is found or started there).
   */
  private hostOf(at: Presence & { agentId?: string }): string {
    if (at.hostId !== undefined) return at.hostId;
    try {
      return this.deps.hostOf?.(at.projectId, at.agentId) ?? LOCAL_HOST_ID;
    } catch (err) {
      this.deps.warn?.(`agent session host not read: ${errorText(err)}`);
      return `unresolved ${at.projectId}`;
    }
  }

  /** `ref` with its host resolved once: what every step of one operation uses. */
  private pin(ref: PaneRef): PaneRef & { hostId: string } {
    return { projectId: ref.projectId, agentId: ref.agentId, hostId: this.hostOf(ref) };
  }

  /** The helper of the presence an address is on. */
  private clientOf(at: Presence & { agentId?: string }): BrokerClient {
    const hostId = this.hostOf(at);
    const client = this.deps.client(at.projectId, hostId);
    return at.agentId === undefined ? client : (this.deps.scopeClient?.({ ...at, agentId: at.agentId, hostId }, client) ?? client);
  }

  /** The key of the session `ref` names: `(hostId, agentId)`. */
  private keyOf(ref: PaneRef): string {
    return key(this.hostOf(ref), ref.agentId);
  }

  /**
   * The project a broker listed through `hostId` belongs to THERE, or null when it is not that host's session at all.
   * Its window record on that host decides. A broker whose agent id has a record on ANOTHER host is that host's
   * session: two host records can reach one account (one machine under a name and an address, `ssh localhost`
   * beside this computer), and each helper then lists the same brokers; a second presence attaching one would take
   * the view from the first (the helper keeps one attached client per broker). With no record at all only the
   * project the broker stores (its origin) is known, and that counts only on that project's own folder's host: a
   * session with no record is one an older build or an earlier run started, which is always there.
   */
  private ownerOf(b: BrokerListing, hostId: string): string | null {
    let owner: string | null = null;
    let elsewhere = false;
    try {
      const namedOwner = this.deps.namedOwner?.(hostId, b);
      if (namedOwner !== undefined || b.launchProfile) return namedOwner ?? null;
    } catch (err) {
      this.deps.warn?.(`named agent ownership not read: ${errorText(err)}`);
      return null;
    }
    try {
      owner = this.deps.windows?.owner(hostId, b.id) ?? null;
      if (owner === null) elsewhere = this.deps.windows?.elsewhere?.(hostId, b.id) === true;
    } catch (err) {
      this.deps.warn?.(`agent window record not read: ${errorText(err)}`);
    }
    if (owner !== null) return owner;
    if (elsewhere) return null;
    return this.hostOf({ projectId: b.projectId }) === hostId ? b.projectId : null;
  }

  /** Whether a broker the presence's helper lists is one of the project's sessions. */
  private belongs(b: BrokerListing, at: Presence & { agentId?: string }): boolean {
    return this.ownerOf(b, this.hostOf(at)) === at.projectId;
  }

  /** Install the one forwarder to the renderer (`evt:agent`). */
  setListener(listener: (push: AgentPushEvent) => void): void {
    this.listener = listener;
  }

  /** Install the forwarder of the per-host status feed (`evt:agent-status`). */
  setStatusListener(listener: (push: AgentStatusPush) => void): void {
    this.statusListener = listener;
  }

  /** Told the harness's own session id whenever a view reports one (the resume facts of an agent pane). */
  setSessionListener(listener: (ref: PaneRef, sessionId: string) => void): void {
    this.sessionListener = listener;
  }

  /**
   * Start the project's per-host status feed: attach to every session the helper lists (live or
   * ended; attaching is what lets main see a pending approval without any view mounted) and
   * return the current status of each. Later changes arrive through the status listener. Idempotent.
   */
  async watchProject(projectId: string, hostId?: string): Promise<AgentStatusEntry[]> {
    const host = this.hostOf({ projectId, hostId });
    for (const listed of await this.list(projectId, host)) this.attach({ projectId, agentId: listed.agentId, hostId: host });
    return this.statuses(projectId, host);
  }

  /** The current status of every session main holds for the project (`hostId`: only those on that host). */
  statuses(projectId: string, hostId?: string): AgentStatusEntry[] {
    const out: AgentStatusEntry[] = [];
    for (const s of this.sessions.values()) {
      if (s.projectId === projectId && (hostId === undefined || s.hostId === hostId) && s.attention) {
        out.push({ agentId: s.agentId, attention: s.attention });
      }
    }
    return out;
  }

  /**
   * The Preferences default for a harness, as start values: what the profile stores (Auto where the shipped default
   * was written into it; a value that is not stored reads as Ask). With no reader wired it is Ask, as every fallback.
   * Only a NEW session reads it; every restart, restore and reattach reads the session's own record.
   */
  private defaults(harness: HarnessId): StartPermissions {
    return startPermissionsFor(harness, this.deps.permissions?.() ?? ASK_PERMISSIONS);
  }

  /**
   * What a session this app did not just launch resumes with (a reattach, or a restart): what its
   * view shows, else the confirmed record. Else nothing is known, and it never loosens a live
   * session: Claude `default` (Ask, never the shipped default; a reattach ignores it and keeps the mode
   * the binary reports), Codex the strictest values (`strict`: the pane says so, and the user can change them).
   */
  private restorePermissions(
    session: Pick<Session, 'view' | 'agentId'> | { view: null; agentId: string },
    harness: HarnessId,
  ): { permissions: StartPermissions; strict: boolean } {
    if (harness === 'pi') return this.piPermissions(session.agentId);
    if (harness === 'agy') return this.agyPermissions(session.agentId);
    if (harness === 'grok') return this.grokPermissions(session.agentId);
    const known = (session.view ? viewPermissions(session.view, harness) : null) ?? recordOf(harness, this.record.get(session.agentId));
    if (known) return { permissions: known, strict: false };
    switch (harness) {
      case 'claude':
        return { permissions: { permissionMode: ASK_PERMISSIONS.claude.permissionMode }, strict: false };
      case 'codex':
        return { permissions: { approvalPolicy: CODEX_APPROVAL_POLICIES[0], sandbox: CODEX_SANDBOXES[0] }, strict: true };
      default:
        return unknownHarness(harness);
    }
  }

  /**
   * The level every grok start uses: the session's own record. No record is Ask; a record that cannot be read, or
   * holds no grok level (another harness's entry under this agent id), is Ask too (`strict`: the fallback was taken;
   * grok's view tells nothing for it while Ask is the one level on offer, since nothing differs from what a readable
   * record would have given). So this never returns another level, and another harness's value is never read as
   * grok's.
   */
  grokPermissions(agentId: string): { permissions: StartPermissions; strict: boolean } {
    const entry = this.record.inspect(agentId);
    if (entry.state === 'none') return { permissions: { grokLevel: GROK_FALLBACK_LEVEL }, strict: false };
    if (entry.state === 'valid' && isGrokLevel(entry.permissions.grokLevel)) return { permissions: { grokLevel: entry.permissions.grokLevel }, strict: false };
    return { permissions: { grokLevel: GROK_FALLBACK_LEVEL }, strict: true };
  }

  /**
   * The tool level every Pi start uses (new, restart, restore, a reattach, the terminal view): the session's record.
   * No record is the default, full; a record that cannot be read, or holds a value that is not one of the two, is
   * read-only with a notice (`strict`), so a session set read-only never comes back as a writer.
   */
  piPermissions(agentId: string): { permissions: StartPermissions; strict: boolean } {
    const entry = this.record.inspect(agentId);
    if (entry.state === 'none') return { permissions: { toolAccess: DEFAULT_PI_TOOL_ACCESS }, strict: false };
    if (entry.state === 'valid' && isPiToolAccess(entry.permissions.toolAccess)) {
      return { permissions: { toolAccess: entry.permissions.toolAccess }, strict: false };
    }
    return { permissions: { toolAccess: PI_FALLBACK_TOOL_ACCESS }, strict: true };
  }

  /**
   * The level every agy start that is not a NEW session uses (a restart, a restore, a reattach, a level change): the
   * session's own record. No record is Ask, never the Preferences default (Auto as shipped, and it may be Skip permissions); a record
   * that cannot be read, or holds no agy level, is Ask with a notice (`strict`). So a restore, a restart or a
   * reattach never enters Skip permissions without that session's own record (proposal "Which level a start uses").
   */
  agyPermissions(agentId: string): { permissions: StartPermissions; strict: boolean } {
    const entry = this.record.inspect(agentId);
    if (entry.state === 'none') return { permissions: { agyLevel: AGY_FALLBACK_LEVEL }, strict: false };
    if (entry.state === 'valid' && isAgyLevel(entry.permissions.agyLevel)) return { permissions: { agyLevel: entry.permissions.agyLevel }, strict: false };
    return { permissions: { agyLevel: AGY_FALLBACK_LEVEL }, strict: true };
  }

  /**
   * The view's permission values are what a later reattach resumes with: keep the record in step. For Claude and
   * Codex the same values are kept under the harness's own session id too, once the view reports one: the tab's
   * record leaves when the tab is closed, and a later resume of the conversation under a new agent id starts with
   * what it last ran with (`resumePermissions`).
   */
  private keepRecord(session: Session): void {
    const { harness } = session;
    if (!harness) return;
    const p = viewPermissions(session.view, harness);
    if (p && JSON.stringify(p) !== JSON.stringify(this.record.get(session.agentId))) this.record.set(session.agentId, p);
    const sessionId = session.view.session?.sessionId;
    const known = p ?? recordOf(harness, this.record.get(session.agentId));
    if (!resumeKeepsApproval(harness) || !known || !sessionId || !resumable(sessionId)) return;
    const k = sessionRecordKey(session.hostId, harness, sessionId, session.launchNamespace);
    if (JSON.stringify(known) !== JSON.stringify(this.sessionRecord.get(k))) this.sessionRecord.set(k, known);
  }

  /**
   * What a Claude or Codex resume under a NEW agent id starts with when the start named no approval: what main
   * recorded for that harness session on that host (`keepRecord`), and never the Preferences default in its place.
   * Null when main has no record of the session: the caller then uses the Preferences default, as every such resume
   * did before the record existed.
   *
   * Never loosened by this path: a recorded dangerous level that is not the Preferences default is not restored (its
   * dangerous values become Ask's, with a notice naming both: `resumePermissionsOf`), and a record that cannot be read
   * is Ask with a notice, never the Preferences default (which may be Auto).
   */
  private resumePermissions(
    hostId: string,
    harness: HarnessId,
    sessionId: string,
    namespace?: string,
  ): { permissions: StartPermissions; notice: string | null } | null {
    if (!resumeKeepsApproval(harness)) return null;
    const entry = this.sessionRecord.inspect(sessionRecordKey(hostId, harness, sessionId, namespace));
    if (entry.state === 'none') return null;
    const defaults = this.deps.permissions?.() ?? ASK_PERMISSIONS;
    const kept = entry.state === 'valid' ? resumePermissionsOf(harness, entry.permissions, defaults) : null;
    if (!kept) return { permissions: startPermissionsFor(harness, ASK_PERMISSIONS), notice: RESUME_RECORD_UNREADABLE };
    return { permissions: kept.permissions, notice: kept.withheld ? resumeWithheldText(kept.withheld.was, kept.withheld.now) : null };
  }

  /**
   * Start a new session in the helper and attach to it. Resolves with its agent id once it is running. A resume of
   * a harness session a live session already runs attaches to that session instead (see `liveHolder`).
   */
  async start(req: StartRequest): Promise<string> {
    return (await this.startWith(req)).agentId;
  }

  /**
   * {@link start} with the New agent dialog's options (`ipc.ts` checked the approval first): `permissions` are the
   * session's start values and permission record in place of the Preferences default (for a Claude or Codex resume:
   * in place of the level recorded for that harness session, `resumePermissions`); `model` and `effort` are
   * set on the started session only, through the commands the pane's own pickers send, once it reports them.
   * A model or effort this harness has not reported on the project's host in this run is refused before anything
   * is started. `unapplied` names what could not be set after the start (the session runs with the harness's own).
   * A resume that attaches to the session already running it starts nothing and applies nothing: it answers
   * `attached` and names every option the request carried as `unapplied`.
   */
  async startWith(req: StartRequest): Promise<StartOutcome> {
    const namespace = req.launchSelection?.named?.client.namespace;
    const refusal = startChoiceRefusal(this.startChoices(req.projectId, req.harness, req.hostId, namespace), req);
    if (refusal) throw new Error(refusal);
    if (!req.resume) return this.startSession(req);
    const k = JSON.stringify([namespace, req.harness, req.resume]);
    this.resuming.set(k, (this.resuming.get(k) ?? 0) + 1);
    try {
      return await this.startSession(req);
    } finally {
      const n = (this.resuming.get(k) ?? 1) - 1;
      if (n > 0) this.resuming.set(k, n);
      else this.resuming.delete(k);
    }
  }

  /** A resume of this harness session is in flight within its launch namespace. */
  resumeStarting(harness: HarnessId, sessionId: string, namespace?: string): boolean {
    return this.resuming.has(JSON.stringify([namespace, harness, sessionId]));
  }

  /**
   * Every broker of this profile the project's helper lists, of ANY project (its host's helper serves them all): the
   * harness sessions they hold. Rejects when the helper cannot be asked.
   */
  async brokerSessions(projectId: string, hostId?: string): Promise<Array<{ harness: string; sessionId: string | null }>> {
    return (await this.clientOf({ projectId, hostId }).list()).map((b) => ({ harness: b.harness, sessionId: b.sessionId || null }));
  }

  /**
   * The models and efforts sessions of `harness` reported on the project's host in this run of the app (empty until
   * one did): what a start may name, and what the New agent dialog offers beside "Default".
   */
  startChoices(projectId: string, harness: HarnessId, hostId?: string, namespace?: string): AgentStartChoices {
    return this.offered.get(choiceKey(this.hostOf({ projectId, hostId }), harness, namespace)) ?? NO_START_CHOICES;
  }

  /** Keep what the session's view reports it offers, by host and harness (never cleared in a run; a later report replaces it). */
  private noteOffered(session: Session): void {
    if (!session.harness) return;
    const k = choiceKey(session.hostId, session.harness, session.launchNamespace);
    const cur = this.offered.get(k) ?? NO_START_CHOICES;
    const effort = session.view.settings.find((x) => x.id === effortSettingOf(session.harness!));
    const models = session.view.models.map((m) => ({ id: m.id, label: m.label }));
    const efforts = (effort?.choices ?? []).map((c) => ({ id: c.id, label: c.label }));
    // A view that has not reported a list yet (a session still starting) never empties what an earlier one reported.
    const next = { models: models.length > 0 ? models : cur.models, efforts: efforts.length > 0 ? efforts : cur.efforts };
    if (JSON.stringify(next) !== JSON.stringify(cur)) this.offered.set(k, next);
  }

  /**
   * Set the named model and effort on the session just started, once its view reports the list that holds each
   * (bounded: a session that never reports it keeps the harness's own). Session only: the same commands the pane's
   * pickers send. Returns what was not applied.
   */
  private async applyStartOptions(ref: PaneRef, harness: HarnessId, o: { model?: string; effort?: string }): Promise<UnappliedStartOption[]> {
    const unapplied: UnappliedStartOption[] = [];
    const setting = effortSettingOf(harness);
    const reported = (read: (view: AgentView) => boolean): Promise<boolean> => this.viewReports(ref, read);
    const apply = async (name: UnappliedStartOption, ready: (view: AgentView) => boolean, run: () => Promise<AgentReply>): Promise<void> => {
      let ok = false;
      try {
        ok = (await reported(ready)) && (await run()).ok;
      } catch (err) {
        this.deps.warn?.(`a new session's ${name} was not set: ${errorText(err)}`);
      }
      if (!ok) unapplied.push(name);
    };
    if (o.model !== undefined) {
      const model = o.model;
      await apply('model', (v) => v.models.some((m) => m.id === model), () => this.applyModel(ref, model));
    }
    if (o.effort !== undefined) {
      const effort = o.effort;
      await apply(
        'effort',
        (v) => v.settings.some((x) => x.id === setting && x.choices.some((c) => c.id === effort)),
        () => this.applySetting(ref, setting, effort),
      );
    }
    return unapplied;
  }

  /**
   * Until the session's attached view reports what `read` looks for (true), or it is no longer held or
   * `startOptionsMs` passed (false).
   */
  private viewReports(ref: PaneRef, read: (view: AgentView) => boolean): Promise<boolean> {
    const until = Date.now() + (this.deps.startOptionsMs ?? START_OPTIONS_MS);
    return new Promise<boolean>((resolve) => {
      const check = (): void => {
        const session = this.held(ref);
        if (!session) return resolve(false);
        if (session.connection && read(session.view)) return resolve(true);
        if (Date.now() >= until) return resolve(false);
        const timer = setTimeout(check, 100);
        timer.unref?.();
      };
      check();
    });
  }

  /**
   * Set the effort the agent id last took (`efforts`) on the session just started again under it (a restore, a
   * restart, a `/cd`): Claude keeps a chosen effort only in the binary that took it, so the new binary would run the
   * model's own level while showing the conversation's model. Not awaited by the start. Sent with the pane's own
   * command once the new view lists that level (bounded by `startOptionsMs`), the value read again when it is sent (a
   * pick made meanwhile is what is recorded then). One that cannot be set leaves the level the harness runs, which
   * the picker names, and the pane says so. Codex too (a resumed thread is not known to keep a level its turns
   * carried); Pi keeps its thinking level in its own session and agy has its own memory (`host/agy/choices.ts`).
   */
  private reapplyEffort(ref: PaneRef, harness: HarnessId): void {
    if (!remembersEffort(harness) || this.efforts.get(ref.agentId) === undefined) return;
    const setting = effortSettingOf(harness);
    const lists = (view: AgentView, effort: string | undefined): boolean =>
      effort !== undefined && view.settings.some((x) => x.id === setting && x.choices.some((c) => c.id === effort));
    void (async () => {
      const ready = await this.viewReports(ref, (view) => lists(view, this.efforts.get(ref.agentId)));
      const effort = this.efforts.get(ref.agentId);
      // The tab closed meanwhile (its record left with it), or the session is not held any more.
      if (effort === undefined || !this.held(ref)) return;
      let error: string | null = ready ? null : 'the session does not offer it';
      if (ready) {
        try {
          const reply = await this.applySetting(ref, setting, effort);
          if (!reply.ok) error = reply.error ?? 'refused';
        } catch (err) {
          error = errorText(err);
        }
      }
      if (error === null) return;
      this.deps.warn?.(`the effort of agent session ${ref.agentId} was not set again: ${error}`);
      this.held(ref)?.host?.session.note('warn', EFFORT_NOT_RESTORED_CODE, effortNotRestoredText(harness, effort));
    })();
  }

  private async startSession(req: StartRequest): Promise<StartOutcome> {
    // Its own tab is starting that harness session again right now: a second process would race it.
    // The presence the session starts on, resolved once: every step below uses it.
    const at = { projectId: req.projectId, hostId: this.hostOf({ projectId: req.projectId, hostId: req.hostId }) };
    const { launchSelection } = req;
    const scoped = launchSelection?.named?.client;
    const namespace = scoped?.namespace;
    if (req.resume && this.memoryAsks(() => this.deps.memory?.restoringSession?.(req.projectId, req.harness, req.resume!, at.hostId, namespace, req.root))) {
      throw new Error('this conversation is being started again in its own tab; use that tab');
    }
    if (req.harness === 'pi' && req.resume !== undefined && !isPiSessionId(req.resume)) throw new Error('not a Pi session id');
    if (req.harness === 'agy' && req.resume !== undefined && !isAgySessionId(req.resume)) throw new Error(NOT_AGY_SESSION);
    if (req.harness === 'grok' && req.resume !== undefined && !isGrokSessionId(req.resume)) throw new Error(NOT_GROK_SESSION);
    await this.checkDirectory(at, req.root);
    return this.oneStart(at, req.harness, req.resume, async () => {
      launchSelection?.revalidate();
      const holder = req.resume ? await this.liveHolder(at, req.harness, req.root, req.resume, scoped) : null;
      launchSelection?.revalidate();
      if (holder) {
        if (holder.agentId === launchSelection?.replaceAgentId) throw new Error('The original agent pane has started again.');
        // Another project's tab runs it: shown there, never started a second time (nor viewed twice on one host).
        // So does a tab on another host record of the same account (`owner` null): one writer, one view.
        if (holder.owner === null) throw new Error(HELD_OTHER_HOST);
        if (holder.owner !== req.projectId) throw new Error(HELD_ELSEWHERE);
        // The conversation goes on in the session that already runs it: nothing is started or stopped.
        this.attach({ ...at, agentId: holder.agentId });
        // The running session keeps its own approval, model and effort: what this start named is told back.
        const named: UnappliedStartOption[] = [
          ...(req.permissions !== undefined ? (['approval'] as const) : []),
          ...(req.model !== undefined ? (['model'] as const) : []),
          ...(req.effort !== undefined ? (['effort'] as const) : []),
        ];
        return { agentId: holder.agentId, unapplied: named, attached: true };
      }
      const agentId = randomUUID();
      // A new session starts at the Preferences default (Auto as shipped). A new Pi session starts at full access
      // (D7): main chooses it, the renderer never names a level. An agy RESUME under this new agent id is not a new
      // session: it starts at Ask, never the Preferences default (which may be Skip permissions), and that is the new
      // agent id's record (`newAgent`).
      // The New agent dialog's approval (checked in `ipc.ts`) takes the default's place for a new session; it never
      // reaches an agy resume or Pi (whose level is the record's: full for a new session).
      // A Claude or Codex RESUME that named no approval is not a new session either: it starts at the level main
      // recorded for that harness session (`resumePermissions`), and at the Preferences default only when main has
      // no record of it. An approval the dialog named is the user's choice and wins.
      const chosen = req.harness === 'pi' ? undefined : req.permissions;
      const own = chosen === undefined && req.resume !== undefined ? this.resumePermissions(at.hostId, req.harness, req.resume, namespace) : null;
      const permissions =
        req.harness === 'agy' && req.resume !== undefined
          ? { agyLevel: AGY_FALLBACK_LEVEL }
          : req.harness === 'grok' && req.resume !== undefined
            ? // A grok resume under this new agent id starts at Ask too, whatever a stored default says.
              { grokLevel: GROK_FALLBACK_LEVEL }
            : (chosen ?? own?.permissions ?? this.defaults(req.harness));
      const { permissions: _p, model, effort, projectId: _project, hostId: _host, launchSelection: _selection, ...launch } = req;
      const ref = { ...at, agentId };
      const rollback = launchSelection?.named?.reserve(ref, { harness: launch.harness, cwd: launch.root, title: launch.title });
      // Told by the new session's first view (a recorded level that was not restored, or a record that was not read).
      if (own?.notice) this.stopNotices.set(this.keyOf(ref), { level: 'warn', code: RESUME_LEVEL_CODE, text: own.notice });
      try {
        await this.launch(ref, { ...launch, permissions, newAgent: true,
          ...(launchSelection ? { revalidateSelection: launchSelection.revalidate } : {}),
          ...(namespace ? { expectedNamespace: namespace } : {}),
        });
      } catch (err) {
        this.stopNotices.delete(this.keyOf(ref));
        await rollback?.();
        throw err;
      }
      this.attach(ref);
      const unapplied =
        model !== undefined || effort !== undefined
          ? await this.applyStartOptions(ref, req.harness, {
              ...(model !== undefined ? { model } : {}),
              ...(effort !== undefined ? { effort } : {}),
            })
          : [];
      return { agentId, unapplied };
    }, namespace);
  }

  /**
   * One start at a time per session id of a harness that refuses nothing when a second process opens a session (Pi,
   * and agy, which lost a turn to a second writer [P]): a second start waits for the first, then finds its broker
   * through `liveHolder` and attaches to it instead of launching. Claude and Codex starts are not held back here.
   */
  private oneStart<T>(at: Presence & { agentId?: string }, harness: HarnessId, sessionId: string | undefined, work: () => Promise<T>, launchNamespace?: string): Promise<T> {
    const namespace = launchNamespace ?? (at.agentId === undefined ? undefined : this.deps.namespaceOf?.(this.pin({ ...at, agentId: at.agentId })));
    if ((!namespace && !refusesNothing(harness)) || !sessionId) return work();
    // Per host: two projects on one host must not open one session at once either.
    const k = namespace === undefined ? `${key(this.hostOf(at), sessionId)} ${harness}` : JSON.stringify([namespace, harness, sessionId]);
    const prev = this.piStarts.get(k) ?? Promise.resolve();
    const run = prev.then(work, work);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.piStarts.set(k, tail);
    void tail.then(() => {
      if (this.piStarts.get(k) === tail) this.piStarts.delete(k);
    });
    return run;
  }

  /**
   * A resume of a harness session a live session of this profile already runs: that session's agent id, else null.
   *
   * One writer per harness session, for both harnesses: an earlier session's broker keeps running after its view
   * detaches (closing the pane is a detach, not a stop), so a resume from the picker can name a session that still
   * runs. Codex lets one app-server write a thread (a second resume is refused, "already has an active writer");
   * Claude refuses nothing, so a second process would append to the same transcript as the first, interleaved.
   *
   * Live is what the rest of the manager uses: the broker process is there (`live`) and its binary has not ended
   * (`exited`, as `viewEnded` reads it). The OLDEST match wins: the helper lists oldest first, and a later broker
   * of the same session is one whose own resume was refused (Codex records the thread id at once) or a second
   * process started before this lookup existed, so the oldest is the one that holds the session or, if its holder
   * has gone, resumes it again on attach. A helper that cannot be asked starts a new session as before.
   *
   * Per HOST: the helper lists every session of this profile on the host, whichever project's tab it is, and the
   * project a broker stores is only where it was started (a moved or imported window keeps it). So any project's
   * broker is a holder; `owner` says whose tab it is (its window record, else that origin).
   *
   * WHATEVER ITS ROOT, for Claude and Codex: the harness session id is the one writer's identity, and a `/cd` moves a
   * session's broker to another directory (or, when its restart failed, leaves the broker's root behind the binary),
   * so a resume naming the session's earlier directory still reaches its holder. agy keeps its own fail-closed rule
   * (`agyStartDecision`: a holder in another directory refuses); Pi, which has no `/cd`, still matches by root.
   */
  private async liveHolder(
    at: Presence,
    harness: HarnessId,
    root: string,
    resume: string,
    scoped?: BrokerClient,
  ): Promise<{ agentId: string; owner: string | null } | null> {
    let listed: BrokerListing[];
    try {
      listed = await (scoped ?? this.clientOf(at)).list();
    } catch (err) {
      if (scoped) throw err;
      // agy: the listing is the only guard against a second writer, which loses a turn silently (decision U4). No
      // listing refuses the start, retryable; Claude, Codex and Pi start as before.
      if (harness === 'agy') return this.agyHolder(at, err instanceof Error ? err : new Error(errorText(err)), root, resume);
      // grok: the same fail-closed rule (`grokStartDecision`).
      if (harness === 'grok') return this.grokHolder(at, err instanceof Error ? err : new Error(errorText(err)), root, resume);
      return null;
    }
    if (harness === 'agy') return this.agyHolder(at, listed, root, resume);
    if (harness === 'grok') return this.grokHolder(at, listed, root, resume, scoped);
    const found = listed.find(
      (b) =>
        b.harness === harness &&
        // Pi keeps a session under its directory: the same id in another directory is another (new, empty) session.
        (harness !== 'pi' || b.root === root) &&
        b.sessionId === resume &&
        b.live &&
        !b.exited &&
        BROKER_ID_RE.test(b.id),
    );
    return found ? { agentId: found.id, owner: this.ownerOf(found, this.hostOf(at)) } : null;
  }

  /** {@link liveHolder} for agy: P2's fail-closed decision over the host's listing (or the error that it could not be read). */
  private agyHolder(at: Presence, listed: BrokerListing[] | Error, root: string, resume: string): { agentId: string; owner: string | null } | null {
    const decision = agyStartDecision(listed, { root, sessionId: resume });
    if (decision.kind === 'refuse') throw new Error(decision.message);
    if (decision.kind === 'launch' || listed instanceof Error) return null;
    const found = listed.find((b) => b.id === decision.id);
    if (!found || !BROKER_ID_RE.test(found.id)) throw new Error('the Antigravity session that holds this conversation has an id the cockpit does not accept');
    return { agentId: found.id, owner: this.ownerOf(found, this.hostOf(at)) };
  }

  /**
   * {@link liveHolder} for grok, a session id the renderer named (an earlier-session pick): the one-writer decision
   * with grok's own list of the directory read (`picked`), so an id grok does not list there (a subagent's child
   * session, another directory's session, an id grok would silently start anew) is refused, never launched.
   */
  private async grokHolder(at: Presence, listed: BrokerListing[] | Error, root: string, resume: string, client?: BrokerClient): Promise<{ agentId: string; owner: string | null } | null> {
    const decision = await this.grokDecision(at, listed, root, resume, { picked: true, client });
    if (decision.kind === 'launch' || listed instanceof Error) return null;
    const found = listed.find((b) => b.id === decision.id);
    if (!found || !BROKER_ID_RE.test(found.id)) throw new Error('the grok session that holds this conversation has an id the cockpit does not accept');
    return { agentId: found.id, owner: this.ownerOf(found, this.hostOf(at)) };
  }

  /**
   * What a grok start, restart or restore of the session `sessionId` does: launch, or attach to the broker that
   * holds it (`grokStartDecision`, per HOST). Thrown, with nothing started: no listing; a terminal pane that holds
   * the session (`deps.grokTerminals`, any project; unreadable refuses too); a holder in another directory; a
   * subagent's child session whose parent does not run here; and, for a `picked` id, one grok's own list for the
   * directory does not hold (or a list that cannot be read). grok's list is asked only when no broker holds the
   * session, and only in a directory the caller has consent for (it starts grok there for a moment).
   */
  private async grokDecision(
    at: Presence,
    listing: readonly BrokerListing[] | Error,
    root: string,
    sessionId: string,
    opts: { picked: boolean; client?: BrokerClient },
  ): Promise<{ kind: 'attach'; id: string } | { kind: 'launch' }> {
    const host = this.hostOf(at);
    const client = opts.client;
    const namespace = client?.profileBound ? client.namespace : undefined;
    // The child sessions the host's attached grok views named, each with the broker that holds its parent.
    const children = new Map<string, string>();
    for (const s of this.sessions.values()) {
      if (s.hostId !== host || s.launchNamespace !== namespace || s.harness !== 'grok' || !s.children) continue;
      for (const child of s.children()) children.set(child, s.agentId);
    }
    const settle = (d: ReturnType<typeof grokStartDecision>): { kind: 'attach'; id: string } | { kind: 'launch' } => {
      if (d.kind === 'refuse') throw new Error(d.message);
      return d;
    };
    const first = settle(grokStartDecision(listing, { root, sessionId, children }));
    if (first.kind === 'attach') return first;
    // No broker holds it: a terminal pane may (the other half of the one-writer rule).
    // The terminal registry describes ordinary homes. Named profiles are native-only.
    if (namespace === undefined && this.deps.grokTerminals) {
      let panes: Array<{ harness: string; sessionId: string }>;
      try {
        panes = await this.deps.grokTerminals(at.projectId, host);
      } catch (err) {
        // With why: some causes (a daemon that keeps no specs, panes from before it did) do not pass by trying again.
        const why = errorText(err);
        throw new Error(why ? `${GROK_TERMINALS_UNREADABLE} (${why})` : GROK_TERMINALS_UNREADABLE);
      }
      if (panes.some((t) => t.harness === 'grok' && t.sessionId === sessionId)) throw new Error(GROK_IN_TERMINAL);
    }
    if (!opts.picked) return first;
    let ids: Set<string>;
    try {
      ids = new Set((await (client ?? this.clientOf(at)).threads('grok', root)).map((x) => x.id));
    } catch {
      throw new Error(GROK_SESSIONS_UNREADABLE);
    }
    return settle(grokStartDecision(listing, { root, sessionId, children, listed: ids }));
  }

  /** The project's sessions in the helper (live, or whose binary ended), oldest first: one tab each. */
  async list(projectId: string, hostId?: string): Promise<AgentHostInfo[]> {
    return (await this.listed(projectId, undefined, hostId)).map(({ live: _live, exited: _exited, ...host }) => host);
  }

  /**
   * {@link list}, with whether each broker is there and whether its harness has ended. `listing` is the helper's
   * answer to use (default: a listing of its own, through the project's client); a restore pass passes one it may
   * share with the other projects of the host (`SharedListing`). Either way only this project's sessions are kept:
   * those whose window record is the project's, and those with no record that the project started (their origin).
   */
  async listed(
    projectId: string,
    listing?: () => Promise<BrokerListing[]>,
    hostId?: string,
  ): Promise<ListedSession[]> {
    const at = { projectId, hostId: this.hostOf({ projectId, hostId }) };
    const [ordinary, named] = await Promise.all([
      listing ? listing() : this.clientOf(at).list(),
      this.deps.namedListings?.(projectId, at.hostId).catch((err: unknown) => {
        this.deps.warn?.(`named agent sessions not listed: ${errorText(err)}`);
        return [];
      }) ?? [],
    ]);
    return [...ordinary, ...named]
      .filter((b) => isHarness(b.harness) && this.belongs(b, at))
      .map((b) => ({
        agentId: b.id,
        harness: b.harness as HarnessId,
        // A session whose binary moved (`/cd`) and was not restarted there yet is where its binary is, not where its
        // broker was started: what lists, restores and reports it (`restore.ts`, `muxPanes.ts`) never moves it back.
        root: this.movedRoot(key(at.hostId, b.id)) ?? b.root,
        title: b.title || null,
        startedAt: Date.parse(b.startedAt) || null,
        sessionId: resumable(b.sessionId) ? b.sessionId : null,
        live: b.live === true,
        exited: b.exited === true,
      }));
  }

  /**
   * The harness status config from the project's host (its helper reads the file; this parses it). A host with no
   * file, a helper too old to know the command, or an unreachable one all answer "no config": the bar shows no limits.
   */
  async harnessStatus(projectId: string, hostId?: string): Promise<ParsedHarnessStatus> {
    try {
      const r = await this.clientOf({ projectId, hostId }).harnessConfig();
      return r.found ? parseHarnessStatus(r.text) : { config: null, notices: [] };
    } catch {
      return { config: null, notices: [] };
    }
  }

  /**
   * The earlier sessions of a directory, read by the project's helper (a read only): a remote project's host, and Pi's
   * session files on either side (Pi has no listing command of its own). `archived`: only the archived ones.
   */
  async hostSessions(projectId: string, harness: HarnessId, cwd: string, opts?: { archived?: boolean }, hostId?: string): Promise<AgentSessionInfo[]> {
    return this.clientOf({ projectId, hostId }).threads(harness, cwd, opts);
  }

  /** Archive, unarchive or delete an earlier session of a directory through the project's helper. */
  async hostSessionAction(
    projectId: string,
    req: { harness: HarnessId; cwd: string; sessionId: string; action: AgentSessionAction; archived: boolean },
    hostId?: string,
  ): Promise<void> {
    await this.clientOf({ projectId, hostId }).threadAction(req.harness, req.cwd, req.sessionId, req.action, req.archived);
  }

  /** Flag the sessions this profile's helper runs. */
  async markCockpit(projectId: string, harness: HarnessId, sessions: AgentSessionInfo[], hostId?: string): Promise<AgentSessionInfo[]> {
    let listed: BrokerListing[] = [];
    try {
      listed = await this.clientOf({ projectId, hostId }).list();
    } catch {
      /* no helper: nothing is flagged */
    }
    const own = new Set(listed.filter((b) => b.harness === harness).map((b) => b.sessionId));
    return sessions.map((s) => (own.has(s.id) ? { ...s, fromCockpit: true } : s));
  }

  /** Attach to the session, unless already attached or attaching. */
  attach(ref: PaneRef): void {
    if (!BROKER_ID_RE.test(ref.agentId)) throw new Error('invalid agentId');
    const hostId = this.hostOf(ref);
    const k = key(hostId, ref.agentId);
    const cur = this.sessions.get(k);
    if (cur && cur.projectId !== ref.projectId) throw new Error('this agent session belongs to another project');
    if (cur && (cur.connection || cur.looping)) return;
    // Being stopped and started again: the relaunch attaches when its start settled (see `relaunching`).
    if (!cur && this.relaunching.has(k)) return;
    if (cur) this.detach(ref);
    const session: Session = {
      key: k,
      projectId: ref.projectId,
      agentId: ref.agentId,
      hostId,
      link: 'connecting',
      linkDetail: null,
      harness: null,
      root: '',
      view: cur ? cur.view : emptyAgentView(),
      connection: null,
      host: null,
      seen: cur ? cur.seen : 0,
      quickEnds: 0,
      openedAt: 0,
      looping: false,
      again: false,
      replies: new Map(),
      attention: null,
      toldUp: null,
      restoring: false,
    };
    this.sessions.set(k, session);
    this.publish(session);
    void this.connectLoop(session);
  }

  /** `images`: checked by the caller (main's image module); their bytes go to the session only. */
  send(ref: PaneRef, text: string, images?: AgentImage[]): Promise<AgentReply> {
    return this.issue(ref, images?.length ? { op: 'send', text, images } : { op: 'send', text });
  }

  /** Take back a queued message that has not been sent; the reply carries its full text. */
  cancelQueued(ref: PaneRef, queueId: string): Promise<AgentReply> {
    return this.issue(ref, { op: 'queue-cancel', queueId });
  }

  /** Send a queued message next, interrupting the running turn. */
  sendQueuedNow(ref: PaneRef, queueId: string): Promise<AgentReply> {
    return this.issue(ref, { op: 'queue-send-now', queueId });
  }

  /** Add every queued message that can go together to the running turn as one message; the reply's `sent` counts them. */
  sendAllQueuedNow(ref: PaneRef): Promise<AgentReply> {
    return this.issue(ref, { op: 'queue-send-all-now' });
  }

  interrupt(ref: PaneRef): Promise<AgentReply> {
    return this.issue(ref, { op: 'interrupt' });
  }

  /** The user's model pick: refused while main stops and starts the session (`assertNoRelaunch`). */
  async setModel(ref: PaneRef, model: string): Promise<AgentReply> {
    this.assertNoRelaunch(ref);
    return this.inFlight(ref, this.applyModel(ref, model));
  }

  /** A model change main makes itself (a start's options), or the user's once `setModel` let it through. */
  private async applyModel(ref: PaneRef, model: string): Promise<AgentReply> {
    const reply = await this.issue(ref, { op: 'model', model });
    if (reply.ok) this.keepEffortFor(ref);
    return reply;
  }

  /**
   * After a model change the session took: keep the recorded effort only while the session still holds it. Both
   * adapters drop a chosen effort exactly when the new model does not offer it (Claude's and Codex's `setModel`), and
   * neither tells the chosen value apart from what it shows, so the same rule is applied to what the view now lists:
   * the adapter publishes the new model's settings before it answers, and the host delivers that event before the
   * reply. A dropped level leaves the record (the user picks one again), so a later start of the agent id neither
   * sets it again silently nor tells that it could not.
   */
  private keepEffortFor(ref: PaneRef): void {
    const session = this.held(ref);
    const recorded = this.efforts.get(ref.agentId);
    if (!session?.harness || !remembersEffort(session.harness) || recorded === undefined) return;
    const setting = effortSettingOf(session.harness);
    const offered = session.view.settings.some((x) => x.id === setting && x.choices.some((c) => c.id === recorded));
    if (!offered) this.efforts.delete(ref.agentId);
  }

  rename(ref: PaneRef, name: string): Promise<AgentReply> {
    return this.issue(ref, { op: 'rename', name });
  }

  /**
   * Compact the conversation now (refused while a turn runs); `instructions` only where the session reports
   * `compactInstructions`, refused otherwise (never dropped, so a summary is never written without them).
   */
  async compact(ref: PaneRef, instructions?: string): Promise<AgentReply> {
    if (instructions && this.of(ref).view.session?.capabilities.compactInstructions !== true) {
      return { ok: false, error: 'This session compacts without instructions' };
    }
    return this.issue(ref, instructions ? { op: 'compact', instructions } : { op: 'compact' });
  }

  /** Read the next older rows of the history shown (`capabilities.earlierHistory`). */
  earlierHistory(ref: PaneRef): Promise<AgentReply> {
    return this.issue(ref, { op: 'earlier-history' });
  }

  /** A rewind's dry run or apply (`rewind.ts` checks and confirms first; nothing else sends it). */
  async rewind(ref: PaneRef, point: string, mode: 'preview' | 'apply', expect?: AgentRewindPreview): Promise<AgentReply> {
    if (mode === 'apply' && !expect) throw new Error('A rewind apply names what the user confirmed; nothing was rewound');
    if (mode !== 'apply' || !expect) return this.issue(ref, { op: 'rewind', point, mode: 'preview' });
    const r = await this.issue(ref, { op: 'rewind', point, mode, expect }, this.deps.rewindApplyTimeoutMs ?? REWIND_APPLY_TIMEOUT_MS);
    // Sent, and no answer: the host may have done it.
    return !r.ok && (r.error === NO_ANSWER || r.error === CONNECTION_CLOSED) ? { ok: false, error: REWIND_UNANSWERED } : r;
  }

  /** The attached view that will produce the preview must also receive the confirmed rewind. */
  pinRewindConnection(ref: PaneRef): () => void {
    const at = this.pin(ref);
    const connection = this.of(at).connection;
    if (!connection) throw new Error('The session is not attached; nothing was rewound');
    return () => {
      const session = this.held(at);
      if (session?.connection !== connection || session.link !== 'attached') {
        throw new Error('The session reconnected while the rewind was open; nothing was rewound');
      }
    };
  }

  /**
   * Who else holds the harness session (`rewind.ts`): live brokers the project's helper lists for another agent id
   * (any project on that host), and views main holds of it this run under another key. Rejects when the helper
   * cannot be asked.
   */
  async otherHolders(ref: PaneRef, harness: HarnessId, sessionId: string): Promise<number> {
    const at = this.pin(ref);
    const client = this.clientOf(at);
    const namespace = client.profileBound ? client.namespace : undefined;
    const listed = await client.list();
    const brokers = listed.filter((b) => b.harness === harness && b.sessionId === sessionId && b.live && !b.exited && b.id !== ref.agentId);
    const own = this.keyOf(at);
    const views = [...this.sessions.values()].filter((s) =>
      s.key !== own && s.harness === harness && s.view.session?.sessionId === sessionId &&
      s.launchNamespace === namespace && (namespace === undefined || s.hostId === at.hostId),
    );
    return brokers.length + views.length;
  }

  /** Set, clear, read or resume the thread's goal; the reply's note says what it is now. */
  goal(ref: PaneRef, action: AgentGoalAction, objective?: string): Promise<AgentReply> {
    return this.issue(ref, action === 'set' ? { op: 'goal', action, objective: objective ?? '' } : { op: 'goal', action });
  }

  /**
   * The user's setting pick: refused while main stops and starts the session (a restart, `/cd`, a level change): the
   * old process would take it and the new one start without it, or with an older value over it.
   */
  async setSetting(ref: PaneRef, setting: string, value: string): Promise<AgentReply> {
    this.assertNoRelaunch(ref);
    return this.inFlight(ref, this.applySetting(ref, setting, value));
  }

  private assertNoRelaunch(ref: PaneRef): void {
    if (this.starting.has(this.keyOf(ref))) throw new Error(SETTING_WHILE_RESTARTING);
  }

  /** Track a change until it is answered (`changesInFlight`). */
  private inFlight<T>(ref: PaneRef, change: Promise<T>): Promise<T> {
    const k = this.keyOf(ref);
    const set = this.changesInFlight.get(k) ?? new Set<Promise<unknown>>();
    this.changesInFlight.set(k, set);
    set.add(change);
    const done = (): void => {
      set.delete(change);
      if (set.size === 0 && this.changesInFlight.get(k) === set) this.changesInFlight.delete(k);
    };
    change.then(done, done);
    return change;
  }

  /** Until every change sent to the session before now is answered (whatever the answer). */
  private async changesSettled(ref: PaneRef): Promise<void> {
    const set = this.changesInFlight.get(this.keyOf(ref));
    if (set && set.size > 0) await Promise.allSettled([...set]);
  }

  /** A setting change main makes itself (a start's options, an effort set again), or the user's once let through. */
  private async applySetting(ref: PaneRef, setting: string, value: string): Promise<AgentReply> {
    const reply = await this.issue(ref, { op: 'setting', setting, value });
    // A permission change the session took (main's confirm and consent gate ran before this) is
    // what a later reattach resumes with.
    const session = this.held(ref);
    // An effort the session took is what a later start of the agent id sets again (`reapplyEffort`).
    if (reply.ok && session?.harness && remembersEffort(session.harness) && setting === effortSettingOf(session.harness)) {
      this.efforts.set(ref.agentId, value);
    }
    if (reply.ok && session?.harness && PERMISSION_SETTING_IDS.includes(setting)) {
      // agy: the record is the level the user picked (an adopted stricter mode never replaces it).
      const base =
        session.harness === 'agy' || session.harness === 'grok'
          ? {}
          : (viewPermissions(session.view, session.harness) ?? recordOf(session.harness, this.record.get(ref.agentId)) ?? this.defaults(session.harness));
      const next = parseStartPermissions({
        ...base,
        ...(setting === PERMISSION_SETTING.claude ? { permissionMode: value } : {}),
        // A Codex preset (or the current custom value) sets all three at once.
        ...(setting === PERMISSION_SETTING.codex ? (codexPermissionsOfChoice(value) ?? {}) : {}),
        ...(setting === PERMISSION_SETTING.agy && session.harness === 'agy' ? { agyLevel: value } : {}),
        ...(setting === PERMISSION_SETTING.grok && session.harness === 'grok' ? { grokLevel: value } : {}),
      });
      if (next && recordOf(session.harness, next)) this.record.set(ref.agentId, next);
    }
    return reply;
  }

  /**
   * Change a Pi session's tool level: a restart of Pi on the same session, because tools are launch arguments
   * (proposal "Tool access"). Only while nothing is under way that the stop would cut (`assertRestartable`, before
   * consent and again right before the stop). In order: (1) the directory is checked again
   * (`authorize`: consent); (2) the session is ended and main waits until the helper lists it gone; (3) the record is
   * written; (4) Pi is started under the same agent id with the same session id and the new level. Whatever fails
   * after (2) leaves the session ended, and its next start uses the record, so the process and the record never
   * disagree.
   */
  async setToolAccess(
    ref: PaneRef,
    value: string,
    authorize?: (harness: HarnessId, root: string) => Promise<string>,
  ): Promise<AgentReply> {
    if (!isPiToolAccess(value)) throw new Error('not a Pi tool level');
    const session = this.of(ref);
    if (session.harness !== 'pi') throw new Error('only a Pi session has a tool level');
    const shownTools = session.view.settings.find((s) => s.id === PERMISSION_SETTING.pi)?.current ?? '';
    this.assertRestartable(ref, PERMISSION_SETTING.pi, shownTools, value);
    const sessionId = session.view.session?.sessionId;
    if (!isPiSessionId(sessionId)) throw new Error('this Pi session has no session id yet');
    const known = session.root;
    const talked = conversed(session.view);
    await this.exclusive(ref, () =>
      this.oneStart(ref, 'pi', sessionId, async () => {
        await this.changesSettled(ref);
        const root = authorize ? await authorize('pi', known) : known;
        await this.relaunchAt(
          ref,
          'pi',
          root,
          { permissions: { toolAccess: value }, resume: sessionId, ...(talked ? { conversed: true } : {}) },
          {
            // A turn or a request may have begun during the awaits: checked again right before the stop.
            beforeKill: () => this.assertRestartable(ref, PERMISSION_SETTING.pi, shownTools, value),
            beforeStart: () => this.record.set(ref.agentId, { toolAccess: value }),
          },
        );
      }),
    );
    return { ok: true };
  }

  /**
   * Change an agy session's level. Plan, Ask and Accept edits are agy's own modes, applied at once by the adapter
   * (`session/set_mode`). Skip permissions is the launch flag `--dangerously-skip-permissions`, so entering it, and any
   * change while agy runs with it, is a restart of agy on the same session, Pi's `setToolAccess` sequence: only while
   * nothing is under way that the stop would cut (`assertRestartable`, before consent and again right before the stop);
   * (1) the directory is checked again (`authorize`: consent); (2) the broker is stopped (the helper cancels an
   * open prompt first) and main waits until the helper no longer lists it; (3) the record is written; (4) agy is
   * started under the same agent id naming the same session id, with `allowBypass` set or cleared; the adapter then
   * loads the session and sets the mode (`default` under the flag). Whatever fails after (2) leaves the session ended
   * and the record and the next start in agreement. The dangerous value's `confirmed: true` and consent are checked
   * by the IPC layer before this (`agent:set-setting`).
   */
  async setAgyLevel(ref: PaneRef, value: string, authorize?: (harness: HarnessId, root: string) => Promise<string>): Promise<AgentReply> {
    if (!isAgyLevel(value)) throw new Error('not an Antigravity level');
    const session = this.of(ref);
    if (session.harness !== 'agy') throw new Error('only an Antigravity session has this level');
    const shown = session.view.settings.find((s) => s.id === PERMISSION_SETTING.agy);
    const fromSkip = shown?.current === 'skip-permissions';
    if (value !== 'skip-permissions' && !fromSkip) return this.setSetting(ref, PERMISSION_SETTING.agy, value);
    if (value === shown?.current) return { ok: true };
    // Leaving Skip permissions: only a mode the pane may offer, and (below) one this session offers.
    if (value !== 'skip-permissions' && !(AGY_OFFERED_MODES as readonly string[]).includes(value)) throw new Error('that level is not on offer');
    if (value !== 'skip-permissions' && shown && !shown.choices.some((c) => c.id === value)) throw new Error('that level is not on offer for this session');
    const from = shown?.current ?? '';
    this.assertRestartable(ref, PERMISSION_SETTING.agy, from, value);
    const sessionId = session.view.session?.sessionId;
    if (!isAgySessionId(sessionId)) throw new Error('this Antigravity session has no session id yet');
    const known = session.root;
    const level: AgyLevel = value;
    await this.exclusive(ref, () =>
      this.oneStart(ref, 'agy', sessionId, async () => {
        await this.changesSettled(ref);
        const root = authorize ? await authorize('agy', known) : known;
        await this.relaunchAt(
          ref,
          'agy',
          root,
          { permissions: { agyLevel: level }, resume: sessionId, conversed: true },
          {
            // A turn or a request may have begun during the awaits: checked again right before the stop.
            beforeKill: () => this.assertRestartable(ref, PERMISSION_SETTING.agy, from, value),
            beforeStart: () => this.record.set(ref.agentId, { agyLevel: level }),
          },
        );
      }),
    );
    return { ok: true };
  }

  /**
   * Move a session to another directory (`/cd`; docs/design/agent-pane-controls.md "Change directory"): the harness is
   * restarted there under the same agent id, resuming the same conversation, so the broker and the tab memory name the
   * new directory (the single-writer lookup, `liveHolder`, goes by harness and session id whatever the root). Only
   * while the session is idle with nothing waiting or queued. In order: (1) `authorize` resolves `target` on the
   * session's host and checks its consent for the harness (a refusal changes nothing); (2) what can fail without
   * changing anything (the directory, the Codex trust decision, the helper); (3) a harness that keeps its session
   * record by directory moves it there while it runs (`relocate`: Claude's `set_cwd`, which refuses on its own terms
   * and changes nothing then); (4) the broker is stopped and main waits until the helper lists it gone; (5) it is
   * started in the new directory resuming the session.
   *
   * From a confirmed (3) on, the move is owed its restart (`relocations`): the tab memory and the listing name the new
   * directory, a failed stop is tried again (`CD_STOP_ATTEMPTS`) and then reported (`cdNotRestarted`), and the same
   * `/cd` again goes through the host's latch to finish it. A move that got no answer (the reply timed out or the
   * view's connection closed) is an UNKNOWN outcome (`cdUnanswered`), never a refusal: asking again is safe (the binary
   * answers `changed: false` where it already is). With a move owed, nothing is "already" there: every `/cd` asks
   * the harness. A harness without (3) (Codex) is checked idle again after the awaits, right before the stop.
   * Resolves with the directory, `changed` false when it is the one in use.
   */
  async changeDirectory(
    ref: PaneRef,
    target: string,
    authorize: (harness: HarnessId, root: string) => Promise<string>,
  ): Promise<{ root: string; changed: boolean }> {
    const session = this.of(ref);
    const harness = session.harness;
    const how = session.view.session?.capabilities.changeDirectory;
    if (!harness || !how) throw new Error('This session cannot move to another directory');
    if (this.isRestoring(ref)) throw new Error('this agent session is being started again');
    if (!this.idleNow(ref)) throw new Error(CD_NOT_IDLE);
    // A fork with no turn of its own is forked again from its source on a restart: in the source's directory.
    if (this.forks.has(session.key) && !this.talked(session)) {
      throw new Error('This fork has had no turn of its own yet: send it a message first, then move it');
    }
    const from = session.root;
    const sessionId = session.view.session?.sessionId;
    const ran = resumesWithoutTurn(harness) || this.talked(session) || this.recalledConversed(session);
    const resume = ran && sessionId && resumable(sessionId) ? sessionId : undefined;
    const k = session.key;
    return this.exclusive(ref, () =>
      this.oneStart(ref, harness, resume, async () => {
        await this.changesSettled(ref);
        const root = await authorize(harness, target);
        if (root === from && !this.relocations.has(k)) return { root, changed: false };
        const moved = (): void => this.remember(() => this.deps.memory?.moved?.(ref, root));
        const relocates = how === 'relocate' && resume !== undefined;
        await this.relaunchAt(
          ref,
          harness,
          root,
          // What the session runs with when it is stopped: read after the stop, never before the awaits.
          () => {
            const { permissions, strict } = this.restorePermissions(this.held(ref) ?? session, harness);
            return { permissions, ...(strict ? { strictFallback: true } : {}), ...(resume ? { resume, conversed: true } : {}) };
          },
          {
            beforeStop: async () => {
              if (!relocates) return;
              const reply = await this.issue(ref, { op: 'cd', path: root }, this.deps.cdReplyTimeoutMs ?? CD_REPLY_TIMEOUT_MS);
              if (!reply.ok && (reply.error === NO_ANSWER || reply.error === CONNECTION_CLOSED)) {
                // Sent, no answer: the binary may have moved. A confirmed earlier move stays what the session is owed.
                if (!this.relocations.get(k)?.confirmed) this.relocations.set(k, { root, confirmed: false });
                throw new Error(cdUnanswered(harness, root));
              }
              if (!reply.ok) throw new Error(reply.error ?? 'the session did not move');
              // The conversation is in the new directory now, whatever happens to the restart.
              this.relocations.set(k, { root, confirmed: true });
              moved();
            },
            // The host's move latch keeps a relocated session idle; any other is looked at again after the awaits.
            ...(relocates ? { stopAttempts: CD_STOP_ATTEMPTS } : { beforeKill: () => this.assertIdle(ref) }),
            stopFailed: (err) => (relocates ? new Error(cdNotRestarted(harness, root, errorText(err))) : err),
            beforeStart: () => {
              moved();
              this.stopNotices.set(k, { level: 'info', code: CD_NOTICE_CODE, text: movedText(harness, root, resume !== undefined) });
            },
          },
        ).catch((err: unknown) => {
          // A start that failed tells nothing: the tab shows it ended, with its restart (in the new directory).
          this.stopNotices.delete(k);
          throw err;
        });
        this.reapplyEffort(ref, harness);
        return { root, changed: true };
      }),
    );
  }

  /**
   * A typed `/restart` (docs/design/agent-pane-controls.md "Restart in place"): the running harness is stopped and
   * started again in the same tab, under the same agent id, in the same directory, resuming the same conversation, so
   * a new config, MCP server, plugin or binary takes effect. Nothing is sent to the harness. The steps of a `/cd` to
   * the directory the session is in, by the rule of a restarting setting change (`restartBlocker`: refused while a
   * restore, a request, the view's own start, a turn, background work or a queue would be cut, before consent and
   * again right before the stop). In order: (1) `authorize` checks the directory's consent for the harness again (a
   * refusal changes nothing); (2) what can fail without changing anything (the directory, the Codex trust decision,
   * the helper, another writer of an agy or grok session); (3) the broker is stopped and main waits until the helper
   * lists it gone (one writer); (4) it is started again with the session's own permissions (`restorePermissions`),
   * resuming the session when it has a conversation (else a new session in the same tab; a fork with no turn of its
   * own is forked again from its source, as Restart does), and the effort it took is set again (`reapplyEffort`).
   * Whatever fails after (3) leaves the tab ended with its Restart. Resolves with whether it resumed a conversation.
   */
  async reload(ref: PaneRef, authorize: (harness: HarnessId, root: string) => Promise<string>): Promise<{ resumed: boolean }> {
    const session = this.of(ref);
    const harness = session.harness;
    if (!harness) throw new Error('this agent session is not attached');
    this.assertReloadable(ref, harness);
    const k = session.key;
    const sessionId = session.view.session?.sessionId;
    const ran = resumesWithoutTurn(harness) || this.talked(session) || this.recalledConversed(session);
    const resume = ran && sessionId && resumable(sessionId) ? sessionId : undefined;
    const forked = this.forks.get(k);
    // A fork with no turn of its own has no transcript yet: it is forked again from its source (as Restart does).
    const refork = !ran && forked ? forked.source : undefined;
    // A `/cd` whose move the binary confirmed and whose restart is owed: the conversation is in the new directory.
    const known = this.movedRoot(k) || session.root;
    return this.exclusive(ref, () =>
      this.oneStart(ref, harness, resume, async () => {
        // A change sent before the restart was asked for is answered first; later ones are refused (`setSetting`).
        await this.changesSettled(ref);
        const root = await authorize(harness, known);
        if (refork && forked) this.checkRefork(forked, await this.clientOf(ref).list());
        // agy and grok refuse nothing: another tab's broker (or, for grok, a terminal tab) on the session is a second writer.
        if (harness === 'agy' && resume) await this.refuseAgyHeldElsewhere(ref, root, resume);
        if (harness === 'grok' && resume) await this.refuseGrokHeldElsewhere(ref, root, resume);
        const notice = { level: 'info' as const, code: RESTART_NOTICE_CODE, text: restartedText(harness, resume !== undefined) };
        await this.relaunchAt(
          ref,
          harness,
          root,
          // What the session runs with when it is stopped: read after the stop, never before the awaits.
          () => {
            const { permissions, strict } = this.restorePermissions(this.held(ref) ?? session, harness);
            return {
              permissions,
              ...(strict ? { strictFallback: true } : {}),
              ...(resume ? { resume, conversed: true } : {}),
              ...(refork ? { fork: refork } : {}),
            };
          },
          {
            // A turn, a request or a queued message may have begun during the awaits: checked again right before the stop.
            beforeKill: () => this.assertReloadable(ref, harness),
            // A notice the stop left (agy or grok killed) says more: it is the one the new view tells.
            beforeStart: () => {
              if (!this.stopNotices.has(k)) this.stopNotices.set(k, notice);
            },
          },
        ).catch((err: unknown) => {
          // A start that failed tells nothing of a restart: the tab shows it ended, with its Restart.
          if (this.stopNotices.get(k) === notice) this.stopNotices.delete(k);
          throw err;
        });
        if (refork && forked) forked.started = false;
        this.reapplyEffort(ref, harness);
        return { resumed: resume !== undefined };
      }),
    );
  }

  /** A typed `/restart` is refused, with why, while anything is under way that the stop would cut (`restartBlocker`). */
  private assertReloadable(ref: PaneRef, harness: HarnessId): void {
    const s = this.held(ref);
    const blocker = s ? restartBlocker(s.view, s.link, this.isRestoring(ref)) : 'not-attached';
    if (blocker) throw new Error(restartCommandBlockedText(HARNESS_LABELS[harness], blocker));
  }

  /** The session is attached and idle, with nothing waiting or queued: what a `/cd` needs, before and right before the stop. */
  private idleNow(ref: PaneRef): boolean {
    const s = this.held(ref);
    return !!s && s.link === 'attached' && s.view.state === 'idle' && s.view.pending.length === 0 && (s.view.queue ?? []).length === 0;
  }

  /**
   * Refuse a change that restarts the harness (agy's Skip permissions, Pi's tools) while anything is under way that the
   * stop would cut: a restore, no attached view, an ended session, a pending request, the view's own start, a turn
   * (or one the harness holds for a change in flight) or a queue. The words say what blocks it and what to do; the
   * pane disables the choice by the same rule (`restartGate.ts`).
   */
  private assertRestartable(ref: PaneRef, settingId: string, current: string, value: string): void {
    const s = this.held(ref);
    const blocker = s ? restartBlocker(s.view, s.link, this.isRestoring(ref)) : 'not-attached';
    if (blocker) throw new Error(restartBlockedText(settingId, current, value, blocker));
  }

  private assertIdle(ref: PaneRef): void {
    if (!this.idleNow(ref)) throw new Error(CD_NOT_IDLE);
  }

  /** The directory a `/cd` confirmed moved this session's binary to, while its restart there is owed. */
  private movedRoot(k: string): string | null {
    const r = this.relocations.get(k);
    return r?.confirmed ? r.root : null;
  }

  /**
   * Stop an idle session and start it again under the same agent id in `root` (already authorized): a Pi tool level,
   * agy's Skip permissions, a `/cd`. What can fail without changing anything comes first (the directory, the Codex
   * trust decision, the helper, `beforeStop`); then the broker is stopped (`beforeKill` runs after the last await
   * before the stop; a failed stop is tried `stopAttempts` times, then reported as `stopFailed` makes it) and main
   * waits until the helper lists it gone, `beforeStart` runs (the record a level change writes), and the session is
   * launched. Whatever fails after the stop leaves the session ended; the tab is attached again either way (running
   * again, or not running with its restart).
   */
  private async relaunchAt(
    ref: PaneRef,
    harness: HarnessId,
    root: string,
    /** The start's options, or how to read them at the stop (what the session runs with then). */
    o: Omit<LaunchOptions, 'harness' | 'root' | 'title'> | (() => Omit<LaunchOptions, 'harness' | 'root' | 'title'>),
    steps: {
      beforeStop?: () => Promise<void>;
      beforeKill?: () => void;
      stopAttempts?: number;
      stopFailed?: (err: unknown) => unknown;
      beforeStart?: () => void;
    } = {},
  ): Promise<void> {
    await this.checkDirectory(ref, root);
    const prepared = await this.prepareLaunch(ref, harness, root);
    const listed = await this.clientOf(ref).list();
    const title = listed.find((b) => b.id === ref.agentId)?.title ?? '';
    await steps.beforeStop?.();
    const k = this.keyOf(ref);
    // From the stop until the start settled the session is main's to stop and start (`relaunching`): its old view's
    // end is not the harness ending, and no other view is opened; only the one attach below.
    this.relaunching.set(k, { projectId: ref.projectId, hostId: this.hostOf(ref) });
    try {
      for (let attempt = 1; ; attempt++) {
        try {
          await this.stopInHelper(ref, () => {
            prepared.revalidate?.();
            steps.beforeKill?.();
          });
          break;
        } catch (err) {
          if (attempt >= (steps.stopAttempts ?? 1)) throw steps.stopFailed ? steps.stopFailed(err) : err;
          await new Promise<void>((r) => setTimeout(r, this.deps.retryMs ?? RETRY_MS).unref?.());
        }
      }
      // Read once the old process is stopped: no change can reach it after this.
      const opts = typeof o === 'function' ? o() : o;
      this.detachStopped(ref);
      await this.waitGone(ref);
      steps.beforeStart?.();
      await this.startPrepared(ref, prepared, { harness, root, title, ...opts });
    } finally {
      this.relaunching.delete(k);
      // Its presence ended meanwhile: nothing of it is held again (the broker, if it started, is restored on the
      // presence's next connect like any other).
      if (!this.abandoned.delete(k)) this.attach(ref);
    }
  }

  /** Until the helper no longer lists the session (its broker and harness are gone). */
  private async waitGone(ref: PaneRef, timeoutMs = 10_000): Promise<void> {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const found = (await this.clientOf(ref).list()).find((b) => b.id === ref.agentId && b.live && !b.exited);
      if (!found) return;
      if (Date.now() > until) throw new Error('the session did not end; close its tab or try again');
      await new Promise<void>((r) => setTimeout(r, this.deps.retryMs ?? RETRY_MS).unref?.());
    }
  }

  mcpAction(ref: PaneRef, server: string, action: McpAction): Promise<AgentReply> {
    return this.issue(ref, { op: 'mcp', server, action });
  }

  /** The files of the session's directory matching `query`, for a `@` mention (the reply's `files`). */
  searchFiles(ref: PaneRef, query: string): Promise<AgentReply> {
    return this.issue(ref, { op: 'files', query });
  }

  /** Stop one running subagent of the session (its subagent item). */
  stopSubagent(ref: PaneRef, itemId: string): Promise<AgentReply> {
    return this.issue(ref, { op: 'subagent-stop', itemId });
  }

  /** Stop one background command of the session (its running row). */
  stopBackgroundTask(ref: PaneRef, itemId: string): Promise<AgentReply> {
    return this.issue(ref, { op: 'task-stop', itemId });
  }

  /** Stop the running turn and all background work of the session. */
  stopBackground(ref: PaneRef): Promise<AgentReply> {
    return this.issue(ref, { op: 'background-stop' });
  }

  /** Take back a Send now the harness has not read yet. */
  withdrawSendNow(ref: PaneRef, sendId: string): Promise<AgentReply> {
    return this.issue(ref, { op: 'send-now-withdraw', sendId });
  }

  /** The user's own `!command`, confirmed and checked by the IPC handler (`agent:shell`); the host checks it again. */
  shell(ref: PaneRef, command: string, excludeFromContext: boolean): Promise<AgentReply> {
    return this.issue(ref, { op: 'shell', command, ...(excludeFromContext ? { excludeFromContext: true } : {}) });
  }

  /**
   * Fork a session into a new tab (`fork.ts`): a NEW agent id whose harness session starts from the source's, in the
   * source's own directory and under its consent, with the source's permissions as the new tab's record. The
   * source's agent id, session and tab are untouched. Resolves with the new agent id once it runs.
   */
  async fork(
    ref: PaneRef,
    title: string,
    authorize: (harness: HarnessId, root: string) => Promise<string>,
  ): Promise<{ agentId: string; harness: HarnessId; root: string }> {
    const source = forkSource(this.of(ref), this.isRestoring(ref));
    const pinned = this.pin(ref);
    const namespace = this.deps.namespaceOf?.(pinned);
    const launchSelection = namespace ? await this.deps.forkLaunchSelection?.(pinned) : undefined;
    if (namespace && launchSelection?.named?.client.namespace !== namespace) throw new Error('The source launch profile is unavailable.');
    const root = await authorize(source.harness, source.root);
    // Never another directory: consent resolves the path again, and a path that now resolves elsewhere is refused.
    if (root !== source.root) throw new Error("this session's directory now resolves to another path; it was not forked");
    await this.checkDirectory(ref, root);
    // Again after the awaits: a turn may have started, the session gone or changed meanwhile.
    const session = this.of(ref);
    const now = forkSource(session, this.isRestoring(ref));
    if (now.sessionId !== source.sessionId || now.harness !== source.harness || now.root !== source.root) {
      throw new Error('the session changed while it was being forked; it was not forked');
    }
    // An agy fork always starts at Ask, as an agy resume under a new agent id does: never the source's Skip
    // permissions or any other level of its record (owner decision D1). Claude and Codex fork in the source's mode.
    const { permissions, strict } =
      source.harness === 'agy' ? { permissions: { agyLevel: AGY_FALLBACK_LEVEL }, strict: false } : this.restorePermissions(session, source.harness);
    // agy: the helper's short `agy acp` makes the fork (`session/fork`, never through a broker), then the new tab loads
    // it by id like a resume. A turn that ran meanwhile may have been copied half written: refused (the fork agy made
    // stays in agy's list, unused).
    launchSelection?.revalidate();
    const byId = source.harness === 'agy'
      ? await this.agyFork(ref, root, source.sessionId, conversationMark(session.view), launchSelection)
      : undefined;
    const agentId = randomUUID();
    // The fork runs where its source does: on the source's host, never the project folder's by default.
    const next = { projectId: ref.projectId, agentId, hostId: session.hostId };
    const rollback = launchSelection?.named?.reserve(next, { harness: source.harness, cwd: root, title });
    const k = this.keyOf(next);
    const state: ForkState = {
      source: source.sessionId,
      sourceRef: { projectId: ref.projectId, agentId: ref.agentId, hostId: session.hostId },
      started: false,
      turned: false,
      ownView: false,
      ...(byId ? { byId: true as const } : {}),
    };
    const ran = new Promise<void>((resolve, reject) => (state.settle = { resolve, reject }));
    this.forks.set(k, state);
    try {
      await this.launch(next, {
        harness: source.harness,
        root,
        title,
        permissions,
        ...(launchSelection ? { revalidateSelection: launchSelection.revalidate } : {}),
        ...(namespace ? { expectedNamespace: namespace } : {}),
        ...(strict ? { strictFallback: true } : {}),
        // agy: a new agent id whose record is Ask (`newAgent`), loading the fork agy made.
        ...(byId ? { resume: byId, newAgent: true } : { fork: source.sessionId }),
      });
    } catch (err) {
      this.forks.delete(k);
      await rollback?.();
      throw err;
    }
    this.attach(next);
    // Resolved once the new session runs; a fork that fails (Codex refused `thread/fork`, Claude could not load the
    // source) is never left as a "(fork)" tab: it is closed here, and the caller drops what it holds of it.
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('the fork did not start in time')), this.deps.forkStartMs ?? FORK_START_MS);
      timer.unref?.();
    });
    try {
      await Promise.race([ran, late]);
    } catch (err) {
      // The intent goes with the close (`close` drops it once the session is stopped): a close that fails leaves a
      // session that must still never start as a fresh one.
      await this.close(next).catch((e: unknown) => this.deps.warn?.(`the failed fork was not stopped: ${errorText(e)}`));
      throw new ForkFailed(agentId, `Could not fork the session: ${errorText(err)}`);
    } finally {
      clearTimeout(timer);
      delete state.settle;
    }
    return { agentId, harness: source.harness, root };
  }

  /** agy's fork of `sessionId` (the helper's `agent-fork agy`), refused when the source ran a turn meanwhile. */
  private async agyFork(ref: PaneRef, root: string, sessionId: string, mark: string, selection?: ResolvedAgentLaunch): Promise<string> {
    const scoped = selection?.named?.client;
    const client = scoped ?? await this.deps.startClient(ref.projectId, this.hostOf(ref));
    const revalidate = () => {
      selection?.revalidate();
      const current = this.of(ref);
      forkSource(current, this.isRestoring(ref));
      // The mark names the view's session too: another session there refuses as a turn does.
      if (conversationMark(current.view) !== mark) {
        throw new Error('a turn ran in the session while it was being forked; it was not forked');
      }
    };
    const forkId = await client.agyFork(root, sessionId, scoped ? revalidate : undefined);
    revalidate();
    return forkId;
  }

  /** What a fork's view shows changed: whether the fork now runs, has failed, or has had a turn of its own. */
  private watchFork(session: Session, events: readonly AgentEvent[]): void {
    const state = this.forks.get(session.key);
    if (!state) return;
    // Any turn of its own: one that started is enough (a view lost while it runs never sees it end).
    for (const e of events) if (e.type === 'turn' && e.turnId) state.turned = true;
    if (state.started) return;
    const view = session.view;
    if (view.state === 'ended') {
      const error = [...view.entries].reverse().find((e) => e.type === 'error');
      state.settle?.reject(new Error(error?.type === 'error' ? error.message : (view.detail ?? 'the new session ended')));
      return;
    }
    if ((view.state === 'idle' || view.state === 'running' || view.state === 'waiting') && view.session && resumable(view.session.sessionId)) {
      state.started = true;
      state.settle?.resolve();
    }
  }

  /**
   * The session has a conversation of its own to resume. A fork: once a turn of its own started, or its view, opened
   * on its own session id, shows a conversation (see `ForkState`).
   */
  private talked(session: Session): boolean {
    const state = this.forks.get(session.key);
    return state ? state.turned || (state.ownView && conversed(session.view)) : conversed(session.view);
  }

  /**
   * A fork that forks again on a restart reads its source's transcript again: a source that runs must be idle, as
   * for a fork (a running turn would be copied half written). A source that no longer runs is read as it was left.
   */
  private checkRefork(state: ForkState, listed: readonly BrokerListing[]): void {
    if (!listed.some((b) => b.live && !b.exited && b.sessionId === state.source)) return;
    const source = this.held(state.sourceRef);
    const idle = source?.link === 'attached' && source.view.state === 'idle' && !this.isRestoring(state.sourceRef);
    if (!idle || source.view.session?.sessionId !== state.source) {
      throw new Error('this fork has had no turn of its own, so it is forked again from its source, which is busy now: try again once the source is idle');
    }
  }

  approve(ref: PaneRef, requestId: string, choiceId: string, message?: string): Promise<AgentReply> {
    return this.issue(ref, { op: 'approve', requestId, choiceId, ...(message ? { message } : {}) });
  }

  answer(ref: PaneRef, requestId: string, answers: Record<string, string[]>): Promise<AgentReply> {
    return this.issue(ref, { op: 'answer', requestId, answers });
  }

  decline(ref: PaneRef, requestId: string): Promise<AgentReply> {
    return this.issue(ref, { op: 'decline', requestId });
  }

  /** End the session's harness: what is pending is declined, the binary stops and the helper forgets it. */
  stop(ref: PaneRef): Promise<AgentReply> {
    return this.issue(ref, { op: 'stop' });
  }

  /**
   * A person closed the tab: the one path that ends a session for good. A session this app is
   * attached to is asked to stop through its view; any other is stopped in the helper directly
   * (a restored tab that was never shown has no view). Then main detaches.
   */
  async close(ref: PaneRef): Promise<void> {
    if (!BROKER_ID_RE.test(ref.agentId)) throw new Error('invalid agentId');
    // A start in flight would bring the session back with no tab: closing waits until it settled.
    if (this.isRestoring(ref)) throw new Error('this agent session is being started again; close it once it has started');
    // A restart, `/cd` or level change holds the agent: its start would bring the closed tab back running.
    if (this.starting.has(this.keyOf(ref))) throw new Error(CLOSE_WHILE_RESTARTING);
    // And none begins while the close runs (`exclusive`: it is refused as already under way).
    await this.exclusive(ref, () => this.closeNow(ref));
  }

  private async closeNow(ref: PaneRef): Promise<void> {
    const session = this.held(ref);
    if (session?.connection) {
      this.deps.ends?.expectEnd(ref);
      try {
        const reply = await this.issue(ref, { op: 'stop' });
        // The view went away while it stopped (the harness ended at that moment, or a Pi tool watch stopped it):
        // the helper says what is left, and stopping there is a no-op for a session that is gone.
        if (!reply.ok && reply.error === CONNECTION_CLOSED) await this.stopInHelper(ref);
        else if (!reply.ok) throw new Error(reply.error ?? 'the session refused to stop');
      } catch (err) {
        // Not stopped: the announced end is taken back (stopInHelper's own refusal already did, harmlessly again).
        this.deps.ends?.cancelExpectEnd(ref);
        throw err;
      }
    } else {
      await this.stopInHelper(ref);
    }
    // A close's stop that had to kill agy or grok: no tab is left to tell, so it is logged (`noteKilledStop`, once).
    if (session?.harness === 'agy' || session?.harness === 'grok') await this.noteKilledStop(ref, this.clientOf(ref));
    this.stopNotices.delete(this.keyOf(ref));
    this.relocations.delete(this.keyOf(ref));
    this.own.delete(this.keyOf(ref));
    this.forks.delete(this.keyOf(ref));
    this.record.delete(ref.agentId);
    this.efforts.delete(ref.agentId);
    this.detach(ref);
    // The tab is gone for good: tell the feed's consumers (a detach alone is not an end).
    this.statusListener?.({ projectId: ref.projectId, agentId: ref.agentId, attention: null });
  }

  /**
   * Drop the view of a session main just stopped in order to start it again (restart, restore, Pi tool level, an
   * isolated run's quit). The detached view never reports the end, so the announced end is taken back here: left
   * armed, it would excuse the NEW session's first real end.
   */
  private detachStopped(ref: PaneRef): void {
    this.detach(ref);
    this.deps.ends?.cancelExpectEnd(ref);
  }

  /** Drop the view and the cache. The session keeps running in the helper. */
  detach(ref: PaneRef): void {
    if (this.held(ref)) this.drop(this.keyOf(ref));
  }

  /** Drop the session held under `k` (its own key: a host that reads differently now still finds it). */
  private drop(k: string): void {
    const session = this.sessions.get(k);
    if (!session) return;
    this.sessions.delete(k);
    this.prepared.delete(session.agentId);
    this.release(session);
  }

  /**
   * The agent's window moved to another project on the same host (step 4; its record already says so): the view
   * held under the old project is dropped (the broker keeps running and keeps the project it stores), that project's
   * status entry ends, and this run's own sessions name the new project. The new project attaches as usual.
   */
  moveView(ref: PaneRef, toProjectId: string): void {
    this.detach(ref);
    // A relaunch under way attaches no view under the old project at its end: the new project attaches its own.
    if (this.relaunching.has(this.keyOf(ref))) this.abandoned.add(this.keyOf(ref));
    this.statusListener?.({ projectId: ref.projectId, agentId: ref.agentId, attention: null });
    const k = this.keyOf(ref);
    const mine = this.own.get(k);
    // The host stays: a move changes the project a window belongs to, never where it runs.
    if (mine) this.own.set(k, { ...mine, projectId: toProjectId });
  }

  /**
   * A disconnect or an eviction: detach only. `onHost`: only the project's sessions on a host it accepts (one
   * presence went; the project's sessions on its other hosts stay attached). Absent: every session of the project.
   */
  detachProject(projectId: string, onHost?: (hostId: string) => boolean): void {
    for (const [k, session] of [...this.sessions]) {
      if (session.projectId === projectId && (!onHost || onHost(session.hostId))) this.drop(k);
    }
    for (const [k, r] of this.relaunching) {
      if (r.projectId === projectId && (!onHost || onHost(r.hostId))) this.abandoned.add(k);
    }
  }

  /** App quit or crash: detach only. */
  detachAll(): void {
    for (const k of [...this.sessions.keys()]) this.drop(k);
    for (const k of this.relaunching.keys()) this.abandoned.add(k);
  }

  /** Whether this run started sessions it has not closed. */
  ownCount(): number {
    return this.own.size;
  }

  /** An isolated run's quit: stop the sessions this run started, and no other. */
  async stopAllOwn(): Promise<void> {
    // A restart, `/cd` or level change under way would start a broker after the stops below: it settles first.
    await Promise.allSettled([...this.holds.values()]);
    const refs = [...this.own.values()];
    this.own.clear();
    await Promise.all(
      refs.map(async (ref) => {
        await this.stopInHelper(ref).catch(() => undefined);
        this.detachStopped(ref);
      }),
    );
  }

  /**
   * Restart a session, resuming it: one that is not running, or whose harness has ended. The old
   * session is stopped in the helper, and a new one is started under the same agent id so the tab
   * stays.
   */
  async restart(
    ref: PaneRef,
    /** Resolves the directory the session would run in, or throws (consent withdrawn, directory gone). */
    authorize?: (harness: HarnessId, root: string) => Promise<string>,
  ): Promise<void> {
    const session = this.of(ref);
    if (this.isRestoring(ref)) throw new Error('this agent session is being started again');
    if (!(session.link === 'not-running' || session.view.state === 'ended')) {
      throw new Error('this agent session cannot be restarted now');
    }
    await this.exclusive(ref, async () => {
      const listed = await this.clientOf(ref).list();
      const found = listed.find((b) => b.id === ref.agentId && this.belongs(b, ref));
      // A session the helper no longer has is known from the app's memory of its tab.
      const kept = this.deps.memory?.recall(ref) ?? null;
      const harness = session.harness ?? (found && isHarness(found.harness) ? found.harness : null) ?? kept?.harness ?? null;
      // A `/cd` whose move the binary confirmed and whose restart failed: the conversation is in the new directory.
      const known0 = this.movedRoot(session.key) || session.root || found?.root || kept?.root || '';
      if (!harness || !known0) throw new Error('this agent session cannot be restarted: it is not known');
      const root = authorize ? await authorize(harness, known0) : known0;
      // Before anything changes: a restart that cannot start must leave the session as it is.
      await this.checkDirectory(ref, root);
      // Codex resumes any real thread; Claude only a conversation that has had a turn.
      const known =
        session.view.session?.sessionId ?? (found && resumable(found.sessionId) ? found.sessionId : undefined) ?? kept?.sessionId ?? undefined;
      const ran = resumesWithoutTurn(harness) || this.talked(session) || kept?.conversed === true;
      // A Claude fork with no turn of its own has no transcript yet: it is forked again from its source.
      const forked = this.forks.get(session.key);
      // An agy fork is never forked again: agy resumes without a turn (`resumesWithoutTurn`), so `ran` holds.
      const refork = !ran && forked ? forked.source : undefined;
      if (refork && forked) this.checkRefork(forked, listed);
      const title = found?.title ?? kept?.title ?? '';
      // The session keeps the mode its pane last showed, else the one recorded for it, else the strict fallback.
      const { permissions, strict } = this.restorePermissions(session, harness);
      // Everything that can fail without changing anything comes before the old session is stopped.
      const prepared = await this.prepareLaunch(ref, harness, root);
      const resume = ran && known ? known : undefined;
      await this.oneStart(ref, harness, resume, async () => {
        // agy refuses nothing: a broker of another tab (any project on the host) that holds the session is a second writer.
        if (harness === 'agy' && resume) await this.refuseAgyHeldElsewhere(ref, root, resume);
        // So does grok, and a terminal tab that holds the session is a second writer too.
        if (harness === 'grok' && resume) await this.refuseGrokHeldElsewhere(ref, root, resume);
        // A grok broker the helper ended by its own rule left a record: its next view says so.
        if (harness === 'grok') await this.noteKilledStop(ref, prepared.client);
        if (found) await this.stopInHelper(ref, prepared.revalidate);
        this.detachStopped(ref);
        await this.startPrepared(ref, prepared, {
          harness,
          root,
          title,
          permissions,
          ...(strict ? { strictFallback: true } : {}),
          ...(resume ? { resume, conversed: true } : {}),
          ...(refork ? { fork: refork } : {}),
        });
        if (refork && forked) forked.started = false;
      });
      this.attach(ref);
      this.reapplyEffort(ref, harness);
    });
  }

  /**
   * Start a remembered session again under its own agent id, resuming the harness's own session: its broker is gone
   * (it ended idle, or with its host), and the helper kept nothing of it. The same steps as a restart of a tab that
   * is not running, so consent (`authorize`), the Codex trust decision and the permission record apply as they do
   * there. Nothing is sent to the harness: a resume replays its history and waits.
   *
   * Never a second broker: `held` when the helper still runs this agent id (it is attached to instead), `elsewhere`
   * when another running session of the project already runs the same harness session (one Codex app-server may
   * write a thread; that session's own tab shows it). For agy any running broker of the session id on the host is a
   * holder, of any project and any root (`agyStartDecision`, as a start and a restart decide): one in the directory the
   * session resolves to is `elsewhere`, one in another directory is refused. A dead broker's leftovers under this id
   * are removed first.
   */
  async revive(
    ref: PaneRef,
    kept: { harness: HarnessId; root: string; sessionId: string; title: string },
    authorize?: (harness: HarnessId, root: string) => Promise<string>,
  ): Promise<'started' | 'held' | 'elsewhere'> {
    if (!BROKER_ID_RE.test(ref.agentId)) throw new Error('invalid agentId');
    return this.exclusive(ref, () => this.oneStart(ref, kept.harness, kept.sessionId, async () => {
      const client = this.clientOf(ref);
      const listed = await client.list();
      const found = listed.find((b) => b.id === ref.agentId);
      if (found && !this.belongs(found, ref)) throw new Error('this agent session belongs to another project');
      if (found?.live) {
        if (client.namespace !== client.profile) {
          const revalidate = await this.deps.verifyScopedWindow?.(this.pin(ref));
          revalidate?.();
        }
        this.attach(ref);
        return 'held';
      }
      const named = client.namespace !== client.profile;
      const piRoot = named && kept.harness === 'pi' ? (authorize ? await authorize(kept.harness, kept.root) : kept.root) : undefined;
      if (named && listed.some((b) =>
        b.id !== ref.agentId && b.harness === kept.harness && b.sessionId === kept.sessionId && b.live && !b.exited &&
        (piRoot === undefined || b.root === piRoot),
      )) throw new Error(NAMED_THREAD_HELD);
      const elsewhere =
        kept.harness !== 'agy' &&
        kept.harness !== 'grok' &&
        listed.some(
          (b) =>
            b.id !== ref.agentId &&
            // The project's own, or another host's session listed here a second time (never a second writer for it).
            (this.belongs(b, ref) || this.ownerOf(b, this.hostOf(ref)) === null) &&
            b.harness === kept.harness &&
            b.sessionId === kept.sessionId &&
            b.live &&
            !b.exited &&
            (piRoot === undefined || b.root === piRoot),
        );
      if (elsewhere) return 'elsewhere';
      const root = piRoot ?? (authorize ? await authorize(kept.harness, kept.root) : kept.root);
      if (kept.harness === 'agy') {
        // The same decision as a start and a restart (`agyStartDecision`): any holder of the session id on the host,
        // of any project and any root, in the directory the session resolves to NOW. A holder there runs the
        // conversation in its own tab; one in another directory refuses (thrown: the tab stays, nothing starts).
        const decision = agyStartDecision(
          listed.filter((b) => b.id !== ref.agentId),
          { root, sessionId: kept.sessionId },
        );
        if (decision.kind === 'attach') return 'elsewhere';
        if (decision.kind === 'refuse') throw new Error(decision.message);
      }
      if (kept.harness === 'grok') {
        // grok's own fail-closed decision, as a start and a restart make it: a broker of another tab that holds the
        // session (any project, in the directory it resolves to now) runs it there; one in another directory, and a
        // terminal tab that holds it, refuse (thrown: the tab stays, nothing starts). The tab's own session is not
        // looked up in grok's list (`picked` false): main recorded it from grok itself.
        const decision = await this.grokDecision(
          ref,
          listed.filter((b) => b.id !== ref.agentId),
          root,
          kept.sessionId,
          { picked: false, client },
        );
        if (decision.kind === 'attach') return 'elsewhere';
      }
      await this.checkDirectory(ref, root);
      const { permissions, strict } = this.restorePermissions({ view: null, agentId: ref.agentId }, kept.harness);
      // A restore never asks for (or downloads) the Claude Agent SDK: refused while it is missing, nothing written.
      const prepared = await this.prepareLaunch(ref, kept.harness, root, 'background');
      // A grok broker the helper ended by its own rule (background work past its bound) left a record: told on the tab.
      if (kept.harness === 'grok') await this.noteKilledStop(ref, prepared.client);
      if (found) await this.stopInHelper(ref);
      this.detachStopped(ref);
      await this.startPrepared(ref, prepared, {
        harness: kept.harness,
        root,
        title: kept.title,
        permissions,
        ...(strict ? { strictFallback: true } : {}),
        resume: kept.sessionId,
        conversed: true,
      });
      this.attach(ref);
      this.reapplyEffort(ref, kept.harness);
      return 'started' as const;
    }));
  }

  /** An agy session another agent id runs on this host (any project), listed again now: refused, never a second writer. */
  private async refuseAgyHeldElsewhere(ref: PaneRef, root: string, sessionId: string): Promise<void> {
    let listed: BrokerListing[] | Error;
    try {
      listed = (await this.clientOf(ref).list()).filter((b) => b.id !== ref.agentId);
    } catch (err) {
      listed = err instanceof Error ? err : new Error(errorText(err));
    }
    const decision = agyStartDecision(listed, { root, sessionId });
    if (decision.kind === 'refuse') throw new Error(decision.message);
    if (decision.kind === 'attach') throw new Error(HELD_ELSEWHERE_TAB);
  }

  /** {@link refuseAgyHeldElsewhere} for grok: another tab's broker, or a terminal tab, that holds the session refuses the restart. */
  private async refuseGrokHeldElsewhere(ref: PaneRef, root: string, sessionId: string): Promise<void> {
    let listed: BrokerListing[] | Error;
    let client: BrokerClient | undefined;
    try {
      client = this.clientOf(ref);
      listed = (await client.list()).filter((b) => b.id !== ref.agentId);
    } catch (err) {
      listed = err instanceof Error ? err : new Error(errorText(err));
    }
    const decision = await this.grokDecision(ref, listed, root, sessionId, { picked: false, client });
    if (decision.kind === 'attach') throw new Error(GROK_HELD_ELSEWHERE_TAB);
  }

  /** One restart or start-again per agent id at a time: a second is refused, never queued behind the first. */
  private async exclusive<T>(ref: PaneRef, work: () => Promise<T>): Promise<T> {
    const k = this.keyOf(ref);
    if (this.starting.has(k)) throw new Error(START_IN_FLIGHT);
    this.starting.add(k);
    const running = work();
    this.holds.set(k, running);
    try {
      return await running;
    } finally {
      this.starting.delete(k);
      if (this.holds.get(k) === running) this.holds.delete(k);
    }
  }

  /**
   * Look again at a session main holds that is not attached: its restore settled (`restore.ts`), so a session shown
   * restoring turns attached, or not running with the reason. Nothing for a session main does not hold, or one whose
   * connect loop is running (it reads the restore state when it gets there).
   */
  recheck(ref: PaneRef): void {
    const session = this.held(ref);
    if (!session || session.connection || session.looping) return;
    void this.connectLoop(session);
  }

  private isRestoring(ref: PaneRef): boolean {
    return this.memoryAsks(() => this.deps.memory?.restoring?.(ref));
  }

  /** A question to the tab memory never fails an action: one it cannot answer is no. */
  private memoryAsks(ask: () => boolean | undefined): boolean {
    try {
      return ask() === true;
    } catch (err) {
      this.deps.warn?.(`agent tab memory not read: ${errorText(err)}`);
      return false;
    }
  }

  /** Remove the brokers of this profile whose binary ended and whose view is gone. */
  async collect(projectId: string, hostId?: string): Promise<void> {
    await this.clientOf({ projectId, hostId }).collect();
  }

  private async checkDirectory(at: Presence & { agentId?: string }, root: string): Promise<void> {
    const ok = this.deps.isDirectory
      ? await this.deps.isDirectory(at.projectId, root, this.hostOf(at))
      : statSync(root, { throwIfNoEntry: false })?.isDirectory() === true;
    if (!ok) throw new Error(`not a directory: ${root}`);
  }

  /** Null when main holds nothing for this session. */
  snapshot(ref: PaneRef): AgentSnapshot | null {
    const session = this.held(ref);
    if (!session) return null;
    return {
      ...session.view,
      agentId: ref.agentId,
      cwd: session.root,
      harness: session.harness,
      link: session.link,
      linkDetail: session.linkDetail,
      ...(session.restoring ? { restoring: true as const } : {}),
    };
  }

  /** Attached or attaching sessions (diagnostics and tests). */
  size(): number {
    return this.sessions.size;
  }

  /** Start the broker (the session itself) and remember how the first attach goes. */
  private async launch(ref: PaneRef, o: LaunchOptions): Promise<void> {
    await this.startPrepared(ref, await this.prepareLaunch(ref, o.harness, o.root), o);
  }

  /** What can fail before anything is started or stopped: the Codex trust decision, and the helper to start in. */
  private async prepareLaunch(
    at: Presence & { agentId?: string },
    harness: HarnessId,
    root: string,
    sdk: 'start' | 'background' = 'start',
  ): Promise<{ client: BrokerClient; plan: Awaited<ReturnType<BrokerClient['trustPlan']>> | null; revalidate?: () => void }> {
    // The SDK the Claude view runs on comes first: nothing is started on the host for a view that cannot run.
    if (harness === 'claude') await this.deps.claudeSdk?.ensure(sdk);
    const hostId = this.hostOf(at);
    const base = await this.deps.startClient(at.projectId, hostId);
    const ref = at.agentId === undefined ? null : { ...at, agentId: at.agentId, hostId };
    const client = ref === null ? base : (this.deps.scopeClient?.(ref, base) ?? base);
    const revalidate = ref !== null && client.namespace !== base.namespace ? await this.deps.verifyScopedWindow?.(ref) : undefined;
    if ((harness === 'grok' || harness === 'agy') && client.profileBound) {
      if (!(await client.profileSubscriptionReady(harness))) {
        const account = harness === 'agy' ? 'Google for Antigravity' : 'Grok Build';
        throw new Error(`Sign in with ${account} for this launch profile before starting a session.`);
      }
      revalidate?.();
    }
    // Codex: the trust decision comes first, because the app-server is started with its override.
    // The helper makes it, next to the binary, so a remote helper reads its own codex config.
    switch (harness) {
      case 'codex':
        return { client, plan: await client.trustPlan(root), ...(revalidate ? { revalidate } : {}) };
      case 'claude':
      case 'pi':
      case 'agy':
      case 'grok':
        return { client, plan: null, ...(revalidate ? { revalidate } : {}) };
      default:
        return unknownHarness(harness);
    }
  }

  private async startPrepared(
    at: PaneRef,
    ready: Awaited<ReturnType<BrokerAgentManager['prepareLaunch']>>,
    o: LaunchOptions,
  ): Promise<void> {
    // The host is resolved once: a new agent has no record until the tab memory is told below, with this host.
    const ref = this.pin(at);
    const { projectId, agentId } = ref;
    if (!BROKER_ID_RE.test(agentId)) throw new Error('invalid agentId');
    const { client, plan } = ready;
    if (o.expectedNamespace && o.expectedNamespace !== client.namespace) throw new Error('The saved launch profile changed while the window was starting');
    // Known before the broker exists, so an attach that races the start still begins at the start.
    this.prepared.set(agentId, {
      harness: o.harness,
      root: o.root,
      ...(o.resume ? { resume: o.resume } : {}),
      ...(plan ? { override: plan.override } : {}),
      permissions: o.permissions,
      ...(o.strictFallback ? { strictFallback: true } : {}),
      ...(o.conversed ? { conversed: true } : {}),
      ...(o.fork ? { fork: o.fork } : {}),
    });
    let identity: ReturnType<typeof launchIdentity>;
    try {
      identity = launchIdentity(o.harness, o.resume, o.permissions);
    } catch (err) {
      this.prepared.delete(agentId);
      throw err;
    }
    const { sessionId, resume, allowBypass } = identity;
    const spec: BrokerSpec = {
      harness: o.harness,
      projectRoot: o.root,
      dir: o.root,
      sessionId,
      resume,
      projectId,
      profileHash: this.deps.profileHash(),
      ...(clipTitle(o.title) ? { title: clipTitle(o.title) } : {}),
      ...(plan && plan.keys.length ? { trustKeys: plan.keys, trustLevel: plan.level } : {}),
      ...(allowBypass ? { allowBypass: true } : {}),
      // Claude forks by argument (the helper builds it); Codex over its protocol, so its spec is a new session's.
      ...(o.fork && o.harness === 'claude' ? { forkFrom: o.fork } : {}),
      // Pi: the level is a launch field (the helper adds the read-only flags), and the version floor it checks.
      ...(o.harness === 'pi' ? { toolAccess: o.permissions.toolAccess ?? DEFAULT_PI_TOOL_ACCESS, minVersion: PI_MIN_VERSION } : {}),
      // Claude: the host's own CLI runs; the helper checks it is at least what this app's SDK needs.
      ...(o.harness === 'claude' ? { minVersion: CLAUDE_MIN_VERSION } : {}),
    };
    // The default is never sent, so a helper older than the field starts every session as before.
    const idleMinutes = this.deps.idleMinutes?.() ?? 0;
    const revalidate = (): void => {
      o.revalidateSelection?.();
      ready.revalidate?.();
    };
    try {
      if (this.deps.scopeClient && this.deps.scopeClient(ref, this.deps.client(projectId, ref.hostId)).namespace !== client.namespace) {
        throw new Error('The saved launch profile changed while the window was starting');
      }
      try {
        revalidate();
        await client.start(agentId, idleMinutes !== 0 ? { ...spec, idleMinutes } : spec, revalidate);
      } catch (err) {
        if (idleMinutes === 0 || !OLD_HELPER_IDLE.test(errorText(err))) throw err;
        // An older helper: the session starts with that helper's own idle period, never fails for the setting.
        this.deps.warn?.('the helper running this project is older and ignores the agent idle setting; this session keeps the default idle period');
        revalidate();
        await client.start(agentId, spec, revalidate);
      }
    } catch (err) {
      this.prepared.delete(agentId);
      const refused =
        o.harness === 'pi'
          ? piRefusal(errorText(err))
          : o.harness === 'claude'
            ? claudeRefusal(errorText(err), this.deps.hostName?.(ref.hostId))
            : null;
      if (refused) throw new Error(refused);
      if (o.harness === 'agy' && OLD_HELPER_AGY.test(errorText(err))) throw new Error(AGY_HELPER_TOO_OLD);
      if (o.harness === 'grok' && OLD_HELPER_GROK.test(errorText(err))) throw new Error(GROK_HELPER_TOO_OLD);
      if (o.fork && OLD_HELPER_FORK.test(errorText(err))) {
        throw new Error("This host's helper is older than this app and cannot fork a Claude session. Reconnect the project to update it.");
      }
      if (allowBypass && OLD_HELPER_BYPASS.test(errorText(err))) {
        throw new Error(
          'The helper running this project is older and cannot start Claude in bypass mode. ' +
            'Choose another permission mode, or restart the helper (quit the app and its agent sessions).',
        );
      }
      throw err;
    }
    this.own.set(this.keyOf(ref), ref);
    // A new binary runs this agent id where it was started: no `/cd` move is owed any more.
    this.relocations.delete(this.keyOf(ref));
    // A Pi session's record is written only when the user picks a level (`setToolAccess`): no record is the default.
    // An agy agent id's record is written when the id is new (a new session: its Preferences level; a resume from
    // `start`: Ask), then only by the user's picks (`setSetting`, `setAgyLevel`, which writes it before this start): a
    // restart or a restore of an agent id main has reads it and never writes it, so an unreadable entry keeps reading
    // as Ask with its notice. A grok agent id's record follows agy's rule.
    if (o.harness !== 'pi' && ((o.harness !== 'agy' && o.harness !== 'grok') || o.newAgent === true)) this.record.set(agentId, o.permissions);
    this.remember(() =>
      this.deps.memory?.started(
        ref,
        { harness: o.harness, root: o.root, sessionId: resumable(sessionId) ? sessionId : null, title: o.title, resumed: o.resume !== undefined },
      ),
    );
  }

  /** The tab memory says a turn was seen in this session. */
  private recalledConversed(session: Session): boolean {
    return this.memoryAsks(() => this.deps.memory?.recall(refOf(session))?.conversed);
  }

  /** The tab memory never fails a start, an attach or a view: a write that fails is only logged. */
  private remember(write: () => void): void {
    try {
      write();
    } catch (err) {
      this.deps.warn?.(`agent tab memory not saved: ${errorText(err)}`);
    }
  }

  private current(session: Session): boolean {
    return this.sessions.get(session.key) === session;
  }

  private changed(session: Session): void {
    this.listener?.({ projectId: session.projectId, agentId: session.agentId, reload: true });
    this.publish(session);
  }

  /** Publish the session's status when it differs from the last one published. */
  private publish(session: Session): void {
    this.noteUp(session);
    const next = { ...attentionOf(session.view, session.link), ...(session.restoring ? { restoring: true as const } : {}) };
    const cur = session.attention;
    if (
      cur &&
      cur.state === next.state &&
      cur.pending === next.pending &&
      cur.title === next.title &&
      cur.link === next.link &&
      cur.restoring === next.restoring &&
      cur.waiting === next.waiting
    ) {
      return;
    }
    session.attention = { ...next, rev: (this.attentionRev += 1) };
    this.statusListener?.({ projectId: session.projectId, agentId: session.agentId, attention: session.attention });
  }

  /**
   * The tab memory follows what main sees of an attached harness that is up: it may be started again by itself
   * later. Told once per time it comes up (and once more when it has had a turn), whatever the published status is:
   * a harness that goes from starting to idle shows the same status. A view that says `ended` is not proof that the
   * harness ended (a lost helper channel ends the view too); that is told from the helper's own answer, in
   * `viewEnded`.
   */
  private noteUp(session: Session): void {
    const state = session.view.state;
    if (session.link !== 'attached' || !(state === 'idle' || state === 'running' || state === 'waiting')) {
      session.toldUp = null;
      return;
    }
    const now = this.talked(session) ? 'conversed' : 'up';
    if (session.toldUp === now) return;
    session.toldUp = now;
    this.told(session, 'up');
  }

  private told(session: Session, state: 'up' | 'ended'): void {
    const ref = refOf(session);
    this.remember(() => this.deps.memory?.seen(ref, state, this.talked(session)));
  }

  private setLink(session: Session, link: AgentLink, detail: string | null = null, restoring = false): void {
    if (session.link === link && session.linkDetail === detail && session.restoring === restoring) return;
    session.link = link;
    session.linkDetail = detail;
    session.restoring = restoring;
    this.changed(session);
  }

  /** Close the view and the connection to it; the session in the helper is untouched. */
  private release(session: Session): void {
    const { connection, host } = session;
    session.connection = null;
    session.host = null;
    connection?.close();
    void host?.detach();
    this.settleAll(session);
  }

  /**
   * Stop the session in the helper. A broker that is already gone is stopped. `beforeKill` runs after the last await
   * before the stop (a check that throws stops nothing).
   */
  private async stopInHelper(ref: PaneRef, beforeKill?: () => void): Promise<void> {
    const client = this.clientOf(ref);
    const found = (await client.list()).find((b) => b.id === ref.agentId);
    if (!found) return;
    if (!this.belongs(found, ref)) throw new Error('this agent session belongs to another project');
    beforeKill?.();
    this.deps.ends?.expectEnd(ref);
    try {
      await client.stop(ref.agentId);
    } catch (err) {
      if (!isNoSuchBroker(err)) {
        this.deps.ends?.cancelExpectEnd(ref);
        throw err;
      }
    }
    if (found.harness === 'agy' || found.harness === 'grok') await this.noteKilledStop(ref, client);
  }

  /**
   * An agy stop main asked for that had to SIGKILL agy: the helper's stop record (`stopRecords`), told once. A command
   * agy was running is then left alive in a session of its own, which the process-group kill does not reach, so the
   * user is told on the tab's next view (a level change or a restart starts one under the same agent id); a closed
   * tab has no view, so it is only logged. Reading the records never fails the stop.
   */
  private async noteKilledStop(ref: PaneRef, client: BrokerClient): Promise<void> {
    if (typeof client.listing !== 'function') return;
    let records: BrokerStopRecord[];
    try {
      records = (await client.listing()).stopRecords;
    } catch (err) {
      this.deps.warn?.(`agent stop records not read: ${errorText(err)}`);
      return;
    }
    for (const r of records) {
      if (r.id !== ref.agentId) continue;
      // grok: the helper's own stop of a session whose background work outlived its bound with no tab attached
      // (`reason`), else a kill as agy's. Another harness's record, and a reason this build does not know, are skipped.
      const bound = r.harness === 'grok' && r.reason === STOP_REASON_BACKGROUND_BOUND;
      if (!bound && !(r.killed && (r.harness === 'agy' || r.harness === 'grok'))) continue;
      const seen = `${r.id} ${r.stoppedAt}`;
      if (this.shownStops.has(seen)) continue;
      this.shownStops.add(seen);
      if (bound) {
        this.deps.warn?.(`grok session ${r.id} was stopped by the helper with background work still running (${r.stoppedAt})`);
        this.stopNotices.set(this.keyOf(ref), { level: 'warn', code: GROK_BOUND_CODE, text: grokBoundText(r.stoppedAt) });
        continue;
      }
      this.deps.warn?.(`${r.harness} session ${r.id} did not stop in time and was killed (${r.stoppedAt})`);
      this.stopNotices.set(
        this.keyOf(ref),
        r.harness === 'grok'
          ? { level: 'warn', code: GROK_STOP_KILLED_CODE, text: grokStopKilled(r.stoppedAt) }
          : { level: 'warn', code: AGY_STOP_KILLED_CODE, text: agyStopKilled(r.stoppedAt) },
      );
    }
  }

  /** The notice a stop record left for this session's view, told once the view is up (a load's replay resets it). */
  private tellStopNotice(session: Session, host: BrokerHost): void {
    const notice = this.stopNotices.get(session.key);
    if (notice === undefined || session.host !== host || host.session.status === 'ended') return;
    this.stopNotices.delete(session.key);
    host.session.note(notice.level, notice.code, notice.text);
  }

  /**
   * Find the session in the helper and attach a view to it, retrying until attached or detached.
   * A session the helper does not have is `not-running`; one it cannot be asked about stays
   * `connecting`, with the reason.
   */
  private async connectLoop(session: Session): Promise<void> {
    if (session.looping) {
      session.again = true;
      return;
    }
    session.looping = true;
    try {
      await this.connectLoopBody(session);
    } finally {
      session.looping = false;
      if (session.again) {
        session.again = false;
        if (this.current(session) && !session.connection) void this.connectLoop(session);
      }
    }
  }

  private async connectLoopBody(session: Session): Promise<void> {
    let slow = false;
    for (;;) {
      if (!this.current(session)) return;
      try {
        const client = this.clientOf(session);
        const found = (await client.list()).find((b) => b.id === session.agentId && this.belongs(b, session));
        if (!this.current(session)) return;
        if (!found || !isHarness(found.harness)) {
          this.prepared.delete(session.agentId);
          return this.notRunning(session);
        }
        if (client.namespace !== client.profile) {
          const revalidate = await this.deps.verifyScopedWindow?.(this.pin(session));
          if (!this.current(session)) return;
          revalidate?.();
        }
        if (await this.openView(session, found, client)) return;
        slow = true;
      } catch (err) {
        if (!this.current(session)) return;
        slow = true;
        this.setLink(session, 'connecting', errorText(err));
      }
      await new Promise<void>((r) => setTimeout(r, slow ? (this.deps.slowRetryMs ?? SLOW_RETRY_MS) : (this.deps.retryMs ?? RETRY_MS)).unref?.());
    }
  }

  /**
   * The helper does not have the session. What the app remembers of its tab says which harness and directory it
   * was (so its tab can ask for consent and restart it) and, when known, why it is not running.
   */
  private notRunning(session: Session): void {
    // Main is starting it again: shown restoring (never `not-running`, so no Restart is offered) until the restore
    // settles and looks at it again (`recheck`).
    if (this.isRestoring(session)) return this.setLink(session, 'connecting', RESTORING_DETAIL, true);
    this.reportEnded(session, 'The session is no longer running');
    let recalled: RecalledSession | null = null;
    try {
      recalled = this.deps.memory?.recall(refOf(session)) ?? null;
    } catch (err) {
      this.deps.warn?.(`agent tab memory not read: ${errorText(err)}`);
    }
    if (recalled) {
      session.harness ??= recalled.harness;
      session.root ||= recalled.root;
    }
    this.setLink(session, 'not-running', recalled?.reason ?? 'the session is not in the helper');
  }

  /** The helper's verdict that a session ended, for the attention inbox (which decides whether it is a problem). */
  private reportEnded(session: Session, why: string): void {
    try {
      this.deps.ends?.ended(refOf(session), why);
    } catch (err) {
      this.deps.warn?.(`session end not reported: ${errorText(err)}`);
    }
  }

  /** Open a view on a listed session. True once the view is attached. */
  private async openView(session: Session, found: BrokerListing, client: BrokerClient): Promise<boolean> {
    const harness = found.harness as HarnessId;
    // A Claude view runs on the SDK in the app's profile: until it is installed the tab says so and the loop waits
    // (it attaches by itself once Install finished). Nothing is downloaded from here.
    if (harness === 'claude' && this.deps.claudeSdk && !this.deps.claudeSdk.ready()) {
      session.harness = harness;
      session.root ||= found.root;
      this.setLink(session, 'connecting', CLAUDE_SDK_WAIT_DETAIL);
      return false;
    }
    const prepared = this.prepared.get(session.agentId);
    // A fork that has not run yet is started as the fork by every view, never as a fresh session.
    const forked = this.forks.get(session.key);
    const fork = prepared?.fork ?? (forked && !forked.started && !forked.byId ? forked.source : undefined);
    if (forked) forked.ownView = fork === undefined;
    const adapter = this.deps.adapter(harness);
    // The first attach of a session started here sees everything; a restore starts at the tail. An agy view always
    // attaches from the ring's start: the turn state and the un-asked-action detection need every tool call's start
    // (a tail attach would miss one), and the session-state line says what of it is history (P2's hand-off).
    // A grok view does the same, for the same rule.
    const from = prepared || harness === 'agy' || harness === 'grok' ? 0 : Math.max(0, found.nextSeq - 1);
    // What the harness was started with that its view must know.
    let launched: { override?: Prepared['override']; allowBypass?: boolean; conversed?: boolean; fork?: string; agyUsage?: AgyUsageSource };
    switch (harness) {
      case 'claude':
        launched = {
          allowBypass: prepared ? prepared.permissions.permissionMode === 'bypassPermissions' : found.allowBypass === true,
          ...(fork ? { fork } : {}),
        };
        break;
      case 'codex': {
        // The named broker recomputes trust just before starting, so its record also governs the
        // first attach. For unprofiled starts the prepared decision remains the launch decision.
        const keys = found.trustKeys ?? [];
        const level = found.trustLevel;
        const override: Prepared['override'] = prepared && !found.launchProfile
          ? prepared.override
          : keys.length > 0 && (level === 'trusted' || level === 'untrusted')
            ? { key: keys[0]!, level }
            : null;
        launched = { ...(override !== undefined ? { override } : {}), ...(fork ? { fork } : {}) };
        break;
      }
      case 'pi':
        // A conversed session that comes back empty lost its history: the adapter says so.
        launched = { conversed: prepared ? prepared.conversed === true : conversed(session.view) || this.recalledConversed(session) };
        break;
      case 'agy':
        // Skip permissions of a LIVE process is the helper's listing (`allowBypass`, what the broker was started
        // with), never the record or what this run asked for: a process started with the flag is never shown as Ask,
        // even when its record is gone or unreadable (AT24). A helper that lists no flag ran agy without it.
        launched = { allowBypass: found.allowBypass === true, agyUsage: (now) => this.agyLimits(session, now) };
        break;
      case 'grok':
        // Nothing of the launch is the view's to know: every grok process runs at Ask (the helper's environment), and
        // the proxy's state line says what the session is.
        launched = {};
        break;
      default:
        return unknownHarness(harness);
    }
    // A view of a fork that has not run yet shows the fork (its source's history), never the new session's own. agy
    // is never resumed by `resume`: the broker names its session (`sessionId`), which the adapter loads.
    const resume =
      harness === 'agy' || harness === 'grok' ? undefined : prepared ? prepared.resume : fork ? undefined : resumable(found.sessionId) ? found.sessionId : undefined;
    // A launch from this run: what it was started with. Otherwise a reattach: see restorePermissions.
    const restored = prepared ? null : this.restorePermissions(session, harness);
    const permissions = prepared ? prepared.permissions : restored!.permissions;
    const strictFallback = prepared ? prepared.strictFallback === true : restored!.strict;
    if (client.namespace !== client.profile) session.launchNamespace = client.namespace;
    else delete session.launchNamespace;
    session.harness = harness;
    session.root = found.root;
    const host = new BrokerHost({
      bindingId: session.agentId,
      harness,
      root: found.root,
      profileHash: this.deps.profileHash(),
      adapter,
      broker: {
        client,
        id: session.agentId,
        from,
        sessionId: found.sessionId,
        ...launched,
        fresh: prepared !== undefined,
        ...(strictFallback ? { strictFallback: true } : {}),
      },
      permissions,
      ...(resume ? { resume } : {}),
      onViewEnded: () => void this.viewEnded(session, host, adapter.sessionGone?.() === true),
      onSession: (sessionId) => {
        const currentView = () => this.current(session) && session.host === host;
        if (!currentView()) return;
        if (sessionId !== found.sessionId) {
          const startedAt = session.launchNamespace === undefined ? undefined : found.startedAt;
          void recordSession(client, session.agentId, sessionId, currentView, startedAt);
        }
        if (resumable(sessionId)) this.sessionListener?.(refOf(session), sessionId);
      },
    });
    const result = host.connect({
      type: 'hello',
      protocol: HOST_PROTOCOL,
      profileHash: this.deps.profileHash(),
      bindingId: session.agentId,
      key: '',
      ...(session.view.epoch ? { epoch: session.view.epoch, lastSeq: session.seen } : {}),
    });
    if (result.kind !== 'open') return false;
    if (!this.current(session)) {
      result.connection.close();
      return true;
    }
    this.prepared.delete(session.agentId);
    session.host = host;
    if (adapter.childSessions) session.children = () => adapter.childSessions!();
    else delete session.children;
    session.openedAt = Date.now();
    this.opened(session, result.connection);
    await host.start();
    this.tellStopNotice(session, host);
    return true;
  }

  private opened(session: Session, connection: ViewConnection): void {
    const { welcome } = connection;
    session.connection = connection;
    session.harness = welcome.harness;
    session.root = welcome.root;
    if (session.view.epoch !== welcome.epoch) {
      session.view = emptyAgentView(welcome.epoch);
      session.seen = 0;
    }
    connection.onFrame((frame) => {
      if (this.current(session) && session.connection === connection) this.receive(session, frame);
    });
    connection.onClose(() => {
      if (!this.current(session) || session.connection !== connection) return;
      session.connection = null;
      this.settleAll(session);
      this.reconnect(session);
    });
  }

  private reconnect(session: Session): void {
    // A stopped session stays shown as it ended until the helper says otherwise.
    if (session.view.state !== 'ended') this.setLink(session, 'connecting');
    void this.connectLoop(session);
  }

  /**
   * The view ended without anyone asking the session to stop: the binary ended, or the
   * channel to the helper was lost. In the first case the ended session is shown as it is; in
   * the second the view is rebuilt from the helper, unless attaching keeps failing at once.
   */
  private async viewEnded(session: Session, host: BrokerHost, harnessGone = false): Promise<void> {
    if (!this.current(session) || session.host !== host) return;
    let found: BrokerListing | undefined;
    let known = true;
    try {
      found = (await this.clientOf(session).list()).find((b) => b.id === session.agentId);
    } catch {
      known = false; // the helper could not be asked: that says nothing about the session
    }
    if (!this.current(session) || session.host !== host) return;
    // Main is stopping it to start it again (`relaunching`): the end is that stop's, and the relaunch attaches again.
    if (this.relaunching.has(session.key)) return;
    // agy answered this view's load -32002 (it no longer has this conversation on this host): the tab is halted, never
    // started again by itself. The one exception to "the harness ended comes only from the helper's answer": it is
    // agy's own answer to the load, typed by the adapter (`sessionGone`, never an error's text), and it counts only when
    // the helper could be asked now (a view that ended with the helper unreachable says nothing). grok's -32002 to its
    // own load is the same typed signal; a load refused because another grok process holds the session is not it.
    if (known && harnessGone && (session.harness === 'agy' || session.harness === 'grok')) this.told(session, 'ended');
    if (known && !found) {
      this.release(session);
      return this.notRunning(session);
    }
    if (found?.exited) {
      // The harness ended: the pane shows it, and the tab memory does not start it again by itself.
      this.told(session, 'ended');
      this.reportEnded(session, 'The session ended');
      return;
    }
    session.quickEnds = Date.now() - session.openedAt < (this.deps.quickEndMs ?? QUICK_END_MS) ? session.quickEnds + 1 : 0;
    this.release(session);
    if (session.quickEnds >= MAX_QUICK_ENDS) {
      return this.setLink(session, 'connecting', 'the session could not be attached again; restart it from its tab');
    }
    this.reconnect(session);
  }

  private receive(session: Session, frame: HostFrame): void {
    if (frame.type === 'reply') {
      const { type: _type, id, ...reply } = frame;
      session.replies.get(id)?.(reply);
      return;
    }
    if (frame.type === 'snapshot') {
      session.view = { ...emptyAgentView(), ...frame.snapshot };
      this.noteOffered(session);
      this.keepRecord(session);
      session.seen = session.connection!.welcome.headSeq;
      this.watchFork(session, []);
      this.setLink(session, 'attached');
      this.publish(session);
    } else if (frame.type === 'replay') {
      for (const entry of frame.events) session.view = foldAgentEvent(session.view, entry);
      this.noteOffered(session);
      this.keepRecord(session);
      session.seen = session.connection!.welcome.headSeq;
      this.watchFork(session, frame.events.map((e) => e.event));
      this.setLink(session, 'attached');
      this.publish(session);
    } else if (frame.type === 'event') {
      const { type: _type, ...entry } = frame;
      if (entry.epoch !== session.view.epoch || entry.seq !== session.seen + 1) {
        // A gap on the live stream: attach again from what the helper holds.
        this.release(session);
        return this.reconnect(session);
      }
      session.seen = entry.seq;
      session.view = foldAgentEvent(session.view, entry);
      // `session`: the harness's own session id (a Codex thread id exists only once the thread started), which the
      // by-session record is kept under.
      if (entry.event.type === 'settings' || entry.event.type === 'session') this.keepRecord(session);
      if (entry.event.type === 'settings' || entry.event.type === 'models') this.noteOffered(session);
      this.watchFork(session, [entry.event]);
      this.listener?.({ projectId: session.projectId, agentId: session.agentId, ...entry });
      this.publish(session);
    }
  }

  private of(ref: PaneRef): Session {
    const session = this.held(ref);
    if (!session) throw new Error('agent session not found');
    return session;
  }

  /**
   * The session `ref` names, when main holds it for that project. One harness session on a host has one view, held
   * for the project that attached it; another project naming it gets nothing (it is not that project's tab).
   */
  private held(ref: PaneRef): Session | undefined {
    const session = this.sessions.get(this.keyOf(ref));
    return session && session.projectId === ref.projectId ? session : undefined;
  }

  private async issue(ref: PaneRef, command: Command, timeoutMs?: number): Promise<AgentReply> {
    const session = this.of(ref);
    const connection = session.connection;
    if (!connection) throw new Error('the agent session is not attached');
    const id = (this.commandId += 1);
    return new Promise<AgentReply>((resolve) => {
      const timer = setTimeout(() => done({ ok: false, error: NO_ANSWER }), timeoutMs ?? this.deps.replyTimeoutMs ?? REPLY_TIMEOUT_MS);
      timer.unref?.();
      const done = (r: AgentReply): void => {
        clearTimeout(timer);
        session.replies.delete(id);
        resolve(r);
      };
      session.replies.set(id, done);
      connection.send({ id, ...command } as CommandFrame);
    });
  }

  private settleAll(session: Session): void {
    for (const done of [...session.replies.values()]) {
      done({ ok: false, error: CONNECTION_CLOSED });
    }
  }
}

const CONNECTION_CLOSED = 'the connection to the agent session closed';

/** The address of a held session, with the host it runs on. */
const refOf = (session: Session): PaneRef & { hostId: string } => ({
  projectId: session.projectId,
  agentId: session.agentId,
  hostId: session.hostId,
});

/** The harness's session id is what a later attach resumes: a write that fails is tried again. */
async function recordSession(client: BrokerClient, id: string, sessionId: string, currentView: () => boolean, startedAt?: string): Promise<void> {
  for (let attempt = 0; attempt < 4 && currentView(); attempt++) {
    try {
      await client.setSession(id, sessionId, startedAt);
      return;
    } catch (err) {
      if (isNoSuchBroker(err)) return;
      await new Promise((r) => setTimeout(r, 200 * 2 ** attempt));
    }
  }
}

const isHarness = (v: string): v is HarnessId => (HARNESS_IDS as readonly string[]).includes(v);
/**
 * A harness that lets a second process open a session another one holds (Pi; agy, which then loses a turn): its starts
 * of one session id are serialized (`oneStart`). Claude and Codex are not held back.
 */
function refusesNothing(harness: HarnessId): boolean {
  switch (harness) {
    case 'pi':
    case 'agy':
    case 'grok':
      return true;
    case 'claude':
    case 'codex':
      return false;
    default:
      return unknownHarness(harness);
  }
}
/**
 * A record entry as start values of THIS harness only (AT36): an agy `{ agyLevel }` is never a Claude mode or a Codex
 * policy (an agy `default` would otherwise read as Claude's `default`), and a Claude, Codex or Pi entry is never an
 * agy level. Anything else is no record.
 */
function recordOf(harness: HarnessId | null, p: StartPermissions | undefined): StartPermissions | undefined {
  if (!p) return undefined;
  switch (harness) {
    case null:
      return undefined;
    case 'claude':
      return p.permissionMode !== undefined ? p : undefined;
    case 'codex':
      return p.approvalPolicy !== undefined && p.sandbox !== undefined ? p : undefined;
    case 'pi':
      return p.toolAccess !== undefined ? p : undefined;
    case 'agy':
      return p.agyLevel !== undefined ? p : undefined;
    case 'grok':
      return undefined;
    default:
      return unknownHarness(harness);
  }
}
/** The view holds a turn: its harness has a conversation a resume can find. */
const conversed = (view: AgentView): boolean => view.entries.some((e) => e.type === 'user' || e.type === 'item');
const resumable = (sessionId: string): boolean => sessionId !== '' && !sessionId.startsWith(PENDING_PREFIX);
