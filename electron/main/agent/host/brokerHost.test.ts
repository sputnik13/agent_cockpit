// @vitest-environment node
/**
 * (Reused set-up.) The Codex adapter over a REAL helper broker with a stand-in `codex app-server` (a node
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
import type { HelloFrame, HostFrame } from '@shared/agent/hostProtocol';
import { BrokerClient, LocalBrokerSpawn, type BrokerSpec } from './broker';
import { CodexAdapter } from './codex/adapter';
import { BrokerHost } from './brokerHost';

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
    cwd: resolve(__dirname, '../../../../remote-helper'),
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


const hello = (id: string, epoch?: string, lastSeq?: number): HelloFrame => ({
  type: 'hello', protocol: 1, profileHash: hash, bindingId: id, key: 'k', ...(epoch ? { epoch } : {}), ...(lastSeq !== undefined ? { lastSeq } : {}),
});

function host(client: BrokerClient, id: string, from: number, onViewEnded?: () => void) {
  const h = new BrokerHost({
    bindingId: id, harness: 'codex', root: dirOf(id), profileHash: hash,
    adapter: new CodexAdapter({ version: async () => '0.173.0' }),
    broker: { client, id, from, sessionId: 'thread-1', override: { key: dirOf(id), level: 'trusted' } },
    ...(onViewEnded ? { onViewEnded } : {}),
  });
  const frames: HostFrame[] = [];
  const open = (epoch?: string, lastSeq?: number) => {
    const r = h.connect(hello(id, epoch, lastSeq));
    if (r.kind !== 'open') throw new Error('refused');
    r.connection.onFrame((f) => frames.push(f));
    return r.connection;
  };
  const until = async (pred: () => boolean, what: string): Promise<void> => {
    const end = Date.now() + 8000;
    while (!pred()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const types = (): string[] => frames.flatMap((f) => (f.type === 'event' ? [f.event.type] : []));
  const reply = (id2: number) => frames.find((f) => f.type === 'reply' && f.id === id2) as (HostFrame & { type: 'reply' }) | undefined;
  return { h, frames, open, until, types, reply };
}

describe('BrokerHost (in-process session over a helper broker)', () => {
  let client: BrokerClient;
  beforeAll(() => {
    vi.setConfig({ testTimeout: 30_000 });
    client = new BrokerClient(new LocalBrokerSpawn(helper, env), hash);
    clients.push(client);
  });

  it('runs a turn through the app protocol, and a detach leaves the session in the helper', async () => {
    const id = newId();
    await client.start(id, spec(id));
    const v = host(client, id, 0);
    const conn = v.open();
    expect(conn.welcome.harness).toBe('codex');
    await v.h.start();
    conn.send({ id: 1, op: 'send', text: 'hello' });
    await v.until(() => v.types().includes('turn') && v.reply(1) !== undefined, 'the turn');
    expect(v.reply(1)).toMatchObject({ ok: true });
    // A reader that comes later is first given what happened, then follows live.
    const lateConn = v.h.connect(hello(id));
    if (lateConn.kind !== 'open') throw new Error('refused');
    const seen: HostFrame[] = [];
    lateConn.connection.onFrame((f) => seen.push(f));
    expect(seen[0]?.type).toBe('snapshot');
    await v.h.detach();
    const listed = (await client.list()).find((b) => b.id === id);
    expect(listed).toMatchObject({ live: true, exited: false });
    await client.stop(id);
  });

  it('a waiting approval survives losing the view, is shown to the next one, and is answered once', async () => {
    const id = newId();
    await client.start(id, spec(id));
    const first = host(client, id, 0);
    const c1 = first.open();
    await first.h.start();
    c1.send({ id: 1, op: 'send', text: 'approve' });
    await first.until(() => first.types().includes('approval'), 'the approval');
    const before = (await client.list()).find((b) => b.id === id)!;
    await first.h.detach();

    const second = host(client, id, before.nextSeq - 1);
    const c2 = second.open();
    await second.h.start();
    await second.until(() => second.types().includes('approval'), 'the replayed approval');
    const approval = second.frames.flatMap((f) => (f.type === 'event' && f.event.type === 'approval' ? [f.event] : []))[0]!;
    c2.send({ id: 7, op: 'approve', requestId: approval.requestId, choiceId: approval.choices[0]!.id });
    await second.until(() => second.reply(7) !== undefined, 'the answer');
    expect(second.reply(7)).toMatchObject({ ok: true });
    await new Promise((r) => setTimeout(r, 200));
    expect(log(id).filter((l) => /^\{"id":9001,"result"/.test(l))).toHaveLength(1);
    await second.h.detach();
    await client.stop(id);
  });

  it('the stop command ends the session in the helper and is not a lost view', async () => {
    const id = newId();
    await client.start(id, spec(id));
    let ended = 0;
    const v = host(client, id, 0, () => ended++);
    const conn = v.open();
    await v.h.start();
    conn.send({ id: 3, op: 'stop' });
    await v.until(() => v.reply(3) !== undefined, 'the stop reply');
    expect((await client.list()).find((b) => b.id === id)).toBeUndefined();
    expect(ended).toBe(0);
  });

  it('the binary ending under the view reports a lost view, not a stop', async () => {
    const id = newId();
    await client.start(id, spec(id));
    let ended = 0;
    const v = host(client, id, 0, () => ended++);
    v.open();
    await v.h.start();
    await client.stop(id);
    await v.until(() => ended > 0, 'the view to report its end');
    await v.h.detach();
  });

  it('a hello for another profile is refused', () => {
    const id = newId();
    const h = new BrokerHost({
      bindingId: id, harness: 'codex', root: real, profileHash: hash,
      adapter: new CodexAdapter({ version: async () => '0.173.0' }),
      broker: { client, id, from: 0, sessionId: 's', override: null },
    });
    expect(h.connect({ ...hello(id), profileHash: 'x'.repeat(64) })).toEqual({ kind: 'refused', reason: 'profile' });
  });
});
