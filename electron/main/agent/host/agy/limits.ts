/**
 * agy's plan limits (wave A3, rank 35; docs/design/agent-pane-controls.md "Antigravity (agy) levels", "Plan limits"):
 * per model group a five-hour and a weekly window of the fraction left and the reset time, from `agy usage --json`
 * run by the host's helper (`BrokerClient.agyUsage`: outside ACP, no model call, figures only). The pane's limit
 * items show the group of the model in use. Never `/usage` as a prompt: that would add a turn to the conversation.
 *
 * Read only while the host's `harness.yaml` names a limit in its `agy` section (owner decision D2, {@link
 * agyLimitsWanted}); with no such section nothing runs. Bounded per HOST, not per client object (main builds a new
 * `BrokerClient` for every view): main owns one {@link AgyUsageReader}, and every agy pane of every project on one host
 * shares its newest read. One read at a time, at most one every {@link AGY_LIMITS_MIN_MS}; a read asked sooner is
 * answered with the newest one (an agy view asking after a turn waits for the bound and asks once). The config read
 * that decides is part of the read, so it is bounded too. Nothing read is logged.
 */
import type { Limits } from '@shared/agent/limits';
import type { ParsedHarnessStatus } from '@shared/agent/harnessStatus';
import { namesALimit, statusSectionFor } from '@shared/agent/limitItems';
import type { AgyUsageGroup } from '../broker';

/** The shortest time between two `agy usage` runs on one host. */
export const AGY_LIMITS_MIN_MS = 60_000;

/**
 * One read: the groups (null: no limit is wanted, so `agy usage` did not run), when it was made, whether this call
 * made it, and the soonest time a new one may run.
 */
export interface AgyUsageRead {
  result: Promise<AgyUsageGroup[] | null>;
  at: number;
  fresh: boolean;
  nextAt: number;
}

/** What main hands an agy view (`StartOptions.broker.agyUsage`): the newest read of the view's host. */
export type AgyUsageSource = (now: number) => AgyUsageRead;

/** True when the host's harness config names a plan limit (`five-hour-limit`, `weekly-limit`) for agy. */
export const agyLimitsWanted = (status: ParsedHarnessStatus): boolean => namesALimit(statusSectionFor(status.config, 'agy'));

/** Main's one reader of agy's plan limits: the newest read per host, shared by every view on that host. */
export class AgyUsageReader {
  private readonly reads = new Map<string, { at: number; result: Promise<AgyUsageGroup[] | null> }>();

  constructor(private readonly minMs = AGY_LIMITS_MIN_MS) {}

  /**
   * The newest read for `host`: one made less than the bound ago (or still running) is shared, else `run` runs. A
   * failed read counts as a read, so a helper that cannot answer is not asked again sooner.
   */
  read(host: string, now: number, run: () => Promise<AgyUsageGroup[] | null>): AgyUsageRead {
    const last = this.reads.get(host);
    if (last && now - last.at < this.minMs) return { ...last, fresh: false, nextAt: last.at + this.minMs };
    const result = Promise.resolve().then(run);
    result.catch(() => undefined);
    const read = { at: now, result };
    this.reads.set(host, read);
    return { ...read, fresh: true, nextAt: now + this.minMs };
  }
}

/** The model in use, as agy's `model` config option names it: its value and its display name. */
export interface ModelInUse {
  value: string;
  name: string;
}

const KEYWORDS: ReadonlyArray<readonly [RegExp, RegExp]> = [
  [/gemini/i, /gemini/i],
  [/claude|gpt|openai|anthropic/i, /claude|gpt/i],
];

/**
 * The group of the model in use, only when it is certain (no figure is guessed; null otherwise):
 * - the one group that lists the model (two that list it: null);
 * - else, when the model is of a known family (Gemini; Claude or GPT), the one group whose name names that family among
 *   the groups that list no models (a group that lists models without this one is not its group); a family that names
 *   no group, or two: null;
 * - else, a model of no known family: the only group, when there is exactly one and it lists no models.
 * "Only" is honest because the helper and the client keep every group, also one with no window they can read.
 */
export function groupOf(groups: readonly AgyUsageGroup[], model: ModelInUse | null): AgyUsageGroup | null {
  if (groups.length === 0) return null;
  if (model) {
    const listed = groups.filter((g) => g.models.includes(model.value));
    if (listed.length > 0) return listed.length === 1 ? listed[0]! : null;
    const family = KEYWORDS.find(([inModel]) => inModel.test(model.value) || inModel.test(model.name));
    if (family) {
      const named = groups.filter((g) => g.models.length === 0 && family[1].test(g.name));
      return named.length === 1 ? named[0]! : null;
    }
  }
  return groups.length === 1 && groups[0]!.models.length === 0 ? groups[0]! : null;
}

/** A group's windows as the pane's limits: the percentage used (one decimal) and the reset time. */
export function limitsOfGroup(group: AgyUsageGroup | null): Limits {
  const used = (remaining: number): number => Math.min(100, Math.max(0, Math.round((1 - remaining) * 1000) / 10));
  const out: Limits = {};
  if (group?.fiveHour) out.fiveHour = { used: used(group.fiveHour.remaining), ...(group.fiveHour.resetsAt ? { resetsAt: group.fiveHour.resetsAt } : {}) };
  if (group?.weekly) out.sevenDay = { used: used(group.weekly.remaining), ...(group.weekly.resetsAt ? { resetsAt: group.weekly.resetsAt } : {}) };
  return out;
}
