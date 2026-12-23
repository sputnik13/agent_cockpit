/**
 * Central main-process logger. Provides structured log entries with a ring
 * buffer (capped at LOG_CAP entries) and a subscriber model so the IPC layer
 * can push entries to all renderer windows and the file sink can persist them.
 *
 * Entry shape: src/shared/logs.ts (time, level, a stable source, an optional
 * scope, an event name, a message and named fields). Two call forms:
 * - `logger.warn(message, context)`: the form every call used before sources;
 *   the source is derived from the context (`sourceOfContext`).
 * - `logger.warn(message, { source, event, scope, fields, context? })`.
 *
 * Design constraints:
 * - log() ALSO calls console[level] so existing terminal stdout is unchanged.
 * - Never log raw pane %output bytes or typed input; callers log structured
 *   messages only.
 * - Subscribers receive each new entry synchronously (no buffering delay).
 */
import { sourceOfContext, type LogEntry, type LogFields, type LogLevel, type LogScope, type LogSource } from '@shared/logs';

export type { LogEntry, LogLevel } from '@shared/logs';

export interface LogInput {
  source?: LogSource;
  context?: string;
  event?: string;
  scope?: LogScope;
  fields?: LogFields;
}

type LogSubscriber = (entry: LogEntry) => void;

/** Entries held in memory for the Logs window; older ones stay in the log file. */
export const LOG_CAP = 5000;

const buffer: LogEntry[] = [];
const subscribers = new Set<LogSubscriber>();

/** Subscribe to new log entries. Returns an unsubscribe function. */
export function subscribe(handler: LogSubscriber): () => void {
  subscribers.add(handler);
  return () => subscribers.delete(handler);
}

/** Return a snapshot of the current ring buffer. */
export function getBuffer(): LogEntry[] {
  return buffer.slice();
}

function pushEntry(entry: LogEntry): void {
  buffer.push(entry);
  if (buffer.length > LOG_CAP) {
    buffer.splice(0, buffer.length - LOG_CAP);
  }
  for (const s of subscribers) {
    try {
      s(entry);
    } catch {
      // never let a subscriber error break the log path
    }
  }
}

/** Build the entry a call describes, stamped now. */
export function makeEntry(level: LogLevel, message: string, input: string | LogInput | undefined): LogEntry {
  const opts: LogInput = typeof input === 'string' ? { context: input } : (input ?? {});
  const entry: LogEntry = {
    ts: new Date().toISOString(),
    level,
    message,
    source: opts.source ?? sourceOfContext(opts.context),
  };
  if (opts.context) entry.context = opts.context;
  if (opts.event) entry.event = opts.event;
  if (opts.scope && Object.keys(opts.scope).length > 0) entry.scope = opts.scope;
  if (opts.fields && Object.keys(opts.fields).length > 0) entry.fields = opts.fields;
  return entry;
}

/** Add an entry (already built, e.g. one forwarded by a renderer) to the stream. */
export function record(entry: LogEntry): void {
  pushEntry(entry);
  // Mirror to console so existing terminal stdout is unchanged.
  const tag = entry.context ? `[${entry.context}] ` : '';
  const line = `${tag}${entry.message}`;
  if (entry.level === 'error') console.error(line);
  else if (entry.level === 'warn') console.warn(line);
  else if (entry.level === 'debug') console.debug(line);
  else console.info(line);
}

function log(level: LogLevel, message: string, input?: string | LogInput): void {
  record(makeEntry(level, message, input));
}

export const logger = {
  debug: (message: string, input?: string | LogInput): void => log('debug', message, input),
  info: (message: string, input?: string | LogInput): void => log('info', message, input),
  warn: (message: string, input?: string | LogInput): void => log('warn', message, input),
  error: (message: string, input?: string | LogInput): void => log('error', message, input),
};
