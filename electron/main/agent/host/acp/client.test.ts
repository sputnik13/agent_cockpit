// @vitest-environment node
/** The ACP client's one write site: the allowlist, its ids, and answers only to what agy asked (AT32, AT33). */
import { describe, expect, it, vi } from 'vitest';
import { AcpClient, AcpTimeoutError, type AcpHandlers } from './client';
import { ACP_CLIENT_NOTIFICATIONS, ACP_CLIENT_REQUESTS, AcpError, acpTableFor, boundedName } from './protocol';
import { brokerAcpTransport, type AcpLine, type AcpTransport, type AcpViewEnd } from './transport';
import type { AttachHandlers, BrokerClient } from '../broker';

class Wire implements AcpTransport {
  readonly attached = Promise.resolve();
  readonly lines: Record<string, unknown>[] = [];
  private on: Array<(l: AcpLine) => void> = [];
  private ex: Array<(w: AcpViewEnd) => void> = [];
  write(line: string): void {
    this.lines.push(JSON.parse(line) as Record<string, unknown>);
  }
  onLine(h: (l: AcpLine) => void): void {
    this.on.push(h);
  }
  onGap(): void {}
  onExit(h: (w: AcpViewEnd) => void): void {
    this.ex.push(h);
  }
  async close(): Promise<void> {}
  push(msg: unknown, seq?: number): void {
    const line = typeof msg === 'string' ? msg : JSON.stringify(msg);
    for (const h of this.on) h(seq === undefined ? { kind: 'direct', line } : { kind: 'frame', seq, line });
  }
  exit(why: AcpViewEnd): void {
    for (const h of this.ex) h(why);
  }
}

function make(timeoutMs?: number): { w: Wire; c: AcpClient; h: { [K in keyof AcpHandlers]: ReturnType<typeof vi.fn> } } {
  const w = new Wire();
  const h = { notification: vi.fn(), request: vi.fn(), record: vi.fn(), gap: vi.fn(), exit: vi.fn() };
  const c = new AcpClient(w, 'n0nce', h as unknown as AcpHandlers, timeoutMs, acpTableFor('agy'));
  return { w, c, h };
}

/** agy asks `q-1`; the view's answer goes through the one write site with an extra key on its body. */
function h_answer(c: AcpClient, w: Wire): void {
  w.push({ jsonrpc: '2.0', id: 'q-1', method: 'session/request_permission', params: {} });
  (c as unknown as { answer(id: string, body: Record<string, unknown>): void }).answer('q-1', { result: { ok: true }, extra: 'x' });
}

describe('AcpClient', () => {
  it('sends only the allowlisted methods, each line with jsonrpc 2.0 and a nonce id', async () => {
    const { w, c } = make();
    // set_config_option only with its exact params (the model or the thinking level): see the next test.
    const params = (m: string): Record<string, unknown> => (m === 'session/set_config_option' ? { sessionId: 's', configId: 'model', value: 'm' } : {});
    for (const m of ACP_CLIENT_REQUESTS) void c.request(m, params(m)).catch(() => undefined);
    c.notify('session/cancel', { sessionId: 's' });
    expect(w.lines.map((l) => l['method'])).toEqual([...ACP_CLIENT_REQUESTS, ...ACP_CLIENT_NOTIFICATIONS]);
    expect(w.lines.every((l) => l['jsonrpc'] === '2.0')).toBe(true);
    expect(w.lines.slice(0, 6).map((l) => l['id'])).toEqual(['n0nce-1', 'n0nce-2', 'n0nce-3', 'n0nce-4', 'n0nce-5', 'n0nce-6']);
    expect(w.lines[6]).not.toHaveProperty('id');
  });

  it('session/set_config_option goes only for the model or the thinking level, with exactly its keys (wave A1)', async () => {
    const { w, c } = make();
    for (const p of [{}, { sessionId: 's', configId: 'mode', value: 'auto' }, { sessionId: 's', configId: 'x', value: 'y' }, { sessionId: 's', configId: 'model', value: 'm', modeId: 'auto' }]) {
      await expect(c.request('session/set_config_option', p)).rejects.toThrow(/sets only the model and the thinking level/);
    }
    expect(() => c.notify('session/set_config_option' as never, { sessionId: 's', configId: 'model', value: 'm' })).toThrow(/does not send/);
    expect(w.lines).toEqual([]);
    void c.request('session/set_config_option', { sessionId: 's', configId: 'thought_level', value: 'high' }).catch(() => undefined);
    expect(w.lines.map((l) => l['params'])).toEqual([{ sessionId: 's', configId: 'thought_level', value: 'high' }]);
  });

  it('writes only the JSON-RPC keys: an extra key on the message is never sent, and jsonrpc is always 2.0', () => {
    const { w, c } = make();
    const write = (m: Record<string, unknown>): void => (c as unknown as { write(m: Record<string, unknown>): void }).write(m);
    write({ id: 'n0nce-9', method: 'initialize', params: { a: 1 }, jsonrpc: '1.0', extra: 'x', result: 'r' });
    write({ method: 'session/cancel', params: { sessionId: 's' }, extra: 'x' });
    h_answer(c, w);
    expect(w.lines[0]).toEqual({ jsonrpc: '2.0', id: 'n0nce-9', method: 'initialize', params: { a: 1 } });
    expect(w.lines[1]).toEqual({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 's' } });
    expect(w.lines[2]).toEqual({ jsonrpc: '2.0', id: 'q-1', result: { ok: true } });
  });

  it("knows its own request ids only: another view's, a bare nonce or a number is not its own", async () => {
    const { c } = make();
    let id = '';
    void c.request('initialize', {}, { onId: (i) => (id = i) }).catch(() => undefined);
    expect(c.isOwn(id)).toBe(true);
    expect(c.isOwn('0ther-1')).toBe(false);
    expect(c.isOwn('n0nce')).toBe(false);
    expect(c.isOwn('xn0nce-1')).toBe(false);
    expect(c.isOwn(1)).toBe(false);
  });

  it('settles a request when its answer line is handled, before the next line of the same chunk', async () => {
    const { w, c, h } = make();
    const order: string[] = [];
    h.notification.mockImplementation(() => order.push('next line'));
    let id = '';
    const answered = c.request('session/set_mode', {}, { onId: (i) => (id = i), onSettled: (err) => order.push(err ? 'failed' : 'settled') });
    let id2 = '';
    const refused = c.request('session/set_mode', {}, { onId: (i) => (id2 = i), onSettled: (err) => order.push(err ? 'failed' : 'settled') });
    refused.catch(() => undefined);
    w.push({ jsonrpc: '2.0', id, result: {} });
    w.push({ jsonrpc: '2.0', method: 'session/update', params: {} });
    w.push({ jsonrpc: '2.0', id: id2, error: { code: -32602, message: 'no' } });
    expect(order).toEqual(['settled', 'next line', 'failed']);
    await answered;
  });

  it('a request with no answer in time fails with a timeout error, settled once', async () => {
    const { c } = make(10);
    const settled = vi.fn();
    await expect(c.request('session/set_mode', {}, { onSettled: settled })).rejects.toBeInstanceOf(AcpTimeoutError);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(settled.mock.calls[0]![0]).toBeInstanceOf(AcpTimeoutError);
  });

  it.each(['authenticate', 'logout', 'session/resume', 'session/fork', 'session/close', 'session/list', 'session/set_model', 'fs/read_text_file', 'terminal/create'])(
    'refuses %s before anything is written',
    async (method) => {
      const { w, c } = make();
      await expect(c.request(method as never, {})).rejects.toThrow(/does not send/);
      expect(() => c.notify(method as never, {})).toThrow(/does not send/);
      expect(w.lines).toEqual([]);
    },
  );

  it('session/cancel is a notification only, never a request', async () => {
    const { w, c } = make();
    await expect(c.request('session/cancel' as never, {})).rejects.toThrow(/does not send/);
    expect(() => c.notify('session/prompt' as never, {})).toThrow(/does not send/);
    expect(w.lines).toEqual([]);
  });

  it('an answer resolves its request; an error answer rejects with its code; another id is ignored', async () => {
    const { w, c } = make();
    const a = c.request('initialize', {});
    const b = c.request('session/new', {});
    w.push({ jsonrpc: '2.0', id: 'other-1', result: { x: 1 } });
    w.push({ jsonrpc: '2.0', id: 'n0nce-1', result: { ok: true } });
    w.push({ jsonrpc: '2.0', id: 'n0nce-2', error: { code: -32000, message: 'Authentication required' } });
    await expect(a).resolves.toEqual({ ok: true });
    const err = await b.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AcpError);
    expect((err as AcpError).code).toBe(-32000);
  });

  it('answers only a request agy made of this view, once', () => {
    const { w, c, h } = make();
    expect(() => c.respond('agy-1', {})).toThrow(/not waiting/);
    w.push({ jsonrpc: '2.0', id: 'agy-1', method: 'session/request_permission', params: { a: 1 } }, 4);
    expect(h.request).toHaveBeenCalledWith('agy-1', 'session/request_permission', { a: 1 }, 4);
    expect(c.waitsFor('agy-1')).toBe(true);
    c.respond('agy-1', { outcome: { outcome: 'cancelled' } });
    expect(c.waitsFor('agy-1')).toBe(false);
    expect(() => c.respond('agy-1', {})).toThrow(/not waiting/);
    expect(w.lines).toEqual([{ jsonrpc: '2.0', id: 'agy-1', result: { outcome: { outcome: 'cancelled' } } }]);
  });

  it('notifications carry their frame number; other lines go to record', () => {
    const { w, h } = make();
    w.push({ jsonrpc: '2.0', method: 'session/update', params: { u: 1 } }, 9);
    w.push({ jsonrpc: '2.0', method: '_cockpit/session_state', params: {} });
    w.push({ type: 'broker_exit', stderr: 'x' });
    w.push('not json');
    expect(h.notification.mock.calls).toEqual([
      ['session/update', { u: 1 }, 9],
      ['_cockpit/session_state', {}, null],
    ]);
    expect(h.record.mock.calls).toEqual([[{ type: 'broker_exit', stderr: 'x' }], [null]]);
  });

  it('a request times out; a prompt (no limit) does not; every waiting request fails when the view ends', async () => {
    vi.useFakeTimers();
    try {
      const { w, c, h } = make(1000);
      const a = c.request('initialize', {});
      const p = c.request('session/prompt', {}, { timeoutMs: null });
      vi.advanceTimersByTime(1500);
      await expect(a).rejects.toThrow(/did not answer initialize/);
      w.exit({ exited: true, detail: 'agy exited (1)' });
      await expect(p).rejects.toThrow('agy exited (1)');
      expect(h.exit).toHaveBeenCalled();
      await expect(c.request('initialize', {})).rejects.toThrow('agy exited (1)');
    } finally {
      vi.useRealTimers();
    }
  });

  it('boundedName keeps short plain names only', () => {
    expect(boundedName('tool_call_update')).toBe('tool_call_update');
    expect(boundedName('a'.repeat(65))).toBe('other');
    expect(boundedName('x y')).toBe('other');
    expect(boundedName(3)).toBe('other');
  });
});

describe('brokerAcpTransport', () => {
  function broker(): { client: BrokerClient; handlers: () => AttachHandlers; sent: string[]; attach: ReturnType<typeof vi.fn> } {
    let hs: AttachHandlers | undefined;
    const sent: string[] = [];
    const attach = vi.fn(async (_id: string, _from: number, h: AttachHandlers) => {
      hs = h;
      return { send: (l: string) => void sent.push(l), close: vi.fn() };
    });
    return { client: { attach } as unknown as BrokerClient, handlers: () => hs!, sent, attach };
  }

  it('a gap does not end the view; exit does, once', async () => {
    const b = broker();
    const t = brokerAcpTransport(b.client, 'b1', 0);
    const gaps: number[] = [];
    const exits: AcpViewEnd[] = [];
    const lines: AcpLine[] = [];
    t.onGap((n) => gaps.push(n));
    t.onExit((w) => exits.push(w));
    t.onLine((l) => lines.push(l));
    t.write('early');
    await t.attached;
    expect(b.attach).toHaveBeenCalledWith('b1', 0, expect.anything());
    expect(b.sent).toEqual(['early']);
    b.handlers().onEvent({ type: 'gap', firstSeq: 12 } as never);
    b.handlers().onEvent({ type: 'frame', seq: 12, line: '{}' } as never);
    b.handlers().onEvent({ type: 'direct', line: '{"a":1}' } as never);
    expect(gaps).toEqual([12]);
    expect(lines).toEqual([
      { kind: 'frame', seq: 12, line: '{}' },
      { kind: 'direct', line: '{"a":1}' },
    ]);
    b.handlers().onEvent({ type: 'exit', code: 3 } as never);
    b.handlers().onClose?.(undefined as never);
    expect(exits).toEqual([{ exited: true, detail: 'agy exited (3)' }]);
    expect(() => t.write('late')).toThrow(/not attached/);
  });
});
