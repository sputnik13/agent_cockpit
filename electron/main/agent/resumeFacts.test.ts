import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { conversedBefore, fileResumeFacts, MAX_AGENTS_PER_PROJECT, MAX_FILE_BYTES, memoryResumeFacts } from './resumeFacts';

const PROFILE = '0123456789abcdef';
const OTHER = 'fedcba9876543210';
const facts = { harness: 'claude' as const, cwd: '/r', sessionId: null };

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'resume-facts-'));
  file = join(dir, 'agent-pane-resume.json');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('the resume facts file', () => {
  it('keeps an unreadable file aside instead of replacing it (another profile\'s entries survive)', () => {
    const broken = '{"version":1,"profiles":{"' + OTHER + '":{"p":{"a":{"harness":"codex","cwd":"/x"'; // truncated
    writeFileSync(file, broken);
    const store = fileResumeFacts(() => file, () => PROFILE);
    expect(store.agents('p')).toEqual([]);
    store.record('p', 'agent-1', facts);
    const aside = readdirSync(dir).filter((n) => n.startsWith('agent-pane-resume.json.corrupt-'));
    expect(aside).toHaveLength(1);
    expect(readFileSync(join(dir, aside[0]!), 'utf8')).toBe(broken);
    expect(JSON.parse(readFileSync(file, 'utf8')).profiles[PROFILE].p['agent-1'].harness).toBe('claude');
  });

  it('writes through a uniquely named temporary file (a fixed temporary name that is taken does not block it)', () => {
    mkdirSync(`${file}.tmp`); // a leftover at the old fixed name
    const store = fileResumeFacts(() => file, () => PROFILE);
    store.record('p', 'agent-1', facts);
    expect(JSON.parse(readFileSync(file, 'utf8')).profiles[PROFILE].p['agent-1']).toBeTruthy();
    expect(readdirSync(dir).filter((n) => n.endsWith('.tmp') && n !== 'agent-pane-resume.json.tmp')).toEqual([]);
  });

  (process.platform === 'win32' ? it.skip : it)('writes the file private, mode 0600', () => {
    const store = fileResumeFacts(() => file, () => PROFILE);
    store.record('p', 'agent-1', facts);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('ignores __proto__ and other non-plain keys and values, and pollutes nothing', () => {
    writeFileSync(
      file,
      `{"version":1,"profiles":{"__proto__":{"p":{"x":{"harness":"claude","cwd":"/r"}}},"${PROFILE}":{"__proto__":{"polluted":true},"p":{"__proto__":{"harness":"claude","cwd":"/r"},"constructor":{"harness":"claude","cwd":"/r"},"ok-agent":{"harness":"claude","cwd":"/r"},"arr":[1]}}}}`,
    );
    const store = fileResumeFacts(() => file, () => PROFILE);
    expect(store.agents('p')).toEqual(['ok-agent']);
    expect(store.agents('__proto__')).toEqual([]);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    store.record('__proto__', 'a', facts);
    store.record('p', '__proto__', facts);
    expect(store.agents('__proto__')).toEqual([]);
    expect(store.agents('p')).toEqual(['ok-agent']);
  });

  it('drops this profile\'s entries of projects that no longer exist, never another profile\'s', () => {
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        profiles: {
          [PROFILE]: { kept: { a: { ...facts } }, removed: { b: { ...facts } } },
          [OTHER]: { removed: { c: { ...facts } } },
        },
      }),
    );
    const store = fileResumeFacts(() => file, () => PROFILE, { projects: () => ['kept'] });
    expect(store.agents('kept')).toEqual(['a']);
    expect(store.agents('removed')).toEqual([]);
    const written = JSON.parse(readFileSync(file, 'utf8'));
    expect(Object.keys(written.profiles[PROFILE])).toEqual(['kept']);
    expect(written.profiles[OTHER].removed.c).toBeTruthy();
  });

  it('keeps conversed and closed marks across later records and a reread', () => {
    const store = fileResumeFacts(() => file, () => PROFILE);
    store.record('p', 'agent-1', facts);
    store.noteTurn('p', 'agent-1');
    store.markClosed('p', 'agent-1');
    store.record('p', 'agent-1', { ...facts, sessionId: 'session-12345678' });
    const reread = fileResumeFacts(() => file, () => PROFILE);
    expect(reread.get('p', 'agent-1')).toEqual({ ...facts, sessionId: 'session-12345678', conversed: true });
    expect(reread.isClosed('p', 'agent-1')).toBe(true);
    // Only an agent with an entry is marked.
    reread.noteTurn('p', 'nobody');
    reread.markClosed('p', 'nobody');
    expect(reread.agents('p')).toEqual(['agent-1']);
  });
});

describe('the memory of a project\'s agent tabs (the same file)', () => {
  const codex = { harness: 'codex' as const, cwd: '/srv/app', sessionId: 'thread-12345678' };

  it('remembers a tab with its title across a reread, and lists only tabs, oldest first', () => {
    const store = fileResumeFacts(() => file, () => PROFILE);
    store.openTab('p', 'agent-1', { ...codex, title: 'Fix the build' }, 'new');
    store.record('p', 'pane-only', facts); // a pane's resume facts are not a tab
    store.openTab('p', 'agent-2', { ...facts, title: 'Second' }, 'new');
    store.openTab('other', 'agent-3', codex, 'new');
    const reread = fileResumeFacts(() => file, () => PROFILE);
    expect(reread.tabs('p').map((t) => [t.agentId, t.title])).toEqual([
      ['agent-1', 'Fix the build'],
      ['agent-2', 'Second'],
    ]);
    expect(reread.entry('p', 'agent-1')).toEqual({ ...codex, agentId: 'agent-1', tab: true, title: 'Fix the build', halted: null, tries: 0 });
    expect(reread.entry('p', 'pane-only')).toMatchObject({ tab: false, title: null });
    expect(reread.entry('p', 'nobody')).toBeNull();
    // The facts every earlier reader used are unchanged by the tab marks.
    expect(reread.get('p', 'agent-1')).toEqual(codex);
  });

  it('a file written before the tab memory reads as panes without a tab, and nothing in it is lost on the next write', () => {
    const before = { version: 1, profiles: { [PROFILE]: { p: { old: { harness: 'claude', cwd: '/r', sessionId: 'session-12345678', conversed: true } } } } };
    writeFileSync(file, JSON.stringify(before));
    const store = fileResumeFacts(() => file, () => PROFILE);
    expect(store.tabs('p')).toEqual([]);
    expect(store.get('p', 'old')).toEqual({ harness: 'claude', cwd: '/r', sessionId: 'session-12345678', conversed: true });
    // Such an entry was only ever written for an agent that had a pane.
    expect(store.mayHavePane('p', 'old')).toBe(true);
    store.openTab('p', 'new-agent', codex, 'new');
    const written = JSON.parse(readFileSync(file, 'utf8'));
    expect(written.version).toBe(1);
    expect(written.profiles[PROFILE].p.old).toEqual(before.profiles[PROFILE].p.old);
    expect(written.profiles[PROFILE].p['new-agent']).toEqual({ ...codex, tab: true });
  });

  it('keeps the tab memory through a pane\'s own record, a turn and a session id', () => {
    const store = memoryResumeFacts();
    store.openTab('p', 'a', { harness: 'codex', cwd: '/srv/app', sessionId: null, title: 'T' }, 'new');
    store.mark('p', 'a', { tries: 2, halted: 'why' });
    store.record('p', 'a', codex);
    store.noteTurn('p', 'a');
    expect(store.entry('p', 'a')).toEqual({ ...codex, conversed: true, agentId: 'a', tab: true, title: 'T', halted: 'why', tries: 2 });
  });

  it('a start that worked clears why it was halted and its attempts; a found session keeps them', () => {
    const store = memoryResumeFacts();
    store.openTab('p', 'a', { ...codex, title: 'T' }, 'new');
    store.mark('p', 'a', { tries: 2, halted: 'it could not be started again: no' });
    store.openTab('p', 'a', codex); // found in the helper's list
    expect(store.entry('p', 'a')).toMatchObject({ tries: 2, halted: 'it could not be started again: no', title: 'T' });
    store.openTab('p', 'a', codex, 'resumed');
    expect(store.entry('p', 'a')).toMatchObject({ tries: 0, halted: null, title: 'T' });
  });

  it('a new harness session under the same agent id replaces the session id and what was known of its turns', () => {
    const store = memoryResumeFacts();
    store.openTab('p', 'a', { harness: 'claude', cwd: '/r', sessionId: 'session-old-1234', title: 'T' }, 'new');
    store.noteTurn('p', 'a');
    store.openTab('p', 'a', { harness: 'claude', cwd: '/r', sessionId: 'session-old-1234' }, 'resumed');
    expect(store.entry('p', 'a')).toMatchObject({ sessionId: 'session-old-1234', conversed: true });
    store.openTab('p', 'a', { harness: 'claude', cwd: '/r', sessionId: 'session-new-5678' }, 'new');
    const e = store.entry('p', 'a')!;
    expect(e.sessionId).toBe('session-new-5678');
    expect(e.conversed).toBeUndefined();
  });

  it('closing drops the tab: a closed agent is never listed as a tab and a later found session does not reopen it', () => {
    const store = memoryResumeFacts();
    store.openTab('p', 'a', codex, 'new');
    store.mark('p', 'a', { placed: true });
    store.markClosed('p', 'a');
    expect(store.tabs('p')).toEqual([]);
    expect(store.isClosed('p', 'a')).toBe(true);
    store.openTab('p', 'b', codex, 'new');
    store.forget('p', 'b');
    expect(store.entry('p', 'b')).toBeNull();
    expect(store.tabs('p')).toEqual([]);
  });

  it('says whether an agent may still have a mux pane: placed, or an entry from before the tab memory', () => {
    const store = memoryResumeFacts();
    store.openTab('p', 'tab-only', codex, 'new');
    expect(store.mayHavePane('p', 'tab-only')).toBe(false);
    store.mark('p', 'tab-only', { placed: true });
    expect(store.mayHavePane('p', 'tab-only')).toBe(true);
    store.record('p', 'legacy', facts);
    expect(store.mayHavePane('p', 'legacy')).toBe(true);
    expect(store.mayHavePane('p', 'nobody')).toBe(false);
    // Only an agent with an entry is marked.
    store.mark('p', 'nobody', { tries: 1 });
    expect(store.agents('p')).toEqual(['tab-only', 'legacy']);
  });

  it('validates what it reads: unknown values, oversized text and bad counters never come out of the file', () => {
    const long = 'x'.repeat(5000);
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        profiles: {
          [PROFILE]: {
            p: {
              good: { harness: 'codex', cwd: '/srv/app', sessionId: 'thread-12345678', tab: true, title: `a\u0000b\n${long}`, halted: long, tries: 1e9 },
              weird: { harness: 'codex', cwd: '/srv/app', sessionId: '../../etc/passwd', tab: 'yes', title: 7, halted: {}, tries: -3, placed: 1 },
              relative: { harness: 'codex', cwd: 'srv/app', sessionId: null, tab: true },
              gemini: { harness: 'gemini', cwd: '/srv/app', sessionId: null, tab: true },
            },
          },
        },
      }),
    );
    const store = fileResumeFacts(() => file, () => PROFILE);
    expect(store.agents('p')).toEqual(['good', 'weird']);
    const good = store.entry('p', 'good')!;
    expect(good.title).toHaveLength(200);
    expect(good.title!.startsWith('a b x')).toBe(true);
    expect(good.halted).toHaveLength(300);
    expect(good.tries).toBe(99);
    expect(store.entry('p', 'weird')).toEqual({ harness: 'codex', cwd: '/srv/app', sessionId: null, agentId: 'weird', tab: false, title: null, halted: null, tries: 0 });
    expect(store.tabs('p').map((t) => t.agentId)).toEqual(['good']);
  });

  it('is bounded: the oldest agents of a project are dropped beyond the cap, and an oversized file is kept aside unread', () => {
    const store = fileResumeFacts(() => file, () => PROFILE);
    for (let i = 0; i < MAX_AGENTS_PER_PROJECT + 3; i++) store.openTab('p', `agent-${i}`, codex, 'new');
    expect(store.agents('p')).toHaveLength(MAX_AGENTS_PER_PROJECT);
    expect(store.entry('p', 'agent-0')).toBeNull();
    expect(store.entry('p', `agent-${MAX_AGENTS_PER_PROJECT + 2}`)).not.toBeNull();

    const big = join(dir, 'big.json');
    writeFileSync(big, JSON.stringify({ version: 1, profiles: { [PROFILE]: { p: { a: { ...codex, tab: true, pad: 'x'.repeat(MAX_FILE_BYTES) } } } } }));
    const refused = fileResumeFacts(() => big, () => PROFILE);
    expect(refused.tabs('p')).toEqual([]);
    expect(readdirSync(dir).filter((n) => n.startsWith('big.json.corrupt-'))).toHaveLength(1);
  });

  it('another profile\'s tabs are neither read nor rewritten differently', () => {
    const mine = fileResumeFacts(() => file, () => PROFILE);
    const theirs = fileResumeFacts(() => file, () => OTHER);
    theirs.openTab('p', 'theirs', { ...codex, title: 'Theirs' }, 'new');
    const reread = fileResumeFacts(() => file, () => PROFILE);
    reread.openTab('p', 'mine', codex, 'new');
    void mine;
    expect(reread.tabs('p').map((t) => t.agentId)).toEqual(['mine']);
    expect(JSON.parse(readFileSync(file, 'utf8')).profiles[OTHER].p.theirs).toEqual({ ...codex, tab: true, title: 'Theirs' });
  });

  it('conversedBefore: only an agent of the project that ran the same harness session and saw a turn', () => {
    const store = memoryResumeFacts();
    store.openTab('p', 'a', codex, 'new');
    expect(conversedBefore(store, 'p', 'codex', codex.sessionId)).toBe(false);
    store.noteTurn('p', 'a');
    expect(conversedBefore(store, 'p', 'codex', codex.sessionId)).toBe(true);
    expect(conversedBefore(store, 'p', 'claude', codex.sessionId)).toBe(false);
    expect(conversedBefore(store, 'q', 'codex', codex.sessionId)).toBe(false);
    expect(conversedBefore(store, 'p', 'codex', null)).toBe(false);
  });
});
