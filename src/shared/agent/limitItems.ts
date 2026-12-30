/**
 * What the composer's control bar draws from the user's harness config: the plan usage limits, and which parts
 * of the usage meter (context, cost) show. Pure: no clock, no stores. The limits (`five-hour-limit`,
 * `weekly-limit`) are drawn only when named; with no config (or none for this harness) none are. The usage
 * meter's context part (`context-used`) and cost (`cost`) are shown only when named once the harness has a
 * section; with none for this harness the context shows, and the cost too except for Pi and agy (`usageShownFor`). Every other item it names
 * (directory, branch, model, permissions, effort, tasks) the pane already shows once, in its header or as a bar
 * control that does not depend on the file, so it is not drawn a second time.
 */
import type { AgentView } from './fold';
import type { HarnessStatusConfig, StatusItem, StatusSection } from './harnessStatus';
import { unknownHarness, type HarnessId } from './types';

export type LimitItem = Extract<StatusItem, 'five-hour-limit' | 'weekly-limit'>;
export type LimitTone = 'normal' | 'warn' | 'danger';

export interface LimitPart {
  item: LimitItem;
  /** The compact name drawn in the bar. */
  short: '5h' | '7d';
  /** The spoken and tooltip name. */
  label: 'Five-hour limit' | 'Weekly limit';
  /** Whole percent of the window still available, rounded down (never more than is left). */
  left: number;
  /** When the window resets (epoch seconds), when the harness said. */
  resetsAt?: number;
  tone: LimitTone;
}

const LIMIT_ITEMS: readonly LimitItem[] = ['five-hour-limit', 'weekly-limit'];

/** Which parts of the usage meter the bar draws. */
export interface UsageShown {
  /** The context meter (with the token counts it falls back to when the window size is unknown). */
  context: boolean;
  cost: boolean;
}

/**
 * The usage-meter parts the section names. No section for this harness (no file, an unusable file, an old host,
 * or a file without this harness): both, so the bar is exactly as without a config.
 */
export function configuredUsage(section: StatusSection | undefined): UsageShown {
  if (!section) return { context: true, cost: true };
  const named = new Set<StatusItem>(section.lines.flat());
  return { context: named.has('context-used'), cost: named.has('cost') };
}

/**
 * The usage-meter parts for a session of `harness`. With a section: what it names ({@link configuredUsage}). Without
 * one, Claude and Codex draw both parts (the bar as without a config), and Pi draws the context but not the cost: Pi's
 * cost shows only when the host's `harness.yaml` asks for it (docs/design/agent-pane-controls.md D6). agy draws the context
 * only: it reports no cost.
 */
export function usageShownFor(harness: HarnessId, section: StatusSection | undefined): UsageShown {
  if (section) return configuredUsage(section);
  switch (harness) {
    case 'claude':
    case 'codex':
      return { context: true, cost: true };
    case 'pi':
      return { context: true, cost: false };
    case 'agy':
      // agy reports context and tokens (`usage_update`, wave A1 rank 30) and no cost.
      return { context: true, cost: false };
    case 'grok':
      return { context: false, cost: false };
    default:
      return unknownHarness(harness);
  }
}

/** The host config's section for a harness (undefined: none, or no config). */
export function statusSectionFor(config: HarnessStatusConfig | null | undefined, harness: HarnessId): StatusSection | undefined {
  switch (harness) {
    case 'claude':
    case 'codex':
    case 'pi':
    case 'agy':
      // agy's section (wave A3) names its plan limits, which the helper reads with `agy usage --json`.
      return config?.[harness];
    case 'grok':
      return undefined;
    default:
      return unknownHarness(harness);
  }
}

/** True when the section names a plan limit item (`five-hour-limit`, `weekly-limit`); false with no section. */
export function namesALimit(section: StatusSection | undefined): boolean {
  return section?.lines.some((line) => line.some((i) => (LIMIT_ITEMS as readonly string[]).includes(i))) === true;
}

/** Used percentage to tone: warn from 80 % used, danger from 95 %. */
export const limitTone = (used: number): LimitTone => (used >= 95 ? 'danger' : used >= 80 ? 'warn' : 'normal');

/** The limit items the section names, in the order it first names them, each with the session's data. */
export function configuredLimits(section: StatusSection | undefined, limits: AgentView['limits'] | undefined): LimitPart[] {
  if (!section || !limits) return [];
  const named = section.lines.flat().filter((i): i is LimitItem => (LIMIT_ITEMS as readonly string[]).includes(i));
  const parts: LimitPart[] = [];
  for (const item of new Set(named)) {
    const w = item === 'five-hour-limit' ? limits.fiveHour : limits.sevenDay;
    if (!w || !Number.isFinite(w.used)) continue;
    const used = Math.min(100, Math.max(0, w.used));
    parts.push({
      item,
      short: item === 'five-hour-limit' ? '5h' : '7d',
      label: item === 'five-hour-limit' ? 'Five-hour limit' : 'Weekly limit',
      left: Math.max(0, Math.floor(100 - used)),
      ...(w.resetsAt !== undefined ? { resetsAt: w.resetsAt } : {}),
      tone: limitTone(used),
    });
  }
  return parts;
}
