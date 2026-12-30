/**
 * What the app knows of Grok Build (`grok agent stdio`) that main, the adapter and the renderer share
 * (docs/proposals/_active_grok-harness.md "Launch", "Permissions, consent and approvals", "Stability and version
 * policy"). The helper holds the same rules in Go (`remote-helper/agent_grok.go`, `agent_acp_grok.go`).
 *
 * `grok` is a `HarnessId` with a native pane (`electron/main/agent/host/grok/`) and a terminal pane
 * (`./terminalCommand.ts`); one conversation is in one of the two at a time (the one-writer rule, main's).
 */

/**
 * The helper's refusal of every native run (a start, a restore, a list) on a host whose only grok is the older,
 * date-versioned Cursor agent (`errCursorAgentTerminalOnly` in `remote-helper/agent_grok.go`): it has no `agent stdio`
 * and takes an unknown word as a paid prompt, so grok's argv is never run against it.
 */
export const CURSOR_AGENT_NATIVE_REFUSAL = 'this host has the older Cursor agent, which runs only in a terminal tab';

/** Why Start is unavailable for grok on a host whose only grok is the older Cursor agent (`terminalOnly`). */
export const cursorAgentTerminalOnly = (host: string): string =>
  `${host} has the older Cursor agent, which runs only in a terminal tab: use Open in terminal.`;

/** What the dialog says in place of the earlier-sessions list for the older Cursor agent. */
export const CURSOR_AGENT_NO_LIST = 'Earlier sessions are not listed for the older Cursor agent: Open in terminal starts a new one.';

/** The harness id grok is registered under. */
export const GROK_HARNESS = 'grok' as const;
export type GrokHarness = typeof GROK_HARNESS;

/**
 * The oldest grok the app runs (G7): 2.0.31, the version P0 and P1 probed. Raised only after the probe script passes
 * on a newer version; a newer grok runs. The helper's `grokMinVersion` holds the same.
 */
export const GROK_MIN_VERSION = '2.0.31';

/** The one ACP protocol version the adapter speaks (`initialize`'s `protocolVersion`). Another one refuses the start. */
export const GROK_PROTOCOL_VERSION = 1;

/** A session id the app accepts: grok makes it, a lowercase UUID [P0]. */
export const GROK_SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isGrokSessionId = (v: unknown): v is string => typeof v === 'string' && GROK_SESSION_ID_RE.test(v);

/**
 * The approval levels of a grok session. Only Ask is offered (G1): grok started with {@link GROK_ASK_ENV} sends
 * `session/request_permission` before it acts [P1]. Auto joins only if the owner confirms it for grok (OQ4); always
 * approve, yolo, bypass and dontAsk never do (G2). The level is the process's: it changes only by a restart.
 */
export const GROK_LEVELS = ['ask'] as const;
export type GrokLevel = (typeof GROK_LEVELS)[number];
export const isGrokLevel = (v: unknown): v is GrokLevel => typeof v === 'string' && (GROK_LEVELS as readonly string[]).includes(v);

/** The level a session runs at when nothing says otherwise or what says it cannot be trusted: Ask, always. */
export const GROK_FALLBACK_LEVEL: GrokLevel = 'ask';

/** The setting id the adapter reports the level under, and the permission record's key (P4 adds the record). */
export const GROK_LEVEL_SETTING = 'grokLevel';

/** The environment variable every Ask start, restart, restore and resume sets (the helper's `grokAskEnv`). */
export const GROK_ASK_ENV = 'GROK_AUTO_PERMISSION_MODE=false';

export const GROK_LEVEL_LABELS: Record<GrokLevel, string> = { ask: 'Ask' };

/**
 * grok's conversation modes (`session/set_mode`): what the model is told to do, never an approval level. In `plan`
 * and `ask` the model declines to act [P0], which is the model's choice and not a restriction grok enforces, so
 * neither is offered as a safety level, and grok's `ask` is never labelled Ask (it would read as the approval level).
 */
export const GROK_CONVERSATION_MODES = ['default', 'plan', 'ask'] as const;
export type GrokConversationMode = (typeof GROK_CONVERSATION_MODES)[number];
export const isGrokConversationMode = (v: unknown): v is GrokConversationMode =>
  typeof v === 'string' && (GROK_CONVERSATION_MODES as readonly string[]).includes(v);
export const GROK_MODE_LABELS: Record<GrokConversationMode, string> = { default: 'Agent', plan: 'Plan', ask: 'Questions only' };

/** The setting id of the conversation mode (a plain `session/set_mode`, never a restart). */
export const GROK_MODE_SETTING = 'grokMode';

/**
 * The config ids the cockpit may set with `session/set_config_option`: the model only (2.0.31 offers no effort or
 * thinking option [P0]). The client and the helper (`acpGrokTable.configIDs`) both refuse every other id.
 */
export const GROK_CONFIG_IDS = ['model'] as const;
export type GrokConfigId = (typeof GROK_CONFIG_IDS)[number];
export const isGrokConfigId = (v: unknown): v is GrokConfigId => typeof v === 'string' && (GROK_CONFIG_IDS as readonly string[]).includes(v);

/** `major.minor.patch` of a version string, or null. */
export function parseGrokVersion(text: string): [number, number, number] | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Whether `have` is at least `need`; an unreadable `have` is not. */
export function grokVersionAtLeast(have: string, need: string = GROK_MIN_VERSION): boolean {
  const a = parseGrokVersion(have);
  const b = parseGrokVersion(need);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return true;
}

/**
 * grok's typed commands that change its own approval or hook configuration [R, P0]: refused by the pane, the host and
 * the adapter, each on its own, at every level, and never offered in the `/` list. A new grok command that changes
 * configuration joins this list before it is offered.
 */
export const GROK_REFUSED_COMMANDS = ['/always-approve', '/hooks-trust', '/hooks-add', '/hooks-remove', '/hooks-untrust', '/auto-review'] as const;

/** The refused command a message would run (any line that starts with one, in any case), else null. */
export function grokRefusedCommand(text: string): string | null {
  for (const raw of text.split(/\r\n|[\n\r\u2028\u2029\u0085]/)) {
    const line = raw.replace(/^[\s\u00a0\ufeff]+/, '').toLowerCase();
    for (const c of GROK_REFUSED_COMMANDS) if (line === c || (line.startsWith(c) && /\s/.test(line.charAt(c.length)))) return c;
  }
  return null;
}

/** Whether a command name of grok's `/` list is one of {@link GROK_REFUSED_COMMANDS} (never listed). */
export const isGrokRefusedCommandName = (name: string): boolean =>
  (GROK_REFUSED_COMMANDS as readonly string[]).includes(`/${name.replace(/^\/+/, '').trim().toLowerCase()}`);

/** Why a refused command is not sent. */
export const grokRefusedCommandText = (command: string): string =>
  `${command} is not run from the pane: it changes grok's own approval or hook settings, which the cockpit never changes. Nothing was sent.`;

/**
 * The approval option rule (GP3, P1): what a card offers and answers. Only an option of kind `allow_once` or
 * `reject_once`, and `allow-edits-session` by its exact id (kind `allow_always`: held in grok's memory for that
 * session only; grok asks again in a new process [P1]). Never `always-allow` or `reject-always` (written per folder to
 * grok's own `permission.toml` and applied silently later [P1]), `allow-always` (treated as persisting: not
 * measured), any other `allow_always` or `reject_always` option, or an option this rule cannot classify (null).
 */
export function grokOptionScope(optionId: unknown, kind: unknown): 'once' | 'deny' | 'session' | null {
  if (typeof optionId !== 'string' || typeof kind !== 'string') return null;
  // grok's persisting answers are refused by their id too, whatever kind grok labels them (the helper's
  // grokPersistingOptions is the same list).
  if ((GROK_PERSISTING_OPTIONS as readonly string[]).includes(optionId)) return null;
  if (kind === 'allow_once') return 'once';
  if (kind === 'reject_once') return 'deny';
  if (optionId === GROK_EDITS_SESSION_OPTION && kind === 'allow_always') return 'session';
  return null;
}

/** The option ids grok keeps beyond the one request [P1]: never answered, by id as well as by kind. */
export const GROK_PERSISTING_OPTIONS = ['always-allow', 'allow-always', 'reject-always'] as const;

/** The one `allow_always` option the cockpit answers: grok keeps it for the session only [P1]. */
export const GROK_EDITS_SESSION_OPTION = 'allow-edits-session';

/**
 * The consent text's points for `agentConsent.grok` (proposal "Permissions, consent and approvals"). One list
 * approves a directory for both of grok's views, so every point holds for both, or names the view it holds for: in
 * the terminal tab the cockpit sees and answers nothing; in the agent tab grok is started to ask, and can still act
 * without asking.
 */
export const GROK_CONSENT_TEXT = [
  'Starting Grok in a directory approves it.',
  "grok runs with your account's full access on the host and no sandbox.",
  'It uses your own grok and Claude settings, hooks, skills, MCP servers and CLAUDE.md instructions, and can call those MCP tools.',
  'It may act without asking (it may follow your Claude permission mode).',
  'An "always" or "never" answer you give grok, and your answer to its folder-trust question, are kept by grok.',
  "It may send the directory's files to xAI.",
  'The cockpit does not mark the folder trusted for grok.',
  "In a Grok terminal tab, the cockpit cannot see or answer grok's approvals.",
  "In a Grok agent tab, the cockpit starts grok set to ask first and shows you the requests grok sends. grok's own rules on this host can still allow an action without asking: the cockpit learns of it, if at all, only after it ran. It stops the session if an open Grok agent tab saw it run; what grok does while no tab is open is not checked.",
  "The cockpit cannot see a grok started outside it, a grok left running by an unclean stop of the terminal service, a take-over or fork in grok's own prompt, or grok's own background service.",
  'The approval is remembered by this app for this directory and agent, and you can remove it in Settings.',
] as const;
