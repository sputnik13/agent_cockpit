// @vitest-environment node
/**
 * A goal resume end to end inside the app's session view (docs/design/agent-pane-controls.md "Thread actions: compact
 * and goal"): the frame the manager builds goes through the wire's JSON and `parseCommand` to the adapter, and its
 * sentence comes back as the reply's note. Against a fake adapter (no helper, no codex).
 */
import { describe, expect, it } from 'vitest';
import type { CommandFrame, HostFrame } from '@shared/agent/hostProtocol';
import type { HarnessAdapter, Emit } from './adapter';
import { BrokerHost } from './brokerHost';

async function setup(caps: Record<string, unknown>) {
  const calls: unknown[][] = [];
  const adapter = {
    harness: 'codex',
    probe: async () => ({ available: true }),
    capabilities: () => caps,
    start: async (_o: unknown, _e: Emit) => undefined,
    send: () => undefined,
    setModel: async () => undefined,
    setSetting: async () => undefined,
    mcpAction: async () => undefined,
    interrupt: async () => undefined,
    approve: () => undefined,
    answer: () => undefined,
    decline: () => undefined,
    stop: async () => undefined,
    stopSession: async () => undefined,
    goal: async (action: string, objective?: string) => {
      calls.push(['goal', action, ...(objective === undefined ? [] : [objective])]);
      return 'Goal resumed. Goal (active): ship it';
    },
  } as unknown as HarnessAdapter;
  const h = new BrokerHost({
    bindingId: 'b1', harness: 'codex', root: '/', profileHash: 'p',
    adapter, broker: { client: {} as never, id: 'b1', from: 0, sessionId: 's' },
  });
  await h.start();
  const replies: Array<Extract<HostFrame, { type: 'reply' }>> = [];
  const r = h.connect({ type: 'hello', protocol: 1, profileHash: 'p', bindingId: 'b1', key: 'k' });
  if (r.kind !== 'open') throw new Error('refused');
  r.connection.onFrame((f) => {
    if (f.type === 'reply') replies.push(f);
  });
  // As the manager sends it (`BrokerManager.goal(ref, 'resume')`), through the wire's JSON.
  const send = (frame: CommandFrame): void => r.connection.send(JSON.parse(JSON.stringify(frame)) as CommandFrame);
  return { calls, replies, send };
}
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 20));

describe('a goal resume through the session view', () => {
  it('reaches the adapter as a resume with no objective and replies with its sentence', async () => {
    const s = await setup({ goal: true, goalResume: true });
    s.send({ id: 1, op: 'goal', action: 'resume' });
    await tick();
    expect(s.calls).toEqual([['goal', 'resume']]);
    expect(s.replies).toEqual([{ type: 'reply', id: 1, ok: true, note: 'Goal resumed. Goal (active): ship it' }]);
  });

  it('is refused, never passed on, by a session without goalResume (an older adapter)', async () => {
    const s = await setup({ goal: true });
    s.send({ id: 2, op: 'goal', action: 'resume' });
    await tick();
    expect(s.calls).toEqual([]);
    expect(s.replies).toEqual([{ type: 'reply', id: 2, ok: false, error: 'This session cannot resume a goal' }]);
  });

  it('an unknown goal action is an invalid command, as an older host answers a resume', async () => {
    const s = await setup({ goal: true, goalResume: true });
    s.send({ id: 3, op: 'goal', action: 'pause' } as never);
    await tick();
    expect(s.calls).toEqual([]);
    expect(s.replies).toEqual([{ type: 'reply', id: 3, ok: false, error: 'invalid command' }]);
  });
});
