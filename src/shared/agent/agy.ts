/**
 * What the app knows of Antigravity (`agy acp`) that main, the adapter and the renderer share
 * (docs/proposals/_active_agy-harness.md "Launch", "Permissions, consent and trust", "Stability and version policy").
 * The helper holds the same rules in Go (`remote-helper/agent_spec.go`, `agent_acp.go`).
 */

/**
 * The oldest agy the app runs (decision Q3): 1.5.30, the version the first probes ran against; P0 ran 1.6.1. Raised
 * only when the app needs it; a newer agy runs.
 */
export const AGY_MIN_VERSION = '1.5.30';

/** The one ACP protocol version the adapter speaks (`initialize`'s `protocolVersion`). Another one refuses the start. */
export const AGY_PROTOCOL_VERSION = 1;

/**
 * A session id the app accepts: agy makes it (a client cannot choose it) and it is a lowercase UUID [P]. A narrower
 * form means a value from a file, the wire or the renderer can never be an option, a path or a partial match.
 */
export const AGY_SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isAgySessionId = (v: unknown): v is string => typeof v === 'string' && AGY_SESSION_ID_RE.test(v);

/**
 * The levels of an agy session, strict to loose (proposal "Permissions"). The first four are agy's own mode ids
 * (`session/set_mode`); `skip-permissions` is the launch flag `--dangerously-skip-permissions`, changed by a restart.
 * The record key is `agyLevel`, which no other harness uses, so an agy `default` is never read as a Claude mode.
 */
export const AGY_LEVELS = ['plan', 'default', 'accept-edits', 'auto', 'skip-permissions'] as const;
export type AgyLevel = (typeof AGY_LEVELS)[number];
export const isAgyLevel = (v: unknown): v is AgyLevel => typeof v === 'string' && (AGY_LEVELS as readonly string[]).includes(v);

/** The agy modes (everything but the launch flag), strict to loose. */
export type AgyMode = Exclude<AgyLevel, 'skip-permissions'>;

/** What a session starts at with no record of its own, and when its record cannot be read (decision Q2, A12). */
export const DEFAULT_AGY_LEVEL: AgyLevel = 'default';

/**
 * The modes the picker may offer, and only when the session reports them (decision A11): Ask and Accept edits always,
 * Plan because P0 showed a plan review needs no request of its own. Auto is withheld: never entered with a real model.
 */
export const AGY_OFFERED_MODES: readonly AgyMode[] = ['plan', 'default', 'accept-edits'];

/**
 * What approving a directory for agy means (proposal "Consent"): agy is not confined to it, and opening a session
 * loads and starts what the directory carries for agy with no question. Repository settings and `.env` files are not
 * named: they decided nothing in P0's probes (AP12, AP13).
 */
export const AGY_CONSENT_TEXT =
  "Starting Antigravity (agy) in a directory approves it. agy runs there on this host with your account's full access: " +
  'it can read and change files and run commands anywhere your account can, not only in this directory. At the Ask level ' +
  "it asks before edits and commands, unless agy's settings on this host already allow the action; reading is not " +
  'asked. Opening a session loads what the directory carries for agy without asking: its rules file, its skills and its ' +
  'plugins. It also starts the programs they name: hooks, which are shell commands agy runs when a session starts and ' +
  'around each step, and MCP servers. Approve only a directory whose contents you trust. The session keeps running ' +
  'when the app quits or disconnects; closing its tab ends it. The approval is remembered by this app for this ' +
  'directory and agent, and you can remove it in Settings.';

/** How each level reads in the pane, Preferences and the setup panel. */
export const AGY_LEVEL_LABELS: Record<AgyLevel, string> = {
  plan: 'Plan',
  default: 'Ask',
  'accept-edits': 'Accept edits',
  auto: 'Auto',
  'skip-permissions': 'Skip permissions',
};

/**
 * What the shown level gains once agy ran an action at a level that asks without asking (its own settings on the
 * host decided; proposal R10): "<level>: agy's own settings decide", with the `unsafe` badge.
 */
export const AGY_UNASKED_SUFFIX = ": agy's own settings decide";

/** Whether a level the setup panel shows (a label, as the adapter reports it) is unsafe: Skip permissions, or un-asked. */
export const agyShownLevelUnsafe = (shown: string): boolean =>
  shown === AGY_LEVEL_LABELS['skip-permissions'] || shown.endsWith(AGY_UNASKED_SUFFIX);

/** The setting id the adapter reports the level under (the `settings` event), and the permission record's key. */
export const AGY_LEVEL_SETTING = 'agyLevel';

/** `major.minor.patch` of a version string (a leading `v` or text before it is ignored), or null. */
export function parseAgyVersion(text: string): [number, number, number] | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Whether `have` is at least `need` (both `major.minor.patch`); an unreadable `have` is not. */
export function agyVersionAtLeast(have: string, need: string = AGY_MIN_VERSION): boolean {
  const a = parseAgyVersion(have);
  const b = parseAgyVersion(need);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return true;
}

/**
 * The config options the cockpit may set with `session/set_config_option` (inventory rank 29): the model and the
 * thinking level, and nothing else. `mode` above all is never set this way: agy changes the permission mode for it
 * without a `current_mode_update` [P, CP fake], so the level would change behind the mode rule. The adapter's client
 * and the helper's proxy (`acpConfigIDs`, `remote-helper/agent_acp.go`) both refuse every other id.
 */
export const AGY_CONFIG_IDS = ['model', 'thought_level'] as const;
export type AgyConfigId = (typeof AGY_CONFIG_IDS)[number];
export const isAgyConfigId = (v: unknown): v is AgyConfigId => typeof v === 'string' && (AGY_CONFIG_IDS as readonly string[]).includes(v);

/** The config option that carries agy's permission mode: read as a mode report, never set. */
export const AGY_MODE_CONFIG_ID = 'mode';

/**
 * Why the pane does not run agy's `/goal` (inventory rank 40, probed on the fake endpoint): it installs a stop hook that
 * re-prompts the model until it says the goal is complete, up to 10 more model calls for every later message of the
 * session, and nothing over ACP reads or clears it (`/goal clear` did not).
 */
export const AGY_GOAL_REFUSAL =
  "/goal is not run from the pane: agy would keep the goal on for the rest of this session, re-prompting the model up to 10 more times for every message, and it cannot be turned off from here. Nothing was sent.";

/**
 * Whether a message would run agy's `/goal`: any line of it that starts (after any white space, a no-break space or a
 * byte-order mark too) with `/goal`, in any case (fail closed: what agy strips or folds is not known).
 */
export const isAgyGoalCommand = (text: string): boolean => /^\s*\/goal(?:\s|$)/im.test(text);

/**
 * A short note on what some of agy's commands cost or do beyond the message (inventory "agy commands"), shown with the
 * command in the `/` list. Every command still runs as the user's message under the session's level, so agy asks
 * for each edit and command at Ask.
 */
export const AGY_COMMAND_HINTS: Readonly<Record<string, string>> = {
  swarm: 'quota heavy: agy runs several agents in parallel ("Preview & Quota Heavy")',
  teamwork: 'quota heavy: a team of agents',
  boost: 'quota heavy: a multi-agent orchestrator',
  schedule: 'starts timers that prompt this session again later',
  learn: "writes agy skill or rule files on this host (through agy's own write tool)",
};
