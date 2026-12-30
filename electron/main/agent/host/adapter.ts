/**
 * The seam between the harness-agnostic session host and one harness. Harness
 * code lives only under `claude/`, `codex/` and `pi/`.
 *
 * Contract with the host: for a command the host forwards (`approve`, `answer`,
 * `decline`) the host emits `resolved`; an adapter emits `resolved` only for a
 * request IT settles (interrupt, stop, the harness withdrawing it). A command
 * that cannot be applied throws, leaving the request pending.
 */
import type {
  AgentEvent,
  AgentGoalAction,
  AgentRewindPreview,
  AgentSessionInfo,
  HarnessAvailability,
  HarnessCapabilities,
  HarnessId,
  McpAction,
  MentionSearch,
} from '@shared/agent/types';
import type { StartPermissions } from '@shared/agent/permissions';
import type { AgentImage } from '@shared/agent/images';
import type { AgentSessionAction } from '@shared/agent/sessionActions';
import type { BrokerClient } from './broker';
import type { AgyUsageSource } from './agy/limits';

export type Emit = (event: AgentEvent) => void;

/**
 * A `changeDirectory` that left the harness elsewhere than asked (or without its session record) and could not move it
 * back: the host stops the session rather than let it go on there.
 */
export class ChangeDirectoryStranded extends Error {}

export interface StartOptions {
  cwd: string;
  resume?: string;
  /** The pid leading the harness's process group. */
  onSpawn?: (pid: number) => void;
  /**
   * The permission mode to apply at start (the per-session choice, else the Preferences default).
   * Absent: today's behaviour (Claude `default`; Codex `on-request` in `workspace-write`).
   */
  permissions?: StartPermissions;
  /**
   * The binary runs in a helper broker (H13). `sessionId` is Claude's; `override` is
   * Codex's trust override (null: none needed; absent is refused, never assumed).
   */
  broker?: {
    client: BrokerClient;
    id: string;
    from: number;
    sessionId: string;
    override?: { key: string; level: 'trusted' | 'untrusted' } | null;
    /** Claude: the binary was started allowing bypass mode (`--allow-dangerously-skip-permissions`). */
    allowBypass?: boolean;
    /**
     * False: a view attaching again to a binary that was already running, which keeps the mode it
     * reports. Absent or true: the first view of a launch, held to the launch mode.
     */
    fresh?: boolean;
    /**
     * Codex: the session's mode was not known, so it resumes with the strictest values. Pi: its recorded tool level
     * could not be read, so it was started read-only.
     */
    strictFallback?: boolean;
    /** Pi: a turn was seen in this session, so a session that comes back with no messages lost its history. */
    conversed?: boolean;
    /**
     * A new session forked from this harness session of the same directory (a Fork, first view of its launch only).
     * Claude: the helper started the binary forking it (`--resume` of it, `--fork-session`, the new `sessionId`), and
     * its history is shown. Codex: the thread is forked with `thread/fork` instead of started. Never with `resume`.
     */
    fork?: string;
    /**
     * agy: main's reader of the host's plan limits (one per host, shared by every view on it; `agy/limits.ts`), which
     * reads only while the host's `harness.yaml` names an agy limit. Absent: no limits are read.
     */
    agyUsage?: AgyUsageSource;
  };
}

export interface HarnessAdapter {
  readonly harness: HarnessId;
  /**
   * The harness itself answered this view's open of its session that it no longer has that session (agy's -32002 to
   * `session/load`): main halts the tab, never starting it again by itself. A typed signal of the adapter, never read
   * from an error's text. Absent: the harness never says so.
   */
  sessionGone?(): boolean;
  /**
   * grok: the child session ids (a subagent's own session inside this conversation) the harness named to this view.
   * Main never opens one on its own (`grokStartDecision`). Absent: the harness has none.
   */
  childSessions?(): readonly string[];
  /**
   * Why this adapter never sends a message with this text, whatever the session's state (agy's `/goal`), else null.
   * The host refuses such a message before it is queued, so it never waits at the head of the queue refused on every
   * try and holding back the messages behind it. Absent: every message may be sent.
   */
  refusesMessage?(text: string): string | null;
  probe(): Promise<HarnessAvailability>;
  capabilities(): HarnessCapabilities;
  start(
    opts: StartOptions,
    emit: Emit,
  ): Promise<void>;
  /**
   * Prior sessions for this directory, newest first. Reads only; starts no session. `archived`: only the sessions the
   * harness's own archive holds (a harness without one answers none); otherwise only the others.
   */
  listSessions?(cwd: string, opts?: { archived?: boolean }): Promise<AgentSessionInfo[]>;
  /**
   * Archive, unarchive or delete a prior session of this directory (`archived`: the state the list showed, which a
   * delete is checked against). Throws when the harness refuses or the session is not one of the directory's. Main
   * has already refused a session held anywhere in the profile, and asked the user itself before a delete. Absent:
   * the harness cannot.
   */
  sessionAction?(cwd: string, id: string, action: AgentSessionAction, archived: boolean): Promise<void>;
  /**
   * Only called while no turn is running (the host queues). `images` only when `capabilities().images` (the host
   * refuses them otherwise); the adapter hands their bytes to the harness and never logs or stores them. `at`: the
   * message's own row (its `user` event's sequence); a `rewind-point` the adapter reports for this message names it.
   */
  send(text: string, images?: AgentImage[], at?: number): void;
  /**
   * Add a message to the RUNNING turn without interrupting it; throws when it cannot. Only when `capabilities().steer`;
   * `images` as for {@link send}.
   */
  steer?(text: string, images?: AgentImage[]): Promise<void>;
  /** Use this model (an `id` of the last `models` event) from the next turn on; throws when it cannot. */
  setModel(model: string): Promise<void>;
  /** Give the harness's own session this name (what its own resume list shows); throws when it cannot. */
  rename(name: string): Promise<void>;
  /**
   * Compact the conversation now. Only when `capabilities().compact`, and only while no turn runs (the host refuses
   * otherwise); the harness reports the compaction's own turn and item. `instructions` only when
   * `capabilities().compactInstructions` (the host refuses them otherwise). Throws when it cannot.
   */
  compact?(instructions?: string): Promise<void>;
  /**
   * Set, clear, read or resume the thread's goal, emitting `goal` with what it is now. Only when `capabilities().goal`
   * (`resume` also only when `capabilities().goalResume`; the host refuses it otherwise). Resolves with one sentence
   * saying what the goal is now; throws with the harness's refusal (a resume also when the goal's status is not one
   * in `RESUMABLE_GOAL_STATUSES`).
   */
  goal?(action: AgentGoalAction, objective?: string): Promise<string>;
  /**
   * Read the next older rows of the history shown and emit them as `earlier-history`. Only when
   * `capabilities().earlierHistory`. Throws when nothing could be read (what is shown stays as it is).
   */
  earlierHistory?(): Promise<void>;
  /** Change a setting of the last `settings` event; throws when it cannot. */
  setSetting(id: string, value: string): Promise<void>;
  /** Only when `capabilities().mcpControl`; `sign-in` only when `capabilities().mcpSignIn`. */
  mcpAction(server: string, action: McpAction): Promise<void>;
  /**
   * The files of the session's directory matching `query`, for a `@` mention (paths only). Only when
   * `capabilities().fileMentions`; throws when it cannot search.
   */
  searchFiles?(query: string): Promise<MentionSearch>;
  /**
   * Stop one running subagent (its subagent item's id). Only when `capabilities().stopSubagent`. The harness reports
   * the subagent's end as usual; throws when it cannot (an item that is not a running subagent, one not yet known).
   */
  stopSubagent?(itemId: string): Promise<void>;
  /**
   * Stop one background command (the item of its running row). Only when `capabilities().stopBackground`. The
   * harness reports its end; nothing is published here.
   */
  stopTask?(itemId: string): Promise<void>;
  /** Stop the running turn, every subagent and every background command. Only when `capabilities().stopBackground`. */
  stopAll?(): Promise<void>;
  /**
   * Withdraw a Send now the harness has not read (its id in the `send-now` event); throws when it was read already.
   * Only when `capabilities().withdrawSendNow`.
   */
  withdraw?(sendId: string): Promise<void>;
  /**
   * Run the user's own shell command, outside any turn of the model (docs/design/agent-pane-controls.md "Shell
   * escape"). Only when `capabilities().shell` has no refusal, and only while no turn runs (the host refuses otherwise);
   * main has checked the user's confirm and the directory's consent. The command runs as a turn of its own: the
   * adapter reports the turn and one command item (the output plain text, bounded), and Interrupt stops it. Resolves
   * once the harness took it; throws when it refused. Never called for a message's text.
   */
  shell?(command: string, opts: { excludeFromContext: boolean }): Promise<void>;
  /**
   * Rewind to a user message's `point` (docs/design/agent-pane-controls.md "Rewind"). Only when
   * `capabilities().rewind`, and only while nothing runs, waits or is queued (the host refuses otherwise). `preview`
   * changes nothing and resolves with what an apply would change. `apply` first finds that again and throws, changing
   * nothing, when it differs from `expect`; it then rewinds, emits what the transcript shows of it, and resolves with
   * what it did. Throws when the point is not one of this session's or the harness refuses.
   */
  rewind?(point: string, mode: 'preview' | 'apply', expect?: AgentRewindPreview): Promise<AgentRewindPreview>;
  /**
   * Move the running harness and its session record to `path` (docs/design/agent-pane-controls.md "Change
   * directory"): only when `capabilities().changeDirectory` is `relocate`, and only while nothing runs, waits or is
   * queued (the host refuses otherwise). `path` is absolute, resolved on the session's host, its consent checked by
   * main. Resolves once the harness is there with its session record moved; throws, having changed nothing (or having
   * moved back), when the harness refuses or reports another directory than `path`; throws `ChangeDirectoryStranded`
   * when it could not be moved back. `path` asked again where the harness already is resolves.
   */
  changeDirectory?(path: string): Promise<void>;
  /** User action: declines the running turn's pending requests. */
  interrupt(): Promise<void>;
  /**
   * True: the host passes an Interrupt on even when no turn runs and nothing waits (Pi: a `!command` an earlier view
   * started runs with no turn this view knows of, and `abort_bash` stops it).
   */
  readonly interruptsWhenIdle?: boolean;
  approve(requestId: string, choiceId: string, message?: string): void;
  /** By question id: chosen labels or the free text. */
  answer(requestId: string, answers: Record<string, string[]>): void;
  /** Any pending request, including unsupported ones. */
  decline(requestId: string): void;
  /** Declines pending requests, then resolves once the harness's process group is gone. Over a broker: detaches only. */
  stop(): Promise<void>;
  /** Over a broker: ends the session itself (declines what waits, detaches, stops the helper's binary). */
  stopSession?(): Promise<void>;
}
