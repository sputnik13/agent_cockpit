/**
 * The rules of an agy session that do not depend on the wire: the strictness of its modes, which mode a reported one
 * is against the applied one, which tool calls the un-asked-action detection watches, and the one exclusion it has
 * (docs/design/agent-pane-controls.md "Permissions, consent and trust", "What 'Ask' guarantees").
 */
import { posix } from 'node:path';
import { isAgySessionId, type AgyLevel, type AgyMode } from '@shared/agent/agy';

/** Strict to loose. A mode the adapter does not know is looser than every known one (fail closed). */
const RANK: Record<AgyMode, number> = { plan: 0, default: 1, 'accept-edits': 2, auto: 3 };

export function modeRank(mode: string): number {
  return mode in RANK ? RANK[mode as AgyMode] : Number.POSITIVE_INFINITY;
}

/**
 * A mode agy reported, after the initial set was confirmed, against what the cockpit applied (or has in flight):
 * `same` (nothing to do), `stricter` (adopted with a notice; the record keeps the user's choice) or `looser` (the
 * session ends: tools may already have run in it).
 */
export function judgeReportedMode(reported: string, applied: string, inFlight: ReadonlySet<string> = new Set()): 'same' | 'stricter' | 'looser' {
  if (reported === applied || inFlight.has(reported)) return 'same';
  return modeRank(reported) < modeRank(applied) ? 'stricter' : 'looser';
}

/** The agy mode a level runs: Skip permissions runs `default` (agy keeps reporting it under the flag [P]). */
export function modeOfLevel(level: AgyLevel): AgyMode {
  return level === 'skip-permissions' ? 'default' : level;
}

/**
 * The tool kinds whose run without a permission request proves agy did not ask (AT31): at Plan and Ask, `execute`,
 * `edit`, `delete` and `move` (ACP's kinds for a file change); at Accept edits, `execute`, `delete` and `move` (edits
 * in the workspace go without asking there by design; whether a delete or a move does is not verified, pending AP28,
 * so they count); at Auto and at Skip permissions nothing. At Auto agy's own reviewer decides which actions run with
 * no request, so one that ran un-asked proves nothing about agy's settings: it cannot be told from Auto working as
 * designed. Probed on agy 1.6.4 (2026-12-25): edits, `ls`, `rm` in the working directory and a network command all ran
 * un-asked at Auto, and the one request seen was for `rm -rf` outside the sandbox. Nothing in the probe shows a
 * `delete` or `move` call being asked at Auto, so those are not watched either.
 *
 * Outside this: MCP tools, subagent tools and workflows arrive under other kinds and are not seen.
 */
export function watchedKinds(level: AgyLevel): ReadonlySet<string> {
  switch (level) {
    case 'plan':
    case 'default':
      return new Set(['execute', 'edit', 'delete', 'move']);
    case 'accept-edits':
      return new Set(['execute', 'delete', 'move']);
    case 'auto':
    case 'skip-permissions':
      return new Set();
  }
}

/** A path that is absolute and already lexically normal: no `.` or `..` segment, no repeated or trailing separator. */
function isNormal(p: string): boolean {
  return p.startsWith('/') && !p.includes('\0') && posix.normalize(p) === p && (p === '/' || !p.endsWith('/'));
}

/**
 * Whether an `edit` is agy writing this session's own plan (`<data dir>/brain/<session id>/...`), which agy does with
 * no request by design at its default tool permission [P, P0]. Only then is an un-asked edit not counted. Every path
 * must lie under that directory and be lexically normal as given (a path through `..` or `.` counts, even one that
 * would normalise inside it). No data directory (a helper that does not report it), a data directory that is not
 * absolute and normal, a session id that is not agy's UUID form, or an edit naming no path: no exclusion.
 *
 * Lexical only: a link agy made inside its own `brain/<id>/` is not followed. Making one needs a command or an edit
 * that is itself watched.
 */
export function isOwnPlanEdit(paths: readonly string[], dataDir: string | null, sessionId: string): boolean {
  if (!dataDir || !isNormal(dataDir) || !isAgySessionId(sessionId) || paths.length === 0) return false;
  const root = `${dataDir === '/' ? '' : dataDir}/brain/${sessionId}/`;
  return paths.every((p) => isNormal(p) && p.startsWith(root) && p.length > root.length);
}
