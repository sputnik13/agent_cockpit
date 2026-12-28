import { describe, expect, it } from 'vitest';
import type { AgentLogEntry } from '@shared/agent/types';
import { ChangeDirectoryStranded, type Emit, type HarnessAdapter } from './adapter';
import { EventLog } from './log';
import { CD_STRANDED_CODE, HostSession, MOVING } from './session';

/** A harness that moves its session itself (`relocate`); a move (and a compact, rewind or goal) waits for `release`. */
class MovingAdapter implements HarnessAdapter {
  readonly harness = 'claude' as const;
  calls: unknown[][] = [];
  emit: Emit = () => {};
  how: 'relocate' | 'resume' | undefined = 'relocate';
  release: Promise<void> | null = null;
  fail: string | null = null;
  stranded = false;
  probe = async () => ({ available: true });
  capabilities = () =>
    ({ steer: true, compact: true, rewind: 'files', goal: true, ...(this.how ? { changeDirectory: this.how } : {}) }) as never;
  async start(_o: { cwd: string }, emit: Emit): Promise<void> {
    this.emit = emit;
  }
  async changeDirectory(path: string): Promise<void> {
    this.calls.push(['cd', path]);
    if (this.release) await this.release;
    if (this.stranded) throw new ChangeDirectoryStranded(`stuck in /elsewhere instead of ${path}`);
    if (this.fail) throw new Error(this.fail);
  }
  send(text: string): void {
    this.calls.push(['send', text]);
    this.emit({ type: 'turn', phase: 'started', turnId: text });
  }
  async compact(): Promise<void> {
    this.calls.push(['compact']);
    if (this.release) await this.release;
  }
  async rewind(): Promise<never> {
    this.calls.push(['rewind']);
    if (this.release) await this.release;
    return { files: [] } as never;
  }
  async goal(): Promise<string | undefined> {
    this.calls.push(['goal']);
    if (this.release) await this.release;
    return undefined;
  }
  async stopSession(): Promise<void> {
    this.calls.push(['stopSession']);
  }
  async steer(): Promise<void> {}
  async interrupt(): Promise<void> {}
  async setSetting(): Promise<void> {}
  async mcpAction(): Promise<void> {}
  async rename(): Promise<void> {}
  async setModel(): Promise<void> {}
  approve(): void {}
  answer(): void {}
  decline(): void {}
  async stop(): Promise<void> {}
}

async function setup() {
  const adapter = new MovingAdapter();
  const out: AgentLogEntry[] = [];
  const session = new HostSession(adapter, (e) => out.push(e), () => {}, new EventLog('e1'));
  await session.start('/x');
  const ended = (turnId: string) => adapter.emit({ type: 'turn', phase: 'ended', turnId, outcome: 'ok' });
  const held = (): (() => void) => {
    let release!: () => void;
    adapter.release = new Promise<void>((r) => (release = r));
    return release;
  };
  const cds = () => adapter.calls.filter((c) => c[0] === 'cd');
  return { adapter, session, ended, out, held, cds };
}

const IDLE_ONLY = { ok: false, error: 'Change the directory only while the session is idle, with nothing waiting or queued' };
const AFTER_THREAD_ACTION = { ok: false, error: 'Change the directory once the rewind, compaction or goal change has ended' };

describe('HostSession cd op', () => {
  it('moves only while idle, with nothing waiting or queued, where the harness relocates', async () => {
    const { adapter, session, ended } = await setup();
    await session.handle({ op: 'send', text: 'one' });
    expect(await session.handle({ op: 'cd', path: '/y' })).toEqual(IDLE_ONLY);
    ended('one');
    adapter.emit({ type: 'approval', requestId: 'r', kind: 'tool', title: 't', detail: 'd', choices: [] });
    expect(await session.handle({ op: 'cd', path: '/y' })).toEqual(IDLE_ONLY);
    adapter.emit({ type: 'resolved', requestId: 'r', outcome: 'declined' });
    // A harness that moves by a restart alone (Codex) has nothing to do here.
    adapter.how = 'resume';
    expect(await session.handle({ op: 'cd', path: '/y' })).toEqual({ ok: false, error: 'This session cannot move to another directory' });
    adapter.how = 'relocate';
    expect(await session.handle({ op: 'cd', path: '/y' })).toEqual({ ok: true });
    expect(adapter.calls.filter((c) => c[0] === 'cd')).toEqual([['cd', '/y']]);
  });

  for (const [what, cmd] of [
    ['a rewind apply', { op: 'rewind', point: 'p', mode: 'apply', expect: { files: [] } }],
    ['a compaction', { op: 'compact' }],
    ['a goal change', { op: 'goal', action: 'set', objective: 'o' }],
  ] as const) {
    it(`refuses while ${what} is in flight, and moves once it ended`, async () => {
      const { session, held, cds } = await setup();
      const release = held();
      const action = session.handle(cmd as never);
      await Promise.resolve();
      expect(await session.handle({ op: 'cd', path: '/y' })).toEqual(AFTER_THREAD_ACTION);
      expect(cds()).toEqual([]);
      release();
      expect(await action).toMatchObject({ ok: true });
      expect(await session.handle({ op: 'cd', path: '/y' })).toEqual({ ok: true });
    });
  }

  it('refuses every later command but stop and cd once the move went to the harness', async () => {
    const { adapter, session, held, cds } = await setup();
    const release = held();
    const move = session.handle({ op: 'cd', path: '/y' });
    await Promise.resolve();
    // While the harness moves: nothing else, and no other move; the same move asked again waits for the same answer.
    expect(await session.handle({ op: 'send', text: 'two' })).toEqual({ ok: false, error: MOVING });
    expect(await session.handle({ op: 'cd', path: '/z' })).toEqual({ ok: false, error: MOVING });
    const again = session.handle({ op: 'cd', path: '/y' });
    release();
    expect(await move).toEqual({ ok: true });
    expect(await again).toEqual({ ok: true });
    expect(cds()).toEqual([['cd', '/y']]);
    // After: the restart comes next. Asked again (main got no answer, or its restart failed) it answers at once.
    expect(await session.handle({ op: 'compact' })).toEqual({ ok: false, error: MOVING });
    expect(await session.handle({ op: 'cd', path: '/y' })).toEqual({ ok: true });
    expect(cds()).toEqual([['cd', '/y']]);
    expect(adapter.calls.filter((c) => c[0] === 'send' || c[0] === 'compact')).toEqual([]);
    expect(await session.handle({ op: 'stop' })).toEqual({ ok: true });
  });

  it('a move elsewhere once the harness moved goes to the harness; one it refuses leaves the first move owed', async () => {
    const { adapter, session, cds } = await setup();
    expect(await session.handle({ op: 'cd', path: '/y' })).toEqual({ ok: true });
    // `/cd` back to where the broker runs (its restart in /y failed): the harness is asked, never told "already".
    expect(await session.handle({ op: 'cd', path: '/x' })).toEqual({ ok: true });
    expect(cds()).toEqual([
      ['cd', '/y'],
      ['cd', '/x'],
    ]);
    adapter.fail = 'Claude Code has not trusted /z';
    expect(await session.handle({ op: 'cd', path: '/z' })).toEqual({ ok: false, error: 'Claude Code has not trusted /z' });
    // Still moved (to /x), still owed its restart: nothing else goes, and /x asked again is answered as before.
    expect(await session.handle({ op: 'send', text: 'two' })).toEqual({ ok: false, error: MOVING });
    expect(await session.handle({ op: 'cd', path: '/x' })).toEqual({ ok: true });
    expect(cds()).toHaveLength(3);
  });

  it('goes on as before when the harness refuses the move', async () => {
    const { adapter, session } = await setup();
    adapter.fail = 'Claude Code has not trusted /y';
    expect(await session.handle({ op: 'cd', path: '/y' })).toEqual({ ok: false, error: 'Claude Code has not trusted /y' });
    expect(await session.handle({ op: 'send', text: 'two' })).toEqual({ ok: true });
    expect(adapter.calls.at(-1)).toEqual(['send', 'two']);
  });

  it('stops the session, saying why, when the harness moved elsewhere and could not be moved back', async () => {
    const { adapter, session, out } = await setup();
    adapter.stranded = true;
    expect(await session.handle({ op: 'cd', path: '/y' })).toEqual({ ok: false, error: 'stuck in /elsewhere instead of /y' });
    expect(adapter.calls.filter((c) => c[0] === 'stopSession')).toHaveLength(1);
    expect(out.map((e) => e.event)).toContainEqual({ type: 'notice', level: 'warn', code: CD_STRANDED_CODE, text: 'stuck in /elsewhere instead of /y' });
    expect(session.status).toBe('ended');
    expect(await session.handle({ op: 'send', text: 'two' })).toEqual({ ok: false, error: 'the session has ended' });
  });
});
