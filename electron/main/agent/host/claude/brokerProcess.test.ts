// @vitest-environment node
/**
 * The real Claude Agent SDK driving a stand-in `claude` that lives in a real helper
 * broker (no real claude, no quota). The SDK talks to the broker through
 * `brokerProcess`; dropping the SDK and attaching a new one must find the same binary.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { query, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BrokerClient, LocalBrokerSpawn, type BrokerSpec } from '../broker';
import type { AgentEvent } from '@shared/agent/types';
import { ClaudeAdapter } from './adapter';
import { brokerProcess } from './brokerProcess';

const SESSION = '11111111-2222-3333-4444-555555555555';
let work: string;
let helper: string;
let env: NodeJS.ProcessEnv;
let client: BrokerClient;
let hash: string;
let seq = 0;
const newId = (): string => `bp${String(++seq).padStart(6, '0')}x`;

// A stand-in for the claude binary: answers the SDK's control requests, and answers each
// user message with its own pid and how many `initialize` requests it has seen.
const FAKE = `#!/usr/bin/env node
const rl = require('readline').createInterface({ input: process.stdin });
let inits = 0;
let waiting = null; // an approval the binary has asked for and not had answered
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const ask = () => out({ type: 'control_request', request_id: 'perm-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm x' }, tool_use_id: 'tu1' } });
rl.on('line', (l) => {
  const m = JSON.parse(l);
  if (m.type === 'control_response') {
    require('fs').appendFileSync('answers.log', l + '\\n');
    waiting = null;
  } else if (m.type === 'control_request') {
    if (m.request.subtype === 'initialize') { inits++; if (waiting) setTimeout(ask, 50); } // a new view is asked again
    const response = m.request.subtype === 'mcp_status' ? { mcpServers: [] }
      : { commands: [], models: [], output_style: 'default', available_output_styles: [], account: {}, current_permission_mode: 'default' };
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } });
  } else if (m.type === 'user') {
    const text = typeof m.message.content === 'string' ? m.message.content : m.message.content.map((c) => c.text).join('');
    if (text === 'quit') process.exit(0);
    if (text === 'approve') { waiting = 'perm-1'; return ask(); }
    out({ type: 'assistant', session_id: '${SESSION}', parent_tool_use_id: null, uuid: 'a' + Math.random(),
      message: { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [{ type: 'text', text: 'pid=' + process.pid + ' inits=' + inits + ' said=' + text }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } } });
    out({ type: 'result', subtype: 'success', is_error: false, session_id: '${SESSION}', uuid: 'r' + Math.random(), result: 'done', duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, permission_denials: [] });
  }
});
`;

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'bpt-'));
  const bin = join(work, 'bin');
  mkdirSync(bin);
  helper = join(bin, 'helper');
  execFileSync('go', ['build', '-o', helper, '.'], {
    cwd: resolve(__dirname, '../../../../../remote-helper'),
    env: { ...process.env, GOCACHE: '/tmp/gocache-broker' },
  });
  writeFileSync(join(bin, 'claude'), FAKE);
  chmodSync(join(bin, 'claude'), 0o755);
  env = { PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`, HOME: work };
  hash = randomBytes(32).toString('hex');
  client = new BrokerClient(new LocalBrokerSpawn(helper, env), hash);
});

afterAll(async () => {
  for (const b of await client.list().catch(() => [])) await client.stop(b.id).catch(() => undefined);
  rmSync(join(`/tmp/cockpit-agent-${process.getuid?.()}`, hash.slice(0, 16)), { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
});

const spec = (): BrokerSpec => ({ harness: 'claude', projectRoot: work, dir: work, sessionId: SESSION, resume: false, projectId: 'p1', profileHash: hash });

/** One SDK query over the broker; sends `prompts` in turn and returns the assistant texts. */
async function conversation(id: string, from: number, prompts: string[]): Promise<{ texts: string[]; done: () => void }> {
  const ac = new AbortController();
  const queue: string[] = [...prompts];
  let wake: (() => void) | undefined;
  const q = query({
    prompt: (async function* () {
      for (;;) {
        const text = queue.shift();
        if (text === undefined) {
          await new Promise<void>((r) => (wake = r));
          continue;
        }
        yield { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: SESSION };
      }
    })(),
    options: {
      cwd: work,
      sessionId: SESSION,
      pathToClaudeCodeExecutable: '/bin/true',
      abortController: ac,
      canUseTool: async () => ({ behavior: 'deny', message: 'x' }),
      spawnClaudeCodeProcess: () => brokerProcess(client, id, from) as never,
    },
  });
  const texts: string[] = [];
  let results = 0;
  void (async () => {
    try {
      for await (const m of q as AsyncIterable<SDKMessage>) {
        if (m.type === 'assistant') for (const c of m.message.content) if (c.type === 'text') texts.push(c.text);
        if (m.type === 'result') results++;
      }
    } catch {
      /* ended */
    }
  })();
  const end = Date.now() + 10_000;
  while (results < prompts.length) {
    if (Date.now() > end) throw new Error(`timed out; got ${JSON.stringify(texts)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
  void wake;
  return { texts, done: () => ac.abort() };
}

describe('the SDK over a broker', () => {
  it('talks to a binary in the helper, detaches, and a new SDK reaches the same binary', async () => {
    const id = newId();
    await client.start(id, spec());

    const first = await conversation(id, 0, ['hello']);
    const pid1 = /pid=(\d+) inits=(\d+) said=hello/.exec(first.texts[0]);
    expect(pid1).not.toBeNull();
    first.done(); // the SDK closes: stdin ends and kill() is called. That is a detach.

    // The session is still alive and nobody is attached.
    await new Promise((r) => setTimeout(r, 300));
    const listed = (await client.list()).find((b) => b.id === id);
    expect(listed).toMatchObject({ id, live: true, exited: false, attached: false });

    // "App restart": nothing is kept; a new SDK attaches at the broker's tail.
    const second = await conversation(id, listed!.nextSeq - 1, ['again']);
    const m2 = /pid=(\d+) inits=(\d+) said=again/.exec(second.texts.at(-1) ?? '');
    expect(m2).not.toBeNull();
    expect(m2![1]).toBe(pid1![1]); // the same binary
    expect(Number(m2![2])).toBe(Number(pid1![2]) + 1); // it answered a second initialize
    expect(second.texts).toHaveLength(1); // nothing from before the cursor was replayed
    second.done();

    await client.stop(id);
    expect(await client.list()).toEqual([]);
  });

  it('a binary that exits ends the query, and the broker reports it', async () => {
    const id = newId();
    await client.start(id, spec());
    const proc = brokerProcess(client, id, 0);
    let code: number | null | undefined;
    proc.on('exit', (c: number | null) => (code = c));
    await proc.attached;
    proc.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: 'quit' } }) + '\n');
    const end = Date.now() + 5000;
    while (code === undefined && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    expect(code).toBe(0);
    expect(proc.exitCode).toBe(0);
    expect((await client.collect()).includes(id)).toBe(true);
  });

  it('an attach that is refused ends the process object with a failure code instead of hanging', async () => {
    const proc = brokerProcess(client, newId(), 0);
    let code: number | null | undefined;
    proc.on('exit', (c: number | null) => (code = c));
    await expect(proc.attached).rejects.toMatchObject({ code: 'refused' });
    await new Promise((r) => setTimeout(r, 50));
    expect(code).toBe(1);
  });

  it('kill() and a closed stdin only detach: lines written before the attach resolves are not lost', async () => {
    const id = newId();
    await client.start(id, spec());
    const proc = brokerProcess(client, id, 0);
    // Written at once, before the attach could have resolved.
    proc.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'r1', request: { subtype: 'initialize' } }) + '\n');
    const chunks: string[] = [];
    proc.stdout.on('data', (d: Buffer) => chunks.push(d.toString()));
    const end = Date.now() + 5000;
    while (!chunks.join('').includes('"request_id":"r1"') && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    expect(chunks.join('')).toContain('"request_id":"r1"');
    expect(proc.kill()).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    expect((await client.list()).find((b) => b.id === id)).toMatchObject({ live: true, exited: false, attached: false });
    await client.stop(id);
  });

  it('a channel that is lost ends the view with an error and a failure code, and the session lives on', async () => {
    const id = newId();
    await client.start(id, spec());
    const proc = brokerProcess(client, id, 0);
    let code: number | null | undefined;
    const errors: Error[] = [];
    proc.on('exit', (c: number | null) => (code = c));
    proc.on('error', (e: Error) => errors.push(e));
    await proc.attached;
    // A newer attach replaces this one: the broker closes this bridge without an exit frame.
    const newer = brokerProcess(client, id, 0);
    await newer.attached;
    const end = Date.now() + 8000;
    while (code === undefined && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    expect(code).toBe(1);
    expect(errors).toHaveLength(1);
    expect((await client.list()).find((b) => b.id === id)).toMatchObject({ live: true, exited: false });
    newer.kill();
    await client.stop(id);
  });

  it('tells the SDK why an attach failed', async () => {
    const proc = brokerProcess(client, newId(), 0);
    const errors: Error[] = [];
    proc.on('error', (e: Error) => errors.push(e));
    await expect(proc.attached).rejects.toBeDefined();
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message.length).toBeGreaterThan(0);
  });

  it('a kill() while the attach is still pending delivers what was written, then detaches with code 0', async () => {
    const id = newId();
    await client.start(id, spec());
    const proc = brokerProcess(client, id, 0);
    let code: number | null | undefined;
    proc.on('exit', (c: number | null) => (code = c));
    proc.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'early', request: { subtype: 'initialize' } }) + '\n');
    proc.kill();
    await proc.attached;
    const end = Date.now() + 5000;
    while (code === undefined && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    expect(code).toBe(0);
    // The line reached the binary even though the view was already detaching.
    const again = brokerProcess(client, id, 0);
    const got: string[] = [];
    again.stdout.on('data', (d: Buffer) => got.push(d.toString()));
    await again.attached;
    const t = Date.now() + 5000;
    while (!got.join('').includes('"request_id":"early"') && Date.now() < t) await new Promise((r) => setTimeout(r, 20));
    expect(got.join('')).toContain('"request_id":"early"');
    again.kill();
    await client.stop(id);
  });

  it.each([
    ['gap', { type: 'gap', firstSeq: 9 }],
    ['input-full', { type: 'input-full' }],
  ] as const)('a %s ends the view with an error instead of leaving a request unanswered', async (_n, event) => {
    let handlers: { onEvent(e: unknown): void; onClose(r?: string): void } | undefined;
    let closed = false;
    const fake = {
      attach: async (_id: string, _from: number, h: typeof handlers) => {
        handlers = h;
        return { reply: { ok: true }, send: () => undefined, close: () => { closed = true; } };
      },
    } as unknown as BrokerClient;
    const proc = brokerProcess(fake, newId(), 0);
    const errors: Error[] = [];
    let code: number | null | undefined;
    proc.on('error', (e: Error) => errors.push(e));
    proc.on('exit', (c: number | null) => (code = c));
    await proc.attached;
    handlers!.onEvent(event);
    expect(code).toBe(1);
    expect(errors).toHaveLength(1);
    expect(closed).toBe(true);
  });

  it('output the binary wrote before it exited reaches the SDK before the exit', async () => {
    const id = newId();
    await client.start(id, spec());
    const proc = brokerProcess(client, id, 0);
    const order: string[] = [];
    proc.stdout.on('data', (d: Buffer) => order.push(`data:${d.toString().trim()}`));
    proc.on('exit', () => order.push('exit'));
    await proc.attached;
    proc.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'last', request: { subtype: 'initialize' } }) + '\n');
    proc.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: 'quit' } }) + '\n');
    const end = Date.now() + 5000;
    while (!order.includes('exit') && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    expect(order.at(-1)).toBe('exit');
    expect(order.some((o) => o.includes('last'))).toBe(true);
    await client.collect();
  });
});

describe('ClaudeAdapter over a broker', () => {
  const adapter = (): ClaudeAdapter => new ClaudeAdapter({ auth: async () => null, sessions: { list: async () => [], history: async () => [] } });
  const wait = async (f: () => boolean, ms = 10_000): Promise<void> => {
    const end = Date.now() + ms;
    while (!f()) {
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  it('runs a session in the helper, is dropped, and a new adapter continues it; stop ends it in the helper', async () => {
    const id = newId();
    await client.start(id, spec());

    const a1 = adapter();
    const ev1: AgentEvent[] = [];
    await a1.start({ cwd: work, broker: { client, id, from: 0, sessionId: SESSION } }, (e) => ev1.push(e));
    a1.send('first');
    await wait(() => JSON.stringify(ev1).includes('said=first'));
    const pid = /pid=(\d+)/.exec(JSON.stringify(ev1))![1];

    // The app goes away without stopping the session: nothing but a detach.
    await a1.stop(); // what every non-stop ending of a view does: a detach, never the helper's stop
    await new Promise((r) => setTimeout(r, 400));
    const listed = (await client.list()).find((b) => b.id === id);
    expect(listed).toMatchObject({ id, live: true, exited: false, attached: false });

    const a2 = adapter();
    const ev2: AgentEvent[] = [];
    await a2.start({ cwd: work, broker: { client, id, from: listed!.nextSeq - 1, sessionId: SESSION } }, (e) => ev2.push(e));
    a2.send('second');
    await wait(() => JSON.stringify(ev2).includes('said=second'));
    expect(JSON.stringify(ev2)).toContain(`pid=${pid} `); // the same binary
    expect(JSON.stringify(ev2)).not.toContain('said=first'); // nothing before the cursor

    await a2.stop();
    expect((await client.list()).find((b) => b.id === id)).toMatchObject({ live: true, exited: false }); // stop() alone detaches
    await a2.stopSession();
    expect((await client.list()).find((b) => b.id === id)).toBeUndefined(); // ending the session is the helper's stop
  });
  it('a detach does not answer an approval that is waiting; a new view is asked and answers it once', async () => {
    const id = newId();
    await client.start(id, spec());
    const answers = (): string[] => {
      try {
        return readFileSync(join(work, 'answers.log'), 'utf8').split('\n').filter(Boolean);
      } catch {
        return [];
      }
    };
    const before = answers().length;
    const a1 = adapter();
    const ev1: AgentEvent[] = [];
    await a1.start({ cwd: work, broker: { client, id, from: 0, sessionId: SESSION } }, (e) => ev1.push(e));
    a1.send('approve');
    await wait(() => ev1.some((e) => e.type === 'approval'));
    await a1.stop();
    await new Promise((r) => setTimeout(r, 300));
    expect(answers().length).toBe(before); // nothing was written to the binary on the detach

    const listed = (await client.list()).find((b) => b.id === id)!;
    const a2 = adapter();
    const ev2: AgentEvent[] = [];
    await a2.start({ cwd: work, broker: { client, id, from: listed.nextSeq - 1, sessionId: SESSION } }, (e) => ev2.push(e));
    await wait(() => ev2.some((e) => e.type === 'approval'));
    const ask = ev2.find((e) => e.type === 'approval') as Extract<AgentEvent, { type: 'approval' }>;
    a2.approve(ask.requestId, ask.choices[0]!.id);
    await wait(() => answers().length === before + 1);
    expect(JSON.parse(answers().at(-1)!).response.response.behavior).toBe('allow');
    await a2.stopSession();
  });
});