/**
 * Pi as a native harness (docs/design/agent-pane-controls.md). `pi --mode rpc` runs as the child of the helper's broker on
 * the session's host; this adapter is a view of it: it attaches, reads `get_state` and the session's recent history,
 * maps Pi's events onto the pane's, and sends fifteen command types and no others ({@link PI_COMMANDS}).
 *
 * Pi has no approval step and no sandbox. What the cockpit decides is whether Pi starts, where, and with which tools
 * (the launch flags, from the session's record in main). In a read-only session the adapter also watches the tools Pi
 * declares and runs: one outside `read`, `grep`, `find`, `ls` ends the session with a warning (detection, not
 * prevention: an extension can enable tools at run time).
 *
 * Nothing Pi sends is logged: not an answer, not an unknown event, not a dialog answer. Model objects are projected to
 * id, provider, name and context window before anything else sees them; besides those only the thinking levels and
 * whether `input` lists `image` (images in a prompt) are read from them.
 *
 * The model picker lists what `get_available_models` answers (the models Pi can use: a provider with a key) and changes
 * the model with `set_model`, which Pi applies to this session only and records in the session file, so a resumed
 * session keeps it. The model shown is always the one Pi last reported (`get_state` at attach, a `set_model` answer).
 *
 * The thinking level is a setting (`thinking`) offered only for a model with reasoning; its levels are computed from
 * the model object as Pi computes them, it is changed with `set_thinking_level` (session only) and the level shown is
 * the one Pi reported (`get_state`, `thinking_level_changed`, which also tells of the clamp a model change makes).
 * The `/` list is the pane's own `/rename` and `/compact` plus what `get_commands` answers (extension commands,
 * prompt templates, skills), which run as a `prompt`, as Pi expects. `compact` runs as a turn of its own (so the pane
 * shows it running, queues what is sent meanwhile and Interrupt stops it), only while no run streams; the command
 * returns once Pi started it and its outcome is told by `compaction_end`. Send now is `steer`.
 *
 * What this view sent is shown as typed (the host publishes it). Pi echoes each accepted prompt or steer as a user
 * message with templates and `/skill:name` expanded, so the echo is matched by order, never by text: the next user
 * message after an accepted prompt or steer is that echo and is not shown again. A reattach shows the history as Pi
 * recorded it, expanded.
 *
 * After each settled run (and at an attach to a session with messages) the adapter reads `get_session_stats` for the
 * usage meter: the context fill and the token counts, and the cost, which the pane draws only when the host's
 * `harness.yaml` asks for it. It follows the session's name (`get_state.sessionName`, `session_info_changed`) so the
 * pane can name the tab, and reads `get_state` again after a run settles and after `thinking_level_changed` so a model
 * an extension changed (Pi sends no event for it) shows in the picker. An extension's `setTitle`, `setStatus` and
 * `setWidget` are kept as plain text for the pane's status row.
 *
 * The user's own `!command` (confirmed in the pane, checked again in main and by the host) is Pi's `bash`, a turn of
 * its own shown as one command row: refused at the read-only tool level (Pi runs it whatever the tools are) and while
 * a run or a compaction goes; Interrupt is `abort_bash`; after {@link SHELL_TIMEOUT_MS} the adapter stops it.
 */
import { firstLineVersion } from '../versionProbe';
import { randomUUID } from 'node:crypto';
import {
  clipAgentText,
  THINKING_SETTING,
  type AgentCommand,
  type AgentEvent,
  type AgentExtensionStatus,
  type AgentItem,
  type AgentModel,
  type AgentQuestion,
  type AgentSetting,
  type AgentSetup,
  type HarnessAvailability,
  type HarnessCapabilities,
} from '@shared/agent/types';
import {
  DEFAULT_PI_TOOL_ACCESS,
  PERMISSION_DESCRIPTIONS,
  PERMISSION_LABELS,
  PERMISSION_SETTING,
  PI_TOOL_ACCESS,
  type PiToolAccess,
} from '@shared/agent/permissions';
import { PI_MIN_VERSION, PI_READ_ONLY_TOOLS, piVersionAtLeast } from '@shared/agent/pi';
import type { AgentImage } from '@shared/agent/images';
import { SHELL_TIMEOUT_MS, shellItemInput, shellItemTitle, shellOutputText } from '@shared/agent/shell';
import type { Emit, HarnessAdapter, StartOptions } from '../adapter';
import { isNoSuchBroker, type BrokerClient } from '../broker';
import { DropCounter } from '../bounded';
import { reportHistoryFailure, shortReason } from '../historyFailure';
import {
  messageKey,
  PiMapper,
  piHistoryEvents,
  piImages,
  piTakesImages,
  piThinkingLevels,
  piUsage,
  piUserEvent,
  plainText,
  projectModel,
  toolNames,
  type PiRecord,
  type PiStoredMessage,
} from './mapper';
import { brokerPiTransport, PiRpc, type PiResponse, type PiTransport } from './rpc';

const UNSUPPORTED = ['approvals (Pi does not ask before a tool)', 'earlier sessions list'];

/** How the thinking picker names Pi's levels; the id is Pi's own, which a typed `/thinking` also takes. */
const THINKING_LABELS: Record<string, string> = {
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
};
const thinkingLabel = (level: string): string => THINKING_LABELS[level] ?? level;

/** The `/` commands the pane runs itself for Pi; a Pi command of the same name could not be reached from the pane. */
const PANE_COMMANDS = new Set(['rename', 'compact', 'model', 'thinking']);
const OWN_COMMANDS: AgentCommand[] = [
  { name: 'rename', description: 'Rename this session and its tab', argumentHint: '<name>', source: 'builtin' },
  { name: 'compact', description: 'Compact the conversation now, with optional instructions for the summary', argumentHint: '[instructions]', source: 'builtin' },
];
/** At most this many of Pi's commands are listed. */
const PI_COMMANDS_MAX = 500;
const PI_COMMAND_SOURCE: Record<string, AgentCommand['source']> = { extension: 'plugin', prompt: 'command', skill: 'skill' };

/** The longest session name kept. */
const NAME_MAX = 200;
/** Bounds of what the extensions' status row holds: entries, widgets, lines per widget, characters per text. */
const EXT_STATUSES_MAX = 16;
const EXT_WIDGETS_MAX = 8;
const EXT_WIDGET_LINES_MAX = 10;
const EXT_TEXT_MAX = 200;
const EXT_KEY_MAX = 64;

/** What the pane says when a read-only session gains a tool (proposal "Tool access"). */
export function toolWatchMessage(tool: string): string {
  return `Pi was started with read-only tools, but the tool \`${tool}\` was enabled, most likely by an extension. The session was stopped.`;
}
export const LOST_HISTORY_MESSAGE = "Pi did not find this session's earlier conversation on this host and started it empty.";
export const STRICT_FALLBACK_MESSAGE =
  "This session's recorded tool level could not be read, so Pi was started with read-only tools. Choose a level in the permission picker to change it.";

const PROMPT_TIMEOUT_MS = 30_000;
const ABORT_TIMEOUT_MS = 30_000;
/**
 * Pi answers `compact` only once the summary is written (a model call), so the command returns at `compaction_start`
 * instead. Without one by then, the compaction did not start (main's own reply timeout is longer).
 */
const COMPACT_START_TIMEOUT_MS = 10_000;
/** How long the `compact` request stays open after its start: only to end the compaction's turn if no `compaction_end` comes. */
const COMPACT_TIMEOUT_MS = 10 * 60_000;
/** How long stopSession waits for an aborted run to settle before the helper stops Pi. */
const SETTLE_WAIT_MS = 1500;
const HELD_MAX = 10_000;
/** Why a typed `!command` is refused at the read-only tool level: Pi's `bash` runs whatever the session's tools are. */
export const SHELL_READ_ONLY_REFUSAL =
  'This session has read-only tools, and a shell command would run with full access: change the tool level to run one';
/** Raw output kept for the running command's row (what {@link shellOutputText} reads at most). */
const SHELL_RAW_MAX = 4 * 64 * 1024;

/** A tool name as the warning shows it: printable, no backticks, short. */
const toolLabel = (name: string): string => name.replace(/[\p{Cc}\p{Cf}`]/gu, '').slice(0, 64) || 'unknown';
const obj = (v: unknown): PiRecord | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as PiRecord) : null);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** What to try when Pi's summary hit the output token cap. */
const COMPACTION_CAP_HINT =
  "Turn thinking off (/thinking off) and compact again, or declare the model's real context window and max tokens in Pi's models.json.";

/**
 * The warning for a failed compaction. Pi's `compaction_end.reason` says what triggered it: `overflow` (an automatic
 * one after a context overflow), `threshold` (an automatic one at the size limit) or `manual`; any other value or none
 * keeps the plain wording. A failure that hit the summary's token cap gets one hint.
 */
export const compactionFailureText = (reason: unknown, failed: string): string => {
  const what =
    reason === 'overflow' ? 'Automatic compaction after a context overflow failed' : reason === 'threshold' ? 'Automatic compaction failed' : 'Compaction failed';
  const why = shortReason(failed);
  return `${what}: ${why}${/token cap/i.test(failed) ? `. ${COMPACTION_CAP_HINT}` : ''}`;
};

/** A model as the picker offers it: `provider/id` is what the pane sends back; Pi takes the two apart. */
interface PiModelRow {
  key: string;
  provider: string;
  modelId: string;
  model: AgentModel;
  /** The thinking levels Pi offers for it. */
  thinking: string[];
  /** Its `input` lists `image`. */
  images: boolean;
}

/** The picker's key of a projected model: `provider/id`, or the id alone when Pi named no provider. */
const modelKey = (m: { id: string; provider?: string }): string => (m.provider ? `${m.provider}/${m.id}` : m.id);

/** One row of the picker from a model object Pi listed; only the projected fields are read. */
function modelRow(v: unknown): PiModelRow | null {
  const m = projectModel(v);
  if (!m?.provider) return null;
  const window = m.contextWindow ? `${Math.round(m.contextWindow / 1000)}k context` : null;
  return {
    key: modelKey(m),
    provider: m.provider,
    modelId: m.id,
    model: {
      id: modelKey(m),
      label: clipAgentText(m.name ?? m.id),
      description: clipAgentText([`${m.provider}/${m.id}`, window].filter(Boolean).join(' · ')),
    },
    thinking: piThinkingLevels(v) ?? [],
    images: piTakesImages(v),
  };
}

/**
 * One entry of `get_commands` as the `/` list shows it: name, first line of the description, kind. Never its source
 * path. Left out: a name the pane runs itself, and the extension commands bundled with Pi (`sourceInfo.source:
 * builtin`: `/mcp`, `/llama`), which manage Pi's own MCP servers and local models through dialogs and were not
 * verified in the pane; typed, they still reach Pi as before.
 */
function piCommand(v: unknown): AgentCommand | null {
  const c = obj(v);
  const name = str(c?.['name']);
  if (!c || !name || name.length > 100 || !/^[^\s/][^\s]*$/.test(name) || PANE_COMMANDS.has(name)) return null;
  if (str(obj(c['sourceInfo'])?.['source']) === 'builtin') return null;
  return {
    name,
    description: clipAgentText((str(c['description']) ?? '').split('\n')[0]!.trim()),
    argumentHint: '',
    source: PI_COMMAND_SOURCE[str(c['source']) ?? ''] ?? 'command',
  };
}

const piVersion = (): Promise<string> => firstLineVersion('pi');

interface Dialog {
  id: string;
  method: 'select' | 'confirm' | 'input' | 'editor';
  timer?: NodeJS.Timeout;
}

export interface PiAdapterOptions {
  debug?: (line: string) => void;
  version?: () => Promise<string>;
  transport?: (client: BrokerClient, id: string, from: number) => PiTransport;
  settleWaitMs?: number;
}

export class PiAdapter implements HarnessAdapter {
  readonly harness = 'pi' as const;
  private readonly debug: (line: string) => void;
  private readonly version: () => Promise<string>;
  private readonly makeTransport: (client: BrokerClient, id: string, from: number) => PiTransport;
  private readonly settleWaitMs: number;
  private readonly dropped: DropCounter;

  private emit: Emit = () => {};
  private broker: { client: BrokerClient; id: string } | null = null;
  private transport: PiTransport | null = null;
  private rpc: PiRpc | null = null;
  private mapper = new PiMapper('');
  private nonce = '';
  private cwd = '';
  private sessionId = '';
  private toolAccess: PiToolAccess = DEFAULT_PI_TOOL_ACCESS;
  private setup: AgentSetup = { permissionMode: DEFAULT_PI_TOOL_ACCESS, settingSources: [], mcp: [], notLoaded: [], unsupported: UNSUPPORTED };
  private model: string | undefined;
  /** The picker key (`provider/id`) of the model Pi last reported. */
  private modelInUse: string | undefined;
  /** What `get_available_models` answered: the models the picker offers. */
  private modelRows: PiModelRow[] = [];
  /** The thinking levels Pi offers for the model in use (computed from the model object); `off` alone: no picker. */
  private thinkingLevels: string[] = [];
  /** The thinking level Pi last reported (`get_state`, `thinking_level_changed`). */
  private thinkingLevel: string | undefined;
  /** The model in use lists `image` in its `input`: only then does a message carry images. */
  private modelImages = false;
  /** Pi's extension commands, prompt templates and skills (`get_commands`), as the `/` list shows them. */
  private piCommands: AgentCommand[] = [];
  /** The settings last published, so an unchanged set is not published again. */
  private settingsKey = '';
  /** The turn opened for a compaction that started while no run was going (its own `compaction_end` ends it). */
  private compactionTurn: string | null = null;
  /** Pi said `compaction_start` and not yet `compaction_end`. */
  private compacting = false;
  private turnId: string | null = null;
  private turnN = 0;
  /**
   * Prompts and steers this view sent that Pi took and has not echoed yet. Pi echoes each as a user message, expanded
   * (templates, skills), which the host already published as typed: the next that many user messages are not shown.
   */
  private echoesDue = 0;
  /** A `compact` command waiting for Pi's `compaction_start`. */
  private compactionStarted: (() => void) | null = null;
  private readonly dialogs = new Map<string, Dialog>();
  private readonly settleWaiters: Array<() => void> = [];
  /** Records that arrive while the history is read: shown after it, without what it already holds. */
  private held: PiRecord[] | null = null;
  private readonly historyKeys = new Set<string>();
  /** The message being received is one the history already showed. */
  private skipping = false;
  /** Pi's own first stderr line, as the broker reported it at exit (no paths). */
  private exitDetail: string | null = null;
  private stopped = false;
  private watchTripped = false;
  /** A `get_session_stats` read is in flight; `statsAgain`: another was asked for meanwhile. */
  private statsReading = false;
  private statsAgain = false;
  /** Pi refused `get_session_stats` (a Pi without it): not asked again by this view. */
  private statsRefused = false;
  /** The usage last published, so an unchanged one is not published again. */
  private usageKey = '';
  /** A `get_state` read for the model in use is in flight; `syncAgain`: another was asked for meanwhile. */
  private syncReading = false;
  private syncAgain = false;
  /** `set_model` calls in flight: a model read answered meanwhile is not adopted over the pick. */
  private picking = 0;
  /** The session name last published (null: none). */
  private sessionName: string | null = null;
  /** What the extensions reported for the status row, by their own keys, in the order first reported. */
  private extTitle: string | undefined;
  private readonly extStatuses = new Map<string, string>();
  private readonly extWidgets = new Map<string, string[]>();
  private extKey = '';
  /** The user's own `!command` running now: its row, Pi's command id (its output updates name it) and the raw output. */
  private shellRun: { item: AgentItem; piId: string | null; raw: string } | null = null;
  private shellN = 0;

  constructor(opts: PiAdapterOptions = {}) {
    this.debug = opts.debug ?? (() => {});
    this.version = opts.version ?? piVersion;
    this.makeTransport = opts.transport ?? brokerPiTransport;
    this.settleWaitMs = opts.settleWaitMs ?? SETTLE_WAIT_MS;
    this.dropped = new DropCounter(this.debug);
  }

  async probe(): Promise<HarnessAvailability> {
    let version: string;
    try {
      version = await this.version();
    } catch {
      return { available: false, reason: 'pi was not found on PATH' };
    }
    if (!piVersionAtLeast(version, PI_MIN_VERSION)) {
      return { available: false, ...(version ? { version } : {}), reason: `Pi ${PI_MIN_VERSION} or newer is required` };
    }
    return { available: true, version };
  }

  capabilities(): HarnessCapabilities {
    return {
      approvals: false,
      interrupt: true,
      approveForSession: false,
      denyWithMessage: false,
      questions: true,
      steer: true,
      fork: false,
      resume: true,
      listSessions: false,
      readHistory: true,
      thinking: 'text',
      subagents: 'none',
      usage: { tokens: true, contextWindow: true, costUsd: true, rateLimits: false },
      commands: 'slash',
      mcpControl: false,
      compact: true,
      compactInstructions: true,
      modelCommand: true,
      thinkingCommand: true,
      images: this.modelImages,
      // Pi runs `bash` whatever the session's tools are: never offered at the read-only level.
      shell: { excludeFromContext: true, ...(this.toolAccess === 'tools-read-only' ? { refusal: SHELL_READ_ONLY_REFUSAL } : {}) },
    };
  }

  async start(opts: StartOptions, emit: Emit): Promise<void> {
    const broker = opts.broker;
    if (!broker) throw new Error('a Pi session runs only under the helper');
    this.emit = emit;
    this.cwd = opts.cwd;
    this.sessionId = broker.sessionId;
    this.toolAccess = opts.permissions?.toolAccess ?? DEFAULT_PI_TOOL_ACCESS;
    this.setup = { ...this.setup, permissionMode: this.toolAccess };
    this.broker = { client: broker.client, id: broker.id };
    this.nonce = randomUUID().slice(0, 8);
    this.mapper = new PiMapper(`${this.nonce}.`);
    if (broker.strictFallback) this.notice('warn', 'permission-mode', STRICT_FALLBACK_MESSAGE);

    const transport = this.makeTransport(broker.client, broker.id, broker.from);
    this.transport = transport;
    const rpc = new PiRpc(transport, this.nonce);
    this.rpc = rpc;
    this.held = [];
    rpc.onEvent((r) => this.record(r));
    transport.onExit((why) => this.viewEnded(why));
    await transport.attached;

    const state = await rpc.request('get_state');
    if (!state.success) throw new Error(`Pi did not report its state: ${shortReason(state.error ?? 'refused')}`);
    const data = obj(state.data) ?? {};
    this.adoptModel(data['model']);
    this.thinkingLevel = str(data['thinkingLevel']);
    this.publishName(data['sessionName']);
    const reported = str(data['sessionId']);
    if (reported && reported !== broker.sessionId) {
      this.notice('warn', 'session', 'Pi reports another session than the one this tab started; an extension may have switched it');
    }
    this.publishSession();
    this.publishSettings();
    this.publishCommands();
    void this.loadModels(rpc);
    void this.loadCommands(rpc);
    const count = typeof data['messageCount'] === 'number' ? data['messageCount'] : 0;
    if (broker.conversed && count === 0) this.notice('warn', 'history-lost', LOST_HISTORY_MESSAGE);
    const file = str(data['sessionFile']);
    if (count > 0 && file) await this.readHistory(broker.client, file);
    if (count > 0) void this.readStats();
    if (data['isStreaming'] === true) this.startTurn();
    // A compaction already going (another view's, or an automatic one after a run): shown running until it ends.
    if (data['isCompacting'] === true) {
      this.compacting = true;
      this.openCompactionTurn();
    }
    const held = this.held;
    this.held = null;
    for (const r of held ?? []) this.record(r);
  }

  private async readHistory(client: BrokerClient, file: string): Promise<void> {
    try {
      const h = await client.piHistory(this.cwd, this.sessionId, file);
      if (!h.found) return;
      const messages = h.messages as PiStoredMessage[];
      for (const m of messages) {
        const key = obj(m.message) ? messageKey(obj(m.message)!) : null;
        if (key) this.historyKeys.add(key);
      }
      for (const e of piHistoryEvents(messages, h.total, h.totalExact, `${this.nonce}.h`)) this.emit(e);
    } catch (err) {
      this.notice('warn', 'history', reportHistoryFailure('pi', this.sessionId, err));
    }
  }

  send(text: string, images?: AgentImage[]): void {
    const rpc = this.live();
    this.checkImages(images);
    // Counted before it is sent: Pi answers `started` before it echoes the message, but nothing may come between.
    this.echoesDue += 1;
    rpc.request('prompt', { message: text, ...(images?.length ? { images: piImages(images) } : {}) }, PROMPT_TIMEOUT_MS).then(
      (r) => {
        if (this.stopped) return;
        if (!r.success) {
          this.echoDropped();
          const why = clipAgentText(r.error ?? 'Pi did not take the message');
          this.emit({ type: 'error', message: why });
          return this.endTurn('failed', why);
        }
        const disposition = obj(r.data)?.['disposition'];
        // An extension command (or an input handler) took it: Pi echoes nothing.
        if (disposition === 'handled') this.echoDropped();
        // No run follows a handled or queued prompt: without this the pane would stay running.
        if (disposition === 'handled' || disposition === 'queued') this.endTurn('ok');
      },
      (err: unknown) => {
        if (this.stopped) return;
        this.echoDropped();
        const why = `Pi did not answer the message: ${shortReason(errorText(err))}`;
        this.emit({ type: 'error', message: why });
        this.endTurn('failed', why);
      },
    );
  }

  /**
   * Send now: `steer` adds the message to the running run; Pi delivers it after the current tool calls, before the
   * next model request. Pi's refusal (an extension command cannot be steered) is thrown with its own text, and the host
   * puts the message back in its queue. Refused during a compaction: Pi would hold it until a later run.
   */
  async steer(text: string, images?: AgentImage[]): Promise<void> {
    const rpc = this.live();
    if (this.compactionTurn !== null && this.compactionTurn === this.turnId) {
      throw new Error('Pi is compacting the conversation: the message is sent when the compaction ends');
    }
    // No run goes during the user's own command: Pi would hold a steer until some later run.
    if (this.shellRun) throw new Error('a shell command is running: the message is sent when it has ended');
    this.checkImages(images);
    this.echoesDue += 1;
    let r: PiResponse;
    try {
      r = await rpc.request('steer', { message: text, ...(images?.length ? { images: piImages(images) } : {}) }, PROMPT_TIMEOUT_MS);
    } catch (err) {
      this.echoDropped();
      throw new Error(`Pi did not answer: ${shortReason(errorText(err))}`);
    }
    if (!r.success) {
      this.echoDropped();
      throw new Error(shortReason(r.error ?? 'Pi did not take the message'));
    }
    if (obj(r.data)?.['disposition'] === 'handled') this.echoDropped();
  }

  /** Images go only to a model whose `input` lists `image` (the host asks first; this is the adapter's own check). */
  private checkImages(images: AgentImage[] | undefined): void {
    if (images?.length && !this.modelImages) throw new Error('the model in use does not take images');
  }

  /**
   * Compact now: Pi's `compact`, with the user's instructions for the summary when given. Only while no run goes
   * (Pi's `compact` aborts a running one first, so the pane, the host and this adapter all refuse it then). It runs as
   * a turn of its own until Pi reports it ended; Interrupt (`abort`) stops it.
   *
   * Pi answers `compact` only after the summary is written, which outlasts any reply timeout, so this returns once Pi
   * reports `compaction_start` and the outcome is told by `compaction_end` alone: "Conversation compacted",
   * "Compaction was stopped" (Interrupt; Pi's "Compaction cancelled" answer is not a refusal), or "Compaction failed:"
   * with Pi's reason ("Nothing to compact", "Already compacted"). Thrown: Pi's answer when it comes before any start,
   * or no start within {@link COMPACT_START_TIMEOUT_MS}.
   */
  compact(instructions?: string): Promise<void> {
    const rpc = this.live();
    if (this.turnId) return Promise.reject(new Error('a turn is running: compact when it has ended'));
    this.openCompactionTurn();
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.compactionStarted === started) this.compactionStarted = null;
        if (err) reject(err);
        else resolve();
      };
      const started = (): void => finish();
      this.compactionStarted = started;
      const timer = setTimeout(() => {
        if (!this.stopped && !this.compacting) this.closeCompactionTurn();
        finish(new Error('Pi did not start the compaction'));
      }, COMPACT_START_TIMEOUT_MS);
      timer.unref?.();
      // Events and answers come in Pi's order: a `compaction_start` before this answer has already settled the command.
      rpc.request('compact', instructions ? { customInstructions: instructions } : {}, COMPACT_TIMEOUT_MS).then(
        (r) => {
          if (!this.stopped && !this.compacting) this.closeCompactionTurn();
          finish(r.success ? undefined : new Error(shortReason(r.error ?? 'Pi did not compact')));
        },
        (err: unknown) => {
          // Still compacting (no answer in time): its own `compaction_end`, or Interrupt, ends the turn.
          if (!this.stopped && !this.compacting) this.closeCompactionTurn();
          finish(new Error(`Pi did not answer: ${shortReason(errorText(err))}`));
        },
      );
    });
  }

  /**
   * The model picker: `set_model` with the provider and id of a model the last listing offered. Pi changes this
   * session's model only (over RPC it writes no settings) and answers with the model now in use; a refusal (a model Pi
   * no longer lists, a provider whose key is gone) is thrown with Pi's own reason and leaves the model shown as it was.
   */
  async setModel(model: string): Promise<void> {
    const row = this.modelRows.find((m) => m.key === model);
    if (!row) throw new Error('that model is not on offer');
    const rpc = this.live();
    this.picking += 1;
    let r: PiResponse;
    try {
      r = await rpc.request('set_model', { provider: row.provider, modelId: row.modelId });
    } finally {
      this.picking -= 1;
    }
    if (!r.success) throw new Error(shortReason(r.error ?? 'Pi refused the model'));
    if (this.stopped) return;
    if (!this.adoptModel(r.data)) this.adoptModel({ id: row.modelId, provider: row.provider }, row.thinking, row.images);
    this.publishSession();
    this.publishModels();
    // The levels follow the new model; the level Pi clamped to came as `thinking_level_changed`.
    this.publishSettings();
    // Another model has another context window.
    if (this.usageKey) void this.readStats();
  }

  async rename(name: string): Promise<void> {
    const r = await this.live().request('set_session_name', { name });
    if (!r.success) throw new Error(shortReason(r.error ?? 'Pi refused the name'));
  }

  async setSetting(id: string, value: string): Promise<void> {
    if (id === PERMISSION_SETTING.pi) throw new Error("Pi's tools are changed by restarting it on this session");
    if (id === THINKING_SETTING) return this.setThinking(value);
    throw new Error('that setting is not on offer');
  }

  /**
   * The thinking picker: `set_thinking_level` with a level Pi offers for the model in use. Session only (RPC passes no
   * `persist`). Pi answers nothing about the level it applied (it clamps one the model does not take), so the level
   * shown is read back from `get_state`, else the one its `thinking_level_changed` said.
   */
  private async setThinking(level: string): Promise<void> {
    if (this.thinkingLevels.length < 2 || !this.thinkingLevels.includes(level)) {
      throw new Error('that thinking level is not on offer for this model');
    }
    const rpc = this.live();
    const r = await rpc.request('set_thinking_level', { level });
    if (!r.success) throw new Error(shortReason(r.error ?? 'Pi refused the thinking level'));
    if (this.stopped) return;
    const state = await rpc.request('get_state').catch(() => null);
    if (this.stopped) return;
    const reported = state?.success ? str(obj(state.data)?.['thinkingLevel']) : undefined;
    if (reported) this.thinkingLevel = reported;
    if (this.thinkingLevel && this.thinkingLevel !== level) {
      this.notice('info', 'thinking', `Pi runs this model at thinking level ${thinkingLabel(this.thinkingLevel)}, not ${thinkingLabel(level)}`);
    }
    this.publishSettings();
  }

  async mcpAction(): Promise<void> {
    throw new Error('Pi sessions cannot change MCP servers from here');
  }

  /**
   * The user's own `!command`: Pi's `bash` (probed on 1.10.0), which runs it in the session's directory with no
   * sandbox, streams `bash_execution_update` records naming the command's id and answers once it ended with its output
   * (escapes already stripped), exit code, whether it was cancelled and whether the output was cut. A single `!` puts
   * the command and its output in the conversation for the next message; `excludeFromContext` (`!!`) keeps them out.
   *
   * Refused at the read-only tool level (Pi itself would run it: probed with `--tools read,grep,find,ls`) and while a
   * run or a compaction goes (Pi would hold its record until the run ends). It is a turn of its own so the pane shows
   * it running, queues what is sent meanwhile and Interrupt (`abort_bash`) stops it. Returns once Pi took the command;
   * the outcome is the row's.
   */
  async shell(command: string, opts: { excludeFromContext: boolean }): Promise<void> {
    const rpc = this.live();
    if (this.toolAccess === 'tools-read-only') throw new Error(SHELL_READ_ONLY_REFUSAL);
    if (this.turnId || this.compacting || this.shellRun) throw new Error('a run is going: run the command when it has ended');
    const exclude = opts.excludeFromContext;
    const item: AgentItem = {
      id: `${this.nonce}.sh${(this.shellN += 1)}`,
      kind: 'command',
      title: shellItemTitle(command, exclude),
      status: 'running',
      input: shellItemInput(command, this.cwd, !exclude),
      meta: { shell: true },
    };
    const run = { item, piId: null as string | null, raw: '' };
    this.shellRun = run;
    this.startTurn();
    this.emit({ type: 'item', item });
    const done = rpc.request(
      'bash',
      { command, ...(exclude ? { excludeFromContext: true } : {}) },
      SHELL_TIMEOUT_MS,
      (id) => {
        run.piId = id;
      },
    );
    void done.then(
      (r) => this.shellEnded(run, r),
      (err: unknown) => this.shellEnded(run, null, errorText(err)),
    );
  }

  /** The command's answer (or none: `why`). Ends its row and its turn; a command past its time is stopped. */
  private shellEnded(run: NonNullable<PiAdapter['shellRun']>, r: PiResponse | null, why?: string): void {
    if (this.shellRun !== run || this.stopped) return;
    this.shellRun = null;
    const data = obj(r?.data) ?? {};
    let status: AgentItem['status'];
    let output: string;
    let error: string | undefined;
    if (!r) {
      // No answer in time (or the view went): Pi is told to stop it, if it still runs.
      this.rpc?.request('abort_bash', {}, ABORT_TIMEOUT_MS).catch(() => undefined);
      status = 'failed';
      error = /did not answer/.test(why ?? '') ? 'The command ran past its time and was stopped' : `Pi did not run the command: ${shortReason(why ?? '')}`;
      output = shellOutputText(run.raw);
    } else if (!r.success) {
      status = 'failed';
      error = `Pi did not run the command: ${shortReason(r.error ?? 'refused')}`;
      output = '';
    } else {
      const exit = typeof data['exitCode'] === 'number' ? data['exitCode'] : undefined;
      status = data['cancelled'] === true ? 'interrupted' : exit === 0 ? 'completed' : 'failed';
      output = shellOutputText(typeof data['output'] === 'string' ? data['output'] : run.raw);
      if (data['truncated'] === true) output = `${output}\n… (Pi cut the output; the full output is kept on the host)`;
      if (exit !== undefined) run.item.meta = { ...run.item.meta, exitCode: exit };
    }
    run.item = { ...run.item, status, ...(output ? { output } : {}) };
    this.emit({ type: 'item', item: run.item });
    this.endTurn(status === 'interrupted' ? 'interrupted' : status === 'failed' && error ? 'failed' : 'ok', error);
  }

  /** Pi's output of the running command so far (a chunk naming its id): the row shows it as plain text. */
  private shellOutput(r: PiRecord): void {
    const run = this.shellRun;
    const delta = str(r['delta']);
    if (!run || !run.piId || r['id'] !== run.piId || delta === undefined) return;
    if (run.raw.length >= SHELL_RAW_MAX) return;
    run.raw = (run.raw + delta).slice(0, SHELL_RAW_MAX);
    run.item = { ...run.item, output: shellOutputText(run.raw) };
    this.emit({ type: 'item', item: run.item });
  }

  /**
   * Pi's documented order: `abort` alone goes on with queued messages. `abort_bash` stops every `bash` Pi runs and
   * succeeds when none does, so it is sent on every Interrupt, also an idle one (the host forwards that, see
   * {@link interruptsWhenIdle}): a command an earlier view started (this view cannot see it) is stopped too.
   */
  async interrupt(): Promise<void> {
    const rpc = this.live();
    this.declineDialogs();
    // The user's own command: `abort_bash` alone (no run goes, and nothing of Pi's is queued behind it). With no turn
    // shown the full order still goes: a prompt just sent may be about to start a run.
    if (this.shellRun) {
      const aborted = await rpc.request('abort_bash', {}, ABORT_TIMEOUT_MS);
      if (!aborted.success) throw new Error(shortReason(aborted.error ?? 'Pi did not stop the command'));
      return;
    }
    const cleared = await rpc.request('clear_queue');
    if (!cleared.success) throw new Error(shortReason(cleared.error ?? 'Pi did not clear its queue'));
    const aborted = await rpc.request('abort', {}, ABORT_TIMEOUT_MS);
    if (!aborted.success) throw new Error(shortReason(aborted.error ?? 'Pi did not abort'));
    await rpc.request('abort_bash', {}, ABORT_TIMEOUT_MS).catch(() => undefined);
  }

  /** An Interrupt with no turn shown still reaches Pi: a command an earlier view started may be running. */
  readonly interruptsWhenIdle = true;

  approve(): void {
    throw new Error('Pi has no approval requests');
  }

  answer(requestId: string, answers: Record<string, string[]>): void {
    const d = this.dialogs.get(requestId);
    if (!d) throw new Error('that dialog is no longer open');
    const value = Object.values(answers)[0]?.[0];
    if (value === undefined) throw new Error('no answer was given');
    const rpc = this.live();
    if (d.method === 'confirm') rpc.respond({ id: d.id, confirmed: value === 'Yes' });
    else rpc.respond({ id: d.id, value });
    this.closeDialog(requestId);
  }

  decline(requestId: string): void {
    const d = this.dialogs.get(requestId);
    if (!d) throw new Error('that dialog is no longer open');
    this.live().respond({ id: d.id, cancelled: true });
    this.closeDialog(requestId);
  }

  /** A detach: open dialogs are declined, Pi keeps running in the helper. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.declineDialogs();
    this.dropped.report();
    await this.transport?.close();
  }

  /** Ends the session itself: a running turn is aborted and given a moment to settle, then the helper stops Pi. */
  async stopSession(): Promise<void> {
    const rpc = this.rpc;
    const shell = this.shellRun !== null;
    // Always: a command an earlier view started is not known to this one, and Pi answers when none runs.
    if (rpc && !this.stopped) await rpc.request('abort_bash', {}, this.settleWaitMs).catch(() => undefined);
    if (rpc && this.turnId && !shell && !this.stopped) {
      await rpc.request('clear_queue', {}, this.settleWaitMs).catch(() => undefined);
      const settled = this.waitSettled(this.settleWaitMs);
      rpc.request('abort', {}, this.settleWaitMs).catch(() => undefined);
      await settled;
    }
    this.declineDialogs();
    await this.stop();
    if (!this.broker) return;
    try {
      await this.broker.client.stop(this.broker.id);
    } catch (err) {
      // The tool watch may already have stopped this broker.
      if (!(this.watchTripped && isNoSuchBroker(err))) throw err;
    }
  }

  private live(): PiRpc {
    if (!this.rpc || this.stopped) throw new Error('the Pi session is not attached');
    return this.rpc;
  }

  private record(r: PiRecord): void {
    if (this.stopped) return;
    if (this.held) {
      if (this.held.length < HELD_MAX) this.held.push(r);
      return;
    }
    const type = str(r['type']) ?? '';
    switch (type) {
      case 'agent_start':
        return this.startTurn();
      case 'agent_settled': {
        const aborted = r['aborted'] === true;
        for (const e of this.mapper.settle(aborted)) this.emit(e);
        this.endTurn(aborted ? 'interrupted' : 'ok');
        for (const w of this.settleWaiters.splice(0)) w();
        void this.readStats();
        // An extension may have changed the model during the run: Pi says nothing of it.
        void this.syncModel();
        return;
      }
      case 'message_start': {
        const m = obj(r['message']);
        if (!m) return;
        const key = messageKey(m);
        this.skipping = key !== null && this.historyKeys.has(key);
        if (this.skipping) return;
        if (m['role'] === 'system') {
          for (const name of toolNames(m['toolsAdded'])) this.watch(name);
          return;
        }
        if (m['role'] === 'user') {
          // The echo of what this view sent, by order (Pi expands templates and skills, so the text differs).
          if (this.echoesDue > 0) {
            this.echoesDue -= 1;
            return;
          }
          const user = piUserEvent(m);
          if (user) this.emit(user);
          return;
        }
        this.mapper.messageStart(m);
        return;
      }
      case 'message_update': {
        const ev = obj(r['assistantMessageEvent']);
        if (this.skipping || !ev) return;
        for (const e of this.mapper.messageUpdate(ev)) this.emit(e);
        return;
      }
      case 'message_end': {
        const m = obj(r['message']);
        // A message whose start came before this view attached is matched by its own key: the history may hold it.
        const key = m ? messageKey(m) : null;
        if (this.skipping || !m || (key !== null && this.historyKeys.has(key))) {
          this.skipping = false;
          return;
        }
        for (const e of this.mapper.messageEnd(m)) this.emit(e);
        if (m['role'] === 'assistant' && m['stopReason'] === 'error') {
          this.emit({ type: 'error', message: clipAgentText(str(m['errorMessage']) ?? 'The model request failed') });
        }
        return;
      }
      case 'tool_execution_start':
        this.watch(str(r['toolName']) ?? '');
        if (this.watchTripped) return;
        for (const e of this.mapper.toolStart(r)) this.emit(e);
        return;
      case 'tool_execution_update':
        for (const e of this.mapper.toolUpdate(r)) this.emit(e);
        return;
      case 'tool_execution_end':
        for (const e of this.mapper.toolEnd(r)) this.emit(e);
        return;
      case 'compaction_start':
        this.compacting = true;
        this.notice('info', 'compaction', 'Compacting the conversation');
        // Outside a run (compact now, or an automatic one after a run) it is a turn of its own; inside one, a notice.
        this.openCompactionTurn();
        // A `compact` command waiting for it has done its part: the rest is told by `compaction_end`.
        return this.compactionStarted?.();
      case 'compaction_end': {
        this.compacting = false;
        const failed = typeof r['errorMessage'] === 'string' ? r['errorMessage'].replace(/^Compaction failed:\s*/, '') : null;
        if (r['aborted'] === true) this.notice('info', 'compaction', 'Compaction was stopped');
        else if (failed !== null) this.notice('warn', 'compaction', compactionFailureText(r['reason'], failed));
        else this.notice('info', 'compaction', 'Conversation compacted');
        return this.closeCompactionTurn();
      }
      case 'thinking_level_changed': {
        // Pi's own change: a pick, or the clamp a model change makes.
        const level = str(r['level']);
        if (!level) return;
        this.thinkingLevel = level;
        this.publishSettings();
        // Also what Pi sends when an extension changed the model (the clamp): read which model it now runs.
        return void this.syncModel();
      }
      case 'session_info_changed':
        // A name an extension, the terminal view or this pane's `/rename` set; an absent name: cleared.
        return this.publishName(r['name'] ?? null);
      case 'auto_retry_start':
        return this.notice('warn', 'retry', `Retrying: ${shortReason(str(r['errorMessage']) ?? 'the request failed')}`);
      case 'auto_retry_end':
        if (r['success'] === false) this.notice('warn', 'retry', `Retries failed: ${shortReason(str(r['finalError']) ?? 'the request failed')}`);
        return;
      case 'extension_error':
        // The extension's path is left out; its error is clipped to one line.
        return this.notice('warn', 'extension', `A Pi extension failed: ${shortReason(str(r['error']) ?? 'unknown error')}`);
      case 'extension_ui_request':
        return this.dialog(r);
      case 'bash_execution_update':
        return this.shellOutput(r);
      case 'broker_exit':
        this.exitDetail = shortReason(str(r['stderr']) ?? '') || null;
        return;
      default:
        this.dropped.add(type || 'untyped');
    }
  }

  private startTurn(): void {
    if (this.turnId) return;
    this.turnId = `${this.nonce}.t${(this.turnN += 1)}`;
    this.emit({ type: 'turn', phase: 'started', turnId: this.turnId });
  }

  private endTurn(outcome: 'ok' | 'interrupted' | 'failed', error?: string): void {
    const turnId = this.turnId ?? `${this.nonce}.t${(this.turnN += 1)}`;
    this.turnId = null;
    if (this.compactionTurn === turnId) this.compactionTurn = null;
    this.emit({ type: 'turn', phase: 'ended', turnId, outcome, ...(error ? { error } : {}) });
  }

  /** A compaction outside a run: a turn of its own, so the pane shows it running and holds what is sent meanwhile. */
  private openCompactionTurn(): void {
    if (this.turnId) return;
    this.startTurn();
    this.compactionTurn = this.turnId;
  }

  /** The compaction's own turn ends (its outcome is the compaction notice, never a "Turn failed"). */
  private closeCompactionTurn(): void {
    if (this.compactionTurn !== null && this.compactionTurn === this.turnId) this.endTurn('ok');
  }

  /** A prompt or steer Pi refused or handled itself: no echo of it comes. */
  private echoDropped(): void {
    if (this.echoesDue > 0) this.echoesDue -= 1;
  }

  /** The tool watch: in a read-only session, a tool outside the read-only set ends the session. */
  private watch(name: string): void {
    if (this.toolAccess !== 'tools-read-only' || this.watchTripped || !name) return;
    if (PI_READ_ONLY_TOOLS.includes(name)) return;
    this.watchTripped = true;
    this.emit({ type: 'error', message: toolWatchMessage(toolLabel(name)) });
    void this.endForWatch();
  }

  private async endForWatch(): Promise<void> {
    this.rpc?.request('abort', {}, this.settleWaitMs).catch(() => undefined);
    try {
      if (this.broker) await this.broker.client.stop(this.broker.id);
    } catch (err) {
      this.notice('warn', 'tool-watch', `The session could not be stopped: ${shortReason(errorText(err))}. Close its tab to end it.`);
    }
    this.emit({ type: 'status', state: 'ended', detail: 'stopped: a read-only session gained a tool' });
  }

  private dialog(r: PiRecord): void {
    const method = str(r['method']);
    const id = str(r['id']);
    if (!id || !method) return;
    if (method === 'notify') {
      const level = r['notifyType'] === 'warning' || r['notifyType'] === 'error' ? 'warn' : 'info';
      return this.notice(level, 'extension', clipAgentText(str(r['message']) ?? ''));
    }
    if (method === 'setStatus' || method === 'setWidget' || method === 'setTitle') return this.extensionUi(method, r);
    if (method !== 'select' && method !== 'confirm' && method !== 'input' && method !== 'editor') {
      return this.dropped.add(`ui:${method}`);
    }
    const requestId = `ui-${id}`;
    const title = clipAgentText(str(r['title']) ?? 'A Pi extension asks');
    const message = str(r['message']);
    const question: AgentQuestion = {
      id: 'answer',
      header: 'Pi extension',
      text: message ? `${title}\n\n${clipAgentText(message)}` : title,
      multiSelect: false,
      isOther: method === 'input' || method === 'editor',
      isSecret: false,
      ...(method === 'select'
        ? { options: (Array.isArray(r['options']) ? r['options'] : []).filter((o): o is string => typeof o === 'string').map((o) => ({ label: o, description: '' })) }
        : method === 'confirm'
          ? { options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] }
          : {}),
    };
    const d: Dialog = { id, method };
    const timeout = r['timeout'];
    // Pi resolves a timed dialog itself and says nothing: the card is withdrawn here at the same time.
    if (typeof timeout === 'number' && timeout > 0) {
      d.timer = setTimeout(() => {
        if (!this.dialogs.has(requestId)) return;
        this.dialogs.delete(requestId);
        this.emit({ type: 'resolved', requestId, outcome: 'declined' });
      }, timeout);
      d.timer.unref?.();
    }
    this.dialogs.set(requestId, d);
    this.emit({ type: 'question', requestId, blocking: true, questions: [question] });
  }

  private closeDialog(requestId: string): void {
    const d = this.dialogs.get(requestId);
    if (d?.timer) clearTimeout(d.timer);
    this.dialogs.delete(requestId);
  }

  private declineDialogs(): void {
    for (const [requestId, d] of [...this.dialogs]) {
      try {
        this.rpc?.respond({ id: d.id, cancelled: true });
      } catch {
        /* the view is gone: Pi's own timeout, or the next view, settles it */
      }
      this.closeDialog(requestId);
      this.emit({ type: 'resolved', requestId, outcome: 'declined' });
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

  private viewEnded(why: { exited: boolean; detail: string }): void {
    if (this.stopped) return;
    for (const e of this.mapper.settle(true)) this.emit(e);
    const run = this.shellRun;
    this.shellRun = null;
    if (run) {
      run.item = { ...run.item, status: 'interrupted' };
      this.emit({ type: 'item', item: run.item });
    }
    if (this.turnId) this.endTurn('interrupted');
    const detail = why.exited && this.exitDetail ? `pi exited: ${this.exitDetail}` : why.detail;
    if (why.exited && this.exitDetail) this.emit({ type: 'error', message: detail });
    this.emit({ type: 'status', state: 'ended', detail });
  }

  /**
   * Take a model object Pi reported as the one in use (projected first), with the thinking levels Pi offers for it
   * (`levels` when the object is the adapter's own stand-in). False when it names none.
   */
  private adoptModel(v: unknown, levels?: string[], images?: boolean): boolean {
    const m = projectModel(v);
    if (!m) return false;
    this.model = m.id;
    this.modelInUse = modelKey(m);
    this.thinkingLevels = levels ?? piThinkingLevels(v) ?? [];
    this.modelImages = images ?? piTakesImages(v);
    this.setup = { ...this.setup, model: m.id };
    return true;
  }

  /**
   * Pi's `/` commands (`get_commands`: extension commands, prompt templates, skills), read once per view and not
   * awaited by the start. Only the name, the first line of the description and the kind are kept; the source path is
   * never read. A failure leaves the pane's own commands listed, with the reason in the debug log.
   */
  private async loadCommands(rpc: PiRpc): Promise<void> {
    let r: PiResponse;
    try {
      r = await rpc.request('get_commands');
    } catch (err) {
      return this.debug(`pi: the command list was not read: ${shortReason(errorText(err))}`);
    }
    if (this.stopped) return;
    if (!r.success) return this.debug(`pi: the command list was refused: ${shortReason(r.error ?? 'refused')}`);
    const listed = obj(r.data)?.['commands'];
    const commands: AgentCommand[] = [];
    for (const v of Array.isArray(listed) ? listed : []) {
      const c = piCommand(v);
      if (c && !commands.some((x) => x.name === c.name)) commands.push(c);
      if (commands.length >= PI_COMMANDS_MAX) break;
    }
    this.piCommands = commands;
    this.publishCommands();
  }

  /** The `/` list: the pane's own `/rename` and `/compact`, then Pi's commands. */
  private publishCommands(): void {
    this.emit({ type: 'commands', commands: [...OWN_COMMANDS, ...this.piCommands] });
  }

  /**
   * The models the picker offers: Pi's `get_available_models`, read once per view and not awaited by the start. A
   * failure leaves the picker out (no `models` event); the reason goes to the debug log, never Pi's payload.
   */
  private async loadModels(rpc: PiRpc): Promise<void> {
    let r: Awaited<ReturnType<PiRpc['request']>>;
    try {
      r = await rpc.request('get_available_models');
    } catch (err) {
      return this.debug(`pi: the model list was not read: ${shortReason(errorText(err))}`);
    }
    if (this.stopped) return;
    if (!r.success) return this.debug(`pi: the model list was refused: ${shortReason(r.error ?? 'refused')}`);
    const listed = obj(r.data)?.['models'];
    const rows: PiModelRow[] = [];
    for (const v of Array.isArray(listed) ? listed : []) {
      const row = modelRow(v);
      if (row && !rows.some((x) => x.key === row.key)) rows.push(row);
    }
    this.modelRows = rows;
    this.publishModels();
  }

  private publishModels(): void {
    this.emit({ type: 'models', models: this.modelRows.map((r) => r.model), ...(this.modelInUse ? { current: this.modelInUse } : {}) });
  }

  private publishSession(): void {
    this.emit({
      type: 'session',
      sessionId: this.sessionId,
      harness: 'pi',
      ...(this.model ? { model: this.model } : {}),
      capabilities: this.capabilities(),
      setup: this.setup,
    });
  }

  private publishSettings(): void {
    const setting: AgentSetting = {
      id: PERMISSION_SETTING.pi,
      label: 'Tools',
      choices: PI_TOOL_ACCESS.map((v) => ({
        id: v,
        label: PERMISSION_LABELS[v] ?? v,
        description: PERMISSION_DESCRIPTIONS[v] ?? '',
        ...(v === 'tools-configured' ? { tone: 'danger' as const } : {}),
      })),
      current: this.toolAccess,
      note: 'Restarts Pi on this session; only while it is idle',
    };
    const thinking = this.thinkingSetting();
    const settings = thinking ? [setting, thinking] : [setting];
    const key = JSON.stringify(settings);
    if (key === this.settingsKey) return;
    this.settingsKey = key;
    this.emit({ type: 'settings', settings });
  }

  /**
   * The thinking picker: only for a model Pi offers more than `off` for, and only once Pi reported the level it runs.
   * The current value is Pi's report; one outside the computed levels is named as it is, with no choice checked.
   */
  private thinkingSetting(): AgentSetting | null {
    if (this.thinkingLevels.length < 2 || !this.thinkingLevel) return null;
    return {
      id: THINKING_SETTING,
      label: 'Thinking',
      choices: this.thinkingLevels.map((level) => ({ id: level, label: thinkingLabel(level) })),
      current: this.thinkingLevel,
      note: "From Pi's next model request",
    };
  }

  /**
   * The usage meter: `get_session_stats` (read only), single-flight; a read asked for while one is in flight runs once
   * it ends. Published only when it changed. A Pi that refuses the command is not asked again by this view; a failure
   * goes to the debug log, never Pi's payload.
   */
  private async readStats(): Promise<void> {
    if (this.statsRefused || this.stopped || !this.rpc) return;
    if (this.statsReading) {
      this.statsAgain = true;
      return;
    }
    this.statsReading = true;
    try {
      const r = await this.rpc.request('get_session_stats');
      if (this.stopped) return;
      if (!r.success) {
        this.statsRefused = true;
        return this.debug(`pi: the session statistics were refused: ${shortReason(r.error ?? 'refused')}`);
      }
      const usage = piUsage(r.data);
      if (!usage) return;
      const key = JSON.stringify(usage);
      if (key === this.usageKey) return;
      this.usageKey = key;
      this.emit(usage);
    } catch (err) {
      this.debug(`pi: the session statistics were not read: ${shortReason(errorText(err))}`);
    } finally {
      this.statsReading = false;
      if (this.statsAgain) {
        this.statsAgain = false;
        void this.readStats();
      }
    }
  }

  /**
   * The model in use, read again (`get_state`) after a run settles and after `thinking_level_changed`: an extension's
   * `pi.setModel` sends no event of its own. Single-flight like {@link readStats}; an answer that comes while a pick is
   * in flight is not adopted over it. A model that changed is published (picker, setup, thinking levels) with a notice.
   */
  private async syncModel(): Promise<void> {
    if (this.stopped || !this.rpc) return;
    if (this.syncReading) {
      this.syncAgain = true;
      return;
    }
    this.syncReading = true;
    try {
      const r = await this.rpc.request('get_state');
      if (this.stopped || !r.success || this.picking > 0) return;
      const data = obj(r.data);
      const before = this.modelInUse;
      if (!data || !this.adoptModel(data['model']) || this.modelInUse === before) return;
      const level = str(data['thinkingLevel']);
      if (level) this.thinkingLevel = level;
      this.publishSession();
      this.publishModels();
      this.publishSettings();
      const label = this.modelRows.find((m) => m.key === this.modelInUse)?.model.label ?? this.model ?? '';
      this.notice('info', 'model', `Pi now runs the model ${label}: it was changed outside this pane, most likely by an extension`);
      if (this.usageKey) void this.readStats();
    } catch (err) {
      this.debug(`pi: the model in use was not read again: ${shortReason(errorText(err))}`);
    } finally {
      this.syncReading = false;
      if (this.syncAgain) {
        this.syncAgain = false;
        void this.syncModel();
      }
    }
  }

  /** The session's name as plain text (an empty one, or none, is null); published when it changed. */
  private publishName(v: unknown): void {
    const name = typeof v === 'string' ? plainText(v, NAME_MAX) || null : null;
    if (name === this.sessionName) return;
    this.sessionName = name;
    this.emit({ type: 'name', name });
  }

  /**
   * An extension's `setTitle`, `setStatus` (`statusKey`, `statusText`; no text clears it) or `setWidget` (`widgetKey`,
   * `widgetLines`; no lines clear it; Pi sends only string lines over RPC) kept for the status row. Plain text only,
   * bounded; an entry past the bounds is dropped and counted. Fire-and-forget: Pi expects no answer.
   */
  private extensionUi(method: 'setStatus' | 'setWidget' | 'setTitle', r: PiRecord): void {
    if (method === 'setTitle') {
      const title = typeof r['title'] === 'string' ? plainText(r['title'], EXT_TEXT_MAX) : '';
      this.extTitle = title || undefined;
      return this.publishExtensions();
    }
    const rawKey = str(r[method === 'setStatus' ? 'statusKey' : 'widgetKey']);
    const key = rawKey ? plainText(rawKey, EXT_KEY_MAX) : '';
    if (!key) return this.dropped.add(`ui:${method}`);
    if (method === 'setStatus') {
      const text = typeof r['statusText'] === 'string' ? plainText(r['statusText'], EXT_TEXT_MAX) : '';
      if (!text) this.extStatuses.delete(key);
      else if (this.extStatuses.has(key) || this.extStatuses.size < EXT_STATUSES_MAX) this.extStatuses.set(key, text);
      else return this.dropped.add('ui:setStatus');
    } else {
      const raw = r['widgetLines'];
      // Cut to the cap before any line is cleaned, so a widget of many lines costs no more than ten.
      const lines = (Array.isArray(raw) ? raw.slice(0, EXT_WIDGET_LINES_MAX) : [])
        .filter((l): l is string => typeof l === 'string')
        .map((l) => plainText(l, EXT_TEXT_MAX))
        .filter(Boolean);
      if (lines.length === 0) this.extWidgets.delete(key);
      else if (this.extWidgets.has(key) || this.extWidgets.size < EXT_WIDGETS_MAX) this.extWidgets.set(key, lines);
      else return this.dropped.add('ui:setWidget');
    }
    this.publishExtensions();
  }

  private publishExtensions(): void {
    const status: AgentExtensionStatus | null =
      this.extTitle || this.extStatuses.size || this.extWidgets.size
        ? {
            ...(this.extTitle ? { title: this.extTitle } : {}),
            statuses: [...this.extStatuses].map(([key, text]) => ({ key, text })),
            widgets: [...this.extWidgets].map(([key, lines]) => ({ key, lines })),
          }
        : null;
    const key = JSON.stringify(status);
    if (key === this.extKey) return;
    this.extKey = key;
    const event: AgentEvent = { type: 'extensions', status };
    this.emit(event);
  }

  private notice(level: 'info' | 'warn', code: string, text: string): void {
    if (text) this.emit({ type: 'notice', level, code, text: clipAgentText(text) });
  }
}
