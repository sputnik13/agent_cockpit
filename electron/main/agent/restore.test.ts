// @vitest-environment node
/**
 * The connect-edge restore of a project's remembered agent sessions: the plan (pure) and the pass that acts on it,
 * over the real tab memory and a stand-in helper. Nothing here starts a harness.
 */
import { describe, expect, it, vi } from 'vitest';
import { AGENT_CONSENT_REQUIRED, type HarnessId } from '@shared/agent/types';
import { claudeSdkRequiredText, isClaudeSdkRequired } from '@shared/agent/claudeSdk';
import type { ListedSession, PaneRef } from './brokerManager';
import { memoryResumeFacts, type RememberedSession, type ResumeFactsStore } from './resumeFacts';
import { MAX_AUTO_STARTS, planRestore, REASON_ENDED, SessionRestorer } from './restore';

const tab = (agentId: string, over: Partial<RememberedSession> = {}): RememberedSession => ({
  agentId,
  harness: 'codex',
  cwd: '/srv/app',
  sessionId: `thread-${agentId}`,
  tab: true,
  title: null,
  halted: null,
  tries: 0,
  ...over,
});
const listed = (agentId: string, over: Partial<ListedSession> = {}): ListedSession => ({
  agentId,
  harness: 'codex',
  root: '/srv/app',
  title: null,
  startedAt: 1,
  sessionId: `thread-${agentId}`,
  live: true,
  exited: false,
  ...over,
});
const kinds = (steps: ReturnType<typeof planRestore>): Record<string, string> => Object.fromEntries(steps.map((s) => [s.agentId, s.kind]));

describe('planRestore', () => {
  it('claims a named Pi session by working directory as well as profile and session ID', () => {
    const id = 'pi-session-shared';
    const tabs = [
      tab('same-directory', { harness: 'pi', cwd: '/srv/open', sessionId: id, conversed: true }),
      tab('other-directory', { harness: 'pi', cwd: '/srv/other', sessionId: id, conversed: true }),
    ];
    expect(kinds(planRestore(tabs, [listed('running', { harness: 'pi', root: '/srv/open', sessionId: id })], 3, () => 'content')))
      .toEqual({ 'same-directory': 'forget', 'other-directory': 'resume' });
  });

  it('only claims matching session IDs inside the same launch profile', () => {
    const namespaces = new Map([['agent-content-live', 'content'], ['agent-content', 'content'], ['agent-finance', 'finance']]);
    const sessionId = 'thread-shared';
    expect(kinds(planRestore(
      [tab('agent-content', { sessionId }), tab('agent-finance', { sessionId }), tab('agent-ordinary', { sessionId })],
      [listed('agent-content-live', { sessionId })],
      MAX_AUTO_STARTS,
      (agentId) => namespaces.get(agentId),
    ))).toEqual({ 'agent-content': 'forget', 'agent-finance': 'resume', 'agent-ordinary': 'resume' });
  });

  it('leaves a session the helper still runs alone, and resumes one it no longer has', () => {
    expect(planRestore([tab('agent-aa'), tab('agent-bb')], [listed('agent-aa')])).toEqual([
      { agentId: 'agent-aa', kind: 'held' },
      { agentId: 'agent-bb', kind: 'resume', sessionId: 'thread-agent-bb' },
    ]);
  });

  it('a session whose harness ended inside a running broker is held (its tab shows it ended), never started again', () => {
    expect(kinds(planRestore([tab('agent-aa')], [listed('agent-aa', { exited: true })]))).toEqual({ 'agent-aa': 'held' });
  });

  it('resumes a session whose broker died and left its directory (the helper lists it, not live)', () => {
    expect(planRestore([tab('agent-aa')], [listed('agent-aa', { live: false })])).toEqual([
      { agentId: 'agent-aa', kind: 'resume', sessionId: 'thread-agent-aa' },
    ]);
  });

  it('never starts a harness session another running session already runs: the remembered tab is superseded', () => {
    const steps = planRestore([tab('agent-old', { sessionId: 'thread-1' })], [listed('agent-new', { sessionId: 'thread-1' })]);
    expect(steps).toEqual([{ agentId: 'agent-old', kind: 'forget', why: 'superseded' }]);
    // A holder whose harness ended, or whose broker died, holds nothing.
    for (const over of [{ exited: true }, { live: false }]) {
      expect(kinds(planRestore([tab('agent-old', { sessionId: 'thread-1' })], [listed('agent-new', { sessionId: 'thread-1', ...over })]))).toEqual({
        'agent-old': 'resume',
      });
    }
    // The same id under another harness is another session.
    expect(
      kinds(planRestore([tab('agent-old', { sessionId: 'thread-1' })], [listed('agent-new', { sessionId: 'thread-1', harness: 'claude' })])),
    ).toEqual({ 'agent-old': 'resume' });
  });

  it('two remembered tabs of one harness session start it once', () => {
    const steps = planRestore([tab('agent-aa', { sessionId: 'thread-1' }), tab('agent-bb', { sessionId: 'thread-1' })], []);
    expect(steps).toEqual([
      { agentId: 'agent-aa', kind: 'resume', sessionId: 'thread-1' },
      { agentId: 'agent-bb', kind: 'forget', why: 'superseded' },
    ]);
  });

  it('forgets a tab with nothing to resume: no session id, or a Claude session no turn was seen in', () => {
    const steps = planRestore(
      [
        tab('agent-noid', { sessionId: null }),
        tab('agent-claude-new', { harness: 'claude' }),
        tab('agent-claude-ran', { harness: 'claude', conversed: true }),
        tab('agent-codex', {}),
      ],
      [],
    );
    expect(kinds(steps)).toEqual({
      'agent-noid': 'forget',
      'agent-claude-new': 'forget',
      'agent-claude-ran': 'resume',
      'agent-codex': 'resume',
    });
    expect(steps[0]).toMatchObject({ why: 'nothing-to-resume' });
  });

  it('but never forgets what the helper still lists under that id (a dead broker with nothing to resume is left as it was)', () => {
    expect(planRestore([tab('agent-aa', { sessionId: null })], [listed('agent-aa', { live: false, sessionId: null })])).toEqual([
      { agentId: 'agent-aa', kind: 'leave' },
    ]);
  });

  it('a halted tab is not started: it comes back not running with its reason', () => {
    expect(planRestore([tab('agent-aa', { halted: REASON_ENDED })], [])).toEqual([{ agentId: 'agent-aa', kind: 'halted', reason: REASON_ENDED }]);
  });

  it('is bounded: a session started again without ever coming up is left for the user after the cap', () => {
    expect(kinds(planRestore([tab('agent-aa', { tries: MAX_AUTO_STARTS - 1 })], []))).toEqual({ 'agent-aa': 'resume' });
    const capped = planRestore([tab('agent-aa', { tries: MAX_AUTO_STARTS })], []);
    expect(capped[0]).toMatchObject({ kind: 'halted' });
    expect((capped[0] as { reason: string }).reason).toContain(`${MAX_AUTO_STARTS} times`);
  });
});

/** A stand-in helper and manager: what is listed, and every start-again asked for. */
function world(opts: { connected?: () => boolean; maxStarts?: number; namespaceOf?: (ref: PaneRef) => string | undefined } = {}) {
  const store: ResumeFactsStore = memoryResumeFacts();
  const helper: ListedSession[] = [];
  const revived: Array<{ ref: PaneRef; kept: { harness: HarnessId; root: string; sessionId: string; title: string } }> = [];
  const attached: string[] = [];
  /** Sessions main was asked to look at again (their restore settled), and passes that ended with work. */
  const rechecked: string[] = [];
  const passesSettled: string[] = [];
  let connected = true;
  /** What the next start-again does; default: the helper runs the session afterwards. */
  let reviveWith: (ref: PaneRef, kept: { harness: HarnessId; root: string; sessionId: string; title: string }) => Promise<'started' | 'held' | 'elsewhere'> =
    async (ref, kept) => {
      helper.push(listed(ref.agentId, { harness: kept.harness, root: kept.root, sessionId: kept.sessionId, title: kept.title }));
      return 'started';
    };
  const sessions = vi.fn(async (_projectId: string) => [...helper]);
  const warn = vi.fn();
  /** Starts that failed, as the attention inbox is told of them. */
  const startFailures: Array<{ agentId: string; reason: string }> = [];
  const restorer = new SessionRestorer({
    store,
    ...(opts.namespaceOf ? { namespaceOf: opts.namespaceOf } : {}),
    sessions,
    revive: (ref, kept) => {
      revived.push({ ref, kept });
      return reviveWith(ref, kept);
    },
    attach: (ref) => void attached.push(ref.agentId),
    recheck: (ref) => void rechecked.push(ref.agentId),
    passSettled: (projectId) => void passesSettled.push(projectId),
    isConnected: opts.connected ?? (() => connected),
    onStartFailed: (ref, reason) => void startFailures.push({ agentId: ref.agentId, reason }),
    warn,
    ...(opts.maxStarts !== undefined ? { maxStarts: opts.maxStarts } : {}),
  });
  /** A session the project had open: started through the manager, so the memory knows it. */
  const opened = (agentId: string, over: { harness?: HarnessId; sessionId?: string | null; conversed?: boolean; projectId?: string; title?: string } = {}) => {
    const projectId = over.projectId ?? 'p1';
    const harness = over.harness ?? 'codex';
    restorer.started({ projectId, agentId }, { harness, root: '/srv/app', sessionId: over.sessionId === undefined ? `thread-${agentId}` : over.sessionId, title: over.title ?? 'Agent', resumed: false });
    if (over.conversed) store.noteTurn(projectId, agentId);
  };
  return {
    startFailures,
    store,
    helper,
    revived,
    attached,
    rechecked,
    passesSettled,
    sessions,
    warn,
    restorer,
    opened,
    setConnected: (v: boolean) => void (connected = v),
    setRevive: (f: typeof reviveWith) => void (reviveWith = f),
  };
}

describe('SessionRestorer', () => {
  it('limits restoring-session marks and conversation facts to the named home', async () => {
    const w = world({ namespaceOf: ({ agentId }) => agentId.endsWith('content') ? 'content' : undefined });
    const sessionId = 'thread-shared';
    w.opened('agent-old-content', { harness: 'claude', sessionId, conversed: true });
    w.restorer.started({ projectId: 'p1', agentId: 'agent-ordinary' }, {
      harness: 'claude', root: '/srv/app', sessionId, title: 'Ordinary', resumed: true,
    });
    expect(w.store.get('p1', 'agent-ordinary')?.conversed).toBeUndefined();
    const pass = w.restorer.restore('p1');
    expect(w.restorer.restoringSession('p1', 'claude', sessionId, undefined, 'content')).toBe(true);
    expect(w.restorer.restoringSession('p1', 'claude', sessionId)).toBe(false);
    await pass;
    expect(w.revived.map(({ ref }) => ref.agentId)).toEqual(['agent-old-content']);
  });

  it('starts a remembered session again when the helper no longer has it, under its own agent id, and lists its tab', async () => {
    const w = world();
    w.opened('agent-aa', { title: 'Fix the build' });
    w.opened('agent-bb');
    w.helper.push(listed('agent-bb'));
    await w.restorer.restore('p1');
    expect(w.revived).toEqual([{ ref: { projectId: 'p1', agentId: 'agent-aa' }, kept: { harness: 'codex', root: '/srv/app', sessionId: 'thread-agent-aa', title: 'Fix the build' } }]);
    const tabs = w.restorer.tabs('p1', w.helper);
    expect(tabs.map((t) => t.agentId).sort()).toEqual(['agent-aa', 'agent-bb']);
    // Counted until main sees it up.
    expect(w.store.entry('p1', 'agent-aa')).toMatchObject({ tries: 1, halted: null });
    w.restorer.seen({ projectId: 'p1', agentId: 'agent-aa' }, 'up', false);
    expect(w.store.entry('p1', 'agent-aa')).toMatchObject({ tries: 0 });
  });

  it('a profile with nothing remembered starts nothing and adopts what the helper lists (today\'s tabs)', async () => {
    const w = world();
    w.helper.push(listed('agent-aa', { title: 'Old session' }), listed('agent-bb', { exited: true }));
    await w.restorer.restore('p1');
    expect(w.revived).toEqual([]);
    // The listing carries what a tab shows, not what the restore reads of the broker.
    expect(w.restorer.tabs('p1', w.helper)).toEqual(w.helper.map(({ live: _l, exited: _e, ...host }) => host));
    // Adopted: when its broker later ends idle, the next connect has something to start it again from.
    expect(w.store.entry('p1', 'agent-aa')).toMatchObject({ tab: true, title: 'Old session', sessionId: 'thread-agent-aa', halted: null });
    // One whose harness had ended is remembered as that: it is not started again by itself.
    expect(w.store.entry('p1', 'agent-bb')).toMatchObject({ tab: true, halted: REASON_ENDED });
  });

  it('is keyed on the project it is asked for: another project\'s remembered sessions are not touched', async () => {
    const w = world();
    w.opened('agent-aa', { projectId: 'p1' });
    w.opened('agent-zz', { projectId: 'p2' });
    await w.restorer.restore('p2');
    expect(w.revived.map((r) => r.ref)).toEqual([{ projectId: 'p2', agentId: 'agent-zz' }]);
    expect(w.sessions.mock.calls.map((c) => c[0])).toEqual(['p2']);
    expect(w.store.entry('p1', 'agent-aa')).toMatchObject({ tries: 0 });
  });

  it('is one pass per connection: concurrent and repeated calls share it, and a reconnect runs a new one that starts nothing twice', async () => {
    const w = world();
    w.opened('agent-aa');
    const first = w.restorer.restore('p1');
    expect(w.restorer.restore('p1')).toBe(first);
    await first;
    await w.restorer.restore('p1');
    expect(w.sessions).toHaveBeenCalledTimes(1);
    expect(w.revived).toHaveLength(1);
    // The connection ends and comes back: the helper still runs the session, so nothing is started.
    w.restorer.forgetProject('p1');
    await w.restorer.restore('p1');
    expect(w.sessions).toHaveBeenCalledTimes(2);
    expect(w.revived).toHaveLength(1);
  });

  it('a reconnect during a slow pass waits for it and never starts the same session twice', async () => {
    const w = world();
    w.opened('agent-aa');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    w.setRevive(async (ref, kept) => {
      await gate;
      w.helper.push(listed(ref.agentId, { sessionId: kept.sessionId }));
      return 'started';
    });
    const first = w.restorer.restore('p1');
    await vi.waitFor(() => expect(w.revived).toHaveLength(1));
    // Flap: the connection ends and a new one asks again while the first start is still in flight.
    w.restorer.forgetProject('p1');
    const second = w.restorer.restore('p1');
    expect(second).not.toBe(first);
    await new Promise((r) => setTimeout(r, 20));
    expect(w.sessions).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);
    expect(w.revived).toHaveLength(1);
    expect(w.sessions).toHaveBeenCalledTimes(2);
  });

  it('consent missing: nothing is started and nothing is written; the tab comes back not running and says why', async () => {
    const w = world();
    w.opened('agent-aa', { harness: 'claude', conversed: true });
    const before = JSON.stringify(w.store.entry('p1', 'agent-aa'));
    w.setRevive(async () => {
      throw new Error(`${AGENT_CONSENT_REQUIRED}: Claude is not approved to run in /srv/app`);
    });
    await w.restorer.restore('p1');
    expect(JSON.stringify(w.store.entry('p1', 'agent-aa'))).toBe(before);
    // Asking for consent is not a failed start: the attention inbox is not told.
    expect(w.startFailures).toEqual([]);
    expect(w.restorer.tabs('p1', w.helper).map((t) => t.agentId)).toEqual(['agent-aa']);
    expect(w.restorer.recall({ projectId: 'p1', agentId: 'agent-aa' })).toMatchObject({ harness: 'claude', root: '/srv/app', conversed: true });
    expect(w.restorer.recall({ projectId: 'p1', agentId: 'agent-aa' })!.reason).toContain('not approved');
    // Its status reaches the strip without a mounted tab.
    expect(w.attached).toEqual(['agent-aa']);
    // Not a verdict kept across connections: once approved, the next connect starts it.
    w.restorer.forgetProject('p1');
    w.setRevive(async (ref) => {
      w.helper.push(listed(ref.agentId));
      return 'started';
    });
    await w.restorer.restore('p1');
    expect(w.revived).toHaveLength(2);
    expect(w.restorer.recall({ projectId: 'p1', agentId: 'agent-aa' })!.reason).toBeNull();
  });

  it("the Claude Agent SDK missing: nothing is started or written (no halted), the tab says so, and a later connect restores it", async () => {
    const w = world();
    w.opened('agent-aa', { harness: 'claude', conversed: true });
    const before = JSON.stringify(w.store.entry('p1', 'agent-aa'));
    w.setRevive(async () => {
      throw new Error(claudeSdkRequiredText({ status: 'missing' }));
    });
    await w.restorer.restore('p1');
    expect(JSON.stringify(w.store.entry('p1', 'agent-aa'))).toBe(before);
    expect(w.startFailures).toEqual([]);
    const reason = w.restorer.recall({ projectId: 'p1', agentId: 'agent-aa' })!.reason!;
    expect(isClaudeSdkRequired(reason)).toBe(true);
    expect(reason).toContain('restart the tab to install it');
    w.restorer.forgetProject('p1');
    w.setRevive(async (ref) => {
      w.helper.push(listed(ref.agentId));
      return 'started';
    });
    await w.restorer.restore('p1');
    expect(w.revived).toHaveLength(2);
  });

  it('a start that fails leaves the tab not running with the reason, and no later connect tries it again by itself', async () => {
    const w = world();
    w.opened('agent-aa');
    w.setRevive(async () => {
      throw new Error('not a directory: /srv/app');
    });
    await w.restorer.restore('p1');
    expect(w.store.entry('p1', 'agent-aa')!.halted).toBe('it could not be started again: not a directory: /srv/app');
    // The attention inbox is told once, with the same reason.
    expect(w.startFailures).toEqual([{ agentId: 'agent-aa', reason: 'it could not be started again: not a directory: /srv/app' }]);
    expect(w.restorer.tabs('p1', []).map((t) => t.agentId)).toEqual(['agent-aa']);
    expect(w.attached).toEqual(['agent-aa']);
    for (let i = 0; i < 5; i++) {
      w.restorer.forgetProject('p1');
      await w.restorer.restore('p1');
    }
    expect(w.revived).toHaveLength(1);
    expect(w.startFailures).toHaveLength(1);
    expect(w.restorer.recall({ projectId: 'p1', agentId: 'agent-aa' })!.reason).toContain('could not be started again');
    // The user restarts it from its tab and it works: the tab memory is clean again.
    w.restorer.started({ projectId: 'p1', agentId: 'agent-aa' }, { harness: 'codex', root: '/srv/app', sessionId: 'thread-agent-aa', title: 'Agent', resumed: true });
    expect(w.store.entry('p1', 'agent-aa')).toMatchObject({ halted: null, tries: 0 });
  });

  it('a session that is started but never comes up is started at most the cap, over any number of reconnects', async () => {
    const w = world();
    w.opened('agent-aa');
    // The start works, but the broker is gone again by the next connect and main never saw it up.
    w.setRevive(async () => 'started');
    for (let i = 0; i < MAX_AUTO_STARTS + 4; i++) {
      w.restorer.forgetProject('p1');
      await w.restorer.restore('p1');
    }
    expect(w.revived).toHaveLength(MAX_AUTO_STARTS);
    expect(w.restorer.recall({ projectId: 'p1', agentId: 'agent-aa' })!.reason).toContain('without coming up');
    expect(w.restorer.tabs('p1', []).map((t) => t.agentId)).toEqual(['agent-aa']);
  });

  it('a session main saw up is started again every time its broker is gone (an idle reap is not a failure)', async () => {
    const w = world();
    w.opened('agent-aa');
    w.setRevive(async () => 'started');
    for (let i = 0; i < MAX_AUTO_STARTS + 4; i++) {
      w.restorer.forgetProject('p1');
      await w.restorer.restore('p1');
      w.restorer.seen({ projectId: 'p1', agentId: 'agent-aa' }, 'up', false);
    }
    expect(w.revived).toHaveLength(MAX_AUTO_STARTS + 4);
  });

  it('a session whose harness ended is remembered as ended: its tab comes back not running, with a restart', async () => {
    const w = world();
    w.opened('agent-aa');
    w.restorer.seen({ projectId: 'p1', agentId: 'agent-aa' }, 'ended', true);
    await w.restorer.restore('p1');
    expect(w.revived).toEqual([]);
    expect(w.restorer.recall({ projectId: 'p1', agentId: 'agent-aa' })).toMatchObject({ reason: REASON_ENDED, conversed: true });
    expect(w.restorer.tabs('p1', []).map((t) => t.agentId)).toEqual(['agent-aa']);
  });

  it('forgets quietly what cannot be resumed, and what another running session already runs', async () => {
    const w = world();
    w.opened('agent-noid', { sessionId: null });
    w.opened('agent-claude', { harness: 'claude' });
    w.opened('agent-old', { sessionId: 'thread-shared' });
    w.helper.push(listed('agent-new', { sessionId: 'thread-shared' }));
    await w.restorer.restore('p1');
    expect(w.revived).toEqual([]);
    expect(w.restorer.tabs('p1', w.helper).map((t) => t.agentId)).toEqual(['agent-new']);
    expect(w.store.agents('p1')).toEqual(['agent-new']);
    expect(w.attached).toEqual([]);
  });

  it('a start that finds the session running elsewhere after all forgets the duplicate tab; one already running here is kept', async () => {
    const w = world();
    w.opened('agent-aa');
    w.opened('agent-bb');
    w.setRevive(async (ref) => (ref.agentId === 'agent-aa' ? 'elsewhere' : 'held'));
    await w.restorer.restore('p1');
    expect(w.store.agents('p1')).toEqual(['agent-bb']);
    expect(w.store.entry('p1', 'agent-bb')).toMatchObject({ tries: 0 });
  });

  it('stops when the connection goes: no further session is started, and a start it interrupted is not a verdict', async () => {
    const w = world();
    w.opened('agent-aa');
    w.opened('agent-bb');
    w.setRevive(async () => {
      w.setConnected(false);
      throw new Error('the channel closed');
    });
    await w.restorer.restore('p1');
    expect(w.revived).toHaveLength(1);
    expect(w.store.entry('p1', 'agent-aa')).toMatchObject({ halted: null, tries: 1 });
    expect(w.store.entry('p1', 'agent-bb')).toMatchObject({ halted: null, tries: 0 });
    // Both were attached when planned (their tabs showed restoring); nothing else once the connection went.
    expect(w.attached).toEqual(['agent-aa', 'agent-bb']);
    expect(w.restorer.restoring({ projectId: 'p1', agentId: 'agent-bb' })).toBe(false);
  });

  it('a pass cut short by a connection that only wavered (no disconnect edge) is not that connection\'s pass: the next call goes on', async () => {
    const w = world();
    w.opened('agent-aa');
    w.opened('agent-bb');
    w.setRevive(async () => {
      w.setConnected(false); // reconnecting: nothing tells the restorer the connection ended
      throw new Error('the channel closed');
    });
    await w.restorer.restore('p1');
    expect(w.revived).toHaveLength(1);
    w.setConnected(true);
    w.setRevive(async (ref, kept) => {
      w.helper.push(listed(ref.agentId, { sessionId: kept.sessionId }));
      return 'started';
    });
    await w.restorer.restore('p1');
    expect(w.revived.map((r) => r.ref.agentId)).toEqual(['agent-aa', 'agent-aa', 'agent-bb']);
    expect(w.helper.map((h) => h.agentId)).toEqual(['agent-aa', 'agent-bb']);
    // A pass that ran to its end is the connection's: asking again starts nothing and asks the helper nothing.
    const asked = w.sessions.mock.calls.length;
    await w.restorer.restore('p1');
    expect(w.sessions).toHaveBeenCalledTimes(asked);
  });

  it('a call for a project that is not connected does nothing and is not kept as that connection\'s pass', async () => {
    const w = world();
    w.opened('agent-aa');
    w.setConnected(false);
    await w.restorer.restore('p1');
    expect(w.sessions).not.toHaveBeenCalled();
    w.setConnected(true);
    await w.restorer.restore('p1');
    expect(w.revived).toHaveLength(1);
  });

  it('a helper that cannot be asked rejects the pass, and the next call tries again', async () => {
    const w = world();
    w.opened('agent-aa');
    w.sessions.mockRejectedValueOnce(new Error('the project is not connected'));
    await expect(w.restorer.restore('p1')).rejects.toThrow('not connected');
    expect(w.revived).toEqual([]);
    await w.restorer.restore('p1');
    expect(w.revived).toHaveLength(1);
  });

  it('a memory that cannot be written never fails a restore or a start', async () => {
    const w = world();
    w.opened('agent-aa');
    const broken = new Error('disk full');
    vi.spyOn(w.store, 'mark').mockImplementation(() => {
      throw broken;
    });
    vi.spyOn(w.store, 'openTab').mockImplementation(() => {
      throw broken;
    });
    w.helper.push(listed('agent-bb'));
    await expect(w.restorer.restore('p1')).resolves.toBeUndefined();
    expect(w.revived).toHaveLength(1);
    expect(w.warn).toHaveBeenCalled();
  });

  describe('in the background: the tabs are there at once, and a session being started again is restoring until it settles', () => {
    const a = { projectId: 'p1', agentId: 'agent-aa' };
    /** Every start-again waits for `release`, then does what `outcome` says. */
    const gated = (w: ReturnType<typeof world>, outcome: () => Promise<'started'> = async () => 'started') => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      w.setRevive(async (ref, kept) => {
        await gate;
        const how = await outcome();
        w.helper.push(listed(ref.agentId, { sessionId: kept.sessionId }));
        return how;
      });
      return () => release();
    };

    it('is restoring from the call on (before the helper answers), listed at once, attached, and settles running', async () => {
      const w = world();
      w.opened('agent-aa', { title: 'Fix the build' });
      const release = gated(w);
      const pass = w.restorer.restore('p1');
      // Synchronously: a listing or a tab asking right after the call sees it restoring.
      expect(w.restorer.restoring(a)).toBe(true);
      expect(w.restorer.restoringSession('p1', 'codex', 'thread-agent-aa')).toBe(true);
      expect(w.restorer.restoringSession('p1', 'claude', 'thread-agent-aa')).toBe(false);
      expect(w.restorer.tabs('p1', [])).toMatchObject([{ agentId: 'agent-aa', title: 'Fix the build', startedAt: null }]);
      await vi.waitFor(() => expect(w.revived).toHaveLength(1));
      // Attached when planned, so the status feed carries it restoring without a mounted tab.
      expect(w.attached).toEqual(['agent-aa']);
      expect(w.rechecked).toEqual([]);
      expect(w.restorer.restoring(a)).toBe(true);
      release();
      await pass;
      expect(w.restorer.restoring(a)).toBe(false);
      expect(w.restorer.restoringSession('p1', 'codex', 'thread-agent-aa')).toBe(false);
      // Looked at again once, and the panes are reported again once.
      expect(w.rechecked).toEqual(['agent-aa']);
      expect(w.passesSettled).toEqual(['p1']);
    });

    it('a start that fails settles to not running with its reason, looked at again at once (not at the end of the pass)', async () => {
      const w = world();
      w.opened('agent-aa');
      w.opened('agent-bb');
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      w.setRevive(async (ref) => {
        if (ref.agentId === 'agent-aa') throw new Error('not a directory: /srv/app');
        await gate;
        w.helper.push(listed(ref.agentId));
        return 'started';
      });
      const pass = w.restorer.restore('p1');
      await vi.waitFor(() => expect(w.revived).toHaveLength(2));
      // agent-aa failed while agent-bb is still starting: its tab already turns not running with the reason.
      expect(w.restorer.restoring(a)).toBe(false);
      expect(w.rechecked).toEqual(['agent-aa']);
      expect(w.restorer.recall(a)!.reason).toBe('it could not be started again: not a directory: /srv/app');
      expect(w.restorer.restoring({ projectId: 'p1', agentId: 'agent-bb' })).toBe(true);
      release();
      await pass;
      expect(w.rechecked).toEqual(['agent-aa', 'agent-bb']);
    });

    it('what the helper turns out to run, or what is not started, stops restoring as soon as the helper answered', async () => {
      const w = world();
      w.opened('agent-aa');
      w.opened('agent-bb');
      w.helper.push(listed('agent-aa')); // still running: held, never started
      let answer!: () => void;
      const asked = new Promise<void>((r) => (answer = r));
      w.sessions.mockImplementationOnce(async () => {
        await asked;
        return [...w.helper];
      });
      const release = gated(w);
      const pass = w.restorer.restore('p1');
      // Before the helper answered, both could be started.
      expect(w.restorer.restoring(a)).toBe(true);
      answer();
      await vi.waitFor(() => expect(w.revived).toHaveLength(1));
      expect(w.restorer.restoring(a)).toBe(false);
      expect(w.rechecked).toEqual(['agent-aa']);
      expect(w.restorer.restoring({ projectId: 'p1', agentId: 'agent-bb' })).toBe(true);
      release();
      await pass;
    });

    it('a session first learned from the helper (a dead broker it still lists) is restoring while the pass starts it', async () => {
      const w = world();
      w.helper.push(listed('agent-dd', { live: false })); // never remembered before: adopted by this pass
      const release = gated(w);
      const pass = w.restorer.restore('p1');
      expect(w.restorer.restoring({ projectId: 'p1', agentId: 'agent-dd' })).toBe(false);
      await vi.waitFor(() => expect(w.revived).toHaveLength(1));
      expect(w.restorer.restoring({ projectId: 'p1', agentId: 'agent-dd' })).toBe(true);
      release();
      await pass;
      expect(w.restorer.restoring({ projectId: 'p1', agentId: 'agent-dd' })).toBe(false);
      expect(w.passesSettled).toEqual(['p1']);
    });

    it('lists at once only what the pass keeps: a tab whose harness session another running session runs is never shown', () => {
      const w = world();
      w.opened('agent-old', { sessionId: 'thread-shared' });
      w.opened('agent-aa');
      const now = [listed('agent-new', { sessionId: 'thread-shared' })];
      expect(w.restorer.tabs('p1', now).map((t) => t.agentId)).toEqual(['agent-new', 'agent-aa']);
    });

    it('a pass that cannot ask the helper settles everything it held back; a disconnect drops them at once', async () => {
      const w = world();
      w.opened('agent-aa');
      w.sessions.mockRejectedValueOnce(new Error('the project is not connected'));
      const pass = w.restorer.restore('p1');
      expect(w.restorer.restoring(a)).toBe(true);
      await expect(pass).rejects.toThrow('not connected');
      expect(w.restorer.restoring(a)).toBe(false);
      expect(w.rechecked).toEqual(['agent-aa']);

      const release = gated(w);
      const next = w.restorer.restore('p1');
      expect(w.restorer.restoring(a)).toBe(true);
      w.restorer.forgetProject('p1');
      expect(w.restorer.restoring(a)).toBe(false);
      // A new connection's pass is not cleared by the earlier one settling.
      const third = w.restorer.restore('p1');
      expect(w.restorer.restoring(a)).toBe(true);
      release();
      await next;
      // The earlier connection's pass stopped without starting anything; the current one's mark stands.
      expect(w.restorer.restoring(a)).toBe(true);
      await third;
      expect(w.restorer.restoring(a)).toBe(false);
      expect(w.revived).toHaveLength(1);
    });

    it("a Restart from the tab that is already starting it is not a failure: nothing is written", async () => {
      const w = world();
      w.opened('agent-aa');
      w.setRevive(async () => {
        throw new Error('this agent session is already being started');
      });
      await w.restorer.restore('p1');
      expect(w.store.entry('p1', 'agent-aa')).toMatchObject({ halted: null });
    });
  });

  it('a resumed session carries the conversation of the session it resumes; a new one under the same id does not', () => {
    const w = world();
    w.opened('agent-aa', { harness: 'claude', sessionId: 'session-12345678', conversed: true });
    w.restorer.started({ projectId: 'p1', agentId: 'agent-cc' }, { harness: 'claude', root: '/srv/app', sessionId: 'session-12345678', title: 'Agent', resumed: true });
    expect(w.store.entry('p1', 'agent-cc')).toMatchObject({ conversed: true, tab: true });
    w.restorer.started({ projectId: 'p1', agentId: 'agent-aa' }, { harness: 'claude', root: '/srv/app', sessionId: 'session-new-5678', title: 'Agent', resumed: false });
    expect(w.store.entry('p1', 'agent-aa')!.conversed).toBeUndefined();
    expect(w.restorer.recall({ projectId: 'p1', agentId: 'agent-aa' })).toMatchObject({ sessionId: 'session-new-5678', conversed: false });
  });

  it('recalls nothing for an agent the user closed or that only has pane facts', () => {
    const w = world();
    w.opened('agent-aa');
    w.store.markClosed('p1', 'agent-aa');
    w.store.record('p1', 'pane-only', { harness: 'codex', cwd: '/srv/app', sessionId: null });
    expect(w.restorer.recall({ projectId: 'p1', agentId: 'agent-aa' })).toBeNull();
    expect(w.restorer.recall({ projectId: 'p1', agentId: 'pane-only' })).toBeNull();
    expect(w.restorer.tabs('p1', [])).toEqual([]);
  });
});

/**
 * A project present on two hosts: its own folder's (`local`) and `h-b`. Each presence has its own tab memory, its own
 * helper listing and its own connection; the host of an agent is what `where` (main's window records) says.
 */
function twoHosts() {
  const stores: Record<string, ResumeFactsStore> = { home: memoryResumeFacts(), 'h-b': memoryResumeFacts() };
  const helpers: Record<string, ListedSession[]> = { home: [], 'h-b': [] };
  const where = new Map<string, string>();
  const up = new Set<string>(['home', 'h-b']);
  const revived: string[] = [];
  const asked: string[] = [];
  const rechecked: string[] = [];
  const settled: string[] = [];
  let reviveWith: (ref: PaneRef) => Promise<'started' | 'held' | 'elsewhere'> = async () => 'started';
  const at = (hostId: string | undefined): string => hostId ?? 'home';
  const restorer = new SessionRestorer({
    store: stores.home!,
    storeOn: (hostId) => stores[hostId]!,
    presenceHost: (_projectId, hostId, agentId) => {
      const host = hostId ?? (agentId !== undefined ? where.get(agentId) : undefined);
      return host === undefined || host === 'local' ? undefined : host;
    },
    sessions: async (_projectId, hostId) => {
      asked.push(at(hostId));
      return [...helpers[at(hostId)]!];
    },
    revive: (ref) => {
      revived.push(`${at(ref.hostId)} ${ref.agentId}`);
      return reviveWith(ref);
    },
    attach: () => undefined,
    recheck: (ref) => void rechecked.push(`${at(ref.hostId)} ${ref.agentId}`),
    passSettled: (_projectId, hostId) => void settled.push(at(hostId)),
    isConnected: (_projectId, hostId) => up.has(at(hostId)),
    warn: vi.fn(),
  });
  /** A session the project had open on `hostId` (main's record names that host). */
  const opened = (agentId: string, hostId?: string): void => {
    if (hostId) where.set(agentId, hostId);
    restorer.started({ projectId: 'p1', agentId }, { harness: 'codex', root: '/srv/app', sessionId: `thread-${agentId}`, title: 'Agent', resumed: false });
  };
  return { stores, helpers, up, revived, asked, rechecked, settled, restorer, opened, setRevive: (f: typeof reviveWith) => void (reviveWith = f) };
}

describe('SessionRestorer: one pass per presence (a project on two hosts)', () => {
  it('a session is remembered in the memory of the host main’s record names, never in the project folder’s', () => {
    const w = twoHosts();
    w.opened('agent-home');
    w.opened('agent-far', 'h-b');
    expect(w.stores.home!.tabs('p1').map((t) => t.agentId)).toEqual(['agent-home']);
    expect(w.stores['h-b']!.tabs('p1').map((t) => t.agentId)).toEqual(['agent-far']);
    // What a restart or a revive reads back comes from the same host's memory.
    expect(w.restorer.recall({ projectId: 'p1', agentId: 'agent-far' })).toMatchObject({ sessionId: 'thread-agent-far' });
    expect(w.restorer.tabs('p1', []).map((t) => t.agentId)).toEqual(['agent-home']);
    expect(w.restorer.tabs('p1', [], 'h-b').map((t) => t.agentId)).toEqual(['agent-far']);
  });

  it('a presence’s pass asks only its own helper and starts only its own sessions, naming its host', async () => {
    const w = twoHosts();
    w.opened('agent-home');
    w.opened('agent-far', 'h-b');
    await w.restorer.restore('p1');
    expect(w.asked).toEqual(['home']);
    expect(w.revived).toEqual(['home agent-home']);
    await w.restorer.restore('p1', 'h-b');
    expect(w.asked).toEqual(['home', 'h-b']);
    expect(w.revived).toEqual(['home agent-home', 'h-b agent-far']);
    // Once per connection, each: a repeated call starts nothing again on either.
    await w.restorer.restore('p1');
    await w.restorer.restore('p1', 'h-b');
    expect(w.revived).toHaveLength(2);
    expect(w.settled.sort()).toEqual(['h-b', 'home']);
  });

  it('a presence that is not connected is not restored, whatever the project’s other presence is', async () => {
    const w = twoHosts();
    w.opened('agent-far', 'h-b');
    w.up.delete('h-b');
    await w.restorer.restore('p1', 'h-b');
    expect(w.asked).toEqual([]);
    expect(w.revived).toEqual([]);
    // Not kept as that connection's pass: its connect restores.
    w.up.add('h-b');
    await w.restorer.restore('p1', 'h-b');
    expect(w.revived).toEqual(['h-b agent-far']);
  });

  it('one presence’s connection ending forgets only its pass: the other host’s sessions are not started again, and its own are on its next connect', async () => {
    const w = twoHosts();
    w.opened('agent-home');
    w.opened('agent-far', 'h-b');
    await w.restorer.restore('p1');
    await w.restorer.restore('p1', 'h-b');
    w.revived.length = 0;
    // Host B's presence ends and comes back.
    w.restorer.forgetProject('p1', 'h-b');
    await w.restorer.restore('p1');
    expect(w.revived).toEqual([]);
    await w.restorer.restore('p1', 'h-b');
    expect(w.revived).toEqual(['h-b agent-far']);
    // The project folder's presence ends and comes back: host B's pass stands.
    w.revived.length = 0;
    w.restorer.forgetProject('p1');
    await w.restorer.restore('p1', 'h-b');
    expect(w.revived).toEqual([]);
    await w.restorer.restore('p1');
    expect(w.revived).toEqual(['home agent-home']);
  });

  it('the restoring mark is the presence’s: a slow start on one host marks nothing on the other, and ends with a recheck of its own session', async () => {
    const w = twoHosts();
    w.opened('agent-home');
    w.opened('agent-far', 'h-b');
    let release!: () => void;
    w.setRevive(() => new Promise((r) => (release = () => r('started'))));
    const pass = w.restorer.restore('p1', 'h-b');
    // Marked from the call, synchronously, by its own record's host.
    expect(w.restorer.restoring({ projectId: 'p1', agentId: 'agent-far' })).toBe(true);
    expect(w.restorer.restoring({ projectId: 'p1', agentId: 'agent-home' })).toBe(false);
    expect(w.restorer.restoringSession('p1', 'codex', 'thread-agent-far', 'h-b')).toBe(true);
    // The same harness session id on the project folder's host is another session.
    expect(w.restorer.restoringSession('p1', 'codex', 'thread-agent-far')).toBe(false);
    await vi.waitFor(() => expect(w.revived).toEqual(['h-b agent-far']));
    release();
    await pass;
    expect(w.restorer.restoring({ projectId: 'p1', agentId: 'agent-far' })).toBe(false);
    expect(w.rechecked).toEqual(['h-b agent-far']);
  });

  it('a start refused for want of that host’s approval says so for that tab only and writes nothing to either memory', async () => {
    const w = twoHosts();
    w.opened('agent-home');
    w.opened('agent-far', 'h-b');
    const before = JSON.stringify([w.stores.home!.tabs('p1'), w.stores['h-b']!.tabs('p1')]);
    w.setRevive(async (ref) => {
      if (ref.hostId === 'h-b') throw new Error(`${AGENT_CONSENT_REQUIRED}: /srv/app`);
      return 'started';
    });
    await w.restorer.restore('p1', 'h-b');
    expect(JSON.stringify([w.stores.home!.tabs('p1'), w.stores['h-b']!.tabs('p1')])).toBe(before);
    expect(w.restorer.recall({ projectId: 'p1', agentId: 'agent-far' })!.reason).toContain('not approved');
    expect(w.restorer.recall({ projectId: 'p1', agentId: 'agent-home' })!.reason).toBeNull();
    // The reason is that connection's: the other presence ending does not clear it, its own does.
    w.restorer.forgetProject('p1');
    expect(w.restorer.recall({ projectId: 'p1', agentId: 'agent-far' })!.reason).toContain('not approved');
    w.restorer.forgetProject('p1', 'h-b');
    expect(w.restorer.recall({ projectId: 'p1', agentId: 'agent-far' })!.reason).toBeNull();
  });
});
