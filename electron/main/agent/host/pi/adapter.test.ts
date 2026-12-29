// @vitest-environment node
/**
 * PiAdapter over an in-memory transport replaying recorded Pi records (fixtures/*.jsonl, placeholder content): no Pi
 * process, no helper, no model (docs/design/agent-pane-controls.md PT1 to PT9, PT22).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { THINKING_SETTING, type AgentEvent, type AgentLogEntry } from '@shared/agent/types';
import { HostSession } from '../session';
import { EventLog } from '../log';
import type { BrokerClient } from '../broker';
import { LOST_HISTORY_MESSAGE, PiAdapter, STRICT_FALLBACK_MESSAGE, toolWatchMessage } from './adapter';
import { PI_COMMANDS, PiRpc, type PiTransport } from './rpc';

const SESSION = '0b6f4d2e-1a3c-4e5f-8a9b-0c1d2e3f4a5b';
const fixture = (name: string): Record<string, unknown>[] =>
  readFileSync(join(__dirname, 'fixtures', name), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);

type Cmd = Record<string, unknown> & { type: string; id?: string };

/** A transport that answers commands through `answer` and lets the test push Pi's records. */
class FakeTransport implements PiTransport {
  readonly attached = Promise.resolve();
  readonly written: Cmd[] = [];
  private lineHandlers: Array<(line: string) => void> = [];
  private exitHandlers: Array<(why: { exited: boolean; detail: string }) => void> = [];
  closed = false;
  constructor(private readonly answer: (cmd: Cmd) => Record<string, unknown> | null | undefined) {}
  write(line: string): void {
    const cmd = JSON.parse(line) as Cmd;
    this.written.push(cmd);
    const data = this.answer(cmd);
    if (data !== null && cmd.type !== 'extension_ui_response') {
      queueMicrotask(() => this.push({ type: 'response', id: cmd.id, command: cmd.type, success: true, ...(data ?? {}) }));
    }
  }
  onLine(h: (line: string) => void): void {
    this.lineHandlers.push(h);
  }
  onExit(h: (why: { exited: boolean; detail: string }) => void): void {
    this.exitHandlers.push(h);
  }
  async close(): Promise<void> {
    this.closed = true;
  }
  push(record: Record<string, unknown>): void {
    for (const h of this.lineHandlers) h(JSON.stringify(record));
  }
  exit(why: { exited: boolean; detail: string }): void {
    for (const h of this.exitHandlers) h(why);
  }
  types(): string[] {
    return this.written.map((c) => c.type);
  }
}

const MODEL = { id: 'fake-model', provider: 'fake', name: 'Fake', contextWindow: 1000, baseUrl: 'https://secret.example/v1', headers: { authorization: 'Bearer SECRET' } };
/** A model with reasoning: Pi offers off to high, and xhigh because its level map names it (max it maps to nothing). */
const REASONING = {
  id: 'thinker',
  provider: 'fake',
  name: 'Thinker',
  contextWindow: 200000,
  reasoning: true,
  thinkingLevelMap: { xhigh: 'xhigh', minimal: null },
  baseUrl: 'https://secret.example/t',
  headers: { authorization: 'Bearer SECRET-T' },
};
const MODEL_B = { id: 'model-b', provider: 'other', name: 'Model B', contextWindow: 64000, baseUrl: 'https://secret.example/b', headers: { authorization: 'Bearer SECRET-B' } };

function stateAnswer(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { data: { model: MODEL, isStreaming: false, sessionId: SESSION, sessionFile: '/h/.pi/agent/sessions/--w--/t_' + SESSION + '.jsonl', messageCount: 0, ...over } };
}

interface Setup {
  adapter: PiAdapter;
  t: FakeTransport;
  events: AgentEvent[];
  client: { piHistory: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> };
  debug: ReturnType<typeof vi.fn>;
}

async function setup(
  o: {
    toolAccess?: 'tools-configured' | 'tools-read-only';
    answer?: (cmd: Cmd) => Record<string, unknown> | null | undefined;
    state?: Record<string, unknown>;
    conversed?: boolean;
    strict?: boolean;
    history?: unknown;
  } = {},
): Promise<Setup> {
  const events: AgentEvent[] = [];
  const debug = vi.fn();
  const t = new FakeTransport((cmd) => {
    if (cmd.type === 'get_state') return stateAnswer(o.state);
    return o.answer ? o.answer(cmd) : undefined;
  });
  const client = {
    piHistory: vi.fn(async () => {
      if (o.history instanceof Error) throw o.history;
      return o.history ?? { messages: [], total: 0, totalExact: true, found: true };
    }),
    stop: vi.fn(async () => undefined),
  };
  const adapter = new PiAdapter({ debug, transport: () => t, settleWaitMs: 200 });
  await adapter.start(
    {
      cwd: '/w',
      permissions: { toolAccess: o.toolAccess ?? 'tools-configured' },
      broker: {
        client: client as unknown as BrokerClient,
        id: 'agent0001',
        from: 0,
        sessionId: SESSION,
        ...(o.conversed ? { conversed: true } : {}),
        ...(o.strict ? { strictFallback: true } : {}),
      },
    },
    (e) => events.push(e),
  );
  return { adapter, t, events, client, debug };
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const replay = (t: FakeTransport, name: string): void => fixture(name).forEach((r) => t.push(r));

afterEach(() => {
  vi.useRealTimers();
});

describe('PT1: text, thinking and tool turns fold in order', () => {
  it('a text turn: turn, item, deltas, the whole message, turn ended; the echo of the sent text is no second user event', async () => {
    const s = await setup({ answer: (c) => (c.type === 'prompt' ? { data: { disposition: 'started' } } : undefined) });
    s.events.length = 0;
    s.adapter.send('Say hello');
    await tick();
    replay(s.t, 'text-turn.jsonl');
    expect(s.t.written.find((c) => c.type === 'prompt')).toMatchObject({ message: 'Say hello' });
    expect(s.events.map((e) => e.type)).toEqual(['turn', 'item', 'delta', 'delta', 'item', 'turn']);
    expect(s.events.filter((e) => e.type === 'user')).toEqual([]);
    const final = s.events[4] as Extract<AgentEvent, { type: 'item' }>;
    expect(final.item).toMatchObject({ kind: 'message', status: 'completed', output: 'Hello there' });
    expect(s.events[5]).toMatchObject({ type: 'turn', phase: 'ended', outcome: 'ok' });
  });

  it('a thinking and tool turn: reasoning, the tool as a tool item with its result, then text', async () => {
    const s = await setup({ answer: () => ({ data: { disposition: 'started' } }) });
    s.events.length = 0;
    s.adapter.send('Read the readme');
    await tick();
    replay(s.t, 'thinking-tool-turn.jsonl');
    const items = s.events.filter((e): e is Extract<AgentEvent, { type: 'item' }> => e.type === 'item').map((e) => e.item);
    expect(items.some((i) => i.kind === 'reasoning' && i.output === 'Look at the file')).toBe(true);
    const tool = items.filter((i) => i.id === 'call_read1').at(-1)!;
    expect(tool).toMatchObject({ kind: 'tool', title: 'read', status: 'completed', output: 'placeholder readme', paths: ['README.md'] });
    expect(s.events.some((e) => e.type === 'delta' && e.channel === 'reasoning')).toBe(true);
    expect(s.events.filter((e) => e.type === 'user')).toEqual([]);
    expect(s.events.at(-1)).toMatchObject({ type: 'turn', phase: 'ended', outcome: 'ok' });
  });
});

describe('PT2: a writer turn', () => {
  it('bash is a command item when it starts; edit and write are file changes; an update replaces the output', async () => {
    const s = await setup({ answer: () => ({ data: { disposition: 'started' } }) });
    s.adapter.send('Fix it');
    await tick();
    s.events.length = 0;
    const records = fixture('writer-turn.jsonl');
    const startAt = records.findIndex((r) => r['type'] === 'tool_execution_start');
    records.slice(0, startAt + 1).forEach((r) => s.t.push(r));
    const shown = s.events.filter((e): e is Extract<AgentEvent, { type: 'item' }> => e.type === 'item' && e.item.id === 'call_bash1').at(-1)!;
    expect(shown.item).toMatchObject({ kind: 'command', title: 'bash', status: 'running', input: 'ls -la' });
    records.slice(startAt + 1).forEach((r) => s.t.push(r));
    const bash = s.events.filter((e): e is Extract<AgentEvent, { type: 'item' }> => e.type === 'item' && e.item.id === 'call_bash1').map((e) => e.item);
    expect(bash.map((i) => i.output).filter(Boolean)).toEqual(['line one', 'line one\nline two', 'line one\nline two']);
    const last = (id: string) => s.events.filter((e): e is Extract<AgentEvent, { type: 'item' }> => e.type === 'item' && e.item.id === id).at(-1)!.item;
    expect(last('call_bash1').status).toBe('completed');
    expect(last('call_edit1')).toMatchObject({ kind: 'file-change', paths: ['src/a.txt'], status: 'completed' });
    expect(last('call_write1')).toMatchObject({ kind: 'file-change', paths: ['src/b.txt'], status: 'failed' });
  });
});

describe('PT3: every prompt outcome leaves the pane sendable', () => {
  const outcome = async (answer: Record<string, unknown> | null): Promise<AgentEvent[]> => {
    const s = await setup({ answer: (c) => (c.type === 'prompt' ? answer : undefined) });
    s.events.length = 0;
    s.adapter.send('x');
    await tick();
    await tick();
    return s.events;
  };
  it('success false: an error with Pi own text, then the turn ends failed', async () => {
    const ev = await outcome({ success: false, error: 'No API key found for fake' });
    expect(ev[0]).toEqual({ type: 'error', message: 'No API key found for fake' });
    expect(ev[1]).toMatchObject({ type: 'turn', phase: 'ended', outcome: 'failed' });
  });
  it.each(['handled', 'queued'])('%s: the turn ends', async (disposition) => {
    const ev = await outcome({ data: { disposition } });
    expect(ev).toEqual([expect.objectContaining({ type: 'turn', phase: 'ended', outcome: 'ok' })]);
  });
  it('started: nothing until Pi runs', async () => {
    expect(await outcome({ data: { disposition: 'started' } })).toEqual([]);
  });
  it('no answer in time: an error, then the turn ends', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const s = await setup({ answer: (c) => (c.type === 'prompt' ? null : undefined) });
    s.events.length = 0;
    s.adapter.send('x');
    await vi.advanceTimersByTimeAsync(31_000);
    expect(s.events[0]).toMatchObject({ type: 'error' });
    expect(s.events[1]).toMatchObject({ type: 'turn', phase: 'ended', outcome: 'failed' });
  });
});

describe('PT4: interrupt', () => {
  it('sends clear_queue then abort; the run settles aborted', async () => {
    const s = await setup({ answer: () => ({ data: { disposition: 'started' } }) });
    s.adapter.send('slow');
    await tick();
    s.t.push({ type: 'agent_start' });
    await s.adapter.interrupt();
    // Then `abort_bash`: a command an earlier view started may run too.
    expect(s.t.types().slice(-3)).toEqual(['clear_queue', 'abort', 'abort_bash']);
    s.events.length = 0;
    s.t.push({ type: 'agent_settled', aborted: true });
    expect(s.events.at(-1)).toMatchObject({ type: 'turn', phase: 'ended', outcome: 'interrupted' });
  });
});

describe('PT5: the allowlist', () => {
  it('no adapter method sends a command outside the fifteen', async () => {
    const s = await setup({
      state: { model: REASONING, thinkingLevel: 'medium' },
      answer: (c) =>
        c.type === 'get_available_models'
          ? { data: { models: [REASONING, MODEL_B] } }
          : c.type === 'set_model'
            ? { data: MODEL_B }
            : c.type === 'get_commands'
              ? { data: { commands: [] } }
              : { data: { disposition: 'started' } },
    });
    await tick();
    await s.adapter.setSetting(THINKING_SETTING, 'high');
    await s.adapter.compact('keep the plan');
    await s.adapter.setModel('other/model-b');
    s.adapter.send('x');
    await tick();
    s.t.push({ type: 'agent_start' });
    await s.adapter.steer('and also this');
    await s.adapter.interrupt();
    await s.adapter.rename('a name');
    s.t.push({ type: 'extension_ui_request', id: 'u1', method: 'select', title: 'Pick', options: ['A', 'B'] });
    s.adapter.answer('ui-u1', { answer: ['A'] });
    s.t.push({ type: 'extension_ui_request', id: 'u2', method: 'input', title: 'Type' });
    s.adapter.decline('ui-u2');
    await expect(s.adapter.setModel('not/listed')).rejects.toThrow();
    await expect(s.adapter.setSetting('toolAccess')).rejects.toThrow();
    await expect(s.adapter.mcpAction()).rejects.toThrow();
    expect(() => s.adapter.approve()).toThrow();
    s.t.push({ type: 'agent_settled', aborted: false });
    await tick();
    await s.adapter.shell('ls', { excludeFromContext: true });
    await s.adapter.interrupt();
    await tick();
    await s.adapter.stopSession();
    expect(new Set(s.t.types())).toEqual(
      new Set([
        'get_session_stats',
        'get_state',
        'get_available_models',
        'get_commands',
        'set_thinking_level',
        'compact',
        'set_model',
        'prompt',
        'steer',
        'clear_queue',
        'abort',
        'set_session_name',
        'extension_ui_response',
        'bash',
        'abort_bash',
      ]),
    );
    for (const t of s.t.types()) expect(PI_COMMANDS).toContain(t);
  });

  it('PiRpc refuses a command type outside the allowlist before writing it', async () => {
    const t = new FakeTransport(() => undefined);
    const rpc = new PiRpc(t, 'n1');
    for (const type of [
      'new_session',
      'switch_session',
      'fork',
      'clone',
      'set_auto_compaction',
      'get_messages',
      'export_html',
      'cycle_model',
      'cycle_thinking_level',
      'get_available_thinking_levels',
      'follow_up',
      'set_auto_retry',
      'set_steering_mode',
      'set_follow_up_mode',
      'get_entries',
      'get_tree',
      'get_fork_messages',
      'new_session',
    ]) {
      await expect(rpc.request(type as 'prompt')).rejects.toThrow(/does not send/);
    }
    expect(t.written).toEqual([]);
  });

  it('PiRpc writes the model, thinking, command-list, compact, steer and statistics commands: the allowlist is exactly the fifteen', async () => {
    const t = new FakeTransport(() => ({ data: {} }));
    const rpc = new PiRpc(t, 'n2');
    await rpc.request('get_available_models');
    await rpc.request('set_model', { provider: 'p', modelId: 'm' });
    await rpc.request('set_thinking_level', { level: 'low' });
    await rpc.request('get_commands');
    await rpc.request('compact');
    await rpc.request('steer', { message: 'm' });
    await rpc.request('get_session_stats');
    expect(t.written.map((c) => c.type)).toEqual(['get_available_models', 'set_model', 'set_thinking_level', 'get_commands', 'compact', 'steer', 'get_session_stats']);
    expect([...PI_COMMANDS].sort()).toEqual(
      [
        'abort',
        'clear_queue',
        'extension_ui_response',
        'get_available_models',
        'get_state',
        'prompt',
        'set_model',
        'set_session_name',
        'set_thinking_level',
        'get_commands',
        'compact',
        'steer',
        'get_session_stats',
        'bash',
        'abort_bash',
      ].sort(),
    );
  });

  it('an answer with another nonce is ignored', async () => {
    const t = new FakeTransport(() => null);
    const rpc = new PiRpc(t, 'mine', 50);
    const p = rpc.request('get_state');
    t.push({ type: 'response', id: 'other-1', command: 'get_state', success: true });
    await expect(p).rejects.toThrow(/did not answer/);
  });
});

describe("the user's own !command (bash)", () => {
  /** Answers `bash` only when the test says so (Pi answers once the command ended). */
  const shellSetup = async (o: { toolAccess?: 'tools-configured' | 'tools-read-only'; refuse?: string } = {}) => {
    const s = await setup({
      ...(o.toolAccess ? { toolAccess: o.toolAccess } : {}),
      answer: (c) => (c.type === 'bash' ? null : c.type === 'prompt' ? { data: { disposition: 'started' } } : { data: {} }),
    });
    s.events.length = 0;
    const bash = () => s.t.written.find((c) => c.type === 'bash')!;
    const answer = async (data: Record<string, unknown>, success = true): Promise<void> => {
      s.t.push({ type: 'response', id: bash().id, command: 'bash', success, ...(success ? { data } : { error: o.refuse }) });
      await tick();
    };
    const caps = () => s.adapter.capabilities().shell;
    return { ...s, bash, answer, caps };
  };
  const items = (events: AgentEvent[]) => events.filter((e): e is Extract<AgentEvent, { type: 'item' }> => e.type === 'item').map((e) => e.item);

  it('sends bash with the command alone, as a turn of its own with one command row; the answer ends both', async () => {
    const s = await shellSetup();
    expect(s.caps()).toEqual({ excludeFromContext: true });
    await s.adapter.shell('ls -la', { excludeFromContext: false });
    expect(s.bash()).toEqual({ type: 'bash', id: expect.any(String), command: 'ls -la' });
    expect(s.events[0]).toMatchObject({ type: 'turn', phase: 'started' });
    expect(items(s.events)[0]).toMatchObject({ kind: 'command', title: '! ls -la', status: 'running', meta: { shell: true } });
    expect(items(s.events)[0]!.input).toMatch(/^ls -la\n\(in \/w; your own command, run without a sandbox; the model reads/);
    // Output so far, by the command's id only; escapes and control characters removed.
    s.t.push({ type: 'bash_execution_update', id: 'someone-else', delta: 'NOT MINE' });
    s.t.push({ type: 'bash_execution_update', id: s.bash().id, delta: 'one\u001b[31m' });
    s.t.push({ type: 'bash_execution_update', id: s.bash().id, delta: 'red\u001b[0m\r\n' });
    expect(items(s.events).at(-1)).toMatchObject({ status: 'running', output: 'onered\n' });
    expect(JSON.stringify(s.events)).not.toContain('NOT MINE');
    await s.answer({ output: 'onered\n', exitCode: 0, cancelled: false, truncated: false });
    expect(items(s.events).at(-1)).toMatchObject({ status: 'completed', output: 'onered\n', meta: { shell: true, exitCode: 0 } });
    expect(s.events.at(-1)).toMatchObject({ type: 'turn', phase: 'ended', outcome: 'ok' });
    // No echo is expected: the next prompt's echo is still matched by order.
    s.adapter.send('next');
    await tick();
    s.t.push({ type: 'message_start', message: { role: 'user', content: 'next', timestamp: 1 } });
    expect(s.events.filter((e) => e.type === 'user')).toEqual([]);
  });

  it('!! keeps the output out of the conversation (excludeFromContext)', async () => {
    const s = await shellSetup();
    await s.adapter.shell('ls', { excludeFromContext: true });
    expect(s.bash()).toMatchObject({ command: 'ls', excludeFromContext: true });
    expect(items(s.events)[0]).toMatchObject({ title: '!! ls' });
    expect(items(s.events)[0]!.input).toMatch(/kept out of the conversation/);
  });

  it('a non-zero exit is a failed row, not a failed turn; a cut output says so without the path', async () => {
    const s = await shellSetup();
    await s.adapter.shell('false', { excludeFromContext: false });
    await s.answer({ output: 'x', exitCode: 3, cancelled: false, truncated: true, fullOutputPath: '/tmp/pi-bash-SECRET.log' });
    expect(items(s.events).at(-1)).toMatchObject({ status: 'failed', meta: { exitCode: 3 } });
    expect(items(s.events).at(-1)!.output).toMatch(/Pi cut the output/);
    expect(JSON.stringify(s.events)).not.toContain('SECRET');
    expect(s.events.at(-1)).toMatchObject({ type: 'turn', phase: 'ended', outcome: 'ok' });
  });

  it('is refused at the read-only tool level (Pi would run it anyway), and sends nothing', async () => {
    const s = await shellSetup({ toolAccess: 'tools-read-only' });
    expect(s.caps()).toMatchObject({ excludeFromContext: true, refusal: expect.stringContaining('read-only tools') });
    await expect(s.adapter.shell('ls', { excludeFromContext: false })).rejects.toThrow(/read-only tools/);
    expect(s.t.types()).not.toContain('bash');
    expect(s.events).toEqual([]);
  });

  it('is refused while a run, a compaction or another command goes', async () => {
    const s = await shellSetup();
    s.t.push({ type: 'agent_start' });
    await expect(s.adapter.shell('ls', { excludeFromContext: false })).rejects.toThrow(/run is going/);
    s.t.push({ type: 'agent_settled', aborted: false });
    s.t.push({ type: 'compaction_start' });
    await expect(s.adapter.shell('ls', { excludeFromContext: false })).rejects.toThrow(/run is going/);
    s.t.push({ type: 'compaction_end' });
    await s.adapter.shell('sleep 5', { excludeFromContext: false });
    await expect(s.adapter.shell('ls', { excludeFromContext: false })).rejects.toThrow(/run is going/);
    expect(s.t.types().filter((t) => t === 'bash')).toHaveLength(1);
  });

  it('Interrupt is abort_bash alone; the cancelled answer ends the row and the turn as interrupted', async () => {
    const s = await shellSetup();
    await s.adapter.shell('sleep 100', { excludeFromContext: false });
    await s.adapter.interrupt();
    expect(s.t.types().slice(-2)).toEqual(['bash', 'abort_bash']);
    await s.answer({ output: '', cancelled: true });
    expect(items(s.events).at(-1)).toMatchObject({ status: 'interrupted' });
    expect(s.events.at(-1)).toMatchObject({ type: 'turn', phase: 'ended', outcome: 'interrupted' });
  });

  it("Pi's refusal ends the row and the turn as failed", async () => {
    const s = await shellSetup({ refuse: 'an extension blocked it' });
    await s.adapter.shell('ls', { excludeFromContext: false });
    await s.answer({}, false);
    expect(items(s.events).at(-1)).toMatchObject({ status: 'failed' });
    expect(s.events.at(-1)).toMatchObject({ type: 'turn', phase: 'ended', outcome: 'failed', error: expect.stringContaining('an extension blocked it') });
  });

  it('past its hour it is stopped with abort_bash and ends failed', async () => {
    vi.useFakeTimers();
    const s = await shellSetup();
    await s.adapter.shell('sleep 99999', { excludeFromContext: false });
    await vi.advanceTimersByTimeAsync(60 * 60_000 + 1);
    expect(s.t.types()).toContain('abort_bash');
    expect(s.events.at(-1)).toMatchObject({ type: 'turn', phase: 'ended', outcome: 'failed', error: expect.stringContaining('ran past its time') });
  });

  it('a view that ends while the command runs ends its row', async () => {
    const s = await shellSetup();
    await s.adapter.shell('sleep 100', { excludeFromContext: false });
    s.t.exit({ exited: false, detail: 'lost' });
    expect(items(s.events).at(-1)).toMatchObject({ status: 'interrupted' });
    expect(s.events.find((e) => e.type === 'turn' && e.phase === 'ended')).toMatchObject({ outcome: 'interrupted' });
  });

  it('Send now (steer) is refused while the command runs: Pi would hold it for a later run', async () => {
    const s = await shellSetup();
    await s.adapter.shell('sleep 100', { excludeFromContext: false });
    await expect(s.adapter.steer('also this')).rejects.toThrow(/shell command is running/);
    expect(s.t.types()).not.toContain('steer');
  });

  it('an idle Interrupt reaches Pi with abort_bash too: a command an earlier view started is stopped', async () => {
    const s = await shellSetup();
    expect(s.adapter.interruptsWhenIdle).toBe(true);
    await s.adapter.interrupt();
    // The full order: a prompt just sent may be about to start a run.
    expect(s.t.types().slice(-3)).toEqual(['clear_queue', 'abort', 'abort_bash']);
  });

  it("stopSession sends abort_bash while the view's own command runs, with no abort of a run, then stops Pi", async () => {
    const s = await shellSetup();
    await s.adapter.shell('sleep 100', { excludeFromContext: false });
    await s.adapter.stopSession();
    expect(s.t.types().slice(-2)).toEqual(['bash', 'abort_bash']);
    expect(s.client.stop).toHaveBeenCalledWith('agent0001');
  });

  it('stopSession sends abort_bash with no command known to this view (one an earlier view started)', async () => {
    const s = await shellSetup();
    await s.adapter.stopSession();
    expect(s.t.types()).toContain('abort_bash');
    expect(s.t.types()).not.toContain('abort');
    expect(s.client.stop).toHaveBeenCalledWith('agent0001');
  });

  it('an answer that arrives after the view stopped changes nothing', async () => {
    const s = await shellSetup();
    await s.adapter.shell('sleep 100', { excludeFromContext: false });
    const id = s.bash().id;
    await s.adapter.stop();
    const before = s.events.length;
    s.t.push({ type: 'response', id, command: 'bash', success: true, data: { output: 'late', exitCode: 0 } });
    await tick();
    expect(s.events.length).toBe(before);
    expect(JSON.stringify(s.events)).not.toContain('late');
  });

  it('keeps a bounded amount of streamed output', async () => {
    const s = await shellSetup();
    await s.adapter.shell('yes', { excludeFromContext: false });
    const chunk = 'z'.repeat(64 * 1024);
    for (let i = 0; i < 6; i += 1) s.t.push({ type: 'bash_execution_update', id: s.bash().id, delta: chunk });
    s.t.push({ type: 'bash_execution_update', id: s.bash().id, delta: 'AFTER THE CAP' });
    const rows = items(s.events).filter((i) => i.status === 'running');
    // The update past the cap is dropped: no new row for it.
    expect(rows).toHaveLength(1 + 4);
    expect(JSON.stringify(s.events)).not.toContain('AFTER THE CAP');
  });

  it("cleans Pi's final output too (escapes and control characters)", async () => {
    const s = await shellSetup();
    await s.adapter.shell('ls', { excludeFromContext: false });
    await s.answer({ output: 'a\u001b[1mb\u001b]0;title\u0007\u0000c\u202e', exitCode: 0, cancelled: false, truncated: false });
    expect(items(s.events).at(-1)).toMatchObject({ status: 'completed', output: 'abc' });
  });

  it('a typed !command sent as a message is a prompt', async () => {
    const s = await shellSetup();
    s.adapter.send('!rm -rf x');
    await tick();
    expect(s.t.types()).not.toContain('bash');
    expect(s.t.written.find((c) => c.type === 'prompt')).toMatchObject({ message: '!rm -rf x' });
  });
});

describe('PT6: extension dialogs', () => {
  it('a select is a question; the answer is sent and never logged; a cancel is sent', async () => {
    const s = await setup();
    s.t.push({ type: 'extension_ui_request', id: 'u1', method: 'select', title: 'Allow?', options: ['Allow', 'Block'] });
    const q = s.events.find((e) => e.type === 'question') as Extract<AgentEvent, { type: 'question' }>;
    expect(q).toMatchObject({ requestId: 'ui-u1', blocking: true });
    expect(q.questions[0]!.options!.map((o) => o.label)).toEqual(['Allow', 'Block']);
    s.adapter.answer('ui-u1', { answer: ['Allow'] });
    expect(s.t.written.at(-1)).toEqual({ type: 'extension_ui_response', id: 'u1', value: 'Allow' });
    s.t.push({ type: 'extension_ui_request', id: 'u2', method: 'input', title: 'Secret word' });
    s.adapter.answer('ui-u2', { answer: ['hunter2-free-text'] });
    s.t.push({ type: 'extension_ui_request', id: 'u3', method: 'confirm', title: 'Sure?', message: 'Really' });
    s.adapter.answer('ui-u3', { answer: ['Yes'] });
    expect(s.t.written.at(-1)).toEqual({ type: 'extension_ui_response', id: 'u3', confirmed: true });
    s.t.push({ type: 'extension_ui_request', id: 'u4', method: 'editor', title: 'Edit' });
    s.adapter.decline('ui-u4');
    expect(s.t.written.at(-1)).toEqual({ type: 'extension_ui_response', id: 'u4', cancelled: true });
    expect(JSON.stringify(s.debug.mock.calls)).not.toContain('hunter2-free-text');
  });

  it('a dialog with a timeout is withdrawn when Pi resolves it itself', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const s = await setup();
    s.t.push({ type: 'extension_ui_request', id: 'u9', method: 'confirm', title: 'Quick?', timeout: 1000 });
    await vi.advanceTimersByTimeAsync(1001);
    expect(s.events.at(-1)).toEqual({ type: 'resolved', requestId: 'ui-u9', outcome: 'declined' });
    expect(() => s.adapter.answer('ui-u9', { answer: ['Yes'] })).toThrow();
  });
});

describe('PT7: projection and no raw payloads', () => {
  it('the model is id, provider, name and window only; unknown events are counted by type, never logged', async () => {
    const s = await setup({ state: { sessionName: 'n' } });
    s.t.push({ type: 'some_future_event', payload: 'SECRET-PAYLOAD' });
    s.t.push({ type: 'queue_update', steering: ['SECRET-QUEUED'], followUp: [] });
    await s.adapter.stop();
    const all = JSON.stringify(s.events);
    expect(all).not.toMatch(/secret\.example|SECRET|baseUrl|headers/);
    expect(s.events.find((e) => e.type === 'session')).toMatchObject({ harness: 'pi', model: 'fake-model', sessionId: SESSION });
    const logged = JSON.stringify(s.debug.mock.calls);
    expect(logged).toContain('some_future_event');
    expect(logged).not.toContain('SECRET');
  });
});

describe('PT8: the tool watch', () => {
  it.each([
    ['a system message that adds bash', { type: 'message_start', message: { role: 'system', content: '', toolsAdded: [{ name: 'read' }, { name: 'bash' }], timestamp: 1 } }, 'bash'],
    ['a tool_execution_start for write', { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'write', args: { path: 'x' } }, 'write'],
  ])('read-only: %s ends the session with the warning', async (_name, record, tool) => {
    const s = await setup({ toolAccess: 'tools-read-only' });
    s.events.length = 0;
    s.t.push(record);
    await tick();
    await tick();
    expect(s.events[0]).toEqual({ type: 'error', message: toolWatchMessage(tool) });
    expect(s.client.stop).toHaveBeenCalledWith('agent0001');
    expect(s.events.at(-1)).toMatchObject({ type: 'status', state: 'ended' });
    expect(s.events.some((e) => e.type === 'item' && e.item.id === 'c1')).toBe(false);
  });

  it('read-only: the read tools pass', async () => {
    const s = await setup({ toolAccess: 'tools-read-only' });
    s.t.push({ type: 'message_start', message: { role: 'system', content: '', toolsAdded: ['read', 'grep', 'find', 'ls'], timestamp: 1 } });
    s.t.push({ type: 'tool_execution_start', toolCallId: 'c1', toolName: 'grep', args: {} });
    await tick();
    expect(s.client.stop).not.toHaveBeenCalled();
    expect(s.events.some((e) => e.type === 'error')).toBe(false);
  });

  it('full access: neither record ends the session', async () => {
    const s = await setup({ toolAccess: 'tools-configured' });
    s.t.push({ type: 'message_start', message: { role: 'system', content: '', toolsAdded: [{ name: 'bash' }], timestamp: 1 } });
    s.t.push({ type: 'tool_execution_start', toolCallId: 'c1', toolName: 'write', args: { path: 'x' } });
    await tick();
    expect(s.client.stop).not.toHaveBeenCalled();
    expect(s.events.some((e) => e.type === 'error' || (e.type === 'status' && e.state === 'ended'))).toBe(false);
  });

  it('the settings event offers both levels, the full one marked dangerous', async () => {
    const s = await setup({ toolAccess: 'tools-read-only' });
    const settings = s.events.find((e) => e.type === 'settings') as Extract<AgentEvent, { type: 'settings' }>;
    expect(settings.settings[0]).toMatchObject({ id: 'toolAccess', current: 'tools-read-only' });
    expect(settings.settings[0]!.choices.map((c) => [c.id, c.tone])).toEqual([
      ['tools-configured', 'danger'],
      ['tools-read-only', undefined],
    ]);
  });
});

describe('PT9: stopping', () => {
  it('stopSession aborts a running turn, waits for it to settle, then stops through the helper', async () => {
    const s = await setup({ answer: () => ({ data: { disposition: 'started' } }) });
    s.adapter.send('x');
    await tick();
    s.t.push({ type: 'agent_start' });
    const stopping = s.adapter.stopSession();
    await tick();
    await tick();
    expect(s.t.types().slice(-2)).toEqual(['clear_queue', 'abort']);
    expect(s.client.stop).not.toHaveBeenCalled();
    s.t.push({ type: 'agent_settled', aborted: true });
    await stopping;
    expect(s.client.stop).toHaveBeenCalledWith('agent0001');
  });

  it('stop only detaches: Pi keeps running', async () => {
    const s = await setup();
    await s.adapter.stop();
    expect(s.t.closed).toBe(true);
    expect(s.client.stop).not.toHaveBeenCalled();
  });

  it("Pi's exit ends the view with its first stderr line", async () => {
    const s = await setup();
    s.t.push({ type: 'broker_exit', stderr: 'Error: no model configured' });
    s.t.exit({ exited: true, detail: 'pi exited (1)' });
    expect(s.events.at(-1)).toEqual({ type: 'status', state: 'ended', detail: 'pi exited: Error: no model configured' });
  });
});

describe('PT22 and history at attach', () => {
  const stored = [
    { type: 'user', uuid: 'e1', message: { role: 'user', content: 'Earlier question', timestamp: 100 } },
    { type: 'assistant', uuid: 'e2', message: { role: 'assistant', content: [{ type: 'text', text: 'Earlier answer' }], stopReason: 'stop', timestamp: 200 } },
  ];

  it('a running turn: history, then live events, each message once', async () => {
    let state: Record<string, unknown> = { isStreaming: true, messageCount: 2 };
    const events: AgentEvent[] = [];
    let release!: (v: unknown) => void;
    const t = new FakeTransport((c) => (c.type === 'get_state' ? stateAnswer(state) : undefined));
    const client = {
      piHistory: vi.fn(() => new Promise((r) => (release = r))),
      stop: vi.fn(),
    };
    const adapter = new PiAdapter({ transport: () => t });
    const started = adapter.start(
      { cwd: '/w', permissions: { toolAccess: 'tools-configured' }, broker: { client: client as unknown as BrokerClient, id: 'agent0001', from: 5, sessionId: SESSION } },
      (e) => events.push(e),
    );
    await tick();
    await tick();
    // While the history is read, Pi finishes the answer the history already holds, and starts a new one.
    t.push({ type: 'message_end', message: stored[1]!.message });
    t.push({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: 300 } });
    t.push({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'New' } });
    t.push({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'New answer' }], stopReason: 'stop', timestamp: 300 } });
    release({ messages: stored, total: 2, totalExact: true, found: true });
    await started;
    state = {};
    const texts = events
      .filter((e): e is Extract<AgentEvent, { type: 'item' }> => e.type === 'item' && e.item.status === 'completed' && e.item.kind === 'message')
      .map((e) => e.item.output);
    expect(texts).toEqual(['Earlier answer', 'New answer']);
    expect(events.filter((e) => e.type === 'user')).toEqual([{ type: 'user', text: 'Earlier question' }]);
    expect(events.some((e) => e.type === 'turn' && e.phase === 'started')).toBe(true);
    expect(client.piHistory).toHaveBeenCalledWith('/w', SESSION, expect.stringContaining(SESSION));
  });

  it('a conversed session that comes back with no messages says its history is lost', async () => {
    const s = await setup({ conversed: true, state: { messageCount: 0 } });
    expect(s.events).toContainEqual({ type: 'notice', level: 'warn', code: 'history-lost', text: LOST_HISTORY_MESSAGE });
    expect(s.client.piHistory).not.toHaveBeenCalled();
  });

  it('a record that could not be read: started read-only with a notice', async () => {
    const s = await setup({ strict: true, toolAccess: 'tools-read-only' });
    expect(s.events).toContainEqual({ type: 'notice', level: 'warn', code: 'permission-mode', text: STRICT_FALLBACK_MESSAGE });
    expect(s.events.find((e) => e.type === 'session')).toMatchObject({ setup: { permissionMode: 'tools-read-only' } });
  });

  it('a failed history read is a notice, and the session works', async () => {
    const s = await setup({ state: { messageCount: 3 }, history: new Error('unreadable') });
    expect(s.client.piHistory).toHaveBeenCalled();
    expect(s.events.some((e) => e.type === 'notice' && e.code === 'history')).toBe(true);
    s.adapter.send('still here');
    await tick();
    expect(s.t.types()).toContain('prompt');
  });

  it("an extension's error names no path", async () => {
    const s = await setup();
    s.t.push({ type: 'extension_error', extensionPath: '/Users/someone/.pi/ext/secret.ts', event: 'x', error: 'boom' });
    expect(JSON.stringify(s.events)).not.toContain('/Users/someone');
    expect(s.events.at(-1)).toMatchObject({ type: 'notice', code: 'extension' });
  });
});

describe('the model picker (get_available_models, set_model)', () => {
  const models = (events: AgentEvent[]): Array<Extract<AgentEvent, { type: 'models' }>> =>
    events.filter((e): e is Extract<AgentEvent, { type: 'models' }> => e.type === 'models');
  const listing = (c: Cmd, more: Record<string, unknown> = {}): Record<string, unknown> | undefined =>
    c.type === 'get_available_models' ? { data: { models: [MODEL, MODEL_B, MODEL, { id: 'no-provider' }] } } : more[c.type] as Record<string, unknown> | undefined;

  it('lists what Pi can use, projected, with the model Pi reported checked; nothing of a model object beyond the projection', async () => {
    const s = await setup({ answer: (c) => listing(c) });
    await tick();
    const m = models(s.events).at(-1)!;
    expect(m.models).toEqual([
      { id: 'fake/fake-model', label: 'Fake', description: 'fake/fake-model · 1k context' },
      { id: 'other/model-b', label: 'Model B', description: 'other/model-b · 64k context' },
    ]);
    expect(m.current).toBe('fake/fake-model');
    expect(JSON.stringify(s.events)).not.toMatch(/secret\.example|SECRET|baseUrl|headers/);
    // Nothing is set at start: a resumed session keeps the model it recorded.
    expect(s.t.types()).toEqual(['get_state', 'get_available_models', 'get_commands']);
  });

  it('a pick sends set_model with the provider and id apart; the answer becomes the model shown', async () => {
    const s = await setup({ answer: (c) => listing(c, { set_model: { data: MODEL_B } }) });
    await tick();
    s.events.length = 0;
    await s.adapter.setModel('other/model-b');
    expect(s.t.written.at(-1)).toMatchObject({ type: 'set_model', provider: 'other', modelId: 'model-b' });
    expect(s.events.find((e) => e.type === 'session')).toMatchObject({ model: 'model-b', setup: { model: 'model-b' } });
    expect(models(s.events).at(-1)!.current).toBe('other/model-b');
    expect(JSON.stringify(s.events)).not.toMatch(/SECRET/);
  });

  it("a refusal is thrown with Pi's own reason and the model shown stays the one in use", async () => {
    const s = await setup({ answer: (c) => listing(c, { set_model: { success: false, error: 'No API key for other/model-b' } }) });
    await tick();
    s.events.length = 0;
    await expect(s.adapter.setModel('other/model-b')).rejects.toThrow('No API key for other/model-b');
    expect(s.events).toEqual([]);
  });

  it('a model the last listing did not offer is refused before anything is sent', async () => {
    const s = await setup({ answer: (c) => listing(c) });
    await tick();
    const before = s.t.written.length;
    await expect(s.adapter.setModel('fake/other-model')).rejects.toThrow(/not on offer/);
    await expect(s.adapter.setModel('no-provider')).rejects.toThrow(/not on offer/);
    expect(s.t.written.length).toBe(before);
  });

  it('a view that attaches again shows the model Pi reports now, not one picked in an earlier view', async () => {
    const first = await setup({ answer: (c) => listing(c, { set_model: { data: MODEL_B } }) });
    await tick();
    await first.adapter.setModel('other/model-b');
    await first.adapter.stop();
    const again = await setup({ state: { model: MODEL_B }, answer: (c) => listing(c) });
    await tick();
    expect(models(again.events).at(-1)!.current).toBe('other/model-b');
    expect(again.events.find((e) => e.type === 'session')).toMatchObject({ model: 'model-b' });
    expect(again.t.types()).not.toContain('set_model');
  });

  it('a listing Pi refuses leaves the picker out, with the reason in the debug log only', async () => {
    const s = await setup({ answer: (c) => (c.type === 'get_available_models' ? { success: false, error: 'nope' } : undefined) });
    await tick();
    expect(models(s.events)).toEqual([]);
    expect(JSON.stringify(s.debug.mock.calls)).toContain('the model list was refused: nope');
  });

  it('the read-only tool level is unaffected by a model change', async () => {
    const s = await setup({ toolAccess: 'tools-read-only', answer: (c) => listing(c, { set_model: { data: MODEL_B } }) });
    await tick();
    s.events.length = 0;
    await s.adapter.setModel('other/model-b');
    expect(s.events.some((e) => e.type === 'settings')).toBe(false);
    s.t.push({ type: 'tool_execution_start', toolCallId: 'c9', toolName: 'bash', args: { command: 'ls' } });
    await tick();
    expect(s.events.some((e) => e.type === 'error' && e.message === toolWatchMessage('bash'))).toBe(true);
  });

  it('reports the /model capability so the pane runs it as the picker', async () => {
    const s = await setup();
    expect(s.adapter.capabilities().modelCommand).toBe(true);
  });
});

describe('the thinking level (set_thinking_level; gap 17)', () => {
  const settingsOf = (events: AgentEvent[]): Array<Extract<AgentEvent, { type: 'settings' }>> =>
    events.filter((e): e is Extract<AgentEvent, { type: 'settings' }> => e.type === 'settings');
  const thinkingOf = (events: AgentEvent[]) => settingsOf(events).at(-1)?.settings.find((x) => x.id === THINKING_SETTING);

  it("offers the levels Pi computes for a reasoning model, the level get_state reports in use; nothing of the model leaks", async () => {
    const s = await setup({ state: { model: REASONING, thinkingLevel: 'medium' } });
    const t = thinkingOf(s.events)!;
    expect(t.choices.map((c) => c.id)).toEqual(['off', 'low', 'medium', 'high', 'xhigh']);
    expect(t.choices.find((c) => c.id === 'xhigh')?.label).toBe('Extra high');
    expect(t.current).toBe('medium');
    // The tool level is still the first setting and unchanged.
    expect(settingsOf(s.events).at(-1)!.settings[0]!.id).toBe('toolAccess');
    expect(JSON.stringify(s.events)).not.toMatch(/SECRET|secret\.example|thinkingLevelMap/);
    expect(s.adapter.capabilities().thinkingCommand).toBe(true);
  });

  it('a model without reasoning offers no picker (Pi has only off for it)', async () => {
    const s = await setup({ state: { thinkingLevel: 'off' } });
    expect(thinkingOf(s.events)).toBeUndefined();
    await expect(s.adapter.setSetting(THINKING_SETTING, 'off')).rejects.toThrow(/not on offer/);
  });

  it('a pick sends set_thinking_level and shows the level get_state then reports; a level not offered sends nothing', async () => {
    let level = 'medium';
    const s = await setup({
      state: { model: REASONING, thinkingLevel: 'medium' },
      answer: (c) => {
        if (c.type === 'set_thinking_level') level = String(c['level']);
        return undefined;
      },
    });
    // get_state answers with the fixed state: Pi reports medium whatever was picked.
    s.t.written.length = 0;
    const before = s.t.written.length;
    await expect(s.adapter.setSetting(THINKING_SETTING, 'max')).rejects.toThrow(/not on offer/);
    await expect(s.adapter.setSetting(THINKING_SETTING, 'minimal')).rejects.toThrow(/not on offer/);
    expect(s.t.written.length).toBe(before);
    await s.adapter.setSetting(THINKING_SETTING, 'high');
    expect(level).toBe('high');
    expect(s.t.types()).toEqual(['set_thinking_level', 'get_state']);
    // The picker shows what Pi reports, with a notice that it differs.
    expect(thinkingOf(s.events)?.current).toBe('medium');
    expect(s.events.find((e) => e.type === 'notice' && e.code === 'thinking')).toMatchObject({
      text: 'Pi runs this model at thinking level Medium, not High',
    });
  });

  it('the level Pi applied is shown: from get_state after a pick', async () => {
    const state: Record<string, unknown> = { model: REASONING, thinkingLevel: 'medium' };
    const s = await setup({
      state,
      answer: (c) => {
        if (c.type === 'set_thinking_level') state['thinkingLevel'] = c['level'];
        return undefined;
      },
    });
    s.events.length = 0;
    await s.adapter.setSetting(THINKING_SETTING, 'xhigh');
    expect(thinkingOf(s.events)?.current).toBe('xhigh');
    expect(s.events.some((e) => e.type === 'notice')).toBe(false);
  });

  it("Pi's refusal is thrown with its own text and the level shown stays", async () => {
    const s = await setup({
      state: { model: REASONING, thinkingLevel: 'low' },
      answer: (c) => (c.type === 'set_thinking_level' ? { success: false, error: 'Invalid thinking level' } : undefined),
    });
    s.events.length = 0;
    await expect(s.adapter.setSetting(THINKING_SETTING, 'high')).rejects.toThrow('Invalid thinking level');
    expect(settingsOf(s.events)).toEqual([]);
  });

  it('thinking_level_changed (the clamp of a model change) updates the level; the new model recomputes the levels', async () => {
    const s = await setup({
      state: { model: REASONING, thinkingLevel: 'xhigh' },
      answer: (c) =>
        c.type === 'get_available_models' ? { data: { models: [REASONING, MODEL_B] } } : c.type === 'set_model' ? { data: MODEL_B } : undefined,
    });
    await tick();
    s.t.push({ type: 'thinking_level_changed', level: 'high' });
    expect(thinkingOf(s.events)?.current).toBe('high');
    // Model B has no reasoning: Pi clamps to off and the picker goes.
    s.t.push({ type: 'thinking_level_changed', level: 'off' });
    await s.adapter.setModel('other/model-b');
    expect(settingsOf(s.events).at(-1)!.settings.map((x) => x.id)).toEqual(['toolAccess']);
    expect(s.t.types()).not.toContain('set_thinking_level');
  });
});

describe('the / list (get_commands; gap 20)', () => {
  const commandsOf = (events: AgentEvent[]) => events.filter((e): e is Extract<AgentEvent, { type: 'commands' }> => e.type === 'commands');
  const PI_LIST = {
    data: {
      commands: [
        { name: 'review', description: 'Review the diff\nsecond line', source: 'extension', sourceInfo: { path: '/home/u/.pi/agent/extensions/r.ts', scope: 'user' } },
        { name: 'fix-tests', description: 'Fix failing tests', source: 'prompt', sourceInfo: { path: '/w/.pi/prompts/fix-tests.md' } },
        { name: 'skill:lint', description: 'Lint everything', source: 'skill', sourceInfo: { path: '/w/.pi/skills/lint/SKILL.md' } },
        { name: 'compact', description: 'an extension named like a pane command', source: 'extension' },
        { name: 'thinking', source: 'extension' },
        { name: 'mcp', description: 'Manage MCP servers', source: 'extension', sourceInfo: { path: '<builtin:mcp>', source: 'builtin', scope: 'temporary' } },
        { name: 'bad name', source: 'prompt' },
        { name: '/slash', source: 'prompt' },
        { name: 'review', description: 'a duplicate', source: 'prompt' },
        { description: 'no name' },
      ],
    },
  };

  it("the pane's own commands, then Pi's by name, first line and kind; never a source path; not Pi's bundled ones", async () => {
    const s = await setup({ answer: (c) => (c.type === 'get_commands' ? PI_LIST : undefined) });
    await tick();
    const all = commandsOf(s.events);
    // Published at once with the pane's own, then again with Pi's.
    expect(all[0]!.commands.map((c) => c.name)).toEqual(['rename', 'compact']);
    expect(all.at(-1)!.commands).toEqual([
      expect.objectContaining({ name: 'rename', source: 'builtin' }),
      expect.objectContaining({ name: 'compact', argumentHint: '[instructions]', source: 'builtin' }),
      { name: 'review', description: 'Review the diff', argumentHint: '', source: 'plugin' },
      { name: 'fix-tests', description: 'Fix failing tests', argumentHint: '', source: 'command' },
      { name: 'skill:lint', description: 'Lint everything', argumentHint: '', source: 'skill' },
    ]);
    expect(JSON.stringify(s.events)).not.toMatch(/\.pi\/|sourceInfo|extensions\/r\.ts/);
  });

  it('a refused listing leaves the pane commands listed, the reason in the debug log only', async () => {
    const s = await setup({ answer: (c) => (c.type === 'get_commands' ? { success: false, error: 'nope' } : undefined) });
    await tick();
    expect(commandsOf(s.events).at(-1)!.commands.map((c) => c.name)).toEqual(['rename', 'compact']);
    expect(JSON.stringify(s.debug.mock.calls)).toContain('the command list was refused: nope');
  });

  it('a listed command runs as a prompt with its text, as Pi expects; handled ends the turn', async () => {
    const s = await setup({ answer: (c) => (c.type === 'get_commands' ? PI_LIST : c.type === 'prompt' ? { data: { disposition: 'handled' } } : undefined) });
    await tick();
    s.events.length = 0;
    s.adapter.send('/review src/');
    await tick();
    expect(s.t.written.at(-1)).toMatchObject({ type: 'prompt', message: '/review src/' });
    expect(s.events.at(-1)).toMatchObject({ type: 'turn', phase: 'ended', outcome: 'ok' });
  });
});

describe('compact now (compact; gap 19)', () => {
  /** Pi's order: compaction_start and compaction_end, then the answer. */
  const compactingPi = (holder: { t?: FakeTransport }, end: Record<string, unknown>, answer: Record<string, unknown>) => (c: Cmd) => {
    if (c.type !== 'compact') return undefined;
    holder.t!.push({ type: 'compaction_start', reason: 'manual' });
    holder.t!.push({ type: 'compaction_end', reason: 'manual', aborted: false, willRetry: false, ...end });
    return answer;
  };

  it('sends compact with the instructions, as a turn of its own that its end closes; nothing else is sent', async () => {
    const holder: { t?: FakeTransport } = {};
    const s = await setup({ answer: compactingPi(holder, { result: { tokensBefore: 5000 } }, { data: { summary: 'S', tokensBefore: 5000 } }) });
    holder.t = s.t;
    await tick();
    s.events.length = 0;
    s.t.written.length = 0;
    await s.adapter.compact('keep the open questions');
    expect(s.t.written).toEqual([expect.objectContaining({ type: 'compact', customInstructions: 'keep the open questions' })]);
    expect(s.events.map((e) => (e.type === 'notice' ? `notice:${e.text}` : e.type === 'turn' ? `turn:${e.phase}:${e.outcome ?? ''}` : e.type))).toEqual([
      'turn:started:',
      'notice:Compacting the conversation',
      'notice:Conversation compacted',
      'turn:ended:ok',
    ]);
    expect(s.adapter.capabilities()).toMatchObject({ compact: true, compactInstructions: true });
  });

  it('without instructions: no customInstructions field', async () => {
    const s = await setup({ answer: (c) => (c.type === 'compact' ? { data: {} } : undefined) });
    await s.adapter.compact();
    expect(s.t.written.find((c) => c.type === 'compact')).toEqual({ type: 'compact', id: expect.any(String) });
  });

  it("Pi's refusal after the start is told by compaction_end alone (once, with Pi's text); the command succeeded", async () => {
    const holder: { t?: FakeTransport } = {};
    const s = await setup({
      answer: compactingPi(holder, { errorMessage: 'Compaction failed: Nothing to compact (session too small)' }, { success: false, error: 'Nothing to compact (session too small)' }),
    });
    holder.t = s.t;
    s.events.length = 0;
    await expect(s.adapter.compact()).resolves.toBeUndefined();
    await tick();
    expect(s.events.filter((e) => e.type === 'notice').map((e) => (e as { text: string }).text)).toEqual([
      'Compacting the conversation',
      'Compaction failed: Nothing to compact (session too small)',
    ]);
    expect(s.events.at(-1)).toMatchObject({ type: 'turn', phase: 'ended', outcome: 'ok' });
    expect(s.events.some((e) => e.type === 'error')).toBe(false);
  });

  it('returns at compaction_start, before Pi answers (the summary is a model call); compaction_end ends the turn', async () => {
    const holder: { t?: FakeTransport } = {};
    // Pi starts and answers nothing yet.
    const s = await setup({
      answer: (c) => {
        if (c.type !== 'compact') return undefined;
        holder.t!.push({ type: 'compaction_start', reason: 'manual' });
        return null;
      },
    });
    holder.t = s.t;
    s.events.length = 0;
    await expect(s.adapter.compact('keep it short')).resolves.toBeUndefined();
    expect(s.events.filter((e) => e.type === 'turn').map((e) => (e as { phase: string }).phase)).toEqual(['started']);
    s.t.push({ type: 'compaction_end', reason: 'manual', aborted: false, willRetry: false, result: { summary: 'S' } });
    const id = s.t.written.find((c) => c.type === 'compact')!.id;
    s.t.push({ type: 'response', id, command: 'compact', success: true, data: { summary: 'S' } });
    await tick();
    expect(s.events.filter((e) => e.type === 'turn').map((e) => (e as { phase: string }).phase)).toEqual(['started', 'ended']);
    expect(s.events.filter((e) => e.type === 'notice').map((e) => (e as { text: string }).text)).toEqual(['Compacting the conversation', 'Conversation compacted']);
  });

  it("an Interrupt during it: Pi's 'Compaction cancelled' answer is no refusal; the notice says it was stopped", async () => {
    const holder: { t?: FakeTransport } = {};
    const s = await setup({
      answer: compactingPi(holder, { aborted: true }, { success: false, error: 'Compaction cancelled' }),
    });
    holder.t = s.t;
    s.events.length = 0;
    await expect(s.adapter.compact()).resolves.toBeUndefined();
    await tick();
    expect(s.events.filter((e) => e.type === 'notice').map((e) => (e as { text: string }).text)).toEqual(['Compacting the conversation', 'Compaction was stopped']);
    expect(s.events.some((e) => e.type === 'error')).toBe(false);
  });

  it("Pi's answer before any start is thrown with its text, and the turn ends", async () => {
    const s = await setup({ answer: (c) => (c.type === 'compact' ? { success: false, error: 'No model selected' } : undefined) });
    s.events.length = 0;
    await expect(s.adapter.compact()).rejects.toThrow('No model selected');
    expect(s.events.filter((e) => e.type === 'turn').map((e) => (e as { phase: string }).phase)).toEqual(['started', 'ended']);
  });

  it('no compaction_start in time: thrown, and the turn ends', async () => {
    const s = await setup({ answer: (c) => (c.type === 'compact' ? null : undefined) });
    vi.useFakeTimers();
    s.events.length = 0;
    const done = s.adapter.compact();
    const failed = expect(done).rejects.toThrow('Pi did not start the compaction');
    await vi.advanceTimersByTimeAsync(10_001);
    await failed;
    expect(s.events.filter((e) => e.type === 'turn').map((e) => (e as { phase: string }).phase)).toEqual(['started', 'ended']);
  });

  it('refused while a run goes: nothing is sent', async () => {
    const s = await setup();
    s.t.push({ type: 'agent_start' });
    const before = s.t.written.length;
    await expect(s.adapter.compact()).rejects.toThrow(/turn is running/);
    expect(s.t.written.length).toBe(before);
  });

  it('a compaction inside a run is a notice only: its end does not end the run', async () => {
    const s = await setup();
    s.t.push({ type: 'agent_start' });
    s.events.length = 0;
    s.t.push({ type: 'compaction_start', reason: 'threshold' });
    s.t.push({ type: 'compaction_end', reason: 'threshold', aborted: false, willRetry: true });
    expect(s.events.filter((e) => e.type === 'turn')).toEqual([]);
    s.t.push({ type: 'agent_settled', aborted: false });
    expect(s.events.filter((e) => e.type === 'turn')).toHaveLength(1);
  });

  it('a view that attaches while Pi compacts shows it running until compaction_end', async () => {
    const s = await setup({ state: { isCompacting: true } });
    expect(s.events.filter((e) => e.type === 'turn').map((e) => (e as { phase: string }).phase)).toEqual(['started']);
    s.t.push({ type: 'compaction_end', reason: 'manual', aborted: false, willRetry: false });
    expect(s.events.filter((e) => e.type === 'turn').map((e) => (e as { phase: string }).phase)).toEqual(['started', 'ended']);
  });

  describe('a failed compaction names its trigger', () => {
    const failText = async (reason: unknown, errorMessage: string): Promise<string> => {
      const s = await setup({ state: { isCompacting: true } });
      s.t.push({ type: 'compaction_end', ...(reason === undefined ? {} : { reason }), aborted: false, willRetry: false, errorMessage });
      const n = s.events.find((e) => e.type === 'notice' && e.level === 'warn') as { text: string } | undefined;
      return n?.text ?? '';
    };
    it('overflow, threshold, manual, unknown and missing reasons', async () => {
      expect(await failText('overflow', 'Compaction failed: boom')).toBe('Automatic compaction after a context overflow failed: boom');
      expect(await failText('threshold', 'boom')).toBe('Automatic compaction failed: boom');
      expect(await failText('manual', 'boom')).toBe('Compaction failed: boom');
      expect(await failText('other', 'boom')).toBe('Compaction failed: boom');
      expect(await failText(undefined, 'boom')).toBe('Compaction failed: boom');
    });
    it('adds the hint only when the summary hit the token cap', async () => {
      const capped = await failText('manual', 'summary hit the token cap');
      expect(capped).toContain('/thinking off');
      expect(capped).toContain('models.json');
      expect(await failText('manual', 'network down')).not.toContain('/thinking off');
    });
  });

  it('Interrupt stops a compaction (abort); Send now is refused while it runs', async () => {
    const s = await setup({ state: { isCompacting: true }, answer: () => ({ data: {} }) });
    await expect(s.adapter.steer('later')).rejects.toThrow(/compacting/);
    expect(s.t.types()).not.toContain('steer');
    await s.adapter.interrupt();
    expect(s.t.types().slice(-3)).toEqual(['clear_queue', 'abort', 'abort_bash']);
    s.t.push({ type: 'compaction_end', reason: 'manual', aborted: true, willRetry: false });
    expect(s.events.find((e) => e.type === 'notice' && e.text === 'Compaction was stopped')).toBeTruthy();
    expect(s.events.at(-1)).toMatchObject({ type: 'turn', phase: 'ended' });
  });
});

describe('Send now (steer; gap 21)', () => {
  it("sends steer with the message; Pi's later delivery of it is no second user event", async () => {
    const s = await setup({ answer: (c) => (c.type === 'steer' ? { data: { disposition: 'queued' } } : { data: { disposition: 'started' } }) });
    expect(s.adapter.capabilities().steer).toBe(true);
    s.adapter.send('first');
    await tick();
    s.t.push({ type: 'agent_start' });
    await s.adapter.steer('  also check the tests  ');
    expect(s.t.written.at(-1)).toMatchObject({ type: 'steer', message: '  also check the tests  ' });
    s.events.length = 0;
    s.t.push({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'also check the tests' }], timestamp: 9 } });
    expect(s.events.filter((e) => e.type === 'user')).toEqual([]);
  });

  it("a steered template: Pi's expanded echo is matched by order and not shown", async () => {
    const s = await setup({ answer: (c) => (c.type === 'steer' ? { data: { disposition: 'queued' } } : { data: { disposition: 'started' } }) });
    s.t.push({ type: 'agent_start' });
    await s.adapter.steer('/review src');
    s.events.length = 0;
    s.t.push({ type: 'message_start', message: { role: 'user', content: 'Review the code in src carefully.', timestamp: 9 } });
    expect(s.events.filter((e) => e.type === 'user')).toEqual([]);
    // The next one is someone else's: shown.
    s.t.push({ type: 'message_start', message: { role: 'user', content: '/review src', timestamp: 10 } });
    expect(s.events.filter((e) => e.type === 'user')).toEqual([{ type: 'user', text: '/review src' }]);
  });

  it("Pi's refusal is thrown with its text; the message is not then hidden when Pi shows it", async () => {
    const s = await setup({
      answer: (c) => (c.type === 'steer' ? { success: false, error: 'Extension command "/review" cannot be queued' } : { data: { disposition: 'started' } }),
    });
    s.t.push({ type: 'agent_start' });
    await expect(s.adapter.steer('/review')).rejects.toThrow('Extension command "/review" cannot be queued');
    s.events.length = 0;
    s.t.push({ type: 'message_start', message: { role: 'user', content: '/review', timestamp: 9 } });
    expect(s.events.filter((e) => e.type === 'user')).toHaveLength(1);
  });
});

describe("the echo of what this view sent is matched by order (Pi expands templates and skills)", () => {
  const userTexts = (events: AgentEvent[]): string[] => events.flatMap((e) => (e.type === 'user' ? [e.text] : []));
  const userMessage = (content: string, timestamp: number) => ({ type: 'message_start', message: { role: 'user', content, timestamp } });

  it('a prompt template: the expanded echo is not shown; a later identical message from elsewhere is', async () => {
    const s = await setup({ answer: (c) => (c.type === 'prompt' ? { data: { disposition: 'started' } } : undefined) });
    s.adapter.send('/fix-tests unit');
    await tick();
    s.events.length = 0;
    s.t.push({ type: 'agent_start' });
    s.t.push(userMessage('Fix the failing unit tests, then run them.', 1));
    s.t.push({ type: 'agent_settled', aborted: false });
    expect(userTexts(s.events)).toEqual([]);
    s.t.push({ type: 'agent_start' });
    s.t.push(userMessage('Fix the failing unit tests, then run them.', 2));
    s.t.push(userMessage('/fix-tests unit', 3));
    expect(userTexts(s.events)).toEqual(['Fix the failing unit tests, then run them.', '/fix-tests unit']);
  });

  it('a skill: the whole expanded skill is not shown as a second user message', async () => {
    const s = await setup({ answer: (c) => (c.type === 'prompt' ? { data: { disposition: 'started' } } : undefined) });
    s.adapter.send('/skill:lint now');
    await tick();
    s.events.length = 0;
    s.t.push({ type: 'agent_start' });
    s.t.push(userMessage('<skill name="lint" location="/h/.pi/agent/skills/lint/SKILL.md">\nLint everything.\n</skill>\n\nnow', 1));
    expect(userTexts(s.events)).toEqual([]);
  });

  it('an extension command (handled): no echo is expected, so the next user message is shown', async () => {
    const s = await setup({ answer: (c) => (c.type === 'prompt' ? { data: { disposition: 'handled' } } : undefined) });
    s.adapter.send('/hello');
    await tick();
    await tick();
    s.events.length = 0;
    s.t.push({ type: 'agent_start' });
    s.t.push(userMessage('/hello', 1));
    expect(userTexts(s.events)).toEqual(['/hello']);
  });

  it('a refused prompt: no echo is expected, so the next user message is shown', async () => {
    const s = await setup({ answer: (c) => (c.type === 'prompt' ? { success: false, error: 'No API key found for fake' } : undefined) });
    s.adapter.send('same');
    await tick();
    await tick();
    s.events.length = 0;
    s.t.push({ type: 'agent_start' });
    s.t.push(userMessage('same', 1));
    expect(userTexts(s.events)).toEqual(['same']);
  });

  it('the same text sent again from elsewhere after the echo is shown', async () => {
    const s = await setup({ answer: (c) => (c.type === 'prompt' ? { data: { disposition: 'started' } } : undefined) });
    s.adapter.send('same');
    await tick();
    s.events.length = 0;
    s.t.push({ type: 'agent_start' });
    s.t.push(userMessage('same', 1));
    s.t.push({ type: 'agent_settled', aborted: false });
    s.t.push({ type: 'agent_start' });
    s.t.push(userMessage('same', 2));
    expect(userTexts(s.events)).toEqual(['same']);
  });
});

/** `get_session_stats` as Pi 1.10 answers it (probed shape; placeholder numbers and path). */
const STATS = {
  sessionFile: '/h/.pi/agent/sessions/--w--/t_secret.jsonl',
  sessionId: SESSION,
  userMessages: 1,
  assistantMessages: 1,
  toolCalls: 0,
  toolResults: 0,
  totalMessages: 2,
  tokens: { input: 1200, output: 300, cacheRead: 4000, cacheWrite: 500, total: 6000 },
  cost: 0.033,
  contextUsage: { tokens: 6000, contextWindow: 100000, percent: 6 },
};
const usageEvents = (events: AgentEvent[]): Extract<AgentEvent, { type: 'usage' }>[] =>
  events.filter((e): e is Extract<AgentEvent, { type: 'usage' }> => e.type === 'usage');

describe('H3 rank 18: the context meter and cost from get_session_stats', () => {
  it('after a settled run: the counts, the context fill and the cost, and nothing else of the answer', async () => {
    const s = await setup({ answer: (c) => (c.type === 'get_session_stats' ? { data: STATS } : undefined) });
    expect(s.t.types()).not.toContain('get_session_stats');
    s.t.push({ type: 'agent_start' });
    s.t.push({ type: 'agent_settled', aborted: false });
    await tick();
    expect(s.t.types().filter((t) => t === 'get_session_stats')).toHaveLength(1);
    expect(usageEvents(s.events)).toEqual([
      { type: 'usage', input: 1700, output: 300, cachedInput: 4000, contextUsed: 6000, contextWindow: 100000, costUsd: 0.033 },
    ]);
    expect(JSON.stringify(s.events)).not.toContain('secret');
    expect(s.adapter.capabilities().usage).toEqual({ tokens: true, contextWindow: true, costUsd: true, rateLimits: false });
  });

  it('an attach to a session with messages reads it at once; an empty one does not', async () => {
    const s = await setup({ state: { messageCount: 2 }, answer: (c) => (c.type === 'get_session_stats' ? { data: STATS } : undefined) });
    await tick();
    expect(usageEvents(s.events)).toHaveLength(1);
    const empty = await setup({ answer: (c) => (c.type === 'get_session_stats' ? { data: STATS } : undefined) });
    await tick();
    expect(empty.t.types()).not.toContain('get_session_stats');
  });

  it('unchanged statistics are not published again; changed ones are', async () => {
    let stats: Record<string, unknown> = STATS;
    const s = await setup({ answer: (c) => (c.type === 'get_session_stats' ? { data: stats } : undefined) });
    for (let i = 0; i < 2; i += 1) {
      s.t.push({ type: 'agent_settled', aborted: false });
      await tick();
    }
    expect(usageEvents(s.events)).toHaveLength(1);
    stats = { ...STATS, cost: 0.05 };
    s.t.push({ type: 'agent_settled', aborted: false });
    await tick();
    expect(usageEvents(s.events).map((u) => u.costUsd)).toEqual([0.033, 0.05]);
  });

  it('right after a compaction (context tokens null) the context figure is left out; no window, no context', async () => {
    let stats: Record<string, unknown> = { ...STATS, contextUsage: { tokens: null, contextWindow: 100000, percent: null } };
    const s = await setup({ answer: (c) => (c.type === 'get_session_stats' ? { data: stats } : undefined) });
    s.t.push({ type: 'agent_settled', aborted: false });
    await tick();
    expect(usageEvents(s.events).at(-1)).toEqual({ type: 'usage', input: 1700, output: 300, cachedInput: 4000, contextWindow: 100000, costUsd: 0.033 });
    stats = { tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 'x' }, cost: -1 };
    s.t.push({ type: 'agent_settled', aborted: false });
    await tick();
    expect(usageEvents(s.events).at(-1)).toEqual({ type: 'usage', input: 1, output: 2, cachedInput: 3 });
  });

  it('a Pi that refuses the command is not asked again by this view; a failure goes to the debug log only', async () => {
    const s = await setup({ answer: (c) => (c.type === 'get_session_stats' ? { success: false, error: 'Unknown command: get_session_stats' } : undefined) });
    s.t.push({ type: 'agent_settled', aborted: false });
    await tick();
    s.t.push({ type: 'agent_settled', aborted: false });
    await tick();
    expect(s.t.types().filter((t) => t === 'get_session_stats')).toHaveLength(1);
    expect(usageEvents(s.events)).toEqual([]);
    expect(s.events.filter((e) => e.type === 'notice' || e.type === 'error')).toEqual([]);
    expect(s.debug).toHaveBeenCalledWith(expect.stringContaining('session statistics were refused'));
  });

  it('single-flight: settles while a read is in flight make one more read, not one each', async () => {
    const s = await setup({ answer: (c) => (c.type === 'get_session_stats' ? null : undefined) });
    for (let i = 0; i < 3; i += 1) s.t.push({ type: 'agent_settled', aborted: false });
    await tick();
    const reads = s.t.written.filter((c) => c.type === 'get_session_stats');
    expect(reads).toHaveLength(1);
    s.t.push({ type: 'response', id: reads[0]!.id, command: 'get_session_stats', success: true, data: STATS });
    await tick();
    expect(s.t.written.filter((c) => c.type === 'get_session_stats')).toHaveLength(2);
  });

  it('a model change reads the statistics again (another context window) once a meter is shown', async () => {
    let stats: Record<string, unknown> = STATS;
    const s = await setup({
      answer: (c) =>
        c.type === 'get_session_stats'
          ? { data: stats }
          : c.type === 'get_available_models'
            ? { data: { models: [MODEL, MODEL_B] } }
            : c.type === 'set_model'
              ? { data: MODEL_B }
              : undefined,
    });
    s.t.push({ type: 'agent_settled', aborted: false });
    await tick();
    stats = { ...STATS, contextUsage: { tokens: 6000, contextWindow: 64000, percent: 9 } };
    await s.adapter.setModel('other/model-b');
    await tick();
    expect(usageEvents(s.events).at(-1)?.contextWindow).toBe(64000);
  });
});

const names = (events: AgentEvent[]): Array<string | null> =>
  events.filter((e): e is Extract<AgentEvent, { type: 'name' }> => e.type === 'name').map((e) => e.name);

describe('H3 rank 22: the session name and the model in use stay truthful', () => {
  it('the name Pi has at attach, then each session_info_changed; an absent name clears it; plain text only', async () => {
    const s = await setup({ state: { sessionName: 'From the TUI' } });
    s.t.push({ type: 'session_info_changed', name: 'From \u001b[1man\u001b[0m extension‮' });
    s.t.push({ type: 'session_info_changed', name: 'From an extension' });
    s.t.push({ type: 'session_info_changed' });
    s.t.push({ type: 'session_info_changed', name: '   ' });
    expect(names(s.events)).toEqual(['From the TUI', 'From an extension', null]);
  });

  it('no name at attach publishes nothing', async () => {
    const s = await setup();
    expect(names(s.events)).toEqual([]);
  });

  it('a model an extension changed during a run shows after the run settles, with a notice', async () => {
    const state: Record<string, unknown> = { model: MODEL };
    const s = await setup({ state, answer: (c) => (c.type === 'get_available_models' ? { data: { models: [MODEL, MODEL_B] } } : undefined) });
    await tick();
    s.events.length = 0;
    state['model'] = MODEL_B;
    s.t.push({ type: 'agent_settled', aborted: false });
    await tick();
    await tick();
    expect(s.events.find((e) => e.type === 'models')).toMatchObject({ current: 'other/model-b' });
    expect(s.events.find((e) => e.type === 'session')).toMatchObject({ model: 'model-b' });
    expect(s.events.find((e) => e.type === 'notice' && e.code === 'model')).toMatchObject({ text: expect.stringContaining('Model B') });
    s.events.length = 0;
    s.t.push({ type: 'agent_settled', aborted: false });
    await tick();
    await tick();
    expect(s.events.filter((e) => e.type === 'models' || e.type === 'session' || e.type === 'notice')).toEqual([]);
  });

  it('thinking_level_changed (the clamp an extension model change makes) reads the model in use', async () => {
    const state: Record<string, unknown> = { model: REASONING, thinkingLevel: 'high' };
    const s = await setup({ state });
    state['model'] = MODEL;
    state['thinkingLevel'] = 'off';
    s.events.length = 0;
    s.t.push({ type: 'thinking_level_changed', level: 'off' });
    await tick();
    await tick();
    expect(s.events.find((e) => e.type === 'session')).toMatchObject({ model: 'fake-model' });
    // MODEL has no reasoning: the thinking picker goes.
    const settings = s.events.filter((e): e is Extract<AgentEvent, { type: 'settings' }> => e.type === 'settings').at(-1)!;
    expect(settings.settings.map((x) => x.id)).toEqual(['toolAccess']);
  });

  it('a model read answered while a pick is in flight is not adopted over the pick', async () => {
    const state: Record<string, unknown> = { model: MODEL };
    const s = await setup({
      state,
      answer: (c) => (c.type === 'get_available_models' ? { data: { models: [MODEL, MODEL_B] } } : c.type === 'set_model' ? null : undefined),
    });
    await tick();
    const pick = s.adapter.setModel('other/model-b');
    await tick();
    // A read answered before the pick's answer names another model.
    state['model'] = REASONING;
    s.t.push({ type: 'agent_settled', aborted: false });
    await tick();
    await tick();
    expect(s.events.some((e) => e.type === 'notice' && e.code === 'model')).toBe(false);
    const set = s.t.written.find((c) => c.type === 'set_model')!;
    s.t.push({ type: 'response', id: set.id, command: 'set_model', success: true, data: MODEL_B });
    await pick;
    expect(s.events.filter((e) => e.type === 'models').at(-1)).toMatchObject({ current: 'other/model-b' });
  });
});

const extensionEvents = (events: AgentEvent[]): Array<Extract<AgentEvent, { type: 'extensions' }>['status']> =>
  events.filter((e): e is Extract<AgentEvent, { type: 'extensions' }> => e.type === 'extensions').map((e) => e.status);
const ui = (method: string, fields: Record<string, unknown>, id = `u-${Math.random()}`): Record<string, unknown> => ({ type: 'extension_ui_request', id, method, ...fields });

describe('H3 rank 25: extension title, status and widgets as a plain-text status row', () => {
  it('setTitle, setStatus and setWidget become one status (escapes and control characters removed); Pi gets no answer', async () => {
    const s = await setup();
    s.t.push(ui('setTitle', { title: 'pi - project' }));
    s.t.push(ui('setStatus', { statusKey: 'probe', statusText: '\u001b[32mready\u001b[0m step\u0007 1' }));
    s.t.push(ui('setWidget', { widgetKey: 'w', widgetLines: ['--- Widget ---', 7, '\u001b]8;;https://x\u0007link\u001b]8;;\u0007', ''] }));
    expect(extensionEvents(s.events).at(-1)).toEqual({
      title: 'pi - project',
      statuses: [{ key: 'probe', text: 'ready step 1' }],
      widgets: [{ key: 'w', lines: ['--- Widget ---', 'link'] }],
    });
    expect(s.t.types()).not.toContain('extension_ui_response');
    expect(s.events.some((e) => e.type === 'question')).toBe(false);
  });

  it('no text or no lines clears an entry; all cleared is null; an unchanged report publishes nothing', async () => {
    const s = await setup();
    s.t.push(ui('setStatus', { statusKey: 'a', statusText: 'one' }));
    s.t.push(ui('setStatus', { statusKey: 'a', statusText: 'one' }));
    s.t.push(ui('setWidget', { widgetKey: 'w', widgetLines: ['x'] }));
    s.t.push(ui('setStatus', { statusKey: 'a' }));
    s.t.push(ui('setWidget', { widgetKey: 'w' }));
    expect(extensionEvents(s.events)).toEqual([
      { statuses: [{ key: 'a', text: 'one' }], widgets: [] },
      { statuses: [{ key: 'a', text: 'one' }], widgets: [{ key: 'w', lines: ['x'] }] },
      { statuses: [], widgets: [{ key: 'w', lines: ['x'] }] },
      null,
    ]);
  });

  it('bounded: 16 statuses, 8 widgets, 10 lines each, 200 characters a text; more is dropped', async () => {
    const s = await setup();
    for (let i = 0; i < 20; i += 1) s.t.push(ui('setStatus', { statusKey: `k${i}`, statusText: 'x'.repeat(300) }));
    for (let i = 0; i < 10; i += 1) s.t.push(ui('setWidget', { widgetKey: `w${i}`, widgetLines: Array.from({ length: 20 }, (_, n) => `l${n}`) }));
    const last = extensionEvents(s.events).at(-1)!;
    expect(last.statuses).toHaveLength(16);
    expect(Array.from(last.statuses[0]!.text)).toHaveLength(200);
    expect(last.widgets).toHaveLength(8);
    expect(last.widgets[0]!.lines).toHaveLength(10);
    // A known key still updates past the bound.
    s.t.push(ui('setStatus', { statusKey: 'k0', statusText: 'now' }));
    expect(extensionEvents(s.events).at(-1)!.statuses[0]).toEqual({ key: 'k0', text: 'now' });
  });

  it('only the first ten widget lines are read, before any is cleaned: an empty one among them is not replaced by a later line', async () => {
    const s = await setup();
    s.t.push(ui('setWidget', { widgetKey: 'w', widgetLines: ['one', '', ...Array.from({ length: 8 }, (_, n) => `l${n}`), 'eleventh'] }));
    expect(extensionEvents(s.events).at(-1)!.widgets).toEqual([{ key: 'w', lines: ['one', ...Array.from({ length: 8 }, (_, n) => `l${n}`)] }]);
    s.t.push(ui('setWidget', { widgetKey: 'w', widgetLines: [...Array.from({ length: 10 }, () => '\u001b[0m'), 'late'] }));
    expect(extensionEvents(s.events).at(-1)).toBeNull();
  });

  it('a report that arrives while the view attaches (Pi emits them at startup) is shown after the start', async () => {
    const events: AgentEvent[] = [];
    const t = new FakeTransport((cmd) => (cmd.type === 'get_state' ? stateAnswer() : undefined));
    const origWrite = t.write.bind(t);
    t.write = (line: string) => {
      if ((JSON.parse(line) as Cmd).type === 'get_state') t.push(ui('setStatus', { statusKey: 'probe', statusText: 'ready' }));
      origWrite(line);
    };
    const adapter = new PiAdapter({ transport: () => t, settleWaitMs: 200 });
    await adapter.start(
      { cwd: '/w', permissions: { toolAccess: 'tools-configured' }, broker: { client: {} as unknown as BrokerClient, id: 'agent0001', from: 0, sessionId: SESSION } },
      (e) => events.push(e),
    );
    expect(extensionEvents(events)).toEqual([{ statuses: [{ key: 'probe', text: 'ready' }], widgets: [] }]);
  });
});

describe('Pi: images in a prompt (gap 24)', () => {
  const VISION = { ...MODEL, id: 'vision', name: 'Vision', input: ['text', 'image'] };
  const shot = { mimeType: 'image/png' as const, data: 'iVBORw0KGgo=', name: 'shot.png' };
  const started = (over: Record<string, unknown> = {}) =>
    setup({
      state: { model: VISION, ...over },
      answer: (c) =>
        c.type === 'get_available_models'
          ? { data: { models: [VISION, MODEL_B] } }
          : c.type === 'set_model'
            ? { data: c['modelId'] === 'model-b' ? MODEL_B : VISION }
            : { data: { disposition: 'started' } },
    });

  it('takes images only while the model in use lists `image` in its input', async () => {
    const s = await started();
    await tick();
    expect(s.adapter.capabilities().images).toBe(true);
    await s.adapter.setModel('other/model-b');
    expect(s.adapter.capabilities().images).toBe(false);
    const sessions = s.events.filter((e): e is Extract<AgentEvent, { type: 'session' }> => e.type === 'session');
    expect(sessions.at(-1)!.capabilities.images).toBe(false);
    await s.adapter.setModel('fake/vision');
    expect(s.adapter.capabilities().images).toBe(true);
    // A model object that does not say takes none.
    const plain = await setup();
    expect(plain.adapter.capabilities().images).toBe(false);
  });

  it('sends images as ImageContent on `prompt` and `steer` (no new command), and refuses them for a text-only model', async () => {
    const s = await started();
    s.adapter.send('what is this?', [shot]);
    await tick();
    const prompt = s.t.written.find((c) => c.type === 'prompt')!;
    expect(prompt['message']).toBe('what is this?');
    expect(prompt['images']).toEqual([{ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }]);
    s.t.push({ type: 'agent_start' });
    await s.adapter.steer('and this', [shot]);
    expect(s.t.written.find((c) => c.type === 'steer')!['images']).toEqual([{ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }]);
    s.adapter.send('text only');
    await tick();
    expect(s.t.written.filter((c) => c.type === 'prompt').at(-1)).not.toHaveProperty('images');
    expect(new Set(s.t.types()).size).toBeLessThanOrEqual(PI_COMMANDS.length);

    const text = await setup();
    expect(() => text.adapter.send('look', [shot])).toThrow('does not take images');
    await expect(text.adapter.steer('look', [shot])).rejects.toThrow('does not take images');
    expect(text.t.types()).not.toContain('prompt');
  });

  it('shows another view\'s image as a placeholder, and the echo of its own message not at all', async () => {
    const s = await started();
    s.adapter.send('mine', [shot]);
    await tick();
    s.events.length = 0;
    const content = [{ type: 'text', text: 'mine' }, { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }];
    s.t.push({ type: 'message_start', message: { role: 'user', content, timestamp: 1 } });
    expect(s.events.filter((e) => e.type === 'user')).toEqual([]);
    s.t.push({ type: 'message_start', message: { role: 'user', content: [{ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/jpeg' }], timestamp: 2 } });
    expect(s.events.filter((e) => e.type === 'user')).toEqual([{ type: 'user', text: '', images: [{ mimeType: 'image/jpeg' }] }]);
    expect(JSON.stringify(s.events)).not.toContain('iVBORw0KGgo=');
  });
});

describe('PiAdapter under the host session: queued messages sent together', () => {
  it('the queued messages are one prompt with one echo, matched by order; Send all now is one steer; a template goes alone', async () => {
    const t = new FakeTransport((cmd) =>
      cmd.type === 'get_state' ? stateAnswer() : cmd.type === 'prompt' || cmd.type === 'steer' ? { data: { disposition: 'started' } } : undefined,
    );
    const client = { piHistory: vi.fn(async () => ({ messages: [], total: 0, totalExact: true, found: true })), stop: vi.fn(async () => undefined) };
    const adapter = new PiAdapter({ debug: vi.fn(), transport: () => t, settleWaitMs: 200 });
    const out: AgentLogEntry[] = [];
    const session = new HostSession(adapter, (e) => out.push(e), () => {}, new EventLog('e'));
    await session.start('/w', undefined, undefined, { client: client as unknown as BrokerClient, id: 'agent0001', from: 0, sessionId: SESSION }, {
      toolAccess: 'tools-configured',
    });
    const echo = (content: string, at: number) => {
      t.push({ type: 'message_start', message: { role: 'user', content, timestamp: at } });
      t.push({ type: 'message_end', message: { role: 'user', content, timestamp: at } });
    };
    const run = (content: string, at: number) => {
      t.push({ type: 'agent_start' });
      echo(content, at);
    };
    const settled = () => t.push({ type: 'agent_settled', aborted: false });
    await session.handle({ op: 'send', text: 'first' });
    await tick();
    run('first', 1);
    await session.handle({ op: 'send', text: 'a' });
    await session.handle({ op: 'send', text: 'b' });
    settled();
    await tick();
    expect(t.written.filter((c) => c.type === 'prompt').map((c) => c.message)).toEqual(['first', 'a\nb']);
    run('a\nb', 2);
    await session.handle({ op: 'send', text: 'c' });
    await session.handle({ op: 'send', text: 'd' });
    await session.handle({ op: 'send', text: '/fix-tests unit' });
    expect(await session.handle({ op: 'queue-send-all-now' })).toEqual({ ok: true, sent: 2 });
    await tick();
    expect(t.written.filter((c) => c.type === 'steer').map((c) => c.message)).toEqual(['c\nd']);
    echo('c\nd', 3);
    settled();
    await tick();
    expect(t.written.filter((c) => c.type === 'prompt').map((c) => c.message)).toEqual(['first', 'a\nb', '/fix-tests unit']);
    // Pi's expanded echo of the template is matched by order, as each echo before it: no second row.
    run('Fix the failing unit tests, then run them.', 4);
    settled();
    await tick();
    const users = out.flatMap((e) => (e.event.type === 'user' ? [e.event.text] : []));
    expect(users).toEqual(['first', 'a\nb', 'c\nd', '/fix-tests unit']);
    await adapter.stop();
  });
});
