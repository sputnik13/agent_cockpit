import { describe, expect, it } from 'vitest';
import type { LogEntry } from '@shared/logs';
import type { ViewEntry } from '../providerClient/logsStore';
import type { HostInfo } from '@shared/hosts';
import {
  collapse,
  defaultFilter,
  describeFilter,
  entryHostKey,
  hostLookup,
  hostProblemCounts,
  problemWords,
  summarizeFilter,
  entryJson,
  entryText,
  filterFrom,
  levelCounts,
  matches,
  replaceHome,
  timeFloor,
} from './logModel';

let seq = 0;
function entry(over: Partial<LogEntry> = {}): ViewEntry {
  seq += 1;
  return { ts: '2026-12-19T10:00:00.000Z', level: 'info', source: 'app', message: 'm', seq, ...over };
}

describe('replaceHome', () => {
  it('replaces the home directory where it starts a path', () => {
    expect(replaceHome('open /Users/ana/dev/x failed; cwd /Users/ana', '/Users/ana')).toBe('open ~/dev/x failed; cwd ~');
  });

  it('replaces only where a path starts, never inside another path', () => {
    expect(replaceHome('backup at /Volumes/bk/Users/ana/x', '/Users/ana')).toBe('backup at /Volumes/bk/Users/ana/x');
    expect(replaceHome('cwd=/Users/ana/x "/Users/ana/y" (/Users/ana) file:/Users/ana/z', '/Users/ana')).toBe(
      'cwd=~/x "~/y" (~) file:~/z',
    );
    expect(replaceHome('ls>/Users/ana/a;/Users/ana/b|/Users/ana/c&/Users/ana/d', '/Users/ana')).toBe('ls>~/a;~/b|~/c&~/d');
  });

  it('never replaces inside a longer name', () => {
    expect(replaceHome('/Users/anabel/x and /Users/ana.bak', '/Users/ana')).toBe('/Users/anabel/x and /Users/ana.bak');
  });

  it('leaves text alone without a usable home', () => {
    expect(replaceHome('/x', null)).toBe('/x');
    expect(replaceHome('/x', '/')).toBe('/x');
  });

  it('treats the home as literal text, not a pattern', () => {
    expect(replaceHome('/home/a+b/x /home/aab/x', '/home/a+b')).toBe('~/x /home/aab/x');
  });
});

describe('collapse', () => {
  it('folds identical consecutive entries into one row with a count', () => {
    const a1 = entry({ message: 'retry' });
    const a2 = entry({ message: 'retry', ts: '2026-12-19T10:00:01.000Z' });
    const b = entry({ message: 'other' });
    const a3 = entry({ message: 'retry' });
    const rows = collapse([a1, a2, b, a3]);
    expect(rows.map((r) => r.count)).toEqual([2, 1, 1]);
    expect(rows[0]!.key).toBe(a1.seq);
    expect(rows[0]!.last).toBe(a2);
  });

  it('keeps entries apart when level, project or fields differ', () => {
    const rows = collapse([
      entry({ message: 'x' }),
      entry({ message: 'x', level: 'warn' }),
      entry({ message: 'x', level: 'warn', scope: { project: 'p' } }),
      entry({ message: 'x', level: 'warn', scope: { project: 'p' }, fields: { n: 1 } }),
    ]);
    expect(rows).toHaveLength(4);
  });
});

describe('matches and levelCounts', () => {
  const now = new Date('2026-12-19T10:30:00.000Z');

  it('filters by level, source, project, host, time and search', () => {
    const f = { ...defaultFilter(), sources: new Set(['connection' as const]), project: 'p1', search: 'timeout' };
    const hit = entry({ source: 'connection', scope: { project: 'p1' }, message: 'SSH Timeout' });
    expect(matches(hit, f, null)).toBe(true);
    expect(matches({ ...hit, source: 'terminal' }, f, null)).toBe(false);
    expect(matches({ ...hit, scope: { project: 'p2' } }, f, null)).toBe(false);
    expect(matches({ ...hit, level: 'debug' }, f, null)).toBe(false);
    expect(matches({ ...hit, message: 'ok' }, f, null)).toBe(false);
    // Search reaches fields too.
    expect(matches({ ...hit, message: 'ok', fields: { reason: 'timeout' } }, f, null)).toBe(true);
    expect(matches(hit, { ...f, host: 'devbox' }, null)).toBe(false);
    const floor = timeFloor('15m', now);
    expect(matches({ ...hit, ts: '2026-12-19T10:00:00.000Z' }, f, floor)).toBe(false);
    expect(matches({ ...hit, ts: '2026-12-19T10:20:00.000Z' }, f, floor)).toBe(true);
  });

  it('counts each level among entries the other filters show', () => {
    const entries = [entry({ level: 'error' }), entry({ level: 'debug' }), entry({ level: 'debug', message: 'zz' })];
    const counts = levelCounts(entries, { ...defaultFilter(), search: 'm' }, null);
    expect(counts).toEqual({ error: 1, warn: 0, info: 0, debug: 1 });
  });

  it('hides Debug by default', () => {
    expect(defaultFilter().levels.has('debug')).toBe(false);
    expect(defaultFilter().levels.has('info')).toBe(true);
  });
});

describe('Show in Logs filters', () => {
  it('builds the view filter and says what it shows', () => {
    const asked = { levels: ['error' as const, 'warn' as const], project: { id: 'p1', name: 'cockpit' } };
    const f = filterFrom(asked);
    expect([...f.levels].sort()).toEqual(['error', 'warn']);
    expect(f.project).toBe('p1');
    expect(describeFilter(asked)).toBe('Showing errors and warnings about cockpit');
    expect(describeFilter({ sources: ['renderer'] })).toBe('Showing entries from renderer');
  });
});

describe('entry text', () => {
  it('copies as text and JSON with the home directory replaced', () => {
    const e = entry({
      level: 'error',
      source: 'terminal',
      message: 'cannot open /Users/ana/x',
      event: 'terminal.open.failed',
      scope: { projectName: 'cockpit', host: 'devbox' },
      fields: { reason: 'no such file' },
    });
    const text = entryText(e, '/Users/ana');
    expect(text).toContain('ERROR terminal [cockpit @devbox] cannot open ~/x');
    expect(text).toContain('event=terminal.open.failed reason="no such file"');
    const json = JSON.parse(entryJson(e, '/Users/ana')) as Record<string, unknown>;
    expect(json.message).toBe('cannot open ~/x');
    expect(json).not.toHaveProperty('seq');
  });
});

describe('hosts on entries (package 15)', () => {
  const host = (over: Partial<HostInfo>): HostInfo => ({
    hostId: 'h1',
    kind: 'remote',
    name: 'devbox',
    named: false,
    shortCode: 'dev',
    hue: 1,
    address: 'ana@devbox.lan:22',
    addressFields: { user: 'ana', host: 'devbox.lan', port: 22 },
    target: null,
    identityFile: null,
    state: 'connected',
    detail: null,
    since: null,
    projectIds: ['p1'],
    ...over,
  });
  const lookup = hostLookup([
    host({}),
    host({ hostId: 'local', kind: 'local', name: 'This computer', shortCode: 'loc', hue: null, address: null, projectIds: ['p2'] }),
  ]);

  it('finds an entry\'s host by the id it carries, else its project, else the host name it gave', () => {
    expect(entryHostKey(entry({ scope: { hostId: 'gone' } }), lookup)).toBe('gone');
    expect(entryHostKey(entry({ scope: { project: 'p1' } }), lookup)).toBe('h1');
    expect(entryHostKey(entry({ scope: { project: 'p2' } }), lookup)).toBe('local');
    expect(entryHostKey(entry({ scope: { host: 'devbox.lan' } }), lookup)).toBe('h1');
    expect(entryHostKey(entry({ scope: { host: 'other' } }), lookup)).toBe('name:other');
    expect(entryHostKey(entry({ scope: { project: 'p9' } }), lookup)).toBeNull();
    expect(entryHostKey(entry({}), lookup)).toBeNull();
  });

  it('filters by host key, so an old entry without a host id matches its host through its project', () => {
    const f = { ...defaultFilter(), host: 'h1' };
    expect(matches(entry({ scope: { project: 'p1' } }), f, null, false, lookup)).toBe(true);
    expect(matches(entry({ scope: { hostId: 'h1' } }), f, null, false, lookup)).toBe(true);
    expect(matches(entry({ scope: { project: 'p2' } }), f, null, false, lookup)).toBe(false);
    expect(matches(entry({}), f, null, false, lookup)).toBe(false);
  });

  it('counts errors and warnings per host and says them in words', () => {
    const counts = hostProblemCounts(
      [
        entry({ level: 'error', scope: { project: 'p1' } }),
        entry({ level: 'warn', scope: { hostId: 'h1' } }),
        entry({ level: 'warn', scope: { project: 'p1' } }),
        entry({ level: 'info', scope: { project: 'p1' } }),
        entry({ level: 'error' }),
      ],
      lookup,
    );
    expect(counts.get('h1')).toEqual({ errors: 1, warnings: 2 });
    expect(counts.size).toBe(1);
    expect(problemWords(counts.get('h1'))).toBe('1 error, 2 warnings');
    expect(problemWords({ errors: 2, warnings: 0 })).toBe('2 errors');
    expect(problemWords(undefined)).toBe('');
  });

  it('opens on a host filter from the offline card or Hosts, and says so', () => {
    const asked = { levels: ['error', 'warn'] as Array<'error' | 'warn'>, host: { id: 'h1', name: 'devbox' } };
    expect(filterFrom(asked).host).toBe('h1');
    expect(describeFilter(asked)).toBe('Showing errors and warnings on devbox');
    expect(summarizeFilter({ ...defaultFilter(), host: 'h1' }, (id) => id, () => 'devbox')).toContain('host devbox');
  });

  it('writes host and window names into copied text', () => {
    const text = entryText(
      entry({ message: 'gone', scope: { projectName: 'api', host: 'devbox.lan', hostName: 'devbox', window: '@3', windowName: 'server' } }),
      null,
    );
    expect(text).toContain('[api @devbox server]');
  });
});
