/**
 * Preferences: the permission mode each harness's agent sessions start with. A pane can change it
 * for its running session only (docs/design/agent-pane-controls.md "Permission modes"). The shipped
 * default is Auto on every harness (Claude Auto, Codex Auto-review, Antigravity Auto; Pi has no
 * approval step and no default to choose, which its own line says). A dangerous value (no approval or
 * no sandbox) the user moves TO is saved only after an explicit confirm here, a Reset to the shipped
 * default included; the shipped default itself, on a profile that never changed it, is in force with
 * no confirm (nothing was chosen). Main still refuses a session in a directory the user has not approved.
 *
 * Codex is one picker of all its presets, as in the pane, Auto-review included (dangerous: its
 * subagent answers approval requests, nobody asks the user, so choosing it needs the confirm). A preset
 * writes the approval policy and sandbox, and the reviewer only when it is not `user` (absent means
 * `user`, so a stored Ask for approval is the pair alone). Stored values that are no preset
 * (all three compared) show as `Custom (...)` and are kept until another preset is chosen.
 */
import { useEffect, useState } from 'react';
import { AGY_LEVEL_LABELS, agyLevelDangerous, type AgyLevel } from '@shared/agent/agy';
import {
  AGY_DEFAULT_CHOICES,
  AGY_PREFERENCE_DESCRIPTIONS,
  ASK_PERMISSIONS,
  CLAUDE_PERMISSION_MODES,
  CODEX_PRESETS,
  codexCustomLabel,
  codexDefaultReviewer,
  codexPermissionsDangerous,
  DEFAULT_AGENT_PERMISSIONS,
  DEFAULT_CODEX_REVIEWER,
  isDangerousPermission,
  newlyDangerous,
  PERMISSION_DESCRIPTIONS,
  PERMISSION_LABELS,
  type AgentPermissions,
} from '@shared/agent/permissions';
import { cn } from '../ui';

type Field = 'claude' | 'codex' | 'agy';

interface Option {
  id: string;
  label: string;
  description: string;
  danger: boolean;
}

/** The value of the Codex picker for a stored pair that is no preset. */
const CUSTOM = 'custom';

function codexOptions(p: AgentPermissions): { options: Option[]; current: string } {
  const options: Option[] = CODEX_PRESETS.map((x) => ({
    id: x.id,
    label: x.label,
    description: x.description,
    danger: codexPermissionsDangerous(x),
  }));
  const reviewer = codexDefaultReviewer(p);
  const match = CODEX_PRESETS.find(
    (x) => x.approvalPolicy === p.codex.approvalPolicy && x.sandbox === p.codex.sandbox && x.approvalsReviewer === reviewer,
  );
  if (match) return { options, current: match.id };
  // Kept as stored, named by its own values: never shown as a preset it is not. The default reviewer is not named.
  options.push({
    id: CUSTOM,
    label: codexCustomLabel(p.codex),
    description: `Matches no Codex preset: approvals ${p.codex.approvalPolicy}, sandbox ${p.codex.sandbox}, reviewer ${reviewer}`,
    danger: codexPermissionsDangerous(p.codex),
  });
  return { options, current: CUSTOM };
}

function fieldsOf(p: AgentPermissions): { id: Field; label: string; help: string; options: Option[]; current: string }[] {
  return [
    {
      id: 'claude',
      label: 'Claude permission mode',
      help: 'How a new Claude session handles tool approvals. Auto lets a classifier approve or deny each call; a Claude that does not have Auto starts at Ask and says so. Bypass permissions runs every tool without asking.',
      options: CLAUDE_PERMISSION_MODES.map((m) => ({
        id: m,
        label: PERMISSION_LABELS[m]!,
        description: PERMISSION_DESCRIPTIONS[m]!,
        danger: isDangerousPermission(m),
      })),
      current: p.claude.permissionMode,
    },
    {
      id: 'codex',
      label: 'Codex permissions',
      help: "Codex's preset for a new Codex session: its approval policy, sandbox and approvals reviewer together. Auto-review lets Codex's reviewer subagent answer approval requests instead of you; a codex that does not have it starts with you answering and says so. Full Access runs commands with no sandbox and no approvals.",
      ...codexOptions(p),
    },
    {
      id: 'agy',
      label: 'Antigravity permissions',
      help: "The level a new Antigravity (agy) session starts at. A restored or restarted session keeps its own, and a resumed one starts at Ask. Auto is agy's own reviewer deciding what runs without asking; a session whose agy does not offer Auto starts at Ask and says so. Skip permissions starts agy with --dangerously-skip-permissions: nothing asks. agy's own settings on the host can allow an action before the pane is asked, at any level.",
      options: AGY_DEFAULT_CHOICES.map((l) => ({
        id: l,
        label: AGY_LEVEL_LABELS[l],
        description: AGY_PREFERENCE_DESCRIPTIONS[l],
        danger: agyLevelDangerous(l),
      })),
      current: p.agy.agyLevel,
    },
  ];
}

function withValue(p: AgentPermissions, f: Field, v: string): AgentPermissions {
  if (f === 'claude') return { ...p, claude: { permissionMode: v as AgentPermissions['claude']['permissionMode'] } };
  if (f === 'agy') return (AGY_DEFAULT_CHOICES as readonly string[]).includes(v) ? { ...p, agy: { agyLevel: v as AgyLevel } } : p;
  const preset = CODEX_PRESETS.find((x) => x.id === v);
  if (!preset) return p;
  const { approvalPolicy, sandbox, approvalsReviewer } = preset;
  // The default reviewer is never written: absent means `user`.
  return { ...p, codex: { approvalPolicy, sandbox, ...(approvalsReviewer !== DEFAULT_CODEX_REVIEWER ? { approvalsReviewer } : {}) } };
}

/** What the Pi line says: Pi has no approval step, so there is no default to choose. */
export const PI_DEFAULT_LINE =
  "Pi never asks: it has no approval step and no sandbox. A new Pi session starts with Pi's configured tools; Read-only tools is a per-session choice in its pane.";

/**
 * A Reset of the row (its Reset link) that would move to a dangerous value the profile does not hold now (the shipped
 * Codex Auto-review, once the user moved off it) is asked here, in the row's own confirm, like any other change to a
 * dangerous value. Returns false when no mounted row took the request.
 */
const resetListeners = new Set<() => void>();
export function requestPermissionDefaultsReset(): boolean {
  for (const listener of resetListeners) listener();
  return resetListeners.size > 0;
}

/** The pending confirm: one dangerous option of a field, or a Reset to the shipped default. */
type Confirming = { kind: 'option'; field: Field; option: Option } | { kind: 'reset'; names: string[] };

/** The dangerous options of the shipped default that `current` does not hold, by label. */
function resetDangers(current: AgentPermissions): string[] {
  if (newlyDangerous(DEFAULT_AGENT_PERMISSIONS, current).length === 0) return [];
  const shipped = fieldsOf(DEFAULT_AGENT_PERMISSIONS);
  const now = fieldsOf(current);
  return shipped.flatMap((f, i) => {
    const option = f.options.find((o) => o.id === f.current);
    return option?.danger && f.current !== now[i]!.current ? [`${option.label}: ${option.description}`] : [];
  });
}

export function AgentPermissionDefaults({
  value,
  onChange,
}: {
  value: AgentPermissions | undefined;
  /** `confirmed`: the user confirmed the dangerous value this change makes (main checks it). */
  onChange: (next: AgentPermissions, confirmed: boolean) => void;
}): JSX.Element {
  // A value that is not there reads as Ask, as a stored one that is absent does (never the shipped Auto).
  const current = value ?? ASK_PERMISSIONS;
  const fields = fieldsOf(current);
  const [confirming, setConfirming] = useState<Confirming | null>(null);
  useEffect(() => {
    const listener = (): void => setConfirming({ kind: 'reset', names: resetDangers(current) });
    resetListeners.add(listener);
    return () => void resetListeners.delete(listener);
  }, [current]);
  const choose = (field: Field, v: string): void => {
    const option = fields.find((f) => f.id === field)?.options.find((o) => o.id === v);
    // The custom entry stands for what is stored: choosing it changes nothing.
    if (!option || (field === 'codex' && v === CUSTOM)) return setConfirming(null);
    // The value in force needs no confirm again (the shipped default on a profile that never changed it).
    if (option.danger && v !== fields.find((f) => f.id === field)?.current) return setConfirming({ kind: 'option', field, option });
    setConfirming(null);
    onChange(withValue(current, field, v), false);
  };
  const confirmLabel = confirming?.kind === 'option' ? confirming.option.label : 'the defaults';
  return (
    <div className="flex flex-col gap-1.5" data-agent-permission-defaults>
      {fields.map((f) => {
        const selected = f.options.find((o) => o.id === f.current);
        return (
          <label key={f.id} className="flex items-center justify-between gap-3 text-[13px]" title={f.help}>
            <span className="text-fg">{f.label}</span>
            <span className="flex items-center gap-1">
              {selected?.danger ? (
                <span className="rounded border border-warn/60 px-1 text-[10px] leading-4 text-warn" aria-hidden>
                  ! unsafe
                </span>
              ) : null}
              <select
                aria-label={f.label}
                className={cn(
                  'h-[28px] rounded border border-control-edge bg-panel px-2 text-[13px] text-fg outline-none',
                  'hover:border-accent focus-ring',
                )}
                value={f.current}
                onChange={(e) => choose(f.id, e.target.value)}
              >
                {f.options.map((o) => (
                  <option key={o.id} value={o.id} title={o.description}>
                    {o.label}
                    {o.danger ? ' (unsafe)' : ''}
                  </option>
                ))}
              </select>
            </span>
          </label>
        );
      })}
      <p className="text-[12px] text-dim" data-pi-permission-default>
        <span className="text-fg">Pi</span>: {PI_DEFAULT_LINE}
      </p>
      {confirming ? (
        <div
          role="alertdialog"
          aria-label={confirming.kind === 'option' ? `Confirm default ${confirming.option.label}` : 'Confirm the reset to the defaults'}
          className="flex flex-wrap items-center gap-2 rounded border border-warn/50 bg-warn/10 px-2.5 py-1.5 text-xs text-warn"
        >
          <span className="min-w-0 flex-1 break-words">
            {confirming.kind === 'option'
              ? `New sessions would start with ${confirming.option.label}: ${confirming.option.description}.`
              : `The defaults start new sessions with ${confirming.names.join('; ')}.`}{' '}
            Only in directories you approved for the agent.
          </span>
          <button
            type="button"
            className="rounded border border-warn/60 px-2 py-0.5 hover:bg-warn/20"
            onClick={() => {
              if (confirming.kind === 'option') onChange(withValue(current, confirming.field, confirming.option.id), true);
              else onChange(DEFAULT_AGENT_PERMISSIONS, true);
              setConfirming(null);
            }}
          >
            Confirm {confirmLabel}
          </button>
          <button type="button" className="rounded border border-edge px-2 py-0.5 text-dim hover:text-fg" onClick={() => setConfirming(null)}>
            Cancel
          </button>
        </div>
      ) : null}
    </div>
  );
}
