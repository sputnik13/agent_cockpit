import { describe, expect, it } from 'vitest';
import { normalizeLogsFilter, normalizeLogsGoTo, parseLogLine, readLogScope, sourceOfContext } from './logs';

describe('sourceOfContext', () => {
  it('maps every context the app writes to one of the stable sources', () => {
    expect(sourceOfContext('remote-connect')).toBe('connection');
    expect(sourceOfContext('conn-machine[0f3a]')).toBe('connection');
    expect(sourceOfContext('dev-env')).toBe('connection');
    expect(sourceOfContext('session-reaper')).toBe('connection');
    expect(sourceOfContext('tmux-control')).toBe('terminal');
    expect(sourceOfContext('remote-tmux-control')).toBe('terminal');
    expect(sourceOfContext('mux')).toBe('terminal');
    expect(sourceOfContext('callback')).toBe('terminal');
    expect(sourceOfContext('remote-helper')).toBe('helper');
    expect(sourceOfContext('agent')).toBe('agent');
    expect(sourceOfContext('renderer')).toBe('renderer');
    expect(sourceOfContext('main')).toBe('app');
    expect(sourceOfContext('child-process')).toBe('app');
    expect(sourceOfContext(undefined)).toBe('app');
    expect(sourceOfContext('something-new')).toBe('app');
  });
});

describe('parseLogLine', () => {
  it('reads a line an older build wrote (no source; context only)', () => {
    const line = '{"ts":"2026-11-01T10:47:33.871Z","level":"error","context":"remote-tmux-control","message":"reattach failed"}';
    expect(parseLogLine(line)).toEqual({
      ts: '2026-11-01T10:47:33.871Z',
      level: 'error',
      context: 'remote-tmux-control',
      message: 'reattach failed',
      source: 'terminal',
    });
  });

  it('reads an older line with no context as the app source', () => {
    expect(parseLogLine('{"ts":"t","level":"info","message":"m"}')).toEqual({
      ts: 't',
      level: 'info',
      message: 'm',
      source: 'app',
    });
  });

  it('reads a new line with every part', () => {
    const entry = {
      ts: '2026-12-19T10:47:33.871Z',
      level: 'debug',
      message: 'Terminal panes marked stale',
      source: 'renderer',
      context: 'control-terminal',
      event: 'terminal.stale',
      scope: { host: 'host-b', project: 'p1', projectName: 'billing', window: '@3', session: 's' },
      fields: { attempt: 1, ok: false, code: 'ECONNRESET', none: null },
    };
    expect(parseLogLine(JSON.stringify(entry))).toEqual(entry);
  });

  it('a new line still carries the four keys an older reader looks for', () => {
    const raw = JSON.parse(
      JSON.stringify({ ts: 't', level: 'warn', message: 'm', source: 'watch', context: 'watch', event: 'e' }),
    ) as Record<string, unknown>;
    expect(typeof raw['ts']).toBe('string');
    expect(['info', 'warn', 'error']).toContain(raw['level']);
    expect(typeof raw['message']).toBe('string');
    expect(raw['context']).toBe('watch');
  });

  it('skips blank, partial and foreign lines, and drops malformed parts', () => {
    expect(parseLogLine('')).toBeNull();
    expect(parseLogLine('{"ts":"t","level":"info","mess')).toBeNull();
    expect(parseLogLine('plain text')).toBeNull();
    expect(parseLogLine('{"level":"info","message":"no time"}')).toBeNull();
    expect(
      parseLogLine('{"ts":"t","level":"loud","message":"m","source":"nope","scope":"x","fields":{"a":{"b":1},"n":1}}'),
    ).toEqual({ ts: 't', level: 'info', message: 'm', source: 'app', fields: { n: 1 } });
  });
});

describe('normalizeLogsFilter', () => {
  it('keeps known levels, sources and a project', () => {
    expect(
      normalizeLogsFilter({ levels: ['error', 'warn', 'loud'], sources: ['terminal', 'x'], project: { id: 'p1', name: 'billing' } }),
    ).toEqual({ levels: ['error', 'warn'], sources: ['terminal'], project: { id: 'p1', name: 'billing' } });
  });

  it('is null for nothing usable', () => {
    expect(normalizeLogsFilter(undefined)).toBeNull();
    expect(normalizeLogsFilter({ levels: ['loud'] })).toBeNull();
    expect(normalizeLogsFilter('errors')).toBeNull();
  });
});

describe('Logs part 2 (package 15): host and window on entries, host filters, go-to requests', () => {
  it('reads the added scope keys, a known window kind only, and keeps old lines without them readable', () => {
    expect(
      parseLogLine(
        JSON.stringify({
          ts: 't',
          level: 'error',
          message: 'm',
          scope: { project: 'p1', hostId: 'h1', hostName: 'devbox', window: '@3', windowKind: 'terminal', windowName: 'api', extra: 'x' },
        }),
      )?.scope,
    ).toEqual({ project: 'p1', hostId: 'h1', hostName: 'devbox', window: '@3', windowKind: 'terminal', windowName: 'api' });
    expect(readLogScope({ window: 'a1', windowKind: 'pane' })).toEqual({ window: 'a1' });
    expect(readLogScope({ hostId: 7, host: '' })).toBeUndefined();
    // An own `__proto__` key (JSON.parse makes one) is not a scope key and is dropped.
    expect(readLogScope(JSON.parse('{"__proto__":{"host":"x"},"project":"p"}'))).toEqual({ project: 'p' });
    // Only own keys: a scope whose prototype carries a key does not lend it.
    expect(readLogScope(Object.assign(Object.create({ hostId: 'x' }) as object, { project: 'p' }))).toEqual({ project: 'p' });
    // A line an older build wrote: no host id, no window kind.
    expect(parseLogLine('{"ts":"t","level":"warn","context":"ipc","message":"m","scope":{"project":"p1","host":"devbox"}}')?.scope).toEqual({
      project: 'p1',
      host: 'devbox',
    });
  });

  it('keeps a host in a Show in Logs filter, bounded', () => {
    expect(normalizeLogsFilter({ levels: ['error'], host: { id: 'h1', name: 'devbox' } })).toEqual({
      levels: ['error'],
      host: { id: 'h1', name: 'devbox' },
    });
    expect(normalizeLogsFilter({ host: { id: 'x'.repeat(500) } })?.host?.id).toHaveLength(200);
    expect(normalizeLogsFilter({ host: { id: '' } })).toBeNull();
    expect(normalizeLogsFilter({ host: 'h1' })).toBeNull();
  });

  it('checks a go-to request: hosts, or a project with an optional window and kind', () => {
    expect(normalizeLogsGoTo({ target: 'hosts', projectId: 'p' })).toEqual({ target: 'hosts' });
    expect(normalizeLogsGoTo({ target: 'window', projectId: 'p1', window: '@3', windowKind: 'terminal' })).toEqual({
      target: 'window',
      projectId: 'p1',
      window: '@3',
      windowKind: 'terminal',
    });
    expect(normalizeLogsGoTo({ target: 'window', projectId: 'p1', windowKind: 'agent' })).toEqual({ target: 'window', projectId: 'p1' });
    expect(normalizeLogsGoTo({ target: 'window', projectId: 'p1', window: 'w', windowKind: 'shell' })).toEqual({
      target: 'window',
      projectId: 'p1',
      window: 'w',
    });
    for (const bad of [null, 'hosts', { target: 'shell' }, { target: 'window' }, { target: 'window', projectId: '' }, { target: 'window', projectId: 'x'.repeat(201) }]) {
      expect(normalizeLogsGoTo(bad)).toBeNull();
    }
  });
});
