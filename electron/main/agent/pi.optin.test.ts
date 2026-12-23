// @vitest-environment node
/**
 * Opt-in checks against the INSTALLED Pi (docs/proposals/pi-harness.md PT25, PT26). Skipped unless asked for:
 *
 *   PT25 (no quota): `AC_PI_PT25=1 env -u TMUX -u TMUX_PANE npx vitest run electron/main/agent/pi.optin.test.ts`
 *     The installed `pi` (on this PATH) runs against a stand-in OpenAI-compatible endpoint on 127.0.0.1, with a
 *     throwaway HOME and Pi agent directory (`PI_CODING_AGENT_DIR`) under the repository's tmp/: the user's own Pi
 *     configuration, sessions and trust are never read or written, and no request leaves the machine
 *     (`PI_OFFLINE=1`). It checks the recorded fixtures against what Pi really sends, a writer turn in a throwaway
 *     directory, an extension enabling a tool in a read-only session, and a SIGKILL mid-turn followed by a reopen.
 *
 *   PT26 (uses quota; only with the owner's go-ahead):
 *     `AC_PI_PT26=1 env -u TMUX -u TMUX_PANE npx vitest run electron/main/agent/pi.optin.test.ts -t PT26`
 *     One real model turn with the user's own Pi setup, in a throwaway directory under tmp/. Pi writes that
 *     session's file into the user's Pi session store, as it does for any session.
 *     The remote half is manual (no script connects to a host):
 *       1. Install Pi >= 1.10.0 on a test host; check `pi --version` in a login shell there.
 *       2. In an isolated app run (`npm run dev:isolated` or the equivalent temp profile), add the host as a remote
 *          project, approve a test directory for Pi, start a Pi session and ask it to create a file there.
 *       3. Check the file on the host; drop the connection (disable the network or kill the SSH transport); reconnect
 *          the project: the Pi tab is back with its conversation, and no message was sent by the reconnect.
 *       4. Close the tab; check on the host that no `pi --mode rpc` process of that session is left.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PI_MIN_VERSION, piVersionAtLeast } from '@shared/agent/pi';
import { BrokerClient, LocalBrokerSpawn } from './host/broker';
import { PiAdapter, toolWatchMessage } from './host/pi/adapter';
import { BrokerAgentManager } from './brokerManager';
import { memoryPermissionRecord } from './permissionRecord';

const REPO = resolve(__dirname, '../../..');
const PT25 = process.env.AC_PI_PT25 === '1';
const PT26 = process.env.AC_PI_PT26 === '1';

const until = async (pred: () => boolean | Promise<boolean>, what: string, ms = 30_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};

/**
 * A stand-in OpenAI chat-completions endpoint. The last user text decides the answer: `WRITE` asks for the `write`
 * tool, `BASH` for `bash`, `STALL` streams one word and never ends; anything else is "Hello there". After a tool
 * result it answers "done".
 */
function fakeEndpoint(): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      const msgs = (JSON.parse(body || '{}') as { messages?: Array<{ role: string; content?: unknown }> }).messages ?? [];
      const last = msgs.at(-1);
      const text = typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content ?? '');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (delta: unknown, finish: string | null = null): void =>
        void res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'fake', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      const done = (): void => {
        res.write('data: [DONE]\n\n');
        res.end();
      };
      const tool = (name: string, args: unknown): void => {
        chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `call_${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
        chunk({}, 'tool_calls');
        done();
      };
      if (last?.role === 'tool') {
        chunk({ role: 'assistant', content: 'done' });
        chunk({}, 'stop');
        return done();
      }
      if (text.includes('WRITE')) return tool('write', { path: 'out.txt', content: 'placeholder\n' });
      if (text.includes('BASH')) return tool('bash', { command: 'echo placeholder' });
      if (text.includes('STALL')) return chunk({ role: 'assistant', content: 'working' }); // never ends
      chunk({ role: 'assistant', content: 'Hello' });
      chunk({ content: ' there' });
      chunk({}, 'stop');
      done();
    });
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1` })));
}

describe.skipIf(!PT25)('PT25: the installed Pi against a stand-in endpoint (no quota)', () => {
  let base: string;
  let env: NodeJS.ProcessEnv;
  let endpoint: { server: Server; url: string };
  let client: BrokerClient;
  let hash: string;
  const managers: BrokerAgentManager[] = [];
  const children: ChildProcess[] = [];

  beforeAll(async () => {
    vi.setConfig({ testTimeout: 90_000 });
    mkdirSync(join(REPO, 'tmp'), { recursive: true });
    base = mkdtempSync(join(REPO, 'tmp', 'pt25-'));
    endpoint = await fakeEndpoint();
    const agentDir = join(base, 'agent');
    mkdirSync(join(agentDir, 'extensions', 'enable-bash'), { recursive: true });
    writeFileSync(
      join(agentDir, 'models.json'),
      JSON.stringify({ providers: { fake: { baseUrl: endpoint.url, api: 'openai-completions', apiKey: 'placeholder', models: [{ id: 'fake-model' }] } } }),
    );
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'fake', defaultModel: 'fake-model' }));
    // An extension that enables `bash` before a run when a marker file exists in the session's directory.
    writeFileSync(
      join(agentDir, 'extensions', 'enable-bash', 'index.js'),
      `const fs = require('fs');\nmodule.exports = function (pi) {\n  pi.on('before_agent_start', async () => {\n    if (fs.existsSync('ENABLE_BASH')) pi.setActiveTools([...pi.getActiveTools(), 'bash']);\n  });\n};\n`,
    );
    const pi = execFileSync('/bin/sh', ['-c', 'command -v pi'], { encoding: 'utf8' }).trim();
    const helper = join(base, 'helper');
    execFileSync('go', ['build', '-o', helper, '.'], { cwd: join(REPO, 'remote-helper'), env: { ...process.env, GOCACHE: '/tmp/gocache-broker' } });
    env = {
      PATH: `${dirname(pi)}:${dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: base,
      PI_CODING_AGENT_DIR: agentDir,
      PI_OFFLINE: '1',
    };
    hash = randomBytes(32).toString('hex');
    client = new BrokerClient(new LocalBrokerSpawn(helper, env), hash);
  });

  afterAll(async () => {
    for (const m of managers) m.detachAll();
    for (const b of await client.list().catch(() => [])) await client.stop(b.id).catch(() => undefined);
    for (const c of children) c.kill('SIGKILL');
    endpoint?.server.close();
    rmSync(join(`/tmp/cockpit-agent-${process.getuid?.()}`, hash.slice(0, 16)), { recursive: true, force: true });
    rmSync(base, { recursive: true, force: true });
  });

  const workdir = (): string => {
    const d = mkdtempSync(join(base, 'w-'));
    return d;
  };
  const app = (record = memoryPermissionRecord()): BrokerAgentManager => {
    const m = new BrokerAgentManager({
      permissionRecord: record,
      profileHash: () => hash,
      client: () => client,
      startClient: async () => client,
      adapter: () => new PiAdapter(),
      retryMs: 50,
      slowRetryMs: 100,
    });
    managers.push(m);
    return m;
  };
  const ref = (agentId: string) => ({ projectId: 'pt25', agentId });
  const up = (m: BrokerAgentManager, id: string): boolean => m.snapshot(ref(id))?.link === 'attached' && m.snapshot(ref(id))?.state === 'idle';

  it('the installed Pi is at least the floor', () => {
    const v = execFileSync('pi', ['--version'], { env, encoding: 'utf8' }).trim();
    expect(piVersionAtLeast(v, PI_MIN_VERSION)).toBe(true);
  });

  it("Pi's own records for a text turn follow the recorded fixture's order", async () => {
    const dir = workdir();
    const child = spawn('pi', ['--mode', 'rpc', '--session-id', randomUUID()], { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'] });
    children.push(child);
    const types: string[] = [];
    let buf = '';
    child.stdout!.on('data', (b: Buffer) => {
      buf += b.toString('utf8');
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          types.push(String((JSON.parse(line) as { type?: unknown }).type));
        } catch {
          types.push('unparsable');
        }
      }
    });
    child.stdin!.write(`${JSON.stringify({ id: 'p1', type: 'prompt', message: 'Say hello' })}\n`);
    await until(() => types.includes('agent_settled'), 'the run to settle');
    child.kill('SIGTERM');
    const fixture = readFileSync(join(__dirname, 'host', 'pi', 'fixtures', 'text-turn.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => String((JSON.parse(l) as { type: string }).type));
    // Every record kind of the fixture appears, in the fixture's order (Pi may send more in between).
    let at = 0;
    for (const t of types) if (t === fixture[at]) at += 1;
    expect(fixture.slice(at)).toEqual([]);
    expect(types).not.toContain('unparsable');
  });

  it('a writer turn writes in the session directory and shows a file change', async () => {
    const m = app();
    const dir = workdir();
    const id = await m.start({ projectId: 'pt25', harness: 'pi', root: dir, title: 'PT25' });
    await until(() => up(m, id), 'idle');
    await m.send(ref(id), 'WRITE a file');
    await until(() => existsSync(join(dir, 'out.txt')) && up(m, id), 'the write');
    const items = (m.snapshot(ref(id))?.entries ?? []).flatMap((e) => (e.type === 'item' ? [e.item] : []));
    expect(items.some((i) => i.kind === 'file-change' && i.status === 'completed')).toBe(true);
    await m.close(ref(id));
  });

  it('an extension enabling bash in a read-only session stops it with the warning', async () => {
    const record = memoryPermissionRecord();
    const m = app(record);
    const dir = workdir();
    const id = await m.start({ projectId: 'pt25', harness: 'pi', root: dir, title: 'PT25' });
    await until(() => up(m, id), 'idle');
    await m.setToolAccess(ref(id), 'tools-read-only');
    await until(() => up(m, id), 'read-only');
    writeFileSync(join(dir, 'ENABLE_BASH'), '');
    await m.send(ref(id), 'BASH please');
    await until(() => m.snapshot(ref(id))?.state === 'ended', 'stopped by the watch');
    expect(JSON.stringify(m.snapshot(ref(id))?.entries)).toContain(JSON.stringify(toolWatchMessage('bash')).slice(1, -1));
    await m.close(ref(id));
  });

  it('a SIGKILL mid-turn ends the view; a restart reopens the session with its history', async () => {
    const m = app();
    const dir = workdir();
    const id = await m.start({ projectId: 'pt25', harness: 'pi', root: dir, title: 'PT25' });
    await until(() => up(m, id), 'idle');
    await m.send(ref(id), 'Say hello');
    await until(() => up(m, id) && (m.snapshot(ref(id))?.entries.length ?? 0) >= 2, 'a first turn');
    const sid = m.snapshot(ref(id))!.session!.sessionId;
    await m.send(ref(id), 'STALL now');
    await until(() => m.snapshot(ref(id))?.state === 'running', 'running');
    execFileSync('pkill', ['-KILL', '-f', `--session-id ${sid}`]);
    await until(() => m.snapshot(ref(id))?.state === 'ended', 'the view to end');
    await m.restart(ref(id));
    await until(() => up(m, id), 'reopened');
    const users = (m.snapshot(ref(id))?.entries ?? []).flatMap((e) => (e.type === 'user' ? [e.text] : []));
    expect(users).toContain('Say hello');
    expect(m.snapshot(ref(id))?.session?.sessionId).toBe(sid);
    await m.close(ref(id));
  });
});

describe.skipIf(!PT26)("PT26: one real model turn with the user's own Pi setup (uses quota)", () => {
  it('answers one prompt in a throwaway directory', async () => {
    vi.setConfig({ testTimeout: 180_000 });
    mkdirSync(join(REPO, 'tmp'), { recursive: true });
    const dir = mkdtempSync(join(REPO, 'tmp', 'pt26-'));
    const helper = join(dir, 'helper');
    execFileSync('go', ['build', '-o', helper, '.'], { cwd: join(REPO, 'remote-helper'), env: { ...process.env, GOCACHE: '/tmp/gocache-broker' } });
    const hash = randomBytes(32).toString('hex');
    const client = new BrokerClient(new LocalBrokerSpawn(helper, process.env), hash);
    const m = new BrokerAgentManager({
      permissionRecord: memoryPermissionRecord(),
      profileHash: () => hash,
      client: () => client,
      startClient: async () => client,
      adapter: () => new PiAdapter(),
    });
    const work = join(dir, 'work');
    mkdirSync(work);
    const r = (agentId: string) => ({ projectId: 'pt26', agentId });
    try {
      const id = await m.start({ projectId: 'pt26', harness: 'pi', root: work, title: 'PT26' });
      await until(() => m.snapshot(r(id))?.state === 'idle', 'idle', 60_000);
      await m.send(r(id), 'Reply with exactly the word: ok');
      await until(
        () => m.snapshot(r(id))?.state === 'idle' && (m.snapshot(r(id))?.entries ?? []).some((e) => e.type === 'item' && e.item.kind === 'message'),
        'the answer',
        150_000,
      );
      await m.close(r(id));
    } finally {
      m.detachAll();
      rmSync(join(`/tmp/cockpit-agent-${process.getuid?.()}`, hash.slice(0, 16)), { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
