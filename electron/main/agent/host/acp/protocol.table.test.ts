// @vitest-environment node
/** The per-harness ACP tables (P2, GT2): agy's row pinned, a harness with no row refused, one row never widening another. */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AcpClient, type AcpHandlers } from './client';
import { ACP_NO_TABLE, ACP_TABLES, acpTableFor, type AcpHarnessTable } from './protocol';
import type { AcpLine, AcpTransport, AcpViewEnd } from './transport';

class Wire implements AcpTransport {
  readonly attached = Promise.resolve();
  readonly lines: Record<string, unknown>[] = [];
  write(line: string): void {
    this.lines.push(JSON.parse(line) as Record<string, unknown>);
  }
  onLine(_h: (l: AcpLine) => void): void {}
  onGap(): void {}
  onExit(_h: (w: AcpViewEnd) => void): void {}
  async close(): Promise<void> {}
}
const handlers = {
  notification: () => {},
  request: () => {},
  record: () => {},
  gap: () => {},
  exit: () => {},
} as unknown as AcpHandlers;
const clientFor = (table: AcpHarnessTable = acpTableFor('agy')): { w: Wire; c: AcpClient } => {
  const w = new Wire();
  return { w, c: new AcpClient(w, 'n', handlers, 1000, table) };
};
const REFUSED = /does not send|sets only/;
const cfg = (configId: string) => ({ sessionId: 's', configId, value: 'v' });

describe('per-harness ACP tables', () => {
  it("agy's row is exactly what the allowlists held before", () => {
    expect(Object.keys(ACP_TABLES)).toEqual(['agy', 'grok']);
    expect(acpTableFor('agy')).toEqual({
      requests: [
        'initialize',
        'session/new',
        'session/load',
        'session/prompt',
        'session/set_mode',
        'session/set_config_option',
      ],
      notifications: ['session/cancel'],
      agentRequests: ['session/request_permission', 'elicitation/create'],
      configIds: ['model', 'thought_level'],
    });
  });

  it('a client built with ACP_NO_TABLE sends nothing', async () => {
    const { w, c } = clientFor(ACP_NO_TABLE);
    for (const m of [
      'initialize',
      'session/new',
      'session/load',
      'session/prompt',
      'session/set_mode',
      'session/set_config_option',
    ]) {
      await expect(
        c.request(m, m === 'session/set_config_option' ? cfg('model') : {}),
      ).rejects.toThrow(REFUSED);
    }
    expect(() => c.notify('session/cancel', { sessionId: 's' })).toThrow(REFUSED);
    expect(w.lines).toEqual([]);
  });

  it('every non-test `new AcpClient(` in electron/ names its table', () => {
    const files: string[] = [];
    const walk = (d: string): void => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) files.push(p);
      }
    };
    walk(join(process.cwd(), 'electron'));
    const sites: string[] = [];
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      for (const m of src.matchAll(/new AcpClient\(/g)) {
        let depth = 0;
        let end = m.index! + m[0].length - 1;
        for (; end < src.length; end++) {
          if ('([{'.includes(src[end]!)) depth++;
          else if (')]}'.includes(src[end]!) && --depth === 0) break;
        }
        const call = src.slice(m.index!, end + 1);
        if (!/acpTableFor\(|\btable\b/.test(call.slice(call.lastIndexOf('}'))))
          sites.push(`${f}: ${call.slice(0, 60)}`);
      }
    }
    expect(sites).toEqual([]);
    expect(files.some((f) => f.endsWith('agy/adapter.ts'))).toBe(true);
  });

  it('a harness id with no row may send and set nothing', async () => {
    for (const id of ['GROK', '', 'AGY', 'toString', '__proto__', 'constructor'])
      expect(acpTableFor(id)).toBe(ACP_NO_TABLE);
    expect(ACP_NO_TABLE).toEqual({
      requests: [],
      notifications: [],
      agentRequests: [],
      configIds: [],
    });
    const { w, c } = clientFor(acpTableFor('GROK'));
    for (const m of [
      'initialize',
      'session/new',
      'session/load',
      'session/prompt',
      'session/set_mode',
      'session/set_config_option',
    ]) {
      await expect(
        c.request(m, m === 'session/set_config_option' ? cfg('model') : {}),
      ).rejects.toThrow(REFUSED);
    }
    expect(() => c.notify('session/cancel', { sessionId: 's' })).toThrow();
    expect(w.lines).toEqual([]);
  });

  it("another harness's row neither widens agy nor is widened by it", async () => {
    const other: AcpHarnessTable = {
      requests: ['session/set_config_option', 'x/other'],
      notifications: [],
      agentRequests: [],
      configIds: ['effort'],
    };
    const agy = clientFor();
    await expect(agy.c.request('x/other', {})).rejects.toThrow(REFUSED);
    await expect(agy.c.request('session/set_config_option', cfg('effort'))).rejects.toThrow(
      REFUSED,
    );
    void agy.c.request('session/set_config_option', cfg('model')).catch(() => undefined);
    expect(agy.w.lines).toHaveLength(1);

    const o = clientFor(other);
    await expect(o.c.request('session/set_config_option', cfg('model'))).rejects.toThrow(REFUSED);
    await expect(o.c.request('session/prompt', {})).rejects.toThrow(REFUSED);
    void o.c.request('session/set_config_option', cfg('effort')).catch(() => undefined);
    void o.c.request('x/other', {}).catch(() => undefined);
    expect(
      o.w.lines.map((l) => [l['method'], (l['params'] as { configId?: string }).configId]),
    ).toEqual([
      ['session/set_config_option', 'effort'],
      ['x/other', undefined],
    ]);
  });
});
