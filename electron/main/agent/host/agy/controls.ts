/**
 * What agy's controls updates say, read for the pane (docs/proposals/_active_agy-harness.md wave A1, ranks 28, 29, 30
 * and 32): the `/` list from `available_commands_update`, the model and thinking options from `configOptions`, the
 * usage meter from `usage_update` and a prompt answer's `usage`, and the plan from an `update_steps` tool call. Pure:
 * no state, no I/O. Each reader returns null for a shape it cannot read, so the caller keeps what it had (or shows the
 * tool row as it is); nothing here throws on agy's input.
 *
 * Shapes recorded with agy 1.6.1 (docs/design/agent-harness-inventory.md "agy surfaces"):
 * - `configOptions`: `select` options with `id`, `currentValue` and `options` of `{value, name}` (`model`,
 *   `thought_level`, `mode`); ACP's schema also allows `options` as groups of `{group, name, options}`, read too.
 * - `available_commands_update.availableCommands`: `{name, description}` (no input hint seen; ACP's `input.hint` read).
 * - `usage_update`: `used`, `size`, and `_meta.antigravity.turnUsage` (input, output, cached read and write, thought
 *   and total token counts; the exact key spellings are read tolerantly, see {@link tokenCounts}).
 * - `update_steps`: a `tool_call` of kind `other` titled "Run update_steps", `rawInput.steps` of `{title, status}`.
 */
import type { AgentCommand, AgentPlanStatus } from '@shared/agent/types';
import { AGY_COMMAND_HINTS, AGY_GOAL_REFUSAL } from '@shared/agent/agy';
import { obj, plainLine, str, type AgyRecord, type AgyTool } from './mapper';

/** At most this many of agy's commands are listed (53 on the probe account). */
export const COMMANDS_MAX = 500;
/** At most this many options of one config option are offered (8 models on the probe account). */
export const CONFIG_OPTIONS_MAX = 100;
/** At most this many plan steps are shown (agy's tool takes at most 12). */
export const PLAN_STEPS_MAX = 50;

// ---- The `/` list -------------------------------------------------------------------------------------------------

/**
 * agy's commands as the `/` list: the name without its slash (the first word, at most 100 characters), agy's
 * description as one plain line, a cost or risk hint for the commands that need one, and `/goal` marked refused. An
 * entry with no readable name is skipped; the list is bounded and has no duplicate. Null: not a list.
 */
export function commandsOf(list: unknown): AgentCommand[] | null {
  if (!Array.isArray(list)) return null;
  const out: AgentCommand[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    if (out.length >= COMMANDS_MAX) break;
    const c = obj(raw);
    const name = str(c?.['name'])?.trim().replace(/^\//, '').split(/\s/)[0];
    if (!c || !name || name.length > 100 || plainLine(name, 101) !== name || seen.has(name)) continue;
    seen.add(name);
    const hint = str(obj(c['input'])?.['hint']);
    out.push({
      name,
      description: plainLine(str(c['description']) ?? '', 300),
      argumentHint: hint ? plainLine(hint, 80) : '',
      // Own keys only: a command named `constructor` or `__proto__` must not read the object's prototype.
      ...(Object.hasOwn(AGY_COMMAND_HINTS, name) ? { hint: AGY_COMMAND_HINTS[name]! } : {}),
      ...(name === 'goal' ? { refused: AGY_GOAL_REFUSAL } : {}),
    });
  }
  return out;
}

// ---- Config options -----------------------------------------------------------------------------------------------

export interface ConfigChoice {
  value: string;
  name: string;
  description?: string;
}
export interface ConfigSelect {
  current: string;
  options: ConfigChoice[];
}
/** What a `configOptions` list says: the model, the thinking level and the mode, each when it is there and readable. */
export interface AgyConfig {
  model?: ConfigSelect;
  thinking?: ConfigSelect;
  mode?: string;
}

function choicesOf(raw: unknown): ConfigChoice[] {
  const out: ConfigChoice[] = [];
  const add = (v: unknown): void => {
    const o = obj(v);
    const value = str(o?.['value']);
    if (!o || !value || out.length >= CONFIG_OPTIONS_MAX || out.some((x) => x.value === value)) return;
    const description = str(o['description']);
    out.push({ value, name: plainLine(str(o['name']) ?? value, 80) || value, ...(description ? { description: plainLine(description, 200) } : {}) });
  };
  for (const v of Array.isArray(raw) ? raw : []) {
    const group = obj(v);
    // ACP's grouped form: `{group, name, options}`.
    if (group && Array.isArray(group['options']) && group['value'] === undefined) for (const g of group['options']) add(g);
    else add(v);
  }
  return out;
}

function selectOf(o: AgyRecord): ConfigSelect | undefined {
  const current = str(o['currentValue']);
  if (!current) return undefined;
  return { current, options: choicesOf(o['options']) };
}

/**
 * The `configOptions` list agy sends (a session answer, a `config_option_update`, a `set_config_option` answer): null
 * when it is not a list. An option this build does not know (by id) is ignored; the first of an id counts.
 */
export function configOf(list: unknown): AgyConfig | null {
  if (!Array.isArray(list)) return null;
  const out: AgyConfig = {};
  for (const raw of list) {
    const o = obj(raw);
    const id = str(o?.['id']);
    if (!o || !id) continue;
    if (id === 'model' && !out.model) {
      const s = selectOf(o);
      if (s) out.model = s;
    } else if (id === 'thought_level' && !out.thinking) {
      const s = selectOf(o);
      if (s) out.thinking = s;
    } else if (id === 'mode' && out.mode === undefined) {
      const mode = str(o['currentValue']);
      if (mode) out.mode = mode;
    }
  }
  return out;
}

// ---- Usage --------------------------------------------------------------------------------------------------------

/** A non-negative whole token count, or undefined. */
const count = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined);

export interface TokenCounts {
  input: number;
  output: number;
  cachedInput: number;
  reasoning?: number;
}

/**
 * A token-count object (`turnUsage`, a prompt answer's `usage`). agy's key spellings were recorded only as "input,
 * output, cached read and write, thought, total", so each is matched by its letters with case and separators ignored
 * (`inputTokens`, `input_tokens`, `input`). Cached reads are the cached input; cached writes and the total are not
 * shown. Null when neither an input nor an output count is there.
 */
export function tokenCounts(v: unknown): TokenCounts | null {
  const o = obj(v);
  if (!o) return null;
  const by = new Map<string, number>();
  for (const [k, raw] of Object.entries(o)) {
    const n = count(raw);
    if (n !== undefined) by.set(k.toLowerCase().replace(/[^a-z]/g, '').replace(/tokens?$/, ''), n);
  }
  const pick = (...keys: string[]): number | undefined => {
    for (const k of keys) if (by.has(k)) return by.get(k);
    return undefined;
  };
  const input = pick('input', 'prompt');
  const output = pick('output', 'completion', 'candidates');
  if (input === undefined && output === undefined) return null;
  const reasoning = pick('thought', 'thoughts', 'reasoning', 'thinking');
  return {
    input: input ?? 0,
    output: output ?? 0,
    cachedInput: pick('cachedread', 'cacheread', 'cachedinput', 'cached') ?? 0,
    ...(reasoning !== undefined ? { reasoning } : {}),
  };
}

/** A `usage_update`: the context used and its size, and agy's token counts under `_meta.antigravity.turnUsage`. */
export function usageUpdateOf(u: AgyRecord): { contextUsed?: number; contextWindow?: number; tokens: TokenCounts | null } {
  const used = count(u['used']);
  const size = count(u['size']);
  const meta = obj(obj(u['_meta'])?.['antigravity']);
  return {
    ...(used !== undefined ? { contextUsed: used } : {}),
    ...(size !== undefined && size > 0 ? { contextWindow: size } : {}),
    tokens: tokenCounts(meta?.['turnUsage']),
  };
}

// ---- The plan -----------------------------------------------------------------------------------------------------

const PLAN_STATUS: Readonly<Record<string, AgentPlanStatus>> = {
  pending: 'pending',
  in_progress: 'active',
  done: 'done',
  skipped: 'skipped',
  failed: 'failed',
};

/** The call is agy's `update_steps` tool (by its name, or the title agy gives it: "Run update_steps"). */
export function isUpdateSteps(t: AgyTool): boolean {
  return t.name === 'update_steps' || /^(?:run\s+)?update_steps$/i.test(t.title.trim());
}

/**
 * An `update_steps` call's step list as the plan: every step needs a text title and a known status, or the whole
 * list is unreadable (null: the tool row stays as it is, and no plan is shown from it). An empty list is a plan with
 * no steps (agy cleared it).
 */
export function planOf(t: AgyTool): { text: string; status: AgentPlanStatus }[] | null {
  if (!isUpdateSteps(t)) return null;
  const steps = obj(t.rawInput)?.['steps'];
  if (!Array.isArray(steps) || steps.length > PLAN_STEPS_MAX) return null;
  const out: { text: string; status: AgentPlanStatus }[] = [];
  for (const raw of steps) {
    const s = obj(raw);
    const title = str(s?.['title']);
    const status = PLAN_STATUS[str(s?.['status']) ?? ''];
    if (!s || title === undefined || !status) return null;
    out.push({ text: plainLine(title, 300), status });
  }
  return out;
}
