/**
 * What a new agent session may be started with besides its harness, host and folder (the New agent dialog;
 * docs/design/agent-pane-controls.md "Start options"): an approval, a model and an effort. One definition, read by
 * the dialog (what to offer and what the default is) and by main (what to accept).
 *
 * - **Approval** is one of the harness's own choices ({@link approvalChoicesFor}): Claude's permission modes, Codex's
 *   presets, agy's levels. Pi has no approval step, so it has none. The default is the per-harness Preferences default
 *   ({@link defaultApprovalOf}); a start of a NEW session that names no approval uses it, exactly as before the dialog
 *   existed. A Claude or Codex RESUME that names none starts at the level main recorded for that harness session
 *   ({@link resumePermissionsOf}; the Preferences default when main has no record of it). Main writes the approval
 *   the session starts with as its permission record.
 * - **Model and effort** are the harness's own unless named. A specific one is offered only where a session of that
 *   harness on that host reported its list in this run of the app ({@link AgentStartChoices}); otherwise it is picked
 *   in the pane after the start. Both apply to the started session only: nothing is stored, and nothing is written
 *   to a harness's own configuration.
 */
import { AGY_FALLBACK_LEVEL, AGY_LEVEL_LABELS, agyLevelDangerous } from './agy';
import {
  AGY_DEFAULT_CHOICES,
  AGY_PREFERENCE_DESCRIPTIONS,
  CLAUDE_PERMISSION_MODES,
  CODEX_PRESETS,
  DEFAULT_CODEX_REVIEWER,
  PERMISSION_DESCRIPTIONS,
  PERMISSION_LABELS,
  ASK_PERMISSIONS,
  codexChoiceOf,
  codexCustomLabel,
  codexPermissionsDangerous,
  codexPermissionsLabel,
  isAgyDefaultLevel,
  isClaudePermissionMode,
  isDangerousPermission,
  startPermissionsFor,
  type AgentPermissions,
  type CodexPermissions,
  type StartPermissions,
} from './permissions';
import { THINKING_SETTING, unknownHarness, type HarnessId } from './types';
import type { AgentPanePlace } from './panes';
import type { LaunchProfileSelection } from './launchProfiles';

/**
 * The options a start may carry. Each is optional: absent means the harness's own (model, effort); an absent approval
 * means the Preferences default for a new session and the session's own recorded level for a Claude or Codex resume.
 */
export interface AgentStartOptions {
  /**
   * An id of {@link approvalChoicesFor} for the harness. On a Claude or Codex resume also the Preferences default's
   * own id, named: the user chose it over the session's recorded level.
   */
  approval?: string;
  /** The user confirmed an approval that is dangerous and is not the Preferences default. */
  approvalConfirmed?: boolean;
  /** A model id the harness reported on that host in this run. */
  model?: string;
  /** An effort (or thinking level) id the harness reported on that host in this run. */
  effort?: string;
}

/**
 * Which named options a start did not apply: a model or effort the started session did not take in time (it runs
 * with the harness's own), or, for a resume that joined the session already running (`attached`), every option the
 * start named (that session keeps its own; `approval` is named only there).
 */
export type UnappliedStartOption = 'approval' | 'model' | 'effort';

/** `agent:start`: where and what to start, with the dialog's options. Every call names its project. */
export interface AgentStartRequest extends AgentStartOptions {
  projectId: string;
  /**
   * The host the session runs on (`local`, or an `agent_cockpit_hosts` id): the project folder's, or another the
   * project is connected to now. Main refuses a host it does not list or the project is not connected to, before
   * consent is read and before anything starts. Absent (a caller that has no host to name): the project folder's.
   */
  hostId?: string;
  /** The folder on that host; main resolves it and checks the approval for the real path. */
  cwd: string;
  harness: HarnessId;
  resume?: string;
  title?: string;
  launchProfile?: LaunchProfileSelection;
  /** Replace a recorded ordinary mux pane in its original launch environment. */
  replaceAgentId?: string;
  /** Local mux only: a split of this daemon pane instead of a new window. */
  place?: AgentPanePlace;
}

export interface AgentStartResult {
  agentId: string;
  /** Named options the started session did not take (absent when all were applied). */
  unapplied?: UnappliedStartOption[];
  /** The resume joined the session that already runs the conversation: nothing was started (absent otherwise). */
  attached?: true;
}

export interface ApprovalChoice {
  id: string;
  label: string;
  description: string;
  /** Runs tools with no approval by the user or with no sandbox: needs an explicit confirm unless it is the default. */
  dangerous: boolean;
}

/** What a harness reported it offers on a host in this run of the app; empty lists until a session reported them. */
export interface AgentStartChoices {
  models: Array<{ id: string; label: string }>;
  efforts: Array<{ id: string; label: string }>;
}

export const NO_START_CHOICES: AgentStartChoices = Object.freeze({ models: [], efforts: [] }) as AgentStartChoices;

/** The session setting a harness's effort is: `effort`, or the thinking level of Pi and agy. */
export function effortSettingOf(harness: HarnessId): string {
  switch (harness) {
    case 'claude':
    case 'codex':
    case 'grok':
      return 'effort';
    case 'pi':
    case 'agy':
      return THINKING_SETTING;
    default:
      return unknownHarness(harness);
  }
}

/** The approvals a NEW session of `harness` may be started with, in the order its own picker shows them. Pi: none. */
export function approvalChoicesFor(harness: HarnessId): ApprovalChoice[] {
  switch (harness) {
    case 'claude':
      return CLAUDE_PERMISSION_MODES.map((id) => ({
        id,
        label: PERMISSION_LABELS[id] ?? id,
        description: PERMISSION_DESCRIPTIONS[id] ?? '',
        dangerous: isDangerousPermission(id),
      }));
    case 'codex':
      return CODEX_PRESETS.map((p) => ({ id: p.id, label: p.label, description: p.description, dangerous: codexPermissionsDangerous(p) }));
    case 'agy':
      return AGY_DEFAULT_CHOICES.map((id) => ({
        id,
        label: AGY_LEVEL_LABELS[id],
        description: AGY_PREFERENCE_DESCRIPTIONS[id],
        dangerous: agyLevelDangerous(id),
      }));
    case 'pi':
    case 'grok':
      return [];
    default:
      return unknownHarness(harness);
  }
}

/** The approval id start values stand for; null for Pi (no approval step). A Codex value that is no preset is a `custom:` id. */
export function approvalIdOf(harness: HarnessId, p: StartPermissions): string | null {
  switch (harness) {
    case 'claude':
      return p.permissionMode ?? null;
    case 'codex':
      return p.approvalPolicy && p.sandbox
        ? codexChoiceOf({ approvalPolicy: p.approvalPolicy, sandbox: p.sandbox, approvalsReviewer: p.approvalsReviewer ?? DEFAULT_CODEX_REVIEWER })
        : null;
    case 'agy':
      return p.agyLevel ?? null;
    case 'pi':
    case 'grok':
      return null;
    default:
      return unknownHarness(harness);
  }
}

/** The approval a new session of `harness` starts with when none is named: the Preferences default. Null for Pi. */
export function defaultApprovalOf(harness: HarnessId, defaults: AgentPermissions): string | null {
  return approvalIdOf(harness, startPermissionsFor(harness, defaults));
}

/**
 * How the Preferences default reads in the dialog: the choice it is, else (a stored Codex pair that is no preset)
 * its own "Custom (...)" label. Null for Pi.
 */
export function defaultApprovalLabel(harness: HarnessId, defaults: AgentPermissions): string | null {
  const id = defaultApprovalOf(harness, defaults);
  if (id === null) return null;
  const choice = approvalChoicesFor(harness).find((c) => c.id === id);
  if (choice) return choice.label;
  return harness === 'codex' ? codexCustomLabel(defaults.codex) : id;
}

/**
 * The start values an approval id stands for, or null when `harness` does not offer it (Pi offers none; a Codex
 * `custom:` id is never offered, only kept as a stored default).
 */
export function startPermissionsOfApproval(harness: HarnessId, id: string): StartPermissions | null {
  switch (harness) {
    case 'claude':
      return isClaudePermissionMode(id) ? { permissionMode: id } : null;
    case 'codex': {
      const preset = CODEX_PRESETS.find((p) => p.id === id);
      if (!preset) return null;
      return {
        approvalPolicy: preset.approvalPolicy,
        sandbox: preset.sandbox,
        // As a stored default carries it: only a reviewer that is not the user.
        ...(preset.approvalsReviewer !== DEFAULT_CODEX_REVIEWER ? { approvalsReviewer: preset.approvalsReviewer } : {}),
      };
    }
    case 'agy':
      return isAgyDefaultLevel(id) ? { agyLevel: id } : null;
    case 'pi':
    case 'grok':
      return null;
    default:
      return unknownHarness(harness);
  }
}

/**
 * Whether a resume of an earlier session of `harness` that names no approval starts at the level main recorded for
 * that session: Claude and Codex. An agy resume is always Ask ({@link AGY_RESUME_APPROVAL}); Pi has no approval step.
 */
export function resumeKeepsApproval(harness: HarnessId): harness is 'claude' | 'codex' {
  return harness === 'claude' || harness === 'codex';
}

/** A Codex start value's three values, an absent reviewer read as the user. */
const codexValuesOf = (p: StartPermissions): CodexPermissions => ({
  approvalPolicy: p.approvalPolicy ?? ASK_PERMISSIONS.codex.approvalPolicy,
  sandbox: p.sandbox ?? ASK_PERMISSIONS.codex.sandbox,
  approvalsReviewer: p.approvalsReviewer ?? DEFAULT_CODEX_REVIEWER,
});

/** How start values read to a person: the choice's label, a Codex value that is no preset as `Custom (...)`. */
function approvalLabelOf(harness: 'claude' | 'codex', p: StartPermissions): string {
  if (harness === 'claude') return PERMISSION_LABELS[p.permissionMode ?? ''] ?? p.permissionMode ?? '';
  return codexPermissionsLabel(codexValuesOf(p));
}

/**
 * What a Claude or Codex RESUME under a new agent id starts with when the start names no approval and main has a
 * record of the values that harness session last ran with (`recorded`): those values, and never the Preferences
 * default in their place.
 *
 * A dangerous level is never restored silently (the owner's decision): the resume has no confirm of its own, so a
 * recorded level that runs tools with no approval by the user or with no sandbox is kept only when it IS the
 * Preferences default now (what the resume would have started with anyway, and what a new session starts with
 * unconfirmed). Otherwise each dangerous value is replaced by Ask's ({@link ASK_PERMISSIONS}) and every other value
 * is kept, so the result is never dangerous and never looser than the record in any value (a recorded read-only
 * sandbox stays read-only). `withheld` then names the recorded level and the one started with, for the pane's notice:
 * the user chooses the level again there, where the pick is the confirm.
 *
 * Null when `recorded` holds no values of `harness` (the caller treats that as a record it cannot read).
 */
export function resumePermissionsOf(
  harness: 'claude' | 'codex',
  recorded: StartPermissions,
  defaults: AgentPermissions,
): { permissions: StartPermissions; withheld: { was: string; now: string } | null } | null {
  let kept: StartPermissions;
  let safe: StartPermissions;
  if (harness === 'claude') {
    const mode = recorded.permissionMode;
    if (!isClaudePermissionMode(mode)) return null;
    kept = { permissionMode: mode };
    safe = { permissionMode: isDangerousPermission(mode) ? ASK_PERMISSIONS.claude.permissionMode : mode };
  } else {
    if (recorded.approvalPolicy === undefined || recorded.sandbox === undefined) return null;
    const was = codexValuesOf(recorded);
    const ask = codexValuesOf(ASK_PERMISSIONS.codex);
    kept = { ...was };
    safe = {
      approvalPolicy: isDangerousPermission(was.approvalPolicy) ? ask.approvalPolicy : was.approvalPolicy,
      sandbox: isDangerousPermission(was.sandbox) ? ask.sandbox : was.sandbox,
      approvalsReviewer: isDangerousPermission(was.approvalsReviewer) ? ask.approvalsReviewer : was.approvalsReviewer,
    };
  }
  const dangerous = JSON.stringify(kept) !== JSON.stringify(safe);
  if (!dangerous || approvalIdOf(harness, kept) === defaultApprovalOf(harness, defaults)) return { permissions: kept, withheld: null };
  return { permissions: safe, withheld: { was: approvalLabelOf(harness, kept), now: approvalLabelOf(harness, safe) } };
}

/** The one approval an agy RESUME under a new agent id may start with: Ask, whatever the Preferences default is. */
export const AGY_RESUME_APPROVAL: string = AGY_FALLBACK_LEVEL;

export type StartApprovalCheck =
  | { ok: true; permissions: StartPermissions | null }
  | { ok: false; reason: 'not-offered' | 'confirm-required'; message: string };

/**
 * Main's check of a start's approval (before anything spawns). `permissions: null` means "none named": the manager
 * reads the start values exactly as a start without options does (a new session: the Preferences default; a Claude
 * or Codex resume: the session's own recorded level, see {@link resumePermissionsOf}). Refused: an approval the
 * harness does not offer (any for Pi), anything but Ask for an agy resume, and a dangerous approval that is not the
 * Preferences default unless the user confirmed it.
 *
 * A Claude or Codex RESUME that names the Preferences default gets it as explicit values (never `null`): there the
 * user chose the default over what the session had, so the record must not take its place. It needs no confirm, as
 * the default never does, and a stored Codex default that is no preset is accepted by its own id.
 */
export function checkStartApproval(
  harness: HarnessId,
  options: Pick<AgentStartOptions, 'approval' | 'approvalConfirmed'>,
  defaults: AgentPermissions,
  resume: boolean,
): StartApprovalCheck {
  const id = options.approval;
  if (id === undefined) return { ok: true, permissions: null };
  if (resume && resumeKeepsApproval(harness) && id === defaultApprovalOf(harness, defaults)) {
    return { ok: true, permissions: startPermissionsFor(harness, defaults) };
  }
  const choice = approvalChoicesFor(harness).find((c) => c.id === id);
  const permissions = choice ? startPermissionsOfApproval(harness, id) : null;
  if (!choice || !permissions) {
    return {
      ok: false,
      reason: 'not-offered',
      message: harness === 'pi' ? 'Pi has no approval step: a Pi session takes no approval.' : 'That approval is not one this agent offers.',
    };
  }
  if (harness === 'agy' && resume) {
    if (id !== AGY_RESUME_APPROVAL) {
      return { ok: false, reason: 'not-offered', message: 'An earlier Antigravity session is resumed at Ask; change it in the pane afterwards.' };
    }
    return { ok: true, permissions: null };
  }
  if (id === defaultApprovalOf(harness, defaults)) return { ok: true, permissions: null };
  if (choice.dangerous && options.approvalConfirmed !== true) {
    return { ok: false, reason: 'confirm-required', message: `${choice.label} needs an explicit confirmation.` };
  }
  return { ok: true, permissions };
}

/** Why a named model or effort cannot be started with, or null when it is one the harness reported. */
export function startChoiceRefusal(
  choices: AgentStartChoices,
  options: Pick<AgentStartOptions, 'model' | 'effort'>,
): string | null {
  if (options.model !== undefined && !choices.models.some((m) => m.id === options.model)) {
    return 'That model is not one this agent has reported on this host. Start with the default and pick it in the pane.';
  }
  if (options.effort !== undefined && !choices.efforts.some((e) => e.id === options.effort)) {
    return 'That effort is not one this agent has reported on this host. Start with the default and pick it in the pane.';
  }
  return null;
}
