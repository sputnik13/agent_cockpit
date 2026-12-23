/**
 * The log entry shape shared by the main-process logger, its on-disk file, the
 * renderer forwarding channel and the Logs view (docs/design/ui-ux-revamp.md,
 * "Logs redesign"; docs/ARCHITECTURE.md "Logs").
 *
 * File compatibility: the log file is JSON lines. Builds before this shape wrote
 * `{ts, level, context?, message}` with `level` one of info/warn/error. This shape
 * only ADDS fields (`source`, `event`, `scope`, `fields`) and the `debug` level, and
 * keeps `context` for a call that names one, so every line stays a JSON object with
 * the same four keys an older reader looks for. `parseLogLine` reads both: an old
 * line gets its source from its `context` (`sourceOfContext`).
 */

export const LOG_LEVELS = ['error', 'warn', 'info', 'debug'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/**
 * Stable source names. The design names seven; `app` is the process itself (an
 * uncaught exception, a crashed child process, crash dumps, startup), which is
 * none of them.
 */
export const LOG_SOURCES = ['connection', 'terminal', 'helper', 'agent', 'watch', 'settings', 'renderer', 'app'] as const;
export type LogSource = (typeof LOG_SOURCES)[number];

/** What kind of window `LogScope.window` names: a terminal tab (its backend id) or an agent tab (its agent id). */
export const LOG_WINDOW_KINDS = ['terminal', 'agent'] as const;
export type LogWindowKind = (typeof LOG_WINDOW_KINDS)[number];

/**
 * What an entry is about. Every part is optional; a view shows only what an entry has. `hostId`, `hostName`,
 * `windowKind` and `windowName` were added with Logs part 2 (package 15): additive keys, so an older build reads a
 * line that has them and a line without them still shows (the view finds the host from the project when it can).
 */
export interface LogScope {
  /** The host as the project's connection names it (a remote project's `host`). */
  host?: string;
  /** The host's stable id (`local`, or the host record's id): what the Logs view's host strip and filter key on. */
  hostId?: string;
  /** The host's display name when the entry was written. */
  hostName?: string;
  /** Project id. */
  project?: string;
  /** The project's label when the entry was written (ids are not names). */
  projectName?: string;
  /** The window (tab) the entry is about: a terminal's backend id, or an agent id (`windowKind` says which). */
  window?: string;
  windowKind?: LogWindowKind;
  /** The window's name when the entry was written. */
  windowName?: string;
  session?: string;
}

export type LogFieldValue = string | number | boolean | null;
export type LogFields = Record<string, LogFieldValue>;

export interface LogEntry {
  /** ISO-8601 time the entry was written. */
  ts: string;
  level: LogLevel;
  message: string;
  source: LogSource;
  /** The free-form tag a call named (older builds wrote only this). */
  context?: string;
  /** A stable dotted event name (`terminal.open.failed`). */
  event?: string;
  scope?: LogScope;
  fields?: LogFields;
}

/**
 * An entry a renderer sends to main. Main stamps the time and the `renderer`
 * source itself, bounds every part and redacts what looks like a secret
 * (electron/main/rendererLog.ts); nothing here is trusted as sent.
 */
export interface RendererLogInput {
  level: LogLevel;
  message: string;
  context?: string;
  event?: string;
  scope?: LogScope;
  fields?: LogFields;
}

/**
 * Read older entries from the log file. `before` is the oldest entry the view
 * holds: `ts` is its time and `skip` how many entries the view holds with that
 * same time (the file has them too, newest last).
 */
export interface LogsReadEarlierRequest {
  before?: { ts: string; skip: number };
  limit: number;
}

export interface LogsReadEarlierResult {
  /** Oldest first. */
  entries: LogEntry[];
  /** True when nothing older is left in the file (or what is kept of it). */
  reachedStart: boolean;
}

/** Narrow a log filter passed to the Logs window ("Show in Logs"). */
export interface LogsFilter {
  levels?: LogLevel[];
  sources?: LogSource[];
  project?: { id: string; name?: string };
  /** A host (the offline card, the Hosts dialog): its id, and its name for the line that says what is shown. */
  host?: { id: string; name?: string };
}

/**
 * Where "Go to window" and "Open Hosts" in the Logs view take the user, in the main window. The Logs window names a
 * project and a window only by id; the main window finds the tab itself and does nothing for one it does not have.
 */
export type LogsGoTo =
  | { target: 'window'; projectId: string; window?: string; windowKind?: LogWindowKind }
  | { target: 'hosts' };

const SOURCE_SET = new Set<string>(LOG_SOURCES);
const LEVEL_SET = new Set<string>(LOG_LEVELS);

export function isLogLevel(v: unknown): v is LogLevel {
  return typeof v === 'string' && LEVEL_SET.has(v);
}

export function isLogSource(v: unknown): v is LogSource {
  return typeof v === 'string' && SOURCE_SET.has(v);
}

/**
 * The source of an entry that names only a legacy context (every call written
 * before sources existed, and every line an older build wrote). One table, so a
 * context means the same source in the live buffer and when read from the file.
 */
const CONTEXT_SOURCES: Array<[RegExp, LogSource]> = [
  [/^(remote-connect|remote-disconnect|session-reaper|dev-env|ipc-eviction|power|ipc|ssh|connection)$/, 'connection'],
  [/^conn-machine\[/, 'connection'],
  [/^(tmux-control|remote-tmux-control|mux|terminal|run|callback|control-terminal|tmux)$/, 'terminal'],
  [/^(remote-helper|helper)$/, 'helper'],
  [/^agent$/, 'agent'],
  [/^watch$/, 'watch'],
  [/^settings$/, 'settings'],
  [/^renderer$/, 'renderer'],
];

export function sourceOfContext(context: string | undefined): LogSource {
  if (!context) return 'app';
  if (isLogSource(context)) return context;
  for (const [re, source] of CONTEXT_SOURCES) if (re.test(context)) return source;
  return 'app';
}

/** The free-text parts of a scope (`windowKind` is the one enumerated part). */
export const LOG_SCOPE_TEXT_KEYS = ['host', 'hostId', 'hostName', 'project', 'projectName', 'window', 'windowName', 'session'] as const;

export function isLogWindowKind(v: unknown): v is LogWindowKind {
  return v === 'terminal' || v === 'agent';
}

/** A scope as stored or sent: only known keys, text parts as non-empty strings (cut by `clip`), a known window kind. */
export function readLogScope(v: unknown, clip: (s: string) => string = (s) => s): LogScope | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const r = v as Record<string, unknown>;
  const out: LogScope = {};
  for (const k of LOG_SCOPE_TEXT_KEYS) {
    const value = Object.prototype.hasOwnProperty.call(r, k) ? r[k] : undefined;
    if (typeof value === 'string' && value) out[k] = clip(value);
  }
  if (isLogWindowKind(r['windowKind'])) out.windowKind = r['windowKind'];
  return Object.keys(out).length > 0 ? out : undefined;
}

const readScope = (v: unknown): LogScope | undefined => readLogScope(v);

function readFields(v: unknown): LogFields | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out: LogFields = {};
  for (const [k, value] of Object.entries(v as Record<string, unknown>)) {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') out[k] = value;
    else if (typeof value === 'number' && Number.isFinite(value)) out[k] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Read one entry as stored (a log-file line already parsed, or a pushed entry).
 * Null for anything that is not an entry. An entry from an older build has no
 * source: it is derived from its context.
 */
export function normalizeLogEntry(raw: unknown): LogEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r['ts'] !== 'string' || typeof r['message'] !== 'string') return null;
  const context = typeof r['context'] === 'string' && r['context'] ? r['context'] : undefined;
  const entry: LogEntry = {
    ts: r['ts'],
    level: isLogLevel(r['level']) ? r['level'] : 'info',
    message: r['message'],
    source: isLogSource(r['source']) ? r['source'] : sourceOfContext(context),
  };
  if (context) entry.context = context;
  if (typeof r['event'] === 'string' && r['event']) entry.event = r['event'];
  const scope = readScope(r['scope']);
  if (scope) entry.scope = scope;
  const fields = readFields(r['fields']);
  if (fields) entry.fields = fields;
  return entry;
}

/** One line of the log file (JSON); null for a blank, partial or foreign line. */
export function parseLogLine(line: string): LogEntry | null {
  const text = line.trim();
  if (!text.startsWith('{')) return null;
  try {
    return normalizeLogEntry(JSON.parse(text));
  } catch {
    return null;
  }
}

/** A filter from "Show in Logs", checked before it reaches the Logs window. */
export function normalizeLogsFilter(raw: unknown): LogsFilter | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const out: LogsFilter = {};
  if (Array.isArray(r['levels'])) {
    const levels = r['levels'].filter(isLogLevel);
    if (levels.length > 0) out.levels = levels;
  }
  if (Array.isArray(r['sources'])) {
    const sources = r['sources'].filter(isLogSource);
    if (sources.length > 0) out.sources = sources;
  }
  const project = r['project'];
  if (project && typeof project === 'object' && typeof (project as Record<string, unknown>)['id'] === 'string') {
    const p = project as Record<string, unknown>;
    out.project = { id: (p['id'] as string).slice(0, 200) };
    if (typeof p['name'] === 'string' && p['name']) out.project.name = p['name'].slice(0, 200);
  }
  const host = r['host'];
  if (host && typeof host === 'object' && typeof (host as Record<string, unknown>)['id'] === 'string' && (host as Record<string, unknown>)['id']) {
    const h = host as Record<string, unknown>;
    out.host = { id: (h['id'] as string).slice(0, 200) };
    if (typeof h['name'] === 'string' && h['name']) out.host.name = h['name'].slice(0, 200);
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** A "Go to window" or "Open Hosts" request from the Logs window, checked before main forwards it; null when not one. */
export function normalizeLogsGoTo(raw: unknown): LogsGoTo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r['target'] === 'hosts') return { target: 'hosts' };
  if (r['target'] !== 'window') return null;
  const projectId = r['projectId'];
  if (typeof projectId !== 'string' || !projectId || projectId.length > 200) return null;
  const out: LogsGoTo = { target: 'window', projectId };
  const window = r['window'];
  if (typeof window === 'string' && window && window.length <= 200) {
    out.window = window;
    if (isLogWindowKind(r['windowKind'])) out.windowKind = r['windowKind'];
  }
  return out;
}
