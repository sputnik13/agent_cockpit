import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logger, getBuffer, subscribe, LOG_CAP, record } from './logger';
import { parseLogLine } from '@shared/logs';

// Silence console output during tests.
beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  // Clear the shared buffer between tests by draining it.
  // The buffer is module-level state; we drain it by replacing entries.
  const buf = getBuffer();
  buf.splice(0, buf.length);
  // Actually the buffer ref returned is a copy; we need to clear the real one.
  // Re-import trick: just log enough to observe the ring-buffer capping behavior,
  // and accept that earlier test entries linger (isolation per test block).
});

describe('logger ring buffer', () => {
  it('adds entries and getBuffer returns a snapshot', () => {
    logger.info('hello world', 'test-ctx');
    const buf = getBuffer();
    const entry = buf.find((e) => e.message === 'hello world');
    expect(entry).toBeDefined();
    expect(entry!.level).toBe('info');
    expect(entry!.context).toBe('test-ctx');
    expect(entry!.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('stores warn and error levels correctly', () => {
    logger.warn('a warning', 'ctx');
    logger.error('an error');
    const buf = getBuffer();
    const w = buf.find((e) => e.message === 'a warning');
    const e = buf.find((e) => e.message === 'an error');
    expect(w?.level).toBe('warn');
    expect(e?.level).toBe('error');
    expect(e?.context).toBeUndefined();
  });

  it('calls the matching console method', () => {
    logger.info('info-msg', 'ctx');
    logger.warn('warn-msg');
    logger.error('err-msg', 'ctx');
    expect(console.info).toHaveBeenCalledWith('[ctx] info-msg');
    expect(console.warn).toHaveBeenCalledWith('warn-msg');
    expect(console.error).toHaveBeenCalledWith('[ctx] err-msg');
  });

  it('notifies subscribers on each entry', () => {
    const received: string[] = [];
    const off = subscribe((e) => received.push(e.message));
    logger.info('sub-test-1');
    logger.warn('sub-test-2');
    off();
    logger.info('sub-test-3');
    expect(received).toContain('sub-test-1');
    expect(received).toContain('sub-test-2');
    expect(received).not.toContain('sub-test-3');
  });

  it('subscriber errors do not propagate', () => {
    const off = subscribe(() => {
      throw new Error('subscriber exploded');
    });
    expect(() => logger.info('boom-test')).not.toThrow();
    off();
  });
});

describe('logger ring buffer cap', () => {
  it('holds 5000 entries and drops the oldest', () => {
    expect(LOG_CAP).toBe(5000);
    // The buffer is shared across tests: add more than a full buffer.
    const needed = LOG_CAP + 10;
    for (let i = 0; i < needed; i++) {
      logger.info(`cap-test-${i}`);
    }
    const buf = getBuffer();
    expect(buf.length).toBe(LOG_CAP);
    expect(buf.at(-1)?.message).toBe(`cap-test-${needed - 1}`);
    expect(buf[0]?.message).toBe('cap-test-10');
  });
});

describe('structured entries', () => {
  it('derives a stable source from a legacy context', () => {
    logger.warn('dev-env uncapped', 'dev-env');
    logger.info('channel opening', 'remote-tmux-control');
    logger.info('uploading', 'remote-helper');
    logger.error('crashed', 'main');
    const buf = getBuffer();
    expect(buf.find((e) => e.message === 'dev-env uncapped')?.source).toBe('connection');
    expect(buf.find((e) => e.message === 'channel opening')?.source).toBe('terminal');
    expect(buf.find((e) => e.message === 'uploading')?.source).toBe('helper');
    expect(buf.find((e) => e.message === 'crashed')?.source).toBe('app');
  });

  it('keeps the source, event, scope and named fields a call gives', () => {
    logger.error('Reattach failed: the connection was reset', {
      source: 'terminal',
      context: 'remote-tmux-control',
      event: 'terminal.reattach.failed',
      scope: { project: 'p1', projectName: 'billing', host: 'host-b' },
      fields: { attempt: 1, code: 'ECONNRESET', retrying: true },
    });
    const e = getBuffer().find((x) => x.event === 'terminal.reattach.failed');
    expect(e).toMatchObject({
      level: 'error',
      source: 'terminal',
      context: 'remote-tmux-control',
      scope: { project: 'p1', projectName: 'billing', host: 'host-b' },
      fields: { attempt: 1, code: 'ECONNRESET', retrying: true },
    });
    expect(console.error).toHaveBeenCalledWith('[remote-tmux-control] Reattach failed: the connection was reset');
  });

  it('has a debug level that mirrors to console.debug', () => {
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    logger.debug('fine detail', { source: 'watch' });
    const e = getBuffer().find((x) => x.message === 'fine detail');
    expect(e?.level).toBe('debug');
    expect(e?.source).toBe('watch');
    expect(e?.context).toBeUndefined();
    expect(console.debug).toHaveBeenCalledWith('fine detail');
  });

  it('records a prebuilt entry and notifies subscribers', () => {
    const got: string[] = [];
    const off = subscribe((e) => got.push(`${e.source}:${e.message}`));
    record({ ts: new Date().toISOString(), level: 'warn', source: 'renderer', message: 'from a window' });
    off();
    expect(got).toEqual(['renderer:from a window']);
  });

  it('writes an entry that reads back the same from a log-file line', () => {
    logger.warn('round trip', { source: 'agent', event: 'agent.x', scope: { session: 's1' }, fields: { n: 2 } });
    const e = getBuffer().find((x) => x.message === 'round trip')!;
    expect(parseLogLine(JSON.stringify(e))).toEqual(e);
  });
});
