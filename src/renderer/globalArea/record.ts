/**
 * The All projects area's one saved value (docs/design/ui-global-area.md, "Persistence").
 *
 * One renderer key, stored where the project layouts are stored (localStorage), holding: shown or hidden, the dock
 * side, the two sizes (a width for the right or left side, a height for the bottom), and the area dock's own
 * serialized arrangement. It is additive only: no existing key is read differently, renamed, rewritten or deleted, the
 * layout version is not bumped, and the settings file gains no key (an older build's settings save drops keys it does
 * not know; an older build never reads this key, so it shows the workbench as before).
 *
 * Unreadable or unknown content gives the defaults; it is replaced on the next save, never deleted. Every save merges
 * its patch into a FRESH read, so the shell (visibility, side, size) and the area dock (arrangement) never write back
 * each other's stale copy.
 */

export const GLOBAL_AREA_KEY = 'agent-cockpit:global-area:v1';

export type AreaSide = 'right' | 'bottom' | 'left';

export const AREA_SIDES: readonly AreaSide[] = ['right', 'bottom', 'left'];

/** Defaults and limits, in CSS px. */
export const AREA_DEFAULT_WIDTH = 340;
export const AREA_DEFAULT_HEIGHT = 240;
export const AREA_MIN_WIDTH = 280;
export const AREA_MIN_HEIGHT = 160;
/** The area never leaves the project area narrower or shorter than this. */
export const PROJECT_MIN_WIDTH = 720;
export const PROJECT_MIN_HEIGHT = 360;
/** The separator between the two areas. */
export const AREA_SASH = 3;
/** One arrow-key step on the sash. */
export const AREA_KEY_STEP = 16;

export interface GlobalAreaRecord {
  shown: boolean;
  side: AreaSide;
  /** The width used on the right or left side. */
  width: number;
  /** The height used at the bottom. */
  height: number;
  /** The area dock's `toJSON()`; null until the dock first saves (the default arrangement holds Attention). */
  arrangement: unknown;
}

export const DEFAULT_GLOBAL_AREA: Readonly<GlobalAreaRecord> = Object.freeze({
  shown: false,
  side: 'right',
  width: AREA_DEFAULT_WIDTH,
  height: AREA_DEFAULT_HEIGHT,
  arrangement: null,
});

const isSize = (v: unknown, min: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= min;

/**
 * Read a stored value field by field: a field that is missing or not valid takes its default, so a value written by
 * a newer build with an extra field, or one hand-edited, still restores what it can. A value that is not a JSON
 * object gives the defaults.
 */
export function parseGlobalAreaRecord(raw: string | null): GlobalAreaRecord {
  if (raw === null) return { ...DEFAULT_GLOBAL_AREA };
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return { ...DEFAULT_GLOBAL_AREA };
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return { ...DEFAULT_GLOBAL_AREA };
  const o = v as Record<string, unknown>;
  return {
    shown: typeof o.shown === 'boolean' ? o.shown : DEFAULT_GLOBAL_AREA.shown,
    side: AREA_SIDES.includes(o.side as AreaSide) ? (o.side as AreaSide) : DEFAULT_GLOBAL_AREA.side,
    width: isSize(o.width, AREA_MIN_WIDTH) ? Math.round(o.width) : DEFAULT_GLOBAL_AREA.width,
    height: isSize(o.height, AREA_MIN_HEIGHT) ? Math.round(o.height) : DEFAULT_GLOBAL_AREA.height,
    arrangement:
      typeof o.arrangement === 'object' && o.arrangement !== null && !Array.isArray(o.arrangement)
        ? o.arrangement
        : null,
  };
}

/** The saved value, or the defaults when there is none, it cannot be read, or storage is unavailable. */
export function readGlobalAreaRecord(): GlobalAreaRecord {
  try {
    return parseGlobalAreaRecord(localStorage.getItem(GLOBAL_AREA_KEY));
  } catch {
    return { ...DEFAULT_GLOBAL_AREA };
  }
}

/** The stored object as it is (every field, known to this build or not), or null when there is none or no object. */
function readRawObject(): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(GLOBAL_AREA_KEY) ?? 'null');
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Merge `patch` onto a fresh read of the stored object and store it. Fields this build does not know (a newer
 * build's) and values it does not accept are kept as stored; a missing known field is written with its default.
 * Best effort: a storage error leaves the value as it was.
 */
export function saveGlobalAreaRecord(patch: Partial<GlobalAreaRecord>): void {
  try {
    const next = { ...DEFAULT_GLOBAL_AREA, ...(readRawObject() ?? {}), ...patch };
    localStorage.setItem(GLOBAL_AREA_KEY, JSON.stringify(next));
  } catch {
    // best effort; quota or access errors keep the stored value
  }
}

/** True when the side lays the area out beside the project area (its size is a width). */
export const isSideways = (side: AreaSide): boolean => side !== 'bottom';

/**
 * The largest size the area may take in a window body of `extent` px along the split axis (its width for the right
 * or left side, its height for the bottom): what leaves the project area at its minimum, but never below the area's
 * own minimum (below that the window is at its own minimum size). `extent` 0 or unknown (not laid out yet) gives no
 * upper limit.
 */
export function areaMaxSize(side: AreaSide, extent: number): number {
  const min = isSideways(side) ? AREA_MIN_WIDTH : AREA_MIN_HEIGHT;
  if (!(extent > 0)) return Number.POSITIVE_INFINITY;
  const projectMin = isSideways(side) ? PROJECT_MIN_WIDTH : PROJECT_MIN_HEIGHT;
  return Math.max(min, extent - projectMin - AREA_SASH);
}

/** The size to lay the area out at: the saved size, held between the area's minimum and `areaMaxSize`. */
export function effectiveAreaSize(side: AreaSide, saved: number, extent: number): number {
  const min = isSideways(side) ? AREA_MIN_WIDTH : AREA_MIN_HEIGHT;
  return Math.round(Math.min(areaMaxSize(side, extent), Math.max(min, saved)));
}
