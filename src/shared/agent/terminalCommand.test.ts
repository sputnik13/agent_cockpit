import { describe, expect, it } from 'vitest';
import { SESSION_ID_RE, encodeResumeSpec, harnessTerminalTail, parseResumeSpec, GROK_SPEC_TOO_LARGE, unusableExe, cleanHostPath, MAX_HOST_PATH_LENGTH } from './terminalCommand';

const UUID = '01a26c9d-ae60-71a3-9155-e81e6ededac8';

describe('harnessTerminalTail', () => {
  it('builds each form as separate arguments', () => {
    expect(harnessTerminalTail({ harness: 'claude', cwd: '/w', resume: UUID })).toEqual(['claude', '--resume', UUID]);
    expect(harnessTerminalTail({ harness: 'codex', cwd: '/w', resume: UUID })).toEqual(['codex', 'resume', UUID]);
    expect(harnessTerminalTail({ harness: 'claude', cwd: '/w', newSessionId: UUID })).toEqual(['claude', '--session-id', UUID]);
    expect(harnessTerminalTail({ harness: 'codex', cwd: '/w' })).toEqual(['codex']);
  });

  // HT10: nothing with shell metacharacters reaches a command line.
  it.each([
    '$(touch /tmp/x)',
    '`id`',
    'a;b',
    'a b',
    'a&b',
    "a'b",
    'a"b',
    'a|b',
    'a\nb',
    '#{pane_id}',
    '-rf',
    '--dangerously-skip-permissions',
    '',
    'a'.repeat(129),
  ])('rejects the session id %j', (id) => {
    expect(SESSION_ID_RE.test(id)).toBe(false);
    expect(() => harnessTerminalTail({ harness: 'claude', cwd: '/w', resume: id })).toThrow('invalid session id');
    expect(() => harnessTerminalTail({ harness: 'codex', cwd: '/w', resume: id })).toThrow('invalid session id');
  });

  it.each(['relative/dir', '', '/w\nx', '/w\u0000x', '~'])('rejects the directory %j', (cwd) => {
    expect(() => harnessTerminalTail({ harness: 'claude', cwd })).toThrow('absolute directory');
  });

  it('keeps the options exclusive and a new session id a claude uuid', () => {
    expect(() => harnessTerminalTail({ harness: 'claude', cwd: '/w', resume: UUID, newSessionId: UUID })).toThrow('exclusive');
    expect(() => harnessTerminalTail({ harness: 'codex', cwd: '/w', newSessionId: UUID })).toThrow('only claude');
    expect(() => harnessTerminalTail({ harness: 'claude', cwd: '/w', newSessionId: 'not-a-uuid' })).toThrow('invalid session id');
    expect(() => harnessTerminalTail({ harness: 'nope' as never, cwd: '/w' })).toThrow('unknown harness');
  });
});

describe('the Pi terminal view (PT19)', () => {
  const PI = '0b6f4d2e-1a3c-4e5f-8a9b-0c1d2e3f4a5b';
  it('opens exactly the session with --session-id, at the level main filled in', () => {
    expect(harnessTerminalTail({ harness: 'pi', cwd: '/w', resume: PI, toolAccess: 'tools-configured' })).toEqual(['pi', '--session-id', PI]);
    expect(harnessTerminalTail({ harness: 'pi', cwd: '/w', newSessionId: PI, toolAccess: 'tools-read-only' })).toEqual([
      'pi',
      '--session-id',
      PI,
      '--tools',
      'read,grep,find,ls',
      '--no-mcp',
      '--exclude-tools',
      'bash,edit,write',
    ]);
    expect(harnessTerminalTail({ harness: 'pi', cwd: '/w', resume: PI, toolAccess: 'tools-configured' })).not.toContain('--session');
  });

  it('refuses a Pi terminal without a level, a level on another harness, and an id outside the pattern', () => {
    expect(() => harnessTerminalTail({ harness: 'pi', cwd: '/w', resume: PI })).toThrow('set by main');
    expect(() => harnessTerminalTail({ harness: 'pi', cwd: '/w', resume: PI, toolAccess: 'everything' as never })).toThrow('set by main');
    expect(() => harnessTerminalTail({ harness: 'claude', cwd: '/w', resume: UUID, toolAccess: 'tools-read-only' })).toThrow('only a Pi terminal');
    for (const id of ['thread-12345678', PI.toUpperCase(), `${PI}0`]) {
      expect(() => harnessTerminalTail({ harness: 'pi', cwd: '/w', resume: id, toolAccess: 'tools-configured' })).toThrow('invalid session id');
    }
  });

  it('stores no level with the window: a stored Pi spec comes back without one', () => {
    const encoded = encodeResumeSpec({ harness: 'pi', cwd: '/w', newSessionId: PI, toolAccess: 'tools-configured' });
    expect(new TextDecoder().decode(encoded)).not.toContain('tools-');
    expect(parseResumeSpec(encoded)).toEqual({ harness: 'pi', resume: PI, cwd: '/w' });
    const enc = (o: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(o));
    expect(parseResumeSpec(enc({ v: 1, harness: 'pi', sessionId: 'not-a-uuid', cwd: '/w' }))).toBeNull();
  });
});

describe('the stored resume spec', () => {
  it('round-trips a recorded session and records nothing for a new Codex window', () => {
    const encoded = encodeResumeSpec({ harness: 'claude', cwd: '/w', newSessionId: UUID });
    expect(parseResumeSpec(encoded)).toEqual({ harness: 'claude', resume: UUID, cwd: '/w' });
    expect(encodeResumeSpec({ harness: 'codex', cwd: '/w' })).toBeUndefined();
    expect(encodeResumeSpec({ harness: 'codex', cwd: '/w', resume: 'thread-1' })).toBeDefined();
  });

  it('never trusts what comes back: a tampered, foreign or malformed spec is null', () => {
    const enc = (o: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(o));
    expect(parseResumeSpec(enc({ v: 1, harness: 'claude', sessionId: '--dangerous', cwd: '/w' }))).toBeNull();
    expect(parseResumeSpec(enc({ v: 1, harness: 'bash', sessionId: 'abc', cwd: '/w' }))).toBeNull();
    expect(parseResumeSpec(enc({ v: 1, harness: 'claude', sessionId: 'abc', cwd: 'relative' }))).toBeNull();
    expect(parseResumeSpec(enc({ v: 2, harness: 'claude', sessionId: 'abc', cwd: '/w' }))).toBeNull();
    expect(parseResumeSpec(new TextEncoder().encode('not json'))).toBeNull();
    expect(parseResumeSpec(undefined)).toBeNull();
    expect(parseResumeSpec(new Uint8Array())).toBeNull();
  });
});

describe('a harness terminal on a remote host names its executable (T19)', () => {
  const uuid = '01a26c9d-ae60-71a3-9155-e81e6ededac8';

  it('puts the path where the bare name was, and nothing else changes', () => {
    for (const spec of [
      { harness: 'claude', cwd: '/w', resume: uuid },
      { harness: 'claude', cwd: '/w', newSessionId: uuid },
      { harness: 'codex', cwd: '/w', resume: uuid },
      { harness: 'codex', cwd: '/w' },
      { harness: 'pi', cwd: '/w', resume: uuid, toolAccess: 'tools-read-only' },
      { harness: 'pi', cwd: '/w', newSessionId: uuid, toolAccess: 'tools-configured' },
    ] as const) {
      const [name, ...rest] = harnessTerminalTail(spec);
      expect(name).toBe(spec.harness);
      expect(harnessTerminalTail({ ...spec, exe: '/opt/h/bin/x' })).toEqual(['/opt/h/bin/x', ...rest]);
    }
  });

  it('refuses a path a pane could not start, naming the harness', () => {
    for (const exe of ['claude', 'bin/claude', '/a=b/claude', '/a\nb/claude', `/${'x'.repeat(1024)}`, '']) {
      expect(() => harnessTerminalTail({ harness: 'claude', cwd: '/w', resume: uuid, exe }), exe).toThrow(unusableExe('claude'));
    }
  });

  it('refuses a stored spec over the daemon limit before any pane exists', () => {
    const cwd = `/${'d'.repeat(4096)}`;
    expect(() => harnessTerminalTail({ harness: 'codex', cwd, resume: uuid, exe: '/opt/codex' })).toThrow(GROK_SPEC_TOO_LARGE);
  });
});

describe("a remote host's PATH for a harness pane", () => {
  it('keeps absolute entries only', () => {
    expect(cleanHostPath('/a/bin::.:rel/bin:/usr/bin:~/x')).toBe('/a/bin:/usr/bin');
  });

  it('is none for anything else', () => {
    for (const raw of [undefined, null, 1, ['/a'], '', 'rel:.', '/a:\n/b', '/a\u0000', '/a\u007f', `/${'x'.repeat(MAX_HOST_PATH_LENGTH)}`]) {
      expect(cleanHostPath(raw), String(raw).slice(0, 20)).toBeUndefined();
    }
  });
});
