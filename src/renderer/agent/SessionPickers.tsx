/**
 * The composer's session pickers (model, effort, speed, permissions, Pi's tools): a quiet button naming the
 * setting and its value, opening the shared menu with one line of description per choice and a note that the
 * choice applies to this session only (docs/design/ui-ux-revamp.md, "Native agent pane"). They stay controls
 * for the running session and write nothing to the harness's own configuration
 * (docs/design/agent-pane-controls.md). A choice that runs tools without approval or without a sandbox is set
 * apart at the end of the menu, in the danger tone; picking it is its confirmation (the user's decision recorded
 * in agent-pane-controls.md, "The selection is the confirm"), and main still refuses it without that mark.
 */
import type { AgentModel, AgentSetting } from '@shared/agent/types';
import { PERMISSION_SETTING } from '@shared/agent/permissions';
import { restartBlockedText, settingChangeRestarts, type RestartBlocker } from '@shared/agent/restartGate';
import { forwardRef, type ButtonHTMLAttributes } from 'react';
import { cn, DropdownMenu, type MenuEntry } from '../ui';
import { ChevronIcon, ShieldIcon } from '../ui/icons';

/** Settings whose default for new sessions is chosen in Preferences (Pi's tools have none: Pi never asks). */
const PREFERENCES_DEFAULT: readonly string[] = [PERMISSION_SETTING.claude, PERMISSION_SETTING.codex, PERMISSION_SETTING.agy];

/** Settings shown by their value behind a shield rather than by name. */
const PERMISSION_IDS: readonly string[] = Object.values(PERMISSION_SETTING);

const PICK =
  'inline-flex h-[22px] min-w-0 max-w-[14rem] shrink items-center gap-1 rounded border border-transparent px-1.5 ' +
  'text-[length:calc(var(--mono-size)*0.85)] text-dim outline-none hover:border-edge-strong hover:bg-elev hover:text-fg ' +
  'focus-ring data-[state=open]:border-edge-strong data-[state=open]:bg-elev data-[state=open]:text-fg';

/**
 * The words a dangerous choice carries in its description, so the warning is read out and seen, not carried by
 * colour and placement alone.
 */
export const DANGER_DESCRIPTION = 'Unsafe: runs tools without your approval or without a sandbox.';

/** The line every picker ends with: what the choice changes, and what it does not. */
export function sessionOnlyNote(harness: string, settingId?: string): string {
  const base = `Applies to this session only. ${harness}'s own settings are not changed.`;
  return settingId !== undefined && PREFERENCES_DEFAULT.includes(settingId)
    ? `${base} New sessions start with the default in Preferences.`
    : base;
}

/**
 * A setting's menu: a heading, the ordinary choices, then (set apart) the dangerous ones, then the notes. The
 * current choice is checked. A dangerous pick is reported as confirmed: the selection is the confirm. Picking the
 * choice already in force sends nothing (Radix fires onSelect on a checked item too, and a resent Pi level would
 * restart Pi).
 *
 * A choice that restarts the harness (agy's Skip permissions, entered or left; Pi's tools) is disabled while
 * `blocker` names something the restart would cut (a turn, a pending request, a queue, the view's own start, a
 * restore, no attached view), with main's own words as the reason: main refuses it then too (`restartGate.ts`).
 */
export function settingMenuEntries(
  setting: AgentSetting,
  harness: string,
  onPick: (value: string, confirmed: boolean) => void,
  blocker: RestartBlocker | null = null,
): MenuEntry[] {
  const item = (ch: AgentSetting['choices'][number]): MenuEntry => {
    const danger = ch.tone === 'danger';
    const description = danger ? (ch.description ? `${DANGER_DESCRIPTION} ${ch.description}` : DANGER_DESCRIPTION) : ch.description;
    const blocked = blocker !== null && settingChangeRestarts(setting.id, setting.current, ch.id);
    return {
      label: ch.label,
      checked: ch.id === setting.current,
      ...(description ? { description } : {}),
      ...(danger ? { danger: true } : {}),
      ...(blocked ? { disabled: true, title: restartBlockedText(setting.id, setting.current, ch.id, blocker) } : {}),
      onSelect: () => {
        if (ch.id !== setting.current && !blocked) onPick(ch.id, danger);
      },
    };
  };
  const safe = setting.choices.filter((c) => c.tone !== 'danger');
  const danger = setting.choices.filter((c) => c.tone === 'danger');
  return [
    { type: 'label', label: `${setting.label} for this session` },
    ...safe.map(item),
    ...(danger.length > 0 ? [{ type: 'separator' } as const, ...danger.map(item)] : []),
    { type: 'separator' },
    ...(setting.note ? [{ type: 'note', text: /[.!?]$/.test(setting.note) ? setting.note : `${setting.note}.` } as const] : []),
    { type: 'note', text: sessionOnlyNote(harness, setting.id) },
  ];
}

/** The model menu: the models the harness lists, the one in use checked. Picking that one again sends nothing. */
export function modelMenuEntries(models: AgentModel[], current: string | null, harness: string, onPick: (id: string) => void): MenuEntry[] {
  return [
    { type: 'label', label: 'Model for this session' },
    ...models.map(
      (m): MenuEntry => ({
        label: m.label,
        checked: m.id === current,
        ...(m.description ? { description: m.description } : {}),
        onSelect: () => {
          if (m.id !== current) onPick(m.id);
        },
      }),
    ),
    { type: 'separator' },
    { type: 'note', text: sessionOnlyNote(harness) },
  ];
}

/**
 * The picker's trigger. Radix's trigger (asChild) passes its handlers, ref, open state, aria-haspopup and
 * aria-expanded down through these props, so they must reach the button.
 */
const PickerButton = forwardRef<
  HTMLButtonElement,
  ButtonHTMLAttributes<HTMLButtonElement> & {
    name: string;
    value: string;
    /** Show a shield in place of the setting's name (the permission pickers). */
    shield: boolean;
  }
>(function PickerButton({ name, value, shield, className, ...rest }, ref) {
  return (
    <button ref={ref} type="button" aria-label={`${name}: ${value}`} className={cn(PICK, className)} {...rest}>
      {shield ? <ShieldIcon size={11} className="shrink-0" /> : <span className="shrink-0">{name}</span>}
      <span className="min-w-0 truncate text-fg">{value}</span>
      <ChevronIcon size={10} className="shrink-0 rotate-90" />
    </button>
  );
});

export function ModelPicker({
  models,
  current,
  harness,
  onPick,
  locked = null,
}: {
  models: AgentModel[];
  current: string | null;
  harness: string;
  onPick: (id: string) => void;
  /** Why no change can be made now (the session is being restarted), or null. */
  locked?: string | null;
}): JSX.Element {
  const value = models.find((m) => m.id === current)?.label ?? current ?? 'not reported';
  return (
    <DropdownMenu
      returnFocus
      label="Model for this session"
      items={modelMenuEntries(models, current, harness, onPick)}
      trigger={
        <PickerButton
          name="Model"
          value={value}
          shield={false}
          title={locked ?? 'Model for this session'}
          disabled={locked !== null}
          data-agent-model=""
        />
      }
    />
  );
}

export function SettingPicker({
  setting,
  harness,
  onPick,
  blocker = null,
  locked = null,
}: {
  setting: AgentSetting;
  harness: string;
  onPick: (value: string, confirmed: boolean) => void;
  /** What keeps the session from being restarted now (`restartBlocker`), or null. */
  blocker?: RestartBlocker | null;
  /** Why no change can be made now (the session is being restarted), or null. */
  locked?: string | null;
}): JSX.Element {
  const value = setting.choices.find((c) => c.id === setting.current)?.label ?? setting.current;
  const title = setting.note ? `${setting.label} for this session: ${setting.note}` : `${setting.label} for this session`;
  return (
    <DropdownMenu
      returnFocus
      label={`${setting.label} for this session`}
      items={settingMenuEntries(setting, harness, onPick, blocker)}
      trigger={
        <PickerButton
          name={setting.label}
          value={value}
          shield={PERMISSION_IDS.includes(setting.id)}
          title={locked ?? title}
          disabled={locked !== null}
          data-agent-setting={setting.id}
        />
      }
    />
  );
}
