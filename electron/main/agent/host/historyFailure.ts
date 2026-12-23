/**
 * Why a resumed session's earlier conversation is not shown. A session with no transcript yet is
 * not a failure (nothing is said); anything else is one notice naming the reason in plain words,
 * with the technical detail (error class and message only, never a message body) in the log.
 */
import type { HarnessId } from '@shared/agent/types';
import { logger } from '../../logger';

/** too-large: over the reader's ceiling; helper-too-old: the host's helper predates the read. */
export type HistoryFailureReason = 'too-large' | 'helper-too-old' | 'unreadable';

export class HistoryReadError extends Error {
  constructor(
    readonly reason: HistoryFailureReason,
    message: string,
  ) {
    super(message);
    this.name = 'HistoryReadError';
  }
}

const REASON_CHARS = 160;

/**
 * One short line safe to show: the first line, without control or invisible format characters,
 * whitespace collapsed, clipped.
 */
export function shortReason(text: string): string {
  const line = (text.split(/\r?\n/, 1)[0] ?? '')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return line.length > REASON_CHARS ? `${line.slice(0, REASON_CHARS - 1)}…` : line;
}

/** The notice text for a failure. */
export function historyNoticeText(err: unknown): string {
  const reason = err instanceof HistoryReadError ? err.reason : 'unreadable';
  if (reason === 'too-large') return 'The earlier conversation is not shown: its transcript is too large to read';
  if (reason === 'helper-too-old') {
    return "The earlier conversation is not shown: this host's helper is too old to read it (reconnecting the project updates it)";
  }
  const detail = shortReason(err instanceof Error ? err.message : String(err));
  return `The earlier conversation could not be read: ${detail || 'unknown error'}`;
}

/** Logs why a session's history was not replayed and returns the notice to show. */
export function reportHistoryFailure(harness: HarnessId, sessionId: string, err: unknown): string {
  const kind = err instanceof HistoryReadError ? `${err.name}(${err.reason})` : err instanceof Error ? err.name : typeof err;
  const message = shortReason(err instanceof Error ? err.message : String(err));
  logger.warn(`${harness} history of session ${sessionId} not replayed: ${kind}: ${message}`, 'agent');
  return historyNoticeText(err);
}
