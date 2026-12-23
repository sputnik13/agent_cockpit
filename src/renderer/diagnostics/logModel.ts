/**
 * The Logs view's pure model (docs/design/ui-ux-revamp.md, "Logs redesign"):
 * which entries a filter shows, collapsing identical neighbours into one row,
 * level counts, and the text Copy and Export produce. No React, no store.
 */
import type { LogEntry, LogLevel, LogsFilter, LogSource } from '@shared/logs';
import { LOG_LEVELS } from '@shared/logs';
import type { HostInfo } from '@shared/hosts';
import type { ViewEntry } from '../providerClient/logsStore';

export type TimeRange = 'all' | '15m' | '1h' | 'today';

export const TIME_RANGES: Array<{ value: TimeRange; label: string; short: string }> = [
  { value: 'all', label: 'Any time', short: 'Any time' },
  { value: '15m', label: 'Last 15 minutes', short: 'Last 15 min' },
  { value: '1h', label: 'Last hour', short: 'Last hour' },
  { value: 'today', label: 'Today', short: 'Today' },
];

export const LEVEL_WORD: Record<LogLevel, string> = { error: 'Error', warn: 'Warn', info: 'Info', debug: 'Debug' };

/** Debug is off until asked for. */
export const DEFAULT_LEVELS: readonly LogLevel[] = ['error', 'warn', 'info'];

export interface ViewFilter {
  search: string;
  levels: ReadonlySet<LogLevel>;
  /** Null: every source. */
  sources: ReadonlySet<LogSource> | null;
  time: TimeRange;
  /** A project id, or null for every project (and entries about none). */
  project: string | null;
  /** A host key ({@link entryHostKey}), or null for every host (and entries about none). */
  host: string | null;
}

/**
 * Finds the host an entry is about among the hosts the app lists (package 15). Entries written since package 15
 * carry the host's id; older ones (and a project the hosts list did not know yet when the entry was written) are
 * matched by their project, then by the host name a remote project's connection gave.
 */
export interface HostLookup {
  byId: ReadonlyMap<string, HostInfo>;
  byProject: ReadonlyMap<string, HostInfo>;
  byName: ReadonlyMap<string, HostInfo>;
}

export const EMPTY_HOST_LOOKUP: HostLookup = { byId: new Map(), byProject: new Map(), byName: new Map() };

/** The host part of `user@host:port` (`host-b`), or null. */
function hostPartOf(address: string | null): string | null {
  if (!address) return null;
  const at = address.lastIndexOf('@');
  const rest = at >= 0 ? address.slice(at + 1) : address;
  const colon = rest.lastIndexOf(':');
  const host = colon > 0 ? rest.slice(0, colon) : rest;
  return host || null;
}

export function hostLookup(hosts: readonly HostInfo[]): HostLookup {
  const byId = new Map<string, HostInfo>();
  const byProject = new Map<string, HostInfo>();
  const byName = new Map<string, HostInfo>();
  for (const h of hosts) {
    byId.set(h.hostId, h);
    for (const p of h.projectIds) byProject.set(p, h);
    const typed = hostPartOf(h.address);
    if (typed && !byName.has(typed)) byName.set(typed, h);
  }
  return { byId, byProject, byName };
}

/** The prefix of a host key for a host known only by the name an entry gave (no host record matched). */
export const NAMED_HOST_PREFIX = 'name:';

/**
 * The key of the host an entry is about: the host record's id when one is found, else `name:<host>` for an entry
 * that names a host no record matches; null for an entry about no host. One function, so the column, the strip, the
 * filter and its counts always agree.
 */
export function entryHostKey(e: LogEntry, lookup: HostLookup = EMPTY_HOST_LOOKUP): string | null {
  const scope = e.scope;
  if (!scope) return null;
  if (scope.hostId) return scope.hostId;
  const byProject = scope.project ? lookup.byProject.get(scope.project) : undefined;
  if (byProject) return byProject.hostId;
  if (scope.host) return lookup.byName.get(scope.host)?.hostId ?? `${NAMED_HOST_PREFIX}${scope.host}`;
  return null;
}

/** A host key in words: the record's name, else the name the entry carried, else the key. */
export function hostKeyName(key: string, lookup: HostLookup, fallback?: string): string {
  const host = lookup.byId.get(key);
  if (host) return host.name;
  if (key.startsWith(NAMED_HOST_PREFIX)) return key.slice(NAMED_HOST_PREFIX.length);
  return fallback ?? key;
}

export function defaultFilter(): ViewFilter {
  return { search: '', levels: new Set(DEFAULT_LEVELS), sources: null, time: 'all', project: null, host: null };
}

/** The filter "Show in Logs" asked for. */
export function filterFrom(f: LogsFilter): ViewFilter {
  return {
    ...defaultFilter(),
    levels: new Set(f.levels ?? DEFAULT_LEVELS),
    sources: f.sources ? new Set(f.sources) : null,
    project: f.project?.id ?? null,
    host: f.host?.id ?? null,
  };
}

/** The earliest time a range shows, in ms; null for any time. */
export function timeFloor(range: TimeRange, now: Date): number | null {
  if (range === '15m') return now.getTime() - 15 * 60_000;
  if (range === '1h') return now.getTime() - 60 * 60_000;
  if (range === 'today') return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return null;
}

/** Search text matches the message, event, source, context, project, host or a field (case-insensitive). */
export function matchesSearch(e: LogEntry, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const hay = [
    e.message,
    e.event,
    e.source,
    e.context,
    e.scope?.projectName,
    e.scope?.project,
    e.scope?.host,
    e.scope?.hostName,
    e.scope?.window,
    e.scope?.windowName,
    e.scope?.session,
    ...Object.entries(e.fields ?? {}).map(([k, v]) => `${k}=${String(v)}`),
  ];
  return hay.some((h) => h != null && h.toLowerCase().includes(q));
}

export function matches(
  e: LogEntry,
  f: ViewFilter,
  floorMs: number | null,
  ignoreLevel = false,
  lookup: HostLookup = EMPTY_HOST_LOOKUP,
): boolean {
  if (!ignoreLevel && !f.levels.has(e.level)) return false;
  if (f.sources && !f.sources.has(e.source)) return false;
  if (f.project && e.scope?.project !== f.project) return false;
  if (f.host && entryHostKey(e, lookup) !== f.host) return false;
  if (floorMs !== null) {
    const t = Date.parse(e.ts);
    if (!Number.isNaN(t) && t < floorMs) return false;
  }
  return matchesSearch(e, f.search);
}

/** Entries per level among those every other filter shows (the counts on the level chips). */
export function levelCounts(
  entries: readonly LogEntry[],
  f: ViewFilter,
  floorMs: number | null,
  lookup: HostLookup = EMPTY_HOST_LOOKUP,
): Record<LogLevel, number> {
  const out: Record<LogLevel, number> = { error: 0, warn: 0, info: 0, debug: 0 };
  for (const e of entries) if (matches(e, f, floorMs, true, lookup)) out[e.level]++;
  return out;
}

/** Errors and warnings per host key among `entries` (the host strip's counts; every other filter ignored). */
export function hostProblemCounts(
  entries: readonly LogEntry[],
  lookup: HostLookup,
): Map<string, { errors: number; warnings: number }> {
  const out = new Map<string, { errors: number; warnings: number }>();
  for (const e of entries) {
    if (e.level !== 'error' && e.level !== 'warn') continue;
    const key = entryHostKey(e, lookup);
    if (!key) continue;
    const c = out.get(key) ?? { errors: 0, warnings: 0 };
    if (e.level === 'error') c.errors++;
    else c.warnings++;
    out.set(key, c);
  }
  return out;
}

/** "1 error, 2 warnings"; empty for none. */
export function problemWords(c: { errors: number; warnings: number } | undefined): string {
  if (!c) return '';
  const parts: string[] = [];
  if (c.errors > 0) parts.push(`${c.errors} ${c.errors === 1 ? 'error' : 'errors'}`);
  if (c.warnings > 0) parts.push(`${c.warnings} ${c.warnings === 1 ? 'warning' : 'warnings'}`);
  return parts.join(', ');
}

/** One row of the list: identical consecutive entries collapse into one, with a count. */
export interface LogRow {
  /** The first entry's seq: stable while more identical entries join the row. */
  key: number;
  first: ViewEntry;
  /** The newest entry of the row (its time is shown). */
  last: ViewEntry;
  count: number;
}

const sameKind = (a: LogEntry, b: LogEntry): boolean =>
  a.level === b.level &&
  a.source === b.source &&
  a.message === b.message &&
  a.event === b.event &&
  a.context === b.context &&
  a.scope?.project === b.scope?.project &&
  a.scope?.host === b.scope?.host &&
  a.scope?.hostId === b.scope?.hostId &&
  a.scope?.window === b.scope?.window &&
  JSON.stringify(a.fields ?? null) === JSON.stringify(b.fields ?? null);

export function collapse(entries: readonly ViewEntry[]): LogRow[] {
  const rows: LogRow[] = [];
  for (const e of entries) {
    const prev = rows.at(-1);
    if (prev && sameKind(prev.last, e)) {
      prev.last = e;
      prev.count++;
    } else {
      rows.push({ key: e.seq, first: e, last: e, count: 1 });
    }
  }
  return rows;
}

const pad = (n: number, w = 2): string => String(n).padStart(w, '0');

/** Local time of day with milliseconds: 10:47:33.871. */
export function formatTime(ts: string): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return ts;
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/** Local date and time: 2026-12-19 10:47:33.871. */
export function formatDateTime(ts: string): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return ts;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${formatTime(ts)}`;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Replace the home directory with `~` where it starts a path: at the start of the
 * text or after a space, quote, bracket, `=`, `:`, `,`, `>`, `;`, `|` or `&`, and never inside a
 * longer name (`/Users/anabel`) or another path (`/Volumes/bk/Users/ana`).
 */
export function replaceHome(text: string, home: string | null): string {
  if (!home || home === '/' || home.length < 2) return text;
  const h = home.replace(/[/\\]+$/, '');
  return text.replace(new RegExp(`(?<![^\\s"'\`=:,(\\[{<>;|&])${escapeRe(h)}(?![\\w.-])`, 'g'), '~');
}

/** One entry as a line of text (Copy, Export). */
export function entryText(e: LogEntry, home: string | null): string {
  const host = e.scope?.hostName ?? e.scope?.host;
  const window = e.scope?.windowName ?? e.scope?.window;
  const scope = [e.scope?.projectName ?? e.scope?.project, host && `@${host}`, window, e.scope?.session]
    .filter(Boolean)
    .join(' ');
  const extras = [
    e.event && `event=${e.event}`,
    ...Object.entries(e.fields ?? {}).map(([k, v]) => `${k}=${typeof v === 'string' && /\s/.test(v) ? JSON.stringify(v) : String(v)}`),
  ].filter(Boolean);
  const line = `${formatDateTime(e.ts)} ${e.level.toUpperCase().padEnd(5)} ${e.source}${scope ? ` [${scope}]` : ''} ${e.message}${extras.length ? `  ${extras.join(' ')}` : ''}`;
  return replaceHome(line, home);
}

/** One entry as a JSON line, as the log file stores it. */
export function entryJson(e: LogEntry, home: string | null): string {
  const { seq: _seq, ...plain } = e as ViewEntry;
  return replaceHome(JSON.stringify(plain), home);
}

const LEVEL_PLURAL: Record<LogLevel, string> = { error: 'errors', warn: 'warnings', info: 'info entries', debug: 'debug entries' };

function list(words: string[]): string {
  if (words.length <= 1) return words.join('');
  return `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
}

/** The line that says what a "Show in Logs" filter shows. */
export function describeFilter(f: LogsFilter): string {
  const levels = f.levels ? LOG_LEVELS.filter((l) => f.levels!.includes(l)).map((l) => LEVEL_PLURAL[l]) : [];
  const what = levels.length > 0 ? list(levels) : 'entries';
  const from = f.sources && f.sources.length > 0 ? ` from ${list([...f.sources])}` : '';
  const about = f.project ? ` about ${f.project.name ?? f.project.id}` : '';
  const on = f.host ? ` on ${f.host.name ?? f.host.id}` : '';
  return `Showing ${what}${from}${about}${on}`;
}

/** What a filter that shows nothing is made of (the no-match state). */
export function summarizeFilter(
  f: ViewFilter,
  projectName: (id: string) => string,
  hostName: (key: string) => string = (k) => k,
): string {
  const parts: string[] = [];
  if (f.search.trim()) parts.push(`Search "${f.search.trim()}"`);
  const levels = LOG_LEVELS.filter((l) => f.levels.has(l)).map((l) => LEVEL_WORD[l]);
  parts.push(levels.length > 0 ? `levels ${levels.join(', ')}` : 'no levels');
  if (f.sources) parts.push(`source ${[...f.sources].join(', ') || 'none'}`);
  if (f.project) parts.push(`project ${projectName(f.project)}`);
  if (f.host) parts.push(`host ${hostName(f.host)}`);
  if (f.time !== 'all') parts.push(TIME_RANGES.find((t) => t.value === f.time)!.label.toLowerCase());
  return `${parts.join(' · ')}.`;
}

/** A file name for an export: agent-cockpit-logs-20261219-1047.log. */
export function exportFileName(now: Date): string {
  return `agent-cockpit-logs-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}.log`;
}
