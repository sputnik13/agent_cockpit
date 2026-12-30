import { describe, expect, it } from 'vitest';
import { emptyAgentView, type AgentPending } from './fold';
import { claudeBackgroundRuns, grokBackgroundRuns, restartBlockedText, restartBlocker, restartCommandBlockedText, settingChangeRestarts } from './restartGate';
import type { AgentEntry } from './fold';
import type { HarnessId } from './types';

const view = (over: Partial<ReturnType<typeof emptyAgentView>> = {}) => ({ ...emptyAgentView('e'), state: 'idle' as const, ...over });
const approval = { type: 'approval', requestId: 'r', kind: 'tool', title: 't', detail: 'd', choices: [] } as unknown as AgentPending;

describe('settingChangeRestarts', () => {
  it("agy: entering or leaving Skip permissions restarts; a mode to a mode does not; Pi's tools always; other settings never", () => {
    expect(settingChangeRestarts('agyLevel', 'auto', 'skip-permissions')).toBe(true);
    expect(settingChangeRestarts('agyLevel', 'skip-permissions', 'plan')).toBe(true);
    expect(settingChangeRestarts('agyLevel', 'default', 'auto')).toBe(false);
    expect(settingChangeRestarts('agyLevel', 'skip-permissions', 'skip-permissions')).toBe(false);
    expect(settingChangeRestarts('toolAccess', 'tools-configured', 'tools-read-only')).toBe(true);
    expect(settingChangeRestarts('toolAccess', 'tools-read-only', 'tools-read-only')).toBe(false);
    expect(settingChangeRestarts('permissionMode', 'default', 'bypassPermissions')).toBe(false);
    expect(settingChangeRestarts('thinking', 'low', 'high')).toBe(false);
    // grok's level is its process's start environment: a change to another level would be a restart.
    expect(settingChangeRestarts('grokLevel', 'ask', 'another')).toBe(true);
    expect(settingChangeRestarts('grokLevel', 'ask', 'ask')).toBe(false);
  });
});

describe('restartBlocker', () => {
  it('only an attached, idle view with nothing pending or queued, not being restored, can be restarted', () => {
    expect(restartBlocker(view(), 'attached')).toBeNull();
    expect(restartBlocker(view(), 'attached', true)).toBe('restoring');
    expect(restartBlocker(view(), 'connecting')).toBe('not-attached');
    expect(restartBlocker(view(), null)).toBe('not-attached');
    expect(restartBlocker(view({ state: 'ended' }), 'attached')).toBe('ended');
    expect(restartBlocker(view({ state: 'starting' }), 'attached')).toBe('starting');
    expect(restartBlocker(view({ state: 'running' }), 'attached')).toBe('turn');
    expect(restartBlocker(view({ state: 'waiting' }), 'attached')).toBe('request');
    // A request that does not block the turn still belongs to the prompt a stop would cancel.
    expect(restartBlocker(view({ pending: [approval] }), 'attached')).toBe('request');
    // A pending approval during a turn names the request: answering it is what the user can do.
    expect(restartBlocker(view({ state: 'running', pending: [approval] }), 'attached')).toBe('request');
    expect(restartBlocker(view({ queue: [{ id: 'q1', text: 'x' }] }), 'attached')).toBe('queue');
    // An older host may send no queue or pending: degrade, never throw.
    expect(restartBlocker({ state: 'idle' } as never, 'attached')).toBeNull();
  });
});

// A grok session's background work (a backgrounded command, a subagent) goes on after its turn ended: the view is
// idle, and a stop would kill the work with grok. Another harness's rows of that shape never block (a Claude
// background subagent is a row of its own, below).
describe('restartBlocker: grok background work', () => {
  const session = (harness: HarnessId) => ({ harness, sessionId: 's', cwd: '/w' }) as never;
  const row = (status: string, background: unknown): AgentEntry =>
    ({ type: 'item', item: { id: 'i', kind: 'command', title: 't', status, ...(background === undefined ? {} : { meta: { background } }) } }) as unknown as AgentEntry;
  const grok = (entries: AgentEntry[], over: Partial<ReturnType<typeof emptyAgentView>> = {}) => view({ session: session('grok'), entries, ...over });

  it('an idle grok view with a running background row is blocked; a finished one, or none, is not', () => {
    expect(restartBlocker(grok([row('running', true)]), 'attached')).toBe('background');
    expect(grokBackgroundRuns(grok([row('running', true)]))).toBe(true);
    for (const entries of [[row('completed', true)], [row('failed', true)], [row('running', undefined)], [row('running', 'yes')], []]) {
      expect(restartBlocker(grok(entries), 'attached')).toBeNull();
    }
  });

  it('only for grok: the same row in another harness`s view does not block', () => {
    for (const h of ['claude', 'codex', 'pi', 'agy'] as const) {
      expect(restartBlocker(view({ session: session(h), entries: [row('running', true)] }), 'attached')).toBeNull();
    }
    // A view with no session yet (still starting, or an older host) degrades to "nothing known", never a throw.
    expect(grokBackgroundRuns({})).toBe(false);
    expect(grokBackgroundRuns({ session: session('grok') })).toBe(false);
  });

  it('a Claude background subagent still running blocks (a new binary does not run it); any other Claude row does not', () => {
    const sub = (status: string, background: unknown): AgentEntry =>
      ({ type: 'item', item: { id: 's', kind: 'subagent', title: 't', status, ...(background === undefined ? {} : { meta: { background } }) } }) as unknown as AgentEntry;
    const claude = (entries: AgentEntry[]) => view({ session: session('claude'), entries });
    expect(restartBlocker(claude([sub('running', true)]), 'attached')).toBe('background');
    expect(claudeBackgroundRuns(claude([sub('running', true)]))).toBe(true);
    for (const entries of [[sub('completed', true)], [sub('interrupted', true)], [sub('running', undefined)], [row('running', true)], []]) {
      expect(restartBlocker(claude(entries), 'attached')).toBeNull();
    }
    // The same subagent row in another harness's view says nothing of Claude's binary.
    for (const h of ['codex', 'pi', 'agy'] as const) expect(restartBlocker(view({ session: session(h), entries: [sub('running', true)] }), 'attached')).toBeNull();
    expect(claudeBackgroundRuns({})).toBe(false);
  });

  it('what the user can act on first is named first: a request, a turn, then the background work, then the queue', () => {
    const bg = [row('running', true)];
    expect(restartBlocker(grok(bg, { pending: [approval] }), 'attached')).toBe('request');
    expect(restartBlocker(grok(bg, { state: 'running' }), 'attached')).toBe('turn');
    expect(restartBlocker(grok(bg, { queue: [{ id: 'q1', text: 'x' }] }), 'attached')).toBe('background');
    expect(restartBlockedText('grokLevel', 'ask', 'another', 'background')).toBe(
      "Changing grok's level restarts grok on this session: stop the background work first, or wait for it to finish.",
    );
  });
});

describe('restartBlockedText', () => {
  it('says what restarts, and what the user can do about what blocks it', () => {
    expect(restartBlockedText('agyLevel', 'auto', 'skip-permissions', 'request')).toBe(
      'Switching to Skip permissions restarts agy on this session: answer or stop the pending request first.',
    );
    expect(restartBlockedText('agyLevel', 'skip-permissions', 'plan', 'turn')).toBe(
      'Leaving Skip permissions restarts agy on this session: wait for the turn to end, or interrupt it.',
    );
    expect(restartBlockedText('toolAccess', 'tools-configured', 'tools-read-only', 'queue')).toBe(
      "Changing Pi's tools restarts Pi on this session: send or take back the queued messages first.",
    );
    expect(restartBlockedText('agyLevel', 'auto', 'skip-permissions', 'starting')).toMatch(/wait until agy has finished starting\.$/);
    expect(restartBlockedText('agyLevel', 'auto', 'skip-permissions', 'restoring')).toMatch(/wait until agy has been started again\.$/);
    expect(restartBlockedText('agyLevel', 'auto', 'skip-permissions', 'not-attached')).toMatch(/wait until the session is connected\.$/);
    expect(restartBlockedText('agyLevel', 'auto', 'skip-permissions', 'ended')).toMatch(/the session has ended; restart it first\.$/);
  });
});

describe('restartCommandBlockedText (a typed /restart)', () => {
  it('names the command and the harness, with the same remedy as a restarting setting change', () => {
    expect(restartCommandBlockedText('Codex', 'turn')).toBe('/restart restarts Codex on this session: wait for the turn to end, or interrupt it.');
    expect(restartCommandBlockedText('Claude', 'background')).toBe(
      '/restart restarts Claude on this session: stop the background work first, or wait for it to finish.',
    );
    expect(restartCommandBlockedText('Pi', 'restoring')).toBe('/restart restarts Pi on this session: wait until Pi has been started again.');
  });
});
