/**
 * Claude's output style, advisor and auto-compact window as session pickers (docs/design/agent-pane-controls.md
 * "Claude output style, advisor and auto-compact"). Each is applied to the session's flag layer only
 * (`applyFlagSettings`); nothing is written to a settings file, which is what Claude's own `/output-style`
 * (local settings) and `/autocompact` (user settings) do, so those commands stay hidden. No SDK import at runtime,
 * no I/O: the adapter feeds what the binary answers and sends the patch this returns.
 *
 *  - Output style: the binary's own list (`available_output_styles` of the initialization result), in force
 *    `output_style`. Any value is accepted by the binary (probed: an unknown name is stored silently), so only a
 *    listed one is ever sent.
 *  - Advisor: offered only when the binary lists `/advisor`, whose argument hint is its own list of the models it
 *    accepts plus `off` (`[opus|sonnet|off]`). Clearing the session's value (`null`, as Claude's own thin client
 *    does for "off") lets Claude's settings decide again, so when a settings layer names an advisor that choice is
 *    named after it, not "Off".
 *  - Auto-compact: offered only when the binary lists `/autocompact`. The binary has no list of sizes (its command
 *    takes `auto` or a token count of at least 100K), so the sizes are the pane's own ({@link AUTO_COMPACT_SIZES});
 *    clearing the session's value returns to Claude's settings (usually auto). After the next turn that started
 *    after a pick, the context read says which window Claude used and why; a size it did not apply is reported.
 */
import type { SlashCommand } from '@anthropic-ai/claude-agent-sdk';
import type { AgentSetting } from '@shared/agent/types';
import { configuredAdvisor, configuredWindow, type ClaudeSettingsLayer } from './configured';

export const OUTPUT_STYLE_SETTING = 'outputStyle';
export const ADVISOR_SETTING = 'advisor';
export const AUTO_COMPACT_SETTING = 'autoCompact';
export const FLAG_SETTING_IDS: readonly string[] = [OUTPUT_STYLE_SETTING, ADVISOR_SETTING, AUTO_COMPACT_SETTING];

/** The choice that clears the session's own value, so Claude's settings decide again. */
export const FROM_SETTINGS = 'settings';
/** The advisor's clearing choice when no settings layer names an advisor. */
export const ADVISOR_OFF = 'off';
/** The pane's auto-compact sizes (Claude's minimum is 100K; a size above the model's window is capped by Claude). */
export const AUTO_COMPACT_SIZES: readonly number[] = [100_000, 200_000, 500_000];

/** The flag-layer keys these settings send; `null` removes the session's value. */
export type FlagPatch = {
  outputStyle?: string;
  advisorModel?: string | null;
  autoCompactWindow?: number | null;
};

/** What the binary reports about the auto-compact window (`getContextUsage`), read defensively. */
export interface WindowReport {
  rawMaxTokens?: unknown;
  autocompactSource?: unknown;
}

/** `100000` -> `100K`, `1000000` -> `1M`. */
export function tokensLabel(n: number): string {
  if (n >= 1_000_000 && n % 100_000 === 0) return `${n / 1_000_000}M`;
  if (n >= 1000 && n % 1000 === 0) return `${n / 1000}K`;
  return `${n} tokens`;
}

const NAME = /^[\w.:@[\]-]+$/;

/** The advisor models the binary's `/advisor` accepts (its argument hint), without `off`; null when it lists none. */
export function advisorOptions(commands: readonly SlashCommand[]): string[] | null {
  const hint = commands.find((c) => c.name === 'advisor')?.argumentHint;
  const m = typeof hint === 'string' ? /^\[(.+)\]$/.exec(hint.trim()) : null;
  if (!m) return null;
  const parts = m[1]!.split('|').map((p) => p.trim());
  if (!parts.includes(ADVISOR_OFF) || parts.some((p) => !NAME.test(p))) return null;
  const models = [...new Set(parts.filter((p) => p !== ADVISOR_OFF && p !== FROM_SETTINGS))];
  return models.length > 0 ? models : null;
}

const WINDOW_SOURCE: Record<string, string> = {
  env: 'CLAUDE_CODE_AUTO_COMPACT_WINDOW is set on the host and takes precedence',
  settings: 'from a settings file',
  'model-default': "Claude's default for the model",
  auto: "Claude's default for the model",
};

export class ClaudeFlagChoices {
  private styles: string[] = [];
  private startStyle: string | null = null;
  private advisors: string[] | null = null;
  private autoCompact = false;
  /** What was chosen here (or adopted from the session's flag layer on a reattach), per setting; '' = cleared. */
  private readonly chosen = new Map<string, string>();
  /** A size chosen here, to be checked after the first turn that starts after turn `afterSeq`. */
  private pendingWindow: { size: number; afterSeq: number } | null = null;

  /** The initialization result: the output styles and the one in force. */
  init(r: { output_style?: unknown; available_output_styles?: unknown }): void {
    const list = Array.isArray(r.available_output_styles) ? r.available_output_styles : [];
    this.styles = [...new Set(list.filter((s): s is string => typeof s === 'string' && s.length > 0))];
    this.startStyle = typeof r.output_style === 'string' && r.output_style.length > 0 ? r.output_style : null;
  }

  /** The binary's command list (any of its three sources); true when the settings on offer changed. */
  commands(list: readonly SlashCommand[]): boolean {
    const advisors = advisorOptions(list);
    const autoCompact = list.some((c) => c.name === 'autocompact');
    const changed = JSON.stringify(advisors) !== JSON.stringify(this.advisors) || autoCompact !== this.autoCompact;
    this.advisors = advisors;
    this.autoCompact = autoCompact;
    return changed;
  }

  /**
   * A view attaching to a binary already running: what an earlier view set in the session's flag layer is shown as
   * chosen, when it is one this pane offers and nothing was chosen here. True when something was adopted.
   */
  adopt(flag: Record<string, unknown> | undefined): boolean {
    if (!flag) return false;
    let changed = false;
    const take = (id: string, value: string): void => {
      if (this.chosen.has(id)) return;
      this.chosen.set(id, value);
      changed = true;
    };
    const style = flag['outputStyle'];
    if (typeof style === 'string' && this.styles.includes(style)) take(OUTPUT_STYLE_SETTING, style);
    const advisor = flag['advisorModel'];
    if (typeof advisor === 'string' && this.advisors?.includes(advisor)) take(ADVISOR_SETTING, advisor);
    const window = flag['autoCompactWindow'];
    if (typeof window === 'number' && AUTO_COMPACT_SIZES.includes(window)) take(AUTO_COMPACT_SETTING, String(window));
    return changed;
  }

  /** The three settings as they stand; `labelOf` names a model alias as the model picker does. */
  settings(layers: readonly ClaudeSettingsLayer[] | null, model: { id: string; resolved?: string } | undefined, labelOf: (id: string) => string): AgentSetting[] {
    const out: AgentSetting[] = [];
    const styles = this.startStyle && !this.styles.includes(this.startStyle) ? [this.startStyle, ...this.styles] : this.styles;
    if (styles.length > 0) {
      out.push({
        id: OUTPUT_STYLE_SETTING,
        label: 'Style',
        choices: styles.map((s) => ({ id: s, label: s === 'default' ? 'Default' : s })),
        current: this.chosen.get(OUTPUT_STYLE_SETTING) || this.startStyle || styles[0]!,
        note: 'How Claude writes its answers, from the next message',
      });
    }
    if (this.advisors) {
      const configured = configuredAdvisor(layers ?? []);
      const clear = configured
        ? { id: FROM_SETTINGS, label: `${labelOf(configured)} (your settings)` }
        : { id: ADVISOR_OFF, label: 'Off' };
      const chosen = this.chosen.get(ADVISOR_SETTING);
      out.push({
        id: ADVISOR_SETTING,
        label: 'Advisor',
        choices: [...this.advisors.map((a) => ({ id: a, label: labelOf(a) })), clear],
        current: chosen && this.advisors.includes(chosen) ? chosen : clear.id,
        note: 'A stronger model Claude consults at key moments, from the next message',
      });
    }
    if (this.autoCompact) {
      const configured = model ? configuredWindow(layers ?? [], model) : 'auto';
      const chosen = this.chosen.get(AUTO_COMPACT_SETTING);
      out.push({
        id: AUTO_COMPACT_SETTING,
        label: 'Compact at',
        choices: [
          { id: FROM_SETTINGS, label: configured === 'auto' ? 'Auto' : `${tokensLabel(configured)} (your settings)`, description: "Claude's own setting" },
          ...AUTO_COMPACT_SIZES.map((n) => ({ id: String(n), label: tokensLabel(n) })),
        ],
        current: chosen && AUTO_COMPACT_SIZES.includes(Number(chosen)) ? chosen : FROM_SETTINGS,
        note: "Claude summarizes the conversation as its context nears this size (or the model's window, if smaller), from the next message",
      });
    }
    return out;
  }

  /**
   * Record a pick before it is sent and return the flag-layer patch for it (the caller checked the value is on
   * offer), with what was chosen before so a failed send can be taken back. `turnSeq` is the adapter's latest turn.
   */
  choose(id: string, value: string, turnSeq: number): { patch: FlagPatch; before: string | undefined } {
    const before = this.chosen.get(id);
    const cleared = value === FROM_SETTINGS || value === ADVISOR_OFF;
    this.chosen.set(id, cleared ? '' : value);
    if (id === OUTPUT_STYLE_SETTING) return { patch: { outputStyle: value }, before };
    if (id === ADVISOR_SETTING) return { patch: { advisorModel: cleared ? null : value }, before };
    if (id === AUTO_COMPACT_SETTING) {
      this.pendingWindow = cleared ? null : { size: Number(value), afterSeq: turnSeq };
      return { patch: { autoCompactWindow: cleared ? null : Number(value) }, before };
    }
    throw new Error('that setting is not on offer');
  }

  /** A pick that was not applied: back to what was chosen before, unless another pick was made meanwhile. */
  restore(id: string, value: string, before: string | undefined): void {
    const cleared = value === FROM_SETTINGS || value === ADVISOR_OFF;
    if (this.chosen.get(id) !== (cleared ? '' : value)) return;
    if (before === undefined) this.chosen.delete(id);
    else this.chosen.set(id, before);
    if (id === AUTO_COMPACT_SETTING) this.pendingWindow = null;
  }

  /**
   * After turn `endedSeq` ended: whether Claude used the size chosen here. Checked once, on the first turn that
   * started after the pick; a report it cannot read says nothing. Returns the notice to show, or null.
   */
  windowCheck(report: WindowReport, endedSeq: number): string | null {
    const pending = this.pendingWindow;
    if (!pending || endedSeq <= pending.afterSeq) return null;
    this.pendingWindow = null;
    const raw = report.rawMaxTokens;
    const source = report.autocompactSource;
    if (typeof raw !== 'number' || typeof source !== 'string') return null;
    if (source === 'settings' && raw <= pending.size) return null;
    const why = WINDOW_SOURCE[source] ?? `source: ${source}`;
    return `Claude did not apply the auto-compact size chosen here (${tokensLabel(pending.size)}): it compacts near ${tokensLabel(raw)} (${why}).`;
  }
}
