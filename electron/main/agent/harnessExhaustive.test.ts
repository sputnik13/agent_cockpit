/**
 * PT15 (docs/design/agent-pane-controls.md): every place that branches on the harness names each one. A harness id that is
 * not known is refused there, never given another harness's behaviour. A harness added to `HarnessId` and not
 * handled is a compile error at the same places (`unknownHarness(harness: never)`).
 */
import { describe, expect, it } from 'vitest';
import { emptyAgentView } from '@shared/agent/fold';
import { ASK_PERMISSIONS, DEFAULT_AGENT_PERMISSIONS, startPermissionsFor } from '@shared/agent/permissions';
import { AGY_NO_TERMINAL, harnessHasTerminalView, harnessSwitchesViews, harnessTerminalTail } from '@shared/agent/terminalCommand';
import {
  HARNESS_IDS,
  NATIVE_HARNESS_IDS,
  resumesWithoutTurn,
  unknownHarness,
  type HarnessId,
} from '@shared/agent/types';
import { emptyAgentConsent, normalizeSettings } from '@shared/settings';
import { adapterFor } from './host/adapters';
import { launchIdentity, viewPermissions } from './brokerManager';

const UNKNOWN = 'gemini' as unknown as HarnessId;
const refused = /unknown harness/;

describe('exhaustive harness handling (PT15)', () => {
  it('unknownHarness refuses at run time', () => {
    expect(() => unknownHarness(UNKNOWN as never)).toThrow(refused);
  });

  it('every native harness has an adapter; an unknown one is refused', () => {
    for (const h of NATIVE_HARNESS_IDS) expect(adapterFor(h).harness).toBe(h);
    expect(() => adapterFor(UNKNOWN)).toThrow(refused);
  });

  it('per-harness rules refuse an unknown harness', () => {
    expect(() => resumesWithoutTurn(UNKNOWN)).toThrow(refused);
    expect(() => startPermissionsFor(UNKNOWN, DEFAULT_AGENT_PERMISSIONS)).toThrow(refused);
    expect(() => viewPermissions(emptyAgentView(), UNKNOWN)).toThrow(refused);
    expect(() => launchIdentity(UNKNOWN, undefined, {})).toThrow(refused);
  });

  it('the terminal command builder refuses an unknown harness', () => {
    expect(() => harnessTerminalTail({ harness: UNKNOWN, cwd: '/tmp' })).toThrow(/unknown harness/);
  });

  it('the consent record has one list per harness, and no other', () => {
    expect(Object.keys(emptyAgentConsent()).sort()).toEqual([...HARNESS_IDS].sort());
    const read = normalizeSettings({ agentConsent: { claude: ['/a'], gemini: ['/b'] } } as never).agentConsent;
    expect(Object.keys(read).sort()).toEqual([...HARNESS_IDS].sort());
    expect(read.claude).toEqual(['/a']);
  });

  it('behaviour for the known harnesses is unchanged', () => {
    expect(resumesWithoutTurn('claude')).toBe(false);
    expect(resumesWithoutTurn('codex')).toBe(true);
    expect(launchIdentity('claude', 'abc', { permissionMode: 'bypassPermissions' })).toEqual({
      sessionId: 'abc',
      resume: true,
      allowBypass: true,
    });
    const codex = launchIdentity('codex', undefined, {});
    expect(codex.sessionId.startsWith('pending-')).toBe(true);
    expect(codex.resume).toBe(false);
    expect(harnessTerminalTail({ harness: 'codex', cwd: '/tmp', resume: 'thread-1' })).toEqual(['codex', 'resume', 'thread-1']);
    expect(() => harnessTerminalTail({ harness: 'codex', cwd: '/tmp', newSessionId: '0b5f0d3e-0000-4000-8000-000000000000' })).toThrow(
      /only claude/,
    );
  });

  // AT19 (docs/design/agent-pane-controls.md): agy is a harness id at every exhaustive site, with its own rules.
  it('agy is handled at every exhaustive site, with its own rules', () => {
    expect(HARNESS_IDS).toContain('agy');
    expect(adapterFor('agy').harness).toBe('agy');
    expect(resumesWithoutTurn('agy')).toBe(true);
    expect(startPermissionsFor('agy', DEFAULT_AGENT_PERMISSIONS)).toEqual({ agyLevel: 'auto' });
    expect(startPermissionsFor('agy', ASK_PERMISSIONS)).toEqual({ agyLevel: 'default' });
    // The view never stands for the record (the live Skip state comes from the helper's listing).
    expect(viewPermissions(emptyAgentView(), 'agy')).toBeNull();
    expect(launchIdentity('agy', undefined, { agyLevel: 'default' }).sessionId).toMatch(/^pending-/);
    // No terminal view (Q5): refused by name, never built.
    expect(harnessHasTerminalView('agy')).toBe(false);
    for (const h of HARNESS_IDS) if (h !== 'agy') expect(harnessHasTerminalView(h)).toBe(true);
    expect(() => harnessTerminalTail({ harness: 'agy', cwd: '/tmp' })).toThrow(AGY_NO_TERMINAL);
    expect(() => harnessHasTerminalView(UNKNOWN)).toThrow(refused);
  });

  // GT27 (docs/proposals/_active_grok-harness.md): grok is a native harness id at every exhaustive site, with its own rules.
  it('grok is handled at every exhaustive site, with its own rules', () => {
    expect(HARNESS_IDS).toContain('grok');
    expect(NATIVE_HARNESS_IDS).toEqual(HARNESS_IDS);
    expect(adapterFor('grok').harness).toBe('grok');
    expect(resumesWithoutTurn('grok')).toBe(true);
    // One level, Ask, whatever is stored: a stored default never names another, and none is written for grok.
    expect(startPermissionsFor('grok', DEFAULT_AGENT_PERMISSIONS)).toEqual({ grokLevel: 'ask' });
    expect(startPermissionsFor('grok', ASK_PERMISSIONS)).toEqual({ grokLevel: 'ask' });
    expect('grok' in DEFAULT_AGENT_PERMISSIONS).toBe(false);
    expect('grok' in ASK_PERMISSIONS).toBe(false);
    // The view never stands for the record.
    expect(viewPermissions(emptyAgentView(), 'grok')).toBeNull();
    // A new session is pending until grok names it; an earlier one is named by the broker's session id, never the
    // helper's `resume` field (which it refuses for grok), and never with a bypass.
    const fresh = launchIdentity('grok', undefined, { grokLevel: 'ask' });
    expect(fresh.sessionId).toMatch(/^pending-/);
    expect(fresh).toMatchObject({ resume: false, allowBypass: false });
    const earlier = '0b5f0d3e-0000-4000-8000-000000000000';
    expect(launchIdentity('grok', earlier, { grokLevel: 'ask' })).toEqual({ sessionId: earlier, resume: false, allowBypass: false });
    expect(() => launchIdentity('grok', 'thread-1', { grokLevel: 'ask' })).toThrow(/not a grok session id/);
    // It keeps its terminal pane, and has no switch between the two views.
    expect(harnessHasTerminalView('grok')).toBe(true);
    expect(harnessSwitchesViews('grok')).toBe(false);
    expect(harnessSwitchesViews('agy')).toBe(false);
    for (const h of ['claude', 'codex', 'pi'] as const) expect(harnessSwitchesViews(h)).toBe(true);
    expect(() => harnessSwitchesViews(UNKNOWN)).toThrow(refused);
  });
});
