/**
 * The client against a REAL helper build (remote-helper, `go build`) with a fake `claude`
 * (a shell loop) as the harness: no real claude/codex and no real remote. The remote
 * path runs the same helper through a fake RemoteTransport that executes the command
 * the transport would have received.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { RemoteTransport } from '../../../providers/remote/transportTypes';
import { HostKeyTrust } from '../../../providers/remote/knownHosts';
import { startTestSshServer } from '../../../providers/remote/ssh2TestServer';
import { Ssh2Transport } from '../../../providers/remote/transport';
import { BrokerClient, BrokerError, HELPER_TOO_OLD_FOR_FILES, HELPER_TOO_OLD_TO_RENAME, type BrokerSpec } from './client';
import type { BrokerEvent } from './frames';
import { LocalBrokerSpawn, RemoteBrokerSpawn, remoteCommand, type BrokerSpawn } from './spawn';
import { buildHelper, FAKE_CLAUDE_VERSION_SH, removeBrokerState } from '../../testing/brokerRig';
import { CLAUDE_MIN_VERSION } from '@shared/agent/claude';

const SESSION = '11111111-2222-3333-4444-555555555555';
let work: string;
let helper: string;
let env: NodeJS.ProcessEnv;
const hashes: string[] = [];

const newHash = (): string => {
  const h = randomBytes(32).toString('hex');
  hashes.push(h);
  return h;
};
const specFor = (profileHash: string, over: Partial<BrokerSpec> = {}): BrokerSpec => ({
  harness: 'claude',
  projectRoot: work,
  dir: work,
  sessionId: SESSION,
  resume: false,
  projectId: 'project-1',
  profileHash,
  minVersion: CLAUDE_MIN_VERSION,
  ...over,
});
let seq = 0;
const newId = (): string => `brk${String(++seq).padStart(5, '0')}x`;

/** Collects events of one attach and lets a test wait for one. */
function listener() {
  const events: BrokerEvent[] = [];
  const waiters: Array<() => void> = [];
  let closed = false;
  return {
    events,
    handlers: {
      onEvent: (e: BrokerEvent) => {
        events.push(e);
        waiters.splice(0).forEach((w) => w());
      },
      onClose: () => {
        closed = true;
        waiters.splice(0).forEach((w) => w());
      },
    },
    isClosed: () => closed,
    async until(pred: (e: BrokerEvent[]) => boolean, ms = 8000): Promise<void> {
      const end = Date.now() + ms;
      while (!pred(events)) {
        if (Date.now() > end) throw new Error(`timed out; events: ${JSON.stringify(events)}`);
        await new Promise<void>((r) => {
          waiters.push(r);
          setTimeout(r, 50);
        });
      }
    },
  };
}
const lines = (e: BrokerEvent[]): string[] => e.flatMap((x) => (x.type === 'frame' ? [x.line] : []));

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'bkc-'));
  const bin = join(work, 'bin');
  mkdirSync(bin);
  helper = join(bin, 'helper');
  buildHelper(helper);
  // The harness: echoes each input line as a frame; `quit` ends it with code 3.
  const claude = join(bin, 'claude');
  writeFileSync(claude, `#!/bin/sh
${FAKE_CLAUDE_VERSION_SH}
if [ "$*" = 'auth status --json' ]; then
  if [ -f "$CLAUDE_CONFIG_DIR/subscription-fixture" ]; then
    printf '{"loggedIn":true,"authMethod":"claude.ai","configDirectory":"%s"}\\n' "$CLAUDE_CONFIG_DIR"
    exit 0
  fi
  printf '{"loggedIn":false,"authMethod":"none","configDirectory":"%s"}\\n' "$CLAUDE_CONFIG_DIR"
  exit 1
fi
if [ "$*" = 'auth login --claudeai' ]; then
  [ -t 0 ] && [ -t 1 ] && [ "$BROWSER" = '/usr/bin/false' ] || exit 2
  echo 'https://claude.ai/oauth/authorize?fixture-challenge'
  IFS= read -r code
  [ "$code" = 'fixture#code' ] || exit 4
  touch "$CLAUDE_CONFIG_DIR/subscription-fixture"
  exit 0
fi
while IFS= read -r l; do
  echo "echo:$l"
  [ "$l" = quit ] && exit 3
done
`);
  chmodSync(claude, 0o755);
  // A "login shell" that records it was asked to be one, then runs the command.
  const shell = join(work, 'fakeshell');
  writeFileSync(shell, `#!/bin/sh\n[ "$1" = -lc ] || exit 9\nshift\necho BANNER-FROM-PROFILE\necho login >> ${join(work, 'shell.log')}\nexec /bin/sh -c "$@"\n`);
  chmodSync(shell, 0o755);
  // The helper uses a login shell only when $SHELL is named like a POSIX one.
  mkdirSync(join(work, 'shbin'));
  const bash = join(work, 'shbin', 'bash');
  writeFileSync(bash, readFileSync(shell));
  chmodSync(bash, 0o755);
  env = { PATH: `${bin}:/usr/bin:/bin`, HOME: work, SHELL: bash };
});

afterAll(async () => {
  for (const h of hashes) {
    // A failed test must not leave its broker running.
    const c = new BrokerClient(new LocalBrokerSpawn(helper, env), h);
    for (const b of await c.list().catch(() => [])) await c.stop(b.id).catch(() => undefined);
    removeBrokerState(h);
  }
  rmSync(work, { recursive: true, force: true });
});

/** A RemoteTransport that runs the command text it is given on this machine. */
function fakeTransport(): RemoteTransport {
  return {
    execStream: async (command: string) => {
      const child = spawn('/bin/sh', ['-c', command], { env, stdio: ['pipe', 'pipe', 'pipe'] });
      child.stdin.on('error', () => undefined);
      return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr };
    },
  } as unknown as RemoteTransport;
}

const variants: Array<[string, () => BrokerSpawn]> = [
  ['local helper', () => new LocalBrokerSpawn(helper, env)],
  ['remote exec channel', () => new RemoteBrokerSpawn(fakeTransport(), helper)],
];

describe.each(variants)('BrokerClient over a %s', (_name, makeSpawn) => {
  it('starts, lists, attaches, sends, reattaches from a sequence number, stops', async () => {
    const hash = newHash();
    const client = new BrokerClient(makeSpawn(), hash);
    const id = newId();
    const started = await client.start(id, specFor(hash));
    expect(started.id).toBe(id);
    expect(started.pid).toBeGreaterThan(0);

    const listed = await client.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id, harness: 'claude', live: true, reachable: true, attached: false, exited: false });

    const a = listener();
    const att = await client.attach(id, 0, a.handlers);
    expect(att.reply.ok).toBe(true);
    att.send('one');
    att.send('two');
    await a.until((e) => lines(e).length >= 2);
    expect(lines(a.events)).toEqual(['echo:one', 'echo:two']);
    const last = a.events.filter((e) => e.type === 'frame').at(-1) as { seq: number };

    // Detaching leaves the session running; a NEW client with no state finds and rejoins it.
    att.close();
    await a.until(() => a.isClosed());
    const again = new BrokerClient(makeSpawn(), hash);
    expect((await again.list())[0]).toMatchObject({ id, live: true, exited: false });
    const b = listener();
    const att2 = await again.attach(id, last.seq, b.handlers);
    att2.send('three');
    await b.until((e) => lines(e).length >= 1);
    expect(lines(b.events)).toEqual(['echo:three']); // nothing before the cursor is replayed
    att2.close();

    await again.stop(id);
    expect(await again.list()).toEqual([]);
  });

  it('collects a broker whose binary has ended and reports the exit', async () => {
    const hash = newHash();
    const client = new BrokerClient(makeSpawn(), hash);
    const id = newId();
    await client.start(id, specFor(hash));
    const a = listener();
    const att = await client.attach(id, 0, a.handlers);
    att.send('quit');
    await a.until((e) => e.some((x) => x.type === 'exit'));
    expect(a.events.find((x) => x.type === 'exit')).toEqual({ type: 'exit', code: 3 });
    att.close();
    expect(await client.collect()).toEqual([id]);
    expect(await client.list()).toEqual([]);
  });

  it('says why a start, stop or attach is refused', async () => {
    const hash = newHash();
    const client = new BrokerClient(makeSpawn(), hash);
    const id = newId();
    await client.start(id, specFor(hash));
    await expect(client.start(id, specFor(hash))).rejects.toMatchObject({ code: 'refused', message: expect.stringContaining('already exists') });
    await expect(client.stop(newId())).rejects.toMatchObject({ code: 'refused' });
    await expect(client.attach(newId(), 0, listener().handlers)).rejects.toMatchObject({ code: 'refused' });
    // A broker that answers but refuses (a position it never reached) is 'refused', with its words.
    await expect(client.attach(id, 99999, listener().handlers)).rejects.toMatchObject({ code: 'refused' });
    await expect(client.start(newId(), specFor(hash, { harness: 'nope' as 'claude' }))).rejects.toBeInstanceOf(BrokerError);
    await client.stop(id);
  });

  it('keeps one profile out of another', async () => {
    const mine = newHash();
    const theirs = newHash();
    const a = new BrokerClient(makeSpawn(), mine);
    const b = new BrokerClient(makeSpawn(), theirs);
    const id = newId();
    await a.start(id, specFor(mine));
    expect(await b.list()).toEqual([]);
    await expect(b.stop(id)).rejects.toMatchObject({ code: 'refused' });
    expect(await b.collect()).toEqual([]);
    expect(await a.list()).toHaveLength(1);
    await a.stop(id);
  });
});

describe('BrokerClient errors', () => {
  it('a helper that cannot be run is a spawn error, not a hang', async () => {
    const client = new BrokerClient(new LocalBrokerSpawn('/nonexistent/helper', env), newHash());
    await expect(client.list()).rejects.toMatchObject({ code: 'spawn' });
  });

  it('a helper that never answers times out and is killed', async () => {
    let killed = false;
    const silent: BrokerSpawn = {
      open: async () => ({
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: () => {
          killed = true;
        },
      }),
    };
    const client = new BrokerClient(silent, newHash(), 150);
    await expect(client.list()).rejects.toMatchObject({ code: 'timeout' });
    expect(killed).toBe(true);
    await expect(client.attach(newId(), 0, listener().handlers)).rejects.toMatchObject({ code: 'timeout' });
  });

  it('refuses ids, hashes and spec of another profile before spawning anything', async () => {
    let opened = 0;
    const counting: BrokerSpawn = { open: async () => { opened++; throw new Error('no'); } };
    expect(() => new BrokerClient(counting, 'XYZ')).toThrow(BrokerError);
    const hash = newHash();
    const client = new BrokerClient(counting, hash);
    await expect(client.stop('../../etc')).rejects.toMatchObject({ code: 'protocol' });
    await expect(client.attach('short', 0, listener().handlers)).rejects.toMatchObject({ code: 'protocol' });
    await expect(client.attach(newId(), -1, listener().handlers)).rejects.toMatchObject({ code: 'protocol' });
    await expect(client.start(newId(), specFor(newHash()))).rejects.toMatchObject({ code: 'protocol' });
    expect(opened).toBe(0);
  });
});

describe('remote command', () => {
  it('quotes every word, and only agent-start, agent-trust and agent-threads go through a login shell', () => {
    const list = remoteCommand('/home/u/.cache/helper', ['agent-stop', '--id', "a'b; rm -rf ~"]);
    expect(list).toBe(`exec /bin/sh -c 'exec "$0" "$@"' '/home/u/.cache/helper' 'agent-stop' '--id' 'a'\\''b; rm -rf ~'`);
    expect(list).not.toContain('-lc');
    const start = remoteCommand('/h', ['agent-start', '--id', 'x']);
    expect(start).toContain('-lc');
    expect(remoteCommand('/h', ['agent-trust', '--root', '/p'])).toContain('-lc'); // it resolves codex
    expect(remoteCommand('/h', ['agent-threads', 'codex', '/p'])).toContain('-lc'); // so does a thread listing
    expect(remoteCommand('/h', ['agent-thread-action', 'codex', '/p', 'x', 'archive', 'listed'])).toContain('-lc'); // and an action
    expect(remoteCommand('/h', ['agent-history', 'claude', '/p', 'x'])).not.toContain('-lc'); // it only reads files
    expect(remoteCommand('/h', ['agent-rename', 'claude', '/p', 'x', 't'])).not.toContain('-lc'); // nor does a rename
    // Outside the quotes there is nothing a csh, fish or bash parser would treat as syntax.
    expect(start.replace(/'(?:[^']|'\\'')*'/g, '').replace(/\s+/g, ' ').trim()).toBe('exec /bin/sh -c');
  });

  it('works under bash and zsh as the user shell sshd would run it with', async () => {
    for (const sh of ['/bin/bash', '/bin/zsh']) {
      const hash = newHash();
      const t = {
        execStream: async (command: string) => {
          const child = spawn(sh, ['-c', command], { env, stdio: ['pipe', 'pipe', 'pipe'] });
          child.stdin.on('error', () => undefined);
          return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr };
        },
      } as unknown as RemoteTransport;
      const client = new BrokerClient(new RemoteBrokerSpawn(t, helper), hash);
      const id = newId();
      await client.start(id, specFor(hash));
      expect(await client.list()).toHaveLength(1);
      await client.stop(id);
    }
  });

  it('a login profile that prints to stdout breaks neither start nor attach', async () => {
    const hash = newHash();
    const client = new BrokerClient(new RemoteBrokerSpawn(fakeTransport(), helper), hash);
    writeFileSync(join(work, 'shell.log'), '');
    const id = newId();
    await client.start(id, specFor(hash)); // the fake login shell prints a banner first
    expect(readFileSync(join(work, 'shell.log'), 'utf8')).toContain('login');
    writeFileSync(join(work, 'shell.log'), '');
    const a = listener();
    const att = await client.attach(id, 0, a.handlers); // no login shell, so no banner
    att.send('hi');
    await a.until((e) => lines(e).length >= 1);
    await client.list();
    await client.stop(id);
    expect(readFileSync(join(work, 'shell.log'), 'utf8')).toBe(''); // never asked for a login shell
  });
});

describe('earlier sessions and history on the helper\'s machine', () => {
  const SLUG = (dir: string): string => dir.replace(/[^a-zA-Z0-9]/g, '-');
  const claudeEnv = (cfg: string): NodeJS.ProcessEnv => ({ ...env, CLAUDE_CONFIG_DIR: cfg });
  const fixture = (): { cfg: string; cwd: string } => {
    const cfg = mkdtempSync(join(work, 'cfg-'));
    const cwd = realpathSync(mkdtempSync(join(work, 'proj-')));
    mkdirSync(join(cfg, 'projects', SLUG(cwd)), { recursive: true });
    return { cfg, cwd };
  };

  it('signs into a scoped Claude profile and launches, lists, replays and renames on both helper transports', async () => {
    const { cfg, cwd } = fixture();
    chmodSync(cfg, 0o700);
    const ordinaryConfig = mkdtempSync(join(work, 'ordinary-'));
    const named = join(cfg, '.claude', 'projects', SLUG(cwd));
    const ordinary = join(ordinaryConfig, 'projects', SLUG(cwd));
    mkdirSync(named, { recursive: true, mode: 0o700 });
    mkdirSync(ordinary, { recursive: true, mode: 0o700 });
    const file = `${SESSION}.jsonl`;
    const transcript = (content: string) => JSON.stringify({
      type: 'user', uuid: '1', parentUuid: null, message: { role: 'user', content },
    }) + '\n';
    writeFileSync(join(named, file), transcript('profile prompt'));
    writeFileSync(join(ordinary, file), transcript('ordinary prompt'));
    const local = new BrokerClient(new LocalBrokerSpawn(helper, claudeEnv(ordinaryConfig)), newHash());
    const remote = new BrokerClient(new RemoteBrokerSpawn(fakeTransport(), helper), newHash());
    for (const [index, client] of [local, remote].entries()) {
      const bound = client.forLaunchProfile(await client.resolveLaunchProfile('CLAUDE', cfg));
      expect(bound.profileBound).toBe(true);
      const brokerId = newId();
      try {
        const spec = specFor(bound.profile, { projectRoot: cwd, dir: cwd });
        await expect(bound.start(brokerId, spec)).rejects.toThrow(/sign in with Claude/u);
        await expect(bound.profileSubscriptionReady('claude')).resolves.toBe(false);
        const challenge = vi.fn((url: string, submit: (code: string) => void) => {
          expect(url).toBe('https://claude.ai/oauth/authorize?fixture-challenge');
          submit('fixture#code');
        });
        await bound.signInToProfileWithCode(AbortSignal.timeout(5000), () => undefined, challenge);
        expect(challenge).toHaveBeenCalledOnce();
        await expect(bound.profileSubscriptionReady('claude')).resolves.toBe(true);
        await bound.start(brokerId, spec);
        expect(await bound.list()).toEqual([expect.objectContaining({ id: brokerId, live: true, harness: 'claude' })]);
        expect(await client.list()).toEqual([]);
      } finally {
        await bound.stop(brokerId).catch(() => undefined);
        removeBrokerState(bound.namespace);
        rmSync(join(cfg, '.claude', 'subscription-fixture'), { force: true });
      }
      expect(await bound.threads('claude', cwd)).toEqual([expect.objectContaining({ id: SESSION })]);
      expect(await bound.claudeHistory(cwd, SESSION)).toMatchObject({
        found: true, messages: [expect.objectContaining({ message: { role: 'user', content: 'profile prompt' } })],
      });
      const title = `Updated in profile ${index}`;
      await expect(bound.claudeRename(cwd, SESSION, title)).resolves.toBe(true);
      expect(await bound.threads('claude', cwd)).toEqual([expect.objectContaining({ id: SESSION, title })]);
      expect(readFileSync(join(ordinary, file), 'utf8')).toBe(transcript('ordinary prompt'));
    }
  });

  it("lists a directory's Claude transcripts and replays one, over a remote command", async () => {
    const { cfg, cwd } = fixture();
    const dir = join(cfg, 'projects', SLUG(cwd));
    writeFileSync(
      join(dir, 'aaaaaaaa-1.jsonl'),
      '{"type":"user","uuid":"1","parentUuid":null,"gitBranch":"main","message":{"role":"user","content":"hello there"}}\n' +
        '{"type":"assistant","uuid":"2","parentUuid":"1","message":{"role":"assistant","content":[{"type":"text","text":"hi"}]}}\n',
    );
    const transport = {
      execStream: async (command: string) => {
        const child = spawn('/bin/sh', ['-c', command], { env: claudeEnv(cfg), stdio: ['pipe', 'pipe', 'pipe'] });
        child.stdin.on('error', () => undefined);
        return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr };
      },
    } as unknown as RemoteTransport;
    const client = new BrokerClient(new RemoteBrokerSpawn(transport, helper), newHash());
    expect(client.remote).toBe(true);
    const found = await client.threads('claude', cwd);
    expect(found).toEqual([{ id: 'aaaaaaaa-1', title: 'hello there', updatedAt: expect.any(Number), branch: 'main' }]);
    const h = await client.claudeHistory(cwd, 'aaaaaaaa-1');
    expect(h.total).toBe(2);
    expect(h.totalExact).toBe(true);
    expect(h.messages).toMatchObject([{ type: 'user', uuid: '1' }, { type: 'assistant', uuid: '2' }]);
    // A directory with nothing, and a refused (relative) one.
    expect(await client.threads('claude', realpathSync(mkdtempSync(join(work, 'empty-'))))).toEqual([]);
    await expect(client.threads('claude', 'relative')).rejects.toMatchObject({ code: 'refused' });
    // A session with no transcript there yet is no failure: nothing to show.
    await expect(client.claudeHistory(cwd, 'zzzzzzzz-9')).resolves.toEqual({ messages: [], total: 0, totalExact: true, found: false });
    expect(new BrokerClient(new LocalBrokerSpawn(helper, env), newHash()).remote).toBe(false);
  });

  it("titles a Claude session in the host's transcript, over a remote command", async () => {
    const { cfg, cwd } = fixture();
    const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
    const file = join(cfg, 'projects', SLUG(cwd), `${id}.jsonl`);
    writeFileSync(file, '{"type":"user","uuid":"1","parentUuid":null,"message":{"role":"user","content":"hello"}}\n');
    const transport = {
      execStream: async (command: string) => {
        const child = spawn('/bin/sh', ['-c', command], { env: claudeEnv(cfg), stdio: ['pipe', 'pipe', 'pipe'] });
        child.stdin.on('error', () => undefined);
        return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr };
      },
    } as unknown as RemoteTransport;
    const client = new BrokerClient(new RemoteBrokerSpawn(transport, helper), newHash());
    // Quotes, a shell metacharacter and a newline reach the helper as one word; the newline is a space.
    expect(await client.claudeRename(cwd, id, `it's $(nope)\nfine`)).toBe(true);
    const last = readFileSync(file, 'utf8').trimEnd().split('\n').pop()!;
    expect(JSON.parse(last)).toEqual({ type: 'custom-title', customTitle: "it's $(nope) fine", sessionId: id });
    expect((await client.threads('claude', cwd))[0]).toMatchObject({ id, title: "it's $(nope) fine" });
    // No transcript yet: nothing written, said as such.
    expect(await client.claudeRename(cwd, '11111111-2222-4333-8444-555555555555', 'later')).toBe(false);
    await expect(client.claudeRename(cwd, 'not-a-uuid', 't')).rejects.toMatchObject({ code: 'refused' });
  });

  it('a rename on a helper that predates the command says to update it', async () => {
    const old = (stderr: string): BrokerSpawn => ({
      open: async () => {
        const c = manual();
        c.stderr.end(stderr);
        c.stdout.end('');
        return { stdin: c.stdin, stdout: c.stdout, stderr: c.stderr, kill: () => undefined };
      },
    });
    for (const spawnFake of [old('2026/12/15 10:00:00 remote-helper: starting version=x protocol=1\n'), old('')]) {
      await expect(new BrokerClient(spawnFake, newHash()).claudeRename('/srv/app', 'x', 't')).rejects.toMatchObject({
        code: 'refused',
        message: HELPER_TOO_OLD_TO_RENAME,
      });
    }
  });

  it('says why a history read failed: typed answers, and the texts of helpers that predate them', async () => {
    const answering = (stderr: string, stdout = ''): BrokerSpawn => ({
      open: async () => {
        const c = manual();
        c.stderr.end(stderr);
        c.stdout.end(stdout);
        return { stdin: c.stdin, stdout: c.stdout, stderr: c.stderr, kill: () => undefined };
      },
    });
    const read = (spawnFake: BrokerSpawn) => new BrokerClient(spawnFake, newHash()).claudeHistory('/srv/app', 'aaaaaaaa-1');
    // Typed by the helper (stdout), whatever stderr says.
    await expect(read(answering('agent-history: x\n', '{"error":"no-session","reason":"no such session: aaaaaaaa-1"}\n'))).resolves.toMatchObject({
      found: false,
      messages: [],
    });
    await expect(read(answering('', '{"error":"too-large","reason":"the transcript is too large to replay"}\n'))).rejects.toMatchObject({
      name: 'HistoryReadError',
      reason: 'too-large',
    });
    await expect(read(answering('', '{"error":"unreadable","reason":"open: permission denied"}\n'))).rejects.toMatchObject({
      reason: 'unreadable',
      message: 'open: permission denied',
    });
    await expect(read(answering('', '{"messages":[],"total":3,"totalExact":false}\n'))).resolves.toMatchObject({ total: 3, totalExact: false, found: true });
    // A helper before the typed answer: its two fixed texts, then anything else as is.
    await expect(read(answering('agent-history: no such session: aaaaaaaa-1\n'))).resolves.toMatchObject({ found: false });
    await expect(read(answering('agent-history: the transcript is too large to replay\n'))).rejects.toMatchObject({ reason: 'too-large' });
    await expect(read(answering('agent-history: read: input/output error\n'))).rejects.toMatchObject({
      reason: 'unreadable',
      message: 'read: input/output error',
    });
    await expect(read(answering('', '{"messages":[],"total":0}\n'))).resolves.toMatchObject({ totalExact: true, found: true });
    // A helper before agent-history.
    for (const spawnFake of [answering('2026/12/15 10:00:00 remote-helper: starting version=x protocol=1\n'), answering('')]) {
      await expect(read(spawnFake)).rejects.toMatchObject({ reason: 'helper-too-old' });
    }
  });

  it.each(variants)("finds a session directory's files for an @ mention, never through a link, over a %s", async (_n, makeSpawn) => {
    const cwd = realpathSync(mkdtempSync(join(work, 'men-')));
    const outside = realpathSync(mkdtempSync(join(work, 'out-')));
    writeFileSync(join(outside, 'apple-secret.txt'), 'x');
    mkdirSync(join(cwd, 'src'));
    writeFileSync(join(cwd, 'src', 'apple.ts'), 'x');
    mkdirSync(join(cwd, '.git'));
    writeFileSync(join(cwd, '.git', 'apple-hook'), 'x');
    symlinkSync(outside, join(cwd, 'linked'));
    symlinkSync(join(outside, 'apple-secret.txt'), join(cwd, 'apple-link.txt'));
    const client = new BrokerClient(makeSpawn(), newHash());
    expect(await client.files(cwd, 'apple')).toEqual({ files: [{ path: 'src/apple.ts', dir: false }], truncated: false });
    // A query with a quote or a shell metacharacter reaches the helper as one word.
    expect(await client.files(cwd, "a'$(x)")).toEqual({ files: [], truncated: false });
    await expect(client.files(cwd, 'two words')).rejects.toMatchObject({ code: 'refused' });
  });

  it('a file search on a helper that predates the command says to update it', async () => {
    const old = (stderr: string): BrokerSpawn => ({
      open: async () => {
        const c = manual();
        c.stderr.end(stderr);
        c.stdout.end('');
        return { stdin: c.stdin, stdout: c.stdout, stderr: c.stderr, kill: () => undefined };
      },
    });
    for (const spawnFake of [old('2026/12/15 10:00:00 remote-helper: starting version=x protocol=1\n'), old('')]) {
      await expect(new BrokerClient(spawnFake, newHash()).files('/srv/app', 'a')).rejects.toMatchObject({
        code: 'refused',
        message: HELPER_TOO_OLD_FOR_FILES,
      });
    }
  });

  it("drops a helper's answer that names a path that could leave the directory", async () => {
    const answering = (stdout: string): BrokerSpawn => ({
      open: async () => {
        const c = manual();
        c.stderr.end('');
        c.stdout.end(stdout);
        return { stdin: c.stdin, stdout: c.stdout, stderr: c.stderr, kill: () => undefined };
      },
    });
    const files = '[{"path":"../etc/passwd","dir":false},{"path":"/etc","dir":true},{"path":".env","dir":false},{"path":"ok.ts","dir":false}]';
    expect(await new BrokerClient(answering(`{"ok":true,"files":${files},"truncated":true}\n`), newHash()).files('/srv/app', 'a')).toEqual({
      files: [{ path: 'ok.ts', dir: false }],
      truncated: true,
    });
    await expect(new BrokerClient(answering('{"ok":true}\n'), newHash()).files('/srv/app', 'a')).rejects.toMatchObject({ code: 'protocol' });
  });

  it('lists nothing, without an error, for a helper that predates the command', async () => {
    const old = (stderr: string, stdout = ''): BrokerSpawn => ({
      open: async () => {
        const c = manual();
        c.stderr.end(stderr);
        c.stdout.end(stdout);
        return { stdin: c.stdin, stdout: c.stdout, stderr: c.stderr, kill: () => undefined };
      },
    });
    // An old helper falls through to its request server: a banner on stderr, or nothing at all.
    for (const spawnFake of [old('2026/12/15 10:00:00 remote-helper: starting version=x protocol=1\n'), old('')]) {
      await expect(new BrokerClient(spawnFake, newHash()).threads('codex', '/srv/app')).resolves.toEqual([]);
    }
    // The command's own refusal is an error, not "none".
    await expect(new BrokerClient(old('agent-threads: not a directory: /x\n'), newHash()).threads('codex', '/x')).rejects.toMatchObject({
      code: 'refused',
    });
  });

  /** A helper that answers each command with `answer(argv)` on stdout (or `stderr`), recording what it was asked. */
  const recording = (answer: (argv: readonly string[]) => { stdout?: string; stderr?: string }) => {
    const asked: string[][] = [];
    const spawnFake: BrokerSpawn = {
      open: async (argv) => {
        asked.push([...argv]);
        const c = manual();
        const a = answer(argv);
        c.stderr.end(a.stderr ?? '');
        c.stdout.end(a.stdout ?? '');
        return { stdin: c.stdin, stdout: c.stdout, stderr: c.stderr, kill: () => undefined };
      },
    };
    return { asked, client: new BrokerClient(spawnFake, newHash()) };
  };
  const OLD_USAGE = { stderr: 'usage: agent-threads <claude|codex> <absolute directory>\n' };

  it('gives each listed session the actions the helper names, by its archived state; an older helper names none', async () => {
    const list = '{"sessions":[{"id":"t-0000001","title":"a","updatedAt":2}],"actions":["archive","unarchive","delete","fork"]}\n';
    const { asked, client } = recording(() => ({ stdout: list }));
    await expect(client.threads('codex', '/srv/app')).resolves.toEqual([{ id: 't-0000001', title: 'a', updatedAt: 2, actions: ['archive', 'delete'] }]);
    await expect(client.threads('codex', '/srv/app', { archived: true })).resolves.toEqual([
      { id: 't-0000001', title: 'a', updatedAt: 2, archived: true, actions: ['unarchive', 'delete'] },
    ]);
    expect(asked).toEqual([
      ['agent-threads', 'codex', '/srv/app'],
      ['agent-threads', 'codex', '/srv/app', 'archived'],
    ]);
    const older = recording(() => ({ stdout: '{"sessions":[{"id":"t-0000001","title":"a","updatedAt":2}]}\n' })).client;
    await expect(older.threads('codex', '/srv/app')).resolves.toEqual([{ id: 't-0000001', title: 'a', updatedAt: 2 }]);
  });

  it('lists no Pi session on a helper that predates the Pi list, and says an archived list needs a newer helper', async () => {
    const { client } = recording(() => OLD_USAGE);
    await expect(client.threads('pi', '/srv/app')).resolves.toEqual([]);
    await expect(client.threads('codex', '/srv/app', { archived: true })).rejects.toThrow(/older than this app/);
    // The usage refusal of a plain Codex list stays an error (this helper does know the command).
    await expect(client.threads('codex', '/srv/app')).rejects.toMatchObject({ code: 'refused' });
    const before = recording(() => ({})).client; // no agent-threads at all: the channel ends with nothing
    await expect(before.threads('codex', '/srv/app', { archived: true })).rejects.toThrow(/older than this app/);
  });

  it('asks the helper for an action with the state the list showed, and words its refusals', async () => {
    const { asked, client } = recording((argv) =>
      argv[3] === 'missing-0001' ? { stderr: 'agent-thread-action: no Codex session missing-0001 in this directory\n' } : { stdout: '{"ok":true}\n' },
    );
    await client.threadAction('codex', '/srv/app', 't-0000001', 'delete', true);
    await client.threadAction('codex', '/srv/app', 't-0000001', 'archive', false);
    expect(asked).toEqual([
      ['agent-thread-action', 'codex', '/srv/app', 't-0000001', 'delete', 'archived'],
      ['agent-thread-action', 'codex', '/srv/app', 't-0000001', 'archive', 'listed'],
    ]);
    await expect(client.threadAction('codex', '/srv/app', 'missing-0001', 'archive', false)).rejects.toThrow(
      /^no Codex session missing-0001 in this directory$/,
    );
    const before = recording(() => ({ stderr: '2026/12/15 10:00:00 remote-helper: starting version=x protocol=1\n' })).client;
    await expect(before.threadAction('codex', '/srv/app', 't-0000001', 'archive', false)).rejects.toThrow(/older than this app/);
    const odd = recording(() => ({ stdout: '{"done":1}\n' })).client;
    await expect(odd.threadAction('codex', '/srv/app', 't-0000001', 'archive', false)).rejects.toMatchObject({ code: 'protocol' });
  });
});

describe('profile-scoped Codex discovery', () => {
  it('resolves conventional and explicit locations inside the selected SSH login home over the wire', async () => {
    const loginHome = realpathSync(mkdtempSync(join(work, 'ssh-home-')));
    const conventional = join(loginHome, '.agent-cockpit', 'profiles', 'CONTENT');
    const explicit = join(loginHome, 'finance profile');
    mkdirSync(conventional, { recursive: true, mode: 0o700 });
    mkdirSync(explicit, { mode: 0o700 });
    const server = await startTestSshServer(join(loginHome, 'wire-keys'), {
      compress: false,
      onExec: (command, channel) => {
        if (!command.endsWith(" 'agent-profile-resolve'")) return false;
        const child = spawn('/bin/sh', ['-c', command], {
          env: { ...env, HOME: loginHome, SHELL: '/bin/sh' },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        channel.pipe(child.stdin);
        child.stdout.pipe(channel, { end: false });
        child.stderr.pipe(channel.stderr, { end: false });
        channel.once('close', () => child.kill());
        child.once('close', (code) => {
          channel.exit(code ?? 1);
          channel.end();
        });
        return true;
      },
    });
    const transport = new class extends Ssh2Transport {
      protected override userKnownHostsFiles(): string[] {
        return [server.knownHostsPath];
      }
      protected override hostKeyTrust(): HostKeyTrust {
        return new HostKeyTrust({
          pinnedPath: () => join(loginHome, 'profile-host-pins'),
          confirm: async () => false,
          notify: () => undefined,
        });
      }
    }();
    try {
      await transport.connect(server.spec(), { target: server.target(), readyTimeoutMs: 10_000 });
      const client = new BrokerClient(new RemoteBrokerSpawn(transport, helper), newHash());
      await expect(client.resolveLaunchProfile('CONTENT')).resolves.toMatchObject({ home: conventional });
      await expect(client.resolveLaunchProfile('FINANCE', '~/finance profile')).resolves.toMatchObject({ home: explicit });
      await expect(client.resolveLaunchProfile('FINANCE', '~/finance profile', [
        { key: 'COPY', location: explicit },
      ])).rejects.toThrow(/homes overlap/u);
    } finally {
      await transport.disconnect();
      await server.close();
    }
  });

  it('opens only the Antigravity OAuth client and scopes advertised by the scoped helper', async () => {
    const channel = manual();
    const client = new BrokerClient(channel.spawnFake, newHash())
      .forLaunchProfile({ home: '/home/content', identity: '1:2' });
    const url = new URL('https://accounts.google.com/o/oauth2/auth');
    const clientId = '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com';
    url.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: 'https://antigravity.google/oauth-callback',
      response_type: 'code',
      scope: ['aicode', 'cclog', 'cloud-platform', 'experimentsandconfigs', 'userinfo.email', 'userinfo.profile']
        .map((scope) => `https://www.googleapis.com/auth/${scope}`).concat('openid').join(' '),
    }).toString();
    const browser = vi.fn((_url: string, submit: (code: string) => void) => submit('fixture-code'));
    const run = client.signInToProfileWithCode(new AbortController().signal, () => undefined, browser, 'agy');
    const pending = (value: string) => channel.stdout.write(JSON.stringify({ state: 'pending', url: value }) + '\n');
    pending(url.href.replace(clientId, 'different-client'));
    pending(url.href + '&scope=extra');
    pending(url.href + '&response_type=token');
    pending(url.href);
    channel.stdout.end('{"state":"complete"}\n');
    await run;
    expect(browser).toHaveBeenCalledExactlyOnceWith(url.href, expect.any(Function));
    expect(JSON.parse(channel.written[1]!)).toEqual({ code: 'fixture-code' });
  });

  it('streams a scoped device challenge through the real helper and checks its readiness separately', async () => {
    const location = join(work, 'codex-login-home');
    mkdirSync(location, { mode: 0o700 });
    writeFileSync(join(work, 'bin', 'codex'), [
      '#!/bin/sh',
      '[ "$CODEX_HOME" = "$HOME/.codex" ] || exit 2',
      'read init; echo \'{"id":1,"result":{}}\'',
      'read initialized',
      'read request',
      'case "$request" in',
      '  *account/login/start*)',
      '    echo \'{"id":2,"result":{"type":"chatgptDeviceCode","loginId":"fixture","userCode":"TEST-ONLY","verificationUrl":"https://auth.openai.com/codex/device"}}\'',
      '    echo \'{"method":"account/login/completed","params":{"loginId":"fixture","success":true}}\' ;;',
      '  *account/read*) echo \'{"id":2,"result":{"requiresOpenaiAuth":true,"account":{"type":"chatgpt"}}}\' ;;',
      'esac',
      'while read line; do :; done',
    ].join('\n'), { mode: 0o700 });
    const host = new BrokerClient(new LocalBrokerSpawn(helper, env), newHash());
    const scoped = host.forLaunchProfile(await host.resolveLaunchProfile('CONTENT', location));
    const codes = vi.fn();
    await scoped.signInToProfile(new AbortController().signal, () => {}, codes);
    expect(codes.mock.calls).toEqual([['TEST-ONLY']]);
    await expect(scoped.profileAccountStatus()).resolves.toEqual({ ready: true, chatgpt: true });
  });

  it('does not transmit an agent start spec when its selection changes while opening the channel', async () => {
    const channel = manual();
    const kill = vi.fn();
    const sent = vi.fn();
    channel.stdin.on('data', sent);
    let stale = false;
    const hash = newHash();
    const client = new BrokerClient({ open: async () => {
      stale = true;
      return { ...channel, kill };
    } }, hash);
    await expect(client.start(newId(), specFor(hash), () => {
      if (stale) throw new Error('stale selection');
    })).rejects.toThrow('stale selection');
    expect(sent).not.toHaveBeenCalled();
    expect(kill).toHaveBeenCalledOnce();
  });

  it('does not send a named Antigravity fork after its source binding changes during channel open', async () => {
    const channel = manual();
    const kill = vi.fn();
    const sent = vi.fn();
    channel.stdin.on('data', sent);
    let stale = false;
    const open = vi.fn(async (_argv: readonly string[]) => {
      stale = true;
      return { ...channel, kill };
    });
    const scoped = new BrokerClient({ open }, newHash())
      .forLaunchProfile({ home: '/home/content', identity: '1:2' });
    await expect(scoped.agyFork('/project', SESSION, () => {
      if (stale) throw new Error('stale source');
    })).rejects.toThrow('stale source');
    expect(open.mock.calls).toEqual([[['agent-profile-agy-fork']]]);
    expect(sent).not.toHaveBeenCalled();
    expect(kill).toHaveBeenCalledOnce();
  });

  it('closes a scoped helper channel delivered after its presence changed', async () => {
    const channel = manual();
    const kill = vi.fn();
    let current = true;
    const open = vi.fn(async () => {
      current = false;
      return { ...channel, kill };
    });
    const originalPresence = () => {
      if (!current) throw new Error('presence changed');
    };
    const base = new BrokerClient({ open }, newHash(), undefined, undefined, originalPresence);
    const scoped = base.forLaunchProfile({ home: '/home/content', identity: '1:2' }, () => undefined);
    await expect(scoped.list()).rejects.toThrow('presence changed');
    expect(kill).toHaveBeenCalledOnce();
    await expect(scoped.list()).rejects.toThrow('presence changed');
    expect(open).toHaveBeenCalledOnce();
  });

  it('uses the real helper over both launch transports and refuses a replaced home', async () => {
    const home = join(work, 'content profile');
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(
      join(work, 'bin', 'codex'),
      [
        '#!/bin/sh',
        '[ "$CODEX_HOME" = "$HOME/.codex" ] && [ -z "$OPENAI_API_KEY" ] || exit 3',
        'read init',
        'echo \'{"id":1,"result":{}}\'',
        'read initialized',
        'read request',
        'echo \'{"id":2,"result":{"data":[{"id":"thread-1234","name":"Profile fixture","updatedAt":2}]}}\'',
        'read done',
      ].join('\n'),
      { mode: 0o700 },
    );
    const local = new BrokerClient(
      new LocalBrokerSpawn(helper, { ...env, OPENAI_API_KEY: 'fixture' }),
      newHash(),
    );
    const remote = new BrokerClient(new RemoteBrokerSpawn(fakeTransport(), helper), newHash());
    const binding = await local.resolveLaunchProfile('CONTENT', home);
    expect(binding.home).toBe(realpathSync(home));
    expect(await remote.resolveLaunchProfile('CONTENT', '~/content profile')).toEqual(binding);
    for (const client of [local, remote]) {
      await expect(client.profileCodexThreads(binding, work)).resolves.toEqual([
        { id: 'thread-1234', title: 'Profile fixture', updatedAt: 2000 },
      ]);
      await expect(
        client.profileCodexThreads({ ...binding, identity: '1:1' }, work),
      ).rejects.toThrow(/binding has changed/u);
    }
  });

  it('refuses an old helper without falling back to unprofiled session listing', async () => {
    const calls: string[][] = [];
    const client = new BrokerClient(
      {
        async open(argv) {
          calls.push([...argv]);
          const c = manual();
          c.stdout.end();
          c.stderr.end();
          return { ...c, kill: () => undefined };
        },
      },
      newHash(),
    );
    await expect(
      client.profileCodexThreads({ home: '/home/profile', identity: '1:2' }, '/project'),
    ).rejects.toThrow(/does not support agent launch profiles/u);
    expect(calls).toEqual([['agent-profile-threads']]);
  });

  it('isolates persistent brokers and their lifecycle from other homes and from the legacy namespace', async () => {
    const locations = [join(work, 'broker-content'), join(work, 'broker-finance')];
    for (const location of locations) mkdirSync(location, { mode: 0o700 });
    writeFileSync(
      join(work, 'bin', 'codex'),
      [
        '#!/bin/sh',
        'printf "%s\\n" "$CODEX_HOME" "$COCKPIT_CALLBACK_SOCK" "$@" > "$HOME/broker-test"',
        'while IFS= read -r line; do',
        '  id=$(printf "%s\\n" "$line" | /usr/bin/sed -nE \'s/.*"id":("[^"]*"|[0-9]+).*/\\1/p\')',
        '  [ -n "$id" ] || continue',
        '  case "$line" in',
        '    *config/read*)',
        '      if [ -f "$HOME/trust-fixture" ]; then',
        '        printf \'{"id":%s,"result":%s}\\n\' "$id" "$(/bin/cat "$HOME/trust-fixture")"',
        '      else',
        '        printf \'{"id":%s,"result":{"config":{"projects":{}}}}\\n\' "$id"',
        '      fi ;;',
        '    *) printf \'{"id":%s,"result":{"userAgent":"profile-fixture"}}\\n\' "$id" ;;',
        '  esac',
        'done',
      ].join('\n'),
      { mode: 0o700 },
    );
    const hash = newHash();
    const host = new BrokerClient(new LocalBrokerSpawn(helper, { ...env, COCKPIT_CALLBACK_SOCK: '/fixture/socket' }), hash);
    const bindings = await Promise.all(locations.map((location, index) => host.resolveLaunchProfile(`PROFILE_${index}`, location)));
    const [content, finance] = bindings.map((binding) => host.forLaunchProfile(binding));
    const id = newId();
    const spec = specFor(hash, { harness: 'codex', minVersion: undefined });
    try {
      await expect(content.threadAction('codex', work, 'thread-fixture', 'archive', false)).rejects.toThrow(/does not support named launch profiles/u);
      await expect(content.trustPlan(work)).resolves.toMatchObject({ level: 'trusted' });
      writeFileSync(join(locations[0], 'trust-fixture'), JSON.stringify({
        config: { projects: { [realpathSync(work)]: { trust_level: 'untrusted' } } },
      }));
      await content.start(id, spec);
      await expect(host.list()).resolves.toEqual([]);
      await expect(finance.list()).resolves.toEqual([]);
      await expect(host.stop(id)).rejects.toThrow();
      await expect(finance.attach(id, 0, listener().handlers)).rejects.toThrow();
      await finance.start(id, spec);
      for (const [index, client] of [content, finance].entries()) {
        const [{ startedAt }] = await client.list();
        await expect(client.setSession(id, 'thread-stale', '2000-01-01T00:00:00Z')).rejects.toThrow(/broker was replaced/u);
        await client.setSession(id, 'thread-fixture', startedAt);
        await expect(client.list()).resolves.toMatchObject([{ id, sessionId: 'thread-fixture', launchProfile: bindings[index] }]);
        const seen = listener();
        const channel = await client.attach(id, 0, seen.handlers);
        try {
          channel.send(JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'fixture', version: '1' } } }));
          await seen.until((events) => events.some((event) => event.type === 'direct' && event.line.includes('profile-fixture')), 2000);
        } finally {
          channel.close();
        }
        const recorded = readFileSync(join(locations[index], 'broker-test'), 'utf8');
        expect(recorded).toContain(`${join(bindings[index].home, '.codex')}\n/fixture/socket\napp-server\n`);
        expect(recorded).toContain(`sqlite_home="${join(bindings[index].home, '.codex')}"`);
        if (index === 0) expect(recorded).not.toContain('trust_level="trusted"');
        else expect(recorded).toContain('trust_level="trusted"');
      }
      const existing = listener();
      const existingChannel = await content.attach(id, 0, existing.handlers);
      try {
        renameSync(locations[0], locations[0] + '-original');
        mkdirSync(locations[0], { mode: 0o700 });
        existingChannel.send(JSON.stringify({ id: 2, method: 'thread/list' }));
        await existing.until(() => existing.isClosed(), 2000);
        expect(existing.events).toEqual([]);
      } finally {
        existingChannel.close();
      }
      await expect(content.attach(id, 0, listener().handlers)).rejects.toThrow(/binding has changed/u);
      await expect(content.setSession(id, 'thread-rebound')).rejects.toThrow(/binding has changed/u);
      await content.stop(id);
      await expect(content.list()).resolves.toEqual([]);
      await expect(finance.list()).resolves.toMatchObject([{ id, sessionId: 'thread-fixture' }]);
    } finally {
      for (const client of [content, finance]) {
        await client.stop(id).catch(() => undefined);
        removeBrokerState(client.namespace);
      }
    }
  }, 12000);
});

/** Fake channels the test drives by hand. */
function manual() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const written: string[] = [];
  stdin.on('data', (d: Buffer) => written.push(d.toString()));
  let killed = 0;
  const spawnFake: BrokerSpawn = {
    open: async () => ({ stdin, stdout, stderr, kill: () => { killed++; } }),
  };
  return { spawnFake, stdout, stderr, stdin, written, killed: () => killed };
}
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 10));
const REPLY = '{"ok":true,"nextSeq":1}\n';

describe("the host's harness status config", () => {
  it('reads the file at the fixed path on the helper machine, and reports none when absent', async () => {
    const xdg = mkdtempSync(join(work, 'xdg-'));
    const client = new BrokerClient(new LocalBrokerSpawn(helper, { ...env, XDG_CONFIG_HOME: xdg }), newHash());
    expect(await client.harnessConfig()).toEqual({ found: false, text: '' });
    mkdirSync(join(xdg, 'agent-cockpit'), { recursive: true });
    writeFileSync(join(xdg, 'agent-cockpit', 'harness.yaml'), 'version: 1\n');
    expect(await client.harnessConfig()).toEqual({ found: true, text: 'version: 1\n' });
  });
});

describe('attach lifecycle', () => {
  it('never reports a close for an attach it rejected', async () => {
    const m = manual();
    const client = new BrokerClient(m.spawnFake, newHash());
    const closes: unknown[] = [];
    const p = client.attach(newId(), 0, { onEvent: () => undefined, onClose: (r) => closes.push(r) });
    m.stdout.write('{"ok":false,"error":"no"}\n');
    await expect(p).rejects.toMatchObject({ code: 'refused', message: 'no' });
    m.stdout.end();
    await tick();
    expect(closes).toEqual([]);
  });

  it('delivers what arrives with the reply only after the caller has the handle', async () => {
    const m = manual();
    const client = new BrokerClient(m.spawnFake, newHash());
    const order: string[] = [];
    const p = client.attach(newId(), 0, { onEvent: (e) => order.push(e.type), onClose: () => order.push('close') });
    m.stdout.write(`${REPLY}0 {"id":1}\n1 x\nexit 2\n`);
    const att = await p;
    order.push('resolved');
    await tick();
    expect(att.reply.ok).toBe(true);
    expect(order).toEqual(['resolved', 'direct', 'frame', 'exit']);
  });

  it('on a broken stream delivers the good events, then closes with the reason and delivers nothing more', async () => {
    const m = manual();
    const client = new BrokerClient(m.spawnFake, newHash());
    const seen: string[] = [];
    const closes: Array<string | undefined> = [];
    const p = client.attach(newId(), 0, {
      onEvent: (e) => seen.push(e.type === 'frame' ? e.line : e.type),
      onClose: (r) => closes.push(r),
    });
    m.stdout.write(`${REPLY}1 good\n2 good2\nbogus\n`);
    await p;
    await tick();
    m.stdout.write('3 after-error\n');
    await tick();
    expect(seen).toEqual(['good', 'good2']);
    expect(closes).toHaveLength(1);
    expect(closes[0]).toMatch(/bad number/);
    expect(m.killed()).toBeGreaterThan(0);
  });

  it('close() ends the input first and does not kill a bridge that is finishing', async () => {
    const m = manual();
    const client = new BrokerClient(m.spawnFake, newHash());
    const p = client.attach(newId(), 0, { onEvent: () => undefined, onClose: () => undefined });
    m.stdout.write(REPLY);
    const att = await p;
    att.send('last words');
    att.close();
    att.send('too late');
    await tick();
    expect(m.written.join('')).toBe('last words\n');
    expect(m.stdin.writableEnded).toBe(true);
    expect(m.killed()).toBe(0);
  });

  it('rejects an attach whose first line is not a reply as a protocol error', async () => {
    const m = manual();
    const p = new BrokerClient(m.spawnFake, newHash()).attach(newId(), 0, { onEvent: () => undefined, onClose: () => undefined });
    m.stdout.write('Welcome to the remote\n');
    await expect(p).rejects.toMatchObject({ code: 'protocol' });
    expect(m.killed()).toBeGreaterThan(0);
  });

  it('refuses an input line that would become two', async () => {
    const m = manual();
    const client = new BrokerClient(m.spawnFake, newHash());
    const p = client.attach(newId(), 0, { onEvent: () => undefined, onClose: () => undefined });
    m.stdout.write(REPLY);
    const att = await p;
    expect(() => att.send('a\nb')).toThrow(BrokerError);
    expect(m.written.join('')).toBe('');
  });

  it('tells a dropped channel from a helper that explained itself', async () => {
    const dropped = manual();
    const p1 = new BrokerClient(dropped.spawnFake, newHash()).list();
    dropped.stdout.end();
    dropped.stderr.end();
    await expect(p1).rejects.toMatchObject({ code: 'closed' });

    const said = manual();
    const p2 = new BrokerClient(said.spawnFake, newHash()).stop(newId());
    said.stderr.write('agent-stop: no such broker\n');
    said.stdout.end();
    said.stderr.end();
    await expect(p2).rejects.toMatchObject({ code: 'refused', message: 'agent-stop: no such broker' });

    const odd = manual();
    const p3 = new BrokerClient(odd.spawnFake, newHash()).list();
    odd.stdout.write('Welcome!\n');
    odd.stdout.end();
    odd.stderr.end();
    await expect(p3).rejects.toMatchObject({ code: 'protocol' });
  });

  it('checks the answer to a start and sends only the known spec fields', async () => {
    const m = manual();
    const hash = newHash();
    const client = new BrokerClient(m.spawnFake, hash);
    const p = client.start(newId(), { ...specFor(hash), extra: 1 } as BrokerSpec);
    m.stdout.write('{"ok":true,"id":"other","pid":5}\n');
    m.stdout.end();
    await expect(p).rejects.toMatchObject({ code: 'protocol' });
    expect(JSON.parse(m.written.join('')).extra).toBeUndefined();
  });

  it('names the idle period only when it is not the default, so a helper older than the field starts as before', async () => {
    const hash = newHash();
    const sent = async (over: Partial<BrokerSpec>): Promise<Record<string, unknown>> => {
      const m = manual();
      const id = newId();
      const p = new BrokerClient(m.spawnFake, hash).start(id, specFor(hash, over));
      m.stdout.write(`{"ok":true,"id":"${id}","pid":5}\n`);
      m.stdout.end();
      await p;
      return JSON.parse(m.written.join('')) as Record<string, unknown>;
    };
    expect(await sent({})).not.toHaveProperty('idleMinutes');
    expect(await sent({ idleMinutes: 0 })).not.toHaveProperty('idleMinutes');
    expect(await sent({ idleMinutes: 1.5 })).not.toHaveProperty('idleMinutes');
    expect(await sent({ idleMinutes: -1 })).toMatchObject({ idleMinutes: -1 });
    expect(await sent({ idleMinutes: 480 })).toMatchObject({ idleMinutes: 480 });
  });

  it('passes the session a Claude fork starts from, and names it only for a fork', async () => {
    const hash = newHash();
    const sent = async (over: Partial<BrokerSpec>): Promise<Record<string, unknown>> => {
      const m = manual();
      const id = newId();
      const p = new BrokerClient(m.spawnFake, hash).start(id, specFor(hash, over));
      m.stdout.write(`{"ok":true,"id":"${id}","pid":5}\n`);
      m.stdout.end();
      await p;
      return JSON.parse(m.written.join('')) as Record<string, unknown>;
    };
    expect(await sent({ forkFrom: '66666666-7777-4888-9999-000000000000' })).toMatchObject({ forkFrom: '66666666-7777-4888-9999-000000000000' });
    expect(await sent({})).not.toHaveProperty('forkFrom');
    expect(await sent({ forkFrom: '' })).not.toHaveProperty('forkFrom');
  });
});
