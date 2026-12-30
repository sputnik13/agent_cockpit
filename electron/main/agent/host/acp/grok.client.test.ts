// @vitest-environment node
/**
 * grok's row of the ACP tables (P3, GT2/GT9/GT11/GT13): what the client sends to `grok agent stdio`, with which params,
 * and which of grok's requests it may answer with a result. Mirrors `TestAcpGrokTableIsPinned` and the extension tests
 * in `remote-helper/agent_grok_test.go`.
 */
import { describe, expect, it, vi } from 'vitest';
import { AcpClient, type AcpHandlers } from './client';
import { ACP_TABLES, GROK_EXTENSIONS, acpTableFor } from './protocol';
import type { AcpLine, AcpTransport, AcpViewEnd } from './transport';

class Wire implements AcpTransport {
  readonly attached = Promise.resolve();
  readonly lines: Record<string, unknown>[] = [];
  private on: Array<(l: AcpLine) => void> = [];
  write(line: string): void {
    this.lines.push(JSON.parse(line) as Record<string, unknown>);
  }
  onLine(h: (l: AcpLine) => void): void {
    this.on.push(h);
  }
  onGap(): void {}
  onExit(_h: (w: AcpViewEnd) => void): void {}
  async close(): Promise<void> {}
  push(msg: unknown): void {
    for (const h of this.on) h({ kind: 'direct', line: JSON.stringify(msg) });
  }
}
const make = (harness = 'grok') => {
  const w = new Wire();
  const h = { notification: vi.fn(), request: vi.fn(), record: vi.fn(), gap: vi.fn(), exit: vi.fn() };
  return { w, h, c: new AcpClient(w, 'g', h as unknown as AcpHandlers, 1000, acpTableFor(harness)) };
};
const S = 'sess';

describe("grok's ACP row", () => {
  it('is pinned: the ACP methods agy sends, the seven extensions, the model only, permission requests only', () => {
    const t = ACP_TABLES['grok']!;
    expect([...t.requests]).toEqual([
      'initialize',
      'session/new',
      'session/load',
      'session/prompt',
      'session/set_mode',
      'session/set_config_option',
      '_x.ai/task/list',
      '_x.ai/subagent/list_running',
      '_x.ai/task/kill',
      '_x.ai/subagent/cancel',
      '_x.ai/session/background_work/kill',
      '_x.ai/interject',
      '_x.ai/interject/withdraw',
    ]);
    expect([...t.notifications]).toEqual(['session/cancel']);
    expect([...t.agentRequests]).toEqual(['session/request_permission']);
    expect([...t.configIds]).toEqual(['model']);
    expect(t.cancelMeta).toBe(true);
    expect(t.paramKeys).toBe(GROK_EXTENSIONS);
  });

  it('never sends a method outside the row, nor one only agy would send', async () => {
    const { w, c } = make();
    for (const m of ['authenticate', 'session/resume', 'session/fork', 'session/list', 'session/close', 'session/set_model', 'fs/read_text_file', 'terminal/create', '_x.ai/session/delete', '_x.ai/hooks/trust', '_x.ai/always_approve'])
      await expect(c.request(m, { sessionId: S })).rejects.toThrow('the grok adapter does not send');
    expect(w.lines).toEqual([]);
  });

  it('sends each extension only with its exact keys, all strings', async () => {
    const { w, c } = make();
    for (const [m, keys] of Object.entries(GROK_EXTENSIONS)) {
      const ok = Object.fromEntries(keys.map((k) => [k, 'x']));
      await expect(c.request(m, { ...ok, extra: 'y' })).rejects.toThrow('only with');
      await expect(c.request(m, { ...ok, sessionId: 1 })).rejects.toThrow('only with');
      if (keys.length > 1) await expect(c.request(m, { sessionId: 'x' })).rejects.toThrow('only with');
      void c.request(m, ok).catch(() => undefined);
    }
    expect(w.lines.map((l) => l['method'])).toEqual(Object.keys(GROK_EXTENSIONS));
  });

  it('sets the model only, never the mode or the thinking level', async () => {
    const { w, c } = make();
    for (const id of ['mode', 'thought_level', 'effort'])
      await expect(c.request('session/set_config_option', { sessionId: S, configId: id, value: 'v' })).rejects.toThrow('the grok adapter sets only the model');
    void c.request('session/set_config_option', { sessionId: S, configId: 'model', value: 'v' }).catch(() => undefined);
    expect(w.lines).toHaveLength(1);
  });

  it('cancels only with _meta.cancelSubagents set, so a turn interrupt never stops a background agent unasked', () => {
    const { w, c } = make();
    expect(() => c.notify('session/cancel', { sessionId: S })).toThrow('cancelSubagents');
    expect(() => c.notify('session/cancel', { sessionId: S, _meta: {} })).toThrow('cancelSubagents');
    expect(() => c.notify('session/cancel', { sessionId: S, _meta: { cancelSubagents: 'false' } })).toThrow('cancelSubagents');
    expect(() => c.notify('session/cancel', { sessionId: S, _meta: { cancelSubagents: false, other: 1 } })).toThrow('cancelSubagents');
    c.notify('session/cancel', { sessionId: S, _meta: { cancelSubagents: false } });
    expect(w.lines).toEqual([{ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: S, _meta: { cancelSubagents: false } } }]);
  });

  it("answers a request outside agentRequests only with an error, never a result (grok's fs/* and terminal/*)", () => {
    const { w, c, h } = make();
    w.push({ jsonrpc: '2.0', id: 7, method: 'fs/read_text_file', params: { path: '/etc/passwd' } });
    w.push({ jsonrpc: '2.0', id: 8, method: 'elicitation/create', params: {} });
    w.push({ jsonrpc: '2.0', id: 9, method: 'session/request_permission', params: {} });
    expect(h.request).toHaveBeenCalledTimes(3);
    expect(() => c.respond(7, { content: 'x' })).toThrow('does not answer fs/read_text_file');
    expect(() => c.respond(8, { action: 'accept' })).toThrow('does not answer elicitation/create');
    c.respondError(7, -32601, 'method not found');
    c.respond(9, { outcome: { outcome: 'cancelled' } });
    expect(w.lines.map((l) => [l['id'], 'result' in l ? 'result' : 'error'])).toEqual([
      [7, 'error'],
      [9, 'result'],
    ]);
  });

  it("agy's row still answers its two agent requests with a result", () => {
    const { w, c } = make('agy');
    w.push({ jsonrpc: '2.0', id: 1, method: 'elicitation/create', params: {} });
    w.push({ jsonrpc: '2.0', id: 2, method: 'brand/new', params: {} });
    c.respond(1, { action: 'decline' });
    expect(() => c.respond(2, {})).toThrow('the Antigravity adapter does not answer brand/new');
    expect(w.lines).toHaveLength(1);
  });
});
