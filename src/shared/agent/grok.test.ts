// @vitest-environment node
/**
 * grok's shared rules (P3): the argv fixture the Go side reads too (`TestGrokArgvEqualsTheSharedFixture`, GT3, GT49),
 * session ids, the version floor (GT11), the approval option rule (GT9) and the typed configuration commands (GT42).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  GROK_CONSENT_TEXT,
  GROK_ASK_ENV,
  GROK_CONVERSATION_MODES,
  GROK_LEVEL_LABELS,
  GROK_MIN_VERSION,
  GROK_MODE_LABELS,
  GROK_REFUSED_COMMANDS,
  grokOptionScope,
  grokRefusedCommand,
  grokVersionAtLeast,
  isGrokRefusedCommandName,
  isGrokSessionId,
} from './grok';

const FIXTURE = join(process.cwd(), 'src/shared/agent/fixtures/grok-broker-argv.json');
const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8')) as {
  cases: Array<{ name: string; sessionId: string; argv: string[]; envAdded: string[] }>;
  neverArgs: string[];
  removedEnv: string[];
  refusedSessionIds: string[];
};

describe('the grok argv fixture', () => {
  it('every case adds exactly the Ask variable and no forbidden argument', () => {
    expect(fixture.cases.length).toBeGreaterThanOrEqual(2);
    for (const c of fixture.cases) {
      expect(c.envAdded).toEqual([GROK_ASK_ENV]);
      expect(c.argv).toEqual(['agent', 'stdio']);
      for (const a of fixture.neverArgs) expect(c.argv).not.toContain(a);
    }
    expect(fixture.neverArgs).toEqual(expect.arrayContaining(['--permission-mode', '--no-leader', '--always-approve', '--yolo', '--trust']));
    expect(fixture.removedEnv).toContain('GROK_AUTO_PERMISSION_MODE');
  });

  it('a plain session id is grok\'s; every id the Go side refuses is refused here too', () => {
    const plain = fixture.cases.map((c) => c.sessionId).filter((s) => !s.startsWith('pending-'));
    for (const s of plain) expect(isGrokSessionId(s)).toBe(true);
    for (const bad of fixture.refusedSessionIds) expect(isGrokSessionId(bad)).toBe(false);
  });
});

describe('version floor', () => {
  it('is 2.0.31; older, unreadable or empty versions are refused', () => {
    expect(GROK_MIN_VERSION).toBe('2.0.31');
    expect(grokVersionAtLeast('2.0.31')).toBe(true);
    expect(grokVersionAtLeast('2.1.0')).toBe(true);
    expect(grokVersionAtLeast('2.0.30')).toBe(false);
    expect(grokVersionAtLeast('')).toBe(false);
    expect(grokVersionAtLeast('two')).toBe(false);
  });
});

describe('the approval option rule (GT9)', () => {
  it.each([
    ['allow-once', 'allow_once', 'once'],
    ['reject-once', 'reject_once', 'deny'],
    ['anything', 'allow_once', 'once'],
    ['allow-edits-session', 'allow_always', 'session'],
    ['always-allow', 'allow_always', null],
    ['allow-always', 'allow_always', null],
    ['reject-always', 'reject_always', null],
    // A persisting id is refused by its id, whatever kind grok labels it.
    ['always-allow', 'allow_once', null],
    ['allow-always', 'allow_once', null],
    ['reject-always', 'reject_once', null],
    ['allow-edits-session', 'reject_always', null],
    ['allow-edits-session', 'allow_once', 'once'],
    ['Allow-Edits-Session', 'allow_always', null],
    ['x', 'mystery', null],
    ['x', undefined, null],
    [undefined, 'allow_once', null],
  ])('%s of kind %s: %s', (id, kind, want) => {
    expect(grokOptionScope(id, kind)).toBe(want);
  });
});

describe('typed configuration commands (GT42)', () => {
  it('each is refused at any line start, in any case, and only as a command', () => {
    for (const c of GROK_REFUSED_COMMANDS) {
      expect(grokRefusedCommand(c)).toBe(c);
      expect(grokRefusedCommand(`${c} on`)).toBe(c);
      expect(grokRefusedCommand(`hello\n  ${c.toUpperCase()}`)).toBe(c);
      expect(grokRefusedCommand(`\u00a0${c}`)).toBe(c);
      expect(isGrokRefusedCommandName(c.slice(1))).toBe(true);
    }
    expect(grokRefusedCommand('/always-approved')).toBeNull();
    expect(grokRefusedCommand('please run /hooks-trust later')).toBeNull();
    expect(grokRefusedCommand('/compact')).toBeNull();
    expect(isGrokRefusedCommandName('compact')).toBe(false);
  });
});

describe('labels', () => {
  it('a conversation mode is never labelled Ask; the one level is', () => {
    for (const m of GROK_CONVERSATION_MODES) expect(GROK_MODE_LABELS[m]).not.toMatch(/^ask$/i);
    expect(GROK_LEVEL_LABELS.ask).toBe('Ask');
  });
});

describe('the one consent list for grok`s two views', () => {
  const text = GROK_CONSENT_TEXT.join(' ');
  it('says the access and the risk that hold in both views', () => {
    expect(text).toContain("full access on the host and no sandbox");
    expect(text).toContain('It may act without asking');
  });
  it('says what holds in each view: nothing seen in the terminal tab; asked, but not guaranteed, in the agent tab', () => {
    expect(GROK_CONSENT_TEXT).toContain("In a Grok terminal tab, the cockpit cannot see or answer grok's approvals.");
    const agent = GROK_CONSENT_TEXT.find((l) => l.startsWith('In a Grok agent tab'))!;
    expect(agent).toContain('shows you the requests grok sends');
    expect(agent).toContain('can still allow an action without asking');
    expect(agent).toContain('only after it ran');
    // Only a run an open tab saw is judged, so the text promises no more.
    expect(agent).toContain('if an open Grok agent tab saw it run');
    expect(agent).toContain('while no tab is open is not checked');
    // No point says, for both views at once, that approvals cannot be answered.
    expect(GROK_CONSENT_TEXT.filter((l) => l.includes('cannot see or answer'))).toHaveLength(1);
  });
});
