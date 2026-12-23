/**
 * Plan rate-limit windows as the composer's bar shows them: a used percentage (0-100) and, when known, when the
 * window resets (epoch seconds). Both harnesses report them in their own shapes; these pure readers turn each
 * into the shared one and ignore anything they do not recognise.
 */
export interface LimitWindow {
  used: number;
  resetsAt?: number;
}

export interface Limits {
  fiveHour?: LimitWindow;
  sevenDay?: LimitWindow;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const pct = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.min(100, Math.max(0, Math.round(v * 10) / 10)) : null);

/** Claude: the SDK's experimental usage answer (`rate_limits.five_hour` / `seven_day`, ISO `resets_at`). */
export function limitsFromClaudeUsage(usage: unknown): Limits | null {
  if (!isObj(usage) || usage['rate_limits_available'] !== true || !isObj(usage['rate_limits'])) return null;
  const window = (w: unknown): LimitWindow | undefined => {
    if (!isObj(w)) return undefined;
    const used = pct(w['utilization_precise'] ?? w['utilization']);
    if (used === null) return undefined;
    const at = typeof w['resets_at'] === 'string' ? Date.parse(w['resets_at']) : NaN;
    return { used, ...(Number.isFinite(at) ? { resetsAt: Math.floor(at / 1000) } : {}) };
  };
  const limits: Limits = {};
  const five = window(usage['rate_limits']['five_hour']);
  const seven = window(usage['rate_limits']['seven_day']);
  if (five) limits.fiveHour = five;
  if (seven) limits.sevenDay = seven;
  return five || seven ? limits : null;
}

/**
 * Codex: a `RateLimitSnapshot` (`primary`/`secondary`, `usedPercent`, `windowDurationMins`, `resetsAt` epoch
 * seconds). A window is the 5-hour one when it lasts at most six hours and the weekly one when it lasts at least
 * six days; a window without a duration is taken by position (primary, secondary).
 */
export function limitsFromCodexSnapshot(snapshot: unknown): Limits | null {
  if (!isObj(snapshot)) return null;
  const read = (w: unknown): { win: LimitWindow; mins: number | null } | null => {
    if (!isObj(w)) return null;
    const used = pct(w['usedPercent']);
    if (used === null) return null;
    const at = w['resetsAt'];
    const mins = typeof w['windowDurationMins'] === 'number' ? w['windowDurationMins'] : null;
    return { win: { used, ...(typeof at === 'number' && Number.isFinite(at) ? { resetsAt: at } : {}) }, mins };
  };
  const limits: Limits = {};
  const place = (r: { win: LimitWindow; mins: number | null } | null, fallback: keyof Limits): void => {
    if (!r) return;
    const slot: keyof Limits = r.mins === null ? fallback : r.mins <= 360 ? 'fiveHour' : r.mins >= 8640 ? 'sevenDay' : fallback;
    limits[slot] ??= r.win;
  };
  place(read(snapshot['primary']), 'fiveHour');
  place(read(snapshot['secondary']), 'sevenDay');
  return limits.fiveHour || limits.sevenDay ? limits : null;
}
