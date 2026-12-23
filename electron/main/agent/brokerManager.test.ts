// @vitest-environment node
/**
 * The app's session manager over a REAL helper broker and a stand-in `codex app-server` (a node
 * script on PATH: no real codex, no quota). The manager keeps only a view of each session; a
 * second manager instance (an app restart) must find the same sessions in the helper, and only
 * closing a tab, a restart or an isolated run's quit may end one.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AgentStatusPush } from '@shared/agent/attention';
import type { AgentPushEvent } from '@shared/agent/types';
import { DEFAULT_AGENT_PERMISSIONS, type AgentPermissions } from '@shared/agent/permissions';
import { BrokerClient, LocalBrokerSpawn, type AttachHandlers, type BrokerListing } from './host/broker';
import { CodexAdapter } from './host/codex/adapter';
import { BrokerAgentManager, clipTitle, HELD_ELSEWHERE, type SessionEndObserver, type SessionMemory } from './brokerManager';
import { ClaudeAdapter } from './host/claude/adapter';
import { ForkFailed } from './fork';
import { memoryPermissionRecord, type PermissionRecord } from './permissionRecord';
import { MuxAgentPanes } from './muxPanes';
import { memoryResumeFacts, type ResumeFactsStore } from './resumeFacts';
import { planRestore, REASON_ENDED, SessionRestorer } from './restore';
import { AttentionLedger } from './attentionLedger';
import { AGENT_CONSENT_REQUIRED } from '@shared/agent/types';

let work: string;
let real: string;
let helper: string;
let env: NodeJS.ProcessEnv;
let hash: string;
let client: SpyClient;
let pathBefore: string | undefined;
const managers: BrokerAgentManager[] = [];
let trustPlans = 0;

/** Remembers where each attach started, to tell a first attach (the whole ring) from a restore (the tail). */
class SpyClient extends BrokerClient {
  readonly froms = new Map<string, number[]>();
  override trustPlan(root: string): ReturnType<BrokerClient['trustPlan']> {
    trustPlans++;
    return super.trustPlan(root);
  }
  override attach(id: string, from: number, handlers: AttachHandlers): ReturnType<BrokerClient['attach']> {
    this.froms.set(id, [...(this.froms.get(id) ?? []), from]);
    return super.attach(id, from, handlers);
  }
}

const FAKE = `#!/usr/bin/env node
const fs = require('fs');
const rl = require('readline').createInterface({ input: process.stdin });
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const projects = {};
for (const m of process.argv.join(' ').matchAll(/("(?:[^"\\\\]|\\\\.)*")=\\{trust_level="(trusted|untrusted)"\\}/g)) projects[JSON.parse(m[1])] = { trust_level: m[2] };
const kinds = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' };
const thread = (p = {}) => ({ thread: { id: 'thread-1' }, cwd: process.cwd(), model: 'm', approvalPolicy: p.approvalPolicy || 'on-request', approvalsReviewer: p.approvalsReviewer || 'user', sandbox: { type: kinds[p.sandbox] || 'workspaceWrite', writableRoots: [], networkAccess: false } });
let turn = 0;
rl.on('line', (l) => {
  fs.appendFileSync('fake.log', l + '\\n');
  const m = JSON.parse(l);
  if (m.method === undefined && m.id === 9001) {
    out({ method: 'serverRequest/resolved', params: { threadId: 'thread-1', requestId: 9001 } });
    out({ method: 'turn/completed', params: { turn: { id: 'U' + turn, status: 'completed' } } });
    return;
  }
  if (m.method === undefined || m.id === undefined) return;
  const ok = (result) => out({ id: m.id, result });
  switch (m.method) {
    case 'initialize': return ok({ userAgent: 'fake' });
    case 'config/read': return ok({ config: { projects }, layers: [] });
    case 'thread/start': case 'thread/resume': return ok(thread(m.params));
    case 'thread/fork':
      // A thread codex cannot fork (as for a rollout it cannot read): the directory holds a 'refuse-fork' file.
      // A fork codex has not answered yet: the directory holds a 'park-fork' file.
      if (fs.existsSync('park-fork')) return;
      if (fs.existsSync('refuse-fork')) return out({ id: m.id, error: { code: -32600, message: 'no rollout found for thread ' + m.params.threadId } });
      return ok({ ...thread(m.params), thread: { id: 'thread-fork' } });
    case 'thread/read': return ok({ thread: { id: 'thread-1', turns: [] } });
    case 'park': return; // never answered
    case 'turn/start': {
      turn++;
      ok({ turn: { id: 'U' + turn } });
      out({ method: 'turn/started', params: { turn: { id: 'U' + turn } } });
      const text = JSON.stringify(m.params.input);
      if (text.includes('quit')) process.exit(0);
      if (text.includes('narrow')) out({ method: 'thread/settings/updated', params: { threadId: 'thread-1', threadSettings: { approvalPolicy: 'untrusted', approvalsReviewer: 'user' } } });
      if (text.includes('approve')) out({ id: 9001, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-1', turnId: 'U' + turn, itemId: 'i1', command: 'rm x' } });
      else out({ method: 'turn/completed', params: { turn: { id: 'U' + turn, status: 'completed' } } });
      return;
    }
    default: return out({ id: m.id, error: { code: -32601, message: 'no ' + m.method } });
  }
});
`;

/**
 * A stand-in `claude` (no real claude, no quota): logs its argv to `claude-argv.log` in its directory, answers the
 * SDK's control requests, and answers each message as the session its argv names (`--session-id`, else `--resume`).
 */
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync('claude-argv.log', JSON.stringify(process.argv.slice(2)) + '\\n');
const arg = (name) => (process.argv.find((a) => a.startsWith(name + '=')) || '').slice(name.length + 1);
const sid = arg('--session-id') || arg('--resume');
const rl = require('readline').createInterface({ input: process.stdin });
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.on('line', (l) => {
  const m = JSON.parse(l);
  if (m.type === 'control_request') {
    const response = m.request.subtype === 'mcp_status' ? { mcpServers: [] }
      : { commands: [], models: [], output_style: 'default', available_output_styles: [], account: {}, current_permission_mode: 'default' };
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } });
  } else if (m.type === 'user') {
    // A message with "slow" in it is answered a while later (a turn still running when its view goes).
    setTimeout(() => answer(), JSON.stringify(m).includes('slow') ? 1500 : 0);
  }
});
const answer = () => {
  out({ type: 'assistant', session_id: sid, parent_tool_use_id: null, uuid: 'a' + Math.random(),
    message: { id: 'm' + Math.random(), type: 'message', role: 'assistant', model: 'x', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } } });
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: 'r' + Math.random(), result: 'done', duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, permission_denials: [] });
};
`;

beforeAll(() => {
  vi.setConfig({ testTimeout: 40_000 });
  work = mkdtempSync(join(tmpdir(), 'cbm-'));
  real = realpathSync(work);
  const bin = join(work, 'bin');
  mkdirSync(bin);
  helper = join(bin, 'helper');
  execFileSync('go', ['build', '-o', helper, '.'], {
    cwd: resolve(__dirname, '../../../remote-helper'),
    env: { ...process.env, GOCACHE: '/tmp/gocache-broker' },
  });
  writeFileSync(join(bin, 'codex'), FAKE);
  chmodSync(join(bin, 'codex'), 0o755);
  writeFileSync(join(bin, 'claude'), FAKE_CLAUDE);
  chmodSync(join(bin, 'claude'), 0o755);
  // The adapters run in this process (the app's main), the helper's binaries run from its own env.
  pathBefore = process.env.PATH;
  process.env.PATH = `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`;
  env = { PATH: process.env.PATH, HOME: work };
  hash = randomBytes(32).toString('hex');
  client = new SpyClient(new LocalBrokerSpawn(helper, env), hash);
});

afterAll(async () => {
  for (const m of managers) m.detachAll();
  for (const b of await client.list().catch(() => [])) await client.stop(b.id).catch(() => undefined);
  rmSync(join(`/tmp/cockpit-agent-${process.getuid?.()}`, hash.slice(0, 16)), { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
  process.env.PATH = pathBefore;
});

/** A manager as an app run would have: the same profile and helper, no memory of earlier runs. */
function app(
  permissions?: () => AgentPermissions,
  permissionRecord?: PermissionRecord,
  ends?: SessionEndObserver,
  forkStartMs?: number,
): { m: BrokerAgentManager; pushes: AgentPushEvent[] } {
  const pushes: AgentPushEvent[] = [];
  const m = new BrokerAgentManager({
    ...(forkStartMs ? { forkStartMs } : {}),
    ...(permissions ? { permissions } : {}),
    ...(permissionRecord ? { permissionRecord } : {}),
    ...(ends ? { ends } : {}),
    profileHash: () => hash,
    client: () => client,
    startClient: async () => client,
    adapter: () => new CodexAdapter({ version: async () => '0.173.0' }),
    retryMs: 20,
    slowRetryMs: 50,
  });
  m.setListener((p) => pushes.push(p));
  managers.push(m);
  return { m, pushes };
}

let n = 0;
const newRoot = (): string => {
  const d = join(real, `s${++n}`);
  mkdirSync(d);
  return d;
};
/** The manager's forks of this run (what a test cannot see through its surface). */
const forksOf = (m: BrokerAgentManager): Map<string, unknown> => (m as unknown as { forks: Map<string, unknown> }).forks;
const fakeLog = (root: string): string[] => {
  try {
    return readFileSync(join(root, 'fake.log'), 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
};
const until = async (pred: () => boolean | Promise<boolean>, what: string, ms = 12_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};
const ref = (agentId: string) => ({ projectId: 'p1', agentId });

describe('BrokerAgentManager (sessions in the helper, a view in the app)', () => {
  it('starts a session, runs a turn, lists it with its root and title, and records the thread id in the helper', async () => {
    const { m } = app();
    // The thread id, known only once the thread exists, also reaches the agent pane's resume facts.
    const sessions: Array<[string, string]> = [];
    m.setSessionListener((r, sessionId) => sessions.push([r.agentId, sessionId]));
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'Fix the build' });
    await until(() => m.snapshot(ref(id))?.link === 'attached' && m.snapshot(ref(id))?.state === 'idle', 'an idle attached session');
    expect(await m.send(ref(id), 'hello')).toMatchObject({ ok: true });
    await until(() => (m.snapshot(ref(id))?.entries.length ?? 0) > 0, 'the turn');
    const hosts = await m.list('p1');
    expect(hosts.find((h) => h.agentId === id)).toMatchObject({ harness: 'codex', root, title: 'Fix the build' });
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id in the helper');
    expect(sessions).toContainEqual([id, 'thread-1']);
    expect(await m.list('p2')).toEqual([]);
    await m.close(ref(id));
    expect((await client.list()).find((b) => b.id === id)).toBeUndefined();
  });

  it('a new app run finds the session again, shows the waiting approval, and answers it once', async () => {
    const first = app();
    const root = newRoot();
    const id = await first.m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => first.m.snapshot(ref(id))?.state === 'idle', 'idle');
    await first.m.send(ref(id), 'approve');
    await until(() => (first.m.snapshot(ref(id))?.pending.length ?? 0) === 1, 'the approval');
    first.m.detachAll(); // the app quits: nothing here is needed to find the session again
    await until(async () => (await client.list()).find((b) => b.id === id)?.live === true, 'the session to stay');

    const plansBefore = trustPlans;
    const second = app();
    expect((await second.m.list('p1')).map((h) => h.agentId)).toContain(id);
    second.m.attach(ref(id));
    await until(() => (second.m.snapshot(ref(id))?.pending.length ?? 0) === 1, 'the approval to come back');
    const pending = second.m.snapshot(ref(id))!.pending[0]!;
    expect(await second.m.approve(ref(id), pending.requestId, pending.choices[0]!.id)).toMatchObject({ ok: true });
    await new Promise((r) => setTimeout(r, 250));
    expect(fakeLog(root).filter((l) => /^\{"id":9001,"result"/.test(l))).toHaveLength(1);
    // A restore uses the trust decision the helper recorded; nothing is worked out (or spawned) again.
    expect(trustPlans).toBe(plansBefore);
    // The first attach read the whole ring; the restore starts at its tail, so nothing is replayed.
    const froms = client.froms.get(id)!;
    expect(froms[0]).toBe(0);
    expect(froms[froms.length - 1]).toBeGreaterThan(0);
    await second.m.close(ref(id));
  });

  it('closing a tab that was never shown stops its session in the helper, and one that is gone is closed', async () => {
    const first = app();
    const id = await first.m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 'T' });
    await until(() => first.m.snapshot(ref(id))?.state === 'idle', 'idle');
    first.m.detachAll();
    const second = app();
    await second.m.close(ref(id)); // no view: stopped through the helper
    expect((await client.list()).find((b) => b.id === id)).toBeUndefined();
    await expect(second.m.close(ref(id))).resolves.toBeUndefined();
  });

  it("another project's tab never stops a session", async () => {
    const { m } = app();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    m.detachAll();
    const other = app();
    await expect(other.m.close({ projectId: 'p2', agentId: id })).rejects.toThrow('another project');
    expect((await client.list()).find((b) => b.id === id)).toMatchObject({ live: true });
    await client.stop(id);
  });

  it('a Codex resume records the thread to resume with the helper at once, so a retried attach cannot start a new thread', async () => {
    const { m } = app();
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'Earlier', resume: 'thread-0' });
    // Before the adapter reports a thread, the helper already holds the one to resume (never a placeholder).
    const held = (await client.list()).find((b) => b.id === id)?.sessionId ?? '';
    expect(held).not.toMatch(/^pending-/);
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'the resumed session');
    const log = fakeLog(root);
    expect(log.some((l) => l.includes('"method":"thread/resume"') && l.includes('thread-0'))).toBe(true);
    expect(log.some((l) => l.includes('"method":"thread/start"'))).toBe(false);
    await m.close(ref(id));
  });

  describe('a Codex resume of a thread a live session already runs (codex lets one app-server write a thread)', () => {
    /** A detached session of an earlier app run that holds `thread-1` in its own root. */
    const holder = async (): Promise<{ root: string; id: string }> => {
      const first = app();
      const root = newRoot();
      const id = await first.m.start({ projectId: 'p1', harness: 'codex', root, title: 'Earlier' });
      await until(() => first.m.snapshot(ref(id))?.state === 'idle', 'idle');
      await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
      first.m.detachAll(); // the pane was left (a detach): the broker keeps running
      return { root, id };
    };
    const brokersIn = async (root: string): Promise<string[]> => (await client.list()).filter((b) => b.root === root).map((b) => b.id);
    const stopAll = async (root: string): Promise<void> => {
      for (const id of await brokersIn(root)) await client.stop(id).catch(() => undefined);
    };

    it('attaches to the live session instead of starting a second one', async () => {
      const { root, id } = await holder();
      const plansBefore = trustPlans;
      const { m } = app();
      expect(await m.start({ projectId: 'p1', harness: 'codex', root, title: 'Earlier', resume: 'thread-1' })).toBe(id);
      // Nothing was launched: no trust decision, no second broker, and the earlier session is shown.
      expect(trustPlans).toBe(plansBefore);
      expect(await brokersIn(root)).toEqual([id]);
      await until(() => m.snapshot(ref(id))?.link === 'attached' && m.snapshot(ref(id))?.state === 'idle', 'the attached session');
      expect(await m.send(ref(id), 'hello')).toMatchObject({ ok: true });
      await m.close(ref(id));
    });

    it('attaches to a live session whose broker stores another project when its window is this one (a moved or imported tab)', async () => {
      const first = app();
      const root = newRoot();
      const id = await first.m.start({ projectId: 'p-origin', harness: 'codex', root, title: 'Earlier' });
      await until(() => first.m.snapshot({ projectId: 'p-origin', agentId: id })?.state === 'idle', 'idle');
      await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
      first.m.detachAll();
      expect((await client.list()).find((b) => b.id === id)?.projectId).toBe('p-origin');
      const plansBefore = trustPlans;
      const m = new BrokerAgentManager({
        profileHash: () => hash,
        client: () => client,
        startClient: async () => client,
        adapter: () => new CodexAdapter({ version: async () => '0.173.0' }),
        windows: { owner: (_hostId, agentId) => (agentId === id ? 'p1' : null) },
        retryMs: 20,
        slowRetryMs: 50,
      });
      managers.push(m);
      expect(await m.start({ projectId: 'p1', harness: 'codex', root, title: 'Earlier', resume: 'thread-1' })).toBe(id);
      expect(trustPlans).toBe(plansBefore);
      expect(await brokersIn(root)).toEqual([id]);
      await m.close(ref(id));
      expect(await brokersIn(root)).toEqual([]);
    });

    it('starts a new session when the session that ran the thread has ended', async () => {
      const first = app();
      const root = newRoot();
      const id = await first.m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
      await until(() => first.m.snapshot(ref(id))?.state === 'idle', 'idle');
      await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
      await first.m.send(ref(id), 'quit');
      await until(async () => (await client.list()).find((b) => b.id === id)?.exited === true, 'the helper to see the exit');
      first.m.detachAll();
      const { m } = app();
      const next = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T', resume: 'thread-1' });
      expect(next).not.toBe(id);
      expect((await brokersIn(root)).sort()).toEqual([id, next].sort());
      await m.close(ref(next));
      await stopAll(root);
    });

    it('starts a new session when the helper cannot be asked (as before), and a later resume reaches the oldest of two live brokers', async () => {
      const { root, id } = await holder();
      let refuse = 1;
      const m = new BrokerAgentManager({
        profileHash: () => hash,
        // The first ask (the resume check) finds no helper; later ones (the attach) do.
        client: () => {
          if (refuse > 0) {
            refuse--;
            throw new Error('the helper cannot be reached now');
          }
          return client;
        },
        startClient: async () => client,
        adapter: () => new CodexAdapter({ version: async () => '0.173.0' }),
        retryMs: 20,
        slowRetryMs: 50,
      });
      managers.push(m);
      const next = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T', resume: 'thread-1' });
      expect(refuse).toBe(0);
      expect(next).not.toBe(id);
      m.detachAll();
      // Two live brokers of the thread now (as after a refused resume, which records the thread at once): the
      // oldest is the one that holds it, so that is the one a later resume reaches.
      await until(async () => (await client.list()).find((b) => b.id === next)?.sessionId === 'thread-1', 'the second broker');
      const later = app();
      expect(await later.m.start({ projectId: 'p1', harness: 'codex', root, title: 'T', resume: 'thread-1' })).toBe(id);
      later.m.detachAll();
      await stopAll(root);
    });

    it('starts a new session when no live session runs that thread in that directory', async () => {
      const { root, id } = await holder();
      const { m } = app();
      // Another thread in the same directory, and the same thread in another directory.
      const other = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T', resume: 'thread-9' });
      expect(other).not.toBe(id);
      const elsewhere = newRoot();
      const moved = await m.start({ projectId: 'p1', harness: 'codex', root: elsewhere, title: 'T', resume: 'thread-1' });
      expect(moved).not.toBe(id);
      expect(await brokersIn(elsewhere)).toEqual([moved]);
      m.detachAll();
      await stopAll(root);
      await stopAll(elsewhere);
    });
  });

  describe('a Claude resume of a session a live session already runs (two processes would interleave its transcript)', () => {
    const SID = '5f0c1e2a-0000-4000-8000-000000000001';
    const listing = (o: Partial<BrokerListing>): BrokerListing => ({
      id: 'broker-claude-1',
      sessionId: SID,
      projectId: 'p1',
      root: '/w/app',
      title: 'T',
      trustKeys: null,
      trustLevel: '',
      harness: 'claude',
      startedAt: '2026-12-17T00:00:00Z',
      pid: 1,
      live: true,
      reachable: true,
      attached: false,
      exited: false,
      exitCode: 0,
      nextSeq: 0,
      ...o,
    });
    /** A helper that lists `brokers` and records every start (refused, so nothing runs). */
    const rig = (brokers: () => Promise<BrokerListing[]>, owners: Record<string, string> = {}) => {
      const starts: Array<Record<string, unknown>> = [];
      const stub = {
        list: brokers,
        start: async (_id: string, spec: Record<string, unknown>) => {
          starts.push(spec);
          throw new Error('stub helper: not started');
        },
        attach: async () => {
          throw new Error('stub helper: no attach');
        },
      } as unknown as BrokerClient;
      const m = new BrokerAgentManager({
        profileHash: () => hash,
        client: () => stub,
        startClient: async () => stub,
        isDirectory: async () => true,
        adapter: () => new CodexAdapter(),
        // The window records: which project each agent's tab is (a moved or imported window keeps its origin label).
        windows: { owner: (_hostId, agentId) => owners[agentId] ?? null },
        retryMs: 20,
        slowRetryMs: 50,
      });
      managers.push(m);
      return { m, starts };
    };

    it('attaches to the oldest live, not-ended broker of that session instead of launching', async () => {
      const { m, starts } = rig(async () => [
        listing({ id: 'broker-claude-0', exited: true }), // its harness ended: not a holder
        listing({ id: 'broker-claude-1' }),
        listing({ id: 'broker-claude-2' }),
      ]);
      expect(await m.start({ projectId: 'p1', harness: 'claude', root: '/w/app', title: 'T', resume: SID })).toBe('broker-claude-1');
      expect(starts).toEqual([]);
      m.detachAll();
    });

    it('launches when nothing matches (another root, harness or session, or not live) or the helper cannot list', async () => {
      const others = [
        listing({ id: 'broker-claude-a', root: '/w/other' }),
        listing({ id: 'broker-claude-c', harness: 'codex' }),
        listing({ id: 'broker-claude-d', sessionId: '5f0c1e2a-0000-4000-8000-000000000002' }),
        listing({ id: 'broker-claude-e', live: false }),
      ];
      const { m, starts } = rig(async () => others);
      await expect(m.start({ projectId: 'p1', harness: 'claude', root: '/w/app', title: 'T', resume: SID })).rejects.toThrow('not started');
      expect(starts).toHaveLength(1);
      expect(starts[0]).toMatchObject({ harness: 'claude', sessionId: SID, resume: true });
      const failing = rig(async () => {
        throw new Error('the helper cannot be reached now');
      });
      await expect(failing.m.start({ projectId: 'p1', harness: 'claude', root: '/w/app', title: 'T', resume: SID })).rejects.toThrow('not started');
      expect(failing.starts).toHaveLength(1);
    });

    // The lookup is per HOST: the project a broker stores is only where it was started (P4.4). A broker whose
    // stored project differs is still the one writer of its session.
    for (const harness of ['claude', 'codex'] as const) {
      it(`${harness}: a broker started under another project whose window is this project's is attached, never a second writer`, async () => {
        const { m, starts } = rig(async () => [listing({ id: 'broker-moved', projectId: 'p-origin', harness })], { 'broker-moved': 'p1' });
        expect(await m.start({ projectId: 'p1', harness, root: '/w/app', title: 'T', resume: SID })).toBe('broker-moved');
        expect(starts).toEqual([]);
        // It is one of p1's sessions, and not its origin's.
        expect((await m.list('p1')).map((h) => h.agentId)).toEqual(['broker-moved']);
        expect(await m.list('p-origin')).toEqual([]);
        m.detachAll();
      });

      it(`${harness}: a session another project's tab runs on the host is refused, never started a second time`, async () => {
        const { m, starts } = rig(async () => [listing({ id: 'broker-theirs', projectId: 'p2', harness })]);
        await expect(m.start({ projectId: 'p1', harness, root: '/w/app', title: 'T', resume: SID })).rejects.toThrow(HELD_ELSEWHERE);
        expect(starts).toEqual([]);
      });
    }
  });

  it('the harness ending leaves the session shown as ended, and a restart resumes the thread under the same id', async () => {
    const { m } = app();
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    await m.send(ref(id), 'hello');
    await until(() => (m.snapshot(ref(id))?.entries.length ?? 0) > 0, 'a turn');
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
    await m.send(ref(id), 'quit');
    await until(() => m.snapshot(ref(id))?.state === 'ended', 'the ended state');
    await until(async () => (await client.list()).find((b) => b.id === id)?.exited === true, 'the helper to see the exit');
    // The view does not attach again to a harness that ended.
    await new Promise((r) => setTimeout(r, 300));
    expect(m.snapshot(ref(id))?.state).toBe('ended');
    await m.restart(ref(id));
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'the restarted session');
    expect(fakeLog(root).some((l) => l.includes('"method":"thread/resume"') && l.includes('thread-1'))).toBe(true);
    expect((await m.list('p1')).filter((h) => h.agentId === id)).toHaveLength(1);
    await m.close(ref(id));
  });

  it('an isolated run stops the sessions it started, and no other', async () => {
    const { m } = app();
    const mine = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 'mine' });
    await until(() => m.snapshot(ref(mine))?.state === 'idle', 'idle');
    const earlier = app();
    const theirs = await earlier.m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 'theirs' });
    await until(() => earlier.m.snapshot(ref(theirs))?.state === 'idle', 'idle');
    earlier.m.detachAll();
    expect(m.ownCount()).toBe(1);
    await m.stopAllOwn();
    const left = (await client.list()).map((b) => b.id);
    expect(left).toContain(theirs);
    expect(left).not.toContain(mine);
    await client.stop(theirs);
  });

  it('a view that another attach replaced is rebuilt from the helper, and the session carries on', async () => {
    const { m } = app();
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    // The helper serves one attach at a time: this one ends the app's.
    const listed = (await client.list()).find((b) => b.id === id)!;
    const intruder = await client.attach(id, Math.max(0, listed.nextSeq - 1), { onEvent: () => undefined, onClose: () => undefined, onGap: () => undefined } as unknown as AttachHandlers);
    const intruded = client.froms.get(id)!.length; // the intruder's own attach is the last one so far
    await until(() => client.froms.get(id)!.length > intruded, 'the app to attach again');
    intruder.close();
    await until(() => m.snapshot(ref(id))?.link === 'attached' && m.snapshot(ref(id))?.state === 'idle', 'the rebuilt view');
    expect(await m.send(ref(id), 'hello')).toMatchObject({ ok: true });
    await until(() => (m.snapshot(ref(id))?.entries.length ?? 0) > 0, 'a turn on the rebuilt view');
    await m.close(ref(id));
  });

  it('queues a message behind a waiting turn, shows it in the view and takes it back through the view', async () => {
    const { m, pushes } = app();
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'q' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'an idle session');
    expect(await m.send(ref(id), 'approve this')).toMatchObject({ ok: true });
    await until(() => m.snapshot(ref(id))?.state === 'waiting', 'the waiting approval');
    expect(await m.send(ref(id), 'second')).toMatchObject({ ok: true, note: expect.stringContaining('queued') });
    expect(await m.send(ref(id), 'third')).toMatchObject({ ok: true });
    const queued = m.snapshot(ref(id))!.queue;
    expect(queued.map((q) => q.text)).toEqual(['second', 'third']);
    const reply = await m.cancelQueued(ref(id), queued[0]!.id);
    expect(reply).toEqual({ ok: true, text: 'second' });
    expect(m.snapshot(ref(id))!.queue).toEqual([queued[1]]);
    // The renderer is told through the same push stream as every other event.
    const last = pushes.filter((p) => 'event' in p && p.agentId === id && p.event.type === 'queue').at(-1);
    expect(last && 'event' in last ? last.event : null).toEqual({ type: 'queue', items: [queued[1]] });
    expect(await m.cancelQueued(ref(id), queued[0]!.id)).toMatchObject({ ok: false });
    await m.close(ref(id));
  });

  it('a long or odd title is clipped to what the helper takes, and the session still starts', async () => {
    const odd = `${'界'.repeat(150)}\u001b[31m\n${'😀'.repeat(40)}`;
    expect(Buffer.byteLength(clipTitle(odd))).toBeLessThanOrEqual(200);
    expect([...clipTitle(odd)].every((c) => c.codePointAt(0)! >= 0x20)).toBe(true);
    expect(clipTitle('a\u0085b')).toBe('a b');
    const { m } = app();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: odd });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    expect((await m.list('p1')).find((h) => h.agentId === id)?.title).toBe(clipTitle(odd));
    await m.close(ref(id));
  });

  it('a restart that cannot start leaves the session as it was', async () => {
    const { m } = app();
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    await m.send(ref(id), 'quit');
    await until(() => m.snapshot(ref(id))?.state === 'ended', 'ended');
    const broken = new BrokerAgentManager({
      profileHash: () => hash, client: () => client,
      startClient: async () => { throw new Error('no helper to start in'); },
      adapter: () => new CodexAdapter({ version: async () => '0.173.0' }),
    });
    managers.push(broken);
    broken.attach(ref(id));
    await until(() => broken.snapshot(ref(id))?.state === 'ended', 'the ended view');
    await expect(broken.restart(ref(id))).rejects.toThrow('no helper');
    expect((await client.list()).find((b) => b.id === id)).toMatchObject({ exited: true }); // not stopped
    await m.restart(ref(id));
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'restarted');
    await m.close(ref(id));
  });

  it('the attention inbox hears an end only from the helper; main announces its own stops (close, restart)', async () => {
    const log: string[] = [];
    const ends: SessionEndObserver = {
      expectEnd: (r) => log.push(`expect ${r.agentId}`),
      cancelExpectEnd: (r) => log.push(`cancel ${r.agentId}`),
      ended: (r, why) => log.push(`ended ${r.agentId} ${why}`),
    };
    const { m } = app(undefined, undefined, ends);
    const id = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    // A lost channel: the view ends while the session lives on, and main attaches again. No end is reported.
    const listed = (await client.list()).find((b) => b.id === id)!;
    const intruder = await client.attach(id, Math.max(0, listed.nextSeq - 1), { onEvent: () => undefined, onClose: () => undefined, onGap: () => undefined } as unknown as AttachHandlers);
    const intruded = client.froms.get(id)!.length;
    await until(() => client.froms.get(id)!.length > intruded, 'the app to attach again');
    intruder.close();
    await until(() => m.snapshot(ref(id))?.link === 'attached' && m.snapshot(ref(id))?.state === 'idle', 'the rebuilt view');
    expect(log).toEqual([]);
    // The harness exits: the helper's listing says so, and that is reported once.
    await m.send(ref(id), 'quit');
    await until(() => log.length > 0, 'the end to be reported');
    expect(log).toEqual([`ended ${id} The session ended`]);
    // A restart and a close are main's own stops: announced before the stop. A restart drops the old view, which
    // never reports that end, so the announcement is taken back (it must not excuse the new session's end).
    log.length = 0;
    await m.restart(ref(id));
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'restarted');
    expect(log).toEqual([`expect ${id}`, `cancel ${id}`]);
    log.length = 0;
    await m.close(ref(id));
    expect(log[0]).toBe(`expect ${id}`);
    expect(log.some((l) => l.startsWith('ended') || l.startsWith('cancel'))).toBe(false);
    // A session the helper no longer has is reported as not running.
    m.attach(ref('nosuchsession02'));
    await until(() => m.snapshot(ref('nosuchsession02'))?.link === 'not-running', 'not-running');
    expect(log).toContain('ended nosuchsession02 The session is no longer running');
  });

  it('a restarted session that ends soon after is a problem in the inbox (the restart excuses only its own stop)', async () => {
    const ledger = new AttentionLedger({ isWindowFocused: () => false });
    const { m } = app(undefined, undefined, {
      expectEnd: (r) => ledger.expectEnd(r),
      cancelExpectEnd: (r) => ledger.cancelExpectEnd(r),
      ended: (r, why) => ledger.sessionEnded(r, why),
    });
    m.setStatusListener((p) => ledger.apply(p));
    const id = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    // The first run's harness exits: a problem, which the user dismisses and answers with Restart.
    await m.send(ref(id), 'quit');
    await until(() => ledger.snapshot().items.length > 0, 'the first problem');
    ledger.dismiss(ledger.snapshot().items[0]!.id);
    await m.restart(ref(id));
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'restarted');
    expect(ledger.snapshot().items).toEqual([]);
    // Well within the 30 s an announced end is excused for: the new session's harness exits.
    await m.send(ref(id), 'quit');
    await until(() => ledger.snapshot().items.length > 0, 'the problem');
    expect(ledger.snapshot().items).toMatchObject([{ kind: 'problem', reason: 'stopped', agentId: id }]);
    await m.close(ref(id));
  });

  it('a close whose stop is refused or fails through the view takes back the end it announced', async () => {
    const log: string[] = [];
    const { m } = app(undefined, undefined, {
      expectEnd: (r) => log.push(`expect ${r.agentId}`),
      cancelExpectEnd: (r) => log.push(`cancel ${r.agentId}`),
      ended: (r) => log.push(`ended ${r.agentId}`),
    });
    const id = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 'T' });
    await until(() => m.snapshot(ref(id))?.link === 'attached' && m.snapshot(ref(id))?.state === 'idle', 'attached');
    const issue = vi.spyOn(m as unknown as { issue: (...a: unknown[]) => Promise<unknown> }, 'issue');
    issue.mockResolvedValueOnce({ ok: false, error: 'the harness refused' });
    await expect(m.close(ref(id))).rejects.toThrow(/refused/);
    expect(log).toEqual([`expect ${id}`, `cancel ${id}`]);
    log.length = 0;
    issue.mockRejectedValueOnce(new Error('the view broke'));
    await expect(m.close(ref(id))).rejects.toThrow(/view broke/);
    expect(log).toEqual([`expect ${id}`, `cancel ${id}`]);
    issue.mockRestore();
    await m.close(ref(id));
  });

  it('a stop the helper refuses takes back the end it announced to the inbox', async () => {
    const log: string[] = [];
    const refusing = {
      list: async () => [{ id: 'refusestop01', projectId: 'p1', harness: 'codex', live: true }],
      stop: async () => Promise.reject(new Error('permission denied')),
    };
    const m = new BrokerAgentManager({
      profileHash: () => hash,
      client: () => refusing as never,
      startClient: async () => refusing as never,
      adapter: () => new CodexAdapter({ version: async () => '0.173.0' }),
      ends: {
        expectEnd: (r) => log.push(`expect ${r.agentId}`),
        cancelExpectEnd: (r) => log.push(`cancel ${r.agentId}`),
        ended: (r) => log.push(`ended ${r.agentId}`),
      },
    });
    await expect(m.close(ref('refusestop01'))).rejects.toThrow(/permission denied/);
    expect(log).toEqual(['expect refusestop01', 'cancel refusestop01']);
  });

  it('a session the helper does not have is not running, and attaching to it does not loop', async () => {
    const { m } = app();
    m.attach(ref('nosuchsession01'));
    await until(() => m.snapshot(ref('nosuchsession01'))?.link === 'not-running', 'not-running');
  });

  it("a rewind's holder count includes a second view of the same harness session in this run, besides the helper's brokers", async () => {
    // The stand-in codex names every thread `thread-1`: two tabs, one harness session.
    const { m } = app();
    const a = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 'A' });
    const b = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 'B' });
    for (const id of [a, b]) await until(() => m.snapshot(ref(id))?.session?.sessionId === 'thread-1', `the thread of ${id}`);
    await until(async () => (await client.list()).find((x) => x.id === b)?.sessionId === 'thread-1', 'the thread id in the helper');
    // Live brokers of that session other than A's, of any test run on this helper.
    const brokers = (await client.list()).filter((x) => x.harness === 'codex' && x.sessionId === 'thread-1' && x.live && !x.exited && x.id !== a).length;
    expect(brokers).toBeGreaterThan(0);
    // This run also holds B's view of it.
    expect(await m.otherHolders(ref(a), 'codex', 'thread-1')).toBe(brokers + 1);
    // Another app run holds no view: the helper's brokers only.
    expect(await app().m.otherHolders(ref(a), 'codex', 'thread-1')).toBe(brokers);
    await m.close(ref(a));
    await m.close(ref(b));
  });
});

describe('restart authorizer', () => {
  it('changes nothing when the authorizer refuses (consent withdrawn)', async () => {
    const { m } = app();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    await m.send(ref(id), 'quit');
    await until(() => m.snapshot(ref(id))?.state === 'ended', 'ended');
    await expect(
      m.restart(ref(id), async () => {
        throw new Error('agent-consent-required: x');
      }),
    ).rejects.toThrow(/agent-consent-required/);
    expect(m.snapshot(ref(id))?.state).toBe('ended');
    await m.close(ref(id));
  });

  it('starts the new session in the root the authorizer resolved', async () => {
    const { m } = app();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    await m.send(ref(id), 'quit');
    await until(() => m.snapshot(ref(id))?.state === 'ended', 'ended');
    const resolved = newRoot();
    let asked: unknown[] = [];
    await m.restart(ref(id), async (h, r) => {
      asked = [h, r];
      return resolved;
    });
    expect(asked[0]).toBe('codex');
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'restarted');
    expect((await client.list()).find((b) => b.id === id)?.root).toBe(resolved);
    await m.close(ref(id));
  });
});

describe('the per-host status feed', () => {
  const statusOf = (m: BrokerAgentManager, id: string) => m.statuses('p1').find((e) => e.agentId === id)?.attention;
  const feed = (m: BrokerAgentManager) => {
    const out: AgentStatusPush[] = [];
    m.setStatusListener((p) => out.push(p));
    return out;
  };

  it('publishes running, needs-you, idle and ended with the project on the wire, without a repeat', async () => {
    const { m } = app();
    const out = feed(m);
    const id = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 't' });
    await until(() => statusOf(m, id)?.state === 'idle', 'idle');
    await m.send(ref(id), 'approve');
    await until(() => statusOf(m, id)?.state === 'needs-you', 'needs you');
    expect(statusOf(m, id)).toMatchObject({ pending: 1 });
    const pending = m.snapshot(ref(id))!.pending[0]!;
    await m.approve(ref(id), pending.requestId, pending.choices[0]!.id);
    await until(() => statusOf(m, id)?.state !== 'needs-you', 'answered');
    await m.send(ref(id), 'quit');
    await until(() => statusOf(m, id)?.state === 'ended', 'ended');
    expect(out.every((p) => p.projectId === 'p1' && p.agentId === id)).toBe(true);
    const revs = out.map((p) => p.attention!.rev);
    expect(revs).toEqual([...revs].sort((x, y) => x - y));
    expect(new Set(revs).size).toBe(revs.length);
    const keys = out.map((p) => `${p.attention!.state}/${p.attention!.pending}/${p.attention!.link}`);
    expect(keys.every((k, i) => i === 0 || k !== keys[i - 1])).toBe(true);
    await m.close(ref(id));
  });

  it('watchProject attaches every listed session with no view mounted, and a restart of the app sees the approval', async () => {
    const first = app();
    const id = await first.m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 't' });
    await until(() => first.m.snapshot(ref(id))?.state === 'idle', 'idle');
    await first.m.send(ref(id), 'approve');
    await until(() => (first.m.snapshot(ref(id))?.pending.length ?? 0) === 1, 'the approval');
    first.m.detachAll();
    const { m } = app();
    expect(m.statuses('p1')).toEqual([]);
    const entries = await m.watchProject('p1');
    expect(entries.map((e) => e.agentId)).toContain(id);
    await until(() => statusOf(m, id)?.state === 'needs-you', 'needs you again');
    const out = feed(m);
    await m.watchProject('p1'); // idempotent
    expect(out).toEqual([]);
    expect(await m.watchProject('p2')).toEqual([]);
    await m.close(ref(id));
  });

  it('tells the feed when a tab was closed for good, and not on a plain detach', async () => {
    const { m } = app();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 't' });
    await until(() => statusOf(m, id)?.state === 'idle', 'idle');
    const out = feed(m);
    m.detachProject('p1');
    expect(out).toEqual([]);
    m.attach(ref(id));
    await until(() => statusOf(m, id)?.link === 'attached', 'attached');
    out.length = 0;
    await m.close(ref(id));
    expect(out.at(-1)).toEqual({ projectId: 'p1', agentId: id, attention: null });
  });

  it('keeps revisions rising across a detach and reattach of the same session', async () => {
    const { m } = app();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 't' });
    await until(() => statusOf(m, id)?.state === 'idle', 'idle');
    const before = statusOf(m, id)!.rev;
    m.detachProject('p1');
    m.attach(ref(id));
    await until(() => statusOf(m, id)?.link === 'attached', 'reattached');
    expect(statusOf(m, id)!.rev).toBeGreaterThan(before);
    await m.close(ref(id));
  });
});

describe('a project on another host', () => {
  it("uses that project's helper for everything and its host's directory check, and does not mix projects", async () => {
    const asked: string[] = [];
    const dirs: Array<[string, string]> = [];
    const m = new BrokerAgentManager({
      profileHash: () => hash,
      client: (projectId) => {
        asked.push(projectId);
        return client;
      },
      startClient: async (projectId) => {
        asked.push(`start:${projectId}`);
        return client;
      },
      isDirectory: async (projectId, root) => {
        dirs.push([projectId, root]);
        return projectId !== 'r-missing';
      },
      adapter: () => new CodexAdapter({ version: async () => '0.173.0' }),
      retryMs: 20,
      slowRetryMs: 50,
    });
    managers.push(m);
    // The directory is the host's: the local file system is never asked.
    await expect(m.start({ projectId: 'r-missing', harness: 'codex', root: '/host/only', title: 't' })).rejects.toThrow('not a directory');
    expect(dirs).toEqual([['r-missing', '/host/only']]);
    const root = newRoot();
    const id = await m.start({ projectId: 'r1', harness: 'codex', root, title: 'T' });
    const at = (): { projectId: string; agentId: string } => ({ projectId: 'r1', agentId: id });
    await until(() => m.snapshot(at())?.state === 'idle', 'idle');
    expect(asked).toContain('start:r1');
    expect(asked.filter((a) => a === 'r1').length).toBeGreaterThan(0);
    expect(asked.every((a) => a === 'r1' || a === 'start:r1')).toBe(true);
    expect((await m.list('r1')).map((h) => h.agentId)).toContain(id);
    // Another project of the same profile does not list it, and cannot close it.
    expect(await m.list('r2')).toEqual([]);
    await expect(m.close({ projectId: 'r2', agentId: id })).rejects.toThrow('another project');
    await m.close(at());
  });

  it("reads a project's harness status config through that project's helper, and answers none when it cannot", async () => {
    const asked: string[] = [];
    let reply: () => Promise<{ found: boolean; text: string }> = async () => ({ found: true, text: 'version: 1\nclaude:\n  lines: [[model, bogus]]\n' });
    const m = new BrokerAgentManager({
      profileHash: () => hash,
      client: (projectId) => {
        asked.push(projectId);
        return { harnessConfig: () => reply() } as never;
      },
      startClient: async () => client,
      adapter: () => new CodexAdapter({ version: async () => '0.173.0' }),
    });
    managers.push(m);
    const got = await m.harnessStatus('r1');
    expect(got.config?.claude?.lines).toEqual([['model']]);
    expect(got.notices.join()).toContain('bogus');
    expect(asked).toEqual(['r1']);
    reply = async () => ({ found: false, text: '' });
    expect(await m.harnessStatus('r1')).toEqual({ config: null, notices: [] });
    // A helper too old to know the command, or an unreachable host: no config, no error.
    reply = async () => {
      throw new Error('invalid command');
    };
    expect(await m.harnessStatus('r1')).toEqual({ config: null, notices: [] });
  });

  it("lists a project's earlier sessions through that project's helper only", async () => {
    const asked: string[] = [];
    const threads = vi.fn(async (harness: string, cwd: string) => [{ id: `${harness}-1`, title: cwd, updatedAt: 9 }]);
    const m = new BrokerAgentManager({
      profileHash: () => hash,
      client: (projectId) => {
        asked.push(projectId);
        return { threads } as never;
      },
      startClient: async () => client,
      adapter: () => new CodexAdapter({ version: async () => '0.173.0' }),
    });
    managers.push(m);
    await expect(m.hostSessions('r1', 'codex', '/srv/app')).resolves.toEqual([{ id: 'codex-1', title: '/srv/app', updatedAt: 9 }]);
    expect(threads).toHaveBeenCalledWith('codex', '/srv/app', undefined);
    expect(asked).toEqual(['r1']);
    // Pi's session files are read by the helper too (Pi has no listing command), and the archived list is asked as such.
    await m.hostSessions('r1', 'pi', '/srv/app');
    expect(threads).toHaveBeenLastCalledWith('pi', '/srv/app', undefined);
    await m.hostSessions('r1', 'codex', '/srv/app', { archived: true });
    expect(threads).toHaveBeenLastCalledWith('codex', '/srv/app', { archived: true });
  });

  it('a project whose helper cannot be reached now stays connecting with the reason, and attaches once it can', async () => {
    let reachable = false;
    const m = new BrokerAgentManager({
      profileHash: () => hash,
      client: () => {
        if (!reachable) throw new Error('the project is not connected');
        return client;
      },
      startClient: async () => client,
      adapter: () => new CodexAdapter({ version: async () => '0.173.0' }),
      retryMs: 20,
      slowRetryMs: 30,
    });
    managers.push(m);
    const id = await (async () => {
      reachable = true;
      const agentId = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 'T' });
      await until(() => m.snapshot({ projectId: 'p1', agentId })?.state === 'idle', 'idle');
      m.detachAll();
      return agentId;
    })();
    reachable = false;
    m.attach({ projectId: 'p1', agentId: id });
    await until(() => m.snapshot({ projectId: 'p1', agentId: id })?.linkDetail === 'the project is not connected', 'the reason');
    expect(m.snapshot({ projectId: 'p1', agentId: id })?.link).toBe('connecting');
    reachable = true;
    await until(() => m.snapshot({ projectId: 'p1', agentId: id })?.link === 'attached', 'attached once reachable');
    await m.close({ projectId: 'p1', agentId: id });
  });
});

describe('permission mode at start', () => {
  const prefs = (codex: AgentPermissions['codex']): (() => AgentPermissions) => () => ({ ...DEFAULT_AGENT_PERMISSIONS, codex });

  it('a new session starts with the Preferences default, and a restart keeps the mode the pane chose', async () => {
    const { m } = app(prefs({ approvalPolicy: 'untrusted', sandbox: 'read-only' }));
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    const start = fakeLog(root).find((l) => l.includes('"method":"thread/start"'))!;
    expect(JSON.parse(start).params).toMatchObject({ approvalPolicy: 'untrusted', sandbox: 'read-only', approvalsReviewer: 'user' });
    expect(m.snapshot(ref(id))?.session?.setup).toMatchObject({ permissionMode: 'untrusted', sandbox: 'readOnly' });
    // The Preferences pair is no preset: the one picker names it by its values.
    expect(m.snapshot(ref(id))?.settings.find((st) => st.id === 'permissions')?.current).toBe('custom:untrusted:read-only:user');
    // Chosen in the pane for this session (main's IPC gate confirmed it), then the harness ends: the restart starts with the choice.
    expect(await m.setSetting(ref(id), 'permissions', 'full-access')).toMatchObject({ ok: true });
    await until(() => m.snapshot(ref(id))?.settings.find((st) => st.id === 'permissions')?.current === 'full-access', 'the choice');
    await m.send(ref(id), 'hello');
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
    await m.send(ref(id), 'quit');
    await until(() => m.snapshot(ref(id))?.state === 'ended', 'ended');
    await until(async () => (await client.list()).find((b) => b.id === id)?.exited === true, 'the exit');
    await m.restart(ref(id));
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'restarted');
    const resume = fakeLog(root).find((l) => l.includes('"method":"thread/resume"'))!;
    expect(JSON.parse(resume).params).toMatchObject({ approvalPolicy: 'never', sandbox: 'danger-full-access', approvalsReviewer: 'user' });
    await m.close(ref(id));
  });

  const resumes = (root: string) =>
    fakeLog(root)
      .filter((l) => l.includes('"method":"thread/resume"'))
      .map((l) => (JSON.parse(l) as { params: Record<string, unknown> }).params);

  it('an app restart resumes a found session with its confirmed mode, never the Preferences default', async () => {
    const record = memoryPermissionRecord();
    const { m } = app(prefs({ approvalPolicy: 'on-request', sandbox: 'workspace-write' }), record);
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    expect(await m.setSetting(ref(id), 'permissions', 'read-only')).toMatchObject({ ok: true });
    expect(record.get(id)).toEqual({ approvalPolicy: 'on-request', sandbox: 'read-only', approvalsReviewer: 'user' });
    await m.send(ref(id), 'hello');
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
    m.detachAll();
    // A new app run whose Preferences now say "never ask".
    const { m: next } = app(prefs({ approvalPolicy: 'never', sandbox: 'danger-full-access' }), record);
    next.attach(ref(id));
    await until(() => next.snapshot(ref(id))?.state === 'idle', 'the reattached session');
    expect(resumes(root).at(-1)).toMatchObject({ threadId: 'thread-1', approvalPolicy: 'on-request', sandbox: 'read-only' });
    expect(next.snapshot(ref(id))?.session?.setup.sandbox).toBe('readOnly');
    expect(next.snapshot(ref(id))?.settings.find((st) => st.id === 'permissions')?.current).toBe('read-only');
    await next.close(ref(id));
    expect(record.get(id)).toBeUndefined();
  });

  it('with no view and no record, an app restart resumes with the strictest values and says so', async () => {
    const { m } = app(prefs({ approvalPolicy: 'never', sandbox: 'workspace-write' }), memoryPermissionRecord());
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    await m.send(ref(id), 'hello');
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
    m.detachAll();
    const { m: next } = app(prefs({ approvalPolicy: 'never', sandbox: 'danger-full-access' }), memoryPermissionRecord());
    next.attach(ref(id));
    await until(() => next.snapshot(ref(id))?.state === 'idle', 'the reattached session');
    expect(resumes(root).at(-1)).toMatchObject({ approvalPolicy: 'untrusted', sandbox: 'read-only' });
    const view = next.snapshot(ref(id))!;
    expect(view.session?.setup.permissionMode).toBe('untrusted');
    expect(JSON.stringify(view.entries)).toContain('were not known');
    await next.close(ref(id));
  });

  it('a confirmed Codex Auto-review preset is recorded and a later app run resumes with it', async () => {
    const record = memoryPermissionRecord();
    const { m } = app(prefs({ approvalPolicy: 'on-request', sandbox: 'workspace-write' }), record);
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    // A new session never starts with it: the user is asked.
    expect(JSON.parse(fakeLog(root).find((l) => l.includes('"method":"thread/start"'))!).params).toMatchObject({ approvalsReviewer: 'user' });
    expect(record.get(id)?.approvalsReviewer ?? 'user').toBe('user');
    // (main's IPC gate confirmed it before this call)
    expect(await m.setSetting(ref(id), 'permissions', 'auto-review')).toMatchObject({ ok: true });
    expect(record.get(id)).toEqual({ approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' });
    await m.send(ref(id), 'hello');
    await until(() => m.snapshot(ref(id))?.session?.setup.reviewer === 'auto_review', 'the applied reviewer');
    const turn = fakeLog(root).find((l) => l.includes('"method":"turn/start"'))!;
    expect(JSON.parse(turn).params).toMatchObject({ approvalsReviewer: 'auto_review' });
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
    m.detachAll();
    const { m: next } = app(prefs({ approvalPolicy: 'on-request', sandbox: 'workspace-write' }), record);
    next.attach(ref(id));
    await until(() => next.snapshot(ref(id))?.state === 'idle', 'the reattached session');
    expect(resumes(root).at(-1)).toMatchObject({ threadId: 'thread-1', approvalsReviewer: 'auto_review' });
    expect(next.snapshot(ref(id))?.settings.find((st) => st.id === 'permissions')?.current).toBe('auto-review');
    await next.close(ref(id));
  });

  it('a Preferences Auto-review default starts a new Codex session with auto_review, and a reattach keeps each session its own record', async () => {
    const record = memoryPermissionRecord();
    const autoReview = prefs({ approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' });
    // A session started under the old default (no reviewer in Preferences: the user answers).
    const { m: before } = app(prefs({ approvalPolicy: 'on-request', sandbox: 'workspace-write' }), record);
    const rootOld = newRoot();
    const old = await before.start({ projectId: 'p1', harness: 'codex', root: rootOld, title: 'T' });
    await until(() => before.snapshot(ref(old))?.state === 'idle', 'idle');
    expect(JSON.parse(fakeLog(rootOld).find((l) => l.includes('"method":"thread/start"'))!).params).toMatchObject({ approvalsReviewer: 'user' });
    await before.send(ref(old), 'hello');
    await until(async () => (await client.list()).find((b) => b.id === old)?.sessionId === 'thread-1', 'the thread id');
    before.detachAll();
    // Preferences now say Auto-review: a new session launches with it and records it.
    const { m } = app(autoReview, record);
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    expect(JSON.parse(fakeLog(root).find((l) => l.includes('"method":"thread/start"'))!).params).toMatchObject({
      approvalPolicy: 'on-request',
      sandbox: 'workspace-write',
      approvalsReviewer: 'auto_review',
    });
    expect(m.snapshot(ref(id))?.session?.setup.reviewer).toBe('auto_review');
    expect(m.snapshot(ref(id))?.settings.find((st) => st.id === 'permissions')?.current).toBe('auto-review');
    expect(record.get(id)).toEqual({ approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' });
    // The older session reattaches with its own record (the user answering), never the new default.
    m.attach(ref(old));
    await until(() => m.snapshot(ref(old))?.state === 'idle', 'the reattached older session');
    expect(resumes(rootOld).at(-1)).toMatchObject({ threadId: 'thread-1', approvalsReviewer: 'user' });
    expect(m.snapshot(ref(old))?.settings.find((st) => st.id === 'permissions')?.current).toBe('ask');
    await m.close(ref(old));
    await m.close(ref(id));
  });

  describe('an Auto-review Preferences default never upgrades a session record', () => {
    const autoReview = prefs({ approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' });
    /** A record from before the reviewer existed: two keys, meaning the user answers. */
    const twoKey = { approvalPolicy: 'on-request', sandbox: 'workspace-write' } as const;
    /** A host that reports no permission settings: only the record knows the session's values. */
    const noSettings = () => {
      const a = new CodexAdapter({ version: async () => '0.173.0' });
      const start = a.start.bind(a);
      a.start = (opts, emit) => start(opts, (e) => (e.type === 'settings' ? undefined : emit(e)));
      return a;
    };
    const make = (permissionRecord: PermissionRecord, adapter: () => CodexAdapter = () => new CodexAdapter({ version: async () => '0.173.0' })) => {
      const m = new BrokerAgentManager({
        profileHash: () => hash,
        client: () => client,
        startClient: async () => client,
        adapter,
        permissions: autoReview,
        permissionRecord,
        retryMs: 20,
        slowRetryMs: 50,
      });
      managers.push(m);
      return m;
    };
    /** A session that has its thread, started under the earlier default (its own record is replaced by the caller). */
    const withThread = async (): Promise<{ id: string; root: string }> => {
      const { m } = app(prefs({ approvalPolicy: 'on-request', sandbox: 'workspace-write' }), memoryPermissionRecord());
      const root = newRoot();
      const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
      left.push([m, id]);
      await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
      await m.send(ref(id), 'hello');
      await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
      m.detachAll();
      return { id, root };
    };
    /** Every session a test leaves, closed even when an assertion failed: a live broker of thread-1 left behind would
     * make a later revive in this project answer 'elsewhere'. */
    const left: Array<[BrokerAgentManager, string]> = [];
    afterEach(async () => {
      for (const [m, id] of left.splice(0)) await m.close(ref(id)).catch(() => undefined);
    });
    const lastOpen = (root: string) =>
      fakeLog(root)
        .filter((l) => l.includes('"method":"thread/resume"') || l.includes('"method":"thread/start"'))
        .map((l) => (JSON.parse(l) as { params: Record<string, unknown> }).params)
        .at(-1);

    it('a reattach of a two-key record resumes with the user answering', async () => {
      const { id, root } = await withThread();
      const record = memoryPermissionRecord();
      record.set(id, { ...twoKey });
      const m = make(record);
      left.push([m, id]);
      m.attach(ref(id));
      await until(() => m.snapshot(ref(id))?.state === 'idle', 'the reattached session');
      expect(resumes(root).at(-1)).toMatchObject({ threadId: 'thread-1', ...twoKey, approvalsReviewer: 'user' });
      await m.close(ref(id));
    });

    it('a restart of a two-key record (no permission settings in the view) resumes with the user answering', async () => {
      const record = memoryPermissionRecord();
      const first = make(memoryPermissionRecord(), noSettings);
      const root = newRoot();
      const id = await first.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
      left.push([first, id]);
      await until(() => first.snapshot(ref(id))?.state === 'idle', 'idle');
      await first.send(ref(id), 'hello');
      await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
      await first.send(ref(id), 'quit');
      await until(() => first.snapshot(ref(id))?.state === 'ended', 'ended');
      await until(async () => (await client.list()).find((b) => b.id === id)?.exited === true, 'the exit');
      first.detachAll();
      record.set(id, { ...twoKey });
      const m = make(record, noSettings);
      left.push([m, id]);
      m.attach(ref(id));
      await until(() => m.snapshot(ref(id))?.state === 'ended' || m.snapshot(ref(id))?.link === 'not-running', 'the ended session');
      await m.restart(ref(id));
      await until(() => m.snapshot(ref(id))?.state === 'idle', 'restarted');
      expect(lastOpen(root)).toMatchObject({ ...twoKey, approvalsReviewer: 'user' });
      await m.close(ref(id));
    });

    it.each([
      ['a two-key record', { ...twoKey }, { ...twoKey, approvalsReviewer: 'user' }],
      [
        'a three-key record that is not the default',
        { approvalPolicy: 'untrusted', sandbox: 'read-only', approvalsReviewer: 'user' },
        { approvalPolicy: 'untrusted', sandbox: 'read-only', approvalsReviewer: 'user' },
      ],
    ] as const)('a start-again (revive) of %s resumes with its record, never the default', async (_what, kept, want) => {
      const { id, root } = await withThread();
      await client.stop(id); // the broker is gone: revive starts it again under the same id
      const record = memoryPermissionRecord();
      record.set(id, { ...kept });
      const m = make(record);
      left.push([m, id]);
      expect(await m.revive(ref(id), { harness: 'codex', root, sessionId: 'thread-1', title: 'T' })).toBe('started');
      await until(() => m.snapshot(ref(id))?.state === 'idle', 'the revived session');
      expect(resumes(root).at(-1)).toMatchObject({ threadId: 'thread-1', ...want });
      await m.close(ref(id));
    });

    it('a resume from the picker is a new session (a new agent id) and takes the Preferences default', async () => {
      const { id, root } = await withThread();
      await client.stop(id); // nothing holds the thread
      const m = make(memoryPermissionRecord());
      const fresh = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T', resume: 'thread-1' });
      left.push([m, fresh]);
      expect(fresh).not.toBe(id);
      await until(() => m.snapshot(ref(fresh))?.state === 'idle', 'the resumed session');
      expect(resumes(root).at(-1)).toMatchObject({ threadId: 'thread-1', ...twoKey, approvalsReviewer: 'auto_review' });
      await m.close(ref(fresh));
    });
  });

  it('a value codex narrows on its own is what a later app run resumes with', async () => {
    const record = memoryPermissionRecord();
    const { m } = app(prefs({ approvalPolicy: 'on-request', sandbox: 'workspace-write' }), record);
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    await m.send(ref(id), 'narrow');
    await until(() => m.snapshot(ref(id))?.session?.setup.permissionMode === 'untrusted', 'the narrowed policy');
    expect(record.get(id)).toEqual({ approvalPolicy: 'untrusted', sandbox: 'workspace-write', approvalsReviewer: 'user' });
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
    m.detachAll();
    const { m: next } = app(prefs({ approvalPolicy: 'on-request', sandbox: 'workspace-write' }), record);
    next.attach(ref(id));
    await until(() => next.snapshot(ref(id))?.state === 'idle', 'the reattached session');
    expect(resumes(root).at(-1)).toMatchObject({ approvalPolicy: 'untrusted' });
    await next.close(ref(id));
  });

  it('passes the launch marker: fresh for the first view of a launch, not for a reattach', async () => {
    const seen: Array<boolean | undefined> = [];
    const spy = () => {
      const a = new CodexAdapter({ version: async () => '0.173.0' });
      const start = a.start.bind(a);
      a.start = (opts, emit) => {
        seen.push(opts.broker?.fresh);
        return start(opts, emit);
      };
      return a;
    };
    const make = () =>
      new BrokerAgentManager({ profileHash: () => hash, client: () => client, startClient: async () => client, adapter: spy, retryMs: 20, slowRetryMs: 50 });
    const m = make();
    managers.push(m);
    const id = await m.start({ projectId: 'p1', harness: 'codex', root: newRoot(), title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    m.detachAll();
    const next = make();
    managers.push(next);
    next.attach(ref(id));
    await until(() => next.snapshot(ref(id))?.state === 'idle', 'the reattached session');
    expect(seen).toEqual([true, false]);
    await next.close(ref(id));
  });

  it('a user restart of a session whose view shows no mode uses its record, else the strictest values, never the Preferences default', async () => {
    // A host that reports no permission settings (an older view): only the record knows the mode.
    const noSettings = () => {
      const a = new CodexAdapter({ version: async () => '0.173.0' });
      const start = a.start.bind(a);
      a.start = (opts, emit) => start(opts, (e) => (e.type === 'settings' ? undefined : emit(e)));
      return a;
    };
    const make = (p: () => AgentPermissions, permissionRecord: PermissionRecord) => {
      const m = new BrokerAgentManager({
        profileHash: () => hash,
        client: () => client,
        startClient: async () => client,
        adapter: noSettings,
        permissions: p,
        permissionRecord,
        retryMs: 20,
        slowRetryMs: 50,
      });
      managers.push(m);
      return m;
    };
    const record = memoryPermissionRecord();
    const m = make(prefs({ approvalPolicy: 'untrusted', sandbox: 'workspace-write' }), record);
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    await m.send(ref(id), 'hello');
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
    await m.send(ref(id), 'quit');
    await until(() => m.snapshot(ref(id))?.state === 'ended', 'ended');
    await until(async () => (await client.list()).find((b) => b.id === id)?.exited === true, 'the exit');
    // The Preferences default changed since: the session's own record wins; with none, the strictest values.
    const rerun = async (r: PermissionRecord, want: Record<string, string>) => {
      const next = make(prefs({ approvalPolicy: 'never', sandbox: 'danger-full-access' }), r);
      for (const other of managers) if (other !== next) other.detachAll();
      next.attach(ref(id));
      await until(() => next.snapshot(ref(id))?.state === 'ended' || next.snapshot(ref(id))?.link === 'not-running', 'the ended session');
      await next.restart(ref(id));
      await until(() => next.snapshot(ref(id))?.state === 'idle', 'restarted');
      // A restart resumes the thread (or starts one when none was recorded yet): either way, these values.
      const opened = fakeLog(root)
        .filter((l) => l.includes('"method":"thread/resume"') || l.includes('"method":"thread/start"'))
        .map((l) => (JSON.parse(l) as { params: Record<string, unknown> }).params);
      expect(opened.at(-1)).toMatchObject(want);
      await next.send(ref(id), 'quit');
      await until(() => next.snapshot(ref(id))?.state === 'ended', 'ended again');
      await until(async () => (await client.list()).find((b) => b.id === id)?.exited === true, 'the exit');
      return next;
    };
    await rerun(record, { approvalPolicy: 'untrusted', sandbox: 'workspace-write' });
    const last = await rerun(memoryPermissionRecord(), { approvalPolicy: 'untrusted', sandbox: 'read-only' });
    await last.close(ref(id));
  });

  it('a Claude bypass start asks the helper to allow it, and an older helper gets an honest error', async () => {
    const specs: unknown[] = [];
    const old = {
      start: async (_id: string, spec: Record<string, unknown>) => {
        specs.push(spec);
        throw new Error('agent spec: unknown field "allowBypass"');
      },
      list: async () => [],
    } as unknown as BrokerClient;
    const perms = (mode: AgentPermissions['claude']['permissionMode']) => () => ({ ...DEFAULT_AGENT_PERMISSIONS, claude: { permissionMode: mode } });
    const make = (p: () => AgentPermissions) =>
      new BrokerAgentManager({
        profileHash: () => hash,
        client: () => old,
        startClient: async () => old,
        adapter: () => new CodexAdapter(),
        permissions: p,
      });
    const root = newRoot();
    await expect(make(perms('bypassPermissions')).start({ projectId: 'p1', harness: 'claude', root, title: 'T' })).rejects.toThrow(
      /older and cannot start Claude in bypass mode/,
    );
    expect(specs[0]).toMatchObject({ harness: 'claude', allowBypass: true });
    // Any other mode names no new field, so an older helper starts it as before.
    await expect(make(perms('auto')).start({ projectId: 'p1', harness: 'claude', root, title: 'T' })).rejects.toThrow(/unknown field/);
    expect(specs[1]).not.toHaveProperty('allowBypass');
  });
});

/**
 * The project remembers its sessions (docs/design/unified-tabs.md "Remembered sessions"): the app's tab memory, the
 * restorer and the manager wired as in main, over the real helper. A broker that is gone (here stopped behind the
 * app's back, as when it ended idle) is started again under its own agent id on the project's next connect.
 */
describe('a remembered session whose broker is gone (real helper, stand-in codex)', () => {
  interface Rig {
    m: BrokerAgentManager;
    store: ResumeFactsStore;
    restorer: SessionRestorer;
    /** Main's close of a tab goes through the panes seam (it stops the session and forgets the tab). */
    panes: MuxAgentPanes;
    warns: string[];
    /** The project's connection ends and comes back, as the IPC layer does it on a status edge. */
    reconnect: () => void;
    /** `hold`: a start-again waits here (in its consent check) until released: the in-flight window. */
    consent: { approved: boolean; asked: string[]; hold?: Promise<void> };
    /** Each rig is its own project: the helper is shared by every test of this file. */
    pid: string;
    ref: (agentId: string) => { projectId: string; agentId: string };
  }
  let rigs = 0;
  const rig = (store: ResumeFactsStore = memoryResumeFacts(), over: { idleMinutes?: () => number; client?: () => BrokerClient; pid?: string } = {}): Rig => {
    const warns: string[] = [];
    const pid = over.pid ?? `mem${++rigs}`;
    const ref = (agentId: string) => ({ projectId: pid, agentId });
    const consent: Rig['consent'] = { approved: true, asked: [] };
    const pick = over.client ?? (() => client);
    const restorer: SessionRestorer = new SessionRestorer({
      store,
      sessions: (projectId) => m.listed(projectId),
      revive: (r, kept) =>
        m.revive(r, kept, async (_harness, root) => {
          consent.asked.push(root);
          await consent.hold;
          if (!consent.approved) throw new Error(`${AGENT_CONSENT_REQUIRED}: ${root}`);
          return root;
        }),
      attach: (r) => m.attach(r),
      recheck: (r) => m.recheck(r),
      isConnected: () => true,
      warn: (w) => warns.push(w),
    });
    const m: BrokerAgentManager = new BrokerAgentManager({
      profileHash: () => hash,
      client: pick,
      startClient: async () => pick(),
      adapter: () => new CodexAdapter({ version: async () => '0.173.0' }),
      memory: restorer,
      ...(over.idleMinutes ? { idleMinutes: over.idleMinutes } : {}),
      warn: (w) => warns.push(w),
      retryMs: 20,
      slowRetryMs: 50,
    });
    // The thread id reaches the memory as in main: through the panes seam (no mux here).
    const panes = new MuxAgentPanes({
      profileHash: () => hash,
      mux: () => null,
      hosts: (projectId) => m.list(projectId),
      closeHost: (r) => m.close(r),
      publish: () => undefined,
      resume: store,
    });
    m.setSessionListener((r, sessionId) => panes.noteSession(r, sessionId));
    managers.push(m);
    const reconnect = (): void => {
      m.detachProject(pid);
      restorer.forgetProject(pid);
    };
    return { m, store, restorer, panes, warns, reconnect, consent, pid, ref };
  };
  const broker = async (id: string) => (await client.list()).find((b) => b.id === id);
  const count = (root: string, method: string): number => fakeLog(root).filter((l) => l.includes(`"method":"${method}"`)).length;
  const up = (r: Rig, id: string): boolean => r.m.snapshot(r.ref(id))?.link === 'attached' && r.m.snapshot(r.ref(id))?.state === 'idle';
  const tabsOf = async (r: Rig) => r.restorer.tabs(r.pid, await r.m.listed(r.pid));
  /** A session that ran a turn, then lost its broker without its tab being closed. */
  const lost = async (r: Rig, title = 'Fix the build'): Promise<{ id: string; root: string }> => {
    const root = newRoot();
    const id = await r.m.start({ projectId: r.pid, harness: 'codex', root, title });
    await until(() => up(r, id), 'idle');
    expect(await r.m.send(r.ref(id), 'hello')).toMatchObject({ ok: true });
    await until(() => r.store.entry(r.pid, id)?.sessionId === 'thread-1', 'the thread id in the tab memory');
    await until(() => count(root, 'turn/start') === 1 && up(r, id), 'the turn to end');
    r.reconnect();
    await client.stop(id); // the broker is gone and the helper kept nothing of it
    expect(await broker(id)).toBeUndefined();
    return { id, root };
  };

  it('is started again under its own id on the next connect, resuming its thread, and nothing is sent to the harness', async () => {
    const r = rig();
    const { id, root } = await lost(r);
    expect(r.store.tabs(r.pid).map((t) => t.agentId)).toEqual([id]);

    await r.restorer.restore(r.pid);
    // One tab, the same agent id (so its place in the strip, its name and its permission record apply again).
    expect(await tabsOf(r)).toMatchObject([{ agentId: id, harness: 'codex', root, title: 'Fix the build' }]);
    await until(() => up(r, id), 'the session back up');
    const log = fakeLog(root);
    expect(log.some((l) => l.includes('"method":"thread/resume"') && l.includes('thread-1'))).toBe(true);
    expect(count(root, 'thread/start')).toBe(1); // only the first start: the restore resumed
    expect(count(root, 'turn/start')).toBe(1); // no message was sent: nothing is spent
    expect(r.consent.asked).toEqual([root]);
    await until(() => r.store.entry(r.pid, id)?.tries === 0, 'the session seen up');

    // A second call of the same connection, and a reconnect while the broker lives: never a second broker.
    const started = (await broker(id))?.startedAt;
    await r.restorer.restore(r.pid);
    r.reconnect();
    await r.restorer.restore(r.pid);
    await r.m.watchProject(r.pid); // the status watch attaches to what the helper runs, as on every connect
    await until(() => up(r, id), 'attached again');
    expect((await client.list()).filter((b) => b.root === root).map((b) => [b.id, b.startedAt])).toEqual([[id, started]]);
    expect(r.consent.asked).toEqual([root]);
    expect(count(root, 'turn/start')).toBe(1);

    // The user closes the tab: the session is forgotten and no later connect brings it back.
    await r.panes.close(r.ref(id));
    expect(r.store.tabs(r.pid)).toEqual([]);
    r.reconnect();
    await r.restorer.restore(r.pid);
    expect(await broker(id)).toBeUndefined();
    expect(await tabsOf(r)).toEqual([]);
  });

  it('while its start is in flight its tab is restoring: listed at once, no Restart, no Close, no second resume; then it is up', async () => {
    const r = rig();
    const statuses: AgentStatusPush[] = [];
    r.m.setStatusListener((p) => statuses.push(p));
    const { id, root } = await lost(r);
    let release!: () => void;
    r.consent.hold = new Promise<void>((res) => (release = res));
    const pass = r.restorer.restore(r.pid);
    // The listing does not wait for the pass: the tab is there at once.
    expect(await tabsOf(r)).toMatchObject([{ agentId: id, root, startedAt: null }]);
    await until(() => r.consent.asked.length === 1, 'the start in flight');
    await until(() => r.m.snapshot(r.ref(id))?.restoring === true, 'the restoring tab');
    // Never not running meanwhile, so the pane offers no Restart; the feed says restoring.
    expect(r.m.snapshot(r.ref(id))).toMatchObject({ link: 'connecting', restoring: true });
    expect(statuses.filter((p) => p.agentId === id).at(-1)?.attention).toMatchObject({ state: 'unknown', link: 'connecting', restoring: true });
    // Main refuses what would race the start (single-flight per agent id and per harness session).
    await expect(r.m.restart(r.ref(id), async (_h, dir) => dir)).rejects.toThrow(/being started again/);
    await expect(r.m.close(r.ref(id))).rejects.toThrow(/being started again/);
    await expect(r.m.start({ projectId: r.pid, harness: 'codex', root, title: 'T', resume: 'thread-1' })).rejects.toThrow(/being started again/);
    expect((await client.list()).filter((b) => b.root === root)).toEqual([]);
    release();
    await pass;
    await until(() => up(r, id), 'the session back up');
    expect(r.m.snapshot(r.ref(id))?.restoring).toBeUndefined();
    expect(statuses.filter((p) => p.agentId === id).at(-1)?.attention?.restoring).toBeUndefined();
    expect((await client.list()).filter((b) => b.root === root).map((b) => b.id)).toEqual([id]);
    expect(count(root, 'turn/start')).toBe(1);
    await r.panes.close(r.ref(id));
  });

  it('a start that fails in flight turns its restoring tab not running with the reason, and Restart is offered again', async () => {
    const r = rig();
    const { id, root } = await lost(r);
    let release!: () => void;
    r.consent.hold = new Promise<void>((res) => (release = res));
    const pass = r.restorer.restore(r.pid);
    await until(() => r.m.snapshot(r.ref(id))?.restoring === true, 'the restoring tab');
    rmSync(root, { recursive: true, force: true }); // the directory goes while the start waits
    release();
    await pass;
    await until(() => r.m.snapshot(r.ref(id))?.link === 'not-running', 'the not-running tab');
    expect(r.m.snapshot(r.ref(id))?.restoring).toBeUndefined();
    expect(r.m.snapshot(r.ref(id))?.linkDetail).toMatch(/could not be started again: not a directory/);
    mkdirSync(root);
    r.consent.hold = undefined;
    await r.m.restart(r.ref(id), async (_h, dir) => dir);
    await until(() => up(r, id), 'restarted');
    await r.panes.close(r.ref(id));
  });

  it('survives an app restart: a new manager with the same memory starts it again', async () => {
    const first = rig();
    const { id, root } = await lost(first);
    first.m.detachAll();
    const second = rig(first.store, { pid: first.pid });
    await second.restorer.restore(second.pid);
    await until(() => up(second, id), 'the session back up');
    expect(count(root, 'thread/resume')).toBeGreaterThan(0);
    expect(count(root, 'turn/start')).toBe(1);
    await second.panes.close(second.ref(id));
  });

  it('starts nothing in a directory that is not approved: its tab is listed not running and asks, and a restart from it resumes once approved', async () => {
    const r = rig();
    const { id, root } = await lost(r);
    r.consent.approved = false;
    await r.restorer.restore(r.pid);
    expect(await broker(id)).toBeUndefined();
    expect(count(root, 'thread/resume')).toBe(0);
    // The tab is there although the helper lists nothing, and its pane knows what it was and why it is not running.
    expect(await r.m.list(r.pid)).toEqual([]);
    expect(await tabsOf(r)).toMatchObject([{ agentId: id, harness: 'codex', root, startedAt: null }]);
    await until(() => r.m.snapshot(r.ref(id))?.link === 'not-running', 'the not-running tab');
    expect(r.m.snapshot(r.ref(id))).toMatchObject({ harness: 'codex', cwd: root });
    expect(r.m.snapshot(r.ref(id))?.linkDetail).toMatch(/not approved/);
    // Refused is not failed: nothing was written about it, so the next connect asks again.
    expect(r.store.entry(r.pid, id)).toMatchObject({ halted: null, tries: 0 });
    r.reconnect();
    await r.restorer.restore(r.pid);
    expect(r.consent.asked).toEqual([root, root]);

    // The user approves from the tab and restarts: the session resumes from what the app remembered.
    r.m.attach(r.ref(id));
    await until(() => r.m.snapshot(r.ref(id))?.link === 'not-running', 'the not-running tab');
    await r.m.restart(r.ref(id), async (_h, dir) => dir);
    await until(() => up(r, id), 'restarted');
    expect(fakeLog(root).some((l) => l.includes('"method":"thread/resume"') && l.includes('thread-1'))).toBe(true);
    expect(count(root, 'thread/start')).toBe(1);
    await r.panes.close(r.ref(id));
  });

  it('a start that fails leaves the tab not running with the reason and is not tried again by itself', async () => {
    const r = rig();
    const { id, root } = await lost(r);
    rmSync(root, { recursive: true, force: true }); // the directory is gone
    await r.restorer.restore(r.pid);
    expect(await broker(id)).toBeUndefined();
    const halted = r.store.entry(r.pid, id)?.halted ?? '';
    expect(halted).toMatch(/could not be started again/);
    await until(() => r.m.snapshot(r.ref(id))?.link === 'not-running', 'the not-running tab');
    expect(r.m.snapshot(r.ref(id))?.linkDetail).toBe(halted);
    mkdirSync(root);
    r.reconnect();
    await r.restorer.restore(r.pid);
    // The directory is back, but a failed session is the user's to restart: nothing was even asked.
    expect(r.consent.asked).toEqual([root]);
    expect(await broker(id)).toBeUndefined();
    expect(await tabsOf(r)).toMatchObject([{ agentId: id }]);
  });

  it('a session the helper still runs is attached to, never started a second time', async () => {
    const r = rig();
    const root = newRoot();
    const id = await r.m.start({ projectId: r.pid, harness: 'codex', root, title: 'T' });
    await until(() => up(r, id), 'idle');
    const started = (await broker(id))?.startedAt;
    r.reconnect();
    expect(await r.m.revive(r.ref(id), { harness: 'codex', root, sessionId: 'thread-1', title: 'T' })).toBe('held');
    await r.restorer.restore(r.pid);
    await until(() => up(r, id), 'attached again');
    expect((await client.list()).filter((b) => b.root === root).map((b) => [b.id, b.startedAt])).toEqual([[id, started]]);
    expect(count(root, 'thread/start')).toBe(1);
    expect(r.consent.asked).toEqual([]);
    await r.panes.close(r.ref(id));
  });

  it('a session whose harness ended (the helper says so) is not started again by itself; a restart from its tab clears that', async () => {
    const r = rig();
    const root = newRoot();
    const id = await r.m.start({ projectId: r.pid, harness: 'codex', root, title: 'T' });
    await until(() => up(r, id), 'idle');
    await r.m.send(r.ref(id), 'hello');
    await until(() => r.store.entry(r.pid, id)?.sessionId === 'thread-1', 'the thread id in the tab memory');
    await r.m.send(r.ref(id), 'quit');
    await until(() => r.store.entry(r.pid, id)?.halted === REASON_ENDED, 'the ended harness in the tab memory');
    // The helper drops the ended session (as its collection does): the tab stays, not running, and is not started.
    r.reconnect();
    await client.stop(id);
    await r.restorer.restore(r.pid);
    expect(await broker(id)).toBeUndefined();
    expect(r.consent.asked).toEqual([]);
    expect(await tabsOf(r)).toMatchObject([{ agentId: id, startedAt: null }]);
    await until(() => r.m.snapshot(r.ref(id))?.link === 'not-running', 'the not-running tab');
    expect(r.m.snapshot(r.ref(id))?.linkDetail).toBe(REASON_ENDED);
    // The user restarts it: it resumes, and is an ordinary remembered session again.
    await r.m.restart(r.ref(id), async (_h, dir) => dir);
    await until(() => up(r, id), 'restarted');
    await until(() => r.store.entry(r.pid, id)?.halted === null, 'the tab memory cleared');
    expect(fakeLog(root).some((l) => l.includes('"method":"thread/resume"') && l.includes('thread-1'))).toBe(true);
    await r.panes.close(r.ref(id));
  });

  it('a view that ended for another reason than its harness (its attach was replaced) is never taken for an ended harness', async () => {
    const r = rig();
    const seen = vi.spyOn(r.restorer, 'seen');
    const id = await r.m.start({ projectId: r.pid, harness: 'codex', root: newRoot(), title: 'T' });
    await until(() => up(r, id), 'idle');
    // The helper serves one attach at a time: this one ends the app's view, while the harness runs on.
    const listed = (await broker(id))!;
    const intruder = await client.attach(id, Math.max(0, listed.nextSeq - 1), { onEvent: () => undefined, onClose: () => undefined, onGap: () => undefined } as unknown as AttachHandlers);
    const intruded = client.froms.get(id)!.length;
    await until(() => client.froms.get(id)!.length > intruded, 'the app to attach again');
    intruder.close();
    await until(() => up(r, id), 'the rebuilt view');
    expect(seen.mock.calls.filter((c) => c[1] === 'ended')).toEqual([]);
    expect(r.store.entry(r.pid, id)).toMatchObject({ tab: true, halted: null });
    await r.panes.close(r.ref(id));
  });

  it('a new broker is started with the idle setting, and an older helper starts it without (never a failed start)', async () => {
    // The real helper accepts "never" and a duration, and refuses a value out of bounds.
    let idle = -1;
    const r = rig(memoryResumeFacts(), { idleMinutes: () => idle });
    const id = await r.m.start({ projectId: r.pid, harness: 'codex', root: newRoot(), title: 'T' });
    await until(() => up(r, id), 'idle');
    await r.m.close(r.ref(id));
    idle = 120;
    const timed = await r.m.start({ projectId: r.pid, harness: 'codex', root: newRoot(), title: 'T' });
    await r.m.close(r.ref(timed));
    idle = 99_999_999;
    await expect(r.m.start({ projectId: r.pid, harness: 'codex', root: newRoot(), title: 'T' })).rejects.toThrow(/idle minutes must be/);

    // An older helper does not know the field: the start is sent again without it.
    const specs: Array<Record<string, unknown>> = [];
    const old = {
      trustPlan: async () => ({ override: null, keys: [], level: 'untrusted' }),
      start: async (_id: string, spec: Record<string, unknown>) => {
        specs.push(spec);
        if ('idleMinutes' in spec) throw new Error('agent-start: agent spec: unknown field "idleMinutes"');
      },
      list: async () => [],
    } as unknown as BrokerClient;
    idle = -1;
    const o = rig(memoryResumeFacts(), { idleMinutes: () => idle, client: () => old });
    await expect(o.m.start({ projectId: o.pid, harness: 'codex', root: newRoot(), title: 'T' })).resolves.toEqual(expect.any(String));
    expect(specs.map((s) => s.idleMinutes)).toEqual([-1, undefined]);
    expect(o.warns.join('\n')).toMatch(/older and ignores the agent idle setting/);
    // At the default the field is never sent at all.
    specs.length = 0;
    idle = 0;
    await o.m.start({ projectId: o.pid, harness: 'codex', root: newRoot(), title: 'T' });
    expect(specs).toHaveLength(1);
    expect(specs[0]).not.toHaveProperty('idleMinutes');
    o.m.detachAll();
  });
});

describe('fork into a new tab', () => {
  const sameRoot = async (_h: string, root: string): Promise<string> => root;

  it('a Codex fork is a new agent id in the same directory, from the source thread, with the source permissions; the source is untouched', async () => {
    const record = memoryPermissionRecord();
    const { m } = app(undefined, record);
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'Fix the build' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    expect(await m.setSetting(ref(id), 'permissions', 'read-only')).toMatchObject({ ok: true });
    await m.send(ref(id), 'hello');
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'the turn to end');
    const authorized: Array<[string, string]> = [];
    const forked = await m.fork(ref(id), 'Fix the build (fork)', async (h, r) => {
      authorized.push([h, r]);
      return r;
    });
    expect(forked.agentId).not.toBe(id);
    expect(forked).toMatchObject({ harness: 'codex', root });
    expect(authorized).toEqual([['codex', root]]);
    await until(() => m.snapshot(ref(forked.agentId))?.state === 'idle', 'the fork to run');
    const forks = fakeLog(root).filter((l) => l.includes('"method":"thread/fork"')).map((l) => (JSON.parse(l) as { params: Record<string, unknown> }).params);
    expect(forks).toEqual([expect.objectContaining({ threadId: 'thread-1', cwd: root, approvalPolicy: 'on-request', sandbox: 'read-only' })]);
    expect(record.get(forked.agentId)).toEqual(record.get(id));
    expect(m.snapshot(ref(forked.agentId))?.session?.sessionId).toBe('thread-fork');
    expect(m.snapshot(ref(id))?.session?.sessionId).toBe('thread-1');
    const listed = await client.list();
    expect(listed.find((b) => b.id === forked.agentId)).toMatchObject({ root, title: 'Fix the build (fork)', harness: 'codex' });
    expect(listed.find((b) => b.id === id)).toMatchObject({ sessionId: 'thread-1', live: true });
    await m.close(ref(forked.agentId));
    await m.close(ref(id));
  });

  it('starts nothing when the directory now resolves elsewhere, or there is no conversation yet', async () => {
    const { m } = app();
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    await expect(m.fork(ref(id), 'T (fork)', sameRoot)).rejects.toThrow(/no conversation/);
    await m.send(ref(id), 'hello');
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'the turn to end');
    const before = (await client.list()).length;
    await expect(m.fork(ref(id), 'T (fork)', async () => `${root}-elsewhere`)).rejects.toThrow(/resolves to another path/);
    expect((await client.list()).length).toBe(before);
    expect(fakeLog(root).some((l) => l.includes('"method":"thread/fork"'))).toBe(false);
    await m.close(ref(id));
  });

  it('a Codex fork codex refuses leaves no tab and never becomes a fresh thread', async () => {
    const record = memoryPermissionRecord();
    const { m } = app(undefined, record);
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    await m.send(ref(id), 'hello');
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'the turn to end');
    writeFileSync(join(root, 'refuse-fork'), '');
    const before = (await client.list()).map((b) => b.id);
    const err = (await m.fork(ref(id), 'T (fork)', sameRoot).catch((e: unknown) => e)) as ForkFailed;
    expect(err).toBeInstanceOf(ForkFailed);
    expect(err.message).toBe('Could not fork the session: no rollout found for thread thread-1');
    // Nothing of the fork is left: no broker, no record, no view.
    await until(async () => (await client.list()).every((b) => before.includes(b.id)), 'the failed fork to be stopped');
    expect(record.get(err.agentId)).toBeUndefined();
    expect(m.snapshot(ref(err.agentId))).toBeNull();
    expect(forksOf(m).size).toBe(0); // the close dropped the fork's intent
    // Give a view that attached again the time to start a thread: none may.
    await new Promise((r) => setTimeout(r, 500));
    const methods = fakeLog(root).map((l) => (JSON.parse(l) as { method?: string }).method);
    expect(methods.filter((x) => x === 'thread/start')).toHaveLength(1); // the source's own
    expect(methods.filter((x) => x === 'thread/fork').length).toBeGreaterThanOrEqual(1);
    expect(m.snapshot(ref(id))?.session?.sessionId).toBe('thread-1');
    await m.close(ref(id));
  });

  it('a failed fork keeps its intent until its close completed, and keeps it when the close fails', async () => {
    const { m } = app();
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    await m.send(ref(id), 'hello');
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'the turn to end');
    writeFileSync(join(root, 'refuse-fork'), '');
    const realClose = m.close.bind(m);
    const atClose: number[] = [];
    m.close = async (r) => {
      atClose.push(forksOf(m).size);
      return realClose(r);
    };
    await expect(m.fork(ref(id), 'T (fork)', sameRoot)).rejects.toBeInstanceOf(ForkFailed);
    expect(atClose).toEqual([1]); // still there while it is closed
    expect(forksOf(m).size).toBe(0);
    // A close that fails leaves a session that must never start as a fresh thread: its intent stays.
    m.close = async () => {
      throw new Error('the helper did not answer');
    };
    const err = (await m.fork(ref(id), 'T (fork)', sameRoot).catch((e: unknown) => e)) as ForkFailed;
    expect(err).toBeInstanceOf(ForkFailed);
    expect(forksOf(m).size).toBe(1);
    await realClose(ref(err.agentId));
    expect(forksOf(m).size).toBe(0);
    await realClose(ref(id));
  });

  it('a fork that does not run within its start time is closed with that reason', async () => {
    const { m } = app(undefined, undefined, undefined, 400);
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    await m.send(ref(id), 'hello');
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'the turn to end');
    writeFileSync(join(root, 'park-fork'), '');
    const before = (await client.list()).map((b) => b.id);
    const late = new Promise((r) => setTimeout(() => r('no answer'), 8000));
    const err = await Promise.race([m.fork(ref(id), 'T (fork)', sameRoot).catch((e: unknown) => e), late]);
    expect(err).toBeInstanceOf(ForkFailed);
    expect((err as ForkFailed).message).toBe('Could not fork the session: the fork did not start in time');
    await until(async () => (await client.list()).every((b) => before.includes(b.id)), 'the late fork to be stopped');
    unlinkSync(join(root, 'park-fork'));
    await m.close(ref(id));
  });

  it('a Codex fork whose view is lost before it runs is forked again by the next view, never started fresh', async () => {
    const { m } = app();
    const root = newRoot();
    const id = await m.start({ projectId: 'p1', harness: 'codex', root, title: 'T' });
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'idle');
    await m.send(ref(id), 'hello');
    await until(async () => (await client.list()).find((b) => b.id === id)?.sessionId === 'thread-1', 'the thread id');
    await until(() => m.snapshot(ref(id))?.state === 'idle', 'the turn to end');
    writeFileSync(join(root, 'park-fork'), '');
    const before = (await client.list()).map((b) => b.id);
    const forking = m.fork(ref(id), 'T (fork)', sameRoot);
    const forks = () => fakeLog(root).filter((l) => (JSON.parse(l) as { method?: string }).method === 'thread/fork').length;
    let next = '';
    await until(async () => {
      next = (await client.list()).find((b) => !before.includes(b.id))?.id ?? '';
      return next !== '' && forks() === 1;
    }, 'the fork asked of codex');
    // The view goes (a detach, as a disconnect does) before codex answers; the next view must fork, not start.
    m.detach(ref(next));
    unlinkSync(join(root, 'park-fork'));
    m.attach(ref(next));
    const forked = await forking;
    expect(forked.agentId).toBe(next);
    expect(m.snapshot(ref(next))?.session?.sessionId).toBe('thread-fork');
    const methods = fakeLog(root).map((l) => (JSON.parse(l) as { method?: string }).method);
    expect(methods.filter((x) => x === 'thread/start')).toHaveLength(1); // the source's own
    expect(forks()).toBe(2);
    await m.close(ref(next));
    await m.close(ref(id));
  });

  describe('a Claude fork over the real helper (stand-in claude)', () => {
    const argvs = (root: string): string[][] => {
      try {
        return readFileSync(join(root, 'claude-argv.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]);
      } catch {
        return [];
      }
    };
    /** The sessions whose transcript holds a conversation (what the history reader finds). */
    const withHistory = new Set<string>();
    const claudeApp = () => {
      const read: string[] = [];
      const seen: Array<{ agentId: string; conversed: boolean }> = [];
      // The app's memory of its tabs, as main keeps it (what a restore plans from once the broker is gone).
      const store = memoryResumeFacts();
      const restorer = new SessionRestorer({
        store,
        sessions: async () => [],
        revive: async () => 'started',
        attach: () => undefined,
        isConnected: () => true,
      });
      const memory: SessionMemory = {
        recall: (r) => restorer.recall(r),
        started: (r, facts) => restorer.started(r, facts),
        seen: (r, state, conversed) => {
          seen.push({ agentId: r.agentId, conversed });
          restorer.seen(r, state, conversed);
        },
      };
      /** What a restore would do with the tab once its broker is gone. */
      const plan = (agentId: string) => planRestore(store.tabs('p1'), []).find((step) => step.agentId === agentId);
      const record = memoryPermissionRecord();
      const m = new BrokerAgentManager({
        profileHash: () => hash,
        client: () => client,
        startClient: async () => client,
        permissionRecord: record,
        memory,
        adapter: (h) =>
          h === 'claude'
            ? new ClaudeAdapter({
                auth: async () => null,
                statusDelayMs: 0,
                sessions: {
                  list: async () => [],
                  // The source's transcript has its turn; the fork has none until its own (as the probe showed).
                  history: async (id: string) => {
                    read.push(id);
                    if (!withHistory.has(id)) return [];
                    return [{ type: 'user', uuid: 'u1', parent_tool_use_id: null, message: { role: 'user', content: 'hello' } }];
                  },
                  rename: async () => true,
                },
              })
            : new CodexAdapter({ version: async () => '0.173.0' }),
        retryMs: 20,
        slowRetryMs: 50,
      });
      managers.push(m);
      return { m, seen, record, read, plan };
    };
    /** A Claude source with a turn, and its fork up. */
    const forked = async () => {
      const app = claudeApp();
      const root = newRoot();
      const src = await app.m.start({ projectId: 'p1', harness: 'claude', root, title: 'Source' });
      await until(idle(app.m, src), 'the source');
      await turn(app.m, src);
      const srcSession = app.m.snapshot(ref(src))!.session!.sessionId;
      withHistory.add(srcSession);
      const { agentId } = await app.m.fork(ref(src), 'Source (fork)', async (_h, r) => r);
      await until(idle(app.m, agentId), 'the fork');
      const own = app.m.snapshot(ref(agentId))!.session!.sessionId;
      return { ...app, root, src, srcSession, fork: agentId, own };
    };
    const idle = (m: BrokerAgentManager, id: string) => () => m.snapshot(ref(id))?.link === 'attached' && m.snapshot(ref(id))?.state === 'idle';
    const turn = async (m: BrokerAgentManager, id: string): Promise<void> => {
      const n = m.snapshot(ref(id))!.entries.filter((e) => e.type === 'item').length;
      expect(await m.send(ref(id), 'hello')).toMatchObject({ ok: true });
      await until(() => (m.snapshot(ref(id))?.entries.filter((e) => e.type === 'item').length ?? 0) > n && m.snapshot(ref(id))?.state === 'idle', 'the turn');
    };
    const stopped = async (m: BrokerAgentManager, id: string): Promise<void> => {
      await m.stop(ref(id));
      await until(() => m.snapshot(ref(id))?.state === 'ended' || m.snapshot(ref(id))?.link === 'not-running', 'the end');
    };

    it('launches the binary as a fork of the source; until its own turn a restart forks again, never resumes', async () => {
      const { m, seen, record, read, plan } = claudeApp();
      const root = newRoot();
      const src = await m.start({ projectId: 'p1', harness: 'claude', root, title: 'Source' });
      await until(idle(m, src), 'the source');
      await turn(m, src);
      const srcSession = m.snapshot(ref(src))!.session!.sessionId;
      withHistory.add(srcSession);
      const forked = await m.fork(ref(src), 'Source (fork)', async (_h, r) => r);
      await until(idle(m, forked.agentId), 'the fork');
      const forkSession = m.snapshot(ref(forked.agentId))!.session!.sessionId;
      expect(forkSession).not.toBe(srcSession);
      // Its first view shows the source's conversation (the fork has no transcript of its own yet).
      expect(read).toContain(srcSession);
      await until(() => m.snapshot(ref(forked.agentId))!.entries.some((e) => e.type === 'user'), "the source's history in the fork");
      const launch = argvs(root).at(-1)!;
      expect(launch).toEqual(expect.arrayContaining([`--resume=${srcSession}`, '--fork-session', `--session-id=${forkSession}`]));
      expect(launch.indexOf('--fork-session')).toBeLessThan(launch.indexOf(`--session-id=${forkSession}`));
      expect(record.get(forked.agentId)).toEqual(record.get(src));
      // The fork shows the source's conversation, but has had no turn: never told as conversed.
      expect(seen.filter((x) => x.agentId === forked.agentId).every((x) => !x.conversed)).toBe(true);
      // Once its broker is gone there is nothing to resume: a restore forgets it, as a new tab with no turn.
      expect(plan(forked.agentId)).toEqual({ agentId: forked.agentId, kind: 'forget', why: 'nothing-to-resume' });
      await stopped(m, forked.agentId);
      const reads = read.filter((x) => x === srcSession).length;
      await m.restart(ref(forked.agentId));
      // Its view goes before it is up and another opens: that one shows the fork too (the source's history).
      m.detach(ref(forked.agentId));
      m.attach(ref(forked.agentId));
      await until(idle(m, forked.agentId), 'the restarted fork');
      await until(() => read.filter((x) => x === srcSession).length > reads, "the source's history again");
      expect(read.at(-1)).toBe(srcSession);
      const again = argvs(root).at(-1)!;
      expect(again).toEqual(expect.arrayContaining([`--resume=${srcSession}`, '--fork-session']));
      expect(again).not.toContain(`--resume=${forkSession}`);
      // Its own turn: from then on it is a conversation of its own, resumed as itself.
      const ownSession = m.snapshot(ref(forked.agentId))!.session!.sessionId;
      await turn(m, forked.agentId);
      await until(() => seen.some((x) => x.agentId === forked.agentId && x.conversed), 'told conversed');
      await stopped(m, forked.agentId);
      await m.restart(ref(forked.agentId));
      await until(idle(m, forked.agentId), 'the resumed fork');
      const resumed = argvs(root).at(-1)!;
      expect(resumed).toContain(`--resume=${ownSession}`);
      expect(resumed).not.toContain('--fork-session');
      await m.close(ref(forked.agentId));
      await m.close(ref(src));
    });

    it('counts its own turn from the start: a view lost while that turn runs still leaves it resumable as itself', async () => {
      const { m, seen, plan, root, fork, own } = await forked();
      expect(await m.send(ref(fork), 'a slow one')).toMatchObject({ ok: true });
      // The turn has started and not ended yet: the fork is a conversation of its own already.
      expect(seen.filter((x) => x.agentId === fork).at(-1)?.conversed).toBe(true);
      m.detach(ref(fork));
      await new Promise((r) => setTimeout(r, 2000)); // the turn ends while nothing watches
      m.attach(ref(fork));
      await until(idle(m, fork), 'the fork again');
      expect(seen.filter((x) => x.agentId === fork).at(-1)?.conversed).toBe(true);
      expect(plan(fork)).toEqual({ agentId: fork, kind: 'resume', sessionId: own });
      await stopped(m, fork);
      await m.restart(ref(fork));
      await until(idle(m, fork), 'the resumed fork');
      const resumed = argvs(root).at(-1)!;
      expect(resumed).toContain(`--resume=${own}`);
      expect(resumed).not.toContain('--fork-session');
      await m.close(ref(fork));
    });

    it('a view opened on the fork\'s own session that shows a conversation counts it, though this run saw no turn', async () => {
      const { m, seen, plan, fork, own } = await forked();
      m.detach(ref(fork));
      // A turn this run never saw (another app attached meanwhile): the fork's own transcript holds it.
      withHistory.add(own);
      m.attach(ref(fork));
      await until(() => seen.some((x) => x.agentId === fork && x.conversed), 'told conversed');
      expect(plan(fork)).toEqual({ agentId: fork, kind: 'resume', sessionId: own });
      await m.close(ref(fork));
    });

    it('forks again on a restart only while the source is idle', async () => {
      const { m, root, src, srcSession, fork } = await forked();
      await stopped(m, fork);
      const launches = argvs(root).length;
      expect(await m.send(ref(src), 'a slow one')).toMatchObject({ ok: true });
      await expect(m.restart(ref(fork))).rejects.toThrow(/forked again from its source, which is busy now/);
      expect(argvs(root)).toHaveLength(launches);
      await until(idle(m, src), 'the source idle again');
      await m.restart(ref(fork));
      await until(idle(m, fork), 'the fork again');
      expect(argvs(root).at(-1)).toEqual(expect.arrayContaining([`--resume=${srcSession}`, '--fork-session']));
      await m.close(ref(fork));
      await m.close(ref(src));
    });
  });

  describe('a Claude fork (stub helper)', () => {
    const SRC = '5f0c1e2a-0000-4000-8000-0000000000aa';
    /** A manager whose source tab is an attached, idle Claude session in `/w/app` (no real Claude). */
    const rig = (start: (spec: Record<string, unknown>) => Promise<void>, restoring: () => boolean = () => false) => {
      const starts: Array<Record<string, unknown>> = [];
      const record = memoryPermissionRecord();
      const stub = {
        list: async () => [],
        start: async (_id: string, spec: Record<string, unknown>) => {
          starts.push(spec);
          await start(spec);
        },
        attach: async () => {
          throw new Error('stub helper: no attach');
        },
      } as unknown as BrokerClient;
      const m = new BrokerAgentManager({
        profileHash: () => hash,
        client: () => stub,
        startClient: async () => stub,
        isDirectory: async () => true,
        permissionRecord: record,
        memory: { recall: () => null, started: () => undefined, seen: () => undefined, restoring },
        adapter: () => new CodexAdapter(),
        retryMs: 20,
        slowRetryMs: 50,
      });
      managers.push(m);
      const source = {
        projectId: 'p1',
        agentId: 'src',
        harness: 'claude',
        root: '/w/app',
        link: 'attached',
        view: {
          state: 'idle',
          session: { type: 'session', sessionId: SRC, capabilities: { fork: true } },
          entries: [{ type: 'user', text: 'hi' }],
          settings: [{ id: 'permissionMode', current: 'acceptEdits' }],
        },
      };
      (m as unknown as { of: () => unknown }).of = () => source;
      return { m, starts, record, source };
    };

    it('checks the source again after consent: a turn that started meanwhile forks nothing', async () => {
      const { m, starts, source } = rig(async () => undefined);
      const turnStarts = async (_h: string, root: string): Promise<string> => {
        source.view.state = 'running';
        return root;
      };
      await expect(m.fork(ref('src'), 'T (fork)', turnStarts)).rejects.toThrow();
      expect(starts).toEqual([]);
      m.detachAll();
    });

    it('refuses a source that is being started again, before consent and again after it, starting nothing', async () => {
      const asked: string[] = [];
      const consent = async (_h: string, root: string): Promise<string> => (asked.push(root), root);
      const { m, starts } = rig(async () => undefined, () => true);
      await expect(m.fork(ref('src'), 'T (fork)', consent)).rejects.toThrow(/being started again/);
      expect(asked).toEqual([]);
      // A start again that begins while consent is asked.
      let restoring = false;
      const late = rig(async () => undefined, () => restoring);
      const meanwhile = async (_h: string, root: string): Promise<string> => ((restoring = true), root);
      await expect(late.m.fork(ref('src'), 'T (fork)', meanwhile)).rejects.toThrow(/being started again/);
      expect([...starts, ...late.starts]).toEqual([]);
      m.detachAll();
      late.m.detachAll();
    });

    it('says to update the helper when an older one refuses the fork field (its own text, through the real client)', async () => {
      // What a helper from before `forkFrom` prints for it (captured from main's helper built before this change).
      const old = join(work, 'bin', 'old-helper');
      writeFileSync(old, `#!/bin/sh\ncat >/dev/null\necho 'agent-start: agent spec: unknown field "forkFrom"' >&2\nexit 2\n`);
      chmodSync(old, 0o755);
      const oldClient = new BrokerClient(new LocalBrokerSpawn(old, env), hash);
      const { m, record } = rig(async (spec) => {
        await oldClient.start('oldfork001', spec as never);
      });
      await expect(m.fork(ref('src'), 'T (fork)', sameRoot)).rejects.toThrow(
        "This host's helper is older than this app and cannot fork a Claude session. Reconnect the project to update it.",
      );
      expect(record.get('src')).toBeUndefined();
      m.detachAll();
    });
  });
});
