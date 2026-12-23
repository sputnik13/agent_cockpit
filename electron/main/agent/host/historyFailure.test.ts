import { describe, expect, it } from 'vitest';
import { getBuffer } from '../../logger';
import { HistoryReadError, historyNoticeText, reportHistoryFailure, shortReason } from './historyFailure';

describe('history failure notices', () => {
  it('names the reason in plain words', () => {
    expect(historyNoticeText(new HistoryReadError('too-large', 'x'))).toBe(
      'The earlier conversation is not shown: its transcript is too large to read',
    );
    expect(historyNoticeText(new HistoryReadError('helper-too-old', 'x'))).toMatch(/helper is too old to read it/);
    expect(historyNoticeText(new HistoryReadError('unreadable', 'open: permission denied'))).toBe(
      'The earlier conversation could not be read: open: permission denied',
    );
    expect(historyNoticeText(new Error('boom'))).toBe('The earlier conversation could not be read: boom');
    expect(historyNoticeText(new Error(''))).toBe('The earlier conversation could not be read: unknown error');
  });

  it('keeps a reason to one short, plain line', () => {
    expect(shortReason('first line\nsecond line')).toBe('first line');
    expect(shortReason('a\u0007b‮c​d\t e')).toBe('a b c d e');
    const long = shortReason('x'.repeat(500));
    expect(long).toHaveLength(160);
    expect(long.endsWith('…')).toBe(true);
  });

  it('logs the error class and message, and returns the notice', () => {
    const before = getBuffer().length;
    const text = reportHistoryFailure('claude', 'S-1', new HistoryReadError('too-large', 'the transcript is too large to replay'));
    expect(text).toMatch(/too large/);
    const logged = getBuffer().slice(before);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({
      level: 'warn',
      context: 'agent',
      message: 'claude history of session S-1 not replayed: HistoryReadError(too-large): the transcript is too large to replay',
    });
  });
});
