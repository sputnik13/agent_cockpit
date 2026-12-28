import { describe, expect, it } from 'vitest';
import { emptyAgentView, type AgentPending } from './fold';
import { restartBlockedText, restartBlocker, settingChangeRestarts } from './restartGate';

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
