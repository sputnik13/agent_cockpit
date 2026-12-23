// @vitest-environment node
/**
 * The Codex adapter over a REAL helper broker with a stand-in `codex app-server` (a node
 * script on PATH: no real codex, no quota). The adapter is only a view of the app-server;
 * dropping it and attaching a new one must find the same process, and an approval that
 * was waiting must still be waiting.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@shared/agent/types';
import type { RemoteTransport } from '../../../providers/remote/transportTypes';
import { BrokerClient, LocalBrokerSpawn, RemoteBrokerSpawn, type BrokerSpawn, type BrokerSpec } from '../broker';
import { CodexAdapter } from './adapter';
import { brokerCodexTransport } from './brokerTransport';
import { CodexRpc } from './rpc';

let work: string;
let real: string;
let helper: string;
let env: NodeJS.ProcessEnv;
let hash: string;
let seq = 0;
const newId = (): string => `cx${String(++seq).padStart(6, '0')}x`;
const clients: BrokerClient[] = [];

// A stand-in app-server. It logs every line it receives to fake.log in its cwd, answers the
// requests the adapter makes, and asks for one approval when a turn says "approve".
const FAKE = `#!/usr/bin/env node
const fs = require('fs');
const rl = require('readline').createInterface({ input: process.stdin });
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const projects = {};
for (const m of process.argv.join(' ').matchAll(/("(?:[^"\\\\]|\\\\.)*")=\\{trust_level="(trusted|untrusted)"\\}/g)) projects[JSON.parse(m[1])] = { trust_level: m[2] };
const thread = () => ({ thread: { id: 'T1' }, cwd: process.cwd(), model: 'm', approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false } });
let turn = 0;
rl.on('line', (l) => {
  fs.appendFileSync('fake.log', l + '\\n');
  const m = JSON.parse(l);
  if (m.method === undefined && m.id === 9001) {
    out({ method: 'serverRequest/resolved', params: { threadId: 'T1', requestId: 9001 } });
    out({ method: 'turn/completed', params: { turn: { id: 'U' + turn, status: 'completed' } } });
    return;
  }
  if (m.method === undefined || m.id === undefined) return;
  const ok = (result) => out({ id: m.id, result });
  switch (m.method) {
    case 'initialize': return ok({ userAgent: 'fake' });
    case 'config/read': return ok({ config: { projects }, layers: [] });
    case 'thread/start': case 'thread/resume': return ok(thread());
    case 'thread/read': return ok({ thread: { id: 'T1', turns: [] } });
    case 'park': return; // never answered
    case 'turn/start': {
      turn++;
      ok({ turn: { id: 'U' + turn } });
      out({ method: 'turn/started', params: { turn: { id: 'U' + turn } } });
      const text = JSON.stringify(m.params.input);
      if (text.includes('approve')) out({ id: 9001, method: 'item/commandExecution/requestApproval', params: { threadId: 'T1', turnId: 'U' + turn, itemId: 'i1', command: 'rm x' } });
      else out({ method: 'turn/completed', params: { turn: { id: 'U' + turn, status: 'completed' } } });
      return;
    }
    default: return out({ id: m.id, error: { code: -32601, message: 'no ' + m.method } });
  }
});
`;

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'cbt-'));
  real = realpathSync(work);
  const bin = join(work, 'bin');
  mkdirSync(bin);
  helper = join(bin, 'helper');
  execFileSync('go', ['build', '-o', helper, '.'], {
    cwd: resolve(__dirname, '../../../../../remote-helper'),
    env: { ...process.env, GOCACHE: '/tmp/gocache-broker' },
  });
  writeFileSync(join(bin, 'codex'), FAKE);
  chmodSync(join(bin, 'codex'), 0o755);
  env = { PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`, HOME: work };
  hash = randomBytes(32).toString('hex');
});

afterAll(async () => {
  for (const c of clients) for (const b of await c.list().catch(() => [])) await c.stop(b.id).catch(() => undefined);
  rmSync(join(`/tmp/cockpit-agent-${process.getuid?.()}`, hash.slice(0, 16)), { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
});

/** A RemoteTransport that runs the command text it is given on this machine. */
function fakeRemote(): RemoteTransport {
  const spawner = new LocalBrokerSpawn('/bin/sh', env);
  return {
    execStream: async (command: string) => {
      const ch = await spawner.open(['-c', command]);
      return { stdin: ch.stdin, stdout: ch.stdout, stderr: ch.stderr, close: () => ch.kill() };
    },
  } as unknown as RemoteTransport;
}

const kinds: Array<[string, () => BrokerSpawn]> = [
  ['local', () => new LocalBrokerSpawn(helper, env)],
  ['remote exec channel', () => new RemoteBrokerSpawn(fakeRemote(), helper)],
];

/** Each session runs in its own directory, so its fake.log is its own. */
const dirs = new Map<string, string>();
const dirOf = (id: string): string => {
  let d = dirs.get(id);
  if (!d) {
    d = join(real, id);
    mkdirSync(d);
    dirs.set(id, d);
  }
  return d;
};
const spec = (id: string, over: Partial<BrokerSpec> = {}): BrokerSpec => ({
  harness: 'codex',
  projectRoot: real,
  dir: dirOf(id),
  sessionId: 'thread-1',
  resume: false,
  projectId: 'p1',
  profileHash: hash,
  trustKeys: [dirOf(id)],
  trustLevel: 'trusted',
  ...over,
});

const log = (id: string): string[] => {
  try {
    return readFileSync(join(dirOf(id), 'fake.log'), 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
};
const methods = (id: string, name: string): number => log(id).filter((l) => (JSON.parse(l) as { method?: string }).method === name).length;

function view(client: BrokerClient, id: string, from: number, resume?: string) {
  const events: AgentEvent[] = [];
  const adapter = new CodexAdapter({ version: async () => '0.173.0' });
  const started = adapter.start(
    { cwd: dirOf(id), ...(resume ? { resume } : {}), broker: { client, id, from, override: { key: dirOf(id), level: 'trusted' } } },
    (e) => events.push(e),
  );
  const until = async (pred: () => boolean, what: string): Promise<void> => {
    const end = Date.now() + 8000;
    while (!pred()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}; events: ${JSON.stringify(events.map((e) => e.type))}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  return { adapter, events, started, until, of: <T extends AgentEvent['type']>(t: T) => events.filter((e) => e.type === t) as Extract<AgentEvent, { type: T }>[] };
}

describe.each(kinds)('the Codex adapter over a broker (%s)', (_name, makeSpawn) => {
  vi.setConfig({ testTimeout: 30_000 });
  let client!: BrokerClient;
  beforeAll(() => {
    client = new BrokerClient(makeSpawn(), hash);
    clients.push(client);
  });

  it('starts a session through the helper, and detaching leaves the app-server alive', async () => {
    const id = newId();
    await client.start(id, spec(id));
    const v = view(client, id, 0);
    await v.started;
    expect(v.of('error')).toEqual([]);
    expect(v.events.some((e) => e.type === 'session')).toBe(true);
    v.adapter.send('hello');
    await v.until(() => v.events.some((e) => e.type === 'turn' && e.phase === 'ended'), 'the turn to end');

    await v.adapter.stop(); // what every non-stop ending of a view does
    const listed = (await client.list()).find((b) => b.id === id);
    expect(listed).toMatchObject({ live: true, exited: false });
    await client.stop(id);
  });

  it('an approval that was waiting is shown again to a new view, and answered once', async () => {
    const id = newId();
    await client.start(id, spec(id));
    const first = view(client, id, 0);
    await first.started;
    first.adapter.send('approve');
    await first.until(() => first.of('approval').length === 1, 'the approval');
    const before = (await client.list()).find((b) => b.id === id)!;

    await first.adapter.stop(); // a detach must not answer it
    await new Promise((r) => setTimeout(r, 200));
    expect(log(id).filter((l) => /^\{"id":9001,"result"/.test(l))).toEqual([]);

    // A new app run: attach at the tail, as a restore does.
    const second = view(client, id, before.nextSeq - 1, 'T1');
    await second.started;
    await second.until(() => second.of('approval').length === 1, 'the approval to come back');
    expect(second.of('approval')[0]).toMatchObject({ kind: 'command' });
    second.adapter.approve(second.of('approval')[0]!.requestId, 'accept');
    await second.until(() => second.events.some((e) => e.type === 'turn' && e.phase === 'ended'), 'the answered turn to end');
    expect(log(id).filter((l) => /^\{"id":9001,"result"/.test(l))).toHaveLength(1);
    expect(methods(id, 'initialize')).toBe(1); // the second view's initialize came from the broker's cache
    await second.adapter.stop();

    // Answered: a third view is not asked again.
    const after = (await client.list()).find((b) => b.id === id)!;
    const third = view(client, id, after.nextSeq - 1, 'T1');
    await third.started;
    await new Promise((r) => setTimeout(r, 200));
    expect(third.of('approval')).toEqual([]);
    await third.adapter.stopSession();
  });

  it('stopSession() ends the app-server; stop() alone did not', async () => {
    const id = newId();
    await client.start(id, spec(id));
    const v = view(client, id, 0);
    await v.started;
    await v.adapter.stopSession();
    expect((await client.list()).find((b) => b.id === id)).toBeUndefined();
  });

  it('a session whose process-only trust override did not take is refused', async () => {
    const id = newId();
    await client.start(id, spec(id, { trustKeys: [], trustLevel: '' })); // the helper started it with no override
    const v = view(client, id, 0); // the caller expected one
    await expect(v.started).rejects.toThrow(/process-only trust override/);
    await client.stop(id);
  });

  it('a broker session without a trust override (not even null) is refused', async () => {
    const id = newId();
    await client.start(id, spec(id));
    const a = new CodexAdapter({ version: async () => '0.173.0' });
    await expect(a.start({ cwd: dirOf(id), broker: { client, id, from: 0, sessionId: 'x' } }, () => {})).rejects.toThrow(/trust override/);
    await client.stop(id);
  });

  it('a request the app-server sends after the view detached is not shown', async () => {
    const id = newId();
    await client.start(id, spec(id));
    const v = view(client, id, 0);
    await v.started;
    v.adapter.send('approve');
    await v.until(() => v.of('approval').length === 1, 'the approval');
    const n = v.events.length;
    await v.adapter.stop();
    await new Promise((r) => setTimeout(r, 300));
    expect(v.events.slice(n).filter((e) => e.type === 'approval')).toEqual([]);
    await client.stop(id);
  });

  it('an attach that is refused ends the start with the reason, and nothing hangs', async () => {
    const v = view(client, newId(), 0);
    await expect(v.started).rejects.toThrow(/attach|helper|broker|no such/i);
    expect(v.of('status').some((s) => s.state === 'ended')).toBe(true);
  });

  it('a request in flight when the view is lost fails at once', async () => {
    const id = newId();
    await client.start(id, spec(id));
    const t = brokerCodexTransport(client, id, 0);
    const exits: string[] = [];
    const rpc = new CodexRpc(t, { notification() {}, request() {}, exit: (d) => exits.push(d), malformed() {} });
    await rpc.initialize();
    const pending = rpc.request('park', {});
    pending.catch(() => undefined);
    await new Promise((r) => setTimeout(r, 100));
    await t.close();
    await expect(pending).rejects.toThrow(/detached/);
    await client.stop(id);
  });
});
