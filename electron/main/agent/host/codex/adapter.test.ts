/** PROVISIONAL: messages are shaped by the 0.173.0 schema, not recorded transcripts. */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { EARLIER_HISTORY_CODE, REWIND_UNANSWERED, type AgentEvent, type AgentLogEntry } from '@shared/agent/types';
import { emptyAgentView, foldAgentEvent } from '@shared/agent/fold';
import { HISTORY_LIMIT, HISTORY_PAGES, historyRows } from './history';
import { CodexAdapter, codexImageInputs, SHELL_LATE_MS, SHELL_NOT_STARTED, SHELL_START_TIMEOUT_MS, THREAD_IN_USE_MESSAGE, versionAtLeast } from './adapter';
import { getBuffer } from '../../../logger';
import type { StartOptions } from '../adapter';
import { HostSession } from '../session';
import { EventLog } from '../log';

/** Today's start values, sent when nothing else was asked for. */
const CODEX_PINS = { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'workspace-write' } as const;
const SANDBOX_TYPES: Record<string, string> = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' };
import type { CodexTransport } from './rpc';
import { LATE_REVERT_TEXT, TurnOrder, UNANSWERED_REVERT_WAITS } from './rewind';
import { codexKeys, findRejection, repoInfo, trustArgs, trustKeys } from './trust';

const tick = () => new Promise((r) => setTimeout(r, 0));
/** A view over a broker: the attach is the fake app-server a test hands in (no helper process). */
const brokerView = vi.hoisted(() => ({ open: null as null | (() => CodexTransport) }));
vi.mock('./brokerTransport', () => ({ brokerCodexTransport: () => brokerView.open!() }));
type Msg = { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: unknown };

type Projects = Record<string, { trust_level: string }>;

/**
 * Models what codex 0.173.0 was observed to do with trust (temporary
 * CODEX_HOME, no turn): a writable thread/start in a git repository or a
 * directory with a project layer records trust unless the projects table holds
 * a decision under exactly the real cwd, repository top or main repository; a
 * project layer loads only when such a key says trusted.
 */
function fakeCodex(
  opts: {
    user?: Projects;
    layer?: boolean;
    ignoreOverride?: boolean;
    skipLayer?: boolean;
    /** False: the host has no `thread/items/list`. */
    paged?: boolean;
    /** The paged read reports an older page. */
    olderItems?: boolean;
    account?: unknown;
    sandbox?: Record<string, unknown>;
    /** The approval policy the thread reports whatever was asked for. */
    policy?: string;
    /** A write codex makes on thread/start whatever the override says. */
    writesAnyway?: string;
    /** What the thread reports it runs with (reasoning effort, service tier). */
    reported?: { reasoningEffort?: string | null; serviceTier?: string | null };
    /** What codex's configuration names (`config/read`): `model_reasoning_effort`, `service_tier`. */
    config?: Record<string, unknown>;
    /** `thread/resume` answers with this JSON-RPC error instead of a thread. */
    resumeError?: { code: number; message: string };
    /** `thread/items/list` answers with an empty page (a thread with nothing to show yet). */
    pagedEmpty?: boolean;
    /** `thread/items/list` answers with this JSON-RPC error. */
    pagedError?: { code: number; message: string };
    /** `thread/read` answers with this JSON-RPC error. */
    readError?: { code: number; message: string };
    /** The approvals reviewer the thread reports whatever was asked for. */
    reviewer?: string;
    /** A codex older than `auto_review`: any request carrying it is refused while parsing. */
    noAutoReview?: boolean;
    /**
     * The thread keeps goals (`thread/goal/*`), starting with `current`; `refuse` answers every goal method with
     * that -32600 text (as 0.178 does with `features.goals` off). Absent: the fake has no goal methods at all. A set
     * without an objective changes the goal there is (codex refuses it when there is none, as 0.178 does);
     * `ignoreStatus` stands for a codex that drops the `status` field.
     */
    goal?: { current?: Record<string, unknown> | null; refuse?: string; refuseSet?: string; ignoreStatus?: boolean };
    /** `thread/compact/start` answers with this JSON-RPC error. */
    compactError?: { code: number; message: string };
    /** `review/start` answers with this JSON-RPC error. */
    reviewError?: { code: number; message: string };
    /** `thread/shellCommand` answers with this JSON-RPC error. */
    shellError?: { code: number; message: string };
    /**
     * A thread `thread/items/list` pages through by its own cursors (`c:<index>`: the items before it), oldest
     * first; replaces the one-page answer.
     */
    thread?: Array<Record<string, unknown>>;
    /** A page of `thread` that answers with an error, by the cursor asked for ('' the newest page) and its limit. */
    failPage?: (cursor: string, limit: number) => { code: number; message: string } | undefined;
    /** Runs as each request is answered, before its answer (the running thread reporting meanwhile). */
    beforeReply?: (method: string, push: (m: Msg) => void) => void;
    /** More models `model/list` answers with, after the usual ones. */
    extraModels?: Array<Record<string, unknown>>;
    /** The id `thread/fork` answers with (default `F`). */
    forkId?: string;
    /** The directory's threads `thread/list` answers from (filtered by `archived` and `includedThreadIds`). */
    threads?: Array<{ id: string; archived?: boolean }>;
    /** What `mcpServerStatus/list` answers with instead of the one listed server. */
    mcp?: Array<Record<string, unknown>>;
    /** What `mcpServer/oauth/login` answers with (absent: the method is unknown). */
    oauthLogin?: Record<string, unknown>;
    /** `mcpServer/oauth/login` fails with this message. */
    oauthError?: string;
    /** The turn each item of `thread` belongs to (default `t`). */
    turnOf?: (item: Record<string, unknown>) => string;
    /** `thread/revert` answers with this JSON-RPC error. */
    revertError?: { code: number; message: string };
    /**
     * `thread/revert` gets no answer: `silent` never answers, `exit` makes the app-server go away. `applied`: codex did
     * the revert anyway (the turn and every later one leave `thread`, as `turnOf` assigns them).
     */
    revertNoAnswer?: { mode: 'silent' | 'exit'; applied: boolean };
    /** The turn ids `turn/start` answers with, in order (default: always `U`). */
    turnIds?: string[];
  } = {},
) {
  const user: Projects = { ...opts.user };
  const writes: string[] = [];
  let goalNow: Record<string, unknown> | null = opts.goal?.current ?? null;
  const spawns: Array<{ args: string[]; sent: Msg[]; push: (m: Msg) => void }> = [];
  const spawn = (args: string[], cwd: string): CodexTransport => {
    let onLine: (l: string) => void = () => {};
    let exit: (detail: string) => void = () => {};
    const sent: Msg[] = [];
    const push = (m: Msg) => onLine(JSON.stringify(m));
    const override: Projects = {};
    if (args[1] === '-c' && !opts.ignoreOverride) {
      for (const m of args[2]!.matchAll(/("(?:[^"\\]|\\.)*")=\{trust_level="(trusted|untrusted)"\}/g)) {
        override[JSON.parse(m[1]!) as string] = { trust_level: m[2]! };
      }
    }
    const merged = (): Projects => ({ ...user, ...override });
    const decision = () => codexKeys(cwd).map((k) => merged()[k]?.trust_level).find(Boolean);
    const hasLayer = opts.layer ?? existsSync(join(cwd, '.codex'));
    // Echoes the policy and sandbox asked for, unless the test says what codex reports.
    const thread = (p: { approvalPolicy?: string; sandbox?: string; approvalsReviewer?: string } = {}) => ({
      thread: { id: 'T' },
      cwd,
      model: 'm',
      ...(opts.reported ?? {}),
      approvalPolicy: opts.policy ?? p.approvalPolicy ?? 'on-request',
      approvalsReviewer: opts.reviewer ?? p.approvalsReviewer ?? 'user',
      sandbox: opts.sandbox ?? { type: SANDBOX_TYPES[p.sandbox ?? 'workspace-write'], writableRoots: [], networkAccess: false },
    });
    const write = (key: string) => {
      user[key] = { trust_level: 'trusted' };
      writes.push(key);
    };
    const startThread = (p?: unknown) => {
      const { top, real } = repoInfo(cwd);
      if (!decision() && (top !== null || hasLayer)) write(top ?? real);
      if (opts.writesAnyway) write(opts.writesAnyway);
      return thread(p as { approvalPolicy?: string; sandbox?: string });
    };
    const onePage = () => ({
      data: [
        { turnId: 't', item: { type: 'commandExecution', id: 'c1', command: 'ls', cwd: '/x', status: 'inProgress', aggregatedOutput: null, exitCode: null, durationMs: null } },
        { turnId: 't', item: { type: 'agentMessage', id: 'a1', text: 'hi' } },
        { turnId: 't', item: { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'hello there' }] } },
      ],
      nextCursor: opts.olderItems ? 'c' : null,
    });
    const results: Record<string, (p?: unknown) => unknown> = {
      initialize: () => ({}),
      'account/read': () => ({ account: opts.account ?? null, requiresOpenaiAuth: true }),
      'config/read': () => ({
        config: { projects: merged(), mcp_servers: { off: { enabled: false, env: { K: 'SECRET-VALUE' } } }, ...(opts.config ?? {}) },
        layers: [
          ...(hasLayer
            ? [{ name: { type: 'project' }, disabledReason: decision() === 'trusted' && !opts.skipLayer ? null : 'untrusted' }]
            : []),
          { name: { type: 'user' }, disabledReason: null, config: { projects: { ...user } } },
        ],
      }),
      'thread/start': startThread,
      'thread/resume': startThread,
      'thread/fork': (p?: unknown) => ({ ...startThread(p), thread: { id: opts.forkId ?? 'F' } }),
      'thread/read': () => ({
        thread: {
          id: 'OLD',
          turns: [
            {
              items: [
                { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'hello there' }] },
                { type: 'agentMessage', id: 'a1', text: 'hi' },
                { type: 'commandExecution', id: 'c1', command: 'ls', cwd: '/x', status: 'inProgress', aggregatedOutput: null, exitCode: null, durationMs: null },
              ],
            },
          ],
        },
      }),
      // Newest first, one page: `more` is set by a test that wants an older page to exist.
      ...(opts.paged === false
        ? {}
        : {
            'thread/items/list': (p?: unknown) => {
              if (!opts.thread) return onePage();
              const { cursor, limit } = p as { cursor?: string; limit: number };
              const end = cursor ? Number(cursor.slice(2)) : opts.thread.length;
              const start = Math.max(0, end - limit);
              return {
                data: opts.thread.slice(start, end).reverse().map((item) => ({ turnId: opts.turnOf?.(item) ?? 't', item })),
                nextCursor: start > 0 ? `c:${start}` : null,
                backwardsCursor: null,
              };
            },
          }),

      'thread/list': (p?: unknown) => {
        if (!opts.threads) {
          return {
            data: [
              { id: 'T1', preview: 'older', updatedAt: 100, gitInfo: { branch: 'main' } },
              { id: 'T2', preview: 'newer prompt', name: 'Named', updatedAt: 200 },
            ],
          };
        }
        // As codex 0.178 answers (probed): `archived` true lists only archived threads, otherwise only the others.
        const q = p as { archived?: boolean | null; includedThreadIds?: string[] };
        const data = opts.threads
          .filter((t) => (t.archived === true) === (q.archived === true))
          .filter((t) => !q.includedThreadIds || q.includedThreadIds.includes(t.id))
          .map((t) => ({ id: t.id, preview: t.id, updatedAt: 1 }));
        return { data };
      },
      'thread/archive': () => ({}),
      'thread/unarchive': () => ({ thread: { id: 'x' } }),
      'thread/delete': () => ({}),
      'mcpServerStatus/list': () => ({ data: opts.mcp ?? [{ name: 'srv', runtimeStatus: null, pluginId: null }], nextCursor: null }),
      ...(opts.oauthLogin ? { 'mcpServer/oauth/login': () => opts.oauthLogin } : {}),
      'skills/list': () => ({ data: [{ skills: [{ name: 'sk', description: 'd', path: '/s', scope: 'user', enabled: true, pluginId: null }] }] }),
      'hooks/list': () => ({ data: [{ hooks: [{}] }] }),
      'model/list': () => ({
        data: [
          { model: 'gpt-a', displayName: 'GPT A', description: 'fast', hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'l' }, { reasoningEffort: 'high', description: 'h' }], serviceTiers: [{ id: 'priority', name: 'Fast', description: 'p' }] },
          { model: 'gpt-b', displayName: 'GPT B', description: '', hidden: false },
          {
            model: 'gpt-c',
            displayName: 'GPT C',
            description: '',
            hidden: false,
            supportedReasoningEfforts: ['low', 'medium', 'high'].map((e) => ({ reasoningEffort: e, description: e })),
            defaultReasoningEffort: 'medium',
            serviceTiers: [{ id: 'priority', name: 'Fast', description: 'p' }],
            defaultServiceTier: null,
          },
          { model: 'gpt-old', displayName: 'Old', description: '', hidden: true },
          ...(opts.extraModels ?? []),
        ],
        nextCursor: null,
      }),
      'turn/start': () => ({ turn: { id: opts.turnIds?.shift() ?? 'U' } }),
      'turn/interrupt': () => ({}),
      'turn/steer': () => ({ turnId: 'U' }),
      'thread/name/set': () => ({}),
      'thread/compact/start': () => ({}),
      'thread/shellCommand': () => ({}),
      'review/start': () => ({ turn: { id: 'R' }, reviewThreadId: 'T' }),
      // As codex 0.178 answers (probed): the thread with no turns, and the cursors to read it again.
      'thread/revert': () => ({ thread: { id: 'T', turns: [] }, turnsBackwardsCursor: 'x', itemsBackwardsCursor: 'y' }),
      ...(opts.goal
        ? {
            'thread/goal/get': () => ({ goal: goalNow }),
            'thread/goal/set': (p?: unknown) => {
              const { objective, status } = p as { objective?: string; status?: string };
              if (objective === undefined && goalNow) {
                goalNow = { ...goalNow, ...(status && !opts.goal?.ignoreStatus ? { status } : {}), updatedAt: 3 };
                return { goal: goalNow };
              }
              goalNow = { threadId: 'T', objective, status: 'active', tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 };
              return { goal: goalNow };
            },
            'thread/goal/clear': () => {
              const cleared = goalNow !== null;
              goalNow = null;
              return { cleared };
            },
          }
        : {}),
      'account/rateLimits/read': () => ({
        rateLimits: { primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_800_000_000 }, secondary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: null } },
      }),
    };
    spawns.push({ args, sent, push });
    return {
      write: (line) => {
        const m = JSON.parse(line) as Msg;
        sent.push(m);
        if (m.method && m.id !== undefined) queueMicrotask(() => {
          opts.beforeReply?.(m.method!, push);
          if (m.method === 'thread/resume' && opts.resumeError) return push({ id: m.id!, error: opts.resumeError });
          if (m.method === 'thread/items/list') {
            const asked = m.params as { cursor?: string; limit: number };
            const failed = opts.failPage?.(asked.cursor ?? '', asked.limit);
            if (failed) return push({ id: m.id!, error: failed });
          }
          if (m.method === 'thread/items/list' && opts.pagedError) return push({ id: m.id!, error: opts.pagedError });
          if (m.method === 'thread/items/list' && opts.pagedEmpty) return push({ id: m.id!, result: { data: [], nextCursor: null } });
          if (m.method === 'thread/read' && opts.readError) return push({ id: m.id!, error: opts.readError });
          if (m.method === 'thread/compact/start' && opts.compactError) return push({ id: m.id!, error: opts.compactError });
          if (m.method === 'review/start' && opts.reviewError) return push({ id: m.id!, error: opts.reviewError });
          if (m.method === 'thread/shellCommand' && opts.shellError) return push({ id: m.id!, error: opts.shellError });
          if (m.method === 'mcpServer/oauth/login' && opts.oauthError) return push({ id: m.id!, error: { code: -32603, message: opts.oauthError } });
          if (m.method === 'thread/revert' && opts.revertError) return push({ id: m.id!, error: opts.revertError });
          if (m.method === 'thread/revert' && opts.revertNoAnswer) {
            const { mode, applied } = opts.revertNoAnswer;
            const before = (m.params as { beforeTurnId: string }).beforeTurnId;
            if (applied && opts.thread) {
              const at = opts.thread.findIndex((item) => (opts.turnOf?.(item) ?? 't') === before);
              if (at >= 0) opts.thread.splice(at);
            }
            if (mode === 'exit') exit('codex app-server exited (SIGKILL)');
            return;
          }
          if (m.method?.startsWith('thread/goal/') && opts.goal?.refuse) return push({ id: m.id!, error: { code: -32600, message: opts.goal.refuse } });
          if (m.method === 'thread/goal/set' && opts.goal?.refuseSet) return push({ id: m.id!, error: { code: -32600, message: opts.goal.refuseSet } });
          if (m.method === 'thread/goal/set' && opts.goal && (m.params as { objective?: string }).objective === undefined && !goalNow) {
            return push({ id: m.id!, error: { code: -32600, message: 'cannot update goal for thread T: no goal exists' } });
          }
          if (opts.noAutoReview && (m.params as { approvalsReviewer?: string } | undefined)?.approvalsReviewer === 'auto_review') {
            const message = 'Invalid request: unknown variant `auto_review`, expected `user` or `guardian_subagent`';
            return push({ id: m.id!, error: { code: -32600, message } });
          }
          const fn = results[m.method!];
          push(fn ? { id: m.id!, result: fn(m.params) } : { id: m.id!, error: { code: -32601, message: 'method not found' } });
        });
      },
      onLine: (h) => (onLine = h),
      onExit: (h) => (exit = h),
      close: async () => {},
    };
  };
  return { spawns, spawn, writes };
}

async function started(
  opts: Parameters<typeof fakeCodex>[0] = {},
  resume?: string,
  cwd = '/nowhere/r',
  permissions?: StartOptions['permissions'],
) {
  const fake = fakeCodex(opts);
  const events: AgentEvent[] = [];
  const adapter = new CodexAdapter({ spawn: fake.spawn });
  await adapter.start({ cwd, ...(resume ? { resume } : {}), ...(permissions ? { permissions } : {}) }, (e) => events.push(e));
  await tick();
  const session = fake.spawns[1]!;
  const of = <T extends AgentEvent['type']>(t: T) => events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === t);
  const note = (method: string, params: Record<string, unknown>) => session.push({ method, params: { threadId: 'T', ...params } });
  const ask = (id: number, method: string, params: Record<string, unknown> = {}) =>
    session.push({ id, method, params: { threadId: 'T', ...params } });
  const reply = (id: number) => session.sent.find((m) => m.id === id && !m.method);
  const sent = (method: string) => session.sent.filter((m) => m.method === method).map((m) => m.params);
  return { ...fake, adapter, events, of, note, ask, reply, sent, session };
}

describe('CodexAdapter start', () => {
  it('pins approvals and sandbox on start and loads the project by a process override only', async () => {
    const { spawns, sent, of } = await started();
    expect(spawns[0]!.args).toEqual(['app-server']);
    expect(spawns[1]!.args).toEqual(['app-server', ...trustArgs(trustKeys('/nowhere/r'))]);
    expect(sent('thread/start')).toEqual([{ cwd: '/nowhere/r', ...CODEX_PINS }]);
    expect(sent('mcpServerStatus/list')).toEqual([{ threadId: 'T' }]);
    const setup = of('session').at(-1)!.setup;
    expect(setup).toMatchObject({ reviewer: 'user', skills: 1, hooks: 1, notLoaded: ['MCP server off: disabled in your codex config'], network: false });
    expect(setup.mcp).toEqual([{ name: 'off', state: 'disabled' }, { name: 'srv', state: 'listed' }]);
    expect(JSON.stringify(of('session'))).not.toContain('SECRET-VALUE');
  });

  it('sends the same pins on resume', async () => {
    const { sent } = await started({}, 'OLD');
    expect(sent('thread/resume')).toEqual([{ threadId: 'OLD', excludeTurns: true, cwd: '/nowhere/r', ...CODEX_PINS }]);
  });

  // A fork only ever starts over a helper broker (main launches it), so these run as broker views.
  const overBroker = async (opts: Parameters<typeof fakeCodex>[0], start: Partial<StartOptions>) => {
    const fake = fakeCodex(opts);
    brokerView.open = () => fake.spawn(['app-server'], '/nowhere/r');
    const events: AgentEvent[] = [];
    const adapter = new CodexAdapter({ spawn: fake.spawn });
    const broker = { client: {} as never, id: 'b', from: 0, override: null, fresh: true, ...(start.broker ?? {}) };
    const run = adapter.start({ cwd: '/nowhere/r', ...start, broker }, (e) => events.push(e));
    const sent = (m: string) => fake.spawns[0]!.sent.filter((x) => x.method === m).map((x) => x.params);
    return { adapter, events, run, sent };
  };

  it("forks a thread into a new one with the same pins, and shows the new thread's conversation", async () => {
    const t = await overBroker({}, { broker: { fork: 'SRC' } as never });
    await t.run;
    brokerView.open = null;
    expect(t.sent('thread/fork')).toEqual([{ threadId: 'SRC', excludeTurns: true, cwd: '/nowhere/r', ...CODEX_PINS }]);
    expect([t.sent('thread/start'), t.sent('thread/resume')]).toEqual([[], []]);
    expect(t.sent('thread/items/list')).toEqual([{ threadId: 'F', limit: 200, sortDirection: 'desc' }]);
    expect(t.events.filter((e) => e.type === 'user' || e.type === 'item')).toMatchObject([
      { type: 'user', text: 'hello there' },
      { type: 'item', item: { id: 'a1' } },
      { type: 'item', item: { id: 'c1' } },
    ]);
    expect(t.events.filter((e) => e.type === 'session').at(-1)).toMatchObject({ sessionId: 'F' });
    await t.adapter.stop();
  });

  it('refuses a fork codex answered with the source thread, and never forks on a resume', async () => {
    const same = await overBroker({ forkId: 'SRC' }, { broker: { fork: 'SRC' } as never });
    await expect(same.run).rejects.toThrow(/did not fork/);
    await same.adapter.stop();
    const both = await overBroker({}, { resume: 'OLD', broker: { fork: 'SRC', fresh: false } as never });
    await both.run;
    brokerView.open = null;
    expect([both.sent('thread/fork'), both.sent('thread/resume').length]).toEqual([[], 1]);
    await both.adapter.stop();
  });

  it("says in plain words that another process holds the thread, and keeps codex's own text in the log", async () => {
    const original = 'thread OLD already has an active writer';
    const fake = fakeCodex({ resumeError: { code: -32600, message: original } });
    const adapter = new CodexAdapter({ spawn: fake.spawn });
    await expect(adapter.start({ cwd: '/nowhere/r', resume: 'OLD' }, () => {})).rejects.toThrow(THREAD_IN_USE_MESSAGE);
    expect(getBuffer().some((e) => e.level === 'warn' && e.context === 'agent' && e.message.includes(original))).toBe(true);
    await adapter.stop();
    // Any other refusal is shown as codex said it.
    const other = new CodexAdapter({ spawn: fakeCodex({ resumeError: { code: -32600, message: 'no rollout found for thread OLD' } }).spawn });
    await expect(other.start({ cwd: '/nowhere/r', resume: 'OLD' }, () => {})).rejects.toThrow('no rollout found for thread OLD');
    await other.stop();
  });

  it('puts the earlier conversation back in the transcript on resume, with nothing left running', async () => {
    const { sent, events } = await started({}, 'OLD');
    // The newest page only: a whole-thread read is deprecated for paginated threads.
    expect(sent('thread/items/list')).toEqual([{ threadId: 'OLD', limit: 200, sortDirection: 'desc' }]);
    expect(sent('thread/read')).toEqual([]);
    const shown = events.filter((e) => e.type === 'user' || e.type === 'item');
    expect(shown).toMatchObject([
      { type: 'user', text: 'hello there' },
      { type: 'item', item: { id: 'a1', kind: 'message', output: 'hi' } },
      { type: 'item', item: { id: 'c1', kind: 'command', status: 'interrupted' } },
    ]);
    // A fresh session reads no history.
    const fresh = await started();
    expect(fresh.sent('thread/read')).toEqual([]);
  });

  it('says earlier items exist when the paged read has an older page', async () => {
    const { events } = await started({ olderItems: true }, 'OLD');
    expect(events.filter((e) => e.type === 'notice' && e.code === EARLIER_HISTORY_CODE)).toMatchObject([{ text: 'Earlier items are not shown' }]);
    expect((await started({}, 'OLD')).events.some((e) => e.type === 'notice' && e.code === EARLIER_HISTORY_CODE)).toBe(false);
  });

  describe('history paging', () => {
    /** One of the item types that render nothing, in turn. */
    const HIDDEN = [
      { type: 'functionCallOutput' },
      { type: 'plan' },
      { type: 'contextCompaction' },
      { type: 'hookPrompt' },
      { type: 'imageView' },
      { type: 'sleep' },
      { type: 'userMessage', content: [{ type: 'image' }] },
    ];
    /** `n` items, oldest first, of which every `every`-th is a message row (`m<i>`) and the rest render nothing. */
    const threadOf = (n: number, every: number): Array<Record<string, unknown>> =>
      Array.from({ length: n }, (_, i) =>
        i % every === every - 1 ? { type: 'agentMessage', id: `m${i}`, text: `row ${i}` } : { ...HIDDEN[i % HIDDEN.length]!, id: `h${i}` },
      );
    const rowIds = (thread: Array<Record<string, unknown>>): string[] => thread.filter((i) => i.type === 'agentMessage').map((i) => String(i.id));
    /** What the transcript shows once every event is folded: item ids, and the notice where it stands. */
    const transcript = (events: AgentEvent[]): string[] => {
      let view = emptyAgentView('e');
      events.forEach((event, i) => (view = foldAgentEvent(view, { epoch: 'e', seq: i + 1, event })));
      return view.entries.map((e) => (e.type === 'item' ? e.item.id : e.type === 'notice' ? `notice:${e.code}` : e.type));
    };
    const cursors = (sent: (m: string) => unknown[]): string[] =>
      sent('thread/items/list').map((p) => (p as { cursor?: string }).cursor ?? '');

    it('keeps paging back through items that render nothing until about 200 rows are shown', async () => {
      // One row in every 3 items: a single 200-item page would show 66 rows under the notice.
      const thread = threadOf(1500, 3);
      const { events, sent, adapter } = await started({ thread }, 'OLD');
      expect(cursors(sent)).toEqual(['', 'c:1300', 'c:1100']);
      const shown = transcript(events);
      expect(shown[0]).toBe(`notice:${EARLIER_HISTORY_CODE}`);
      expect(shown.slice(1)).toEqual(rowIds(thread.slice(900)));
      expect(shown.length - 1).toBe(200);
      expect(adapter.capabilities().earlierHistory).toBe(true);
    });

    it('stops after a bounded number of pages in a thread of hidden items, with the rest one action away', async () => {
      const thread = threadOf(3000, 100);
      const { events, sent } = await started({ thread }, 'OLD');
      expect(sent('thread/items/list')).toHaveLength(HISTORY_PAGES);
      const shown = transcript(events);
      expect(shown).toEqual([`notice:${EARLIER_HISTORY_CODE}`, ...rowIds(thread.slice(3000 - HISTORY_PAGES * HISTORY_LIMIT))]);
    });

    it('shows no notice when the thread start is reached, even with few rows', async () => {
      const thread = threadOf(500, 50);
      const { events, sent } = await started({ thread }, 'OLD');
      expect(cursors(sent)).toEqual(['', 'c:300', 'c:100']);
      expect(transcript(events)).toEqual(rowIds(thread));
    });

    it('Show earlier items puts the next older rows above the shown ones, in order and without duplicates, until the start', async () => {
      const thread = threadOf(1500, 3);
      const { events, adapter, sent } = await started({ thread }, 'OLD');
      await adapter.earlierHistory();
      expect(cursors(sent).slice(3)).toEqual(['c:900', 'c:700', 'c:500']);
      expect(events.filter((e) => e.type === 'earlier-history')).toMatchObject([{ more: true }]);
      let shown = transcript(events);
      expect(shown).toEqual([`notice:${EARLIER_HISTORY_CODE}`, ...rowIds(thread.slice(300))]);
      await adapter.earlierHistory();
      shown = transcript(events);
      // The start is shown: the notice is gone, and every row of the thread is there once, in order.
      expect(shown).toEqual(rowIds(thread));
      expect(new Set(shown).size).toBe(shown.length);
      await expect(adapter.earlierHistory()).rejects.toThrow('There are no earlier items to show');
    });

    it('a page that overlaps one already read adds nothing twice', async () => {
      // A codex whose page ends where it began: every older page repeats the same items.
      const { events, adapter } = await started({ olderItems: true }, 'OLD');
      await adapter.earlierHistory();
      const shown = transcript(events);
      expect(shown.filter((id) => id === 'a1')).toHaveLength(1);
      expect(events.filter((e) => e.type === 'earlier-history')).toMatchObject([{ rows: [], more: true }]);
    });

    it('a later page that fails on resume keeps what was read, the notice, and reads that page again on request', async () => {
      const thread = threadOf(1500, 3);
      let failing = true;
      const failPage = (cursor: string) => (failing && cursor === 'c:1300' ? { code: -32603, message: 'busy\nsecond line' } : undefined);
      const before = getBuffer().length;
      const { events, adapter, sent, of } = await started({ thread, failPage }, 'OLD');
      expect(transcript(events)).toEqual([`notice:${EARLIER_HISTORY_CODE}`, ...rowIds(thread.slice(1300))]);
      expect(events.some((e) => e.type === 'notice' && e.level === 'warn')).toBe(false);
      expect(getBuffer().slice(before).some((e) => e.level === 'warn' && e.message === 'codex history of OLD: an earlier page was not read: busy')).toBe(true);
      expect(of('session').length).toBeGreaterThan(0);
      // Asking again while it still fails: refused, nothing changes, and the same page is asked for next time.
      await expect(adapter.earlierHistory()).rejects.toThrow('busy');
      expect(events.some((e) => e.type === 'earlier-history')).toBe(false);
      failing = false;
      await adapter.earlierHistory();
      expect(cursors(sent).slice(-4)).toEqual(['c:1300', 'c:1300', 'c:1100', 'c:900']);
      expect(transcript(events)).toEqual([`notice:${EARLIER_HISTORY_CODE}`, ...rowIds(thread.slice(700))]);
    });

    /** The broker's answer to a page that holds item `huge` (one too large for its frame, as inline images make). */
    const oversizeAt = (huge: number, length: number) => (cursor: string, limit: number) => {
      const end = cursor ? Number(cursor.slice(2)) : length;
      return Math.max(0, end - limit) <= huge && huge < end ? { code: -32000, message: 'the response was too large' } : undefined;
    };
    const tooLargeShown = (events: AgentEvent[]) => events.filter((e) => e.type === 'notice' && /too large to read/.test(e.text));

    it('asks again with fewer items for a page too large for the broker, and ends the history at an item too large alone', async () => {
      const thread = threadOf(300, 3);
      const before = getBuffer().length;
      const { events, sent, adapter } = await started({ thread, failPage: oversizeAt(250, 300) }, 'OLD');
      const limits = sent('thread/items/list').map((p) => (p as { limit: number }).limit);
      expect(limits.slice(0, 4)).toEqual([200, 100, 50, 25]);
      expect(limits.at(-1)).toBe(1);
      // Everything newer than the item is shown, under a notice saying why the history starts there; no warning.
      expect(transcript(events)).toEqual(['notice:history', ...rowIds(thread.slice(251))]);
      expect(tooLargeShown(events)).toHaveLength(1);
      expect(events.some((e) => e.type === 'notice' && e.code === EARLIER_HISTORY_CODE)).toBe(false);
      expect(events.some((e) => e.type === 'notice' && e.level === 'warn')).toBe(false);
      expect(getBuffer().slice(before).some((e) => e.message === 'codex history of OLD: an item is too large to read; the history shown ends there')).toBe(true);
      await expect(adapter.earlierHistory()).rejects.toThrow('There are no earlier items to show');
    });

    it('the newest item too large alone: the resume shows the notice, not a failure', async () => {
      const thread = threadOf(30, 3);
      const { events } = await started({ thread, failPage: oversizeAt(29, 30) }, 'OLD');
      expect(transcript(events)).toEqual(['notice:history']);
      expect(tooLargeShown(events)).toHaveLength(1);
    });

    it('Show earlier items pages past a large page and stops at an item too large alone instead of failing each time', async () => {
      const thread = threadOf(1500, 3);
      const { events, adapter } = await started({ thread, failPage: oversizeAt(700, 1500) }, 'OLD');
      await adapter.earlierHistory();
      expect(events.filter((e) => e.type === 'earlier-history').at(-1)).toMatchObject({ more: true });
      await adapter.earlierHistory();
      expect(events.filter((e) => e.type === 'earlier-history').at(-1)).toMatchObject({ more: false });
      expect(tooLargeShown(events)).toHaveLength(1);
      const shown = transcript(events).filter((id) => !id.startsWith('notice'));
      expect(shown).toEqual(rowIds(thread.slice(701)));
      await expect(adapter.earlierHistory()).rejects.toThrow('There are no earlier items to show');
    });

    it('reads one page at a time for requests that come while a read runs', async () => {
      const thread = threadOf(1500, 3);
      const { adapter, sent } = await started({ thread }, 'OLD');
      await Promise.all([adapter.earlierHistory(), adapter.earlierHistory()]);
      expect(cursors(sent).slice(3)).toEqual(['c:900', 'c:700', 'c:500']);
    });

    it('publishes what the running thread reports during the read after the history it follows', async () => {
      const thread = threadOf(30, 3);
      let pushed = false;
      const beforeReply = (method: string, push: (m: Msg) => void) => {
        if (method !== 'thread/items/list' || pushed) return;
        pushed = true;
        push({ method: 'item/started', params: { threadId: 'T', turnId: 'U', item: { type: 'agentMessage', id: 'live', text: '' } } });
      };
      const { events } = await started({ thread, beforeReply }, 'OLD');
      expect(transcript(events)).toEqual([...rowIds(thread), 'live']);
    });

    // A view attaching again to an app-server that streams: the thread reports before `thread/resume` answers.
    for (const during of ['initialize', 'config/read', 'thread/resume']) {
      it(`publishes what the running thread reports during ${during} after the history`, async () => {
        const thread = threadOf(30, 3);
        let n = 0;
        const beforeReply = (method: string, push: (m: Msg) => void) => {
          if (method !== during) return;
          n += 1;
          push({ method: 'item/started', params: { threadId: 'T', turnId: 'U', item: { type: 'agentMessage', id: `live${n}`, text: '' } } });
        };
        const { events } = await started({ thread, beforeReply }, 'OLD');
        const shown = transcript(events);
        const live = shown.filter((id) => id.startsWith('live'));
        expect(live.length).toBeGreaterThan(0);
        expect(shown.slice(0, rowIds(thread).length)).toEqual(rowIds(thread));
      });
    }

    it('a resume that fails still publishes what it held', async () => {
      const beforeReply = (method: string, push: (m: Msg) => void) => {
        if (method !== 'thread/resume') return;
        push({ method: 'item/started', params: { threadId: 'T', turnId: 'U', item: { type: 'agentMessage', id: 'live', text: '' } } });
      };
      const fake = fakeCodex({ beforeReply, resumeError: { code: -32600, message: 'no rollout found for thread OLD' } });
      const events: AgentEvent[] = [];
      const adapter = new CodexAdapter({ spawn: fake.spawn });
      await expect(adapter.start({ cwd: '/nowhere/r', resume: 'OLD' }, (e) => events.push(e))).rejects.toThrow('no rollout found');
      expect(events).toMatchObject([{ type: 'item', item: { id: 'live' } }]);
      // Released: what comes later is published at once.
      fake.spawns[1]!.push({ method: 'item/started', params: { threadId: 'T', turnId: 'U', item: { type: 'agentMessage', id: 'later', text: '' } } });
      await tick();
      expect(events.map((e) => (e.type === 'item' ? e.item.id : e.type))).toEqual(['live', 'later']);
      await adapter.stop();
    });

    it('never puts back an item the running thread already reported, a user message neither', async () => {
      const thread = threadOf(1500, 3);
      thread[450] = { type: 'userMessage', id: 'u450', content: [{ type: 'text', text: 'again' }] };
      const { events, adapter, note } = await started({ thread }, 'OLD');
      // The running thread reports items a later page also holds (a cursor gone stale under it).
      note('item/started', { turnId: 'U', item: { type: 'userMessage', id: 'u450', content: [{ type: 'text', text: 'again' }] } });
      note('item/completed', { turnId: 'U', item: { type: 'agentMessage', id: 'm899', text: 'now' } });
      await tick();
      await adapter.earlierHistory();
      const earlier = events.filter((e) => e.type === 'earlier-history').flatMap((e) => e.rows);
      expect(earlier.some((r) => r.type === 'user')).toBe(false);
      expect(earlier.some((r) => r.type === 'item' && r.item.id === 'm899')).toBe(false);
      expect(earlier.length).toBeGreaterThan(0);
    });

    it('offers no earlier read when the host has no paged read', async () => {
      const { adapter } = await started({ paged: false }, 'OLD');
      expect(adapter.capabilities().earlierHistory).toBe(false);
      await expect(adapter.earlierHistory()).rejects.toThrow('There are no earlier items to show');
    });
  });

  it('says why the earlier conversation is not shown when neither read works, and logs both', async () => {
    const before = getBuffer().length;
    const { events, of } = await started({ paged: false, readError: { code: -32603, message: 'rollout\u0007 unreadable\nsecond line' } }, 'OLD');
    expect(events.filter((e) => e.type === 'notice' && e.code === 'history')).toEqual([
      { type: 'notice', level: 'warn', code: 'history', text: 'The earlier conversation could not be read: rollout unreadable' },
    ]);
    const logged = getBuffer().slice(before).filter((e) => e.context === 'agent').map((e) => e.message);
    expect(logged.some((m) => m.startsWith('codex paged history read of OLD failed: method not found'))).toBe(true);
    expect(logged.some((m) => m === 'codex history of session OLD not replayed: Error: rollout unreadable')).toBe(true);
    // The session still resumed.
    expect(of('session').length).toBeGreaterThan(0);
  });

  it('shows nothing and reads no whole thread when the paged read answers with an empty page', async () => {
    const { sent, events } = await started({ pagedEmpty: true }, 'OLD');
    expect(sent('thread/read')).toEqual([]);
    expect(events.some((e) => e.type === 'notice' && e.code === 'history')).toBe(false);
  });

  it('reports a refused paged read as it is, without the whole-thread read that codex refuses for paginated threads', async () => {
    const { sent, events } = await started({ pagedError: { code: -32600, message: 'thread OLD has no rollout' }, readError: { code: -32600, message: 'Full-history hydration is deprecated for paginated threads' } }, 'OLD');
    expect(sent('thread/read')).toEqual([]);
    expect(events.filter((e) => e.type === 'notice' && e.code === 'history')).toEqual([
      { type: 'notice', level: 'warn', code: 'history', text: 'The earlier conversation could not be read: thread OLD has no rollout' },
    ]);
  });

  it('reads the whole thread when the host has no paged read', async () => {
    const { sent, events } = await started({ paged: false }, 'OLD');
    expect(sent('thread/read')).toEqual([{ threadId: 'OLD', includeTurns: true }]);
    expect(events.filter((e) => e.type === 'user')).toMatchObject([{ text: 'hello there' }]);
  });

  it('lists prior sessions for a directory, newest first, without starting a thread', async () => {
    const fake = fakeCodex();
    const adapter = new CodexAdapter({ spawn: fake.spawn });
    const found = await adapter.listSessions('/nowhere/r');
    expect(found).toEqual([
      { id: 'T2', title: 'Named', updatedAt: 200_000 },
      { id: 'T1', title: 'older', updatedAt: 100_000, branch: 'main' },
    ]);
    const methods = fake.spawns.flatMap((s) => s.sent.map((m) => m.method));
    expect(methods).toEqual(['initialize', 'initialized', 'thread/list']);
    expect(fake.spawns[0]!.sent.find((m) => m.method === 'thread/list')!.params).toMatchObject({ cwd: '/nowhere/r' });
  });

  it('lists the archived threads apart, marked archived', async () => {
    const fake = fakeCodex({ threads: [{ id: 'T1' }, { id: 'T9', archived: true }] });
    const adapter = new CodexAdapter({ spawn: fake.spawn });
    expect((await adapter.listSessions('/nowhere/r')).map((s) => [s.id, s.archived])).toEqual([['T1', undefined]]);
    expect(await adapter.listSessions('/nowhere/r', { archived: true })).toEqual([{ id: 'T9', title: 'T9', updatedAt: 1000, archived: true }]);
    expect(fake.spawns[1]!.sent.find((m) => m.method === 'thread/list')!.params).toMatchObject({ cwd: '/nowhere/r', archived: true });
  });

  it('archives, unarchives and deletes a thread only after finding it among the directory\'s, in the state the list showed', async () => {
    const fake = fakeCodex({ threads: [{ id: 'T1' }, { id: 'T9', archived: true }] });
    const adapter = new CodexAdapter({ spawn: fake.spawn });
    const methodsOf = (i: number) => fake.spawns[i]!.sent.map((m) => m.method);
    await adapter.sessionAction('/nowhere/r', 'T1', 'archive', true); // archive looks among the listed whatever it is told
    await adapter.sessionAction('/nowhere/r', 'T9', 'unarchive', false);
    await adapter.sessionAction('/nowhere/r', 'T9', 'delete', true);
    expect([0, 1, 2].map(methodsOf)).toEqual([
      ['initialize', 'initialized', 'thread/list', 'thread/archive'],
      ['initialize', 'initialized', 'thread/list', 'thread/unarchive'],
      ['initialize', 'initialized', 'thread/list', 'thread/delete'],
    ]);
    expect(fake.spawns[2]!.sent.find((m) => m.method === 'thread/list')!.params).toMatchObject({
      cwd: '/nowhere/r',
      includedThreadIds: ['T9'],
      archived: true,
    });
    expect(fake.spawns[2]!.sent.find((m) => m.method === 'thread/delete')!.params).toEqual({ threadId: 'T9' });
    // A thread this directory does not list in that state (another directory's, or changed meanwhile) is left alone.
    await expect(adapter.sessionAction('/nowhere/r', 'T9', 'delete', false)).rejects.toThrow(/No Codex session T9 in this directory/);
    await expect(adapter.sessionAction('/nowhere/r', 'T1', 'unarchive', false)).rejects.toThrow(/No archived Codex session T1/);
    await expect(adapter.sessionAction('/nowhere/r', 'OTHER', 'archive', false)).rejects.toThrow(/No Codex session/);
    expect(fake.spawns.slice(3).flatMap((x) => x.sent.map((m) => m.method)).filter((m) => /archive|delete/.test(m ?? ''))).toEqual([]);
    // Never a thread start or resume, so nothing can be recorded as trusted.
    expect(fake.spawns.flatMap((x) => x.sent.map((m) => m.method))).not.toContain('thread/start');
    expect(fake.writes).toEqual([]);
  });

  it('starts and lists a layer codex still skips, without writing trust', async () => {
    const { of, writes } = await started({ layer: true, skipLayer: true });
    expect(of('session').at(-1)!.setup.notLoaded).toEqual([
      'project config not loaded (skipped by codex: 1 layer)',
      'MCP server off: disabled in your codex config',
    ]);
    expect(writes).toEqual([]);
  });

  it('starts no thread when codex did not take the override, even with no project layer', async () => {
    const fake = fakeCodex({ ignoreOverride: true });
    const adapter = new CodexAdapter({ spawn: fake.spawn });
    await expect(adapter.start({ cwd: '/nowhere/r' }, () => {})).rejects.toThrow(/trust override/);
    expect(fake.spawns[1]!.sent.map((m) => m.method)).not.toContain('thread/start');
    expect(fake.writes).toEqual([]);
  });

  it('reports a change to the user projects table after the start', async () => {
    const { of } = await started({ writesAnyway: '/elsewhere' });
    expect(of('notice').find((n) => n.code === 'trust-written')!.text).toContain('/elsewhere');
    expect((await started()).of('notice')).toEqual([]);
  });

  it('shows the writable roots and network access the thread reports', async () => {
    const { of, sent } = await started({
      sandbox: { type: 'workspaceWrite', writableRoots: ['/Users'], networkAccess: true, excludeSlashTmp: true },
    });
    expect(of('session').at(-1)!.setup).toMatchObject({
      writableRoots: ['/nowhere/r', '/Users', '$TMPDIR'],
      network: true,
    });
    expect(sent('thread/start')).toEqual([{ cwd: '/nowhere/r', ...CODEX_PINS }]);
  });

  it('reports why codex is unavailable', async () => {
    const probe = (version: () => Promise<string>, account?: unknown) =>
      new CodexAdapter({ spawn: fakeCodex({ account }).spawn, version }).probe();
    expect(await probe(async () => Promise.reject(new Error('ENOENT')))).toMatchObject({ available: false, reason: /not found/ as never });
    expect((await probe(async () => '0.1.0')).available).toBe(false);
    expect((await probe(async () => '0.173.0')).reason).toMatch(/signed out/);
    expect((await probe(async () => '0.174.0', { type: 'chatgpt' })).available).toBe(true);
    expect(versionAtLeast('1.0.0', '0.173.0')).toBe(true);
  });
});

describe('CodexAdapter models', () => {
  it('lists the visible models and sends the chosen one with later turns only', async () => {
    const { adapter, of, sent } = await started();
    expect(of('models').at(-1)!.models.map((m) => m.id)).toEqual(expect.arrayContaining(['gpt-a', 'gpt-b']));
    expect(of('models').at(-1)!.models.map((m) => m.id)).not.toContain('gpt-old');
    adapter.send('first');
    await tick();
    expect(sent('turn/start')[0]).not.toHaveProperty('model');
    await adapter.setModel('gpt-b');
    expect(of('models').at(-1)!.current).toBe('gpt-b');
    expect(of('session').at(-1)!.setup.model).toBe('gpt-b');
    adapter.send('second');
    await tick();
    expect(sent('turn/start')[1]).toMatchObject({ model: 'gpt-b' });
    await expect(adapter.setModel('gpt-old')).rejects.toThrow(/not on offer/);
  });
});

describe('CodexAdapter rename', () => {
  it('names the thread, and lists /rename as a command', async () => {
    const { adapter, sent, of } = await started();
    await adapter.rename('fix login');
    expect(sent('thread/name/set')).toEqual([{ threadId: 'T', name: 'fix login' }]);
    expect(of('commands').at(-1)!.commands[0]).toMatchObject({ name: 'rename', argumentHint: '<name>', source: 'builtin' });
  });
});

describe('CodexAdapter settings', () => {
  it('offers effort and speed of the model and sends the choices with later turns', async () => {
    const { adapter, of: ofAll, sent } = await started();
    // The permission pickers are tested on their own.
    const of = (t: 'settings') => ofAll(t).map((e) => ({ ...e, settings: e.settings.filter((st) => st.id === 'effort' || st.id === 'speed') }));
    await adapter.setModel('gpt-a');
    const settings = of('settings').at(-1)!.settings;
    expect(settings.map((s) => s.id)).toEqual(['effort', 'speed']);
    // No "Default": standard speed is a tier of its own.
    expect(settings[1]!.choices.map((c) => c.label)).toEqual(['Standard', 'Fast']);
    await adapter.setSetting('effort', 'high');
    await adapter.setSetting('speed', 'priority');
    adapter.send('go');
    await tick();
    expect(sent('turn/start')[0]).toMatchObject({ model: 'gpt-a', effort: 'high', serviceTier: 'priority' });
    await expect(adapter.setSetting('effort', 'default')).rejects.toThrow(/not on offer/);
    await expect(adapter.setSetting('effort', 'turbo')).rejects.toThrow(/not on offer/);
    await adapter.setModel('gpt-b');
    expect(of('settings').at(-1)!.settings).toEqual([]);
  });

  it('does not control MCP servers', async () => {
    const { adapter } = await started();
    expect(adapter.capabilities().mcpControl).toBe(false);
    await expect(adapter.mcpAction()).rejects.toThrow(/cannot change MCP/);
  });
});

describe('CodexAdapter effort and speed in use', () => {
  const setting = (t: Awaited<ReturnType<typeof started>>, id: string) => t.of('settings').at(-1)!.settings.find((x) => x.id === id)!;
  const labels = (t: Awaited<ReturnType<typeof started>>, id: string) => setting(t, id).choices.map((c) => c.label);
  const sendOne = async (t: Awaited<ReturnType<typeof started>>) => {
    t.adapter.send('go');
    await tick();
    return t.sent('turn/start').at(-1)!;
  };

  it('never offers or shows a Default: the level the thread reports is selected, on start and on resume', async () => {
    for (const resume of [undefined, 'OLD']) {
      const t = await started({ reported: { reasoningEffort: 'high', serviceTier: 'priority' } }, resume);
      await t.adapter.setModel('gpt-c');
      expect(setting(t, 'effort')).toMatchObject({ current: 'high' });
      expect(labels(t, 'effort')).toEqual(['low', 'medium', 'high']);
      // The tier is named as the model offers it.
      expect(setting(t, 'speed')).toMatchObject({ current: 'priority' });
      expect(labels(t, 'speed')).toEqual(['Standard', 'Fast']);
      expect(JSON.stringify(t.of('settings'))).not.toMatch(/Default/);
      // What runs is what is shown: nothing is sent for it.
      expect(await sendOne(t)).not.toHaveProperty('effort');
      expect(await sendOne(t)).not.toHaveProperty('serviceTier');
    }
  });

  it('selects the configured level and makes the thread run it when the thread runs another', async () => {
    const t = await started({ reported: { reasoningEffort: 'low', serviceTier: null }, config: { model_reasoning_effort: 'high', service_tier: 'fast' } });
    await t.adapter.setModel('gpt-c');
    // config.toml's `service_tier = "fast"` names the tier codex lists as `priority` ("Fast").
    expect(setting(t, 'effort')).toMatchObject({ current: 'high', choices: expect.arrayContaining([expect.objectContaining({ id: 'high', label: 'high (applied: low)' })]) });
    expect(setting(t, 'speed')).toMatchObject({ current: 'priority', choices: expect.arrayContaining([expect.objectContaining({ id: 'priority', label: 'Fast (applied: Standard)' })]) });
    expect(await sendOne(t)).toMatchObject({ effort: 'high', serviceTier: 'priority' });
    // Accepted: the thread runs them now, so the labels are plain and nothing is sent again.
    expect(labels(t, 'effort')).toEqual(['low', 'medium', 'high']);
    expect(labels(t, 'speed')).toEqual(['Standard', 'Fast']);
    const again = await sendOne(t);
    expect(again).not.toHaveProperty('effort');
    expect(again).not.toHaveProperty('serviceTier');
  });

  it('follows thread/settings/updated', async () => {
    const t = await started({ reported: { reasoningEffort: 'medium' } });
    await t.adapter.setModel('gpt-c');
    t.note('thread/settings/updated', settings('T', { effort: 'high', serviceTier: 'priority' }));
    expect(setting(t, 'effort').current).toBe('high');
    expect(setting(t, 'speed').current).toBe('priority');
  });

  it('a null or missing report is the model default; with nothing at all a labelled guess, never Default', async () => {
    for (const reported of [{}, { reasoningEffort: null, serviceTier: null }, { reasoningEffort: 7 as unknown as string }]) {
      const t = await started({ reported });
      await t.adapter.setModel('gpt-c');
      expect(setting(t, 'effort')).toMatchObject({ current: 'medium' });
      expect(labels(t, 'effort')).toEqual(['low', 'medium', 'high']);
      expect(setting(t, 'speed')).toMatchObject({ current: 'default' });
      expect(labels(t, 'speed')[0]).toBe('Standard');
      // A model that does not declare its default and a thread that never said: a guess, labelled as one.
      await t.adapter.setModel('gpt-a');
      expect(setting(t, 'effort')).toMatchObject({ current: 'low', choices: [{ id: 'low', label: 'low (not reported)' }, { id: 'high', label: 'high' }] });
    }
  });

  it('a level the model does not list is named as the one in use, with no choice checked', async () => {
    const t = await started({ reported: { reasoningEffort: 'medium' } });
    await t.adapter.setModel('gpt-a');
    expect(setting(t, 'effort')).toMatchObject({ current: 'medium', choices: [{ id: 'low', label: 'low' }, { id: 'high', label: 'high' }] });
  });

  const CONFIGURED = { model_reasoning_effort: 'high', service_tier: 'fast' };

  it('a resumed thread keeps the level it recorded: the configuration is neither shown over it nor sent', async () => {
    for (const reasoningEffort of ['low', 'xhigh']) {
      const t = await started({ reported: { reasoningEffort, serviceTier: null }, config: CONFIGURED }, 'OLD');
      await t.adapter.setModel('gpt-c');
      // `xhigh` is not one gpt-c lists: still named, with no "(applied: …)" and never the configured `high`.
      expect(setting(t, 'effort')).toMatchObject({ current: reasoningEffort });
      expect(labels(t, 'effort')).toEqual(['low', 'medium', 'high']);
      expect(setting(t, 'speed')).toMatchObject({ current: 'default' });
      expect(labels(t, 'speed')).toEqual(['Standard', 'Fast']);
      const turn = await sendOne(t);
      expect(turn).not.toHaveProperty('effort');
      expect(turn).not.toHaveProperty('serviceTier');
    }
  });

  it('a view reattached to a running app-server never sends the configured level over what the thread runs', async () => {
    const fake = fakeCodex({ reported: { reasoningEffort: 'low', serviceTier: null }, config: CONFIGURED });
    brokerView.open = () => fake.spawn(['app-server'], '/nowhere/r');
    const events: AgentEvent[] = [];
    const adapter = new CodexAdapter({ spawn: fake.spawn });
    const broker = { client: {} as never, id: 'b', from: 0, override: null, fresh: false };
    await adapter.start({ cwd: '/nowhere/r', broker }, (e) => events.push(e));
    await tick();
    await adapter.setModel('gpt-c');
    const last = events.filter((e): e is Extract<AgentEvent, { type: 'settings' }> => e.type === 'settings').at(-1)!.settings;
    expect(last.find((x) => x.id === 'effort')).toMatchObject({ current: 'low' });
    expect(last.find((x) => x.id === 'speed')).toMatchObject({ current: 'default' });
    adapter.send('go');
    await tick();
    const turn = fake.spawns[0]!.sent.filter((m) => m.method === 'turn/start').at(-1)!.params;
    expect(turn).not.toHaveProperty('effort');
    expect(turn).not.toHaveProperty('serviceTier');
    await adapter.stop();
    brokerView.open = null;
  });

  it('a fork keeps the level its source thread recorded: the configured one is not sent over it', async () => {
    const fake = fakeCodex({ reported: { reasoningEffort: 'low', serviceTier: null }, config: CONFIGURED });
    brokerView.open = () => fake.spawn(['app-server'], '/nowhere/r');
    const events: AgentEvent[] = [];
    const adapter = new CodexAdapter({ spawn: fake.spawn });
    await adapter.start({ cwd: '/nowhere/r', broker: { client: {} as never, id: 'b', from: 0, override: null, fresh: true, fork: 'SRC' } }, (e) => events.push(e));
    await tick();
    await adapter.setModel('gpt-c');
    const last = events.filter((e): e is Extract<AgentEvent, { type: 'settings' }> => e.type === 'settings').at(-1)!.settings;
    expect(last.find((x) => x.id === 'effort')).toMatchObject({ current: 'low' });
    adapter.send('go');
    await tick();
    expect(fake.spawns[0]!.sent.filter((m) => m.method === 'turn/start').at(-1)!.params).not.toHaveProperty('effort');
    await adapter.stop();
    brokerView.open = null;
  });

  it('a chosen level wins and is sent; Standard is sent only to leave another tier', async () => {
    const t = await started({ reported: { reasoningEffort: 'medium', serviceTier: 'priority' }, config: { model_reasoning_effort: 'low' } });
    await t.adapter.setModel('gpt-c');
    await t.adapter.setSetting('effort', 'high');
    await t.adapter.setSetting('speed', 'default');
    expect(setting(t, 'effort').current).toBe('high');
    expect(setting(t, 'speed')).toMatchObject({ current: 'default' });
    expect(await sendOne(t)).toMatchObject({ effort: 'high', serviceTier: 'default' });
    expect(await sendOne(t)).not.toHaveProperty('serviceTier');
  });
});

describe('CodexAdapter turns and requests', () => {
  it('runs a turn with items, deltas, a nested child thread and usage', async () => {
    const { adapter, note, of, sent } = await started();
    adapter.send('/sk do it');
    await tick();
    expect((sent('turn/start')[0] as { input: unknown }).input).toEqual([
      { type: 'skill', name: 'sk', path: '/s' },
      { type: 'text', text: 'do it', text_elements: [] },
    ]);
    note('turn/started', { turn: { id: 'U' } });
    note('item/started', { item: { id: 'a', type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'inProgress', receiverThreadIds: ['C'], prompt: null, model: null } });
    note('item/completed', { threadId: 'C', item: { id: 'cmd', type: 'commandExecution', command: 'ls', cwd: '/r', status: 'completed', aggregatedOutput: 'x', exitCode: 0, durationMs: 1 } });
    note('turn/completed', { threadId: 'C', turn: { id: 'child', status: 'completed' } });
    note('item/agentMessage/delta', { itemId: 'm', delta: 'Hi' });
    note('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 10, cachedInputTokens: 4, outputTokens: 2, reasoningOutputTokens: 1, totalTokens: 12 }, last: { totalTokens: 12 }, modelContextWindow: 100 } });
    note('turn/completed', { turn: { id: 'U', status: 'completed' } });
    expect(of('turn')).toEqual([
      { type: 'turn', phase: 'started', turnId: 'U' },
      { type: 'turn', phase: 'ended', turnId: 'U', outcome: 'ok' },
    ]);
    expect(of('item').find((e) => e.item.id === 'cmd')!.item).toMatchObject({ parentId: 'a', kind: 'command', meta: { exitCode: 0 } });
    // The subagent's item ends with its thread's turn, not with the spawn call.
    expect(of('item').at(-1)!.item).toMatchObject({ id: 'a', kind: 'subagent', status: 'completed' });
    expect(of('delta')).toEqual([{ type: 'delta', itemId: 'm', channel: 'text', text: 'Hi' }]);
    expect(of('usage')[0]).toMatchObject({ input: 6, cachedInput: 4, contextUsed: 12, contextWindow: 100 });
  });

  it('keeps a spawned subagent running after its spawn call returned, until its thread ends', async () => {
    const { adapter, note, of } = await started();
    adapter.send('go');
    await tick();
    note('turn/started', { turn: { id: 'U' } });
    const spawn = (status: string, agentsStates?: unknown) => ({
      item: { id: 'a', type: 'collabAgentToolCall', tool: 'spawnAgent', status, receiverThreadIds: ['C'], prompt: '\nFind the bug\nin the parser', model: 'gpt-x', ...(agentsStates ? { agentsStates } : {}) },
    });
    const state = (id: string) => of('item').filter((e) => e.item.id === id).at(-1)!.item;
    note('item/started', spawn('inProgress'));
    expect(state('a')).toMatchObject({ kind: 'subagent', title: 'Find the bug', status: 'running', meta: { model: 'gpt-x' } });
    note('item/completed', spawn('completed', { C: { status: 'pendingInit', message: null } }));
    expect(state('a').status).toBe('running');
    note('turn/started', { threadId: 'C', turn: { id: 'child' } });
    note('item/completed', { threadId: 'C', item: { id: 'cmd', type: 'commandExecution', command: 'ls', cwd: '/r', status: 'completed', aggregatedOutput: 'x', exitCode: 0, durationMs: 1 } });
    expect(state('cmd')).toMatchObject({ parentId: 'a' });
    // Waiting for it is a step of the caller, not another subagent.
    note('item/started', { item: { id: 'w', type: 'collabAgentToolCall', tool: 'wait', status: 'inProgress', receiverThreadIds: ['C'], prompt: null, model: null, agentsStates: { C: { status: 'running', message: null } } } });
    expect(state('w')).toMatchObject({ kind: 'tool', title: 'Agent: wait' });
    expect(state('a').status).toBe('running');
    note('turn/completed', { threadId: 'C', turn: { id: 'child', status: 'completed' } });
    expect(state('a').status).toBe('completed');
    // A follow-up turn of the same agent runs it again; a wait that reports its failure ends it.
    note('turn/started', { threadId: 'C', turn: { id: 'child2' } });
    expect(state('a').status).toBe('running');
    note('item/completed', { item: { id: 'w', type: 'collabAgentToolCall', tool: 'wait', status: 'completed', receiverThreadIds: ['C'], prompt: null, model: null, agentsStates: { C: { status: 'errored', message: 'x' } } } });
    expect(state('a').status).toBe('failed');
    expect(of('item').filter((e) => e.item.kind === 'subagent').every((e) => e.item.id === 'a')).toBe(true);
  });

  it('completes a spawn whose agent is not reported as working, and folds activity records into one subagent', async () => {
    const { adapter, note, of } = await started();
    adapter.send('go');
    await tick();
    note('turn/started', { turn: { id: 'U' } });
    const state = (id: string) => of('item').filter((e) => e.item.id === id).at(-1)!.item;
    note('item/completed', { item: { id: 'a', type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'completed', receiverThreadIds: ['C'], prompt: null, model: null } });
    expect(state('a')).toMatchObject({ kind: 'subagent', title: 'Agent: spawnAgent', status: 'completed' });
    const activity = (id: string, kind: string) => ({ item: { id, type: 'subAgentActivity', kind, agentThreadId: 'D', agentPath: '/root/scout' } });
    note('item/completed', activity('s1', 'started'));
    expect(state('s1')).toMatchObject({ kind: 'subagent', title: 'Agent /root/scout', status: 'running' });
    note('item/completed', activity('s2', 'interacted'));
    note('item/completed', activity('s3', 'completed'));
    expect(state('s1').status).toBe('completed');
    expect(of('item').some((e) => e.item.id === 's2' || e.item.id === 's3')).toBe(false);
  });

  it('publishes the plan windows after start and again when the account reports a change', async () => {
    const { of, note, adapter } = await started();
    expect(of('limits')).toEqual([{ type: 'limits', fiveHour: { used: 25, resetsAt: 1_800_000_000 }, sevenDay: { used: 60 } }]);
    note('account/rateLimits/updated', { rateLimits: { primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_800_000_000 }, secondary: { usedPercent: 60, windowDurationMins: 10080 } } });
    expect(of('limits')).toHaveLength(1);
    note('account/rateLimits/updated', { rateLimits: { primary: { usedPercent: 31, windowDurationMins: 300, resetsAt: 1_800_000_000 }, secondary: { usedPercent: 60, windowDurationMins: 10080 } } });
    expect(of('limits').at(-1)).toEqual({ type: 'limits', fiveHour: { used: 31, resetsAt: 1_800_000_000 }, sevenDay: { used: 60 } });
    expect(adapter.capabilities().usage.rateLimits).toBe(true);
  });

  it('answers command, file and permission approvals with the chosen decision only', async () => {
    const { adapter, ask, reply, of, note } = await started();
    ask(11, 'item/commandExecution/requestApproval', { itemId: 'i', command: 'rm x', proposedExecpolicyAmendment: ['rm'] });
    const command = of('approval')[0]!;
    expect(command.choices.map((c) => c.id)).toEqual(['accept', 'acceptForSession', 'decline', 'cancel']);
    expect(reply(11)).toBeUndefined();
    adapter.approve(command.requestId, 'acceptForSession');
    expect(reply(11)!.result).toEqual({ decision: 'acceptForSession' });

    note('item/started', { item: { id: 'f', type: 'fileChange', status: 'inProgress', changes: [{ path: '/r/a', diff: '+TAIL' }] } });
    ask(12, 'item/fileChange/requestApproval', { itemId: 'f' });
    expect(of('approval')[1]!.detail).toContain('+TAIL');
    adapter.approve(of('approval')[1]!.requestId, 'cancel');
    expect(reply(12)!.result).toEqual({ decision: 'cancel' });

    ask(13, 'item/permissions/requestApproval', { itemId: 'p', cwd: '/r', permissions: { network: { enabled: true }, fileSystem: null } });
    adapter.approve(of('approval')[2]!.requestId, 'session');
    expect(reply(13)!.result).toEqual({ permissions: { network: { enabled: true } }, scope: 'session' });
  });

  it('maps an MCP tool approval to accept or decline, never a persist option', async () => {
    const { adapter, ask, reply, of } = await started();
    ask(21, 'mcpServer/elicitation/request', { serverName: 's', message: 'Call?', mode: 'form', _meta: { codex_approval_kind: 'mcp_tool_call', persist: ['always'] } });
    const request = of('approval')[0]!;
    expect(request.choices.map((c) => c.id)).toEqual(['accept', 'decline']);
    expect(request.detail).not.toContain('always');
    adapter.approve(request.requestId, 'accept');
    expect(reply(21)!.result).toEqual({ action: 'accept', content: {}, _meta: null });
  });

  it('answers a question in the codex shape and forwards secret and non-blocking flags', async () => {
    const { adapter, ask, reply, of } = await started();
    ask(31, 'item/tool/requestUserInput', { itemId: 'q', isBlocking: false, questions: [{ id: 'k', header: 'H', question: 'Q?', isOther: true, isSecret: true, options: null }] });
    const q = of('question')[0]!;
    expect(q).toMatchObject({ blocking: false, questions: [{ id: 'k', isSecret: true, isOther: true }] });
    adapter.answer(q.requestId, { k: ['v'] });
    expect(reply(31)!.result).toEqual({ answers: { k: { answers: ['v'] } } });
  });

  it('keeps unsupported requests pending until declined, with each method decline or an error', async () => {
    const { adapter, ask, reply, of } = await started();
    ask(41, 'mcpServer/elicitation/request', { serverName: 's', message: 'Name?', mode: 'url', url: 'https://x/?SECRET', _meta: null });
    ask(42, 'item/tool/call', {});
    ask(43, 'something/new', {});
    const requests = of('approval');
    expect(requests.map((r) => [r.kind, r.choices.length])).toEqual([['unsupported', 0], ['unsupported', 0], ['unsupported', 0]]);
    expect(JSON.stringify(requests)).not.toContain('SECRET');
    expect([reply(41), reply(42), reply(43)]).toEqual([undefined, undefined, undefined]);
    for (const r of requests) adapter.decline(r.requestId);
    expect(reply(41)!.result).toEqual({ action: 'decline', content: null, _meta: null });
    expect(reply(42)!.error).toBeDefined();
    expect(reply(43)!.error).toBeDefined();
  });

  it('steer adds input to the running turn with its id, and does not interrupt', async () => {
    const { adapter, sent } = await started();
    await expect(adapter.steer!('early')).rejects.toThrow('no turn is running');
    adapter.send('go');
    await tick();
    await adapter.steer!('also this');
    expect(sent('turn/steer')).toEqual([
      { threadId: 'T', expectedTurnId: 'U', input: [{ type: 'text', text: 'also this', text_elements: [] }] },
    ]);
    expect(sent('turn/interrupt')).toEqual([]);
    expect(adapter.capabilities().steer).toBe(true);
  });

  it('interrupt declines what is pending and interrupts the turn; the harness can resolve a request', async () => {
    const { adapter, ask, reply, of, note, sent } = await started();
    adapter.send('go');
    await tick();
    ask(51, 'item/commandExecution/requestApproval', { itemId: 'i', command: 'a' });
    note('serverRequest/resolved', { requestId: 51 });
    expect(reply(51)).toBeUndefined();
    ask(52, 'item/commandExecution/requestApproval', { itemId: 'j', command: 'b' });
    await adapter.interrupt();
    expect(reply(52)!.result).toEqual({ decision: 'decline' });
    expect(sent('turn/interrupt')).toEqual([{ threadId: 'T', turnId: 'U' }]);
    expect(of('resolved').map((r) => r.outcome)).toEqual(['answered', 'declined']);
  });
});

describe('CodexAdapter robustness', () => {
  it('survives drifted messages, counts them and answers a drifted request with an error', async () => {
    const { session, of, reply, note, ask } = await started();
    expect(() => {
      note('turn/plan/updated', {});
      note('thread/tokenUsage/updated', { usage: {} });
      note('item/started', {});
      session.push({ method: 'turn/completed', params: null as never });
      ask(90, 'item/tool/requestUserInput', { questions: {} });
      note('item/started', {});
    }).not.toThrow();
    expect(reply(90)!.error).toMatchObject({ code: -32603 });
    expect(of('question')).toEqual([]);
    expect(of('notice').filter((n) => n.code === 'malformed').length).toBe(5);
  });

  it('names what a command approval is for, and the environment', async () => {
    const { ask, of } = await started();
    ask(91, 'item/commandExecution/requestApproval', { itemId: 'i', kind: 'writeStdin', command: 'y', environmentId: 'env-1' });
    const a = of('approval')[0]!;
    expect(a.title).toBe('Codex wants to send input to a running command');
    expect(a.detail).toContain('Kind: writeStdin');
    expect(a.detail).toContain('Environment: env-1');
  });

  it('a plain command approval carries its command text; network access and stdin input do not', async () => {
    const { ask, of } = await started();
    ask(81, 'item/commandExecution/requestApproval', { itemId: 'a', command: 'git status --short' });
    ask(82, 'item/commandExecution/requestApproval', { itemId: 'b', kind: 'writeStdin', command: 'y' });
    ask(83, 'item/commandExecution/requestApproval', { itemId: 'c', command: 'curl x', networkApprovalContext: { host: 'x' } });
    const [plain, stdin, network] = of('approval');
    expect(plain!.command).toBe('git status --short');
    expect(stdin!.command).toBeUndefined();
    expect(network!.command).toBeUndefined();
  });

  it('a command or permissions approval carries the directory it applies in, when Codex reports one', async () => {
    const { ask, of } = await started();
    ask(84, 'item/commandExecution/requestApproval', { itemId: 'a', command: 'ls', cwd: '/r/sub' });
    ask(85, 'item/commandExecution/requestApproval', { itemId: 'b', command: 'ls' });
    ask(86, 'item/permissions/requestApproval', { itemId: 'p', cwd: '/r', permissions: {} });
    ask(87, 'item/fileChange/requestApproval', { itemId: 'f' });
    expect(of('approval').map((r) => r.cwd)).toEqual(['/r/sub', undefined, '/r', undefined]);
  });

  it('interrupt declines only the running turn requests', async () => {
    const { adapter, ask, reply, note } = await started();
    // A child spawned in an earlier turn, and a request belonging to no turn.
    note('turn/started', { turn: { id: 'OLD' } });
    note('item/started', { item: { id: 'a', type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'inProgress', receiverThreadIds: ['C'], prompt: null, model: null } });
    note('turn/completed', { turn: { id: 'OLD', status: 'completed' } });
    note('turn/started', { turn: { id: 'NEW' } });
    ask(1, 'item/commandExecution/requestApproval', { threadId: 'C', turnId: 'c1', itemId: 'i', command: 'a' });
    ask(2, 'mcpServer/elicitation/request', { turnId: null, serverName: 's', message: 'm', mode: 'form' });
    ask(3, 'item/commandExecution/requestApproval', { turnId: 'NEW', itemId: 'j', command: 'b' });
    await adapter.interrupt();
    expect([reply(1), reply(2)]).toEqual([undefined, undefined]);
    expect(reply(3)!.result).toEqual({ decision: 'decline' });
    await adapter.stop();
    expect(reply(1)).toBeDefined();
    expect(reply(2)).toBeDefined();
  });

  it('gives request ids no other host will reuse', async () => {
    const ids = [];
    for (let i = 0; i < 2; i += 1) {
      const { ask, of } = await started();
      ask(1, 'item/commandExecution/requestApproval', { itemId: 'i', command: 'a' });
      ids.push(of('approval')[0]!.requestId);
    }
    expect(new Set(ids).size).toBe(2);
  });

  it('forgets finished items and changes', async () => {
    const { adapter, note } = await started();
    const change = { id: 'f', type: 'fileChange', changes: [{ path: '/a', diff: '' }] };
    for (let i = 0; i < 40; i += 1) note('turn/completed', { turn: { id: `t${i}`, status: 'completed' } });
    note('item/started', { item: { ...change, status: 'inProgress' } });
    note('item/completed', { item: { ...change, status: 'completed' } });
    const held = adapter as unknown as Record<'finished' | 'items' | 'changes', Map<string, unknown>>;
    expect([held.finished.size, held.items.size, held.changes.size]).toEqual([16, 0, 0]);
  });
});

describe('trust', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ac-trust-')));
  afterAll(() => rmSync(base, { recursive: true, force: true }));
  const dir = (p: string) => (mkdirSync(join(base, p), { recursive: true }), join(base, p));
  const repo = dir('super/Repo');
  dir('super/Repo/.git/worktrees/wt');
  const deep = dir('super/Repo/sub/deeper');
  // Linked worktree, bare-repository worktree, submodule.
  const wt = dir('wt');
  writeFileSync(join(repo, '.git/worktrees/wt/commondir'), '../..\n');
  writeFileSync(join(wt, '.git'), `gitdir: ${join(repo, '.git/worktrees/wt')}\n`);
  dir('bares/bare.git/worktrees/bwt');
  const bwt = dir('elsewhere/bwt');
  writeFileSync(join(base, 'bares/bare.git/worktrees/bwt/commondir'), '../..\n');
  writeFileSync(join(bwt, '.git'), `gitdir: ${join(base, 'bares/bare.git/worktrees/bwt')}\n`);
  dir('super/.git/modules/m');
  const sm = dir('super/m');
  writeFileSync(join(sm, '.git'), 'gitdir: ../.git/modules/m\n');
  symlinkSync(repo, join(base, 'link'));
  const untrusted = (key: string): Projects => ({ [key]: { trust_level: 'untrusted' } });
  const insensitive = existsSync(join(base, 'SUPER'));

  it('trusts the cwd, the repository top and the main repository of a linked worktree', () => {
    expect(trustKeys(wt)).toEqual([wt, repo]);
    expect(trustKeys(deep)).toEqual([deep, repo]);
    expect(codexKeys(join(base, 'link'))).toEqual([repo]);
  });

  it.each([
    ['symlinked spelling', repo, join(base, 'link')],
    ['trailing slash', repo, `${repo}/`],
    ['non-git parent', repo, base],
    ['ancestor inside the repository', deep, join(repo, 'sub')],
    ['main repository of a worktree', wt, repo],
    ['bare directory', bwt, join(base, 'bares/bare.git')],
    ['parent of the bare directory', bwt, join(base, 'bares')],
    ['submodule superproject', sm, join(base, 'super')],
    ['symlinked cwd', join(base, 'link'), repo],
  ])('treats an untrusted entry as rejection: %s', (_what, cwd, key) => {
    expect(findRejection(cwd, untrusted(key))).toBe(key);
  });

  it.runIf(insensitive)('ignores letter case on a case-insensitive filesystem', () => {
    expect(findRejection(repo, untrusted(repo.replace('Repo', 'repo')))).not.toBeNull();
    expect(codexKeys(repo.replace('Repo', 'REPO'))).toEqual([repo]);
  });

  it('does not reject for a sibling, a child or a trusted entry', () => {
    expect(findRejection(repo, untrusted(`${repo}x`))).toBeNull();
    expect(findRejection(repo, untrusted(deep))).toBeNull();
    expect(findRejection(repo, { [repo]: { trust_level: 'trusted' } })).toBeNull();
  });

  const start = async (cwd: string, user: Projects) => {
    const fake = fakeCodex({ user, layer: true });
    const events: AgentEvent[] = [];
    const adapter = new CodexAdapter({ spawn: fake.spawn });
    const error = await adapter.start({ cwd }, (e) => events.push(e)).then(() => null, (e: Error) => e.message);
    await tick();
    return { ...fake, error, events, session: fake.spawns[1] };
  };
  // Without the disabled MCP server the fake always reports.
  const notLoaded = (events: AgentEvent[]) =>
    events.filter((e) => e.type === 'session').at(-1)!.setup.notLoaded.filter((n) => !n.startsWith('MCP server'));

  it('starts without an override when codex recognises the rejection', async () => {
    const r = await start(deep, untrusted(repo));
    expect(r.error).toBeNull();
    expect(r.session!.args).toEqual(['app-server']);
    expect(notLoaded(r.events)).toEqual(['project config not loaded (untrusted: 1 layer)']);
    expect(r.writes).toEqual([]);
  });

  it.each([
    ['symlinked spelling', repo, join(base, 'link'), repo],
    ['trailing slash', repo, `${repo}/`, repo],
    ['non-git parent', repo, base, repo],
    ['submodule superproject', sm, join(base, 'super'), sm],
    ['bare directory', bwt, join(base, 'bares/bare.git'), bwt],
  ])('keeps a rejection codex does not see by a process-only override: %s', async (_what, cwd, key, repoKey) => {
    const r = await start(cwd, untrusted(key));
    expect(r.error).toBeNull();
    expect(r.session!.args).toEqual(['app-server', ...trustArgs([repoKey], 'untrusted')]);
    expect(notLoaded(r.events)).toEqual(['project config not loaded (untrusted: 1 layer)']);
    expect(r.writes).toEqual([]);
  });

  it('starts no thread when codex did not take the untrusted override', async () => {
    const fake = fakeCodex({ user: untrusted(base), ignoreOverride: true });
    const adapter = new CodexAdapter({ spawn: fake.spawn });
    await expect(adapter.start({ cwd: repo }, () => {})).rejects.toThrow(/override/);
    expect(fake.writes).toEqual([]);
  });

  it('claims no unloaded project config when there is no project layer', async () => {
    const plain = dir('plain');
    const fake = fakeCodex({ user: untrusted(base) });
    const events: AgentEvent[] = [];
    await new CodexAdapter({ spawn: fake.spawn }).start({ cwd: plain }, (e) => events.push(e));
    expect([fake.writes, fake.spawns[1]!.args, notLoaded(events)]).toEqual([[], ['app-server'], []]);
    expect(repoInfo(plain).top).toBeNull();
  });
});

const spawnItem = (id: string, thread: string) => ({
  item: { id, type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'inProgress', receiverThreadIds: [thread], prompt: null, model: null },
});
const settings = (threadId: string, over: Record<string, unknown>) => ({
  threadId,
  threadSettings: { approvalPolicy: 'on-request', approvalsReviewer: 'user', ...over },
});
const workspace = { type: 'workspaceWrite', writableRoots: ['/cache'], networkAccess: false };

describe('CodexAdapter child threads and the sandbox', () => {
  const run = async () => {
    const t = await started({ sandbox: workspace });
    t.adapter.send('go');
    await tick();
    t.note('turn/started', { turn: { id: 'U' } });
    return t;
  };

  it('never ends the session over a child thread, and interrupts only a looser one', async () => {
    const t = await run();
    t.note('item/started', spawnItem('a', 'C'));
    t.note('turn/started', { threadId: 'C', turn: { id: 'c1' } });
    // Stricter or equal: nothing.
    t.note('thread/settings/updated', settings('C', { approvalPolicy: 'untrusted', sandboxPolicy: { type: 'readOnly' } }));
    expect(t.sent('turn/interrupt')).toEqual([]);
    t.note('thread/settings/updated', settings('C', { approvalPolicy: 'never' }));
    await tick();
    expect(t.sent('turn/interrupt')).toEqual([{ threadId: 'C', turnId: 'c1' }]);
    expect(t.of('status')).toEqual([]);
    expect(t.of('error')).toEqual([]);
    expect(t.of('notice').map((n) => n.code)).toContain('child-policy');
  });

  it('stops one subagent by interrupting the current turn of its own thread only', async () => {
    const t = await run();
    t.note('item/started', spawnItem('a', 'C'));
    t.note('item/started', spawnItem('b', 'D'));
    await expect(t.adapter.stopSubagent('a')).rejects.toThrow(/not working on a turn/);
    t.note('turn/started', { threadId: 'C', turn: { id: 'c1' } });
    t.note('turn/started', { threadId: 'D', turn: { id: 'd1' } });
    await t.adapter.stopSubagent('a');
    expect(t.sent('turn/interrupt')).toEqual([{ threadId: 'C', turnId: 'c1' }]);
    t.note('turn/completed', { threadId: 'C', turn: { id: 'c1', status: 'interrupted' } });
    await expect(t.adapter.stopSubagent('a')).rejects.toThrow(/not working on a turn/);
    await expect(t.adapter.stopSubagent('nope')).rejects.toThrow(/not working on a turn/);
    expect(t.sent('turn/interrupt')).toHaveLength(1);
    expect(t.of('status')).toEqual([]);
  });

  it('interrupts a looser child as soon as its turn is known', async () => {
    const t = await run();
    t.note('thread/settings/updated', settings('D', { sandboxPolicy: { type: 'dangerFullAccess' } }));
    t.note('turn/started', { threadId: 'D', turn: { id: 'd1' } });
    await tick();
    expect(t.sent('turn/interrupt')).toEqual([{ threadId: 'D', turnId: 'd1' }]);
    expect(t.of('status')).toEqual([]);
  });

  it('registers a child from thread/started, so its items are not dropped', async () => {
    const t = await run();
    t.session.push({ method: 'thread/started', params: { thread: { id: 'K', parentThreadId: 'T' } } });
    t.note('item/completed', { threadId: 'K', item: { id: 'm', type: 'agentMessage', text: 'child' } });
    expect(t.of('item').at(-1)!.item).toMatchObject({ id: 'm', output: 'child' });
  });

  it.each([
    ['full access', { type: 'dangerFullAccess' }],
    ['network', { ...workspace, networkAccess: true }],
    ['a new writable root', { ...workspace, writableRoots: ['/cache', '/etc'] }],
  ])('ends the session when its own sandbox becomes looser: %s', async (_what, sandboxPolicy) => {
    const t = await run();
    t.note('thread/settings/updated', settings('T', { sandboxPolicy: workspace }));
    expect(t.of('status')).toEqual([]);
    t.note('thread/settings/updated', settings('T', { sandboxPolicy }));
    expect(t.of('status')).toEqual([{ type: 'status', state: 'ended' }]);
  });

  it('accepts roots the project config adds at start, and refuses full access', async () => {
    const wide = await started({ sandbox: { ...workspace, writableRoots: ['/x'], networkAccess: true } });
    expect(wide.of('session').at(-1)!.setup).toMatchObject({ network: true });
    await expect(started({ sandbox: { type: 'dangerFullAccess' } })).rejects.toThrow(/sandbox/);
  });

  it('offers only deny and cancel for a file change it cannot show', async () => {
    const t = await run();
    t.ask(61, 'item/fileChange/requestApproval', { itemId: 'unknown' });
    const request = t.of('approval')[0]!;
    expect(request.choices.map((c) => c.id)).toEqual(['decline', 'cancel']);
    expect(() => t.adapter.approve(request.requestId, 'accept')).toThrow();
    expect(t.reply(61)).toBeUndefined();
  });

  it('keeps the changes of an item from a thread it does not know yet', async () => {
    const t = await run();
    t.note('item/started', { threadId: 'Z', item: { id: 'zf', type: 'fileChange', status: 'inProgress', changes: [{ path: '/r/z', diff: '+ZED' }] } });
    t.ask(62, 'item/fileChange/requestApproval', { threadId: 'Z', itemId: 'zf' });
    expect(t.of('approval')[0]!.detail).toContain('+ZED');
    expect(t.of('approval')[0]!.choices).toHaveLength(4);
  });

  it('does not let an interrupt with no turn running interrupt a later one', async () => {
    const t = await started();
    await t.adapter.interrupt();
    t.note('turn/started', { turn: { id: 'LATER' } });
    await tick();
    expect(t.sent('turn/interrupt')).toEqual([]);
  });

  it('forgets a wanted interrupt when its turn completes first', async () => {
    const t = await started();
    t.adapter.send('go');
    // Completed before the turn/start reply, with an interrupt waiting for the id.
    void t.adapter.interrupt();
    t.note('turn/completed', { turn: { id: 'U', status: 'completed' } });
    await tick();
    t.note('turn/started', { turn: { id: 'NEXT' } });
    await tick();
    expect(t.sent('turn/interrupt')).toEqual([]);
  });
});

describe('CodexAdapter permission settings', () => {
  const perm = (events: AgentEvent[]) => {
    const all = events.filter((e): e is Extract<AgentEvent, { type: 'settings' }> => e.type === 'settings').at(-1)!.settings;
    // One permissions picker: the three values it stands for are never offered one by one.
    expect(all.filter((st) => ['approvalPolicy', 'sandbox', 'approvalsReviewer'].includes(st.id))).toEqual([]);
    return all.find((st) => st.id === 'permissions')!;
  };

  it.each([
    ['untrusted', 'read-only', 'readOnly', 'custom:untrusted:read-only:user'],
    ['never', 'danger-full-access', 'dangerFullAccess', 'full-access'],
    ['on-request', 'workspace-write', 'workspaceWrite', 'ask'],
    ['on-request', 'read-only', 'readOnly', 'read-only'],
  ] as const)('starts the thread with %s / %s, shown as one preset or as custom', async (approvalPolicy, sandbox, type, current) => {
    const t = await started({}, undefined, '/nowhere/r', { approvalPolicy, sandbox });
    expect(t.sent('thread/start')).toEqual([{ cwd: '/nowhere/r', approvalPolicy, approvalsReviewer: 'user', sandbox }]);
    expect(t.of('session').at(-1)!.setup).toMatchObject({ permissionMode: approvalPolicy, sandbox: type, reviewer: 'user' });
    expect(perm(t.events)).toMatchObject({ label: 'Permissions', current, note: 'Applies from the next message' });
    const presets = ['ask', 'auto-review', 'full-access', 'read-only'];
    expect(perm(t.events).choices.map((c) => c.id)).toEqual(presets.includes(current) ? presets : [...presets, current]);
  });

  it("offers Codex's presets with their tones; values that match none are named by themselves", async () => {
    const t = await started({}, undefined, '/nowhere/r', { approvalPolicy: 'untrusted', sandbox: 'read-only' });
    expect(perm(t.events).choices.map((c) => [c.id, c.label, c.tone])).toEqual([
      ['ask', 'Ask for approval', undefined],
      ['auto-review', 'Auto-review', 'danger'],
      ['full-access', 'Full Access', 'danger'],
      ['read-only', 'Read Only', 'changed'],
      ['custom:untrusted:read-only:user', 'Custom (untrusted, read-only, user)', 'changed'],
    ]);
    // Choosing the custom value it already has changes nothing; once left it is no longer offered.
    await t.adapter.setSetting('permissions', 'custom:untrusted:read-only:user');
    await t.adapter.setSetting('permissions', 'ask');
    expect(perm(t.events).choices.map((c) => c.id)).toEqual(['ask', 'auto-review', 'full-access', 'read-only']);
    await expect(t.adapter.setSetting('permissions', 'custom:untrusted:read-only:user')).rejects.toThrow(/not on offer/);
    // A custom value the session does not have, or the old per-value ids, are not on offer.
    await expect(t.adapter.setSetting('permissions', 'custom:never:workspace-write:user')).rejects.toThrow(/not on offer/);
    await expect(t.adapter.setSetting('approvalPolicy', 'never')).rejects.toThrow(/not on offer/);
    await expect(t.adapter.setSetting('sandbox', 'danger-full-access')).rejects.toThrow(/not on offer/);
  });

  it('sends the same start values on resume', async () => {
    const t = await started({}, 'OLD', '/nowhere/r', { approvalPolicy: 'never', sandbox: 'read-only' });
    expect(t.sent('thread/resume')).toEqual([
      { threadId: 'OLD', excludeTurns: true, cwd: '/nowhere/r', approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: 'read-only' },
    ]);
    expect(perm(t.events)).toMatchObject({ current: 'custom:never:read-only:user' });
    expect(perm(t.events).choices.at(-1)).toMatchObject({ label: 'Custom (never, read-only, user)', tone: 'danger' });
  });

  it('fails closed: a looser policy than asked for refuses the start', async () => {
    await expect(started({ policy: 'never' }, undefined, '/nowhere/r', { approvalPolicy: 'on-request', sandbox: 'workspace-write' })).rejects.toThrow(
      /approval policy "on-request" \(it reports "never"\)/,
    );
    // A looser sandbox kind than asked for too.
    await expect(
      started({ sandbox: { type: 'dangerFullAccess' } }, undefined, '/nowhere/r', { approvalPolicy: 'on-request', sandbox: 'read-only' }),
    ).rejects.toThrow(/sandbox "read-only"/);
  });

  it('a preset changes policy and sandbox together from the next turn, and keeps them after', async () => {
    const t = await started();
    await t.adapter.setSetting('permissions', 'full-access');
    // Shown as chosen at once; the session still runs with the old values until a turn starts.
    expect(perm(t.events).current).toBe('full-access');
    expect(t.of('session').at(-1)!.setup.permissionMode).toBe('on-request');
    t.adapter.send('go');
    await tick();
    expect(t.sent('turn/start')[0]).toMatchObject({ approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } });
    expect(t.sent('turn/start')[0]).not.toHaveProperty('approvalsReviewer');
    expect(t.of('session').at(-1)!.setup.permissionMode).toBe('never');
    // The harness reporting what was asked for is fine.
    t.note('thread/settings/updated', settings('T', { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } }));
    expect(t.of('status')).toEqual([]);
    expect(t.of('session').at(-1)!.setup.sandbox).toBe('dangerFullAccess');
    t.note('turn/completed', { turn: { id: 'U', status: 'completed' } });
    await tick();
    // Codex keeps them: a later turn sends nothing again.
    t.adapter.send('again');
    await tick();
    expect(t.sent('turn/start')[1]).not.toHaveProperty('approvalPolicy');
    expect(t.sent('turn/start')[1]).not.toHaveProperty('sandboxPolicy');
    await expect(t.adapter.setSetting('permissions', 'on-failure')).rejects.toThrow(/not on offer/);
  });

  it('back to workspace-write sends a sandbox without extra roots or network', async () => {
    const t = await started({}, undefined, '/nowhere/r', { approvalPolicy: 'on-request', sandbox: 'danger-full-access' });
    await t.adapter.setSetting('permissions', 'ask');
    t.adapter.send('go');
    await tick();
    expect(t.sent('turn/start')[0]).toMatchObject({
      sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
    });
    expect(t.sent('turn/start')[0]).not.toHaveProperty('approvalPolicy');
  });

  it('fails closed on a report looser than the current choice', async () => {
    const t = await started();
    t.adapter.send('go');
    await tick();
    t.note('turn/started', { turn: { id: 'U' } });
    t.note('thread/settings/updated', settings('T', { approvalPolicy: 'never' }));
    expect(t.of('status')).toEqual([{ type: 'status', state: 'ended' }]);
    expect(t.of('error').at(-1)!.message).toMatch(/"never"/);
  });

  it('a stale report of the looser sandbox after tightening ends the session', async () => {
    const t = await started({}, undefined, '/nowhere/r', { approvalPolicy: 'on-request', sandbox: 'danger-full-access' });
    await t.adapter.setSetting('permissions', 'ask');
    t.adapter.send('go');
    await tick();
    expect(t.sent('turn/start')[0]).toMatchObject({ sandboxPolicy: { type: 'workspaceWrite' } });
    expect(t.of('status')).toEqual([]);
    t.note('turn/started', { turn: { id: 'U' } });
    t.note('thread/settings/updated', settings('T', { sandboxPolicy: { type: 'dangerFullAccess' } }));
    expect(t.of('status')).toEqual([{ type: 'status', state: 'ended' }]);
  });

  it('a newer choice made while a change is in flight is kept, and sent with the next turn', async () => {
    const t = await started();
    await t.adapter.setSetting('permissions', 'full-access');
    t.adapter.send('go');
    // Before the reply to turn/start.
    await t.adapter.setSetting('permissions', 'read-only');
    await tick();
    expect(t.sent('turn/start')[0]).toMatchObject({ approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } });
    expect(perm(t.events).current).toBe('read-only');
    t.note('turn/started', { turn: { id: 'U' } });
    t.note('thread/settings/updated', settings('T', { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } }));
    expect(perm(t.events).current).toBe('read-only');
    t.note('turn/completed', { turn: { id: 'U', status: 'completed' } });
    await tick();
    t.adapter.send('again');
    await tick();
    expect(t.sent('turn/start')[1]).toMatchObject({ approvalPolicy: 'on-request', sandboxPolicy: { type: 'readOnly' } });
  });

  it('a reattach that codex runs stricter than asked is adopted with a notice, and shown as custom', async () => {
    const t = await started({ policy: 'untrusted' }, 'OLD', '/nowhere/r', { approvalPolicy: 'on-request', sandbox: 'workspace-write' });
    expect(t.of('session').at(-1)!.setup.permissionMode).toBe('untrusted');
    expect(perm(t.events).current).toBe('custom:untrusted:workspace-write:user');
    expect(t.of('notice').map((n) => n.code)).toContain('permission-mode');
  });

  it('a child may run as strict as the session, and is interrupted when looser than it', async () => {
    const t = await started({}, undefined, '/nowhere/r', { approvalPolicy: 'never', sandbox: 'workspace-write' });
    t.adapter.send('go');
    await tick();
    t.note('turn/started', { turn: { id: 'U' } });
    t.note('item/started', spawnItem('a', 'C'));
    t.note('turn/started', { threadId: 'C', turn: { id: 'c1' } });
    t.note('thread/settings/updated', settings('C', { approvalPolicy: 'never' }));
    await tick();
    expect(t.sent('turn/interrupt')).toEqual([]);
  });
});

describe('CodexAdapter Auto-review preset (approvals reviewer)', () => {
  const perm = (events: AgentEvent[]) =>
    events.filter((e): e is Extract<AgentEvent, { type: 'settings' }> => e.type === 'settings').at(-1)!.settings.find((st) => st.id === 'permissions')!;
  const ON_REQUEST = { approvalPolicy: 'on-request', sandbox: 'workspace-write' } as const;

  it('starts with the user answering, Auto-review offered and marked dangerous', async () => {
    const t = await started();
    expect(perm(t.events).current).toBe('ask');
    expect(perm(t.events).choices.find((c) => c.id === 'auto-review')).toMatchObject({ label: 'Auto-review', tone: 'danger' });
    expect(t.sent('thread/start')[0]).toMatchObject({ approvalsReviewer: 'user' });
  });

  it('applies Auto-review from the next turn only, and keeps it after', async () => {
    const t = await started();
    await t.adapter.setSetting('permissions', 'auto-review');
    expect(perm(t.events).current).toBe('auto-review');
    expect(t.of('session').at(-1)!.setup.reviewer).toBe('user');
    t.adapter.send('go');
    await tick();
    // From Ask for approval only the reviewer differs.
    expect(t.sent('turn/start')[0]).toMatchObject({ approvalsReviewer: 'auto_review' });
    expect(t.sent('turn/start')[0]).not.toHaveProperty('approvalPolicy');
    expect(t.sent('turn/start')[0]).not.toHaveProperty('sandboxPolicy');
    expect(t.of('session').at(-1)!.setup.reviewer).toBe('auto_review');
    // Codex reporting what was asked for (or its legacy alias) is fine.
    t.note('thread/settings/updated', settings('T', { approvalsReviewer: 'auto_review' }));
    t.note('thread/settings/updated', settings('T', { approvalsReviewer: 'guardian_subagent' }));
    expect(t.of('status')).toEqual([]);
    t.note('turn/completed', { turn: { id: 'U', status: 'completed' } });
    await tick();
    t.adapter.send('again');
    await tick();
    expect(t.sent('turn/start')[1]).not.toHaveProperty('approvalsReviewer');
    // And back to the user.
    await t.adapter.setSetting('permissions', 'ask');
    t.note('turn/completed', { turn: { id: 'U', status: 'completed' } });
    await tick();
    t.adapter.send('third');
    await tick();
    expect(t.sent('turn/start')[2]).toMatchObject({ approvalsReviewer: 'user' });
    await expect(t.adapter.setSetting('permissions', 'custom:on-request:workspace-write:guardian_subagent')).rejects.toThrow(/not on offer/);
  });

  it('from Full Access, Auto-review sends all three values', async () => {
    const t = await started({}, undefined, '/nowhere/r', { approvalPolicy: 'never', sandbox: 'danger-full-access' });
    await t.adapter.setSetting('permissions', 'auto-review');
    t.adapter.send('go');
    await tick();
    expect(t.sent('turn/start')[0]).toMatchObject({
      approvalPolicy: 'on-request',
      sandboxPolicy: { type: 'workspaceWrite' },
      approvalsReviewer: 'auto_review',
    });
  });

  it('starts and resumes with a recorded auto-review reviewer', async () => {
    const t = await started({}, 'OLD', '/nowhere/r', { ...ON_REQUEST, approvalsReviewer: 'auto_review' });
    expect(t.sent('thread/resume')[0]).toMatchObject({ approvalsReviewer: 'auto_review' });
    expect(t.of('session').at(-1)!.setup.reviewer).toBe('auto_review');
    expect(perm(t.events).current).toBe('auto-review');
  });

  it('fails closed: auto-review the user did not ask for ends or refuses the session', async () => {
    await expect(started({ reviewer: 'auto_review' })).rejects.toThrow(/did not route approvals to the user/);
    await expect(started({ reviewer: 'someone_else' }, undefined, '/nowhere/r', { ...ON_REQUEST, approvalsReviewer: 'auto_review' })).rejects.toThrow(
      /reviewer "auto_review"/,
    );
    const t = await started();
    t.adapter.send('go');
    await tick();
    t.note('turn/started', { turn: { id: 'U' } });
    t.note('thread/settings/updated', settings('T', { approvalsReviewer: 'auto_review' }));
    expect(t.of('status')).toEqual([{ type: 'status', state: 'ended' }]);
  });

  it('adopts codex narrowing auto-review back to the user: the picker follows to Ask for approval', async () => {
    const t = await started({}, undefined, '/nowhere/r', { ...ON_REQUEST, approvalsReviewer: 'auto_review' });
    t.note('thread/settings/updated', settings('T', { approvalsReviewer: 'user' }));
    expect(t.of('status')).toEqual([]);
    expect(t.of('session').at(-1)!.setup.reviewer).toBe('user');
    expect(perm(t.events).current).toBe('ask');
  });

  it('interrupts a child thread reviewed by auto-review when the session asks the user, not when it uses auto-review too', async () => {
    const child = async (session: 'user' | 'auto_review') => {
      const t = await started({}, undefined, '/nowhere/r', { ...ON_REQUEST, approvalsReviewer: session });
      t.adapter.send('go');
      await tick();
      t.note('turn/started', { turn: { id: 'U' } });
      t.note('item/started', spawnItem('a', 'C'));
      t.note('turn/started', { threadId: 'C', turn: { id: 'c1' } });
      t.note('thread/settings/updated', settings('C', { approvalsReviewer: 'auto_review' }));
      await tick();
      return t.sent('turn/interrupt');
    };
    expect(await child('user')).toEqual([{ threadId: 'C', turnId: 'c1' }]);
    expect(await child('auto_review')).toEqual([]);
  });

  it('a codex that does not know auto-review: the turn says why, and the preset is withdrawn', async () => {
    const t = await started({ noAutoReview: true });
    await t.adapter.setSetting('permissions', 'auto-review');
    t.adapter.send('go');
    await tick();
    await tick();
    const ended = t.of('turn').at(-1)!;
    expect(ended).toMatchObject({ phase: 'ended', outcome: 'failed' });
    expect((ended as { error?: string }).error).toMatch(/does not support Auto-review \("Approve for me"\).*not sent/);
    expect(perm(t.events).choices.map((c) => c.id)).toEqual(['ask', 'full-access', 'read-only']);
    expect(perm(t.events).current).toBe('ask');
    await expect(t.adapter.setSetting('permissions', 'auto-review')).rejects.toThrow(/not on offer/);
    // The next message goes out without it.
    t.adapter.send('again');
    await tick();
    expect(t.sent('turn/start')[1]).not.toHaveProperty('approvalsReviewer');
    expect(t.of('status')).toEqual([]);
  });

  it('a codex that does not know auto-review: a recorded auto-review resumes with the user answering, and says so', async () => {
    const t = await started({ noAutoReview: true }, 'OLD', '/nowhere/r', { ...ON_REQUEST, approvalsReviewer: 'auto_review' });
    expect(t.sent('thread/resume').map((p) => (p as { approvalsReviewer: string }).approvalsReviewer)).toEqual(['auto_review', 'user']);
    expect(t.of('session').at(-1)!.setup.reviewer).toBe('user');
    expect(t.of('notice').map((n) => n.text).join(' ')).toMatch(/does not support Auto-review/);
    expect(perm(t.events).current).toBe('ask');
    expect(perm(t.events).choices.map((c) => c.id)).not.toContain('auto-review');
  });

  it('any other start error is not retried', async () => {
    await expect(
      started({ resumeError: { code: -32600, message: 'thread OLD already has an active writer' } }, 'OLD', '/nowhere/r', { ...ON_REQUEST, approvalsReviewer: 'auto_review' }),
    ).rejects.toThrow(/still open in another Codex process/);
  });
});

describe('CodexAdapter compact', () => {
  const lastCaps = (t: Awaited<ReturnType<typeof started>>) => t.of('session').at(-1)!.capabilities;
  const names = (t: Awaited<ReturnType<typeof started>>) => t.of('commands').at(-1)!.commands.map((c) => c.name);

  it('lists /compact, starts the compaction, and shows the turn codex reports for it', async () => {
    const t = await started();
    expect(lastCaps(t).compact).toBe(true);
    expect(names(t).slice(0, 2)).toEqual(['rename', 'compact']);
    await t.adapter.compact();
    expect(t.sent('thread/compact/start')).toEqual([{ threadId: 'T' }]);
    // Codex reports the compaction as a turn of its own; no turn/start of ours.
    t.note('turn/started', { turn: { id: 'K' } });
    t.note('item/started', { item: { type: 'contextCompaction', id: 'cc' } });
    t.note('item/completed', { item: { type: 'contextCompaction', id: 'cc' } });
    t.note('turn/completed', { turn: { id: 'K', status: 'completed' } });
    expect(t.sent('turn/start')).toEqual([]);
    expect(t.of('turn')).toEqual([
      { type: 'turn', phase: 'started', turnId: 'K' },
      { type: 'turn', phase: 'ended', turnId: 'K', outcome: 'ok' },
    ]);
    expect(t.of('notice').map((n) => n.text)).toContain('Conversation compacted');
    expect(t.of('item')).toEqual([]);
  });

  it('refuses while a turn runs, and sends nothing', async () => {
    const t = await started();
    t.adapter.send('work');
    await expect(t.adapter.compact()).rejects.toThrow(/turn is running/);
    await tick();
    await expect(t.adapter.compact()).rejects.toThrow(/turn is running/);
    expect(t.sent('thread/compact/start')).toEqual([]);
  });

  it('withdraws /compact with a notice when codex does not know the method', async () => {
    const message = 'Invalid request: unknown variant `thread/compact/start`, expected one of `initialize`, `thread/start`';
    const t = await started({ compactError: { code: -32600, message } });
    await expect(t.adapter.compact()).rejects.toThrow(/does not support compacting/);
    expect(lastCaps(t).compact).toBe(false);
    expect(names(t)).not.toContain('compact');
    expect(t.of('notice').at(-1)).toMatchObject({ level: 'warn', code: 'compact' });
    await expect(t.adapter.compact()).rejects.toThrow(/cannot compact/);
    expect(t.sent('thread/compact/start')).toHaveLength(1);
  });

  it('reports any other refusal as codex said it, and keeps offering /compact', async () => {
    const t = await started({ compactError: { code: -32600, message: 'thread not found: T' } });
    await expect(t.adapter.compact()).rejects.toThrow('thread not found: T');
    expect(lastCaps(t).compact).toBe(true);
    expect(names(t)).toContain('compact');
  });
});

describe('CodexAdapter shell command', () => {
  const lastCaps = (t: Awaited<ReturnType<typeof started>>) => t.of('session').at(-1)!.capabilities;
  // What codex 0.178 sends for `thread/shellCommand` while idle (probed): its own turn, one userShell item.
  const shellItem = (over: Record<string, unknown> = {}) => ({
    type: 'commandExecution',
    id: 'sh1',
    source: 'userShell',
    command: '/bin/zsh -lc "ls -la"',
    commandActions: [{ type: 'unknown', command: 'ls -la' }],
    cwd: '/nowhere/r',
    status: 'inProgress',
    aggregatedOutput: null,
    exitCode: null,
    ...over,
  });

  it('offers it without a kept-out mode, sends thread/shellCommand with the hour limit, and shows its own turn', async () => {
    const t = await started();
    expect(lastCaps(t).shell).toEqual({ excludeFromContext: false });
    await t.adapter.shell('ls -la', { excludeFromContext: false });
    expect(t.sent('thread/shellCommand')).toEqual([{ threadId: 'T', command: 'ls -la', timeoutMs: 60 * 60_000 }]);
    expect(t.sent('turn/start')).toEqual([]);
    t.note('turn/started', { turn: { id: 'S' } });
    t.note('item/started', { turnId: 'S', item: shellItem() });
    t.note('item/commandExecution/outputDelta', { turnId: 'S', itemId: 'sh1', delta: 'a\u001b[31mred\u001b[0m\r\n' });
    t.note('item/completed', { turnId: 'S', item: shellItem({ status: 'failed', exitCode: 3, aggregatedOutput: 'a\u001b[31mred\u001b[0m\r\n' }) });
    t.note('turn/completed', { turn: { id: 'S', status: 'completed' } });
    expect(t.of('turn')).toEqual([
      { type: 'turn', phase: 'started', turnId: 'S' },
      { type: 'turn', phase: 'ended', turnId: 'S', outcome: 'ok' },
    ]);
    expect(t.of('delta')).toEqual([{ type: 'delta', itemId: 'sh1', channel: 'output', text: 'ared\n' }]);
    const done = t.of('item').at(-1)!.item;
    expect(done).toMatchObject({ id: 'sh1', kind: 'command', title: '! ls -la', status: 'failed', output: 'ared\n', meta: { shell: true, exitCode: 3 } });
    expect(done.input).toMatch(/^ls -la\n\(in \/nowhere\/r; your own command, run without a sandbox/);
  });

  it("leaves a model's own command output as codex sent it", async () => {
    const t = await started();
    t.adapter.send('work');
    await tick();
    t.note('item/started', { turnId: 'U', item: shellItem({ id: 'c1', source: 'agent' }) });
    t.note('item/commandExecution/outputDelta', { turnId: 'U', itemId: 'c1', delta: 'x\u001b[0m' });
    expect(t.of('delta')).toEqual([{ type: 'delta', itemId: 'c1', channel: 'output', text: 'x\u001b[0m' }]);
  });

  it('is refused while a turn runs or starts, and sends nothing', async () => {
    const t = await started();
    t.adapter.send('work');
    await expect(t.adapter.shell('ls', { excludeFromContext: false })).rejects.toThrow(/turn is running/);
    await tick();
    await expect(t.adapter.shell('ls', { excludeFromContext: false })).rejects.toThrow(/turn is running/);
    expect(t.sent('thread/shellCommand')).toEqual([]);
  });

  it('refuses the kept-out mode (codex keeps the output in the thread)', async () => {
    const t = await started();
    await expect(t.adapter.shell('ls', { excludeFromContext: true })).rejects.toThrow(/keeps a shell command's output/);
    expect(t.sent('thread/shellCommand')).toEqual([]);
  });

  it('Interrupt stops the command through its own turn', async () => {
    const t = await started();
    await t.adapter.shell('sleep 100', { excludeFromContext: false });
    t.note('turn/started', { turn: { id: 'S' } });
    await t.adapter.interrupt();
    expect(t.sent('turn/interrupt')).toEqual([{ threadId: 'T', turnId: 'S' }]);
  });

  it('withdraws it with a notice when codex does not know the method', async () => {
    const message = 'Invalid request: unknown variant `thread/shellCommand`, expected one of `initialize`, `thread/start`';
    const t = await started({ shellError: { code: -32600, message } });
    await expect(t.adapter.shell('ls', { excludeFromContext: false })).rejects.toThrow(/cannot run shell commands/);
    expect(lastCaps(t).shell).toMatchObject({ refusal: expect.stringContaining('cannot run shell commands') });
    expect(t.of('notice').at(-1)).toMatchObject({ level: 'warn', code: 'shell' });
    await expect(t.adapter.shell('ls', { excludeFromContext: false })).rejects.toThrow(/cannot run shell commands/);
    expect(t.sent('thread/shellCommand')).toHaveLength(1);
  });

  it('reports any other refusal as codex said it, and keeps offering it; the session is not left starting', async () => {
    const t = await started({ shellError: { code: -32600, message: 'thread not found: T' } });
    await expect(t.adapter.shell('ls', { excludeFromContext: false })).rejects.toThrow('thread not found: T');
    expect(lastCaps(t).shell).toEqual({ excludeFromContext: false });
    // A second one is asked again (left starting, it would be refused as "a turn is running" and not sent).
    await expect(t.adapter.shell('ls', { excludeFromContext: false })).rejects.toThrow('thread not found: T');
    expect(t.sent('thread/shellCommand')).toHaveLength(2);
  });

  it("titles the row with the text this view sent, never codex's parsed summary (which drops a cd)", async () => {
    const t = await started();
    await t.adapter.shell('cd src && ls', { excludeFromContext: false });
    t.note('turn/started', { turn: { id: 'S' } });
    const probed = { command: "/bin/zsh -lc 'cd src && ls'", commandActions: [{ type: 'listFiles', command: 'ls', path: 'src' }] };
    t.note('item/started', { turnId: 'S', item: shellItem(probed) });
    t.note('item/completed', { turnId: 'S', item: shellItem({ ...probed, status: 'completed', exitCode: 0 }) });
    const rows = t.of('item').map((e) => e.item);
    expect(rows.map((r) => r.title)).toEqual(['! cd src && ls', '! cd src && ls']);
    expect(rows.at(-1)!.input).toMatch(/^cd src && ls\n/);
  });

  it("a command this view did not send (another view's, or history) is titled as codex ran it", async () => {
    const t = await started();
    t.note('turn/started', { turn: { id: 'X' } });
    const probed = { command: "/bin/zsh -lc 'cd src && ls'", commandActions: [{ type: 'listFiles', command: 'ls', path: 'src' }] };
    t.note('item/started', { turnId: 'X', item: shellItem(probed) });
    expect(t.of('item').at(-1)!.item).toMatchObject({ title: "! /bin/zsh -lc 'cd src && ls'", meta: { shell: true } });
  });

  it('Send now into the turn running the command is refused, and nothing is sent', async () => {
    const t = await started();
    await t.adapter.shell('sleep 100', { excludeFromContext: false });
    t.note('turn/started', { turn: { id: 'S' } });
    await expect(t.adapter.steer('also this')).rejects.toThrow(/shell command is running/);
    expect(t.sent('turn/steer')).toEqual([]);
    // Once its turn ended, a later turn takes Send now again.
    t.note('turn/completed', { turn: { id: 'S', status: 'completed' } });
    t.adapter.send('work');
    await tick();
    await t.adapter.steer('more');
    expect(t.sent('turn/steer')).toHaveLength(1);
  });

  it('a command codex took but never started a turn for ends failed after a short wait, leaving the session idle', async () => {
    const t = await started();
    vi.useFakeTimers();
    try {
      await t.adapter.shell('ls', { excludeFromContext: false });
      await vi.advanceTimersByTimeAsync(SHELL_START_TIMEOUT_MS - 1);
      expect(t.of('turn')).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(t.of('turn')).toEqual([{ type: 'turn', phase: 'ended', turnId: expect.stringMatching(/^shell-/), outcome: 'failed', error: SHELL_NOT_STARTED }]);
      expect(SHELL_NOT_STARTED).toBe('codex did not start the command within 15 s; it may still run');
      // Not left starting: a message goes as a turn at once.
      t.adapter.send('work');
      await vi.advanceTimersByTimeAsync(0);
      expect(t.sent('turn/start')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  /** A command codex took and started no turn for within the wait. */
  const expired = async (before?: (t: Awaited<ReturnType<typeof started>>) => Promise<void>) => {
    const t = await started();
    vi.useFakeTimers();
    await t.adapter.shell('cd src && ls', { excludeFromContext: false });
    await before?.(t);
    await vi.advanceTimersByTimeAsync(SHELL_START_TIMEOUT_MS);
    expect(t.of('turn').at(-1)).toMatchObject({ phase: 'ended', outcome: 'failed', error: SHELL_NOT_STARTED });
    return t;
  };
  const late = { command: "/bin/zsh -lc 'cd src && ls'", commandActions: [{ type: 'listFiles', command: 'ls', path: 'src' }] };

  it('a late start is still the command: titled as sent, told, and nothing is steered into it', async () => {
    try {
      const t = await expired();
      t.note('turn/started', { turn: { id: 'L' } });
      t.note('item/started', { turnId: 'L', item: shellItem(late) });
      expect(t.of('item').at(-1)!.item).toMatchObject({ title: '! cd src && ls', meta: { shell: true } });
      expect(t.of('notice').at(-1)).toMatchObject({ level: 'warn', code: 'shell-late', text: 'codex started the command late; it runs now' });
      await expect(t.adapter.steer('also this')).rejects.toThrow(/shell command is running/);
      expect(t.sent('turn/steer')).toEqual([]);
      expect(t.sent('turn/interrupt')).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an Interrupt latched before the wait ran out stops a late start at once', async () => {
    try {
      const t = await expired(async (tt) => {
        await tt.adapter.interrupt();
        expect(tt.sent('turn/interrupt')).toEqual([]);
      });
      t.note('turn/started', { turn: { id: 'L' } });
      await vi.advanceTimersByTimeAsync(0);
      expect(t.sent('turn/interrupt')).toEqual([{ threadId: 'T', turnId: 'L' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('another command is refused while the late window lasts (no double run), and taken after it', async () => {
    try {
      const t = await expired();
      await expect(t.adapter.shell('cd src && ls', { excludeFromContext: false })).rejects.toThrow(/may still run it/);
      expect(t.sent('thread/shellCommand')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(SHELL_LATE_MS);
      await t.adapter.shell('ls', { excludeFromContext: false });
      expect(t.sent('thread/shellCommand')).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a message's turn after the wait is not the command's; the late command joining it is still titled as sent", async () => {
    try {
      const t = await expired();
      t.adapter.send('work');
      await vi.advanceTimersByTimeAsync(0);
      // Its own turn: Send now goes.
      await t.adapter.steer('more');
      expect(t.sent('turn/steer')).toHaveLength(1);
      // Codex puts the late command into it: titled as sent, and nothing more is steered in.
      t.note('item/started', { turnId: 'U', item: shellItem(late) });
      expect(t.of('item').at(-1)!.item).toMatchObject({ title: '! cd src && ls' });
      await expect(t.adapter.steer('again')).rejects.toThrow(/shell command is running/);
      expect(t.sent('turn/interrupt')).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a refused command leaves nothing behind: the next message takes Send now', async () => {
    const t = await started({ shellError: { code: -32600, message: 'thread not found: T' } });
    await expect(t.adapter.shell('ls', { excludeFromContext: false })).rejects.toThrow('thread not found: T');
    t.adapter.send('work');
    await tick();
    await t.adapter.steer('more');
    expect(t.sent('turn/steer')).toHaveLength(1);
  });

  it('an Interrupt pressed while a refused command was being asked is not latched onto a later turn', async () => {
    const t = await started({ shellError: { code: -32600, message: 'thread not found: T' } });
    const asking = t.adapter.shell('ls', { excludeFromContext: false });
    await t.adapter.interrupt();
    await expect(asking).rejects.toThrow('thread not found: T');
    // Another client's turn: not ours to interrupt.
    t.note('turn/started', { turn: { id: 'X' } });
    await tick();
    expect(t.sent('turn/interrupt')).toEqual([]);
  });

  it('a turn that starts in time stops the wait', async () => {
    const t = await started();
    vi.useFakeTimers();
    try {
      await t.adapter.shell('ls', { excludeFromContext: false });
      t.note('turn/started', { turn: { id: 'S' } });
      await vi.advanceTimersByTimeAsync(SHELL_START_TIMEOUT_MS * 2);
      expect(t.of('turn')).toEqual([{ type: 'turn', phase: 'started', turnId: 'S' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a typed !command sent as a message is a plain turn', async () => {
    const t = await started();
    t.adapter.send('!rm -rf x');
    await tick();
    expect(t.sent('thread/shellCommand')).toEqual([]);
    expect(JSON.stringify(t.sent('turn/start'))).toContain('!rm -rf x');
  });
});

describe('CodexAdapter goal', () => {
  const goal = (over: Record<string, unknown> = {}) => ({
    threadId: 'T',
    objective: 'ship the login fix',
    status: 'active',
    tokenBudget: 10_000,
    tokensUsed: 1_234,
    timeUsedSeconds: 60,
    createdAt: 1,
    updatedAt: 2,
    ...over,
  });
  const lastCaps = (t: Awaited<ReturnType<typeof started>>) => t.of('session').at(-1)!.capabilities;
  const names = (t: Awaited<ReturnType<typeof started>>) => t.of('commands').at(-1)!.commands.map((c) => c.name);

  it('reads the goal at start: a thread that keeps goals lists /goal, with no goal event while there is none', async () => {
    const t = await started({ goal: {} });
    expect(t.sent('thread/goal/get')).toEqual([{ threadId: 'T' }]);
    expect(lastCaps(t).goal).toBe(true);
    expect(lastCaps(t).goalResume).toBe(true);
    expect(names(t)).toEqual(['rename', 'compact', 'goal', 'review', 'sk']);
    expect(t.of('commands').at(-1)!.commands.find((c) => c.name === 'goal')).toMatchObject({ argumentHint: '<objective> | clear | resume', source: 'builtin' });
    expect(t.of('goal')).toEqual([]);
  });

  it('sets the goal as the user, then follows codex reporting it, and clears it', async () => {
    const t = await started({ goal: {} });
    const note = await t.adapter.goal('set', '  ship the login fix ');
    expect(t.sent('thread/goal/set')).toEqual([{ threadId: 'T', objective: 'ship the login fix', origin: 'user' }]);
    expect(note).toBe('Goal set. Goal (active): ship the login fix');
    expect(t.of('goal').at(-1)!.goal).toEqual({ objective: 'ship the login fix', status: 'active', tokensUsed: 0, timeUsedSeconds: 0 });
    // Codex working toward it reports progress; the same report again publishes nothing.
    t.note('thread/goal/updated', { turnId: 'K', goal: goal() });
    t.note('thread/goal/updated', { turnId: 'K', goal: goal() });
    expect(t.of('goal').at(-1)!.goal).toEqual({ objective: 'ship the login fix', status: 'active', tokenBudget: 10_000, tokensUsed: 1_234, timeUsedSeconds: 60 });
    expect(t.of('goal')).toHaveLength(2);
    t.note('thread/goal/updated', { turnId: null, goal: goal({ status: 'budgetLimited' }) });
    expect(t.of('goal').at(-1)!.goal!.status).toBe('budgetLimited');
    // A read is codex's own answer, and is what the pane shows after it.
    expect(await t.adapter.goal('get')).toBe('Goal (active): ship the login fix');
    expect(t.of('goal').at(-1)!.goal!.status).toBe('active');
  });

  it('clears with origin user and says whether there was one; codex clearing it on its own clears the row', async () => {
    const t = await started({ goal: { current: goal() } });
    expect(await t.adapter.goal('clear')).toBe('Goal cleared.');
    expect(t.sent('thread/goal/clear')).toEqual([{ threadId: 'T', origin: 'user' }]);
    expect(t.of('goal').at(-1)!.goal).toBeNull();
    expect(await t.adapter.goal('clear')).toBe('No goal was set.');
    expect(await t.adapter.goal('get')).toBe('No goal is set.');
    await t.adapter.goal('set', 'again');
    t.note('thread/goal/cleared', {});
    expect(t.of('goal').at(-1)!.goal).toBeNull();
  });

  it('puts back the goal a resumed thread already has', async () => {
    const t = await started({ goal: { current: goal({ status: 'paused' }) } }, 'OLD');
    expect(t.sent('thread/goal/get')).toEqual([{ threadId: 'T' }]);
    expect(t.of('goal')).toEqual([{ type: 'goal', goal: { objective: 'ship the login fix', status: 'paused', tokenBudget: 10_000, tokensUsed: 1_234, timeUsedSeconds: 60 } }]);
    expect(lastCaps(t).goal).toBe(true);
  });

  it('puts back the goal on a view that attaches again to a running app-server', async () => {
    const fake = fakeCodex({ goal: { current: goal() } });
    brokerView.open = () => fake.spawn(['app-server'], '/nowhere/r');
    const events: AgentEvent[] = [];
    const adapter = new CodexAdapter({ spawn: fake.spawn });
    const client = {} as never;
    await adapter.start({ cwd: '/nowhere/r', resume: 'T', broker: { client, id: 'b', from: 0, override: null, fresh: false } }, (e) => events.push(e));
    await tick();
    expect(events.filter((e) => e.type === 'goal')).toEqual([{ type: 'goal', goal: expect.objectContaining({ objective: 'ship the login fix', status: 'active' }) }]);
  });

  it.each([
    ['the methods are unknown (method not found)', undefined],
    ['the methods are unknown (unknown variant, as 0.178 refuses one)', 'Invalid request: unknown variant `thread/goal/get`, expected one of `initialize`'],
    ['features.goals is off', 'goals feature is disabled'],
    ['the thread is ephemeral', 'ephemeral thread does not support goals: T'],
  ])('does not offer /goal, and says nothing at start, when %s', async (_why, refuse) => {
    const t = await started(refuse ? { goal: { refuse } } : {});
    expect(t.sent('thread/goal/get')).toHaveLength(1);
    expect(lastCaps(t).goal).toBe(false);
    expect(lastCaps(t).goalResume).toBe(false);
    expect(names(t)).not.toContain('goal');
    expect(t.of('goal')).toEqual([]);
    expect(t.of('notice').filter((n) => n.code === 'goal')).toEqual([]);
    await expect(t.adapter.goal('get')).rejects.toThrow(/does not keep goals/);
    expect(t.sent('thread/goal/get')).toHaveLength(1);
  });

  it("reports a refused call as codex said it and keeps /goal; a refusal that means no goals withdraws it with a notice", async () => {
    const t = await started({ goal: { refuseSet: 'goal objective must not be empty' } });
    await expect(t.adapter.goal('set', 'x')).rejects.toThrow('goal objective must not be empty');
    expect(lastCaps(t).goal).toBe(true);
    const off = await started({ goal: { current: goal(), refuseSet: 'goals feature is disabled' } });
    expect(off.of('goal')).toHaveLength(1);
    await expect(off.adapter.goal('set', 'x')).rejects.toThrow(/does not keep goals for this session \(goals feature is disabled\)/);
    expect(lastCaps(off).goal).toBe(false);
    expect(names(off)).not.toContain('goal');
    expect(off.of('goal').at(-1)!.goal).toBeNull();
    expect(off.of('notice').at(-1)).toMatchObject({ level: 'warn', code: 'goal' });
  });

  it.each(['paused', 'blocked', 'usageLimited', 'budgetLimited'])(
    'resumes a %s goal as the user: status active, no objective, after reading it from codex',
    async (status) => {
      const t = await started({ goal: { current: goal({ status }) } });
      const note = await t.adapter.goal('resume');
      // Read first (what codex holds, not what the view last heard), then the set with status only.
      expect(t.sent('thread/goal/get')).toEqual([{ threadId: 'T' }, { threadId: 'T' }]);
      expect(t.sent('thread/goal/set')).toEqual([{ threadId: 'T', status: 'active', origin: 'user' }]);
      expect(note).toBe('Goal resumed. Goal (active, 1,234 / 10,000 tokens): ship the login fix');
      expect(t.of('goal').at(-1)!.goal).toMatchObject({ objective: 'ship the login fix', status: 'active' });
    },
  );

  it.each([
    ['active', 'The goal is already active.'],
    ['complete', 'The goal is complete: set a new one with /goal <objective>.'],
    ['someNewStatus', 'A goal that is someNewStatus cannot be resumed from here.'],
  ])('refuses to resume a goal codex reports %s, and sends no set', async (status, why) => {
    const t = await started({ goal: { current: goal({ status }) } });
    await expect(t.adapter.goal('resume')).rejects.toThrow(why);
    expect(t.sent('thread/goal/set')).toEqual([]);
    // The refusal is not one that withdraws goals.
    expect(lastCaps(t).goal).toBe(true);
    expect(t.of('notice').filter((n) => n.code === 'goal')).toEqual([]);
  });

  it('resumes once for two resumes in flight together (the button and a typed /goal resume), then reads again', async () => {
    const t = await started({ goal: { current: goal({ status: 'blocked' }) } });
    const [a, b] = await Promise.all([t.adapter.goal('resume'), t.adapter.goal('resume')]);
    expect(a).toBe('Goal resumed. Goal (active, 1,234 / 10,000 tokens): ship the login fix');
    expect(b).toBe(a);
    expect(t.sent('thread/goal/set')).toHaveLength(1);
    expect(t.sent('thread/goal/get')).toHaveLength(2);
    // Settled: the next resume is its own, read from codex again (now active, so refused).
    await expect(t.adapter.goal('resume')).rejects.toThrow('The goal is already active.');
    expect(t.sent('thread/goal/get')).toHaveLength(3);
    expect(t.sent('thread/goal/set')).toHaveLength(1);
  });

  it('a second resume shares a refused one, and the next is free again', async () => {
    const t = await started({ goal: { current: goal({ status: 'complete' }) } });
    const both = await Promise.allSettled([t.adapter.goal('resume'), t.adapter.goal('resume')]);
    expect(both.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(t.sent('thread/goal/get')).toHaveLength(2);
    await expect(t.adapter.goal('resume')).rejects.toThrow('complete');
    expect(t.sent('thread/goal/get')).toHaveLength(3);
  });

  it("goes by codex's goal, not the view's: a goal the view still shows paused but codex runs is not resumed again", async () => {
    const t = await started({ goal: { current: goal() } });
    t.note('thread/goal/updated', { turnId: null, goal: goal({ status: 'paused' }) });
    expect(t.of('goal').at(-1)!.goal!.status).toBe('paused');
    await expect(t.adapter.goal('resume')).rejects.toThrow('The goal is already active.');
    expect(t.sent('thread/goal/set')).toEqual([]);
    expect(t.of('goal').at(-1)!.goal!.status).toBe('active');
  });

  it('says there is no goal to resume, and says so when codex ignored the status', async () => {
    const none = await started({ goal: {} });
    await expect(none.adapter.goal('resume')).rejects.toThrow('No goal is set: set one with /goal <objective>.');
    expect(none.sent('thread/goal/set')).toEqual([]);
    const old = await started({ goal: { current: goal({ status: 'paused' }), ignoreStatus: true } });
    await expect(old.adapter.goal('resume')).rejects.toThrow('Codex did not resume the goal: it is paused.');
    expect(old.of('goal').at(-1)!.goal!.status).toBe('paused');
  });

  it('withdraws /goal when the resume is refused as goals being off', async () => {
    const off = await started({ goal: { current: goal({ status: 'paused' }), refuseSet: 'goals feature is disabled' } });
    await expect(off.adapter.goal('resume')).rejects.toThrow(/does not keep goals for this session \(goals feature is disabled\)/);
    expect(lastCaps(off).goal).toBe(false);
    expect(lastCaps(off).goalResume).toBe(false);
  });

  it("ignores a subagent thread's goal", async () => {
    const t = await started({ goal: {} });
    t.note('item/started', { item: { type: 'collabAgentToolCall', id: 'sp', tool: 'spawnAgent', status: 'inProgress', senderThreadId: 'T', receiverThreadIds: ['C'], prompt: 'p', agentsStates: {} } });
    t.session.push({ method: 'thread/goal/updated', params: { threadId: 'C', turnId: null, goal: goal({ threadId: 'C' }) } });
    expect(t.of('goal')).toEqual([]);
  });

  it('lists /goal once a goal is reported after a read that failed for another reason', async () => {
    const t = await started({ goal: { refuse: 'internal error' } });
    expect(lastCaps(t).goal).toBe(false);
    t.note('thread/goal/updated', { turnId: null, goal: goal() });
    expect(lastCaps(t).goal).toBe(true);
    expect(names(t)).toContain('goal');
    expect(t.of('goal')).toHaveLength(1);
  });
});

describe('CodexAdapter review', () => {
  const lastCaps = (t: Awaited<ReturnType<typeof started>>) => t.of('session').at(-1)!.capabilities;
  const names = (t: Awaited<ReturnType<typeof started>>) => t.of('commands').at(-1)!.commands.map((c) => c.name);
  const failed = (t: Awaited<ReturnType<typeof started>>) => t.of('turn').filter((e) => e.outcome === 'failed');

  it('lists /review and runs a typed /review as review/start, a turn of its own on the thread', async () => {
    const t = await started();
    expect(lastCaps(t).review).toBe(true);
    expect(names(t)).toContain('review');
    t.adapter.send('/review');
    await tick();
    expect(t.sent('review/start')).toEqual([{ threadId: 'T', target: { type: 'uncommittedChanges' }, delivery: 'inline' }]);
    expect(t.sent('turn/start')).toEqual([]);
    expect(t.of('turn')).toEqual([{ type: 'turn', phase: 'started', turnId: 'R' }]);
    // As codex 0.178 does (probed): the review's items name its turn, an inner turn runs it, the review's turn completes.
    t.note('item/started', { turnId: 'R', item: { type: 'enteredReviewMode', id: 'e', review: 'current changes' } });
    t.note('item/completed', { turnId: 'R', item: { type: 'enteredReviewMode', id: 'e', review: 'current changes' } });
    t.note('turn/started', { turn: { id: 'IN', rootTurnId: 'R' } });
    t.note('item/completed', { turnId: 'R', item: { type: 'exitedReviewMode', id: 'x', review: '- **P1** a bug in `a.ts`' } });
    t.note('item/completed', { turnId: 'R', item: { type: 'agentMessage', id: 'm', text: '- **P1** a bug in `a.ts`' } });
    t.note('turn/completed', { turn: { id: 'R', rootTurnId: 'R', status: 'completed' } });
    // The latest of each row.
    expect([...new Map(t.of('item').map((e) => [e.item.id, e.item])).values()]).toMatchObject([
      { id: 'e', kind: 'tool', title: 'Code review: current changes', status: 'completed' },
      { id: 'x', kind: 'tool', title: 'Code review finished', output: '- **P1** a bug in `a.ts`' },
      { id: 'm', kind: 'message' },
    ]);
    // One run: started and ended once, under the review's turn.
    expect(t.of('turn')).toEqual([
      { type: 'turn', phase: 'started', turnId: 'R' },
      { type: 'turn', phase: 'ended', turnId: 'R', outcome: 'ok' },
    ]);
  });

  it("interrupts the review's inner turn (the one codex accepts) and refuses a message into the running review", async () => {
    const t = await started();
    // The inner turn may be reported before the reply: still one run.
    t.adapter.send('/review');
    t.note('turn/started', { turn: { id: 'IN', rootTurnId: 'R' } });
    await tick();
    expect(t.of('turn')).toEqual([{ type: 'turn', phase: 'started', turnId: 'R' }]);
    await expect(t.adapter.steer('look at b.ts too')).rejects.toThrow(/no message into a running review/);
    await t.adapter.interrupt();
    expect(t.sent('turn/interrupt')).toEqual([{ threadId: 'T', turnId: 'IN' }]);
    t.note('turn/completed', { turn: { id: 'R', status: 'interrupted' } });
    // A later ordinary turn is interrupted by its own id.
    t.adapter.send('go');
    await tick();
    await t.adapter.interrupt();
    expect(t.sent('turn/interrupt').at(-1)).toEqual({ threadId: 'T', turnId: 'U' });
  });

  it('sends the target the line names: a base branch, a commit, or instructions', async () => {
    const t = await started();
    for (const text of ['/review uncommitted', '/review base main', '/review commit abc1234', '/review focus on the error handling']) {
      t.adapter.send(text);
      await tick();
      t.note('turn/completed', { turn: { id: 'R', status: 'completed' } });
    }
    expect(t.sent('review/start').map((p) => (p as { target: unknown }).target)).toEqual([
      { type: 'uncommittedChanges' },
      { type: 'baseBranch', branch: 'main' },
      { type: 'commit', sha: 'abc1234', title: null },
      { type: 'custom', instructions: 'focus on the error handling' },
    ]);
  });

  it('refuses a branch or commit that is none, sending nothing', async () => {
    const t = await started();
    t.adapter.send('/review base --output=/tmp/x');
    t.adapter.send('/review commit HEAD~1');
    t.adapter.send('/review base');
    await tick();
    expect(t.sent('review/start')).toEqual([]);
    expect(failed(t).map((e) => e.error)).toEqual([
      'Not a branch name: --output=/tmp/x. The review was not started.',
      'Not a commit id: HEAD~1. The review was not started.',
      'Name the base branch: /review base <branch>. The review was not started.',
    ]);
  });

  it('refuses a review while a stricter permissions change waits for the next message; a looser one does not hold it', async () => {
    const t = await started();
    await t.adapter.setSetting('permissions', 'read-only');
    t.adapter.send('/review');
    await tick();
    expect(t.sent('review/start')).toEqual([]);
    expect(failed(t).at(-1)!.error).toMatch(/applies from the next message, and a review is not one/);
    await t.adapter.setSetting('permissions', 'full-access');
    t.adapter.send('/review');
    await tick();
    expect(t.sent('review/start')).toHaveLength(1);
  });

  it('withdraws /review with a notice when codex does not know the method; /review is then plain text', async () => {
    const message = 'Invalid request: unknown variant `review/start`, expected one of `initialize`, `thread/start`';
    const t = await started({ reviewError: { code: -32600, message } });
    t.adapter.send('/review');
    await tick();
    expect(failed(t).at(-1)!.error).toMatch(/does not support reviews from the pane/);
    expect(lastCaps(t).review).toBe(false);
    expect(names(t)).not.toContain('review');
    expect(t.of('notice').at(-1)).toMatchObject({ level: 'warn', code: 'review' });
    t.adapter.send('/review');
    await tick();
    expect(t.sent('review/start')).toHaveLength(1);
    expect(t.sent('turn/start')).toMatchObject([{ input: [{ type: 'text', text: '/review' }] }]);
  });

  it('reports any other refusal as codex said it, and keeps offering /review', async () => {
    const t = await started({ reviewError: { code: -32600, message: 'not a git repository' } });
    t.adapter.send('/review');
    await tick();
    expect(failed(t).at(-1)!.error).toBe('Could not start the review: not a git repository');
    expect(lastCaps(t).review).toBe(true);
    expect(names(t)).toContain('review');
  });

  it('holds a Stop pressed after the reply but before the inner turn runs, and sends it to the inner turn', async () => {
    const t = await started();
    t.adapter.send('/review');
    await tick();
    expect(t.of('turn')).toEqual([{ type: 'turn', phase: 'started', turnId: 'R' }]);
    // Codex refuses every interrupt here (its review reads git first): nothing is sent yet, and nothing fails.
    await t.adapter.interrupt();
    expect(t.sent('turn/interrupt')).toEqual([]);
    t.note('turn/started', { turn: { id: 'IN', rootTurnId: 'R' } });
    await tick();
    expect(t.sent('turn/interrupt')).toEqual([{ threadId: 'T', turnId: 'IN' }]);
    expect(t.of('error')).toEqual([]);
    expect(t.of('turn')).toHaveLength(1);
  });

  it('takes a turn as an inner one only for the review that runs', async () => {
    const t = await started();
    // No review: a turn naming another root is a turn of its own.
    t.note('turn/started', { turn: { id: 'K', rootTurnId: 'Z' } });
    t.note('turn/completed', { turn: { id: 'K', status: 'completed' } });
    // A review runs: a turn under another root is not its inner turn.
    t.adapter.send('/review');
    await tick();
    t.note('turn/started', { turn: { id: 'Q', rootTurnId: 'ELSE' } });
    expect(t.of('turn').filter((e) => e.phase === 'started').map((e) => e.turnId)).toEqual(['K', 'R', 'Q']);
  });

  it("stops a subagent of a running review on its own thread only, and leaves the review's run and its Stop alone", async () => {
    const t = await started();
    t.adapter.send('/review');
    await tick();
    t.note('turn/started', { turn: { id: 'IN', rootTurnId: 'R' } });
    t.note('item/started', { turnId: 'R', item: { id: 'a', type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'inProgress', receiverThreadIds: ['C'], prompt: null, model: null } });
    // A child turn naming the review as its root is the subagent's, never the review's inner turn.
    t.note('turn/started', { threadId: 'C', turn: { id: 'c1', rootTurnId: 'R' } });
    await t.adapter.stopSubagent('a');
    expect(t.sent('turn/interrupt')).toEqual([{ threadId: 'C', turnId: 'c1' }]);
    t.note('turn/completed', { threadId: 'C', turn: { id: 'c1', status: 'interrupted' } });
    expect(t.of('item').filter((e) => e.item.id === 'a').at(-1)!.item.status).toBe('interrupted');
    expect(t.of('turn')).toEqual([{ type: 'turn', phase: 'started', turnId: 'R' }]);
    // The review's own Stop still goes to its inner turn.
    await t.adapter.interrupt();
    expect(t.sent('turn/interrupt').at(-1)).toEqual({ threadId: 'T', turnId: 'IN' });
  });

  it("declines an approval of the review's inner turn on Stop", async () => {
    const t = await started();
    t.adapter.send('/review');
    await tick();
    t.note('turn/started', { turn: { id: 'IN', rootTurnId: 'R' } });
    t.ask(7, 'item/commandExecution/requestApproval', { turnId: 'IN', itemId: 'c', command: 'git diff', cwd: '/nowhere/r' });
    const requestId = t.of('approval').at(-1)!.requestId;
    await t.adapter.interrupt();
    expect(t.of('resolved')).toEqual([{ type: 'resolved', requestId, outcome: 'declined' }]);
    expect(t.reply(7)).toMatchObject({ result: { decision: 'decline' } });
  });

  it('refuses a review while a stricter reviewer or approval policy alone waits for the next message', async () => {
    // Auto-review -> Ask for approval: only the reviewer changes.
    const reviewer = await started({}, undefined, '/nowhere/r', { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' });
    await reviewer.adapter.setSetting('permissions', 'ask');
    reviewer.adapter.send('/review');
    await tick();
    expect(reviewer.sent('review/start')).toEqual([]);
    expect(failed(reviewer).at(-1)!.error).toMatch(/a review is not one/);
    // Custom (never, workspace-write, user) -> Ask for approval: only the policy changes.
    const policy = await started({}, undefined, '/nowhere/r', { approvalPolicy: 'never', sandbox: 'workspace-write' });
    await policy.adapter.setSetting('permissions', 'ask');
    policy.adapter.send('/review');
    await tick();
    expect(policy.sent('review/start')).toEqual([]);
    expect(failed(policy).at(-1)!.error).toMatch(/a review is not one/);
  });

  it('does not steer a /review into a running turn', async () => {
    const t = await started();
    t.adapter.send('go');
    await tick();
    await expect(t.adapter.steer('/review')).rejects.toThrow(/turn of its own/);
    expect(t.sent('turn/steer')).toEqual([]);
  });
});

describe('CodexAdapter turn diff', () => {
  const diff = (n: number) =>
    [
      'diff --git a/src/a.ts b/src/a.ts',
      'index 1..2 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,2 +1,2 @@',
      '-old',
      '--- a removed line that starts with dashes',
      '+new',
      ...(n > 1 ? ['diff --git a/b.md b/b.md', 'new file mode 100644', '--- /dev/null', '+++ b/b.md', '@@ -0,0 +1 @@', '+hello'] : []),
    ].join('\n');

  it('shows what the turn changed once, after its own steps, from the latest diff codex sent', async () => {
    const t = await started();
    t.adapter.send('go');
    await tick();
    t.note('turn/started', { turn: { id: 'U' } });
    t.note('turn/diff/updated', { turnId: 'U', diff: diff(1) });
    t.note('turn/diff/updated', { turnId: 'U', diff: diff(2) });
    expect(t.of('item')).toEqual([]);
    t.note('turn/completed', { turn: { id: 'U', status: 'completed' } });
    const at = t.events.findIndex((e) => e.type === 'item');
    expect(t.events[at + 1]).toMatchObject({ type: 'turn', phase: 'ended', turnId: 'U' });
    expect(t.of('item')).toHaveLength(1);
    expect(t.of('item')[0]!.item).toEqual({
      id: 'turn-diff:U',
      kind: 'file-change',
      // The row counts the files itself ("2 files"): the title does not repeat it.
      title: 'Changed in this turn: +2 -2',
      status: 'completed',
      paths: ['src/a.ts', 'b.md'],
      output: diff(2),
      meta: { turnDiff: true, files: 2, added: 2, removed: 2 },
    });
  });

  it("ignores a subagent's diff, another turn's diff and an empty one", async () => {
    const t = await started();
    t.note('item/started', { item: { type: 'collabAgentToolCall', id: 'sp', tool: 'spawnAgent', status: 'inProgress', receiverThreadIds: ['C'], prompt: 'p', model: null } });
    t.note('turn/started', { turn: { id: 'U' } });
    t.note('turn/diff/updated', { threadId: 'C', turnId: 'U', diff: diff(1) });
    t.note('turn/completed', { turn: { id: 'U', status: 'completed' } });
    t.note('turn/started', { turn: { id: 'V' } });
    t.note('turn/diff/updated', { turnId: 'OTHER', diff: diff(1) });
    t.note('turn/completed', { turn: { id: 'V', status: 'completed' } });
    t.note('turn/started', { turn: { id: 'W' } });
    t.note('turn/diff/updated', { turnId: 'W', diff: '  \n' });
    t.note('turn/completed', { turn: { id: 'W', status: 'interrupted' } });
    expect(t.of('item').filter((e) => e.item.kind === 'file-change')).toEqual([]);
  });

  it('shows the diff of an interrupted turn too', async () => {
    const t = await started();
    t.note('turn/started', { turn: { id: 'U' } });
    t.note('turn/diff/updated', { turnId: 'U', diff: diff(1) });
    t.note('turn/completed', { turn: { id: 'U', status: 'interrupted' } });
    expect(t.of('item').at(-1)!.item).toMatchObject({ id: 'turn-diff:U', title: 'Changed in this turn: src/a.ts, +1 -2' });
  });
});

describe('CodexAdapter reasoning summary', () => {
  const setting = (t: Awaited<ReturnType<typeof started>>, id: string) => t.of('settings').at(-1)!.settings.find((x) => x.id === id);
  const sendOne = async (t: Awaited<ReturnType<typeof started>>) => {
    t.adapter.send('go');
    await tick();
    const sent = t.sent('turn/start').at(-1)!;
    t.note('turn/completed', { turn: { id: 'U', status: 'completed' } });
    return sent;
  };

  it('offers the reasoning summary for a model with reasoning, names what runs, and sends a choice once', async () => {
    const t = await started();
    await t.adapter.setModel('gpt-c');
    expect(setting(t, 'summary')).toMatchObject({
      label: 'Reasoning summary',
      current: 'auto',
      note: 'Applies from the next message',
    });
    expect(setting(t, 'summary')!.choices.map((c) => c.label)).toEqual(['Auto (not reported)', 'Concise', 'Detailed', 'None']);
    expect(await sendOne(t)).not.toHaveProperty('summary');
    await t.adapter.setSetting('summary', 'detailed');
    expect(setting(t, 'summary')!.current).toBe('detailed');
    expect(await sendOne(t)).toMatchObject({ summary: 'detailed' });
    // Codex keeps an accepted one: not sent again.
    expect(await sendOne(t)).not.toHaveProperty('summary');
    await expect(t.adapter.setSetting('summary', 'verbose')).rejects.toThrow(/not on offer/);
    // A model without reasoning offers none and sends none.
    await t.adapter.setModel('gpt-b');
    expect(setting(t, 'summary')).toBeUndefined();
    expect(await sendOne(t)).not.toHaveProperty('summary');
  });

  it("shows codex's configured summary on a new thread and what the thread reports later; never writes codex config", async () => {
    const t = await started({ config: { model_reasoning_summary: 'concise' } });
    await t.adapter.setModel('gpt-c');
    expect(setting(t, 'summary')).toMatchObject({ current: 'concise' });
    expect(setting(t, 'summary')!.choices.map((c) => c.label)).toEqual(['Auto', 'Concise', 'Detailed', 'None']);
    t.note('thread/settings/updated', { threadSettings: { summary: 'none' } });
    expect(setting(t, 'summary')!.current).toBe('none');
    // An unknown reported value is named as it is.
    t.note('thread/settings/updated', { threadSettings: { summary: 'brief' } });
    expect(setting(t, 'summary')!.current).toBe('brief');
    const methods = t.session.sent.map((m) => m.method);
    expect(methods).not.toContain('config/value/write');
    expect(methods).not.toContain('config/batchWrite');
  });

  it("does not claim the configured summary for a resumed thread, which keeps what it recorded", async () => {
    const t = await started({ config: { model_reasoning_summary: 'concise' } }, 'OLD');
    await t.adapter.setModel('gpt-c');
    expect(setting(t, 'summary')).toMatchObject({ current: 'auto' });
    expect(setting(t, 'summary')!.choices[0]!.label).toBe('Auto (not reported)');
    t.note('thread/settings/updated', { threadSettings: { summary: 'detailed' } });
    expect(setting(t, 'summary')!.current).toBe('detailed');
  });
});

describe('CodexAdapter: images in a prompt', () => {
  const shot = { mimeType: 'image/png' as const, data: 'iVBORw0KGgo=', name: 'shot.png' };
  const withText = { model: 'gpt-text', displayName: 'Text', description: '', hidden: false, inputModalities: ['text'] };
  const withImage = { model: 'gpt-vision', displayName: 'Vision', description: '', hidden: false, inputModalities: ['text', 'image'] };

  it('sends each image as an `image` input with a data URL before the text, on a local or remote host alike', async () => {
    const { adapter, sent } = await started();
    adapter.send('what is this?', [shot]);
    await tick();
    expect((sent('turn/start')[0] as { input: unknown }).input).toEqual([
      { type: 'image', url: 'data:image/png;base64,iVBORw0KGgo=' },
      { type: 'text', text: 'what is this?', text_elements: [] },
    ]);
    adapter.send('/sk look', [shot]);
    await tick();
    expect((sent('turn/start')[1] as { input: unknown }).input).toEqual([
      { type: 'skill', name: 'sk', path: '/s' },
      { type: 'image', url: 'data:image/png;base64,iVBORw0KGgo=' },
      { type: 'text', text: 'look', text_elements: [] },
    ]);
    expect(codexImageInputs(undefined)).toEqual([]);
  });

  it('refuses a /review with images: review/start takes no input', async () => {
    const { adapter, sent } = await started();
    expect(() => adapter.send('/review', [shot])).toThrow('a review takes no images');
    await tick();
    expect(sent('review/start')).toEqual([]);
    expect(sent('turn/start')).toEqual([]);
  });

  it('steers images into the running turn', async () => {
    const { adapter, sent } = await started();
    adapter.send('go');
    await tick();
    await adapter.steer!('and this', [shot]);
    expect((sent('turn/steer')[0] as { input: unknown }).input).toEqual([
      { type: 'image', url: 'data:image/png;base64,iVBORw0KGgo=' },
      { type: 'text', text: 'and this', text_elements: [] },
    ]);
  });

  it('takes images unless the model in use lists its input kinds without `image`', async () => {
    const { adapter, of } = await started({ extraModels: [withText, withImage] });
    await tick();
    // The thread's own model is not listed, and a listing without the field does not say no.
    expect(adapter.capabilities().images).toBe(true);
    await adapter.setModel('gpt-text');
    expect(adapter.capabilities().images).toBe(false);
    expect(of('session').at(-1)!.capabilities.images).toBe(false);
    await adapter.setModel('gpt-vision');
    expect(of('session').at(-1)!.capabilities.images).toBe(true);
    await adapter.setModel('gpt-b');
    expect(adapter.capabilities().images).toBe(true);
  });

  it('replays an image of a stored message as a placeholder, never its data URL or path', () => {
    const rows = historyRows([
      {
        id: 'u1',
        type: 'userMessage',
        content: [
          { type: 'image', url: 'data:image/webp;base64,UklGRgAAAABXRUJQ' },
          { type: 'localImage', path: '/Users/me/private/shot.png' } as never,
          { type: 'text', text: 'see these' },
        ],
      },
      { id: 'u2', type: 'userMessage', content: [{ type: 'image', url: 'data:image/png;base64,iVBORw0KGgo=' }] },
    ]);
    expect(rows).toEqual([
      { type: 'user', text: 'see these', images: [{ mimeType: 'image/webp' }, {}] },
      { type: 'user', text: '', images: [{ mimeType: 'image/png' }] },
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/base64|private/);
  });
});

describe('CodexAdapter MCP sign-in and input', () => {
  const FORM = {
    type: 'object',
    properties: { env: { type: 'string', title: 'Environment', enum: ['dev', 'prod'] }, note: { type: 'string' } },
    required: ['env'],
  };
  const SIGNED_OUT = [{ name: 'linear', runtimeStatus: null, pluginId: null, authStatus: 'notLoggedIn' }];
  const viaBroker = async (opts: Parameters<typeof fakeCodex>[0], client: Record<string, unknown>, open?: (url: string) => Promise<void>) => {
    const fake = fakeCodex(opts);
    brokerView.open = () => fake.spawn(['app-server'], '/nowhere/r');
    const events: AgentEvent[] = [];
    const opened: string[] = [];
    const adapter = new CodexAdapter({ spawn: fake.spawn, openUrl: open ?? (async (url) => void opened.push(url)) });
    await adapter.start({ cwd: '/nowhere/r', broker: { client: client as never, id: 'b', from: 0, override: null, fresh: true } }, (e) => events.push(e));
    await tick();
    brokerView.open = null;
    const session = fake.spawns[0]!;
    const of = <T extends AgentEvent['type']>(t: T) => events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === t);
    const ask = (id: number, method: string, params: Record<string, unknown> = {}) => session.push({ id, method, params: { threadId: 'T', ...params } });
    const note = (method: string, params: Record<string, unknown>) => session.push({ method, params });
    const reply = (id: number) => session.sent.find((m) => m.id === id && !m.method);
    const sent = (m: string) => session.sent.filter((x) => x.method === m).map((x) => x.params);
    const mcpState = () => of('session').at(-1)!.setup.mcp.filter((m) => m.name !== 'off');
    return { adapter, events, of, ask, note, reply, sent, opened, mcpState };
  };

  it('a form elicitation is a question card; its answers go back as the content codex expects', async () => {
    const t = await viaBroker({}, { remote: true });
    t.ask(61, 'mcpServer/elicitation/request', { serverName: 'deploy', message: 'Where?', mode: 'form', requestedSchema: FORM, _meta: null, turnId: null });
    const q = t.of('question')[0]!;
    expect(q).toMatchObject({ title: 'MCP server "deploy" asks', detail: 'Where?' });
    expect(q.questions.map((x) => [x.header, x.optional === true])).toEqual([['Environment', false], ['note', true]]);
    expect(() => t.adapter.answer(q.requestId, { f0: ['staging'] })).toThrow(/not one of the choices/);
    expect(t.reply(61)).toBeUndefined();
    t.adapter.answer(q.requestId, { f0: ['prod'] });
    expect(t.reply(61)!.result).toEqual({ action: 'accept', content: { env: 'prod' }, _meta: null });
    await t.adapter.stop();
  });

  it('the openai form modes are offered for Decline only, even with a schema the card could show', async () => {
    const t = await viaBroker({}, { remote: false });
    t.ask(62, 'mcpServer/elicitation/request', { serverName: 's', message: 'm', mode: 'openai/form', requestedSchema: FORM, _meta: null });
    t.ask(66, 'mcpServer/elicitation/request', { serverName: 's', message: 'm', mode: 'openaiForm', requestedSchema: FORM, _meta: null });
    expect(t.of('question')).toEqual([]);
    expect(t.of('approval').map((a) => [a.kind, a.choices.length])).toEqual([
      ['unsupported', 0],
      ['unsupported', 0],
    ]);
    t.adapter.decline(t.of('approval')[0]!.requestId);
    expect(t.reply(62)!.result).toEqual({ action: 'decline', content: null, _meta: null });
    await t.adapter.stop();
  });

  it("a URL elicitation shows the checked address apart from the server's text, and accepts only once the page opened", async () => {
    let release!: () => void;
    const opened: string[] = [];
    const t = await viaBroker({}, { remote: true }, (url) =>
      new Promise<void>((r) => {
        opened.push(url);
        release = r;
      }),
    );
    // The server's own text tries to pass for the address line and push the real one out of view.
    const message = `Pay\nOpens: https://bank.example${'\n\u2800'.repeat(30)}`;
    t.ask(63, 'mcpServer/elicitation/request', { serverName: 's', message, mode: 'url', url: 'https://pay.example/c?token=SECRET', elicitationId: 'e', _meta: null });
    const card = t.of('approval')[0]!;
    expect(card).toMatchObject({ kind: 'open-url', link: { url: 'https://pay.example/c?token=SECRET', host: 'pay.example', punycode: false } });
    expect(card.detail).toBe('Pay\nOpens: https://bank.example');
    expect(card.detail).not.toContain('pay.example');
    expect(opened).toEqual([]);
    t.adapter.approve(card.requestId, 'open');
    await tick();
    expect(opened).toEqual(['https://pay.example/c?token=SECRET']);
    expect(t.reply(63)).toBeUndefined();
    release();
    await tick();
    expect(t.reply(63)!.result).toEqual({ action: 'accept', content: null, _meta: null });
    expect(JSON.stringify(t.of('notice'))).not.toContain('SECRET');
    await t.adapter.stop();
  });

  it('Decline opens nothing, and a page that could not be opened answers cancel, never accept', async () => {
    const t = await viaBroker({}, { remote: false });
    t.ask(64, 'mcpServer/elicitation/request', { serverName: 's', message: 'm', mode: 'url', url: 'https://a.example/x', elicitationId: 'e', _meta: null });
    t.adapter.approve(t.of('approval')[0]!.requestId, 'decline');
    await tick();
    expect(t.opened).toEqual([]);
    expect(t.reply(64)!.result).toEqual({ action: 'decline', content: null, _meta: null });
    await t.adapter.stop();
    const failing = await viaBroker({}, { remote: false }, async () => {
      throw new Error('no browser');
    });
    failing.ask(65, 'mcpServer/elicitation/request', { serverName: 's', message: 'm', mode: 'url', url: 'https://a.example/y', elicitationId: 'e', _meta: null });
    failing.adapter.approve(failing.of('approval')[0]!.requestId, 'open');
    await tick();
    expect(failing.reply(65)!.result).toEqual({ action: 'cancel', content: null, _meta: null });
    expect(failing.of('notice').some((n) => n.code === 'elicitation')).toBe(true);
    await failing.adapter.stop();
  });

  it("loopback http opens only for a session on this computer: a remote session's loopback is its host's", async () => {
    for (const remote of [true, false]) {
      const t = await viaBroker({}, { remote });
      t.ask(67, 'mcpServer/elicitation/request', { serverName: 's', message: 'm', mode: 'url', url: 'http://127.0.0.1:9/cb', elicitationId: 'e', _meta: null });
      expect(t.of('approval')[0]!.kind).toBe(remote ? 'unsupported' : 'open-url');
      await t.adapter.stop();
    }
  });

  it('lists sign-in as unsupported only for a session on another host', async () => {
    const remote = await viaBroker({}, { remote: true });
    const local = await viaBroker({}, { remote: false });
    const signIn = (t: typeof remote) => t.of('session').at(-1)!.setup.unsupported.filter((u) => /sign-in/.test(u));
    expect(signIn(remote)).toEqual(['MCP server sign-in (the session runs on another host)']);
    expect(signIn(local)).toEqual([]);
    await remote.adapter.stop();
    await local.adapter.stop();
  });

  it('signs in to a signed-out server on this computer on the click, opening the page codex gives', async () => {
    const t = await viaBroker(
      { mcp: SIGNED_OUT, oauthLogin: { authorizationUrl: 'https://idp.example/authorize?state=SECRET', loginId: 'L1' } },
      { remote: false },
    );
    expect(t.adapter.capabilities().mcpSignIn).toBe(true);
    expect(t.mcpState()).toEqual([{ name: 'linear', state: 'needs sign-in' }]);
    expect(t.sent('mcpServer/oauth/login')).toEqual([]);
    await t.adapter.mcpAction('linear', 'sign-in');
    expect(t.sent('mcpServer/oauth/login')).toEqual([{ name: 'linear', threadId: 'T' }]);
    expect(t.opened).toEqual(['https://idp.example/authorize?state=SECRET']);
    expect(t.mcpState()).toEqual([{ name: 'linear', state: 'signing in' }]);
    expect(JSON.stringify(t.events)).not.toContain('SECRET');
    await expect(t.adapter.mcpAction('linear', 'sign-in')).rejects.toThrow(/already waiting/);
    expect(t.opened).toHaveLength(1);
    // Another login's completion is not this one's.
    t.note('mcpServer/oauthLogin/completed', { name: 'linear', threadId: 'T', loginId: 'OTHER', success: true });
    await tick();
    expect(t.mcpState()).toEqual([{ name: 'linear', state: 'signing in' }]);
    t.note('mcpServer/oauthLogin/completed', { name: 'linear', threadId: 'T', loginId: 'L1', success: true });
    await tick();
    expect(t.mcpState()).toEqual([{ name: 'linear', state: 'listed' }]);
    expect(t.of('notice').map((n) => n.text)).toContain('Signed in to MCP server "linear"');
    await t.adapter.stop();
  });

  it("a login codex refuses is said without the address in codex's error, and leaves the server signed out", async () => {
    const t = await viaBroker({ mcp: SIGNED_OUT, oauthError: 'could not reach https://idp.example/register?client_secret=SECRET' }, { remote: false });
    const err = await t.adapter.mcpAction('linear', 'sign-in').then(
      () => null,
      (e: unknown) => (e as Error).message,
    );
    expect(err).toBe('could not reach https://idp.example');
    expect(t.opened).toEqual([]);
    expect(t.mcpState()).toEqual([{ name: 'linear', state: 'needs sign-in' }]);
    await t.adapter.stop();
  });

  it('a failed sign-in says why without the address details, and can be tried again', async () => {
    const t = await viaBroker({ mcp: SIGNED_OUT, oauthLogin: { authorizationUrl: 'https://idp.example/a', loginId: 'L1' } }, { remote: false });
    await t.adapter.mcpAction('linear', 'sign-in');
    t.note('mcpServer/oauthLogin/completed', { name: 'linear', threadId: 'T', loginId: 'L1', success: false, error: 'callback https://idp.example/cb?code=SECRET timed out' });
    await tick();
    expect(t.mcpState()).toEqual([{ name: 'linear', state: 'needs sign-in' }]);
    expect(t.of('notice').at(-1)!.text).toBe('The sign-in to MCP server "linear" did not finish: callback https://idp.example timed out');
    expect(JSON.stringify(t.events)).not.toContain('SECRET');
    await t.adapter.mcpAction('linear', 'sign-in');
    expect(t.sent('mcpServer/oauth/login')).toHaveLength(2);
    await t.adapter.stop();
  });

  it('refuses a sign-in it cannot do: another host, a server that is signed in, a page that is not https', async () => {
    const remote = await viaBroker({ mcp: SIGNED_OUT, oauthLogin: { authorizationUrl: 'https://idp.example/a' } }, { remote: true });
    expect(remote.adapter.capabilities().mcpSignIn).toBe(false);
    await expect(remote.adapter.mcpAction('linear', 'sign-in')).rejects.toThrow(/cannot sign in/);
    expect(remote.sent('mcpServer/oauth/login')).toEqual([]);
    await remote.adapter.stop();
    const local = await viaBroker({ mcp: [...SIGNED_OUT, { name: 'ok', runtimeStatus: null, pluginId: null, authStatus: 'oAuth' }], oauthLogin: { authorizationUrl: 'http://idp.example/a' } }, { remote: false });
    await expect(local.adapter.mcpAction('ok', 'sign-in')).rejects.toThrow(/does not need a sign-in/);
    await expect(local.adapter.mcpAction('linear', 'sign-in')).rejects.toThrow(/only an https address/);
    expect(local.opened).toEqual([]);
    expect(local.mcpState()).toContainEqual({ name: 'linear', state: 'needs sign-in' });
    await expect(local.adapter.mcpAction('linear', 'enable')).rejects.toThrow(/cannot change MCP servers/);
    await local.adapter.stop();
    // Without a helper (and so without an opener in a test) there is no sign-in at all.
    const plain = await started({ mcp: SIGNED_OUT });
    expect(plain.adapter.capabilities().mcpSignIn).toBe(false);
  });

  it('searches the session directory for a mention through the helper', async () => {
    const files = vi.fn(async () => ({ files: [{ path: 'src/a.ts', dir: false }], truncated: true }));
    const t = await viaBroker({}, { remote: true, files });
    expect(t.adapter.capabilities().fileMentions).toBe(true);
    expect(await t.adapter.searchFiles('a')).toEqual({ files: [{ path: 'src/a.ts', dir: false }], truncated: true });
    expect(files).toHaveBeenCalledWith('/nowhere/r', 'a');
    await t.adapter.stop();
    const plain = await started();
    expect(plain.adapter.capabilities().fileMentions).toBe(false);
  });
});

describe('CodexAdapter rewind (thread/revert)', () => {
  const msg = (id: string, text: string) => ({ type: 'userMessage', id, content: [{ type: 'text', text }] });
  const reply = (id: string) => ({ type: 'agentMessage', id, text: 'ok' });
  // Three turns: A (a message), B (a message, then one steered into it), C (a message).
  const thread = [msg('a', 'first'), reply('ra'), msg('b', 'second'), msg('b2', 'steered'), reply('rb'), msg('c', 'third'), reply('rc')];
  const turnOf = (item: Record<string, unknown>) => ({ a: 'A', ra: 'A', b: 'B', b2: 'B', rb: 'B', c: 'C', rc: 'C' })[item['id'] as string]!;
  const lastCaps = (t: Awaited<ReturnType<typeof started>>) => t.of('session').at(-1)!.capabilities;

  it('history rows that start their turn carry it as the point; one folded into a turn carries none', async () => {
    const t = await started({ thread, turnOf }, 'T');
    expect(lastCaps(t).rewind).toBe('history');
    expect(t.of('user')).toEqual([
      { type: 'user', text: 'first', point: 'A' },
      { type: 'user', text: 'second', point: 'B' },
      { type: 'user', text: 'steered' },
      { type: 'user', text: 'third', point: 'C' },
    ]);
  });

  it("the oldest row of a read whose earlier item was not read gets no point", async () => {
    const long = Array.from({ length: 250 }, (_, i) => (i % 2 ? reply(`r${i}`) : msg(`m${i}`, `say ${i}`)));
    const t = await started({ thread: long, turnOf: (item) => `T${Math.floor(Number(String(item['id']).slice(1)) / 2)}` }, 'T');
    const users = t.of('user');
    expect(users[0]).not.toHaveProperty('point');
    expect(users.slice(1).every((u) => u.point !== undefined)).toBe(true);
  });

  it('a preview counts the turns from the point on and sends nothing; an apply reverts and says what it removed', async () => {
    const t = await started({ thread, turnOf }, 'T');
    expect(await t.adapter.rewind('B', 'preview')).toEqual({ kind: 'history', turns: 2 });
    expect(t.sent('thread/revert')).toEqual([]);
    await expect(t.adapter.rewind('X', 'preview')).rejects.toThrow(/not start a turn/);
    // What the user confirmed no longer holds (a turn more since): nothing is sent.
    await expect(t.adapter.rewind('B', 'apply', { kind: 'history', turns: 1 })).rejects.toThrow(/changed since you confirmed/);
    await expect(t.adapter.rewind('B', 'apply')).rejects.toThrow(/changed since you confirmed/);
    expect(t.sent('thread/revert')).toEqual([]);
    expect(await t.adapter.rewind('B', 'apply', { kind: 'history', turns: 2 })).toEqual({ kind: 'history', turns: 2 });
    expect(t.sent('thread/revert')).toEqual([{ threadId: 'T', beforeTurnId: 'B' }]);
    expect(t.of('reverted')).toEqual([{ type: 'reverted', point: 'B', text: expect.stringMatching(/^Removed from Codex's history: 2 turns/) }]);
    // Gone from what the session knows of the thread.
    await expect(t.adapter.rewind('C', 'preview')).rejects.toThrow(/not start a turn/);
    expect(await t.adapter.rewind('A', 'preview')).toEqual({ kind: 'history', turns: 1 });
  });

  it('a live message is a point of the turn it started, never of the turn that ran when it was sent', async () => {
    const t = await started({ thread, turnOf }, 'T');
    t.adapter.send('fourth', undefined, 9);
    await tick();
    expect(t.of('rewind-point')).toEqual([{ type: 'rewind-point', point: 'U', at: 9 }]);
    await expect(t.adapter.rewind('U', 'preview')).rejects.toThrow(/turn is running/);
    t.note('turn/completed', { turn: { id: 'U', status: 'completed' } });
    expect(await t.adapter.rewind('U', 'preview')).toEqual({ kind: 'history', turns: 1 });
    expect(await t.adapter.rewind('A', 'preview')).toEqual({ kind: 'history', turns: 4 });
    // codex answers a message with a turn already seen (it folded it into that turn): no point.
    t.adapter.send('fifth', undefined, 10);
    await tick();
    expect(t.of('rewind-point')).toHaveLength(1);
  });

  it("a /review row is a point of its review's own turn, which a revert to it removes", async () => {
    const t = await started({ thread, turnOf }, 'T');
    t.adapter.send('/review', undefined, 11);
    await tick();
    expect(t.sent('review/start')).toHaveLength(1);
    expect(t.of('rewind-point')).toEqual([{ type: 'rewind-point', point: 'R', at: 11 }]);
    t.note('turn/completed', { turn: { id: 'R', status: 'completed' } });
    expect(await t.adapter.rewind('R', 'preview')).toEqual({ kind: 'history', turns: 1 });
    expect(await t.adapter.rewind('C', 'preview')).toEqual({ kind: 'history', turns: 2 });
  });

  it('refuses while a turn runs, and a codex without the method withdraws Rewind', async () => {
    const t = await started({ thread, turnOf, revertError: { code: -32601, message: 'method not found' } }, 'T');
    t.adapter.send('fourth');
    await tick();
    await expect(t.adapter.rewind('A', 'preview')).rejects.toThrow(/turn is running/);
    t.note('turn/completed', { turn: { id: 'U', status: 'completed' } });
    await expect(t.adapter.rewind('A', 'apply', { kind: 'history', turns: 4 })).rejects.toThrow(/cannot rewind its history/);
    expect(lastCaps(t).rewind).toBeUndefined();
    expect(t.of('reverted')).toEqual([]);
    await expect(t.adapter.rewind('A', 'preview')).rejects.toThrow(/cannot rewind/);
  });
});

describe('CodexAdapter rewind with no answer from codex (thread/revert)', () => {
  const msg = (id: string, text: string) => ({ type: 'userMessage', id, content: [{ type: 'text', text }] });
  const reply = (id: string) => ({ type: 'agentMessage', id, text: 'ok' });
  // Three turns, A, B and C, each a message and its answer; a fresh copy per test (an applied revert cuts it).
  const thread = () => [msg('a', 'first'), reply('ra'), msg('b', 'second'), reply('rb'), msg('c', 'third'), reply('rc')];
  const turnOf = (item: Record<string, unknown>) => String(item['id']).slice(-1).toUpperCase();
  const B2 = { kind: 'history' as const, turns: 2 };

  /** Revert to B with codex silent: its 60 s request limit passes, then the read after it. */
  const silentApply = async (t: Awaited<ReturnType<typeof started>>) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const run = t.adapter.rewind('B', 'apply', B2).catch((e: unknown) => e as Error);
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.advanceTimersByTimeAsync(0);
      return await run;
    } finally {
      vi.useRealTimers();
    }
  };

  it('a silent codex that did revert: the outcome is unknown to main, the read finds it ran, and the view drops the turns', async () => {
    const t = await started({ thread: thread(), turnOf, revertNoAnswer: { mode: 'silent', applied: true } }, 'T');
    const err = await silentApply(t);
    expect((err as Error).message).toBe(REWIND_UNANSWERED);
    // The read after it: the newest item only.
    expect(t.sent('thread/items/list').at(-1)).toEqual({ threadId: 'T', limit: 1, sortDirection: 'desc' });
    expect(t.of('reverted')).toEqual([{ type: 'reverted', point: 'B', text: expect.stringMatching(/^Codex did not answer the rewind\. .* so it ran\. Removed from Codex's history: 2 turns/) }]);
    await expect(t.adapter.rewind('C', 'preview')).rejects.toThrow(/not start a turn/);
    expect(await t.adapter.rewind('A', 'preview')).toEqual({ kind: 'history', turns: 1 });
  });

  it('a silent codex that did not revert yet: unknown, nothing else is sent until codex reports it, then the view drops the turns', async () => {
    const t = await started({ thread: thread(), turnOf, revertNoAnswer: { mode: 'silent', applied: false } }, 'T');
    expect(((await silentApply(t)) as Error).message).toBe(REWIND_UNANSWERED);
    expect(t.of('reverted')).toEqual([]);
    expect(t.of('notice').at(-1)).toMatchObject({ level: 'warn', code: 'rewind', text: expect.stringMatching(/still holds the chosen message, but codex may still remove it/) });
    await expect(t.adapter.rewind('A', 'preview')).rejects.toThrow(UNANSWERED_REVERT_WAITS);
    await expect(t.adapter.rewind('A', 'apply', { kind: 'history', turns: 3 })).rejects.toThrow(UNANSWERED_REVERT_WAITS);
    expect(t.sent('thread/revert')).toHaveLength(1);
    // Codex reports the revert it did not answer.
    t.note('thread/reverted', {});
    expect(t.of('reverted')).toEqual([{ type: 'reverted', point: 'B', text: LATE_REVERT_TEXT }]);
    expect(await t.adapter.rewind('A', 'preview')).toEqual({ kind: 'history', turns: 1 });
    // Only once: a later report is this session's own rewind's, which reports itself.
    t.note('thread/reverted', {});
    expect(t.of('reverted')).toHaveLength(1);
  });

  it('an app-server that goes away during the revert: unknown at once, never "Codex did not rewind"', async () => {
    const t = await started({ thread: thread(), turnOf, revertNoAnswer: { mode: 'exit', applied: false } }, 'T');
    const before = t.sent('thread/items/list').length;
    await expect(t.adapter.rewind('B', 'apply', B2)).rejects.toThrow(REWIND_UNANSWERED);
    // The read after it fails at once on the gone app-server, so the outcome stays unknown.
    expect(t.sent('thread/items/list')).toHaveLength(before);
    expect(t.of('reverted')).toEqual([]);
    expect(t.of('notice').at(-1)).toMatchObject({ code: 'rewind', text: expect.stringMatching(/could not be read in a way that tells whether it ran/) });
    await expect(t.adapter.rewind('A', 'preview')).rejects.toThrow(UNANSWERED_REVERT_WAITS);
  });

  it('a read after it that fails leaves the outcome unknown, and every turn known is forgotten', async () => {
    const t = await started(
      { thread: thread(), turnOf, revertNoAnswer: { mode: 'silent', applied: true }, failPage: (_c, limit) => (limit === 1 ? { code: -32603, message: 'busy' } : undefined) },
      'T',
    );
    expect(((await silentApply(t)) as Error).message).toBe(REWIND_UNANSWERED);
    expect(t.of('reverted')).toEqual([]);
    expect(t.of('notice').at(-1)!.text).toMatch(/could not be read/);
    t.note('thread/reverted', {});
    // Reported: the rows go, and no turn known before the unanswered revert is a point any more.
    expect(t.of('reverted')).toEqual([{ type: 'reverted', point: 'B', text: LATE_REVERT_TEXT }]);
    await expect(t.adapter.rewind('A', 'preview')).rejects.toThrow(/not start a turn/);
  });
});

describe('TurnOrder after a revert codex did not answer', () => {
  const order = (...ids: string[]) => {
    const o = new TurnOrder();
    for (const id of ids) o.add(id);
    return o;
  };

  it('reverted only when the thread now ends right before the point (or is empty and the point was first)', () => {
    const a = order('A', 'B', 'C');
    expect(a.afterUnanswered('B', 'A')).toBe('reverted');
    expect([a.removedBy('A'), a.has('B'), a.has('C')]).toEqual([1, false, false]);
    const first = order('A', 'B');
    expect(first.afterUnanswered('A', null)).toBe('reverted');
    expect(first.length).toBe(0);
  });

  it('kept when it still ends with the newest turn known; unknown otherwise, forgetting every turn and later older reads', () => {
    const k = order('A', 'B', 'C');
    expect(k.afterUnanswered('B', 'C')).toBe('kept');
    expect(k.removedBy('B')).toBe(2);
    for (const [point, newest] of [
      ['B', undefined],
      ['B', null],
      ['B', 'X'],
      ['C', 'A'],
      ['X', 'A'],
    ] as const) {
      const u = order('A', 'B', 'C');
      expect(u.afterUnanswered(point, newest)).toBe('unknown');
      expect(u.length).toBe(0);
      u.addOlder(['Z', 'Y']);
      expect(u.length).toBe(0);
      u.add('D');
      expect(u.removedBy('D')).toBe(1);
    }
  });
});

describe('CodexAdapter rewind points under the real host session', () => {
  it("a point codex answers after its turn ended and the next message was sent goes on its own message's row", async () => {
    let first = true;
    const fake = fakeCodex({
      turnIds: ['A1', 'B1'],
      // The first message's turn starts and completes before codex answers its `turn/start`.
      beforeReply: (method, push) => {
        if (method !== 'turn/start' || !first) return;
        first = false;
        push({ method: 'turn/started', params: { threadId: 'T', turn: { id: 'A1' } } });
        push({ method: 'turn/completed', params: { threadId: 'T', turn: { id: 'A1', status: 'completed' } } });
      },
    });
    const adapter = new CodexAdapter({ spawn: fake.spawn });
    const out: AgentLogEntry[] = [];
    const session = new HostSession(adapter, (e) => out.push(e), () => {}, new EventLog('e'));
    await session.start('/nowhere/r');
    await session.handle({ op: 'send', text: 'a' });
    await session.handle({ op: 'send', text: 'b' });
    for (let i = 0; i < 10; i += 1) await tick();
    const view = out.reduce((v, e) => foldAgentEvent(v, e), emptyAgentView());
    expect(view.entries.flatMap((e) => (e.type === 'user' ? [{ text: e.text, point: e.point }] : []))).toEqual([
      { text: 'a', point: 'A1' },
      { text: 'b', point: 'B1' },
    ]);
  });
});

describe('CodexAdapter under the host session: queued messages sent together', () => {
  it('the queued messages are one turn/start whose turn id is the row\'s point; Send all now is one turn/steer; a /review goes alone', async () => {
    const fake = fakeCodex({ turnIds: ['A1', 'B1', 'C1'] });
    const adapter = new CodexAdapter({ spawn: fake.spawn });
    const out: AgentLogEntry[] = [];
    const session = new HostSession(adapter, (e) => out.push(e), () => {}, new EventLog('e'));
    await session.start('/nowhere/r');
    const wire = fake.spawns.at(-1)!;
    const settle = async () => {
      for (let i = 0; i < 10; i += 1) await tick();
    };
    const texts = (method: string) =>
      wire.sent.filter((m) => m.method === method).map((m) => (m.params as { input: Array<{ type: string; text?: string }> }).input.filter((x) => x.type === 'text').map((x) => x.text));
    await session.handle({ op: 'send', text: 'first' });
    await settle();
    await session.handle({ op: 'send', text: 'a' });
    await session.handle({ op: 'send', text: 'b' });
    wire.push({ method: 'turn/completed', params: { threadId: 'T', turn: { id: 'A1', status: 'completed' } } });
    await settle();
    expect(texts('turn/start')).toEqual([['first'], ['a\nb']]);
    await session.handle({ op: 'send', text: 'c' });
    await session.handle({ op: 'send', text: 'd' });
    await session.handle({ op: 'send', text: '/review' });
    expect(await session.handle({ op: 'queue-send-all-now' })).toEqual({ ok: true, sent: 2 });
    expect(texts('turn/steer')).toEqual([['c\nd']]);
    expect(wire.sent.filter((m) => m.method === 'turn/steer')[0]!.params).toMatchObject({ expectedTurnId: 'B1' });
    wire.push({ method: 'turn/completed', params: { threadId: 'T', turn: { id: 'B1', status: 'completed' } } });
    await settle();
    // The review is a turn of its own, never joined to a message.
    expect(wire.sent.filter((m) => m.method === 'review/start')).toHaveLength(1);
    const view = out.reduce((v, e) => foldAgentEvent(v, e), emptyAgentView());
    expect(view.entries.flatMap((e) => (e.type === 'user' ? [{ text: e.text, point: e.point }] : []))).toEqual([
      { text: 'first', point: 'A1' },
      { text: 'a\nb', point: 'B1' },
      { text: 'c\nd', point: undefined },
      { text: '/review', point: expect.anything() },
    ]);
    await adapter.stop();
  });
});

describe('CodexAdapter /cd', () => {
  it("offers the pane's /cd only over a helper broker (main restarts the thread in the new directory), never as a message", async () => {
    const fake = fakeCodex();
    brokerView.open = () => fake.spawn(['app-server'], '/nowhere/r');
    const events: AgentEvent[] = [];
    const adapter = new CodexAdapter({ spawn: fake.spawn });
    await adapter.start({ cwd: '/nowhere/r', broker: { client: {} as never, id: 'b', from: 0, override: null, fresh: true } }, (e) => events.push(e));
    await tick();
    const of = <T extends AgentEvent['type']>(t: T) => events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === t);
    expect(of('session').at(-1)!.capabilities.changeDirectory).toBe('resume');
    expect(of('commands').at(-1)!.commands.map((c) => c.name).slice(0, 2)).toEqual(['rename', 'cd']);
    // Codex moves by the restart alone: the adapter has no move of its own for the host to run.
    expect((adapter as { changeDirectory?: unknown }).changeDirectory).toBeUndefined();
    await adapter.stop();
    brokerView.open = null;
    const direct = await started();
    expect(direct.of('session').at(-1)!.capabilities.changeDirectory).toBeUndefined();
    expect(direct.of('commands').at(-1)!.commands.map((c) => c.name)).not.toContain('cd');
  });
});
