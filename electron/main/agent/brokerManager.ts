/**
 * Harness panel sessions (experimental). A session belongs to the helper's broker (H12, H13):
 * the harness binary and its frame ring live there, and main keeps only a VIEW of it, a
 * {@link BrokerHost} (the session engine over a broker-mode adapter) and the fold of its
 * events for a (re)mounting tab. Nothing main holds is needed to find, stop, reap or restore
 * a session: `agent-list` finds them, `agent-stop` ends them, and attaching again rebuilds
 * the view from the ring. Detaching (disconnect, eviction, quit, crash) closes the view and
 * changes nothing in the helper; only closing a tab, a restart and an isolated run's quit end
 * a session. Every method is addressed by an explicit `(projectId, agentId)`; main keys the session it holds by
 * `(hostId, agentId)` (the host the project's agent sessions run on, `hostOf`), so one harness session on one host
 * has one view (docs/ARCHITECTURE.md "Unified Terminal and Agent Tabs").
 *
 * Which project a broker belongs to is its window record's (`windowRegistry.ts`); the project a broker stores is only
 * its origin label, used when it has no record (one an older build started). The single-writer lookup
 * (`liveHolder`) matches per host, never by the stored project: after a move or an import the broker still carries
 * its origin, and a project-keyed lookup would start a second writer.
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
  DEFAULT_AGENT_PERMISSIONS,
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
import { AGY_OFFERED_MODES, DEFAULT_AGY_LEVEL, isAgyLevel, isAgySessionId, type AgyLevel } from '@shared/agent/agy';
import { agyStartDecision } from './host/agy/singleWriter';
import type { AgentImage } from '@shared/agent/images';
import type { AgentSessionAction } from '@shared/agent/sessionActions';
import { memoryPermissionRecord, parseStartPermissions, type PermissionRecord } from './permissionRecord';
import { piRefusal } from './host/pi/refusal';
import { conversationMark, ForkFailed, forkSource } from './fork';
import type { HarnessAdapter } from './host/adapter';
import { parseHarnessStatus, type ParsedHarnessStatus } from '@shared/agent/harnessStatus';
import { isNoSuchBroker, type BrokerClient, type BrokerListing, type BrokerSpec, type BrokerStopRecord } from './host/broker';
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
  /** What main sees of an attached session changed: its harness is `up` or has `ended`; `conversed` when its view holds a turn. */
  seen(ref: PaneRef, state: 'up' | 'ended', conversed: boolean): void;
  /**
   * Main is starting this session again on its project's connect (planned or in flight): it is shown `restoring`,
   * and nothing else may start or close it until that settles.
   */
  restoring?(ref: PaneRef): boolean;
  /** A session of the project being started again resumes this harness session. */
  restoringSession?(projectId: string, harness: HarnessId, sessionId: string): boolean;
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
  /** The project's helper (this machine's, or its host's), for everything except a start. Throws when it cannot be reached now. */
  client: (projectId: string) => BrokerClient;
  /** Whether the directory exists where the project runs; local files by default. */
  isDirectory?: (projectId: string, root: string) => Promise<boolean>;
  /** The helper for a start: the harness inherits the project's callback environment from it. */
  startClient: (projectId: string) => Promise<BrokerClient>;
  adapter: (harness: HarnessId) => HarnessAdapter;
  /** The Preferences default a session starts with when it has no choice of its own (today's behaviour if absent). */
  permissions?: () => AgentPermissions;
  /** Each session's confirmed permission values, kept across app runs (in memory when absent). */
  permissionRecord?: PermissionRecord;
  /** The app's memory of the project's agent tabs (nothing is remembered when absent). */
  memory?: SessionMemory;
  /**
   * The host the project's agent sessions run on (`local` or a host record id; in P4.4 the project's home). The
   * key of every session main holds. All projects on this machine when absent.
   */
  hostOf?: (projectId: string) => string;
  /** The window records: which project an agent on a host belongs to; null when it has none (then its origin label). */
  windows?: { owner(hostId: string, agentId: string): string | null };
  /**
   * The Preferences idle period a NEW broker is started with, as the helper's `idleMinutes` (0: its default; see
   * `AGENT_IDLE_NEVER`). Read at each start; a running broker keeps the one it was started with.
   */
  idleMinutes?: () => number;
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
  /** How long a fork waits for its new session to run (60 s by default). */
  forkStartMs?: number;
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

/** One harness session of one project: one harness tab. */
export interface PaneRef {
  projectId: string;
  agentId: string;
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
  /** The key main holds it under: `(hostId, agentId)` as resolved when it was attached. */
  key: string;
  link: AgentLink;
  linkDetail: string | null;
  harness: HarnessId | null;
  root: string;
  view: AgentView;
  connection: ViewConnection | null;
  host: BrokerHost | null;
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
const NO_ANSWER = 'the agent session did not answer';
/** A Codex session's id before its thread exists; never something to resume. */
const PENDING_PREFIX = 'pending-';
const key = (hostId: string, agentId: string): string => `${hostId} ${agentId}`;
/** A Claude, Codex or Pi session the start found running in another project's tab (never a second writer). */
export const HELD_ELSEWHERE = 'this conversation is open in a tab of another project; use that tab';
/** An agy restart whose session another tab's broker runs: never started a second time. */
export const HELD_ELSEWHERE_TAB = 'this Antigravity conversation is running in another tab; use that tab, or close it first';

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
    default:
      return unknownHarness(harness);
  }
}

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
    default:
      return unknownHarness(harness);
  }
}

/** What a launch is started with. */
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
  /** The last start of each Pi or agy session id (`oneStart`). */
  private readonly piStarts = new Map<string, Promise<void>>();
  /** Resumes in flight from `start`, by `harness sessionId` (any project): the archive/delete gate refuses those. */
  private readonly resuming = new Map<string, number>();
  private commandId = 0;
  /** Monotonic over this run (never reset by a detach), so a consumer can drop stale or duplicate statuses. */
  private attentionRev = 0;
  /** The helper's stop records already shown (`id stoppedAt`), this run: each is told once (contract point 9). */
  private readonly shownStops = new Set<string>();
  /** By session key: what the next view of the agent id tells (an agy stop main asked for reached SIGKILL). */
  private readonly stopNotices = new Map<string, string>();

  private readonly record: PermissionRecord;

  constructor(private readonly deps: BrokerManagerDeps) {
    this.record = deps.permissionRecord ?? memoryPermissionRecord();
    this.agyUsage = new AgyUsageReader(deps.agyLimitsMinMs);
  }

  /**
   * agy's plan limits for a view of `projectId`: the newest read of its host. `agy usage` runs only when the host's
   * `harness.yaml` names an agy limit (D2): the config read that decides is part of the bounded read. A config that
   * cannot be read now fails the read (the figures shown stay, asked again after the bound); only a host with no file,
   * or a file naming no agy limit, is "not wanted".
   */
  private agyLimits(projectId: string, now: number): AgyUsageRead {
    return this.agyUsage.read(this.hostOf(projectId), now, async () => {
      const r = await this.deps.client(projectId).harnessConfig();
      const status = r.found ? parseHarnessStatus(r.text) : { config: null, notices: [] };
      return agyLimitsWanted(status) ? this.deps.client(projectId).agyUsage() : null;
    });
  }

  /** The host the project's agent sessions run on; a project whose host cannot be read now is a scope of its own. */
  private hostOf(projectId: string): string {
    try {
      return this.deps.hostOf?.(projectId) ?? LOCAL_HOST_ID;
    } catch (err) {
      this.deps.warn?.(`agent session host not read: ${errorText(err)}`);
      return `unresolved ${projectId}`;
    }
  }

  /** The key of the session `ref` names: `(hostId, agentId)`. */
  private keyOf(ref: PaneRef): string {
    return key(this.hostOf(ref.projectId), ref.agentId);
  }

  /** The project a listed broker belongs to: its window record's, else the project it stores (its origin). */
  private ownerOf(b: BrokerListing, hostId: string): string {
    let owner: string | null = null;
    try {
      owner = this.deps.windows?.owner(hostId, b.id) ?? null;
    } catch (err) {
      this.deps.warn?.(`agent window record not read: ${errorText(err)}`);
    }
    return owner ?? b.projectId;
  }

  /** Whether a broker the project's helper lists is one of the project's sessions. */
  private belongs(b: BrokerListing, projectId: string): boolean {
    return this.ownerOf(b, this.hostOf(projectId)) === projectId;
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
  async watchProject(projectId: string): Promise<AgentStatusEntry[]> {
    for (const host of await this.list(projectId)) this.attach({ projectId, agentId: host.agentId });
    return this.statuses(projectId);
  }

  /** The current status of every session main holds for the project. */
  statuses(projectId: string): AgentStatusEntry[] {
    const out: AgentStatusEntry[] = [];
    for (const s of this.sessions.values()) {
      if (s.projectId === projectId && s.attention) out.push({ agentId: s.agentId, attention: s.attention });
    }
    return out;
  }

  /** The Preferences default for a harness, as start values. */
  private defaults(harness: HarnessId): StartPermissions {
    return startPermissionsFor(harness, this.deps.permissions?.() ?? DEFAULT_AGENT_PERMISSIONS);
  }

  /**
   * What a session this app did not just launch resumes with (a reattach, or a restart): what its
   * view shows, else the confirmed record. Else nothing is known, and it never loosens a live
   * session: Claude `default` (a reattach ignores it and keeps the mode the binary reports), Codex
   * the strictest values (`strict`: the pane says so, and the user can change them).
   */
  private restorePermissions(
    session: Pick<Session, 'view' | 'agentId'> | { view: null; agentId: string },
    harness: HarnessId,
  ): { permissions: StartPermissions; strict: boolean } {
    if (harness === 'pi') return this.piPermissions(session.agentId);
    if (harness === 'agy') return this.agyPermissions(session.agentId);
    const known = (session.view ? viewPermissions(session.view, harness) : null) ?? recordOf(harness, this.record.get(session.agentId));
    if (known) return { permissions: known, strict: false };
    switch (harness) {
      case 'claude':
        return { permissions: { permissionMode: DEFAULT_AGENT_PERMISSIONS.claude.permissionMode }, strict: false };
      case 'codex':
        return { permissions: { approvalPolicy: CODEX_APPROVAL_POLICIES[0], sandbox: CODEX_SANDBOXES[0] }, strict: true };
      default:
        return unknownHarness(harness);
    }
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
   * session's own record. No record is Ask, never the Preferences default (which may be Skip permissions); a record
   * that cannot be read, or holds no agy level, is Ask with a notice (`strict`). So a restore, a restart or a
   * reattach never enters Skip permissions without that session's own record (proposal "Which level a start uses").
   */
  agyPermissions(agentId: string): { permissions: StartPermissions; strict: boolean } {
    const entry = this.record.inspect(agentId);
    if (entry.state === 'none') return { permissions: { agyLevel: DEFAULT_AGY_LEVEL }, strict: false };
    if (entry.state === 'valid' && isAgyLevel(entry.permissions.agyLevel)) return { permissions: { agyLevel: entry.permissions.agyLevel }, strict: false };
    return { permissions: { agyLevel: DEFAULT_AGY_LEVEL }, strict: true };
  }

  /** The view's permission values are what a later reattach resumes with: keep the record in step. */
  private keepRecord(session: Session): void {
    if (!session.harness) return;
    const p = viewPermissions(session.view, session.harness);
    if (p && JSON.stringify(p) !== JSON.stringify(this.record.get(session.agentId))) this.record.set(session.agentId, p);
  }

  /**
   * Start a new session in the helper and attach to it. Resolves with its agent id once it is running. A resume of
   * a harness session a live session already runs attaches to that session instead (see `liveHolder`).
   */
  async start(req: { projectId: string; harness: HarnessId; root: string; resume?: string; title: string }): Promise<string> {
    if (!req.resume) return this.startSession(req);
    const k = `${req.harness} ${req.resume}`;
    this.resuming.set(k, (this.resuming.get(k) ?? 0) + 1);
    try {
      return await this.startSession(req);
    } finally {
      const n = (this.resuming.get(k) ?? 1) - 1;
      if (n > 0) this.resuming.set(k, n);
      else this.resuming.delete(k);
    }
  }

  /** A resume of the harness session is in flight in `start` (any project of this run). */
  resumeStarting(harness: HarnessId, sessionId: string): boolean {
    return this.resuming.has(`${harness} ${sessionId}`);
  }

  /**
   * Every broker of this profile the project's helper lists, of ANY project (its host's helper serves them all): the
   * harness sessions they hold. Rejects when the helper cannot be asked.
   */
  async brokerSessions(projectId: string): Promise<Array<{ harness: string; sessionId: string | null }>> {
    return (await this.deps.client(projectId).list()).map((b) => ({ harness: b.harness, sessionId: b.sessionId || null }));
  }

  private async startSession(req: { projectId: string; harness: HarnessId; root: string; resume?: string; title: string }): Promise<string> {
    // Its own tab is starting that harness session again right now: a second process would race it.
    if (req.resume && this.memoryAsks(() => this.deps.memory?.restoringSession?.(req.projectId, req.harness, req.resume!))) {
      throw new Error('this conversation is being started again in its own tab; use that tab');
    }
    if (req.harness === 'pi' && req.resume !== undefined && !isPiSessionId(req.resume)) throw new Error('not a Pi session id');
    if (req.harness === 'agy' && req.resume !== undefined && !isAgySessionId(req.resume)) throw new Error(NOT_AGY_SESSION);
    await this.checkDirectory(req.projectId, req.root);
    return this.oneStart(req.projectId, req.harness, req.resume, async () => {
      const holder = req.resume ? await this.liveHolder(req.projectId, req.harness, req.root, req.resume) : null;
      if (holder) {
        // Another project's tab runs it: shown there, never started a second time (nor viewed twice on one host).
        if (holder.owner !== req.projectId) throw new Error(HELD_ELSEWHERE);
        // The conversation goes on in the session that already runs it: nothing is started or stopped.
        this.attach({ projectId: req.projectId, agentId: holder.agentId });
        return holder.agentId;
      }
      const agentId = randomUUID();
      // A new Pi session starts at full access (D7): main chooses it, the renderer never names a level. An agy
      // RESUME under this new agent id is not a new session: it starts at Ask, never the Preferences default (which
      // may be Skip permissions), and that is the new agent id's record (`newAgent`).
      const permissions = req.harness === 'agy' && req.resume !== undefined ? { agyLevel: DEFAULT_AGY_LEVEL } : this.defaults(req.harness);
      await this.launch(req.projectId, agentId, { ...req, permissions, newAgent: true });
      this.attach({ projectId: req.projectId, agentId });
      return agentId;
    });
  }

  /**
   * One start at a time per session id of a harness that refuses nothing when a second process opens a session (Pi,
   * and agy, which lost a turn to a second writer [P]): a second start waits for the first, then finds its broker
   * through `liveHolder` and attaches to it instead of launching. Claude and Codex starts are not held back here.
   */
  private oneStart<T>(projectId: string, harness: HarnessId, sessionId: string | undefined, work: () => Promise<T>): Promise<T> {
    if (!refusesNothing(harness) || !sessionId) return work();
    // Per host: two projects on one host must not open one session at once either.
    const k = `${key(this.hostOf(projectId), sessionId)} ${harness}`;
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
   */
  private async liveHolder(
    projectId: string,
    harness: HarnessId,
    root: string,
    resume: string,
  ): Promise<{ agentId: string; owner: string } | null> {
    let listed: BrokerListing[];
    try {
      listed = await this.deps.client(projectId).list();
    } catch (err) {
      // agy: the listing is the only guard against a second writer, which loses a turn silently (decision U4). No
      // listing refuses the start, retryable; Claude, Codex and Pi start as before.
      if (harness === 'agy') return this.agyHolder(projectId, err instanceof Error ? err : new Error(errorText(err)), root, resume);
      return null;
    }
    if (harness === 'agy') return this.agyHolder(projectId, listed, root, resume);
    const found = listed.find(
      (b) =>
        b.harness === harness &&
        b.root === root &&
        b.sessionId === resume &&
        b.live &&
        !b.exited &&
        BROKER_ID_RE.test(b.id),
    );
    return found ? { agentId: found.id, owner: this.ownerOf(found, this.hostOf(projectId)) } : null;
  }

  /** {@link liveHolder} for agy: P2's fail-closed decision over the host's listing (or the error that it could not be read). */
  private agyHolder(projectId: string, listed: BrokerListing[] | Error, root: string, resume: string): { agentId: string; owner: string } | null {
    const decision = agyStartDecision(listed, { root, sessionId: resume });
    if (decision.kind === 'refuse') throw new Error(decision.message);
    if (decision.kind === 'launch' || listed instanceof Error) return null;
    const found = listed.find((b) => b.id === decision.id);
    if (!found || !BROKER_ID_RE.test(found.id)) throw new Error('the Antigravity session that holds this conversation has an id the cockpit does not accept');
    return { agentId: found.id, owner: this.ownerOf(found, this.hostOf(projectId)) };
  }

  /** The project's sessions in the helper (live, or whose binary ended), oldest first: one tab each. */
  async list(projectId: string): Promise<AgentHostInfo[]> {
    return (await this.listed(projectId)).map(({ live: _live, exited: _exited, ...host }) => host);
  }

  /**
   * {@link list}, with whether each broker is there and whether its harness has ended. `listing` is the helper's
   * answer to use (default: a listing of its own, through the project's client); a restore pass passes one it may
   * share with the other projects of the host (`SharedListing`). Either way only this project's sessions are kept:
   * those whose window record is the project's, and those with no record that the project started (their origin).
   */
  async listed(
    projectId: string,
    listing: () => Promise<BrokerListing[]> = () => this.deps.client(projectId).list(),
  ): Promise<ListedSession[]> {
    return (await listing())
      .filter((b) => isHarness(b.harness) && this.belongs(b, projectId))
      .map((b) => ({
        agentId: b.id,
        harness: b.harness as HarnessId,
        root: b.root,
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
  async harnessStatus(projectId: string): Promise<ParsedHarnessStatus> {
    try {
      const r = await this.deps.client(projectId).harnessConfig();
      return r.found ? parseHarnessStatus(r.text) : { config: null, notices: [] };
    } catch {
      return { config: null, notices: [] };
    }
  }

  /**
   * The earlier sessions of a directory, read by the project's helper (a read only): a remote project's host, and Pi's
   * session files on either side (Pi has no listing command of its own). `archived`: only the archived ones.
   */
  async hostSessions(projectId: string, harness: HarnessId, cwd: string, opts?: { archived?: boolean }): Promise<AgentSessionInfo[]> {
    return this.deps.client(projectId).threads(harness, cwd, opts);
  }

  /** Archive, unarchive or delete an earlier session of a directory through the project's helper. */
  async hostSessionAction(
    projectId: string,
    req: { harness: HarnessId; cwd: string; sessionId: string; action: AgentSessionAction; archived: boolean },
  ): Promise<void> {
    await this.deps.client(projectId).threadAction(req.harness, req.cwd, req.sessionId, req.action, req.archived);
  }

  /** Flag the sessions this profile's helper runs. */
  async markCockpit(projectId: string, harness: HarnessId, sessions: AgentSessionInfo[]): Promise<AgentSessionInfo[]> {
    let listed: BrokerListing[] = [];
    try {
      listed = await this.deps.client(projectId).list();
    } catch {
      /* no helper: nothing is flagged */
    }
    const own = new Set(listed.filter((b) => b.harness === harness).map((b) => b.sessionId));
    return sessions.map((s) => (own.has(s.id) ? { ...s, fromCockpit: true } : s));
  }

  /** Attach to the session, unless already attached or attaching. */
  attach(ref: PaneRef): void {
    if (!BROKER_ID_RE.test(ref.agentId)) throw new Error('invalid agentId');
    const k = this.keyOf(ref);
    const cur = this.sessions.get(k);
    if (cur && cur.projectId !== ref.projectId) throw new Error('this agent session belongs to another project');
    if (cur && (cur.connection || cur.looping)) return;
    if (cur) this.detach(ref);
    const session: Session = {
      key: k,
      projectId: ref.projectId,
      agentId: ref.agentId,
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

  setModel(ref: PaneRef, model: string): Promise<AgentReply> {
    return this.issue(ref, { op: 'model', model });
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

  /**
   * Who else holds the harness session (`rewind.ts`): live brokers the project's helper lists for another agent id
   * (any project on that host), and views main holds of it this run under another key. Rejects when the helper
   * cannot be asked.
   */
  async otherHolders(ref: PaneRef, harness: HarnessId, sessionId: string): Promise<number> {
    const listed = await this.deps.client(ref.projectId).list();
    const brokers = listed.filter((b) => b.harness === harness && b.sessionId === sessionId && b.live && !b.exited && b.id !== ref.agentId);
    const own = this.keyOf(ref);
    const views = [...this.sessions.values()].filter((s) => s.key !== own && s.harness === harness && s.view.session?.sessionId === sessionId);
    return brokers.length + views.length;
  }

  /** Set, clear, read or resume the thread's goal; the reply's note says what it is now. */
  goal(ref: PaneRef, action: AgentGoalAction, objective?: string): Promise<AgentReply> {
    return this.issue(ref, action === 'set' ? { op: 'goal', action, objective: objective ?? '' } : { op: 'goal', action });
  }

  async setSetting(ref: PaneRef, setting: string, value: string): Promise<AgentReply> {
    const reply = await this.issue(ref, { op: 'setting', setting, value });
    // A permission change the session took (main's confirm and consent gate ran before this) is
    // what a later reattach resumes with.
    const session = this.held(ref);
    if (reply.ok && session?.harness && PERMISSION_SETTING_IDS.includes(setting)) {
      // agy: the record is the level the user picked (an adopted stricter mode never replaces it).
      const base =
        session.harness === 'agy'
          ? {}
          : (viewPermissions(session.view, session.harness) ?? recordOf(session.harness, this.record.get(ref.agentId)) ?? this.defaults(session.harness));
      const next = parseStartPermissions({
        ...base,
        ...(setting === PERMISSION_SETTING.claude ? { permissionMode: value } : {}),
        // A Codex preset (or the current custom value) sets all three at once.
        ...(setting === PERMISSION_SETTING.codex ? (codexPermissionsOfChoice(value) ?? {}) : {}),
        ...(setting === PERMISSION_SETTING.agy && session.harness === 'agy' ? { agyLevel: value } : {}),
      });
      if (next && recordOf(session.harness, next)) this.record.set(ref.agentId, next);
    }
    return reply;
  }

  /**
   * Change a Pi session's tool level: a restart of Pi on the same session, because tools are launch arguments
   * (proposal "Tool access"). Only while the session is idle. In order: (1) the directory is checked again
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
    if (this.isRestoring(ref)) throw new Error('this agent session is being started again');
    if (session.link !== 'attached' || session.view.state !== 'idle') {
      throw new Error("Pi's tools can be changed only while the session is idle");
    }
    const sessionId = session.view.session?.sessionId;
    if (!isPiSessionId(sessionId)) throw new Error('this Pi session has no session id yet');
    const known = session.root;
    const talked = conversed(session.view);
    await this.exclusive(ref, () =>
      this.oneStart(ref.projectId, 'pi', sessionId, async () => {
        const root = authorize ? await authorize('pi', known) : known;
        await this.checkDirectory(ref.projectId, root);
        const prepared = await this.prepareLaunch(ref.projectId, 'pi', root);
        const listed = await this.deps.client(ref.projectId).list();
        const title = listed.find((b) => b.id === ref.agentId)?.title ?? '';
        try {
          await this.stopInHelper(ref);
          this.detachStopped(ref);
          await this.waitGone(ref);
          this.record.set(ref.agentId, { toolAccess: value });
          await this.startPrepared(ref.projectId, ref.agentId, prepared, {
            harness: 'pi',
            root,
            title,
            permissions: { toolAccess: value },
            resume: sessionId,
            ...(talked ? { conversed: true } : {}),
          });
        } finally {
          this.attach(ref); // running again, or not running with its tab's restart
        }
      }),
    );
    return { ok: true };
  }

  /**
   * Change an agy session's level. Plan, Ask and Accept edits are agy's own modes, applied at once by the adapter
   * (`session/set_mode`). Skip permissions is the launch flag `--dangerously-skip-permissions`, so entering it, and any
   * change while agy runs with it, is a restart of agy on the same session, Pi's `setToolAccess` sequence: only while
   * idle; (1) the directory is checked again (`authorize`: consent); (2) the broker is stopped (the helper cancels an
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
    // Leaving Skip permissions: only a mode the session offers (never Auto: withheld).
    if (value !== 'skip-permissions' && !(AGY_OFFERED_MODES as readonly string[]).includes(value)) throw new Error('that level is not on offer');
    if (value !== 'skip-permissions' && shown && !shown.choices.some((c) => c.id === value)) throw new Error('that level is not on offer for this session');
    if (this.isRestoring(ref)) throw new Error('this agent session is being started again');
    if (session.link !== 'attached' || session.view.state !== 'idle') {
      throw new Error('Skip permissions is a launch flag: it can be changed only while the Antigravity session is idle');
    }
    const sessionId = session.view.session?.sessionId;
    if (!isAgySessionId(sessionId)) throw new Error('this Antigravity session has no session id yet');
    const known = session.root;
    const level: AgyLevel = value;
    await this.exclusive(ref, () =>
      this.oneStart(ref.projectId, 'agy', sessionId, async () => {
        const root = authorize ? await authorize('agy', known) : known;
        await this.checkDirectory(ref.projectId, root);
        const prepared = await this.prepareLaunch(ref.projectId, 'agy', root);
        const listed = await this.deps.client(ref.projectId).list();
        const title = listed.find((b) => b.id === ref.agentId)?.title ?? '';
        try {
          await this.stopInHelper(ref);
          this.detachStopped(ref);
          await this.waitGone(ref);
          this.record.set(ref.agentId, { agyLevel: level });
          await this.startPrepared(ref.projectId, ref.agentId, prepared, {
            harness: 'agy',
            root,
            title,
            permissions: { agyLevel: level },
            resume: sessionId,
            conversed: true,
          });
        } finally {
          this.attach(ref); // running again, or not running with its tab's restart
        }
      }),
    );
    return { ok: true };
  }

  /** Until the helper no longer lists the session (its broker and harness are gone). */
  private async waitGone(ref: PaneRef, timeoutMs = 10_000): Promise<void> {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const found = (await this.deps.client(ref.projectId).list()).find((b) => b.id === ref.agentId && b.live && !b.exited);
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
    const root = await authorize(source.harness, source.root);
    // Never another directory: consent resolves the path again, and a path that now resolves elsewhere is refused.
    if (root !== source.root) throw new Error("this session's directory now resolves to another path; it was not forked");
    await this.checkDirectory(ref.projectId, root);
    // Again after the awaits: a turn may have started, the session gone or changed meanwhile.
    const session = this.of(ref);
    const now = forkSource(session, this.isRestoring(ref));
    if (now.sessionId !== source.sessionId || now.harness !== source.harness || now.root !== source.root) {
      throw new Error('the session changed while it was being forked; it was not forked');
    }
    // An agy fork always starts at Ask, as an agy resume under a new agent id does: never the source's Skip
    // permissions or any other level of its record (owner decision D1). Claude and Codex fork in the source's mode.
    const { permissions, strict } =
      source.harness === 'agy' ? { permissions: { agyLevel: DEFAULT_AGY_LEVEL }, strict: false } : this.restorePermissions(session, source.harness);
    // agy: the helper's short `agy acp` makes the fork (`session/fork`, never through a broker), then the new tab loads
    // it by id like a resume. A turn that ran meanwhile may have been copied half written: refused (the fork agy made
    // stays in agy's list, unused).
    const byId = source.harness === 'agy' ? await this.agyFork(ref, root, source.sessionId, conversationMark(session.view)) : undefined;
    const agentId = randomUUID();
    const next = { projectId: ref.projectId, agentId };
    const k = this.keyOf(next);
    const state: ForkState = {
      source: source.sessionId,
      sourceRef: { ...ref },
      started: false,
      turned: false,
      ownView: false,
      ...(byId ? { byId: true as const } : {}),
    };
    const ran = new Promise<void>((resolve, reject) => (state.settle = { resolve, reject }));
    this.forks.set(k, state);
    try {
      await this.launch(ref.projectId, agentId, {
        harness: source.harness,
        root,
        title,
        permissions,
        ...(strict ? { strictFallback: true } : {}),
        // agy: a new agent id whose record is Ask (`newAgent`), loading the fork agy made.
        ...(byId ? { resume: byId, newAgent: true } : { fork: source.sessionId }),
      });
    } catch (err) {
      this.forks.delete(k);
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
  private async agyFork(ref: PaneRef, root: string, sessionId: string, mark: string): Promise<string> {
    const forkId = await (await this.deps.startClient(ref.projectId)).agyFork(root, sessionId);
    const after = this.of(ref);
    forkSource(after, this.isRestoring(ref));
    // The mark names the view's session too: another session there refuses as a turn does.
    if (conversationMark(after.view) !== mark) {
      throw new Error('a turn ran in the session while it was being forked; it was not forked');
    }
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
    // A close's stop that had to kill agy: no tab is left to tell, so it is logged (`noteKilledStop`, once).
    if (session?.harness === 'agy') await this.noteKilledStop(ref, this.deps.client(ref.projectId));
    this.stopNotices.delete(this.keyOf(ref));
    this.own.delete(this.keyOf(ref));
    this.forks.delete(this.keyOf(ref));
    this.record.delete(ref.agentId);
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
   * The agent's window moved to another project on the same host (step 4, P4.6; its record already says so): the view
   * held under the old project is dropped (the broker keeps running and keeps the project it stores), that project's
   * status entry ends, and this run's own sessions name the new project. The new project attaches as usual.
   */
  moveView(ref: PaneRef, toProjectId: string): void {
    this.detach(ref);
    this.statusListener?.({ projectId: ref.projectId, agentId: ref.agentId, attention: null });
    const k = this.keyOf(ref);
    if (this.own.has(k)) this.own.set(k, { projectId: toProjectId, agentId: ref.agentId });
  }

  /** A disconnect or an eviction: detach only. */
  detachProject(projectId: string): void {
    for (const [k, session] of [...this.sessions]) {
      if (session.projectId === projectId) this.drop(k);
    }
  }

  /** App quit or crash: detach only. */
  detachAll(): void {
    for (const k of [...this.sessions.keys()]) this.drop(k);
  }

  /** Whether this run started sessions it has not closed. */
  ownCount(): number {
    return this.own.size;
  }

  /** An isolated run's quit: stop the sessions this run started, and no other. */
  async stopAllOwn(): Promise<void> {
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
      const listed = await this.deps.client(ref.projectId).list();
      const found = listed.find((b) => b.id === ref.agentId && this.belongs(b, ref.projectId));
      // A session the helper no longer has is known from the app's memory of its tab.
      const kept = this.deps.memory?.recall(ref) ?? null;
      const harness = session.harness ?? (found && isHarness(found.harness) ? found.harness : null) ?? kept?.harness ?? null;
      const known0 = session.root || found?.root || kept?.root || '';
      if (!harness || !known0) throw new Error('this agent session cannot be restarted: it is not known');
      const root = authorize ? await authorize(harness, known0) : known0;
      // Before anything changes: a restart that cannot start must leave the session as it is.
      await this.checkDirectory(ref.projectId, root);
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
      const prepared = await this.prepareLaunch(ref.projectId, harness, root);
      const resume = ran && known ? known : undefined;
      await this.oneStart(ref.projectId, harness, resume, async () => {
        // agy refuses nothing: a broker of another tab (any project on the host) that holds the session is a second writer.
        if (harness === 'agy' && resume) await this.refuseAgyHeldElsewhere(ref, root, resume);
        if (found) await this.stopInHelper(ref);
        this.detachStopped(ref);
        await this.startPrepared(ref.projectId, ref.agentId, prepared, {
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
    return this.exclusive(ref, () => this.oneStart(ref.projectId, kept.harness, kept.sessionId, async () => {
      const listed = await this.deps.client(ref.projectId).list();
      const found = listed.find((b) => b.id === ref.agentId);
      if (found && !this.belongs(found, ref.projectId)) throw new Error('this agent session belongs to another project');
      if (found?.live) {
        this.attach(ref);
        return 'held';
      }
      const elsewhere =
        kept.harness !== 'agy' &&
        listed.some(
          (b) =>
            b.id !== ref.agentId &&
            this.belongs(b, ref.projectId) &&
            b.harness === kept.harness &&
            b.sessionId === kept.sessionId &&
            b.live &&
            !b.exited,
        );
      if (elsewhere) return 'elsewhere';
      const root = authorize ? await authorize(kept.harness, kept.root) : kept.root;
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
      await this.checkDirectory(ref.projectId, root);
      const { permissions, strict } = this.restorePermissions({ view: null, agentId: ref.agentId }, kept.harness);
      const prepared = await this.prepareLaunch(ref.projectId, kept.harness, root);
      if (found) await this.stopInHelper(ref);
      this.detachStopped(ref);
      await this.startPrepared(ref.projectId, ref.agentId, prepared, {
        harness: kept.harness,
        root,
        title: kept.title,
        permissions,
        ...(strict ? { strictFallback: true } : {}),
        resume: kept.sessionId,
        conversed: true,
      });
      this.attach(ref);
      return 'started' as const;
    }));
  }

  /** An agy session another agent id runs on this host (any project), listed again now: refused, never a second writer. */
  private async refuseAgyHeldElsewhere(ref: PaneRef, root: string, sessionId: string): Promise<void> {
    let listed: BrokerListing[] | Error;
    try {
      listed = (await this.deps.client(ref.projectId).list()).filter((b) => b.id !== ref.agentId);
    } catch (err) {
      listed = err instanceof Error ? err : new Error(errorText(err));
    }
    const decision = agyStartDecision(listed, { root, sessionId });
    if (decision.kind === 'refuse') throw new Error(decision.message);
    if (decision.kind === 'attach') throw new Error(HELD_ELSEWHERE_TAB);
  }

  /** One restart or start-again per agent id at a time: a second is refused, never queued behind the first. */
  private async exclusive<T>(ref: PaneRef, work: () => Promise<T>): Promise<T> {
    const k = this.keyOf(ref);
    if (this.starting.has(k)) throw new Error(START_IN_FLIGHT);
    this.starting.add(k);
    try {
      return await work();
    } finally {
      this.starting.delete(k);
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
  async collect(projectId: string): Promise<void> {
    await this.deps.client(projectId).collect();
  }

  private async checkDirectory(projectId: string, root: string): Promise<void> {
    const ok = this.deps.isDirectory
      ? await this.deps.isDirectory(projectId, root)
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
  private async launch(
    projectId: string,
    agentId: string,
    o: LaunchOptions,
  ): Promise<void> {
    await this.startPrepared(projectId, agentId, await this.prepareLaunch(projectId, o.harness, o.root), o);
  }

  /** What can fail before anything is started or stopped: the Codex trust decision, and the helper to start in. */
  private async prepareLaunch(
    projectId: string,
    harness: HarnessId,
    root: string,
  ): Promise<{ client: BrokerClient; plan: Awaited<ReturnType<BrokerClient['trustPlan']>> | null }> {
    const client = await this.deps.startClient(projectId);
    // Codex: the trust decision comes first, because the app-server is started with its override.
    // The helper makes it, next to the binary, so a remote helper reads its own codex config.
    switch (harness) {
      case 'codex':
        return { client, plan: await client.trustPlan(root) };
      case 'claude':
      case 'pi':
      case 'agy':
        return { client, plan: null };
      default:
        return unknownHarness(harness);
    }
  }

  private async startPrepared(
    projectId: string,
    agentId: string,
    ready: Awaited<ReturnType<BrokerAgentManager['prepareLaunch']>>,
    o: LaunchOptions,
  ): Promise<void> {
    if (!BROKER_ID_RE.test(agentId)) throw new Error('invalid agentId');
    const { client, plan } = ready;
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
    };
    // The default is never sent, so a helper older than the field starts every session as before.
    const idleMinutes = this.deps.idleMinutes?.() ?? 0;
    try {
      try {
        await client.start(agentId, idleMinutes !== 0 ? { ...spec, idleMinutes } : spec);
      } catch (err) {
        if (idleMinutes === 0 || !OLD_HELPER_IDLE.test(errorText(err))) throw err;
        // An older helper: the session starts with that helper's own idle period, never fails for the setting.
        this.deps.warn?.('the helper running this project is older and ignores the agent idle setting; this session keeps the default idle period');
        await client.start(agentId, spec);
      }
    } catch (err) {
      this.prepared.delete(agentId);
      const refused = o.harness === 'pi' ? piRefusal(errorText(err)) : null;
      if (refused) throw new Error(refused);
      if (o.harness === 'agy' && OLD_HELPER_AGY.test(errorText(err))) throw new Error(AGY_HELPER_TOO_OLD);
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
    this.own.set(this.keyOf({ projectId, agentId }), { projectId, agentId });
    // A Pi session's record is written only when the user picks a level (`setToolAccess`): no record is the default.
    // An agy agent id's record is written when the id is new (a new session: its Preferences level; a resume from
    // `start`: Ask), then only by the user's picks (`setSetting`, `setAgyLevel`, which writes it before this start): a
    // restart or a restore of an agent id main has reads it and never writes it, so an unreadable entry keeps reading
    // as Ask with its notice.
    if (o.harness !== 'pi' && (o.harness !== 'agy' || o.newAgent === true)) this.record.set(agentId, o.permissions);
    this.remember(() =>
      this.deps.memory?.started(
        { projectId, agentId },
        { harness: o.harness, root: o.root, sessionId: resumable(sessionId) ? sessionId : null, title: o.title, resumed: o.resume !== undefined },
      ),
    );
  }

  /** The tab memory says a turn was seen in this session. */
  private recalledConversed(session: Session): boolean {
    return this.memoryAsks(() => this.deps.memory?.recall({ projectId: session.projectId, agentId: session.agentId })?.conversed);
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
    const ref = { projectId: session.projectId, agentId: session.agentId };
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

  /** Stop the session in the helper. A broker that is already gone is stopped. */
  private async stopInHelper(ref: PaneRef): Promise<void> {
    const client = this.deps.client(ref.projectId);
    const found = (await client.list()).find((b) => b.id === ref.agentId);
    if (!found) return;
    if (!this.belongs(found, ref.projectId)) throw new Error('this agent session belongs to another project');
    this.deps.ends?.expectEnd(ref);
    try {
      await client.stop(ref.agentId);
    } catch (err) {
      if (!isNoSuchBroker(err)) {
        this.deps.ends?.cancelExpectEnd(ref);
        throw err;
      }
    }
    if (found.harness === 'agy') await this.noteKilledStop(ref, client);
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
      if (r.id !== ref.agentId || r.harness !== 'agy') continue;
      const seen = `${r.id} ${r.stoppedAt}`;
      if (this.shownStops.has(seen)) continue;
      this.shownStops.add(seen);
      this.deps.warn?.(`agy session ${r.id} did not stop in time and was killed (${r.stoppedAt})`);
      this.stopNotices.set(this.keyOf(ref), agyStopKilled(r.stoppedAt));
    }
  }

  /** The notice a stop record left for this session's view, told once the view is up (a load's replay resets it). */
  private tellStopNotice(session: Session, host: BrokerHost): void {
    const text = this.stopNotices.get(session.key);
    if (text === undefined || session.host !== host || host.session.status === 'ended') return;
    this.stopNotices.delete(session.key);
    host.session.note('warn', AGY_STOP_KILLED_CODE, text);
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
        const found = (await this.deps.client(session.projectId).list()).find(
          (b) => b.id === session.agentId && this.belongs(b, session.projectId),
        );
        if (!this.current(session)) return;
        if (!found || !isHarness(found.harness)) {
          this.prepared.delete(session.agentId);
          return this.notRunning(session);
        }
        if (await this.openView(session, found)) return;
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
      recalled = this.deps.memory?.recall({ projectId: session.projectId, agentId: session.agentId }) ?? null;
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
      this.deps.ends?.ended({ projectId: session.projectId, agentId: session.agentId }, why);
    } catch (err) {
      this.deps.warn?.(`session end not reported: ${errorText(err)}`);
    }
  }

  /** Open a view on a listed session. True once the view is attached. */
  private async openView(session: Session, found: BrokerListing): Promise<boolean> {
    const harness = found.harness as HarnessId;
    const prepared = this.prepared.get(session.agentId);
    // A fork that has not run yet is started as the fork by every view, never as a fresh session.
    const forked = this.forks.get(session.key);
    const fork = prepared?.fork ?? (forked && !forked.started && !forked.byId ? forked.source : undefined);
    if (forked) forked.ownView = fork === undefined;
    const adapter = this.deps.adapter(harness);
    // The first attach of a session started here sees everything; a restore starts at the tail. An agy view always
    // attaches from the ring's start: the turn state and the un-asked-action detection need every tool call's start
    // (a tail attach would miss one), and the session-state line says what of it is history (P2's hand-off).
    const from = prepared || harness === 'agy' ? 0 : Math.max(0, found.nextSeq - 1);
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
        // What the running app-server was started with, from the helper's record: not worked out
        // again (the user's config may have changed since, and nothing is spawned for it).
        const keys = found.trustKeys ?? [];
        const level = found.trustLevel;
        const override: Prepared['override'] = prepared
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
        launched = { allowBypass: found.allowBypass === true, agyUsage: (now) => this.agyLimits(session.projectId, now) };
        break;
      default:
        return unknownHarness(harness);
    }
    // A view of a fork that has not run yet shows the fork (its source's history), never the new session's own. agy
    // is never resumed by `resume`: the broker names its session (`sessionId`), which the adapter loads.
    const resume =
      harness === 'agy' ? undefined : prepared ? prepared.resume : fork ? undefined : resumable(found.sessionId) ? found.sessionId : undefined;
    // A launch from this run: what it was started with. Otherwise a reattach: see restorePermissions.
    const restored = prepared ? null : this.restorePermissions(session, harness);
    const permissions = prepared ? prepared.permissions : restored!.permissions;
    const strictFallback = prepared ? prepared.strictFallback === true : restored!.strict;
    const client = this.deps.client(session.projectId);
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
        if (sessionId !== found.sessionId) void recordSession(client, session.agentId, sessionId);
        if (resumable(sessionId)) this.sessionListener?.({ projectId: session.projectId, agentId: session.agentId }, sessionId);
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
      found = (await this.deps.client(session.projectId).list()).find((b) => b.id === session.agentId);
    } catch {
      known = false; // the helper could not be asked: that says nothing about the session
    }
    if (!this.current(session) || session.host !== host) return;
    // agy answered this view's load -32002 (it no longer has this conversation on this host): the tab is halted, never
    // started again by itself. The one exception to "the harness ended comes only from the helper's answer": it is
    // agy's own answer to the load, typed by the adapter (`sessionGone`, never an error's text), and it counts only when
    // the helper could be asked now (a view that ended with the helper unreachable says nothing).
    if (known && harnessGone && session.harness === 'agy') this.told(session, 'ended');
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
      this.keepRecord(session);
      session.seen = session.connection!.welcome.headSeq;
      this.watchFork(session, []);
      this.setLink(session, 'attached');
      this.publish(session);
    } else if (frame.type === 'replay') {
      for (const entry of frame.events) session.view = foldAgentEvent(session.view, entry);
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
      if (entry.event.type === 'settings') this.keepRecord(session);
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

/** The harness's session id is what a later attach resumes: a write that fails is tried again. */
async function recordSession(client: BrokerClient, id: string, sessionId: string): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await client.setSession(id, sessionId);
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
    default:
      return unknownHarness(harness);
  }
}
/** The view holds a turn: its harness has a conversation a resume can find. */
const conversed = (view: AgentView): boolean => view.entries.some((e) => e.type === 'user' || e.type === 'item');
const resumable = (sessionId: string): boolean => sessionId !== '' && !sessionId.startsWith(PENDING_PREFIX);
