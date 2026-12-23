// @vitest-environment node
/** Stop semantics of the in-app session view, against a fake adapter (no helper). */
import { describe, expect, it } from 'vitest';
import type { HostFrame } from '@shared/agent/hostProtocol';
import type { HarnessAdapter, Emit } from './adapter';
import { BrokerHost } from './brokerHost';

function fake(stopSession: () => Promise<void>) {
  const calls: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const a = {
    harness: 'codex',
    probe: async () => ({ available: true }),
    capabilities: () => ({}),
    start: async (_o: unknown, _e: Emit) => undefined,
    send: (t: string) => void calls.push(`send:${t}`),
    setModel: async () => undefined,
    setSetting: async () => undefined,
    mcpAction: async () => undefined,
    interrupt: async () => undefined,
    approve: () => undefined,
    answer: () => undefined,
    decline: () => undefined,
    stop: async () => void calls.push('stop'),
    stopSession: async () => {
      calls.push('stopSession');
      await gate;
      await stopSession();
    },
  } as unknown as HarnessAdapter;
  return { a, calls, release };
}

async function setup(stopSession: () => Promise<void> = async () => undefined) {
  const f = fake(stopSession);
  let ended = 0;
  const h = new BrokerHost({
    bindingId: 'b1', harness: 'codex', root: '/', profileHash: 'p',
    adapter: f.a, broker: { client: {} as never, id: 'b1', from: 0, sessionId: 's' }, onViewEnded: () => ended++,
  });
  await h.start();
  const order: string[] = [];
  const r = h.connect({ type: 'hello', protocol: 1, profileHash: 'p', bindingId: 'b1', key: 'k' });
  if (r.kind !== 'open') throw new Error('refused');
  r.connection.onFrame((fr: HostFrame) => order.push(fr.type === 'reply' ? `reply:${fr.id}:${fr.ok}` : fr.type));
  r.connection.onClose(() => order.push('CLOSE'));
  return { h, f, conn: r.connection, order, ended: () => ended };
}
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 20));

describe('stopping a session view', () => {
  it('replies to the stop before the reader is closed', async () => {
    const s = await setup();
    s.conn.send({ id: 1, op: 'stop' });
    s.f.release();
    await tick();
    expect(s.order.indexOf('reply:1:true')).toBeGreaterThanOrEqual(0);
    expect(s.order.indexOf('reply:1:true')).toBeLessThan(s.order.indexOf('CLOSE'));
    expect(s.ended()).toBe(0);
  });

  it('refuses commands while a stop is in progress, and two stops share one', async () => {
    const s = await setup();
    s.conn.send({ id: 1, op: 'stop' });
    s.conn.send({ id: 2, op: 'stop' });
    s.conn.send({ id: 3, op: 'send', text: 'hi' });
    await tick();
    expect(s.order).toContain('reply:3:false');
    expect(s.f.calls.filter((c) => c === 'stopSession')).toHaveLength(1);
    expect(s.order.some((o) => o.startsWith('reply:2'))).toBe(false); // still waiting on the one stop
    s.f.release();
    await tick();
    expect(s.order).toContain('reply:1:true');
    expect(s.order).toContain('reply:2:true');
    expect(s.f.calls).not.toContain('send:hi');
  });

  it('a broker that is already gone counts as stopped', async () => {
    const s = await setup(async () => {
      throw new Error('agent-stop: no such broker');
    });
    s.conn.send({ id: 1, op: 'stop' });
    s.f.release();
    await tick();
    expect(s.order).toContain('reply:1:true');
    expect(s.order).toContain('CLOSE');
  });

  it('a failed stop is refused and reports the view as over, so it can be reattached', async () => {
    const s = await setup(async () => {
      throw new Error('helper unreachable');
    });
    s.conn.send({ id: 1, op: 'stop' });
    s.f.release();
    await tick();
    expect(s.order).toContain('reply:1:false');
    expect(s.ended()).toBe(1);
  });

  it('refuses a new reader after the view ended', async () => {
    const s = await setup();
    await s.h.detach();
    expect(s.h.connect({ type: 'hello', protocol: 1, profileHash: 'p', bindingId: 'b1', key: 'k' })).toEqual({ kind: 'gone' });
  });
});
