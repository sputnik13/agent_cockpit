/**
 * Grok's terminal argv and stored spec (proposal "Creating a vendor session", T1 and T3): exactly
 * `[exe, '-s'|'-r', uuid]`, nothing else, and everything a pane could not start or keep is refused.
 */
import { describe, expect, it } from 'vitest';
import {
  GROK_EXE_UNUSABLE,
  GROK_SPEC_TOO_LARGE,
  encodeResumeSpec,
  harnessTerminalTail,
  parseResumeSpec,
  type HarnessTerminalSpec,
} from './terminalCommand';

const ID = '01a26c9d-ae60-71a3-9155-e81e6ededac8';
const EXE = '/home/u/.grok/bin/grok';
const spec = (over: Partial<HarnessTerminalSpec> = {}): HarnessTerminalSpec => ({ harness: 'grok', cwd: '/w', exe: EXE, ...over });
const json = (o: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(o));

describe('grok argv (T1)', () => {
  it('is exactly the executable, -s or -r, and the id', () => {
    expect(harnessTerminalTail(spec({ newSessionId: ID }))).toEqual([EXE, '-s', ID]);
    expect(harnessTerminalTail(spec({ resume: ID }))).toEqual([EXE, '-r', ID]);
  });

  it.each([
    ['no id at all', {}],
    ['both ids', { newSessionId: ID, resume: ID }],
    ['an id that is not a UUID', { resume: 'thread-12345678' }],
    ['an id that would be an option', { resume: '--always-approve' }],
    ['a new id that is not a UUID', { newSessionId: 'abc' }],
  ])('refuses %s', (_name, over) => {
    expect(() => harnessTerminalTail(spec(over))).toThrow();
  });

  it.each([
    ['no executable', undefined],
    ['a relative one', 'grok'],
    ['one with "=" (env would read it as a variable)', '/w/a=b/grok'],
    ['one with a control character', '/w/a\nb/grok'],
    ['one over 1024 characters', `/${'x'.repeat(1024)}`],
  ])('refuses %s', (_name, exe) => {
    expect(() => harnessTerminalTail({ harness: 'grok', cwd: '/w', resume: ID, ...(exe ? { exe } : {}) })).toThrow(GROK_EXE_UNUSABLE);
  });

  it('refuses a tool level', () => {
    expect(() => harnessTerminalTail(spec({ resume: ID, toolAccess: 'tools-configured' }))).toThrow();
  });

  it('refuses a stored spec over 4096 bytes, before any pane exists', () => {
    expect(() => harnessTerminalTail(spec({ cwd: `/${'d'.repeat(4096)}`, resume: ID }))).toThrow(GROK_SPEC_TOO_LARGE);
  });
});

describe('grok stored spec (T3)', () => {
  it('round-trips with the executable, for a new and an earlier session', () => {
    for (const s of [spec({ newSessionId: ID }), spec({ resume: ID })]) {
      expect(parseResumeSpec(encodeResumeSpec(s))).toEqual({ harness: 'grok', resume: ID, cwd: '/w', exe: EXE });
    }
  });

  it('keeps the other harnesses byte for byte', () => {
    const bytes = (s: HarnessTerminalSpec): string => new TextDecoder().decode(encodeResumeSpec(s));
    expect(bytes({ harness: 'claude', cwd: '/w', newSessionId: ID })).toBe(`{"v":1,"harness":"claude","sessionId":"${ID}","cwd":"/w"}`);
    expect(bytes({ harness: 'codex', cwd: '/w', resume: 'thread-1' })).toBe('{"v":1,"harness":"codex","sessionId":"thread-1","cwd":"/w"}');
    expect(parseResumeSpec(json({ v: 1, harness: 'claude', sessionId: ID, cwd: '/w', exe: EXE }))).not.toHaveProperty('exe');
  });
});

describe('the older Cursor agent as grok (its own argv)', () => {
  const AGENT = '/home/u/.local/bin/agent';
  const legacy = (over: Partial<HarnessTerminalSpec> = {}): HarnessTerminalSpec => spec({ exe: AGENT, legacyCursorAgent: true, ...over });

  it('is exactly the executable, --resume and the id, for a new and an earlier session: never -s or -r', () => {
    expect(harnessTerminalTail(legacy({ newSessionId: ID }))).toEqual([AGENT, '--resume', ID]);
    expect(harnessTerminalTail(legacy({ resume: ID }))).toEqual([AGENT, '--resume', ID]);
  });

  it('keeps every grok refusal, and is refused for any other harness or value', () => {
    expect(() => harnessTerminalTail(legacy({}))).toThrow();
    expect(() => harnessTerminalTail(legacy({ resume: 'not-a-uuid' }))).toThrow();
    expect(() => harnessTerminalTail(legacy({ resume: ID, exe: 'agent' }))).toThrow(GROK_EXE_UNUSABLE);
    expect(() => harnessTerminalTail({ harness: 'claude', cwd: '/w', resume: ID, legacyCursorAgent: true })).toThrow('older Cursor agent');
    expect(() => harnessTerminalTail({ ...spec({ resume: ID }), legacyCursorAgent: false as unknown as true })).toThrow('older Cursor agent');
  });

  it('stores the same form as grok, with no new field: an older reader sees an ordinary grok spec', () => {
    const bytes = new TextDecoder().decode(encodeResumeSpec(legacy({ newSessionId: ID })));
    expect(bytes).toBe(`{"v":1,"harness":"grok","sessionId":"${ID}","cwd":"/w","exe":"${AGENT}"}`);
    expect(parseResumeSpec(encodeResumeSpec(legacy({ resume: ID })))).toEqual({ harness: 'grok', resume: ID, cwd: '/w', exe: AGENT });
  });
});
