/**
 * A typed `/model` where the session reports `capabilities.modelCommand` (Pi): the pane runs it through the model
 * picker instead of sending it as a message (docs/design/agent-pane-controls.md, rule 1: a setting is a control).
 * `/model` alone says which model is in use; `/model <name>` picks a listed model by its picker id (`provider/id`),
 * its id alone or its label, compared without case. Anywhere else (Claude, Codex, an older host) the text is sent as
 * it always was. Pure.
 */
import type { AgentModel, HarnessCapabilities } from '@shared/agent/types';

export type ModelCommand =
  /** `/model` alone: say what is in use. */
  | { kind: 'show'; text: string }
  /** `/model <name>` naming the model already in use: nothing to send. */
  | { kind: 'same'; text: string }
  /** `/model <name>` naming another listed model: send its id. */
  | { kind: 'set'; id: string; label: string }
  /** `/model <name>` naming no listed model, or several: refused, the text kept in the message box. */
  | { kind: 'refused'; text: string };

const labelOf = (models: readonly AgentModel[], id: string): string => models.find((m) => m.id === id)?.label ?? id;

/** Which listed models `name` names: the exact id first, then the id, the id without its provider, or the label. */
function matching(models: readonly AgentModel[], name: string): AgentModel[] {
  const exact = models.filter((m) => m.id === name);
  if (exact.length > 0) return exact;
  const n = name.toLowerCase();
  const byId = models.filter((m) => m.id.toLowerCase() === n);
  if (byId.length > 0) return byId;
  return models.filter((m) => m.id.slice(m.id.indexOf('/') + 1).toLowerCase() === n || m.label.toLowerCase() === n);
}

/** What a typed `/model` asks, or null when the text is a message (or the session runs `/model` itself). */
export function parseModelCommand(
  text: string,
  caps: Partial<HarnessCapabilities> | null | undefined,
  models: readonly AgentModel[],
  current: string | null,
  harness: string,
): ModelCommand | null {
  if (caps?.modelCommand !== true) return null;
  const m = /^\/model(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!m) return null;
  const name = (m[1] ?? '').trim();
  if (!name) {
    const using = current ? `${harness} is using ${labelOf(models, current)} (${current}).` : `${harness} has not reported its model.`;
    const how = models.length > 0 ? ' Choose another in the model picker, or type /model <provider/model>.' : ' It lists no other model to switch to.';
    return { kind: 'show', text: `${using}${how}` };
  }
  const found = matching(models, name);
  if (found.length === 0) {
    return {
      kind: 'refused',
      text:
        models.length > 0
          ? `${harness} lists no model named "${name}": choose one in the model picker.`
          : `${harness} lists no model to switch to.`,
    };
  }
  if (found.length > 1) {
    return { kind: 'refused', text: `"${name}" names several models (${found.map((f) => f.id).join(', ')}): type /model <provider/model>.` };
  }
  const pick = found[0]!;
  if (pick.id === current) return { kind: 'same', text: `${harness} is already using ${pick.label}.` };
  return { kind: 'set', id: pick.id, label: pick.label };
}
