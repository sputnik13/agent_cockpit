import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Query } from '@anthropic-ai/claude-agent-sdk';
import type { AgentEvent } from '@shared/agent/types';
import { ClaudeAdapter } from './adapter';
import { HISTORY_LIMIT, historyEvents, sdkSessions, type StoredMessage } from './history';
import { HistoryReadError } from '../historyFailure';
import { ClaudeMapper } from './mapper';

const user = (uuid: string, content: unknown, parent: string | null = null): StoredMessage => ({
  type: 'user',
  uuid,
  message: { role: 'user', content },
  parent_tool_use_id: parent,
});
const assistant = (uuid: string, content: unknown[]): StoredMessage => ({
  type: 'assistant',
  uuid,
  message: { id: `m-${uuid}`, role: 'assistant', content },
  parent_tool_use_id: null,
});

describe('historyEvents', () => {
  it('rebuilds prompts, replies and tool results; leaves out tool results and injected turns as prompts', () => {
    const events = historyEvents([
      user('1', 'fix the bug'),
      assistant('2', [
        { type: 'text', text: 'Looking.' },
        { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls' } },
      ]),
      user('3', [{ type: 'tool_result', tool_use_id: 'tu1', content: 'a.txt', is_error: false }]),
      user('4', '<system-reminder>ignore</system-reminder>'),
      user('5', [{ type: 'text', text: 'thanks' }]),
    ]);
    expect(events.filter((e) => e.type === 'user')).toEqual([
      // Each prompt's stored uuid is its rewind point (its file checkpoint key).
      { type: 'user', text: 'fix the bug', point: '1' },
      { type: 'user', text: 'thanks', point: '5' },
    ]);
    const items = events.filter((e): e is Extract<AgentEvent, { type: 'item' }> => e.type === 'item');
    expect(items.map((e) => [e.item.kind, e.item.status])).toEqual([
      ['message', 'completed'],
      ['command', 'running'],
      ['command', 'completed'],
    ]);
    expect(items.at(-1)!.item.output).toBe('a.txt');
  });

  it('shows a tool that never got a result as interrupted, not running', () => {
    const events = historyEvents([assistant('1', [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'sleep 9' } }])]);
    const last = events.at(-1)!;
    expect(last).toMatchObject({ type: 'item', item: { id: 'tu1', status: 'interrupted' } });
  });

  it('keeps a background subagent open past its launch notice and ends it by the stored notice of its end', () => {
    const launch = assistant('1', [{ type: 'tool_use', id: 'bg', name: 'Agent', input: { description: 'dig', prompt: 'p', run_in_background: true } }]);
    const notice = user('2', [{ type: 'tool_result', tool_use_id: 'bg', content: 'Async agent launched' }]);
    const end = (status: string) =>
      user('3', `<task-notification>\n<task-id>T1</task-id>\n<tool-use-id>bg</tool-use-id>\n<status>${status}</status>\n<summary>Agent "dig" ${status}</summary>\n<result>found it</result>\n</task-notification>`);
    const state = (messages: StoredMessage[]) => {
      const events = historyEvents(messages);
      const item = (events.filter((e) => e.type === 'item').at(-1) as Extract<AgentEvent, { type: 'item' }>).item;
      return [item.status, item.output, events.filter((e) => e.type === 'user').length];
    };
    expect(state([launch, notice, end('completed')])).toEqual(['completed', 'found it', 0]);
    expect(state([launch, notice, end('failed')])).toEqual(['failed', 'found it', 0]);
    // No stored end: the process it ran in is gone.
    expect(state([launch, notice])).toEqual(['interrupted', undefined, 0]);
    // A notice that does not parse changes nothing.
    expect(state([launch, notice, user('3', '<task-notification>garbled</task-notification>')])).toEqual(['interrupted', undefined, 0]);
  });

  describe('a view attaching again to the binary that runs the session (its own mapper, trued up live)', () => {
    const launch = assistant('1', [
      { type: 'tool_use', id: 'bg', name: 'Agent', input: { description: 'dig', prompt: 'p', run_in_background: true } },
      { type: 'tool_use', id: 'sh', name: 'Bash', input: { command: 'sleep 9' } },
      { type: 'tool_use', id: 'fg', name: 'Agent', input: { description: 'in the foreground', prompt: 'p' } },
    ]);
    const launched = (text: string) => user('2', [{ type: 'tool_result', tool_use_id: 'bg', content: [{ type: 'text', text }] }]);
    const NOTICE = 'Async agent launched successfully.\nagentId: a1 (internal ID - do not mention to user.)\nThe agent is working in the background.';
    const lastOf = (events: AgentEvent[], id: string) =>
      (events.filter((e): e is Extract<AgentEvent, { type: 'item' }> => e.type === 'item' && e.item.id === id).at(-1))?.item;

    it('leaves a background subagent with no stored end running, and still interrupts a tool that never got a result', () => {
      const mapper = new ClaudeMapper();
      const events = historyEvents([launch, launched(NOTICE)], 0, false, { mapper });
      expect(lastOf(events, 'bg')).toMatchObject({ status: 'running', meta: { background: true } });
      expect(lastOf(events, 'sh')).toMatchObject({ status: 'interrupted' });
      // A foreground subagent is part of its turn: no true-up, interrupted as before.
      expect(lastOf(events, 'fg')).toMatchObject({ status: 'interrupted' });
      // Its launch named its task: it can be stopped by it.
      expect(mapper.taskOf('bg')).toBe('a1');
      // A fresh binary (no live mapper) shows it interrupted, as before.
      expect(lastOf(historyEvents([launch, launched(NOTICE)]), 'bg')).toMatchObject({ status: 'interrupted' });
    });

    it('a live set naming its task keeps it running; one without it, or with no task id known, interrupts it', () => {
      const run = (notice: string, live: Parameters<ClaudeMapper['trueUp']>[0]) => {
        const mapper = new ClaudeMapper();
        historyEvents([launch, launched(notice)], 0, false, { mapper });
        return { events: mapper.trueUp(live), mapper };
      };
      const kept = run(NOTICE, [{ task_id: 'a1', task_type: 'local_agent', description: 'dig' }]);
      expect(kept.events).toEqual([]);
      expect(kept.mapper.showsRunning('a1')).toBe(true);
      // Not in the set: it ended without a reported end.
      const gone = run(NOTICE, []);
      expect(gone.events.map((e) => e.type === 'item' && [e.item.id, e.item.status])).toEqual([['bg', 'interrupted']]);
      expect(gone.mapper.taskOf('bg')).toBeNull();
      // No set in time (an older CLI): taken for ended, as before.
      expect(run(NOTICE, null).events.map((e) => e.type === 'item' && [e.item.id, e.item.status])).toEqual([['bg', 'interrupted']]);
      // A launch notice that names no task: it cannot be matched, so it is interrupted, and the live task gets its own row.
      const unknown = run('Async agent launched', [{ task_id: 'a1', task_type: 'local_agent', description: 'dig' }]);
      expect(unknown.events.map((e) => e.type === 'item' && [e.item.id, e.item.status])).toEqual([
        ['bg', 'interrupted'],
        ['a1', 'running'],
      ]);
      // Once only: a second set neither ends the kept row nor adds one for a task it names.
      expect(kept.mapper.trueUp([{ task_id: 'n1', task_type: 'local_agent', description: 'new' }])).toEqual([]);
      expect(kept.mapper.showsRunning('a1')).toBe(true);
      expect(kept.mapper.taskOf('n1')).toBeNull();
    });

    it('keeps a row running only for a live subagent task: an id the set gives a shell, a workflow or an ambient task ends it', () => {
      for (const task of [
        { task_id: 'a1', task_type: 'local_bash', description: 'a shell' },
        { task_id: 'a1', task_type: 'local_workflow', description: 'a workflow' },
        { task_id: 'a1', task_type: 'local_agent', description: 'quiet', ambient: true },
      ]) {
        const mapper = new ClaudeMapper();
        historyEvents([launch, launched(NOTICE)], 0, false, { mapper });
        expect(mapper.trueUp([task]).map((e) => e.type === 'item' && [e.item.id, e.item.status])).toEqual([['bg', 'interrupted']]);
        // No Stop: nothing names a task for it.
        expect(mapper.taskOf('bg')).toBeNull();
      }
    });

    it('binds only an agentId at the start of a line, and the newest row of an id wins', () => {
      const quoted = new ClaudeMapper();
      historyEvents([launch, launched('Async agent launched. It reports to agentId: a1 later.')], 0, false, { mapper: quoted });
      expect(quoted.taskOf('bg')).toBeNull();
      const twice = new ClaudeMapper();
      historyEvents(
        [
          launch,
          launched(NOTICE),
          assistant('3', [{ type: 'tool_use', id: 'bg2', name: 'Agent', input: { description: 'dig again', prompt: 'p', run_in_background: true } }]),
          user('4', [{ type: 'tool_result', tool_use_id: 'bg2', content: NOTICE }]),
        ],
        0,
        false,
        { mapper: twice },
      );
      expect(twice.taskOf('bg2')).toBe('a1');
      expect(twice.taskOf('bg')).toBeNull();
      expect(twice.trueUp([{ task_id: 'a1', task_type: 'local_agent', description: 'dig' }]).map((e) => e.type === 'item' && [e.item.id, e.item.status])).toEqual([
        ['bg', 'interrupted'],
      ]);
      expect(twice.showsRunning('a1')).toBe(true);
      // A declined or failed result names no task: it does not take the id from the row that runs.
      const failed = new ClaudeMapper();
      historyEvents(
        [
          launch,
          launched(NOTICE),
          assistant('3', [{ type: 'tool_use', id: 'bad', name: 'Agent', input: { description: 'broken', prompt: 'p' } }]),
          user('4', [{ type: 'tool_result', tool_use_id: 'bad', content: 'Error\nagentId: a1', is_error: true }]),
        ],
        0,
        false,
        { mapper: failed },
      );
      expect(failed.taskOf('bg')).toBe('a1');
    });

    it('a subagent moved to the background mid-run, whose stored result ended it, runs again when its task is live: one row', () => {
      const moved = [
        assistant('1', [{ type: 'tool_use', id: 'fg2', name: 'Agent', input: { description: 'long', prompt: 'p' } }]),
        user('2', [{ type: 'tool_result', tool_use_id: 'fg2', content: [{ type: 'text', text: 'The agent is now running in the background.\nagentId: f1' }] }]),
      ];
      const mapper = new ClaudeMapper();
      expect(lastOf(historyEvents(moved, 0, false, { mapper }), 'fg2')).toMatchObject({ status: 'completed' });
      expect(mapper.trueUp([{ task_id: 'f1', task_type: 'local_agent', description: 'long' }])).toEqual([
        { type: 'item', item: expect.objectContaining({ id: 'fg2', status: 'running', meta: { background: true } }) },
      ]);
      expect(mapper.taskOf('fg2')).toBe('f1');
      // Its task not live: its result stands.
      const ended = new ClaudeMapper();
      historyEvents(moved, 0, false, { mapper: ended });
      expect(ended.trueUp([])).toEqual([]);
      // A row whose task reported its end keeps that end: a live task of the same id is another run.
      const reported = new ClaudeMapper();
      historyEvents(
        [...moved, user('3', '<task-notification>\n<task-id>f1</task-id>\n<tool-use-id>fg2</tool-use-id>\n<status>completed</status>\n<result>done</result>\n</task-notification>')],
        0,
        false,
        { mapper: reported },
      );
      expect(reported.trueUp([{ task_id: 'f1', task_type: 'local_agent', description: 'long' }])).toEqual([]);
    });

    it('gives a live subagent task with no item (launched before the replayed messages) one keyed by its task id', () => {
      const mapper = new ClaudeMapper();
      historyEvents([user('1', 'hello')], 0, false, { mapper });
      const events = mapper.trueUp([
        { task_id: 'z9', task_type: 'local_agent', description: 'older dig', subagent_type: 'Explore' },
        { task_id: 'z10', task_type: 'local_agent', description: 'nested', parent_task_id: 'z9' },
        { task_id: 'w1', task_type: 'local_workflow', description: 'a workflow' },
        { task_id: 's1', task_type: 'local_bash', description: 'a shell' },
        { task_id: 'm1', task_type: 'local_agent', description: 'main', subagent_type: 'main-session' },
        { task_id: 'q1', task_type: 'local_agent', description: 'quiet', ambient: true },
      ]);
      expect(events).toEqual([
        {
          type: 'item',
          item: { id: 'z9', kind: 'subagent', title: 'older dig', status: 'running', meta: { background: true, subagentType: 'Explore' } },
        },
        { type: 'item', item: { id: 'z10', parentId: 'z9', kind: 'subagent', title: 'nested', status: 'running', meta: { background: true } } },
      ]);
      expect(mapper.taskOf('z9')).toBe('z9');
      // A task id that is already some row's id never replaces that row.
      const clash = new ClaudeMapper();
      historyEvents([assistant('1', [{ type: 'tool_use', id: 'x1', name: 'Agent', input: { description: 'in the foreground', prompt: 'p' } }])], 0, false, { mapper: clash });
      expect(clash.trueUp([{ task_id: 'x1', task_type: 'local_agent', description: 'same id' }])).toEqual([]);
      // Its end, naming a tool use this mapper never saw, is found by its task.
      const end = mapper.map({ type: 'system', subtype: 'task_notification', task_id: 'z9', tool_use_id: 'never-seen', status: 'completed', summary: 'done', output_file: '' } as never);
      expect(end.events).toEqual([{ type: 'item', item: expect.objectContaining({ id: 'z9', status: 'completed', output: 'done' }) }]);
    });
  });

  it('replays only the last messages and says how many were left out', () => {
    const many = Array.from({ length: HISTORY_LIMIT + 5 }, (_, i) => user(String(i), `p${i}`));
    const events = historyEvents(many);
    expect(events[0]).toMatchObject({ type: 'notice', code: 'history', text: '5 earlier messages are not shown' });
    expect(events.filter((e) => e.type === 'user')).toHaveLength(HISTORY_LIMIT);
  });
});

function fakeQuery(): ConstructorParameters<typeof ClaudeAdapter>[0] & object {
  const query = {
    initializationResult: async () => ({ commands: [], models: [] }),
    [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => {}) }),
    close: () => {},
  };
  return { queryFn: () => query as unknown as Query, statusDelayMs: 0 };
}

describe('ClaudeAdapter resume history', () => {
  it('replays the stored conversation before the session starts, and only on resume', async () => {
    const asked: Array<[string, string]> = [];
    const sessions = {
      list: async () => [],
      history: async (id: string, cwd: string) => {
        asked.push([id, cwd]);
        return [user('1', 'earlier prompt'), assistant('2', [{ type: 'text', text: 'earlier answer' }])];
      },
    };
    const events: AgentEvent[] = [];
    const adapter = new ClaudeAdapter({ ...fakeQuery(), sessions });
    await adapter.start({ cwd: '/r', resume: 'OLD-1' }, (e) => events.push(e));
    expect(asked).toEqual([['OLD-1', '/r']]);
    expect(events.filter((e) => e.type === 'user' || e.type === 'item').map((e) => e.type)).toEqual(['user', 'item']);
    await adapter.stop();

    const fresh: AgentEvent[] = [];
    const again = new ClaudeAdapter({ ...fakeQuery(), sessions });
    await again.start({ cwd: '/r' }, (e) => fresh.push(e));
    expect(asked).toHaveLength(1);
    await again.stop();
  });

  it('still resumes when the stored conversation cannot be read', async () => {
    const events: AgentEvent[] = [];
    const adapter = new ClaudeAdapter({
      ...fakeQuery(),
      sessions: { list: async () => [], history: async () => Promise.reject(new Error('boom')) },
    });
    await adapter.start({ cwd: '/r', resume: 'OLD-1' }, (e) => events.push(e));
    expect(events.find((e) => e.type === 'notice')).toMatchObject({
      level: 'warn',
      code: 'history',
      text: 'The earlier conversation could not be read: boom',
    });
    expect(events.some((e) => e.type === 'session')).toBe(true);
    await adapter.stop();
  });

  it('says why the earlier conversation is not shown, and nothing for a session with no transcript yet', async () => {
    const run = async (claudeHistory: () => Promise<unknown>): Promise<AgentEvent[]> => {
      const events: AgentEvent[] = [];
      const adapter = new ClaudeAdapter({ ...fakeQuery(), sessions: { list: async () => [], history: async () => [] } });
      const client = { remote: true, claudeHistory, setSession: async () => undefined } as never;
      await adapter.start({ cwd: '/srv/app', resume: 'OLD-1', broker: { client, id: 'b1', from: 0, sessionId: 'S' } }, (e) => events.push(e)).catch(() => undefined);
      await adapter.stop().catch(() => undefined);
      return events.filter((e) => e.type === 'notice' && e.code === 'history');
    };
    expect(await run(async () => ({ messages: [], total: 0, totalExact: true, found: false }))).toEqual([]);
    expect(await run(async () => Promise.reject(new HistoryReadError('too-large', 'x')))).toEqual([
      { type: 'notice', level: 'warn', code: 'history', text: 'The earlier conversation is not shown: its transcript is too large to read' },
    ]);
    expect(await run(async () => Promise.reject(new HistoryReadError('helper-too-old', 'x')))).toMatchObject([
      { level: 'warn', text: expect.stringMatching(/helper is too old/) },
    ]);
    // A helper that stopped counting: a lower bound.
    const msgs = [user('1', 'a'), assistant('2', [{ type: 'text', text: 'b' }])];
    expect(await run(async () => ({ messages: msgs, total: 7, totalExact: false, found: true }))).toEqual([
      { type: 'notice', level: 'info', code: 'history', text: 'At least 5 earlier messages are not shown' },
    ]);
    expect(await run(async () => ({ messages: msgs, total: 2, totalExact: false, found: true }))).toMatchObject([
      { level: 'info', text: 'Earlier messages may not be shown' },
    ]);
    // An older helper (no totalExact) is read as exact, as before.
    expect(await run(async () => ({ messages: msgs, total: 2 }))).toEqual([]);
  });

  it("replays a remote session's conversation through its helper, not this machine's files", async () => {
    const claudeHistory = vi.fn(async (_cwd: string, _id: string) => ({
      messages: [user('1', 'on the host'), assistant('2', [{ type: 'text', text: 'answer' }])],
      total: 12,
    }));
    const localHistory = vi.fn(async () => [] as StoredMessage[]);
    const sessions = { list: async () => [], history: localHistory };
    const run = async (remote: boolean): Promise<AgentEvent[]> => {
      const events: AgentEvent[] = [];
      const adapter = new ClaudeAdapter({ ...fakeQuery(), sessions });
      const client = { remote, claudeHistory, setSession: async () => undefined } as never;
      await adapter.start({ cwd: '/srv/app', resume: 'OLD-1', broker: { client, id: 'b1', from: 0, sessionId: 'S' } }, (e) => events.push(e)).catch(() => undefined);
      await adapter.stop().catch(() => undefined);
      return events;
    };
    const events = await run(true);
    expect(claudeHistory).toHaveBeenCalledWith('/srv/app', 'OLD-1');
    expect(localHistory).not.toHaveBeenCalled();
    expect(events[0]).toMatchObject({ type: 'notice', code: 'history', text: '10 earlier messages are not shown' });
    expect(events.filter((e) => e.type === 'user')).toEqual([{ type: 'user', text: 'on the host', point: '1' }]);
    // A local helper's files are this machine's own: the SDK reader, as before.
    claudeHistory.mockClear();
    await run(false);
    expect(claudeHistory).not.toHaveBeenCalled();
    expect(localHistory).toHaveBeenCalledWith('OLD-1', '/srv/app');
  });

  it('lists prior sessions through the sessions source', async () => {
    const rows = [{ id: 'a', title: 't', updatedAt: 1 }];
    const adapter = new ClaudeAdapter({ ...fakeQuery(), sessions: { list: async () => rows, history: async () => [] } });
    await expect(adapter.listSessions('/r')).resolves.toEqual(rows);
  });
});

describe('sdkSessions.rename (the SDK, on a throwaway config directory)', () => {
  it('appends the title to an existing transcript and reports a session with none yet, writing nothing', async () => {
    const work = mkdtempSync(join(tmpdir(), 'ac-rename-'));
    const prior = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(work, 'cfg');
    try {
      const cwd = realpathSync(mkdtempSync(join(work, 'proj-')));
      const dir = join(work, 'cfg', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
      mkdirSync(dir, { recursive: true });
      const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
      const file = join(dir, `${id}.jsonl`);
      writeFileSync(file, '{"type":"user","uuid":"1","parentUuid":null,"message":{"role":"user","content":"hi"}}\n');
      expect(await sdkSessions.rename(id, cwd, 'named')).toBe(true);
      const last = JSON.parse(readFileSync(file, 'utf8').trimEnd().split('\n').pop()!);
      expect(last).toEqual({ type: 'custom-title', customTitle: 'named', sessionId: id });
      expect(await sdkSessions.rename('11111111-2222-4333-8444-555555555555', cwd, 'later')).toBe(false);
      // Any other failure is still an error.
      await expect(sdkSessions.rename('not-a-uuid', cwd, 'x')).rejects.toThrow();
    } finally {
      if (prior === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prior;
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe('historyEvents: images in a stored prompt', () => {
  it('shows a placeholder per image (its type only) with the text, and an image-only prompt too', () => {
    const data = 'iVBORw0KGgo='.repeat(100);
    const events = historyEvents([
      user('1', [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }, { type: 'text', text: 'what is this?' }]),
      user('2', [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } }]),
      user('3', [{ type: 'text', text: '<system-reminder>x</system-reminder>' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data } }]),
    ]);
    expect(events).toEqual([
      { type: 'user', text: 'what is this?', images: [{ mimeType: 'image/png' }], point: '1' },
      { type: 'user', text: '', images: [{ mimeType: 'image/jpeg' }], point: '2' },
    ]);
    expect(JSON.stringify(events)).not.toContain(data);
  });
});

describe('sdkSessions archive, unarchive and delete (the SDK, on a throwaway config directory)', () => {
  it('lists archived and other sessions apart, finds nothing for an unrelated directory, and deletes only for good', async () => {
    const work = mkdtempSync(join(tmpdir(), 'ac-archive-'));
    const prior = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(work, 'cfg');
    try {
      const cwd = realpathSync(mkdtempSync(join(work, 'proj-')));
      const other = realpathSync(mkdtempSync(join(work, 'other-')));
      const dir = join(work, 'cfg', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
      mkdirSync(dir, { recursive: true });
      const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
      const file = join(dir, `${id}.jsonl`);
      writeFileSync(file, `{"type":"user","uuid":"1","parentUuid":null,"sessionId":"${id}","message":{"role":"user","content":"hi there"}}\n`);
      const ids = async (archived: boolean) => (await sdkSessions.list(cwd, { archived })).map((s) => [s.id, s.archived === true]);
      expect(await ids(false)).toEqual([[id, false]]);
      expect(await ids(true)).toEqual([]);
      await sdkSessions.action!(id, cwd, 'archive');
      expect(await ids(false)).toEqual([]);
      expect(await ids(true)).toEqual([[id, true]]);
      // The transcript itself is untouched by an archive.
      expect(readFileSync(file, 'utf8')).toContain('hi there');
      // An unrelated directory's name for the same session finds nothing, and changes nothing (a git worktree of the
      // same repository is not unrelated: see the next test).
      await expect(sdkSessions.action!(id, other, 'unarchive')).rejects.toThrow(/not found/);
      await expect(sdkSessions.action!(id, other, 'delete')).rejects.toThrow(/not found/);
      expect(await ids(true)).toEqual([[id, true]]);
      await sdkSessions.action!(id, cwd, 'unarchive');
      expect(await ids(false)).toEqual([[id, false]]);
      await sdkSessions.action!(id, cwd, 'delete');
      expect(await ids(false)).toEqual([]);
      expect(await ids(true)).toEqual([]);
      expect(existsSync(file)).toBe(false);
    } finally {
      if (prior === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prior;
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("reaches the sessions of every git worktree of the directory's repository, so the gate must be profile-wide", async () => {
    // Probed with the SDK in use: `listSessions`, `archiveSession` and `deleteSession` with the main checkout's `dir`
    // find a session recorded in a sibling worktree. sessionActions.ts therefore never asks "does this project hold
    // it": it refuses a session held by any project (a sibling worktree's project is another project).
    const work = realpathSync(mkdtempSync(join(tmpdir(), 'ac-worktree-')));
    const prior = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(work, 'cfg');
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
    try {
      const repo = join(work, 'repo');
      mkdirSync(repo);
      git(repo, 'init', '-q');
      git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x');
      const wt = join(work, 'repo-wt');
      git(repo, 'worktree', 'add', '-q', wt);
      const id = '1f8fad5b-d9cb-469f-a165-70867728950f';
      const dir = join(work, 'cfg', 'projects', wt.replace(/[^a-zA-Z0-9]/g, '-'));
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `${id}.jsonl`);
      writeFileSync(
        file,
        `{"type":"user","uuid":"1","parentUuid":null,"sessionId":"${id}","cwd":"${wt}","message":{"role":"user","content":"in the worktree"}}\n`,
      );
      expect((await sdkSessions.list(repo, { archived: false })).map((s) => s.id)).toEqual([id]);
      await sdkSessions.action!(id, repo, 'archive');
      expect((await sdkSessions.list(wt, { archived: true })).map((s) => s.id)).toEqual([id]);
      await sdkSessions.action!(id, repo, 'delete');
      expect(existsSync(file)).toBe(false);
    } finally {
      if (prior === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prior;
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('acts through the sessions source, and refuses where the source cannot', async () => {
    const action = vi.fn(async () => undefined);
    const adapter = new ClaudeAdapter({ ...fakeQuery(), sessions: { list: async () => [], history: async () => [], action } as never });
    await adapter.sessionAction('/r', 'id-00000001', 'archive');
    expect(action).toHaveBeenCalledWith('id-00000001', '/r', 'archive');
    const none = new ClaudeAdapter({ ...fakeQuery(), sessions: { list: async () => [], history: async () => [] } as never });
    await expect(none.sessionAction('/r', 'id-00000001', 'delete')).rejects.toThrow(/cannot/);
  });
});
