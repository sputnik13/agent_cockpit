/**
 * What the app knows of Antigravity (`agy acp`) that main, the adapter and the renderer share
 * (docs/design/agent-pane-controls.md "Launch", "Permissions, consent and trust", "Stability and version policy").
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

/**
 * The level a session runs at when nothing says otherwise or what says it cannot be trusted: no record of its own, a
 * record that cannot be read, a resume or a fork under a new agent id, a level the session does not offer or that agy
 * (or an older helper) refuses. Always Ask: a fallback never loosens a session.
 */
export const AGY_FALLBACK_LEVEL: AgyLevel = 'default';

/**
 * The shipped Preferences default: the level a NEW agy session starts at when the profile stores none (the owner's
 * decision: Auto on every harness). Never a fallback ({@link AGY_FALLBACK_LEVEL} is): a session that does not report
 * Auto starts at Ask with a notice.
 */
export const DEFAULT_AGY_LEVEL: AgyLevel = 'auto';

/**
 * The modes the picker may offer, and only when the session reports them (decision A11): Ask always, Plan, Accept
 * edits and Auto when agy lists them for the session (`modes.availableModes`). Auto is agy's own classifier mode
 * ("approve edits and safe commands; ask before irreversible actions") and depends on agy's terminal sandbox.
 */
export const AGY_OFFERED_MODES: readonly AgyMode[] = ['plan', 'default', 'accept-edits', 'auto'];

/**
 * How Auto reads in the picker and Preferences: `changed` (the warning badge, no confirm) or `danger` (the `unsafe`
 * badge, a confirm for a Preferences default, `confirmed: true` and consent for a pick). The ONE place that decides
 * it: {@link agyLevelDangerous} and the adapter's picker read it. `changed` by the owner's decision after the
 * real-agy probe (agy 1.6.4, 2026-12-25): Auto is the default, so it is not confirmed pick by pick, and what it does
 * is said once in {@link AGY_AUTO_DESCRIPTION}.
 */
export const AGY_AUTO_TONE: 'changed' | 'danger' = 'changed';

/**
 * Whether an agy level runs tools with no approval by the user: Skip permissions, and Auto when {@link AGY_AUTO_TONE}
 * says so. agy's levels are judged here, never by the value-keyed `isDangerousPermission` (an agy `auto` would read
 * as Claude's `auto`).
 */
export const agyLevelDangerous = (level: string): boolean =>
  level === 'skip-permissions' || (level === 'auto' && (AGY_AUTO_TONE as string) === 'danger');

/**
 * What Auto does, said once (the picker, Preferences and the consent text all use it). Probed on agy 1.6.4
 * (2026-12-25): at Auto edits, `ls`, `rm` in the working directory, reads outside it and a network `curl` (first
 * blocked by agy's sandbox, then retried outside it on agy's own reviewer's say) all ran with no request; one request
 * came, for `rm -rf` outside the sandbox.
 */
export const AGY_AUTO_DESCRIPTION =
  "agy's own reviewer decides what runs without asking you: files in the workspace are edited, overwritten and deleted, " +
  "commands run in agy's sandbox, files outside the workspace are read, and the reviewer can let a command use the " +
  'network outside the sandbox, all without asking. It asks before what it judges irreversible. The reviewer is ' +
  "agy's own and may change between agy versions, and Auto being offered does not prove the sandbox works on this host";

/**
 * What approving a directory for agy means (proposal "Consent"): agy is not confined to it, and opening a session
 * loads and starts what the directory carries for agy with no question. Repository settings and `.env` files are not
 * named: they decided nothing in P0's probes (AP12, AP13).
 */
export const AGY_CONSENT_TEXT =
  "Starting Antigravity (agy) in a directory approves it. agy runs there on this host with your account's full access: " +
  'it can read and change files and run commands anywhere your account can, not only in this directory. A new session ' +
  `starts at the level set in Preferences, Auto unless you changed it. At Auto ${AGY_AUTO_DESCRIPTION}. At the Ask level ` +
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

/** Whether a level the setup panel shows (a label, as the adapter reports it) is unsafe: Skip permissions, a dangerous Auto, or un-asked. */
export const agyShownLevelUnsafe = (shown: string): boolean =>
  shown === AGY_LEVEL_LABELS['skip-permissions'] ||
  (shown === AGY_LEVEL_LABELS.auto && agyLevelDangerous('auto')) ||
  shown.endsWith(AGY_UNASKED_SUFFIX);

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
 * and the helper's proxy (`acpAgyTable.configIDs`, `remote-helper/agent_acp.go`) both refuse every other id.
 */
export const AGY_CONFIG_IDS = ['model', 'thought_level'] as const;
export type AgyConfigId = (typeof AGY_CONFIG_IDS)[number];
export const isAgyConfigId = (v: unknown): v is AgyConfigId => typeof v === 'string' && (AGY_CONFIG_IDS as readonly string[]).includes(v);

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
