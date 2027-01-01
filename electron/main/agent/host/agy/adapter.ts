/**
 * Antigravity (`agy acp`) as a native harness (docs/design/agent-pane-controls.md). `agy acp` runs as the child of
 * the helper's broker on the session's host; the broker's ACP proxy keeps the session state agy never reports (which
 * prompts are open, the last session-ready payload, whether a load runs) and sends it to every view on attach and
 * after every ring gap. This adapter is a view of it: it attaches, takes the state, opens or loads the session, sets
 * the session's mode, and maps agy's updates and requests onto the pane's events. It sends the methods of
 * `ACP_CLIENT_REQUESTS` and `session/cancel`, and nothing else (`AcpClient`).
 *
 * The rules it holds (each with a test that fails when the rule is broken):
 *
 * - **The mode is always set by the cockpit**, after every `session/new` and `session/load` (this view's or another's,
 *   also one that failed) and on every attach and every gap, also while a prompt is open (P0's AP27: `session/set_mode`
 *   leaves a running turn alone). Until agy confirmed it the turn is held, so the host forwards no prompt first: the
 *   start does not resolve, and after the start the turn runs and `send` refuses. agy starts a session with no saved
 *   mode in Auto wherever Auto is available [D], so the mode agy reports is never trusted. A mode agy reports that the
 *   cockpit did not ask for: before the set is confirmed, it is set back (with a notice); after it, a looser one ends
 *   the session and a stricter one is adopted with a notice. A set that fails after the start, and a load of this
 *   view's that agy fails, end the session (cancel, then the helper stops agy): agy's mode is then not known. A failed
 *   start stops the broker too. Once ended, nothing more is sent. A set's answer is settled when its line is
 *   handled, so a report in the same chunk is judged against it. The newest confirmed answer is shown; an older one
 *   never overwrites a newer choice. A refused pick leaves what agy last took, unless agy reported the picked mode
 *   while it was in flight (that report is judged then); a pick agy does not answer ends the session. A set in flight,
 *   and a gap until its state line, hold the turn. A mode agy refuses at start falls back to Ask with a notice.
 * - **The picker** offers Plan, Accept edits and Auto only when the session reports them (Ask always), plus Skip
 *   permissions. Auto is agy's own mode, set with `session/set_mode` like the others; it is what a new session starts
 *   at by default (the shipped Preferences default), and a session that does not report it, or a helper or agy that
 *   refuses it, starts at Ask with a notice. Skip permissions is a launch flag: shown from `broker.allowBypass` (the
 *   helper's listing for a live process), never from the record, and changed only by a restart in main.
 * - **Un-asked actions** (AT31): at Ask and Plan a tool call of kind `execute`, `edit`, `delete` or `move`, at Accept
 *   edits one of kind `execute`, `delete` or `move` (`watchedKinds`), that this view saw start and that ends
 *   `completed`, or `failed` after it was `in_progress`, with no `session/request_permission` for it, proves agy did
 *   not ask (its own settings decided); so does a call this view denied that completes anyway. A call of a from-0 ring
 *   replay is judged at the level then in force (the modes the replayed frames report). The level shows "<level>:
 *   agy's own settings decide" with the `unsafe` badge for the rest of this view, and a notice says why. The one
 *   exclusion: an `edit` of this session's own plan under `<data dir>/brain/<session id>/`, with the data directory
 *   as the helper reports it; none reported, no exclusion.
 * - **History**: the ring first; a gap resets the view and, once no prompt is open, `session/load` reads it again (at
 *   most {@link GAP_LOADS_MAX} times per attach, never for a gap during a load's own replay); the notice says which.
 *   A load's replay folds at most the newest {@link HISTORY_CAP} messages, with a notice counting the rest.
 * - **Requests**: a card per request of agy's still waiting; a replayed one the state does not list as waiting, or
 *   one another view answered (`request_answered`), is no card.
 * - **Commands** (wave A1, rank 28): agy's `available_commands_update` is the `/` list (name and description, a cost or
 *   risk hint where one is known); a typed command is sent as the user's text, and agy decides what it is, under the
 *   session's level (each edit or command it then makes still asks at Ask). `/goal` is refused (any line that starts
 *   with it), listed or not, with why: agy would keep re-prompting the model for the rest of the session.
 * - **Model and thinking** (rank 29): agy's `model` and `thought_level` config options, set with
 *   `session/set_config_option` only for those two ids (`AGY_CONFIG_IDS`; the client and the helper refuse any other,
 *   `mode` above all, which changes the permission mode with no `current_mode_update`). Offered only on a helper whose
 *   state line names them (`configIds`). A mode inside any `configOptions` (a session answer, the state, a
 *   `config_option_update`, a config answer) is a mode report, judged by the mode rule above. A pick agy took is
 *   recorded in the app's memory (`./choices.ts`) and set again after this view's own `session/load` (agy forgets it in
 *   a new process), holding the turn meanwhile; one agy does not take again leaves agy's default, with a notice. A
 *   user's pick holds the turn too until agy answered it (wave A2), so a message waits and Send now is refused.
 * - **Usage** (rank 30): `usage_update` `used`/`size` and the newest token counts agy reported (`turnUsage`, a prompt
 *   answer's `usage`); never a cost.
 * - **Plan** (rank 32): an `update_steps` tool call whose steps all read is the plan; the tool row stays as it is.
 * - **Send now** (wave A2, rank 31): a second `session/prompt` while a prompt is open (`steer`), only while nothing
 *   else holds the turn (a level or model being set, a gap, a load's replay, a message of this view's not yet taken);
 *   it resolves once the proxy's "prompt started" frame for it came (agy has it), and rejects with why when it was
 *   refused before that. agy reads it at its next step, never in the middle of a tool call. The turn runs until the
 *   last open prompt ended: the first prompt's answer carries no `usage`, the last one's does.
 * - **Images** (rank 33): only when agy's `initialize` answer announces `promptCapabilities.image`; `image` blocks
 *   (base64 and type) before the text block. No audio.
 * - **Plan limits** (wave A3, rank 35): `agy usage --json` run by the host's helper (outside ACP, no model call;
 *   figures only) through main's one reader per host (`broker.agyUsage`, `./limits.ts`): only while the host's
 *   `harness.yaml` names an agy limit (D2), read once the session started and after each turn, at most once a minute
 *   per host. The `limits` event carries the five-hour and weekly window of the model in use's group, and none when
 *   that group is not certain. Never `/usage` as a prompt for it (that would add a turn to the conversation). A view
 *   started without a reader (old wiring) reads none.
 * - **Fork** (wave A3, rank 37): `capabilities.fork`, only when agy's `initialize` answer announces
 *   `sessionCapabilities.fork` (what the helper's fork requires too); main makes the fork (the helper's short `agy acp`
 *   sends `session/fork`) and starts a new tab on the fork's own session id, which this adapter loads like any other.
 *   The fork starts at Ask (D1) and with agy's own model and thinking defaults: the source's picks are kept by its
 *   session id (`./choices.ts`), which the fork does not have.
 * - **`@` mentions** (rank 36): the helper's `agent-files` search, its answer checked here as main checks it
 *   (`checkMentionFiles`); a file that search offered and that the message names as `@path` goes as a `resource_link`
 *   (a `file://` URI inside the session's directory, its path as the name) after the text. A typed `@path` no search
 *   of this view offered, and a directory, stay plain text (whether agy reads such text as a mention is not known).
 *
 * Wire behaviour not verified (AP28 has not run): what Plan and Accept edits do with an edit outside the project, with
 * agy's own configuration files and with a command; what agy does after a plan is approved and whether it leaves Plan
 * by itself (if it does, the mode rule above treats it as a mode the cockpit did not ask for); whether a variable moves
 * agy's data directory. The adapter fails closed on each.
 *
 * Nothing agy sends is logged: not an answer, not an update, not a question's text or answer. Unknown update kinds and
 * request names are counted by a bounded name (`boundedName`).
 */
import { firstLineVersion } from '../versionProbe';
import { randomUUID } from 'node:crypto';
import {
  clipAgentText,
  type AgentCommand,
  type AgentQuestion,
  type AgentRequestKind,
  type AgentSetting,
  type AgentSetup,
  type AgentEvent,
  THINKING_SETTING,
  type ApprovalChoice,
  type HarnessAvailability,
  type HarnessCapabilities,
  type HarnessId,
  type MentionSearch,
} from '@shared/agent/types';
import { isAgentImageType, type AgentImage, type AgentImageRef } from '@shared/agent/images';
import { checkMentionFiles, isMentionPath } from '@shared/agent/mention';
import {
  AGY_LEVEL_LABELS,
  AGY_LEVEL_SETTING,
  AGY_MIN_VERSION,
  AGY_UNASKED_SUFFIX,
  AGY_GOAL_REFUSAL,
  isAgyConfigId,
  isAgyGoalCommand,
  type AgyConfigId,
  AGY_AUTO_DESCRIPTION,
  AGY_FALLBACK_LEVEL,
  AGY_OFFERED_MODES,
  agyLevelDangerous,
  AGY_PROTOCOL_VERSION,
  agyVersionAtLeast,
  isAgyLevel,
  isAgySessionId,
  type AgyLevel,
  type AgyMode,
} from '@shared/agent/agy';
import { labelChoices } from '@shared/agent/choiceLabels';
import type { Emit, HarnessAdapter, StartOptions } from '../adapter';
import { HELPER_TOO_OLD_FOR_AGY_USAGE, isNoSuchBroker, type AgyUsageGroup, type BrokerClient } from '../broker';
import { DropCounter } from '../bounded';
import { shortReason } from '../historyFailure';
import { searchMentionFiles } from '../fileMention';
import { AcpClient, AcpTimeoutError } from '../acp/client';
import { ACP_ERR, AcpError, acpTableFor, boundedName, COCKPIT, type JsonRpcId } from '../acp/protocol';
import { brokerAcpTransport, type AcpTransport, type AcpViewEnd } from '../acp/transport';
import { AgyMapper, commandLine, diffText, mergeTool, obj, plainLine, replayRow, str, visibleText, type AgyRecord, type AgyTool } from './mapper';
import { isOwnPlanEdit, judgeReportedMode, modeOfLevel, modeRank, watchedKinds } from './policy';
import { commandsOf, configOf, planOf, tokenCounts, usageUpdateOf, type AgyConfig, type ConfigSelect, type TokenCounts } from './controls';
import { agyChoices, type AgyChoiceStore } from './choices';
import { groupOf, limitsOfGroup, type AgyUsageSource } from './limits';


export const SIGN_IN_MESSAGE =
  'Antigravity is not signed in on this host. In a terminal tab there, run `agy login` (on a host without a browser, `agy login --no-browser`), then start the session again.';
const PROFILE_SIGN_IN_MESSAGE =
  'Antigravity needs sign-in for this profile. Open New agent, select this host and profile, and sign in there before reloading this window.';
/** The code at the start of the error when agy no longer has the conversation: main halts the tab (P3). */
export const AGY_SESSION_GONE = 'agy-session-gone';
export const SESSION_GONE_MESSAGE = `${AGY_SESSION_GONE}: agy no longer has this conversation on this host`;
export const isAgySessionGone = (err: unknown): boolean => (err instanceof Error ? err.message : String(err)).includes(AGY_SESSION_GONE);
export const RESTART_NEEDED = 'Skip permissions is a launch flag: agy is restarted on this session to change it, only while it is idle';
export const STRICT_FALLBACK_MESSAGE =
  "This session's recorded level could not be read, so it was started at Ask. Choose a level in the permission picker to change it.";
export const NO_STATE_MESSAGE =
  "The helper did not report the Antigravity session's state: it may be too old for Antigravity (reconnecting the project updates it).";
export const HISTORY_GAP_MESSAGE =
  'Part of this conversation was dropped by the helper before this view could read it. The conversation is read again once no turn runs.';
export const HISTORY_GAP_NO_RELOAD_MESSAGE =
  'Part of this conversation was dropped by the helper before this view could read it. It is shown from that point on; reopen the tab to read it all.';
export const INVALID_SESSION_MESSAGE = 'the helper reported a session id the cockpit does not accept';
/** What the helper's proxy answers to a `session/set_mode` naming a mode its allowlist does not hold (`acpAgyTable.modes`). */
const HELPER_MODE_REFUSAL = 'the cockpit does not offer this mode';
export const OLD_HELPER_CONFIG_MESSAGE =
  "This host's helper is older than this app and cannot change agy's model or thinking level. Reconnect the project to update it.";

export const NO_TURN_TO_STEER = 'no turn is running: the message is sent as the next turn';
export const STEER_HELD =
  "the turn is held (agy's level or model is being set, or its conversation read): the message is sent when the turn ends";
export const IMAGES_NOT_ANNOUNCED = 'agy does not take images in this session';
/** Most `@` files one message links (as `resource_link` blocks). */
export const MENTION_LINKS_MAX = 20;
/** Most paths this view remembers as offered by its `@` searches (the oldest go first). */
const OFFERED_FILES_MAX = 2000;

/** The newest messages a `session/load` replay folds (as Claude's history read does). */
export const HISTORY_CAP = 200;
/** The most loads one attach sends after gaps (a ring too small for the conversation must not loop). */
export const GAP_LOADS_MAX = 2;

const LEVEL_LABELS = AGY_LEVEL_LABELS;
const LEVEL_DESCRIPTIONS: Record<AgyLevel, string> = {
  plan: 'agy plans first and writes its plan in its own data directory; your next message reviews it',
  default: "Asks before edits and commands, unless agy's own settings on this host already allow the action; reading is not asked",
  'accept-edits': 'Edits in the workspace go without asking; whether commands ask is not yet verified for agy',
  auto: AGY_AUTO_DESCRIPTION,
  'skip-permissions': "agy's --dangerously-skip-permissions: nothing asks, every tool runs. Restarts agy on this session",
};
export const levelLabel = (level: string): string => (isAgyLevel(level) ? LEVEL_LABELS[level] : level);

/**
 * What the cockpit itself says about a permission request, ahead of agy's own title, so agy's text cannot push it out
 * of view: that the call asks to run outside agy's sandbox (`rawInput.BypassSandbox`, probed on agy 1.6.4 at Auto),
 * and what agy's own Auto review decided (`_meta.antigravity.autoReview`, on the request or its tool call), when agy
 * says either. The facts are a bracketed prefix of the same title string as agy's text: a title cannot hide a real
 * prefix, but it can imitate one, so the prefix is a hint for the user and never a proof.
 */
export function requestFacts(params: AgyRecord, t: Pick<AgyTool, 'rawInput'>): string[] {
  const facts: string[] = [];
  if (obj(t.rawInput)?.['BypassSandbox'] === true) facts.push("asks to run outside agy's sandbox");
  const review =
    obj(obj(obj(params['_meta'])?.['antigravity'])?.['autoReview']) ??
    obj(obj(obj(obj(params['toolCall'])?.['_meta'])?.['antigravity'])?.['autoReview']);
  const decision = plainLine(str(review?.['decision']) ?? '', 40);
  if (decision) facts.push(`agy's Auto review: ${decision}`);
  return facts;
}

/** What the pane cannot do with an agy session in this package (shown in the setup panel). */
const UNSUPPORTED = [
  '/goal (agy would keep re-prompting the model for the rest of the session)',
  'archive and delete of earlier sessions (agy has no such call)',
  'approve or deny always (an "always" option agy sends is not offered: agy may keep it in its own settings)',
  'subagents (shown as tools)',
];

const START_STATE_TIMEOUT_MS = 15_000;
const LOAD_TIMEOUT_MS = 120_000;
const READY_WAIT_MS = 120_000;
/** How long stopSession waits for a cancelled prompt's answer before the helper stops agy. */
const SETTLE_WAIT_MS = 2000;

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

interface SessionState {
  attach: number;
  asOf: number;
  /** agy's UUID, or '' (none bound, or one the cockpit does not accept: `invalidSession`). */
  sessionId: string;
  invalidSession: boolean;
  prompts: { attach: number; id: JsonRpcId }[];
  /** agy's requests still waiting, by key; null from a helper that does not report them. */
  pending: Set<string> | null;
  loadInFlight: boolean;
  newInFlight: boolean;
  ready: AgyRecord | null;
  dataDir: string | null;
  /** The config ids the helper forwards to `session/set_config_option`; null from a helper older than that (no picker). */
  configIds: Set<string> | null;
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
  let pending: Set<string> | null = null;
  if (Array.isArray(p['pending'])) {
    pending = new Set();
    for (const raw of p['pending']) {
      const id = obj(raw)?.['id'];
      if (typeof id === 'string' || typeof id === 'number') pending.add(JSON.stringify(id));
    }
  }
  const sid = str(p['sessionId']) ?? '';
  return {
    attach: p['attach'],
    asOf: p['asOf'],
    sessionId: isAgySessionId(sid) ? sid : '',
    invalidSession: sid !== '' && !isAgySessionId(sid),
    prompts,
    pending,
    loadInFlight: p['loadInFlight'] === true,
    newInFlight: p['newInFlight'] === true,
    ready: obj(p['ready']),
    dataDir: str(p['dataDir']) ?? null,
    configIds: Array.isArray(p['configIds']) ? new Set(p['configIds'].filter(isAgyConfigId)) : null,
  };
}

const promptKey = (attach: unknown, id: unknown): string => `${String(attach)} ${JSON.stringify(id)}`;

/**
 * A prompt as a `_cockpit/prompt_started` frame carries it: its text blocks, and its images as placeholders (the frame
 * names an image's type, never its data).
 */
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

/** A `file://` URI of a path inside the session's directory (each segment percent-encoded). */
export function fileUri(cwd: string, path: string): string {
  const abs = `${cwd.replace(/\/+$/, '')}/${path}`;
  return `file://${abs.split('/').map(encodeURIComponent).join('/')}`;
}

/** The `@path` and `@"path"` words of a message (an `@` at the start or after whitespace), in order. */
export function mentionWords(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?<!\S)@(?:"([^"\n]+)"|([^\s"]+))/g)) out.push(m[1] ?? m[2] ?? '');
  return out;
}

interface PermissionCard {
  type: 'permission';
  rpcId: JsonRpcId;
  toolCallId: string;
  /** Every option agy sent (an "always" one is kept to know it, never offered or answered). */
  options: { optionId: string; kind: string }[];
}

/** An error whose start must not stop the broker: it may hold another tab's session. */
class KeepBrokerError extends Error {}
interface QuestionProp {
  key: string;
  /** The companion free-text property agy adds (`<key>_other`) [P, P0]. */
  otherKey?: string;
  options: { label: string; value: string }[];
  multi: boolean;
}
interface QuestionCard {
  type: 'question';
  rpcId: JsonRpcId;
  toolCallId: string;
  props: QuestionProp[];
}
type Card = PermissionCard | QuestionCard;

/** One form property's options: `oneOf`/`anyOf` of `{const, title}`, or `enum` (also under `items` for an array). */
function propOptions(p: AgyRecord): { label: string; value: string }[] | null {
  const src = p['type'] === 'array' ? (obj(p['items']) ?? {}) : p;
  const out: { label: unknown; value: string }[] = [];
  for (const raw of [...(Array.isArray(src['oneOf']) ? src['oneOf'] : []), ...(Array.isArray(src['anyOf']) ? src['anyOf'] : [])]) {
    const o = obj(raw);
    const value = o?.['const'];
    if (typeof value === 'string' || typeof value === 'number') out.push({ label: str(o!['title']) ?? String(value), value: String(value) });
  }
  if (out.length === 0 && Array.isArray(src['enum'])) for (const v of src['enum']) if (typeof v === 'string') out.push({ label: v, value: v });
  // An answer is found by its label, so labels must differ (the shared rule, `labelChoices`: invisible characters
  // deleted, clipped at 120, a clash told apart by the value); labels that still clash refuse the question (null).
  return labelChoices(out);
}

export interface AgyAdapterOptions {
  debug?: (line: string) => void;
  version?: () => Promise<string>;
  transport?: (client: BrokerClient, id: string, from: number) => AcpTransport;
  settleWaitMs?: number;
  stateTimeoutMs?: number;
  /** The client's request time limit (tests). */
  requestTimeoutMs?: number;
  /** Where the user's model and thinking picks are kept (default: the app's shared store). */
  choices?: AgyChoiceStore;
  /** The clock the plan-limit reads are timed by (tests). */
  now?: () => number;
}

const agyVersion = (): Promise<string> => firstLineVersion('agy');

/** The option kinds an approval card offers (`allow_always`, `reject_always` are never offered or answered). */
const OFFERED_KINDS: ReadonlySet<string> = new Set(['allow_once', 'reject_once']);
/** ACP's tool kinds for a file change: an approval of one is a file-change card. */
const FILE_KINDS: ReadonlySet<string> = new Set(['edit', 'delete', 'move']);

export class AgyAdapter implements HarnessAdapter {
  readonly harness: HarnessId = 'agy';
  private readonly debug: (line: string) => void;
  private readonly version: () => Promise<string>;
  private readonly makeTransport: (client: BrokerClient, id: string, from: number) => AcpTransport;
  private readonly settleWaitMs: number;
  private readonly stateTimeoutMs: number;
  private readonly requestTimeoutMs: number | undefined;
  private readonly dropped: DropCounter;
  private readonly choices: AgyChoiceStore;
  private readonly now: () => number;

  private emit: Emit = () => {};
  private broker: { client: BrokerClient; id: string; agyUsage?: AgyUsageSource } | null = null;
  private client: AcpClient | null = null;
  private mapper = new AgyMapper('');
  private nonce = '';
  private cwd = '';
  private sessionId = '';
  private model: string | undefined;
  private started = false;
  private stopped = false;
  /** Why the session was ended by the adapter (a looser mode, a failed set or load, agy gone): nothing more is sent. */
  private ending: string | null = null;
  /** agy answered this view's `session/load` -32002 (`sessionGone`). */
  private gone = false;

  // The session state, as the proxy last stated it and the frames after it updated it.
  private myAttach = -1;
  private asOf = -1;
  private dataDir: string | null = null;
  private stateLoadInFlight = false;
  /** agy's requests the last state listed as still waiting (keys); null from a helper that does not list them. */
  private pendingIds: Set<string> | null = null;
  private states = 0;
  private firstState: { resolve: (s: SessionState) => void; reject: (e: Error) => void } | null = null;
  /** Waiting for a session-ready frame; called with why the load failed when a "load failed" frame came instead. */
  private readyWaiters: Array<(failed: string | null) => void> = [];
  /** A live session-ready frame came (another view's new or load finished). */
  private readySeen = false;
  /** The open prompts (`attach id`), as the state and the live frames say. */
  private readonly prompts = new Set<string>();
  /** This view's prompt ids still waiting for agy's answer, and those whose "prompt started" frame came. */
  private readonly ownPrompts = new Set<string>();
  private readonly ownStarted = new Set<string>();
  /** Send now prompts of this view not yet started: settled by their "prompt started" frame or their refusal. */
  private readonly steerWaiters = new Map<string, (err: Error | null) => void>();
  /** agy's `initialize` answer announced `promptCapabilities.image` (wave A2, rank 33). */
  private promptImages = false;
  /** agy's `initialize` answer announced `sessionCapabilities.fork` (wave A3, rank 37), as the helper's fork requires. */
  private sessionFork = false;
  /** The files this view's `@` searches offered (path: is a directory), newest last. */
  private readonly offeredFiles = new Map<string, boolean>();
  private turnId: string | null = null;
  private turnN = 0;
  /** The first prompt of the turn that ended other than ok (cancelled, failed) while another stayed open: the turn's outcome. */
  private turnOutcome: { outcome: 'interrupted' | 'failed'; error?: string } | null = null;
  private settleWaiters: Array<() => void> = [];

  // Modes.
  /** The level the session runs (Skip permissions comes from the launch flag alone). */
  private level: AgyLevel = AGY_FALLBACK_LEVEL;
  private allowBypass = false;
  /** The modes the session reports. */
  private available = new Set<string>();
  /** The mode agy confirmed last at the cockpit's request and that is shown (null until the initial set). */
  private applied: AgyMode | null = null;
  /** The modes of the sets in flight, with how many of each. */
  private readonly inFlight = new Map<string, number>();
  private setsInFlight = 0;
  private modeGen = 0;
  /** The newest set agy confirmed: shown once no set is in flight. */
  private confirmed: { gen: number; mode: AgyMode } | null = null;
  /** After a new, a load or an attach, until the cockpit's own set is confirmed. */
  private initialSet = true;
  /** A mode agy reported during the initial set that was not the one asked for. */
  private reportedBeforeSet: string | null = null;
  /** Re-asserts after the start still waiting for agy: they hold the turn. */
  private reasserting = 0;
  /** The mode a from-0 ring replay reports along its frames (the level in force for a replayed call); reset on every state line. */
  private replayMode: string | null = null;
  /** How many live mode reports agy sent, and the last one: a pick agy refuses is judged by a report made while it was in flight. */
  private reports = 0;
  private lastReport: { mode: string; n: number } | null = null;
  /** A gap was seen and its state line has not come yet: the turn is held. */
  private awaitingState = false;

  // History.
  private gapLoads = 0;
  private loadAfterGap = false;
  /** This view's own `session/load` is in flight (the start's or a gap's). */
  private ownLoading = false;
  /** The load this view sent after a gap runs: it holds the turn, so the host queues what the user sends meanwhile. */
  private gapLoading = false;
  /**
   * A load's replay being folded: rows by key, oldest first, at most {@link HISTORY_CAP}. `reflected`: a replay the
   * state already shows ended (its frames are at or before `asOf` and no load was in flight): it holds nothing.
   */
  private replay: { rows: Map<string, AgyRecord[]>; omitted: number; lastKind: string; run: number; reflected: boolean } | null = null;

  // Requests and the un-asked-action detection.
  private readonly cards = new Map<string, Card>();
  private readonly cardOf = new Map<string, string>();
  private cardN = 0;
  /** Tool calls agy asked about (a permission request or a question was seen for them). */
  private readonly askedTools = new Set<string>();
  /** Tool calls this view denied or cancelled: one that completes anyway ran against the answer. */
  private readonly deniedTools = new Set<string>();
  /** Tool calls whose first `tool_call` this view saw (live, or in the ring; not in a load replay). */
  private readonly seenStart = new Set<string>();
  /** Tool calls seen `in_progress`: one that fails after that ran. */
  private readonly ranTools = new Set<string>();
  private unasked = false;

  /** agy's `/` list as it last announced it. */
  private commands: AgentCommand[] = [];
  private commandsKey = '';
  // Model and thinking (wave A1, rank 29).
  /** The config ids the helper forwards; null: a helper older than that (no picker, a notice). */
  private configIds: Set<string> | null = null;
  /** agy's model and thinking options as it last reported them. */
  private config: AgyConfig = {};
  private modelsKey = '';
  /** Picks and re-applies in flight. A re-apply holds the turn, so the next message goes to the recorded model. */
  private reapplying = 0;
  /** The user's model or thinking picks agy has not answered yet: they hold the turn like a level pick does. */
  private configPicks = 0;
  private oldHelperTold = false;
  // Usage (rank 30).
  private usage: (TokenCounts & { contextUsed?: number; contextWindow?: number }) | null = null;
  private usageKey = '';
  // Plan limits (wave A3, rank 35).
  /** The groups the last `agy usage` read gave; null before one did. */
  private usageGroups: AgyUsageGroup[] | null = null;
  /** The limits last shown (an empty one is never sent first). */
  private limitsKey = '{}';
  /** The helper said it is too old to read them (its own refusal, never a dropped channel): this view does not ask again. */
  private limitsOff = false;
  /** A read after a turn that waits for the shortest time between two reads. */
  private limitsTimer: NodeJS.Timeout | null = null;
  /** The plan last shown (rank 32), so an unchanged one is not sent again. */
  private planKey = '';
  private sessionName: string | null = null;
  private settingsKey = '';
  private exitDetail: string | null = null;

  constructor(opts: AgyAdapterOptions = {}) {
    this.debug = opts.debug ?? (() => {});
    this.version = opts.version ?? agyVersion;
    this.makeTransport = opts.transport ?? brokerAcpTransport;
    this.settleWaitMs = opts.settleWaitMs ?? SETTLE_WAIT_MS;
    this.stateTimeoutMs = opts.stateTimeoutMs ?? START_STATE_TIMEOUT_MS;
    this.requestTimeoutMs = opts.requestTimeoutMs;
    this.dropped = new DropCounter(this.debug);
    this.choices = opts.choices ?? agyChoices();
    this.now = opts.now ?? Date.now;
  }

  async probe(): Promise<HarnessAvailability> {
    let version: string;
    try {
      version = await this.version();
    } catch {
      return { available: false, reason: 'agy was not found on PATH' };
    }
    if (!agyVersionAtLeast(version)) {
      return { available: false, ...(version ? { version } : {}), reason: `Antigravity (agy) ${AGY_MIN_VERSION} or newer is required` };
    }
    return { available: true, version };
  }

  capabilities(): HarnessCapabilities {
    return {
      approvals: true,
      interrupt: true,
      approveForSession: false,
      denyWithMessage: false,
      questions: true,
      steer: true,
      // Main forks (the helper's short `agy acp`, `session/fork`) and opens the fork in a new tab (wave A3, rank 37),
      // only when agy announced `sessionCapabilities.fork` (before the start: not yet).
      fork: this.sessionFork,
      resume: true,
      listSessions: false,
      readHistory: true,
      thinking: 'text',
      subagents: 'none',
      // Rate limits from `agy usage` through the helper (wave A3, rank 35); agy reports no cost.
      usage: { tokens: true, contextWindow: true, costUsd: false, rateLimits: true },
      commands: 'slash',
      mcpControl: false,
      images: this.promptImages,
      fileMentions: this.broker !== null,
    };
  }

  sessionGone(): boolean {
    return this.gone;
  }

  async start(opts: StartOptions, emit: Emit): Promise<void> {
    const broker = opts.broker;
    if (!broker) throw new Error('an Antigravity session runs only under the helper');
    this.emit = emit;
    this.broker = { client: broker.client, id: broker.id, ...(broker.agyUsage ? { agyUsage: broker.agyUsage } : {}) };
    try {
      await this.startView(opts, broker);
    } catch (err) {
      // A start that failed leaves no agy behind it running at a mode the cockpit did not set (AT6, AT8). A view
      // detached meanwhile is the host's stop, and a broker holding another session is not this tab's to stop.
      if (!this.stopped && !(err instanceof KeepBrokerError)) {
        // The view this stop ends is this failed start's: it says nothing more, so the host shows why it failed (a
        // view end first would end the host session and drop the error, and main could not halt on -32002).
        this.ending ||= errorText(err) || 'the session did not start';
        await broker.client.stop(broker.id).catch(() => undefined);
      }
      throw err;
    }
  }

  private async startView(opts: StartOptions, broker: NonNullable<StartOptions['broker']>): Promise<void> {
    if (opts.resume) throw new Error('an Antigravity session is named by its session id at launch, never resumed by `resume`');
    this.cwd = opts.cwd;
    this.nonce = randomUUID().slice(0, 8);
    this.mapper = new AgyMapper(`${this.nonce}.`);
    this.allowBypass = broker.allowBypass === true;
    const recorded = opts.permissions?.agyLevel;
    // Told once the session is open: a load's replay starts with a reset, which would clear them.
    const startNotices: string[] = [];
    // The Skip state of a live process is the helper's (`allowBypass`), never the record (AT24).
    if (this.allowBypass) this.level = 'skip-permissions';
    else if (recorded === 'skip-permissions') {
      this.level = AGY_FALLBACK_LEVEL;
      startNotices.push('This session was recorded as Skip permissions, but agy runs without that flag: it asks (Ask).');
    } else this.level = recorded ?? AGY_FALLBACK_LEVEL;
    if (broker.strictFallback) startNotices.push(STRICT_FALLBACK_MESSAGE);

    const transport = this.makeTransport(broker.client, broker.id, broker.from);
    const state = new Promise<SessionState>((resolve, reject) => (this.firstState = { resolve, reject }));
    state.catch(() => undefined);
    const client = new AcpClient(transport, this.nonce, {
      notification: (method, params, seq) => this.notification(method, params, seq),
      request: (id, method, params, seq) => this.request(id, method, params, seq),
      record: (r) => this.record(r),
      gap: () => this.gap(),
      exit: (why) => this.viewEnded(why),
    }, this.requestTimeoutMs, acpTableFor('agy'));
    this.client = client;
    await transport.attached;
    const first = await this.withTimeout(state, this.stateTimeoutMs, NO_STATE_MESSAGE);

    const init = obj(await client.request('initialize', {
      protocolVersion: AGY_PROTOCOL_VERSION,
      // No file-system or terminal methods (agy then keeps file and command work to itself), questions as forms.
      clientCapabilities: { elicitation: { form: {} } },
      clientInfo: { name: 'agent-cockpit', title: 'Agent Cockpit', version: '1' },
    }));
    this.checkVersion(init);
    // Images only when agy announces them (no per-model report exists [U]).
    this.promptImages = obj(obj(init?.['agentCapabilities'])?.['promptCapabilities'])?.['image'] === true;
    // Fork as the helper checks it: the capability is there and is neither null nor false.
    const fork = obj(obj(init?.['agentCapabilities'])?.['sessionCapabilities'])?.['fork'];
    this.sessionFork = fork !== undefined && fork !== null && fork !== false;

    const loaded = await this.openSession(broker.sessionId, first);
    for (const text of startNotices) this.notice('warn', 'permission-mode', text);
    this.publishSession();
    this.publishCommands(true);
    await this.assertMode(true);
    if (this.ending) throw new Error(this.ending);
    // agy forgets a model and a thinking level picked in another process: this view's load sets them again.
    if (loaded) await this.reapplyChoice();
    if (this.ending) throw new Error(this.ending);
    this.started = true;
    this.publishSettings();
    this.publishModels();
    this.tellOldHelper();
    this.syncTurn('ok');
    this.readLimits(false);
  }

  private checkVersion(init: AgyRecord | null): void {
    const protocol = init?.['protocolVersion'];
    const version = str(obj(init?.['agentInfo'])?.['version']) ?? '';
    if (protocol === AGY_PROTOCOL_VERSION && agyVersionAtLeast(version)) return;
    throw new Error(
      `This agy cannot be used: it is version ${plainLine(version, 40) || 'unknown'} speaking ACP protocol version ${typeof protocol === 'number' ? protocol : 'unknown'}; ` +
        `the cockpit needs agy ${AGY_MIN_VERSION} or newer speaking protocol version ${AGY_PROTOCOL_VERSION}`,
    );
  }

  /**
   * A live session (the broker holds one), one being opened by another view, a load of the recorded one, or a new one.
   * True when this view loaded it (agy's model and thinking are then its defaults again).
   */
  private async openSession(launched: string, state: SessionState): Promise<boolean> {
    if (state.invalidSession) throw new KeepBrokerError(INVALID_SESSION_MESSAGE);
    if (state.ready && state.sessionId) {
      if (isAgySessionId(launched) && launched !== state.sessionId) throw new KeepBrokerError('this helper broker holds another Antigravity session');
      this.sessionId = state.sessionId;
      this.adoptReady(state.ready, false);
      return false;
    }
    if (state.newInFlight || state.loadInFlight) {
      // Its session-ready frame may have come already, while `initialize` was answered.
      let failed: string | null = null;
      if (!this.readySeen) failed = await this.withTimeout(new Promise<string | null>((resolve) => this.readyWaiters.push(resolve)), READY_WAIT_MS, 'agy did not open the session');
      if (failed !== null) throw new Error(`agy did not open the session: another window's load of it failed (${failed})`);
      if (!this.sessionId) throw new Error('agy did not open the session');
      return state.loadInFlight;
    }
    if (isAgySessionId(launched)) {
      try {
        await this.load(launched);
      } catch (err) {
        // Only agy's own answer to this view's load: a timeout, a lost channel or any other error is not.
        if (err instanceof AcpError && err.code === ACP_ERR.notFound) this.gone = true;
        throw await this.sessionError(err);
      }
      return true;
    }
    let r: AgyRecord | null;
    try {
      r = obj(await this.live().request('session/new', { cwd: this.cwd, mcpServers: [] }));
    } catch (err) {
      throw await this.sessionError(err);
    }
    const id = str(r?.['sessionId']);
    if (!isAgySessionId(id)) throw new Error('agy answered with a session id the cockpit does not accept');
    this.sessionId = id;
    if (r) this.adoptReady(r, false);
    return false;
  }

  /** This view's `session/load`. Throws agy's (or the helper's) answer as it came. */
  private async load(sessionId: string): Promise<void> {
    this.sessionId = sessionId;
    this.ownLoading = true;
    try {
      await this.live().request('session/load', { sessionId, cwd: this.cwd, mcpServers: [] }, { timeoutMs: LOAD_TIMEOUT_MS });
    } finally {
      // agy answers a load after its replay: whatever of it is still open (its session-ready lost in a gap) ends here.
      this.ownLoading = false;
      if (this.replay && !this.replay.reflected) this.flushReplay();
    }
  }

  /** What a refused `session/new` or `session/load` means to the user (a failed start stops the broker). */
  private async sessionError(err: unknown): Promise<Error> {
    if (err instanceof AcpError && err.code === ACP_ERR.authRequired) return new Error(this.signInMessage());
    if (err instanceof AcpError && err.code === ACP_ERR.notFound) return new Error(SESSION_GONE_MESSAGE);
    return new Error(`agy did not open the session: ${shortReason(errorText(err)) || 'no reason given'}`);
  }

  private signInMessage(): string {
    return this.broker?.client.profileBound ? PROFILE_SIGN_IN_MESSAGE : SIGN_IN_MESSAGE;
  }

  /** agy's `/goal` at any line start: the host refuses it before it is queued (see {@link send}). */
  refusesMessage(text: string): string | null {
    return isAgyGoalCommand(text) ? AGY_GOAL_REFUSAL : null;
  }

  send(text: string, images?: AgentImage[]): void {
    if (this.ending) throw new Error(this.ending);
    const client = this.live();
    if (!this.started) throw new Error('the Antigravity session is starting');
    if (this.replay?.reflected) this.flushReplay();
    if (this.busy()) throw new Error('a turn is running: the message is sent when it ends');
    // agy's `/goal` keeps re-prompting the model for every later message of the session, with no way to end it from
    // here: refused wherever a line starts with it (agy's reading of a command inside a message is not known).
    if (isAgyGoalCommand(text)) throw new Error(AGY_GOAL_REFUSAL);
    if (images?.length && !this.promptImages) throw new Error(IMAGES_NOT_ANNOUNCED);
    // Any other `/` text (one of agy's commands, a skill, or none) is sent as typed: agy decides what it is.
    this.prompt(client, text, images);
    this.startTurn();
  }

  /**
   * Send now: the message as a second `session/prompt` while a prompt is open (agy takes it at its next step, never in
   * the middle of a tool call). Resolves once the proxy's "prompt started" frame for it came; rejects with why it was
   * refused before that, or when nothing open can take it (the host then keeps it queued).
   */
  async steer(text: string, images?: AgentImage[]): Promise<void> {
    if (this.ending) throw new Error(this.ending);
    const client = this.live();
    if (!this.started) throw new Error('the Antigravity session is starting');
    if (isAgyGoalCommand(text)) throw new Error(AGY_GOAL_REFUSAL);
    if (images?.length && !this.promptImages) throw new Error(IMAGES_NOT_ANNOUNCED);
    // A level or model being set, a gap, a load's replay or a message not yet taken holds the turn: agy's state then is
    // not the one the cockpit confirmed, and the message would go ahead of what holds it.
    if (this.turnHeld()) throw new Error(STEER_HELD);
    if (this.prompts.size === 0) throw new Error(NO_TURN_TO_STEER);
    return new Promise<void>((resolve, reject) => this.prompt(client, text, images, (err) => (err ? reject(err) : resolve())));
  }

  /**
   * One `session/prompt` of this view's: images, then the text, then the `@` files it links. `steer`: a Send now,
   * settled by its "prompt started" frame or its refusal (registered before the line is written).
   */
  private prompt(client: AcpClient, text: string, images?: AgentImage[], steer?: (err: Error | null) => void): void {
    const blocks: AgyRecord[] = (images ?? []).map((i) => ({ type: 'image', data: i.data, mimeType: i.mimeType }));
    if (text || blocks.length === 0) blocks.push({ type: 'text', text });
    for (const path of this.linkedFiles(text)) blocks.push({ type: 'resource_link', uri: fileUri(this.cwd, path), name: path });
    let id = '';
    const onId = (i: string): void => {
      id = i;
      this.ownPrompts.add(i);
      if (steer) this.steerWaiters.set(i, steer);
    };
    const answer = client.request('session/prompt', { sessionId: this.sessionId, prompt: blocks }, { timeoutMs: null, onId });
    // A closed client writes nothing and names no id.
    if (!id) steer?.(new Error('the Antigravity session is not attached'));
    answer.then(
      (r: unknown) => this.ownAnswered(id, null, r),
      (err: unknown) => this.ownAnswered(id, err),
    );
  }

  /**
   * Something other than an open prompt holds the turn: a message of this view's not yet taken, a gap until its state
   * line and its load, a level being set (the start's, a re-assert, a pick), a model or thinking level being set (a
   * pick, a re-apply), or a load's replay once the session started. {@link busy} is this plus the open prompts, and
   * Send now is refused while it holds.
   */
  private turnHeld(): boolean {
    for (const id of this.ownPrompts) if (!this.ownStarted.has(id)) return true;
    return (
      this.gapLoading ||
      this.awaitingState ||
      this.reasserting > 0 ||
      this.reapplying > 0 ||
      this.configPicks > 0 ||
      this.setsInFlight > 0 ||
      // A load's replay holds the turn too (once the session started): the host queues a message meanwhile.
      (this.started && this.replay !== null && !this.replay.reflected)
    );
  }

  /**
   * The `@` files of a message that go as `resource_link` blocks: each `@path` word naming a file one of this view's
   * searches offered (checked as main checks it), once each, at most {@link MENTION_LINKS_MAX}. A typed path no search
   * offered and a directory stay text only.
   */
  private linkedFiles(text: string): string[] {
    const out: string[] = [];
    for (const path of mentionWords(text)) {
      if (out.length >= MENTION_LINKS_MAX) break;
      if (!isMentionPath(path) || this.offeredFiles.get(path) !== false || out.includes(path)) continue;
      out.push(path);
    }
    return out;
  }

  /** `@` mention: the files of the session's directory matching `query`, from the helper's `agent-files` (paths only). */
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

  /** This view's prompt reached agy (its "prompt started" frame, or the state listing it). */
  private ownPromptStarted(id: string): void {
    this.ownStarted.add(id);
    const w = this.steerWaiters.get(id);
    if (!w) return;
    this.steerWaiters.delete(id);
    w(null);
  }

  /** Every Send now still waiting is refused (the view ended or the adapter ended the session). */
  private refuseSteers(why: string): void {
    for (const w of [...this.steerWaiters.values()]) w(new Error(why));
    this.steerWaiters.clear();
  }

  /** agy's answer to this view's prompt: the turn already ended on its "prompt ended" frame, unless it never started. */
  private ownAnswered(id: string, err: unknown, result?: unknown): void {
    const started = this.ownStarted.delete(id);
    this.ownPrompts.delete(id);
    const steer = this.steerWaiters.get(id);
    this.steerWaiters.delete(id);
    if (this.stopped || this.ending) {
      steer?.(new Error(this.ending ?? 'the Antigravity session is not attached'));
      return;
    }
    // The turn's token counts (P: the answer's `usage`; a prompt another one ended carries none).
    const tokens = tokenCounts(obj(result)?.['usage']);
    if (tokens) this.mergeUsage({ tokens });
    if (steer) {
      // Never started: the host keeps the message queued and says why; the running turn goes on.
      steer(err ? new Error(`agy did not take the message: ${shortReason(errorText(err)) || 'no reason given'}`) : null);
      this.syncTurn('ok');
      return;
    }
    if (!started && err) {
      // Refused before it reached agy (no frame says it started): the turn ends here.
      const why = `agy did not take the message: ${shortReason(errorText(err))}`;
      this.emit({ type: 'error', message: why });
      this.syncTurn('failed', why);
      return;
    }
    this.syncTurn('ok');
  }

  /** The model picker: agy's `model` config option, one of the values it offered last. Recorded once agy took it. */
  async setModel(model: string): Promise<void> {
    const offered = this.config.model;
    this.checkConfig('model', offered, model, 'model');
    await this.userPick('model', model);
    // A model change resets the thinking level to the new model's default [P]: only the model is recorded.
    if (this.sessionId) this.choices.set(this.sessionId, { model });
  }

  async rename(): Promise<void> {
    throw new Error('Antigravity sessions do not support this');
  }

  async mcpAction(): Promise<void> {
    throw new Error('Antigravity sessions do not support this');
  }

  /**
   * The level picker. Plan, Ask, Accept edits and Auto are agy's modes, applied at once with `session/set_mode`; Skip
   * permissions, and any change while agy runs with that flag, is a restart that main does (refused here).
   */
  async setSetting(id: string, value: string): Promise<void> {
    if (id === THINKING_SETTING) return this.setThinking(value);
    if (id !== AGY_LEVEL_SETTING) throw new Error('that setting is not on offer');
    if (!isAgyLevel(value)) throw new Error('that level is not on offer');
    if (value === 'skip-permissions' || this.allowBypass) throw new Error(RESTART_NEEDED);
    if (this.ending) throw new Error(this.ending);
    if (!this.started) throw new Error('the Antigravity session is starting');
    if (!this.offered(value)) throw new Error(`${levelLabel(value)} is not on offer for this session`);
    this.live();
    this.level = value;
    try {
      await this.setMode(value, false);
    } catch (err) {
      if (!this.ending) this.publishSettings();
      throw err;
    }
  }

  async interrupt(): Promise<void> {
    const client = this.live();
    if (this.sessionId) client.notify('session/cancel', { sessionId: this.sessionId });
    this.cancelCards();
  }

  approve(requestId: string, choiceId: string): void {
    if (this.ending) throw new Error(this.ending);
    const card = this.cards.get(requestId);
    if (!card || card.type !== 'permission') throw new Error('that request is no longer open');
    const option = card.options.find((o) => o.optionId === choiceId);
    if (!option || !OFFERED_KINDS.has(option.kind)) throw new Error('not one of the choices of this request');
    this.live().respond(card.rpcId, { outcome: { outcome: 'selected', optionId: choiceId } });
    if (option.kind === 'reject_once') this.deniedTools.add(card.toolCallId);
    this.dropCard(requestId);
  }

  answer(requestId: string, answers: Record<string, string[]>): void {
    if (this.ending) throw new Error(this.ending);
    const card = this.cards.get(requestId);
    if (!card || card.type !== 'question') throw new Error('that question is no longer open');
    const content: Record<string, string | string[]> = {};
    let given = 0;
    for (const p of card.props) {
      const chosen = answers[p.key] ?? [];
      const values: string[] = [];
      let other: string | undefined;
      for (const label of chosen) {
        const o = p.options.find((x) => x.label === label);
        if (o) values.push(o.value);
        else other = label;
      }
      if (p.options.length === 0) {
        if (chosen[0] !== undefined) content[p.key] = chosen[0];
      } else if (values.length) content[p.key] = p.multi ? values : values[0]!;
      if (other !== undefined && p.options.length > 0) {
        if (!p.otherKey) throw new Error('this question takes one of its options');
        content[p.otherKey] = other;
      }
      if (content[p.key] !== undefined || (p.otherKey && content[p.otherKey] !== undefined)) given += 1;
    }
    if (given === 0) throw new Error('no answer was given');
    this.live().respond(card.rpcId, { action: 'accept', content });
    this.dropCard(requestId);
  }

  /** Deny: agy's "reject once" option, else cancelled; never an "always" option, which agy may keep in its settings. */
  decline(requestId: string): void {
    const card = this.cards.get(requestId);
    if (!card) throw new Error('that request is no longer open');
    const client = this.live();
    if (card.type === 'permission') {
      const reject = card.options.find((o) => o.kind === 'reject_once');
      client.respond(card.rpcId, reject ? { outcome: { outcome: 'selected', optionId: reject.optionId } } : { outcome: { outcome: 'cancelled' } });
      this.deniedTools.add(card.toolCallId);
    } else client.respond(card.rpcId, { action: 'decline' });
    this.dropCard(requestId);
  }

  /**
   * A detach: agy keeps running in the helper, and what it asked during a prompt stays waiting for the next view (the
   * proxy keeps it; A9). Nothing is answered here.
   */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.limitsTimer) clearTimeout(this.limitsTimer);
    this.limitsTimer = null;
    this.refuseSteers('the Antigravity session is not attached');
    this.dropped.report();
    this.firstState?.reject(new Error('detached from the helper'));
    await this.client?.close();
  }

  /** Ends the session: an open prompt is cancelled and its answer awaited (bounded), what waits is cancelled, then the helper stops agy. */
  async stopSession(): Promise<void> {
    const client = this.client;
    if (client && !this.stopped && this.prompts.size > 0 && this.sessionId) {
      const settled = this.waitSettled(this.settleWaitMs);
      try {
        client.notify('session/cancel', { sessionId: this.sessionId });
      } catch {
        /* the view is gone: the helper's own stop cancels the prompt first */
      }
      await settled;
    }
    if (!this.stopped) this.cancelCards();
    await this.stop();
    if (!this.broker) return;
    try {
      await this.broker.client.stop(this.broker.id);
    } catch (err) {
      // The adapter already had the helper stop agy (a looser mode, a failed set or load).
      if (!(this.ending !== null && isNoSuchBroker(err))) throw err;
    }
  }

  private live(): AcpClient {
    if (!this.client || this.stopped) throw new Error('the Antigravity session is not attached');
    return this.client;
  }

  /** A turn runs, or the session is not ready for a message: the same test `send` refuses on. */
  private busy(): boolean {
    return this.prompts.size > 0 || this.turnHeld();
  }

  // ---- What agy and the proxy send ---------------------------------------------------------------------------------

  private notification(method: string, params: unknown, seq: number | null): void {
    if (this.stopped || this.ending) return;
    const p = obj(params) ?? {};
    if (method === COCKPIT.sessionState) {
      if (seq === null) this.sessionState(p);
      return;
    }
    const reflected = seq !== null && seq <= this.asOf;
    // A replay the state shows ended has no end frame of its own to wait for: a live line closes it.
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
      case 'session/update': {
        const sid = str(p['sessionId']);
        if (sid && this.sessionId && sid !== this.sessionId) return this.dropped.add('update:other-session');
        const u = obj(p['update']);
        if (!u) return this.dropped.add('update:unreadable');
        if (this.replay) return this.replayUpdate(u);
        return this.update(u, false, reflected);
      }
      default:
        this.dropped.add(`notification:${boundedName(method)}`);
    }
  }

  private sessionState(p: AgyRecord): void {
    const s = parseState(p);
    if (!s) return this.dropped.add('state:unreadable');
    this.states += 1;
    this.myAttach = s.attach;
    this.asOf = s.asOf;
    this.dataDir = s.dataDir;
    this.stateLoadInFlight = s.loadInFlight;
    this.pendingIds = s.pending;
    this.configIds = s.configIds;
    // A new replay window: the mode a replayed call ran at is learnt again from its frames (unknown: Ask).
    this.replayMode = null;
    this.awaitingState = false;
    const regap = !this.firstState && this.started;
    // A gap: what agy did in it is not seen, so the mode is set again; what the state reports is set back with a notice.
    if (regap) this.initialSet = true;
    if (s.invalidSession) this.dropped.add('state:session-id');
    if (s.sessionId && (!this.sessionId || !isAgySessionId(this.sessionId))) this.sessionId = s.sessionId;
    if (s.ready) {
      this.adoptModes(s.ready, true);
      // The state's config as agy's updates kept it: a mode in it is a report too (agy changes its mode through the
      // config option without a `current_mode_update` [P, fake]). Only from a helper that keeps the two modes of the
      // state as one (the one that names `configIds`); an older one may hold a stale config mode beside a newer one.
      this.adoptConfig(s.ready['configOptions'], s.configIds !== null ? true : 'not-a-report');
    }
    this.prompts.clear();
    for (const pr of s.prompts) {
      // This view's own prompt: its frame is reflected in the state already.
      if (pr.attach === this.myAttach && typeof pr.id === 'string' && this.ownPrompts.has(pr.id)) this.ownPromptStarted(pr.id);
      this.prompts.add(promptKey(pr.attach, pr.id));
    }
    // A load the state no longer shows in flight is over, whether or not its end frame was seen (contract point 1).
    if (this.replay && !s.loadInFlight && !this.ownLoading) this.flushReplay();
    if (this.firstState) {
      const f = this.firstState;
      this.firstState = null;
      f.resolve(s);
    } else if (regap) this.reassert('the gap');
    this.syncTurn('ok');
  }

  private promptStarted(p: AgyRecord, reflected: boolean): void {
    this.flushReplay();
    for (const e of this.mapper.segment()) this.emit(e);
    const own = p['attach'] === this.myAttach && this.client?.isOwn(p['id']) === true;
    if (own) this.ownPromptStarted(p['id'] as string);
    // The host already published what this view sent (a Send now once this frame settled its steer).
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
    if (err) {
      outcome = 'failed';
      why = err['code'] === ACP_ERR.authRequired ? this.signInMessage() : `The turn failed: ${shortReason(str(err['message']) ?? 'agy reported an error') || 'agy reported an error'}`;
      this.emit({ type: 'error', message: clipAgentText(why) });
    } else if (stop === 'cancelled') outcome = 'interrupted';
    else if (stop === 'max_tokens') this.notice('warn', 'turn', 'The answer was cut off: the model reached its output limit');
    else if (stop === 'max_turn_requests') this.notice('warn', 'turn', 'The turn stopped: agy reached its limit of model requests for one turn');
    else if (stop === 'refusal') this.notice('warn', 'turn', 'The model refused to go on');
    this.prompts.delete(promptKey(p['attach'], p['id']));
    // A prompt that ended other than ok while another stays open (a Send now): the turn ends with that outcome.
    if (outcome !== 'ok' && !this.turnOutcome) this.turnOutcome = { outcome, ...(why ? { error: why } : {}) };
    this.syncTurn(outcome, why);
  }

  private loadStarted(reflected: boolean): void {
    this.flushReplay();
    for (const e of this.mapper.segment()) this.emit(e);
    this.resetView();
    // A replayed load the state shows ended holds nothing; one still in flight (or live) holds the turn to its end.
    const live = !reflected || this.stateLoadInFlight;
    this.replay = { rows: new Map(), omitted: 0, lastKind: '', run: 0, reflected: !live };
    if (live) this.initialSet = true;
    this.syncTurn('ok');
  }

  /** A load that agy failed: this view's own throws from `load`; another view's leaves agy's mode unknown, so it is set again. */
  private loadFailed(p: AgyRecord, reflected: boolean): void {
    this.flushReplay();
    for (const e of this.mapper.segment()) this.emit(e);
    const own = p['attach'] === this.myAttach && this.client?.isOwn(p['id']) === true;
    if (!reflected && !own) {
      // A start waiting for that load's session-ready gets none: it fails now, not after the ready wait.
      const why = shortReason(str(obj(p['error'])?.['message']) ?? '') || 'no reason given';
      for (const w of this.readyWaiters.splice(0)) w(why);
      this.reassert("another window's failed load");
    }
    this.syncTurn('ok');
  }

  private sessionReady(p: AgyRecord, reflected: boolean): void {
    this.flushReplay();
    const sid = str(p['sessionId']);
    if (isAgySessionId(sid) && (!this.sessionId || !isAgySessionId(this.sessionId))) this.sessionId = sid;
    if (reflected) {
      const mode = str(obj(p['modes'])?.['currentModeId']);
      if (mode) this.replayMode = mode;
    }
    // A load or a new session another view (or this one, after a gap) made: agy's mode is not trusted, and what it
    // reports in this answer is set back (the initial set), never judged against the applied mode.
    const reassert = !reflected && this.started;
    if (reassert) this.initialSet = true;
    this.adoptReady(p, !reflected);
    if (!reflected) this.readySeen = true;
    for (const w of this.readyWaiters.splice(0)) w(null);
    if (reassert) this.reassert('a load or a new session');
    // Another view's load: agy may run its defaults again (this view's own load sets them again itself).
    if (reassert && !this.ownLoading && !this.gapLoading && p['method'] === 'session/load') this.reapplyLater();
    this.syncTurn('ok');
  }

  /** Another view answered one of agy's requests: its card here is settled. */
  private requestAnswered(p: AgyRecord): void {
    const id = p['id'];
    if (typeof id !== 'string' && typeof id !== 'number') return;
    const requestId = this.cardOf.get(JSON.stringify(id));
    if (!requestId) return;
    this.dropCard(requestId);
    this.emit({ type: 'resolved', requestId, outcome: 'answered' });
  }

  private adoptReady(ready: AgyRecord, live: boolean): void {
    const models = obj(ready['models']);
    const model = str(models?.['currentModelId']);
    if (model) this.model = plainLine(model, 100);
    this.adoptModes(ready, live);
    // Not live: an answer or a reflected frame, whose mode the caller already took as it should (never a replay's).
    this.adoptConfig(ready['configOptions'], live ? true : 'not-a-report');
  }

  /**
   * agy's `configOptions` (the whole list): the model and thinking options, and its mode, which is a mode report like
   * `current_mode_update` (`live`), or the level then in force in a replay. A list this build cannot read changes
   * nothing.
   */
  private adoptConfig(list: unknown, live: boolean | 'not-a-report'): void {
    const c = configOf(list);
    if (!c) return;
    if (c.mode !== undefined && live !== 'not-a-report') {
      if (live) this.reportedMode(c.mode);
      else this.replayMode = c.mode;
      if (this.stopped || this.ending) return;
    }
    this.config = { ...(c.model ? { model: c.model } : {}), ...(c.thinking ? { thinking: c.thinking } : {}) };
    const label = c.model?.options.find((o) => o.value === c.model!.current)?.name ?? c.model?.current;
    const before = this.model;
    if (label) this.model = plainLine(label, 100);
    if (!this.started) return;
    if (this.model !== before) this.publishSession();
    this.publishModels();
    this.publishSettings();
    // Another model may be in another group.
    this.publishLimits();
  }

  /** The modes the session offers; `live`: its current mode is a report the mode rule judges. */
  private adoptModes(ready: AgyRecord, live: boolean): void {
    const modes = obj(ready['modes']);
    const list = Array.isArray(modes?.['availableModes']) ? modes['availableModes'] : null;
    if (list) {
      this.available = new Set(list.map((m) => str(obj(m)?.['id'])).filter((x): x is string => !!x));
      if (this.started) this.publishSettings();
    }
    const current = str(modes?.['currentModeId']);
    if (live && current) this.reportedMode(current);
  }

  /** One update. `reflected`: a frame of a from-0 ring replay the state already shows (history, not a report now). */
  private update(u: AgyRecord, inReplay: boolean, reflected = false): void {
    const kind = str(u['sessionUpdate']) ?? '';
    switch (kind) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk':
      case 'user_message_chunk':
        for (const e of this.mapper.update(u)) this.emit(e);
        return;
      case 'tool_call':
      case 'tool_call_update': {
        const id = str(u['toolCallId']);
        if (id && kind === 'tool_call' && !inReplay) this.seenStart.add(id);
        for (const e of this.mapper.update(u)) this.emit(e);
        const t = id ? this.mapper.tools.get(id) : undefined;
        if (!t) return;
        this.planFrom(t);
        if (t.status === 'in_progress' && !inReplay) this.ranTools.add(t.id);
        // A waiting request is settled once its tool moves on (answered here, by another view, or withdrawn).
        if (t.status !== 'pending') this.resolveCardOf(t.id);
        if (!inReplay) this.watch(t, kind, reflected);
        return;
      }
      case 'current_mode_update': {
        const mode = str(u['currentModeId']);
        if (!mode) return;
        // A replayed report is the level then in force, which the state's own mode already reflects.
        if (reflected || inReplay) this.replayMode = mode;
        else this.reportedMode(mode);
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
        const list = commandsOf(u['availableCommands']);
        if (!list) return this.dropped.add('update:commands-unreadable');
        this.commands = list;
        if (this.started) this.publishCommands();
        return;
      }
      case 'config_option_update':
        // A replayed report is the level then in force, as `current_mode_update` above.
        return this.adoptConfig(u['configOptions'], !(reflected || inReplay));
      case 'usage_update':
        return this.mergeUsage(usageUpdateOf(u));
      case 'plan':
        return; // agy sends none [P]: its plan is the `update_steps` tool call
      default:
        this.dropped.add(`update:${boundedName(kind)}`);
    }
  }

  /** One update of a load's replay: rows are kept newest last, at most {@link HISTORY_CAP}; other updates apply at once. */
  private replayUpdate(u: AgyRecord): void {
    const r = this.replay!;
    const kind = str(u['sessionUpdate']) ?? '';
    const key = replayRow(u, () => (r.lastKind === kind ? r.run : (r.run += 1)));
    r.lastKind = kind;
    if (key === null) return this.update(u, true);
    const row = r.rows.get(key);
    if (row) row.push(u);
    else {
      r.rows.set(key, [u]);
      if (r.rows.size > HISTORY_CAP) {
        r.rows.delete(r.rows.keys().next().value!);
        r.omitted += 1;
      }
    }
  }

  /** The replay ends (the session is ready, or a load failed): its newest rows are shown, with a notice for the rest. */
  private flushReplay(): void {
    const r = this.replay;
    if (!r) return;
    this.replay = null;
    if (r.omitted > 0) {
      this.notice('info', 'history-cap', `${r.omitted} earlier ${r.omitted === 1 ? 'message' : 'messages'} of this conversation ${r.omitted === 1 ? 'is' : 'are'} not shown`);
    }
    for (const updates of r.rows.values()) for (const u of updates) this.update(u, true);
    for (const e of this.mapper.segment()) this.emit(e);
  }

  private request(id: JsonRpcId, method: string, params: unknown, seq: number | null): void {
    if (this.stopped || this.ending) return;
    const reflected = seq !== null && seq <= this.asOf;
    if (!reflected && this.replay?.reflected) this.flushReplay();
    const p = obj(params) ?? {};
    // What agy asked about is known whatever becomes of the card.
    const asked = method === 'session/request_permission' ? str(obj(p['toolCall'])?.['toolCallId']) : method === 'elicitation/create' ? str(p['toolCallId']) : undefined;
    if (asked) this.askedTools.add(asked);
    const key = JSON.stringify(id);
    if (this.cardOf.has(key)) return; // the same request again (a replay)
    // A replayed request the state does not list as waiting was answered or settled already: no card, no answer.
    if (reflected && this.pendingIds && !this.pendingIds.has(key)) return;
    if (method === 'session/request_permission') return this.permission(id, key, p);
    if (method === 'elicitation/create') return this.elicitation(id, key, p);
    this.dropped.add(`request:${boundedName(method)}`);
    this.respondSafely(id, { error: { code: ACP_ERR.methodNotFound, message: 'method not found' } });
  }

  private permission(id: JsonRpcId, key: string, p: AgyRecord): void {
    const call = obj(p['toolCall']) ?? {};
    const t: AgyTool | null = mergeTool(undefined, call);
    if (!t) return this.respondSafely(id, { result: { outcome: { outcome: 'cancelled' } } });
    const options: PermissionCard['options'] = [];
    const choices: ApprovalChoice[] = [];
    for (const raw of Array.isArray(p['options']) ? p['options'] : []) {
      const o = obj(raw);
      const optionId = str(o?.['optionId']);
      const kind = str(o?.['kind']) ?? '';
      if (!o || !optionId) continue;
      // Two options with one id: which one an answer means is not known.
      if (options.some((x) => x.optionId === optionId)) return this.respondSafely(id, { result: { outcome: { outcome: 'cancelled' } } });
      options.push({ optionId, kind });
      // Only "once" options are offered: agy may keep an "always" answer in its own settings, which the cockpit never writes.
      const scope: ApprovalChoice['scope'] | null = kind === 'allow_once' ? 'once' : kind === 'reject_once' ? 'deny' : null;
      if (!scope) continue;
      choices.push({ id: optionId, label: plainLine(str(o['name']) ?? '', 60) || (scope === 'deny' ? 'Deny' : 'Allow'), scope });
    }
    if (choices.length === 0) return this.respondSafely(id, { result: { outcome: { outcome: 'cancelled' } } });
    const requestId = `${this.nonce}.ask${(this.cardN += 1)}`;
    this.cards.set(requestId, { type: 'permission', rpcId: id, toolCallId: t.id, options });
    this.cardOf.set(key, requestId);
    const fileChange = FILE_KINDS.has(t.kind);
    const facts = requestFacts(p, t);
    const kind: AgentRequestKind = t.kind === 'execute' ? 'command' : fileChange ? 'file-change' : 'tool';
    const command = t.kind === 'execute' ? visibleText(commandLine(t)) : undefined;
    const detail =
      t.kind === 'execute' ? command! : fileChange ? visibleText([t.paths.join('\n'), diffText(t.diffs)].filter(Boolean).join('\n\n')) : visibleText(JSON.stringify(t.rawInput ?? {}, null, 2));
    this.emit({
      type: 'approval',
      requestId,
      itemId: `${this.nonce}.tool.${plainLine(t.id, 120)}`,
      kind,
      title: `${facts.length > 0 ? `[${facts.join('; ')}] ` : ''}${plainLine(t.title || t.name || 'agy asks to use a tool')}`,
      detail,
      ...(command ? { command } : {}),
      choices,
    });
  }

  private elicitation(id: JsonRpcId, key: string, p: AgyRecord): void {
    if (p['mode'] !== 'form') {
      this.dropped.add('elicitation:not-form');
      return this.respondSafely(id, { result: { action: 'decline' } });
    }
    const toolCallId = str(p['toolCallId']) ?? '';
    const properties = obj(obj(p['requestedSchema'])?.['properties']) ?? {};
    const props: QuestionProp[] = [];
    const questions: AgentQuestion[] = [];
    const keys = Object.keys(properties);
    for (const k of keys) {
      const prop = obj(properties[k]);
      if (!prop || (k.endsWith('_other') && keys.includes(k.slice(0, -'_other'.length)))) continue;
      const options = propOptions(prop);
      if (!options) {
        this.dropped.add('elicitation:option-labels');
        return this.respondSafely(id, { result: { action: 'decline' } });
      }
      const otherKey = keys.includes(`${k}_other`) ? `${k}_other` : undefined;
      const multi = prop['type'] === 'array';
      props.push({ key: k, ...(otherKey ? { otherKey } : {}), options, multi });
      const title = visibleText(str(prop['title']) ?? k);
      const description = str(prop['description']);
      questions.push({
        id: k,
        header: 'Antigravity',
        text: description ? `${title}\n\n${visibleText(description)}` : title,
        multiSelect: multi,
        isOther: options.length === 0 || otherKey !== undefined,
        isSecret: false,
        ...(options.length ? { options: options.map((o) => ({ label: o.label, description: '' })) } : {}),
      });
    }
    if (questions.length === 0) return this.respondSafely(id, { result: { action: 'decline' } });
    const message = str(p['message']);
    if (message && questions[0]) questions[0] = { ...questions[0], text: `${visibleText(message)}\n\n${questions[0].text}` };
    const requestId = `${this.nonce}.ask${(this.cardN += 1)}`;
    this.cards.set(requestId, { type: 'question', rpcId: id, toolCallId, props });
    this.cardOf.set(key, requestId);
    this.emit({
      type: 'question',
      requestId,
      ...(toolCallId ? { itemId: `${this.nonce}.tool.${plainLine(toolCallId, 120)}` } : {}),
      blocking: true,
      questions,
    });
  }

  /** An answer of the adapter's own (a refusal, a decline): never thrown at the caller of a handler. */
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
    // The proxy's own record of a line it could not carry (`frame too large`, an unreadable line from agy).
    this.dropped.add(r && r['type'] === 'broker_error' ? 'broker-error' : 'unreadable');
  }

  private gap(): void {
    if (this.stopped || this.ending) return;
    // A gap during a load's own replay never loads again: a conversation longer than the ring would loop.
    const duringLoad = this.replay !== null || this.ownLoading || this.gapLoading;
    // A live load's replay goes on after the gap: what follows is still history (no turn, no un-asked action).
    const liveReplay = this.replay !== null && !this.replay.reflected;
    this.flushReplay();
    for (const e of this.mapper.segment()) this.emit(e);
    this.resetView();
    if (liveReplay || this.ownLoading || this.gapLoading) this.replay = { rows: new Map(), omitted: 0, lastKind: '', run: 0, reflected: false };
    const reload = this.loadAfterGap || (!duringLoad && this.gapLoads < GAP_LOADS_MAX && isAgySessionId(this.sessionId));
    this.loadAfterGap = reload;
    this.notice('warn', 'history-gap', reload ? HISTORY_GAP_MESSAGE : HISTORY_GAP_NO_RELOAD_MESSAGE);
    // The turn is held until the gap's state line says what runs and the mode is set again.
    this.awaitingState = true;
    this.syncTurn('ok');
  }

  /** The load after a gap goes once no prompt is open and no load runs (a re-assert in flight does not hold it). */
  private maybeLoadAfterGap(): void {
    if (!this.started || !this.loadAfterGap || this.stopped || this.ending || this.awaitingState) return;
    if (this.prompts.size > 0 || this.gapLoading || this.ownLoading || (this.replay !== null && !this.replay.reflected)) return;
    for (const id of this.ownPrompts) if (!this.ownStarted.has(id)) return;
    if (!isAgySessionId(this.sessionId)) return;
    this.loadAfterGap = false;
    this.gapLoads += 1;
    this.gapLoading = true;
    this.syncTurn('ok');
    this.load(this.sessionId)
      .then(() => this.reapplyLater())
      .catch((err: unknown) => {
        // Refused by the helper, the load never reached agy: nothing about the session changed.
        if (err instanceof AcpError && err.code === ACP_ERR.helperBusy) {
          this.notice('warn', 'history', `The conversation could not be read again: ${shortReason(errorText(err)) || 'the helper was busy'}`);
          return;
        }
        this.endSession(
          `The conversation could not be read again (${shortReason(errorText(err)) || 'agy gave no reason'}), so agy's level is not known. The session was stopped.`,
          'stopped: a load failed',
        );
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
    // Set before the turn ends, so a message the host sends on that end is refused.
    this.ending = why.detail;
    this.refuseSteers(why.detail);
    this.flushReplay();
    for (const e of this.mapper.settle(true)) this.emit(e);
    if (this.turnId) this.endTurn('interrupted');
    for (const w of this.settleWaiters.splice(0)) w();
    const detail = why.exited && this.exitDetail ? `agy exited: ${this.exitDetail}` : why.detail;
    if (why.exited && this.exitDetail) this.emit({ type: 'error', message: detail });
    this.emit({ type: 'status', state: 'ended', detail });
  }

  // ---- Turns -------------------------------------------------------------------------------------------------------

  /** The turn runs while {@link busy}. */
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
    this.turnId = `${this.nonce}.t${(this.turnN += 1)}`;
    this.emit({ type: 'turn', phase: 'started', turnId: this.turnId });
  }

  private endTurn(outcome: 'ok' | 'interrupted' | 'failed', error?: string): void {
    this.turnOutcome = null;
    const turnId = this.turnId ?? `${this.nonce}.t${(this.turnN += 1)}`;
    this.turnId = null;
    this.emit({ type: 'turn', phase: 'ended', turnId, outcome, ...(error ? { error } : {}) });
    // A turn uses the plan's quota: read the limits again (within the bound).
    this.readLimits(true);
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

  // ---- Cards -------------------------------------------------------------------------------------------------------

  private dropCard(requestId: string): void {
    const card = this.cards.get(requestId);
    if (!card) return;
    this.cards.delete(requestId);
    this.cardOf.delete(JSON.stringify(card.rpcId));
  }

  /** The tool a card asked about moved on: the card is settled (here, by another view, or withdrawn). */
  private resolveCardOf(toolCallId: string): void {
    for (const [requestId, card] of [...this.cards]) {
      if (card.toolCallId !== toolCallId) continue;
      this.dropCard(requestId);
      this.emit({ type: 'resolved', requestId, outcome: 'answered' });
    }
  }

  /** The last open prompt ended: every card still open is settled with it (the proxy drops what agy asked during it). */
  private resolveCards(): void {
    for (const requestId of [...this.cards.keys()]) {
      this.dropCard(requestId);
      this.emit({ type: 'resolved', requestId, outcome: 'declined' });
    }
  }

  /** Interrupt and stop: every waiting request is answered as cancelled, as ACP requires. */
  private cancelCards(): void {
    for (const [requestId, card] of [...this.cards]) {
      this.respondSafely(card.rpcId, { result: card.type === 'permission' ? { outcome: { outcome: 'cancelled' } } : { action: 'cancel' } });
      if (card.toolCallId) this.deniedTools.add(card.toolCallId);
      this.dropCard(requestId);
      this.emit({ type: 'resolved', requestId, outcome: 'declined' });
    }
  }

  // ---- Modes -------------------------------------------------------------------------------------------------------

  private offered(level: AgyLevel): boolean {
    if (level === 'skip-permissions') return true;
    return (AGY_OFFERED_MODES as readonly string[]).includes(level) && (level === 'default' || this.available.has(level));
  }

  /** The level shown: the launch flag's, else the mode agy confirmed, else the one being set. */
  private shownLevel(): AgyLevel {
    if (this.allowBypass) return 'skip-permissions';
    return this.applied ?? modeOfLevel(this.level);
  }

  /**
   * The initial set (after a new, a load or an attach): the level's mode, or Ask when it is not on offer or refused.
   * This is how a session whose level agy does not have (Auto above all, the shipped default) still starts: at Ask,
   * with a notice that says so, never at a level other than the one shown.
   */
  private async assertMode(atStart: boolean): Promise<void> {
    let mode = modeOfLevel(this.level);
    if (!this.offered(mode)) {
      this.notice('warn', 'permission-mode', `${levelLabel(mode)} is not on offer for this session (agy does not list it): it runs at Ask`);
      this.level = this.allowBypass ? 'skip-permissions' : AGY_FALLBACK_LEVEL;
      mode = 'default';
    }
    try {
      await this.setMode(mode, true);
    } catch (err) {
      if (mode === 'default' || !atStart) throw err;
      const why = shortReason(errorText(err));
      // A helper older than this app does not forward the mode (its own allowlist): the user can update it.
      this.notice(
        'warn',
        'permission-mode',
        why.includes(HELPER_MODE_REFUSAL)
          ? `This host's helper is older than this app and cannot set the ${levelLabel(mode)} level: the session runs at Ask. Reconnect the project to update it.`
          : `agy refused the ${levelLabel(mode)} level (${why}): the session runs at Ask`,
      );
      this.level = AGY_FALLBACK_LEVEL;
      await this.setMode('default', true);
    }
  }

  /**
   * The mode is set again after the start (another view's load or new session, a failed load, a gap). The turn is held
   * until agy confirmed it; a set that fails ends the session, since agy's mode is then not known.
   */
  private reassert(after: string): void {
    if (!this.started || this.stopped || this.ending) return;
    this.reasserting += 1;
    this.syncTurn('ok');
    this.assertMode(false)
      .catch((err: unknown) => {
        this.endSession(`The level could not be set again after ${after} (${shortReason(errorText(err)) || 'agy refused it'}). The session was stopped.`, 'stopped: the level could not be set');
      })
      .finally(() => {
        this.reasserting -= 1;
        if (!this.stopped && !this.ending) this.syncTurn('ok');
      });
  }

  /**
   * `session/set_mode`. Throws agy's refusal. What the answer means is settled when its line is handled (`onSettled`),
   * so a mode report agy sends right after it, in the same chunk, is judged against it. Once no set is in flight, the
   * newest one agy confirmed is shown. A pick agy refuses is judged by the last report agy made while it was in flight
   * (agy may have taken it anyway); a pick agy does not answer leaves its mode unknown and ends the session.
   */
  private async setMode(mode: AgyMode, initial: boolean): Promise<void> {
    const client = this.live();
    const g = (this.modeGen += 1);
    const sentAt = this.reports;
    this.inFlight.set(mode, (this.inFlight.get(mode) ?? 0) + 1);
    this.setsInFlight += 1;
    if (this.started) this.syncTurn('ok');
    const settled = (err: Error | null): void => {
      const n = (this.inFlight.get(mode) ?? 1) - 1;
      if (n > 0) this.inFlight.set(mode, n);
      else this.inFlight.delete(mode);
      this.setsInFlight -= 1;
      if (!err && (!this.confirmed || g > this.confirmed.gen)) this.confirmed = { gen: g, mode };
      if (this.stopped || this.ending) return;
      if (this.setsInFlight === 0 && this.confirmed) {
        this.applied = this.confirmed.mode;
        if (initial || this.initialSet) {
          this.initialSet = false;
          const before = this.reportedBeforeSet;
          this.reportedBeforeSet = null;
          // Told only when agy was at a looser (or unknown) mode than the one set: raising agy's own start mode (Ask,
          // probed) to the session's level is the level being applied, on every start at Auto, and says nothing.
          if (before && before !== this.applied && modeRank(before) > modeRank(this.applied)) {
            this.notice('info', 'permission-mode', `agy reported ${plainLine(levelLabel(before), 40)}; the cockpit set it to ${levelLabel(this.applied)}`);
          }
        }
        this.publishSettings();
        this.publishSession();
      }
      if (err && !initial) this.pickFailed(mode, err, sentAt);
      if (this.started) this.syncTurn('ok');
    };
    try {
      await client.request('session/set_mode', { sessionId: this.sessionId, modeId: mode }, { onSettled: settled });
    } catch (err) {
      throw err instanceof AcpError ? new Error(shortReason(err.message) || 'agy refused the level') : err instanceof Error ? err : new Error(String(err));
    }
  }

  /** A pick agy refused or did not answer (settled in stream order, before any later line). */
  private pickFailed(mode: AgyMode, err: Error, sentAt: number): void {
    if (err instanceof AcpTimeoutError) {
      return this.endSession(
        `agy did not answer the change to ${levelLabel(mode)}, so the level it runs at is not known. The session was stopped.`,
        'stopped: the level could not be confirmed',
      );
    }
    if (!(err instanceof AcpError)) return; // the view ended: its own end says so
    // Once nothing else is in flight the level is what agy last took.
    if (this.setsInFlight === 0 && this.applied) this.level = this.applied;
    // agy reported the refused mode while the set was in flight: excused then, it is judged now.
    const r = this.lastReport;
    if (r && r.n > sentAt && r.mode === mode && !this.inFlight.has(mode)) this.reportedMode(r.mode);
  }

  /** A mode agy reported (a session-ready answer, `current_mode_update`). */
  private reportedMode(mode: string): void {
    if (this.stopped || this.ending) return;
    this.reports += 1;
    this.lastReport = { mode, n: this.reports };
    const inFlight = new Set(this.inFlight.keys());
    if (this.initialSet || this.applied === null) {
      // The initial set is in flight or about to be sent: it sets the mode back.
      if (mode !== modeOfLevel(this.level) && !inFlight.has(mode)) this.reportedBeforeSet = mode;
      return;
    }
    const verdict = judgeReportedMode(mode, this.applied, inFlight);
    if (verdict === 'same') return;
    if (verdict === 'stricter') {
      this.applied = mode as AgyMode;
      this.notice('warn', 'permission-mode', `agy switched this session to ${plainLine(levelLabel(mode), 40)}, stricter than ${levelLabel(this.level)}: it runs at ${plainLine(levelLabel(mode), 40)}`);
      this.publishSettings();
      this.publishSession();
      return;
    }
    this.endSession(
      `agy switched this session to ${plainLine(levelLabel(mode), 40)}, which is looser than the ${levelLabel(this.applied)} level the cockpit set. The session was stopped.`,
      'stopped: agy switched to a looser mode',
    );
  }

  /**
   * The adapter ends the session: nothing more is sent from here on (`ending` is set before the turn ends, so a
   * message the host sends on that end is refused), the open prompt is cancelled, every waiting request answered
   * cancelled, then the helper stops agy.
   */
  private endSession(message: string, detail: string): void {
    if (this.ending || this.stopped) return;
    this.ending = message;
    this.refuseSteers(message);
    // During the start nothing is shown: the start throws this, and its failure stops the broker.
    if (this.started) this.emit({ type: 'error', message });
    try {
      if (this.sessionId && this.client) this.client.notify('session/cancel', { sessionId: this.sessionId });
    } catch {
      /* the view is gone */
    }
    this.cancelCards();
    this.flushReplay();
    if (this.turnId) this.endTurn('interrupted');
    for (const w of this.settleWaiters.splice(0)) w();
    if (!this.started) return;
    void (async () => {
      try {
        if (this.broker) await this.broker.client.stop(this.broker.id);
      } catch (err) {
        this.notice('warn', 'permission-mode', `The session could not be stopped: ${shortReason(errorText(err))}. Close its tab to end it.`);
      }
      this.emit({ type: 'status', state: 'ended', detail });
    })();
  }

  // ---- The un-asked-action detection --------------------------------------------------------------------------------

  /** The level a call ran at: the replay's reported mode for a replayed call (when known), else the level now. */
  private levelFor(reflected: boolean): AgyLevel {
    if (this.allowBypass) return 'skip-permissions';
    if (!reflected) return this.shownLevel();
    // A replay that named no mode, or one the adapter does not know, is watched as Ask is (the most kinds).
    return this.replayMode !== null && isAgyLevel(this.replayMode) && this.replayMode !== 'skip-permissions' ? this.replayMode : AGY_FALLBACK_LEVEL;
  }

  private watch(t: AgyTool, kind: string, reflected: boolean): void {
    if (this.unasked) return;
    const ran = t.status === 'completed' || (t.status === 'failed' && this.ranTools.has(t.id));
    if (!ran) return;
    const level = this.levelFor(reflected);
    if (!watchedKinds(level).has(t.kind)) return;
    const denied = this.deniedTools.has(t.id) && t.status === 'completed';
    if (this.askedTools.has(t.id) && !denied) return;
    // Only a call this view saw from its start: one whose start (and request) it missed proves nothing.
    if (kind === 'tool_call_update' && !this.seenStart.has(t.id)) return;
    if (t.kind === 'edit' && isOwnPlanEdit(t.paths, this.dataDir, this.sessionId)) return;
    this.unasked = true;
    const what = t.kind === 'execute' ? 'a command' : 'a file change';
    const named = plainLine(t.kind === 'execute' ? commandLine(t) : t.paths.join(', ') || t.title, 120).replace(/`/g, "'");
    this.notice(
      'warn',
      'unasked-action',
      denied
        ? `agy ran ${what} (${named}) after it was denied, at the ${levelLabel(level)} level. The level is shown as unsafe for the rest of this session.`
        : `agy ran ${what} (${named}) without asking, at the ${levelLabel(level)} level: agy's own settings on this host allowed it. The level is shown as unsafe for the rest of this session.`,
    );
    this.publishSettings();
    this.publishSession();
  }

  // ---- Publishing --------------------------------------------------------------------------------------------------

  private shownLabel(): string {
    const level = this.shownLevel();
    return this.unasked && level !== 'skip-permissions' ? `${levelLabel(level)}${AGY_UNASKED_SUFFIX}` : levelLabel(level);
  }

  private publishSession(): void {
    if (!this.sessionId || !isAgySessionId(this.sessionId)) return;
    const setup: AgentSetup = {
      ...(this.model ? { model: this.model } : {}),
      permissionMode: this.shownLabel(),
      settingSources: [],
      mcp: [],
      notLoaded: [],
      unsupported: UNSUPPORTED,
    };
    this.emit({ type: 'session', sessionId: this.sessionId, harness: 'agy', ...(this.model ? { model: this.model } : {}), capabilities: this.capabilities(), setup });
  }

  private publishSettings(): void {
    const current = this.shownLevel();
    const ids: AgyLevel[] = [...AGY_OFFERED_MODES.filter((m) => this.offered(m)), 'skip-permissions'];
    if (!ids.includes(current)) ids.unshift(current);
    ids.sort((a, b) => (a === 'skip-permissions' ? 1 : b === 'skip-permissions' ? -1 : modeRank(a) - modeRank(b)));
    const choices: AgentSetting['choices'] = ids.map((id) => {
      const flagged = this.unasked && id === current && id !== 'skip-permissions';
      // Ask is the baseline (no badge), also now that a new session starts at Auto; Auto's tone is `AGY_AUTO_TONE`.
      const tone = agyLevelDangerous(id) || flagged ? ('danger' as const) : id === AGY_FALLBACK_LEVEL ? undefined : ('changed' as const);
      return { id, label: flagged ? this.shownLabel() : LEVEL_LABELS[id], description: LEVEL_DESCRIPTIONS[id], ...(tone ? { tone } : {}) };
    });
    const settings: AgentSetting[] = [
      {
        id: AGY_LEVEL_SETTING,
        label: 'Permissions',
        choices,
        current,
        note: this.allowBypass
          ? 'agy was started skipping permissions: a change restarts it on this session, only while it is idle'
          : 'Plan, Ask, Accept edits and Auto apply at once; Skip permissions restarts agy on this session, only while it is idle',
      },
    ];
    const thinking = this.thinkingSetting();
    if (thinking) settings.push(thinking);
    const key = JSON.stringify(settings);
    if (key === this.settingsKey) return;
    this.settingsKey = key;
    this.emit({ type: 'settings', settings });
  }

  // ---- Commands, model and thinking, usage, plan (wave A1) ---------------------------------------------------------

  /** The `/` list: agy's commands as it last announced them (`force`: also when unchanged, the start's first). */
  private publishCommands(force = false): void {
    const key = JSON.stringify(this.commands);
    if (!force && key === this.commandsKey) return;
    this.commandsKey = key;
    this.emit({ type: 'commands', commands: this.commands });
  }

  /** A config id the helper forwards; a helper older than that reports none (the pane then has no picker). */
  private configurable(id: AgyConfigId): boolean {
    return this.configIds?.has(id) === true;
  }

  /** The model picker: agy's `model` option (its 8 base models, never the 23 model-with-effort ids of `models`). */
  private publishModels(): void {
    const m = this.config.model;
    if (!this.configurable('model') || !m || m.options.length === 0) return;
    const event: AgentEvent = {
      type: 'models',
      models: m.options.map((o) => ({ id: o.value, label: o.name, ...(o.description ? { description: o.description } : {}) })),
      current: m.current,
    };
    const key = JSON.stringify(event);
    if (key === this.modelsKey) return;
    this.modelsKey = key;
    this.emit(event);
  }

  /** The thinking picker: agy's `thought_level` option, only when it offers two levels or more for the model in use. */
  private thinkingSetting(): AgentSetting | null {
    const t = this.config.thinking;
    if (!this.configurable('thought_level') || !t || t.options.length < 2) return null;
    return {
      id: THINKING_SETTING,
      label: 'Thinking',
      choices: t.options.map((o) => ({ id: o.value, label: o.name, ...(o.description ? { description: o.description } : {}) })),
      current: t.current,
      note: "From agy's next model request; choosing a model sets it to that model's default",
    };
  }

  /** Once per view: a helper too old for the pickers is named, so the missing picker is not read as agy's. */
  private tellOldHelper(): void {
    if (this.configIds !== null || this.oldHelperTold || !this.config.model) return;
    this.oldHelperTold = true;
    this.notice('info', 'agy-config', OLD_HELPER_CONFIG_MESSAGE);
  }

  /** A pick is one of the values agy offered last, on a helper that forwards it, in a session that runs. */
  private checkConfig(id: AgyConfigId, offered: ConfigSelect | undefined, value: string, what: string): void {
    if (this.ending) throw new Error(this.ending);
    if (!this.started) throw new Error('the Antigravity session is starting');
    if (!this.configurable(id)) throw new Error(OLD_HELPER_CONFIG_MESSAGE);
    if (!offered?.options.some((o) => o.value === value)) throw new Error(`that ${what} is not one agy offers for this session`);
    this.live();
  }

  private async setThinking(value: string): Promise<void> {
    // Only while the picker is offered (two levels or more for the model in use).
    this.checkConfig('thought_level', this.thinkingSetting() ? this.config.thinking : undefined, value, 'thinking level');
    await this.userPick('thought_level', value);
    const model = this.config.model?.current;
    if (this.sessionId) this.choices.set(this.sessionId, { ...(model ? { model } : {}), thinking: value });
  }

  /**
   * A pick of the user's, holding the turn until agy answered it (a message waits in the host's queue, Send now is
   * refused), as a level pick does: the next message goes to the model picked.
   */
  private async userPick(configId: AgyConfigId, value: string): Promise<void> {
    this.configPicks += 1;
    this.syncTurn('ok');
    try {
      await this.setConfig(configId, value);
    } finally {
      this.configPicks -= 1;
      if (!this.stopped && !this.ending) this.syncTurn('ok');
    }
  }

  /**
   * `session/set_config_option` for the model or the thinking level (the client refuses any other id, the helper too).
   * agy answers the whole config, which is adopted (its mode judged as a report) when its line is handled
   * (`onSettled`), in stream order: a level answer later in the same chunk has not moved the applied mode yet, so the
   * mode agy ran at when it answered is judged against the level it was then. Throws agy's refusal as its text.
   */
  private async setConfig(configId: AgyConfigId, value: string): Promise<void> {
    const settled = (err: Error | null, result?: unknown): void => {
      if (err || this.stopped || this.ending) return;
      this.adoptConfig(obj(result)?.['configOptions'], true);
    };
    try {
      await this.live().request('session/set_config_option', { sessionId: this.sessionId, configId, value }, { onSettled: settled });
    } catch (err) {
      throw err instanceof AcpError ? new Error(`agy refused it: ${shortReason(err.message) || 'no reason given'}`) : err instanceof Error ? err : new Error(String(err));
    }
  }

  /** {@link reapplyChoice} after the start, holding the turn until it settled. */
  private reapplyLater(): void {
    if (!this.started || this.stopped || this.ending || !this.choices.get(this.sessionId)) return;
    this.reapplying += 1;
    this.syncTurn('ok');
    void this.reapplyChoice().finally(() => {
      this.reapplying -= 1;
      if (!this.stopped && !this.ending) this.syncTurn('ok');
    });
  }

  /**
   * The model and thinking level recorded for this session, set again after a load (agy runs its defaults after a load
   * in a new process [P, fake]): only a value that differs from agy's and that agy still offers, the model first (a
   * model change resets the thinking level). Never throws: a value agy refuses or no longer offers, or a helper that
   * cannot set it, leaves agy's default with a notice, and the record is kept for the next load.
   */
  private async reapplyChoice(): Promise<void> {
    const rec = isAgySessionId(this.sessionId) ? this.choices.get(this.sessionId) : undefined;
    if (!rec) return;
    const steps: { id: AgyConfigId; value: string; what: string }[] = [];
    if (rec.model !== undefined) steps.push({ id: 'model', value: rec.model, what: 'model' });
    if (rec.thinking !== undefined) steps.push({ id: 'thought_level', value: rec.thinking, what: 'thinking level' });
    for (const step of steps) {
      if (this.stopped || this.ending) return;
      const offered = step.id === 'model' ? this.config.model : this.config.thinking;
      if (!offered || offered.current === step.value) continue;
      const shownAs = (v: string): string => plainLine(offered.options.find((o) => o.value === v)?.name ?? v, 60);
      const fallback = `agy runs its default, ${shownAs(offered.current)}`;
      let why: string | null = null;
      if (!this.configurable(step.id)) why = "this host's helper is older than this app (reconnecting the project updates it)";
      else if (!offered.options.some((o) => o.value === step.value)) why = 'agy no longer offers it';
      else {
        try {
          await this.setConfig(step.id, step.value);
        } catch (err) {
          why = shortReason(errorText(err)) || 'agy did not take it';
        }
      }
      if (why === null) continue;
      if (this.stopped || this.ending) return;
      this.notice('warn', 'agy-config', `The ${step.what} chosen for this session (${plainLine(step.value, 60)}) could not be set again: ${why}. ${fallback}.`);
      // The thinking level belongs to the model: with the model not set again, it is not tried.
      if (step.id === 'model') return;
    }
  }

  /**
   * Read agy's plan limits through main's reader of the host (`agy usage --json`, shared by every pane on the host, at
   * most one run per `AGY_LIMITS_MIN_MS`, none while the host's `harness.yaml` names no agy limit). `afterTurn`:
   * when the newest read is too recent to run again, one more read is asked for once that time has passed, so the
   * turn's use is shown. A failure leaves the limits as they were (only a debug line, never what was read or agy's
   * text); a helper that refused as too old is not asked again by this view, a dropped channel is (after the bound).
   */
  private readLimits(afterTurn: boolean): void {
    if (this.limitsOff || this.stopped || this.ending || !this.broker?.agyUsage) return;
    const now = this.now();
    const read = this.broker.agyUsage(now);
    read.result.then(
      (groups) => {
        if (this.stopped || this.ending) return;
        this.usageGroups = groups;
        if (groups) this.publishLimits();
        else if (this.limitsKey !== '{}') {
          // No limit is wanted any more: what was shown is cleared (the fold replaces the limits).
          this.limitsKey = '{}';
          this.emit({ type: 'limits' });
        }
      },
      (err: unknown) => {
        if (err instanceof Error && err.message === HELPER_TOO_OLD_FOR_AGY_USAGE) this.limitsOff = true;
        this.debug('could not read plan limits');
      },
    );
    if (afterTurn && !read.fresh && !this.limitsTimer) {
      this.limitsTimer = setTimeout(() => {
        this.limitsTimer = null;
        this.readLimits(false);
      }, Math.max(0, read.nextAt - now));
      this.limitsTimer.unref?.();
    }
  }

  /** The limits of the model in use's group (none when that group is not certain), sent when they changed. */
  private publishLimits(): void {
    if (!this.started || !this.usageGroups || this.stopped || this.ending) return;
    const m = this.config.model;
    const name = m?.options.find((o) => o.value === m.current)?.name ?? '';
    const limits = limitsOfGroup(groupOf(this.usageGroups, m ? { value: m.current, name } : null));
    const key = JSON.stringify(limits);
    if (key === this.limitsKey) return;
    this.limitsKey = key;
    this.emit({ type: 'limits', ...limits });
  }

  /** A usage report: context and window, and agy's newest token counts (never a cost). Published when it changed. */
  private mergeUsage(u: { contextUsed?: number; contextWindow?: number; tokens: TokenCounts | null }): void {
    const base = this.usage ?? { input: 0, output: 0, cachedInput: 0 };
    const next = {
      ...(u.tokens ?? { input: base.input, output: base.output, cachedInput: base.cachedInput, ...(base.reasoning !== undefined ? { reasoning: base.reasoning } : {}) }),
      ...(u.contextUsed !== undefined ? { contextUsed: u.contextUsed } : base.contextUsed !== undefined ? { contextUsed: base.contextUsed } : {}),
      ...(u.contextWindow !== undefined ? { contextWindow: u.contextWindow } : base.contextWindow !== undefined ? { contextWindow: base.contextWindow } : {}),
    };
    if (!u.tokens && u.contextUsed === undefined && u.contextWindow === undefined) return;
    this.usage = next;
    const key = JSON.stringify(next);
    if (key === this.usageKey) return;
    this.usageKey = key;
    this.emit({ type: 'usage', ...next });
  }

  /** An `update_steps` call whose steps all read is the plan (full replacement); any other shape shows only its row. */
  private planFrom(t: AgyTool): void {
    const steps = planOf(t);
    if (!steps) return;
    const key = JSON.stringify(steps);
    if (key === this.planKey) return;
    this.planKey = key;
    this.emit({ type: 'plan', steps });
  }

  /** The transcript is cleared (a load's replay, a gap): the plan goes with it, so the next one is shown again. */
  private resetView(): void {
    this.planKey = '';
    this.emit({ type: 'reset' });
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
