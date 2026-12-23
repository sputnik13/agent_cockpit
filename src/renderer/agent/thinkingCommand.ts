/**
 * A typed `/thinking` where the session reports `capabilities.thinkingCommand` (Pi): the pane runs it through the
 * thinking picker (the `thinking` setting) instead of sending it as a message (docs/design/agent-pane-controls.md,
 * rule 1: a setting is a control). `/thinking` alone says which level is in use and which the model offers;
 * `/thinking <level>` picks a level the picker offers, by its id or its label, compared without case. Anywhere else
 * (Claude, Codex, an older host) the text is sent as it always was. Pure.
 */
import { THINKING_SETTING, type AgentSetting, type HarnessCapabilities } from '@shared/agent/types';

export type ThinkingCommand =
  /** `/thinking` alone: say what is in use. */
  | { kind: 'show'; text: string }
  /** `/thinking <level>` naming the level already in use: nothing to send. */
  | { kind: 'same'; text: string }
  /** `/thinking <level>` naming another offered level: send its id. */
  | { kind: 'set'; id: string; label: string }
  /** `/thinking <level>` naming no offered level, or a model without levels: refused, the text kept in the message box. */
  | { kind: 'refused'; text: string };

/** What a typed `/thinking` asks, or null when the text is a message (or the session runs `/thinking` itself). */
export function parseThinkingCommand(
  text: string,
  caps: Partial<HarnessCapabilities> | null | undefined,
  settings: readonly AgentSetting[],
  harness: string,
): ThinkingCommand | null {
  if (caps?.thinkingCommand !== true) return null;
  const m = /^\/thinking(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!m) return null;
  const level = (m[1] ?? '').trim();
  const setting = settings.find((s) => s.id === THINKING_SETTING);
  if (!setting) {
    const none = `The model ${harness} is using has no thinking levels to choose from.`;
    return level ? { kind: 'refused', text: none } : { kind: 'show', text: none };
  }
  const offered = setting.choices.map((c) => c.id).join(', ');
  const current = setting.choices.find((c) => c.id === setting.current);
  if (!level) {
    return {
      kind: 'show',
      text: `${harness} thinks at ${current?.label ?? setting.current}. This model offers ${offered}: choose one in the Thinking picker, or type /thinking <level>.`,
    };
  }
  const n = level.toLowerCase();
  const pick = setting.choices.find((c) => c.id.toLowerCase() === n || c.label.toLowerCase() === n);
  if (!pick) return { kind: 'refused', text: `${harness} offers no thinking level "${level}" for this model: choose one of ${offered}.` };
  if (pick.id === setting.current) return { kind: 'same', text: `${harness} already thinks at ${pick.label}.` };
  return { kind: 'set', id: pick.id, label: pick.label };
}
