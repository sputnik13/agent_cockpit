/**
 * Permission modes of the agent pane's harness sessions: the values the pane offers, which of them
 * are dangerous, and the Preferences default (docs/design/agent-pane-controls.md "Permission
 * modes"). One definition, read by the adapters, main and the renderer.
 *
 * Claude: the SDK's `PermissionMode` (`dontAsk` denies what is not already allowed: stricter than `default`). Codex: `AskForApproval` minus
 * the deprecated `on-failure` and the granular form, the three `SandboxMode` values, and the
 * `ApprovalsReviewer` values minus the legacy alias `guardian_subagent` (read as `auto_review`),
 * offered as Codex's own presets of the three ({@link CODEX_PRESETS}), one picker, as Codex's CLI
 * does. The reviewer is part of the Preferences default (`agentPermissions.codex.approvalsReviewer`):
 * in a STORED Codex default an absent reviewer means `user`, so a config written before the reviewer
 * existed, or by a user who chose Ask for approval, starts every session as it always did.
 *
 * The shipped default ({@link DEFAULT_AGENT_PERMISSIONS}) is Auto on every harness (the owner's
 * decision). It is in force only where it was written into a profile; a value that is not stored, and
 * every other fallback, is Ask ({@link ASK_PERMISSIONS}), never the shipped default.
 */

import { unknownHarness, type HarnessId } from './types';
import { GROK_FALLBACK_LEVEL, GROK_LEVEL_SETTING, isGrokLevel, type GrokLevel } from './grok';
import { AGY_AUTO_DESCRIPTION, AGY_FALLBACK_LEVEL, AGY_LEVEL_SETTING, AGY_OFFERED_MODES, agyLevelDangerous, DEFAULT_AGY_LEVEL, isAgyLevel, type AgyLevel } from './agy';

export const CLAUDE_PERMISSION_MODES = ['default', 'dontAsk', 'acceptEdits', 'auto', 'plan', 'bypassPermissions'] as const;
export type ClaudePermissionMode = (typeof CLAUDE_PERMISSION_MODES)[number];

export const CODEX_APPROVAL_POLICIES = ['untrusted', 'on-request', 'never'] as const;
export type CodexApprovalPolicy = (typeof CODEX_APPROVAL_POLICIES)[number];

export const CODEX_SANDBOXES = ['read-only', 'workspace-write', 'danger-full-access'] as const;
export type CodexSandbox = (typeof CODEX_SANDBOXES)[number];

/**
 * Who answers Codex's approval requests: `user` (Codex: "Ask for approval") or `auto_review`
 * (Codex: "Approve for me", its Auto-review subagent decides instead of the user).
 */
export const CODEX_REVIEWERS = ['user', 'auto_review'] as const;
export type CodexReviewer = (typeof CODEX_REVIEWERS)[number];
/**
 * The reviewer an ABSENT `approvalsReviewer` stands for, wherever one is stored or passed (a stored Preferences
 * default, a session's record, start values): the user answers. Not the shipped default, which names `auto_review`.
 */
export const DEFAULT_CODEX_REVIEWER: CodexReviewer = 'user';

/**
 * The setting ids the adapters report these under (the `settings` event). Codex offers ONE
 * setting, its permission preset (see {@link CODEX_PRESETS}); the three values a preset stands for
 * are applied together.
 */
export const PERMISSION_SETTING = {
  claude: 'permissionMode',
  codex: 'permissions',
  pi: 'toolAccess',
  agy: AGY_LEVEL_SETTING,
  grok: GROK_LEVEL_SETTING,
} as const;
export const PERMISSION_SETTING_IDS: readonly string[] = Object.values(PERMISSION_SETTING);

/**
 * Pi's tool level (docs/design/agent-pane-controls.md "Tool access"). Pi has no approval step and no sandbox: the level is
 * which tools it is STARTED with, so a change is a restart of Pi on the same session. The ids are Pi's own
 * (`read-only` already means something else for Codex, and labels are keyed by value alone).
 *  - `tools-configured`: whatever the user's Pi setup selects (by default read, bash, edit, write, plus extension and
 *    MCP tools). Dangerous: it edits files and runs commands without asking. Every new Pi session starts here.
 *  - `tools-read-only`: the model may call read, grep, find and ls only.
 */
export const PI_TOOL_ACCESS = ['tools-configured', 'tools-read-only'] as const;
export type PiToolAccess = (typeof PI_TOOL_ACCESS)[number];
/**
 * What every new Pi session starts with (no Preferences default): the user's own configured tools. This is Pi's
 * "Auto": Pi has no approval step at all, so there is no mode to add; a new session never asks.
 */
export const DEFAULT_PI_TOOL_ACCESS: PiToolAccess = 'tools-configured';
/** What a Pi session starts with when its recorded level cannot be read: never a writer by accident. */
export const PI_FALLBACK_TOOL_ACCESS: PiToolAccess = 'tools-read-only';

/** The three values one Codex session runs with. */
export interface CodexPermissions {
  approvalPolicy: CodexApprovalPolicy;
  sandbox: CodexSandbox;
  approvalsReviewer: CodexReviewer;
}

export interface CodexPreset extends CodexPermissions {
  id: string;
  label: string;
  description: string;
}

/**
 * Codex's own permission presets, in the order and with the names its `/permissions` picker
 * ("Update Model Permissions") shows in codex 0.178, each with the exact values it sets (read from
 * a session's `turn_context` after choosing it). `auto-review` is what that picker calls "Approve
 * for me" (Codex's status and docs say Auto-review). The ids are ours: Codex's internal id of the
 * default preset is `auto`, which would read as the auto reviewer.
 */
export const CODEX_PRESETS: readonly CodexPreset[] = [
  {
    id: 'ask',
    label: 'Ask for approval',
    description: 'Reads and edits workspace files and runs commands; asks before internet access or edits outside the workspace',
    approvalPolicy: 'on-request',
    sandbox: 'workspace-write',
    approvalsReviewer: 'user',
  },
  {
    id: 'auto-review',
    label: 'Auto-review',
    description:
      'Codex\'s "Approve for me": as Ask for approval, but its Auto-review subagent approves or denies each approval request instead of you',
    approvalPolicy: 'on-request',
    sandbox: 'workspace-write',
    approvalsReviewer: 'auto_review',
  },
  {
    id: 'full-access',
    label: 'Full Access',
    description: 'No sandbox and no approvals: edits files anywhere and uses the internet without asking',
    approvalPolicy: 'never',
    sandbox: 'danger-full-access',
    approvalsReviewer: 'user',
  },
  {
    id: 'read-only',
    label: 'Read Only',
    description: 'Reads workspace files; asks before edits or internet access',
    approvalPolicy: 'on-request',
    sandbox: 'read-only',
    approvalsReviewer: 'user',
  },
];

/** The setting value of values that match no preset: `custom:<policy>:<sandbox>:<reviewer>`. */
const CUSTOM_PREFIX = 'custom:';

/** The preset these values are, or null (they are custom). */
export function codexPresetOf(p: CodexPermissions): CodexPreset | null {
  return (
    CODEX_PRESETS.find((x) => x.approvalPolicy === p.approvalPolicy && x.sandbox === p.sandbox && x.approvalsReviewer === p.approvalsReviewer) ??
    null
  );
}

/** The permissions-setting value of these values: the preset's id, else a custom id that carries all three. */
export function codexChoiceOf(p: CodexPermissions): string {
  return codexPresetOf(p)?.id ?? `${CUSTOM_PREFIX}${p.approvalPolicy}:${p.sandbox}:${p.approvalsReviewer}`;
}

/** The values a permissions-setting value stands for (a preset id or a valid custom id), else null. */
export function codexPermissionsOfChoice(choice: unknown): CodexPermissions | null {
  if (typeof choice !== 'string') return null;
  const preset = CODEX_PRESETS.find((x) => x.id === choice);
  if (preset) return { approvalPolicy: preset.approvalPolicy, sandbox: preset.sandbox, approvalsReviewer: preset.approvalsReviewer };
  if (!choice.startsWith(CUSTOM_PREFIX)) return null;
  const [approvalPolicy, sandbox, approvalsReviewer, ...rest] = choice.slice(CUSTOM_PREFIX.length).split(':');
  if (rest.length > 0 || !isCodexApprovalPolicy(approvalPolicy) || !isCodexSandbox(sandbox) || !isCodexReviewer(approvalsReviewer)) return null;
  return { approvalPolicy, sandbox, approvalsReviewer };
}

/** Whether any of the values takes the user out of approvals or removes the sandbox. */
export function codexPermissionsDangerous(p: { approvalPolicy: string; sandbox: string; approvalsReviewer?: string }): boolean {
  return [p.approvalPolicy, p.sandbox, p.approvalsReviewer ?? DEFAULT_CODEX_REVIEWER].some(isDangerousPermission);
}

/**
 * How values read when they match no preset: every value named, never a preset's name. Without a
 * reviewer (a Preferences default that names none, which is `user`) the reviewer is left out.
 */
export function codexCustomLabel(p: Pick<CodexPermissions, 'approvalPolicy' | 'sandbox'> & { approvalsReviewer?: string }): string {
  return `Custom (${[p.approvalPolicy, p.sandbox, ...(p.approvalsReviewer ? [p.approvalsReviewer] : [])].join(', ')})`;
}

/** How Codex values read: the preset's label, else {@link codexCustomLabel}. */
export function codexPermissionsLabel(p: CodexPermissions): string {
  return codexPresetOf(p)?.label ?? codexCustomLabel(p);
}

/** The tone of Codex values: `danger` as {@link codexPermissionsDangerous}, else `changed` unless they are Ask for approval. */
export function codexPermissionsTone(p: CodexPermissions): 'danger' | 'changed' | undefined {
  if (codexPermissionsDangerous(p)) return 'danger';
  return codexPresetOf(p)?.id === 'ask' ? undefined : 'changed';
}

/** The permissions-setting choice for these values, as the picker lists it. */
export function codexPermissionChoice(p: CodexPermissions): { id: string; label: string; description: string; tone?: 'danger' | 'changed' } {
  const preset = codexPresetOf(p);
  const tone = codexPermissionsTone(p);
  return {
    id: codexChoiceOf(p),
    label: preset?.label ?? codexCustomLabel(p),
    description: preset?.description ?? `Matches no Codex preset: approvals ${p.approvalPolicy}, sandbox ${p.sandbox}, reviewer ${p.approvalsReviewer}`,
    ...(tone ? { tone } : {}),
  };
}

/**
 * Whether choosing `value` for the permission setting `settingId` needs the user's explicit confirm
 * and directory consent (main checks this). A Codex value that is neither a preset nor a valid
 * custom id counts as dangerous (the adapter refuses it anyway).
 */
export function isDangerousPermissionChoice(settingId: string, value: string): boolean {
  if (settingId === PERMISSION_SETTING.claude) return isDangerousPermission(value);
  if (settingId === PERMISSION_SETTING.codex) {
    const p = codexPermissionsOfChoice(value);
    return p === null || codexPermissionsDangerous(p);
  }
  // Anything but the read-only level counts as dangerous (the manager refuses an unknown value anyway).
  if (settingId === PERMISSION_SETTING.pi) return value !== 'tools-read-only';
  // agy: Skip permissions, anything that is not one of the modes the pane may offer, and Auto when its tone says so.
  if (settingId === PERMISSION_SETTING.agy) return agyLevelDangerous(value) || !(AGY_OFFERED_MODES as readonly string[]).includes(value);
  // grok: Ask is the one level on offer; anything else (Auto, always approve, yolo, bypass) is not a level it is given.
  if (settingId === PERMISSION_SETTING.grok) return !isGrokLevel(value);
  return false;
}

/** What a session is asked to start with, per harness. */
export interface AgentPermissions {
  claude: { permissionMode: ClaudePermissionMode };
  /**
   * `approvalsReviewer` absent means {@link DEFAULT_CODEX_REVIEWER} (`user`). The parsers keep it only when it
   * is not `user`, so a stored default that asks the user never carries the key.
   */
  codex: { approvalPolicy: CodexApprovalPolicy; sandbox: CodexSandbox; approvalsReviewer?: CodexReviewer };
  /**
   * The level a NEW agy session starts at. Never what a restore, a restart, a resume or a session without a record
   * of its own uses (those read the session's record, else Ask): this default may be Skip permissions.
   */
  agy: { agyLevel: AgyLevel };
  /**
   * The level a NEW grok session starts at. Optional, and absent reads Ask ({@link GROK_FALLBACK_LEVEL}): Ask is the
   * one grok level on offer, so no build writes this key yet and nothing is stored for it.
   */
  grok?: { grokLevel: GrokLevel };
}

/** The start values one session is given (only its own harness's fields). */
export interface StartPermissions {
  permissionMode?: ClaudePermissionMode;
  approvalPolicy?: CodexApprovalPolicy;
  sandbox?: CodexSandbox;
  /** Codex only; absent means {@link DEFAULT_CODEX_REVIEWER}. */
  approvalsReviewer?: CodexReviewer;
  /** Pi only: the tools it is started with. */
  toolAccess?: PiToolAccess;
  /** agy only: the level the session starts at; absent means Ask. */
  agyLevel?: AgyLevel;
  /** grok only: the level the process is started at; absent means Ask (the start with grok's Ask variable). */
  grokLevel?: GrokLevel;
}

/**
 * Ask on every harness: Claude `default`, Codex's Ask for approval preset (on request, workspace-write, the user
 * answering), agy Ask. What every fallback uses (a value that is not stored or cannot be read, a session with nothing
 * known about it, a harness that refuses the wanted mode) and the baseline the `changed` badge is measured against.
 * Never loosened: the shipped default below is separate so that changing it cannot move a fallback.
 */
export const ASK_PERMISSIONS: AgentPermissions = {
  claude: { permissionMode: 'default' },
  codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write' },
  agy: { agyLevel: AGY_FALLBACK_LEVEL },
};

/**
 * The shipped default (the owner's decision: Auto on every harness): Claude `auto`, Codex's Auto-review preset, agy
 * Auto. Pi has no entry: it has no approval step, so its new sessions start at {@link DEFAULT_PI_TOOL_ACCESS}.
 *
 * It is a value that gets WRITTEN, never what an absent one reads as: into a brand-new profile's first settings file
 * (`normalizeConfigSettings`, `'fresh'`), by the one-time conversion of a profile that stored the earlier Ask default
 * (`electron/main/agent/permissionDefaultsMigration.ts`), and by Reset in Preferences. A value that is not stored reads
 * as Ask ({@link normalizeAgentPermissions}): an older build's settings save drops keys it does not know, and that
 * must never loosen a profile. It decides only NEW sessions (a restart, a restore and a reattach read the session's
 * own record). Where a new profile or the conversion wrote it, it is in force without a Preferences confirm although Codex Auto-review
 * is a dangerous value: the confirm gates compare a change with what is in force ({@link newlyDangerous}), and
 * `settings:set` refuses every dangerous default ({@link dangerousDefaults}). A harness that cannot run it starts at
 * Ask with a notice (the adapters).
 */
export const DEFAULT_AGENT_PERMISSIONS: AgentPermissions = {
  claude: { permissionMode: 'auto' },
  codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' },
  agy: { agyLevel: DEFAULT_AGY_LEVEL },
};

export const PERMISSION_LABELS: Record<string, string> = {
  default: 'Ask',
  dontAsk: "Don't ask",
  acceptEdits: 'Accept edits',
  auto: 'Auto',
  plan: 'Plan',
  bypassPermissions: 'Bypass permissions',
  untrusted: 'Untrusted',
  'on-request': 'On request',
  never: 'Never ask',
  'read-only': 'Read only',
  'workspace-write': 'Workspace write',
  'danger-full-access': 'Full access',
  user: 'Ask for approval',
  auto_review: 'Approve for me',
  'tools-configured': "Pi's configured tools",
  'tools-read-only': 'Read-only tools',
};

export const PERMISSION_DESCRIPTIONS: Record<string, string> = {
  default: 'Asks before tools that are not already allowed',
  dontAsk: 'Never asks: tools that are not already allowed are denied',
  acceptEdits: 'File edits are accepted without asking; other tools ask',
  auto: 'A classifier approves or denies each call; asks when it cannot decide',
  plan: 'Plans only: no edits or commands run',
  bypassPermissions: 'Nothing asks: every tool runs without approval',
  untrusted: 'Asks before any command that is not known to be safe',
  'on-request': 'The model asks when it needs to leave the sandbox',
  never: 'Never asks: failures are returned to the model',
  'read-only': 'Commands can read but not write',
  'workspace-write': 'Commands can write in the workspace only',
  'danger-full-access': 'Commands can write anywhere and use the network',
  user: 'Approval requests come to you',
  auto_review: "Codex's Auto-review subagent approves or denies each approval request instead of you",
  'tools-configured':
    'Every tool your Pi setup selects (by default read, bash, edit, write, plus extension and MCP tools). Pi does not ask and has no sandbox: it edits files and runs commands on this host',
  'tools-read-only': 'The model may call read, grep, find and ls only; extension and MCP tools are removed too',
};

/** How the agy levels read in Preferences (a value-keyed label would read an agy `default` as Claude's). */
export const AGY_PREFERENCE_DESCRIPTIONS: Record<AgyLevel, string> = {
  plan: 'agy plans first and writes its plan in its own data directory; your next message reviews it',
  default: "Asks before edits and commands, unless agy's own settings on the host already allow the action; reading is not asked",
  'accept-edits': 'Edits in the workspace go without asking; whether commands ask is not yet verified for agy',
  auto: `${AGY_AUTO_DESCRIPTION}. Only in a session whose agy offers Auto: otherwise the session starts at Ask and says so`,
  'skip-permissions': "agy's --dangerously-skip-permissions: nothing asks, every tool runs",
};

/** The agy levels Preferences offers for a new session: the modes the pane may offer (Auto included), and Skip permissions. */
export const AGY_DEFAULT_CHOICES: readonly AgyLevel[] = [...AGY_OFFERED_MODES, 'skip-permissions'];

const DANGEROUS = new Set<string>(['bypassPermissions', 'never', 'danger-full-access', 'auto_review', 'tools-configured', 'skip-permissions']);

/** A value that runs tools with no approval by the user or no sandbox: needs an explicit confirm and consent. */
export function isDangerousPermission(value: string): boolean {
  return DANGEROUS.has(value);
}

/**
 * How a Claude mode differs from Ask ({@link ASK_PERMISSIONS}, never the shipped default: Auto keeps its
 * `changed` badge although new sessions start in it): shown with a glyph and a word, never colour
 * alone. Codex values are judged as a whole by {@link codexPermissionsTone}.
 */
export function permissionTone(settingId: string, value: string): 'danger' | 'changed' | undefined {
  if (isDangerousPermission(value)) return 'danger';
  const base: Record<string, string> = {
    [PERMISSION_SETTING.claude]: ASK_PERMISSIONS.claude.permissionMode,
  };
  return settingId in base && base[settingId] !== value ? 'changed' : undefined;
}

const isOneOf = <T extends string>(list: readonly T[], v: unknown): v is T => typeof v === 'string' && (list as readonly string[]).includes(v);
export const isClaudePermissionMode = (v: unknown): v is ClaudePermissionMode => isOneOf(CLAUDE_PERMISSION_MODES, v);
export const isCodexApprovalPolicy = (v: unknown): v is CodexApprovalPolicy => isOneOf(CODEX_APPROVAL_POLICIES, v);
export const isCodexSandbox = (v: unknown): v is CodexSandbox => isOneOf(CODEX_SANDBOXES, v);
export const isCodexReviewer = (v: unknown): v is CodexReviewer => isOneOf(CODEX_REVIEWERS, v);
export const isPiToolAccess = (v: unknown): v is PiToolAccess => isOneOf(PI_TOOL_ACCESS, v);
/** An agy level Preferences may store as the default: an offered mode (Auto included) or Skip permissions. */
export const isAgyDefaultLevel = (v: unknown): v is AgyLevel => isAgyLevel(v) && AGY_DEFAULT_CHOICES.includes(v);
/** A reviewer as Codex reports it: its legacy alias `guardian_subagent` is `auto_review`; anything else unknown is null. */
export const codexReviewerOf = (v: unknown): CodexReviewer | null => (v === 'guardian_subagent' ? 'auto_review' : isCodexReviewer(v) ? v : null);

const record = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** The reviewer as a stored default carries it: only a valid non-default one; the default and anything else are absent. */
const reviewerField = (v: unknown): { approvalsReviewer?: CodexReviewer } =>
  isCodexReviewer(v) && v !== DEFAULT_CODEX_REVIEWER ? { approvalsReviewer: v } : {};

/** The reviewer a Preferences default stands for. */
export const codexDefaultReviewer = (p: AgentPermissions): CodexReviewer => p.codex.approvalsReviewer ?? DEFAULT_CODEX_REVIEWER;

/**
 * A complete, valid value, or null. Strict: an unknown key or value is refused (a settings patch
 * from the renderer is checked with this before it is saved). What a patch does not name is the strict
 * reading, never the shipped default: no `agy` is Ask, no reviewer is `user`.
 */
export function parseAgentPermissions(v: unknown): AgentPermissions | null {
  const o = record(v);
  const claude = record(o?.['claude']);
  const codex = record(o?.['codex']);
  if (!o || !claude || !codex) return null;
  if (Object.keys(o).some((k) => k !== 'claude' && k !== 'codex' && k !== 'agy' && k !== 'grok')) return null;
  if (Object.keys(claude).some((k) => k !== 'permissionMode')) return null;
  // agy is optional (absent: Ask, the strict reading); named, it holds exactly a level Preferences offers.
  let agy: AgentPermissions['agy'] = { agyLevel: AGY_FALLBACK_LEVEL };
  if ('agy' in o) {
    const a = record(o['agy']);
    if (!a || Object.keys(a).some((k) => k !== 'agyLevel') || !isAgyDefaultLevel(a['agyLevel'])) return null;
    agy = { agyLevel: a['agyLevel'] };
  }
  // grok is optional too (absent: Ask); named, it holds exactly a level grok is offered.
  let grok: Pick<AgentPermissions, 'grok'> = {};
  if ('grok' in o) {
    const g = record(o['grok']);
    if (!g || Object.keys(g).some((k) => k !== 'grokLevel') || !isGrokLevel(g['grokLevel'])) return null;
    grok = { grok: { grokLevel: g['grokLevel'] } };
  }
  if (Object.keys(codex).some((k) => k !== 'approvalPolicy' && k !== 'sandbox' && k !== 'approvalsReviewer')) return null;
  const { permissionMode } = claude;
  const { approvalPolicy, sandbox, approvalsReviewer } = codex;
  if (!isClaudePermissionMode(permissionMode) || !isCodexApprovalPolicy(approvalPolicy) || !isCodexSandbox(sandbox)) return null;
  // Named but not a reviewer (the legacy alias included: Preferences never writes it) is refused.
  if (approvalsReviewer !== undefined && !isCodexReviewer(approvalsReviewer)) return null;
  return { claude: { permissionMode }, codex: { approvalPolicy, sandbox, ...reviewerField(approvalsReviewer) }, agy, ...grok };
}

/**
 * A stored value made whole (the persisted-data rule, docs/DESIGN.md "Agent permission defaults (persisted data)"):
 * each field that is stored and valid is kept exactly; everything else reads as Ask ({@link ASK_PERMISSIONS}). That
 * covers a field, a harness or the whole key that is NOT stored, a value of the wrong shape (a string, `null`) and
 * an unknown value (a newer build's mode). Never the shipped default: an older build's settings save drops this key
 * (or the harnesses it does not know) from the file, and a profile must not start sessions at Auto because of that.
 * The shipped Auto is in force only where it was written into the file.
 *
 * In a stored Codex value an absent or invalid reviewer means `user`; it is never filled in from Auto-review.
 */
export function normalizeAgentPermissions(v: unknown): AgentPermissions {
  const o = record(v);
  const claude = record(o?.['claude']);
  const codex = record(o?.['codex']);
  const agy = record(o?.['agy']);
  const grok = record(o?.['grok']);
  const ask = ASK_PERMISSIONS;
  return {
    claude: { permissionMode: isClaudePermissionMode(claude?.['permissionMode']) ? claude['permissionMode'] : ask.claude.permissionMode },
    codex: {
      approvalPolicy: isCodexApprovalPolicy(codex?.['approvalPolicy']) ? codex['approvalPolicy'] : ask.codex.approvalPolicy,
      sandbox: isCodexSandbox(codex?.['sandbox']) ? codex['sandbox'] : ask.codex.sandbox,
      ...reviewerField(codex?.['approvalsReviewer']),
    },
    agy: { agyLevel: isAgyDefaultLevel(agy?.['agyLevel']) ? agy['agyLevel'] : ask.agy.agyLevel },
    // Kept only when stored and valid; absent reads Ask where it is used ({@link startPermissionsFor}).
    ...(isGrokLevel(grok?.['grokLevel']) ? { grok: { grokLevel: grok['grokLevel'] } } : {}),
  };
}

/** Which harnesses of a stored value {@link convertOldPermissionDefaults} converted. */
export type ConvertedHarness = 'claude' | 'codex' | 'agy';

/**
 * The one-time conversion of a profile that stored the EARLIER shipped default (Ask) to the present one (Auto), per
 * harness, on the value AS STORED (not normalized): Claude `default` becomes `auto`; Codex `on-request` +
 * `workspace-write` with the user answering (no reviewer, or `user`) gains `auto_review`; agy `default` becomes
 * `auto`. Any other stored value (Plan, Accept edits, Don't ask, Read Only, Full Access, a custom pair, a reviewer
 * that is not `user`, ...) is kept exactly, and a harness with nothing stored is not converted (it reads as Ask).
 * Returns null when nothing converts. Run once per profile by `electron/main/agent/permissionDefaultsMigration.ts`.
 */
export function convertOldPermissionDefaults(stored: unknown): { permissions: AgentPermissions; converted: ConvertedHarness[] } | null {
  const o = record(stored);
  const claude = record(o?.['claude']);
  const codex = record(o?.['codex']);
  const agy = record(o?.['agy']);
  const old = ASK_PERMISSIONS;
  const next = DEFAULT_AGENT_PERMISSIONS;
  const permissions = normalizeAgentPermissions(stored);
  const converted: ConvertedHarness[] = [];
  if (claude?.['permissionMode'] === old.claude.permissionMode) {
    permissions.claude = { ...next.claude };
    converted.push('claude');
  }
  const reviewer = codex?.['approvalsReviewer'];
  if (
    codex?.['approvalPolicy'] === old.codex.approvalPolicy &&
    codex['sandbox'] === old.codex.sandbox &&
    (reviewer === undefined || reviewer === DEFAULT_CODEX_REVIEWER)
  ) {
    permissions.codex = { ...next.codex };
    converted.push('codex');
  }
  if (agy?.['agyLevel'] === old.agy.agyLevel) {
    permissions.agy = { ...next.agy };
    converted.push('agy');
  }
  return converted.length > 0 ? { permissions, converted } : null;
}

/**
 * The one-time notice of {@link convertOldPermissionDefaults} having changed a profile's stored default, as main hands
 * it to the window (`electron/main/agent/permissionDefaultsNotice.ts`).
 */
export interface PermissionDefaultsNotice {
  /** The harnesses whose stored Ask default became Auto. */
  converted: ConvertedHarness[];
  /** The file name of the copy of the settings file as it was, or null when none is recorded. */
  backup: string | null;
  /** The folder the settings file and that copy are in. */
  folder: string;
}

/** The start values for one harness from a whole {@link AgentPermissions}. */
export function startPermissionsFor(harness: HarnessId, p: AgentPermissions): StartPermissions {
  switch (harness) {
    case 'claude':
      return { permissionMode: p.claude.permissionMode };
    case 'codex':
      // The reviewer only when the default names one: absent, the adapter starts with `user`.
      return { ...p.codex };
    case 'pi':
      // Pi has no Preferences default: a new session starts with the user's configured tools.
      return { toolAccess: DEFAULT_PI_TOOL_ACCESS };
    case 'agy':
      // Only a NEW session's level (decision Q2); a restore, a restart and a reattach read the session's record.
      return { agyLevel: p.agy.agyLevel };
    case 'grok':
      // Ask unless a stored value names another offered level (none exists yet). A grok terminal pane takes no level
      // from the cockpit: only the native session reads this.
      return { grokLevel: p.grok?.grokLevel ?? GROK_FALLBACK_LEVEL };
    default:
      return unknownHarness(harness);
  }
}

/** Whether any start value is dangerous. */
export function hasDangerous(p: StartPermissions): boolean {
  return Object.values(p).some((v) => typeof v === 'string' && isDangerousPermission(v));
}

/** Each field of a Preferences default with whether its value is dangerous (agy's levels by their own rule). */
function defaultFields(p: AgentPermissions): Array<{ value: string; dangerous: boolean }> {
  return [
    ...[p.claude.permissionMode, p.codex.approvalPolicy, p.codex.sandbox, codexDefaultReviewer(p)].map((value) => ({
      value,
      dangerous: isDangerousPermission(value),
    })),
    { value: p.agy.agyLevel, dangerous: agyLevelDangerous(p.agy.agyLevel) },
  ];
}

/**
 * Every dangerous value a Preferences default holds. `settings:set` refuses a patch that holds any (the shipped
 * Auto-review included): the only writer of a dangerous default is `agent:set-permission-defaults`.
 */
export function dangerousDefaults(p: AgentPermissions): string[] {
  return defaultFields(p)
    .filter((f) => f.dangerous)
    .map((f) => f.value);
}

/**
 * The dangerous values in `next` that `current` does not already hold: each needs a confirm. `current` is what is in
 * force, so the shipped default's Auto-review needs none on a profile that never changed it, and needs one again
 * (a Reset to the default included) once the user moved off it.
 */
export function newlyDangerous(next: AgentPermissions, current: AgentPermissions): string[] {
  const now = defaultFields(current);
  return defaultFields(next)
    .filter((f, i) => f.dangerous && f.value !== now[i]!.value)
    .map((f) => f.value);
}
