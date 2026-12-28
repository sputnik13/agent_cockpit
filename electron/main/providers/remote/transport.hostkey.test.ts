/**
 * Host-key verification through the real `Ssh2Transport.connect` (ssh2 stubbed at
 * the `createClient` seam, as in the conformance suite): which presented keys
 * connect, which are refused with `phase: 'hostkey'`, and when the user is asked.
 *
 * The fake client fails a refused key with the text the real ssh2 uses ("Host
 * denied (verification failed)"), which names no host key: the phase must come
 * from the verifier's own verdict.
 *
 * Key and hashed-name fixtures were written by the real `ssh-keygen`.
 */
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteConnectionSpec } from '../types';
import { getBuffer } from '../../logger';
import { HostLinkPool } from './hostLink';
import { HostKeyTrust, type HostKeyNotice, type HostKeyQuestion } from './knownHosts';
import { SharedHostTransport } from './sharedTransport';
import { Ssh2Transport } from './transport';
import { RemoteTransportError } from './transportTypes';

const KEY_A = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGs4roFnG/56Kb1YD/QNVSRVGm5kWUakqn6sd3iqnAzd';
const KEY_B = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB+raDQAjjRQXgO8WwxY/A1YYYV3HTWg/kkeMOrtskKV';
const KEY_C =
  'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBNOXUz6ILX7y/akhtzSY7VDXfAPviDmSlS2+oqgnucZJHLGP4wBU3Bx4kfpkQnyuFMCtZ4AnjpRZUIzQZMM2dh8=';
const KEY_R =
  'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQDLWq/rG9zNx9itgMilCe+XqRbHu6O+cQGK3OaxTAt/1PibYXb/Q+NzA3qEO6YBNx8SKdjOBhusKnuBtGorTAt3X1tu5cZlxSnLkKEf1WSU8Q8q00oAn56bHF0ZVJ+1W3NYwDw70KbrVra/FiFXoJ7Cik2Z+Xlr5+xuROWiAPwbtmh296KI6Z9voty31MDSOzskiwscHGNbZZOmrb1LwsUkqWUPT0ALAGDBZpIAW76676Xbn0eLa+ZzcMq/DvrHl/OLn/VCM9AdnRePWHsIk6dqZrKzxsshjyQSYt7OMUiacxakTGUGI7CDxcM/lTscuYzycrimJ3oMlNsQSD3u/neZ';
const FINGERPRINT_A = 'SHA256:AGEj2xY44gbqvZwxvdTZR3MiwBmmOVVxtvOx/KppCn8';
// `ssh-keygen -H` of "box.example.test <KEY_A>" and "[box.example.test]:2222 <KEY_A>".
const HASHED_BOX = `|1|QeV8A3mzDvVGHh2RXumq0iMIQcU=|iQXOEQJ+zPcKawnj9OuNYy6/TKw= ${KEY_A}`;
const HASHED_BOX_2222 = `|1|X4kov5bpxUNBjJ9VRHKi4bnGS7o=|a5GLay+1NAr7JvwOBPQCuDvLKeY= ${KEY_A}`;

const blob = (line: string): Buffer => Buffer.from(line.split(' ')[1]!, 'base64');
const A = blob(KEY_A);
const B = blob(KEY_B);
const C = blob(KEY_C);

/** A fake ssh2 client: presents `key` to the verifier and fails as ssh2 does when it is refused. */
class FakeClient extends EventEmitter {
  key: Buffer = A;
  /** One key per connect, when the host changes its key between two handshakes. */
  keys: Buffer[] = [];
  configs: Array<Record<string, unknown>> = [];
  ended = 0;

  connect(config: Record<string, unknown>): void {
    this.configs.push(config);
    const verifier = config['hostVerifier'] as (key: Buffer, verify: (ok: boolean) => void) => void;
    const key = this.keys.shift() ?? this.key;
    queueMicrotask(() => {
      verifier(key, (ok) => {
        if (ok) this.emit('ready');
        else this.emit('error', Object.assign(new Error('Host denied (verification failed)'), { level: 'handshake' }));
      });
    });
  }
  end(): void {
    this.ended += 1;
    this.emit('close');
  }
  destroy(): void {
    queueMicrotask(() => this.emit('close'));
  }
}

class FakeSocket extends EventEmitter {
  destroyed = false;
  setNoDelay(): this {
    return this;
  }
  setMaxListeners(): this {
    return this;
  }
  connect(): this {
    return this;
  }
  destroy(): this {
    this.destroyed = true;
    return this;
  }
}

interface Harness {
  t: TestTransport;
  fake: FakeClient;
  user: string;
  pins: string;
  questions: HostKeyQuestion[];
  notices: HostKeyNotice[];
  /** What the user answers; a function is called per question. */
  answer: { value: boolean | (() => Promise<boolean>) };
  connect(spec?: RemoteConnectionSpec, tofu?: boolean): Promise<void>;
}

class TestTransport extends Ssh2Transport {
  readonly sockets: FakeSocket[] = [];
  constructor(
    readonly fake: FakeClient,
    private readonly trust: HostKeyTrust,
  ) {
    super();
  }
  protected override createClient(): never {
    return this.fake as never;
  }
  protected override createSocket(): never {
    const socket = new FakeSocket();
    this.sockets.push(socket);
    return socket as never;
  }
  protected override hostKeyTrust(): HostKeyTrust {
    return this.trust;
  }
  /** The default (no `knownHostsPath`) user and system files. */
  defaultKnownHostsFiles(): string[] {
    return this.userKnownHostsFiles();
  }
}

const BOX: RemoteConnectionSpec = { kind: 'remote', host: 'box.example.test', user: 'me', port: 22, remotePath: '/srv' };
const BOX_2222: RemoteConnectionSpec = { ...BOX, port: 2222 };

let tmp: string;
let prevAuthSock: string | undefined;
let prevHome: string | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'hostkey-'));
  prevAuthSock = process.env.SSH_AUTH_SOCK;
  prevHome = process.env.HOME;
  process.env.SSH_AUTH_SOCK = '/tmp/agent.sock';
  // No ~/.ssh/config of the machine running the test takes part.
  process.env.HOME = join(tmp, 'home');
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  if (prevAuthSock === undefined) delete process.env.SSH_AUTH_SOCK;
  else process.env.SSH_AUTH_SOCK = prevAuthSock;
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
});

function harness(knownHosts = ''): Harness {
  const user = join(tmp, 'known_hosts');
  const pins = join(tmp, 'profile', 'ssh_known_hosts');
  writeFileSync(user, knownHosts);
  const questions: HostKeyQuestion[] = [];
  const notices: HostKeyNotice[] = [];
  const answer: Harness['answer'] = { value: true };
  const trust = new HostKeyTrust({
    pinnedPath: () => pins,
    confirm: async (question) => {
      questions.push(question);
      return typeof answer.value === 'function' ? answer.value() : answer.value;
    },
    notify: (notice) => {
      notices.push(notice);
    },
  });
  const fake = new FakeClient();
  const t = new TestTransport(fake, trust);
  return {
    t,
    fake,
    user,
    pins,
    questions,
    notices,
    answer,
    connect: (spec = BOX, tofu) =>
      t.connect(spec, { hostKeyPolicy: tofu === undefined ? { knownHostsPath: user } : { knownHostsPath: user, tofu } }),
  };
}

/** The refusal a connect ends in, asserted to be a host-key one. */
async function refusal(connecting: Promise<void>): Promise<RemoteTransportError> {
  const err = await connecting.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(RemoteTransportError);
  expect((err as RemoteTransportError).phase).toBe('hostkey');
  return err as RemoteTransportError;
}

const refusalLogs = (): string[] =>
  getBuffer()
    .filter((e) => e.level === 'warn' && e.message.startsWith('ssh host key refused'))
    .map((e) => e.message);

describe('a host the known_hosts file names', () => {
  it('a hashed entry with a different key is refused; nobody is asked and nothing is recorded', async () => {
    const h = harness(`${HASHED_BOX}\n`);
    h.fake.key = B;
    const err = await refusal(h.connect());
    expect(err.message).toContain('CHANGED');
    expect(err.message).toContain(`${h.user} line 1`);
    expect(h.t.state()).toBe('failed');
    expect(h.questions).toEqual([]);
    expect(existsSync(h.pins)).toBe(false);
    expect(h.t.sockets[0]!.destroyed).toBe(true);
    // A log line and a visible notice.
    expect(refusalLogs().at(-1)).toContain('ssh host key refused (changed)');
    expect(h.notices).toEqual([
      { kind: 'refused', title: 'SSH connection to box.example.test refused', body: expect.stringContaining('CHANGED') },
    ]);
  });

  it('a hashed entry with the presented key connects', async () => {
    const h = harness(`${HASHED_BOX}\n${HASHED_BOX_2222}\n`);
    await h.connect();
    expect(h.t.state()).toBe('connected');
    await h.t.disconnect();
    await h.connect(BOX_2222);
    expect(h.t.state()).toBe('connected');
    expect(h.questions).toEqual([]);
    expect(h.notices).toEqual([]);
  });

  it('a hashed [host]:port entry with a different key is refused', async () => {
    const h = harness(`${HASHED_BOX_2222}\n`);
    h.fake.key = B;
    expect((await refusal(h.connect(BOX_2222))).message).toContain('[box.example.test]:2222');
  });

  it('a wildcard entry is evaluated: its key connects, another is refused', async () => {
    const h = harness(`*.example.test ${KEY_A}\n`);
    await h.connect();
    expect(h.t.state()).toBe('connected');
    await h.t.disconnect();
    h.fake.key = B;
    expect((await refusal(h.connect())).message).toContain('CHANGED');
    expect(h.questions).toEqual([]);
  });

  it('a negated pattern takes the host out of the line: it is unknown, so the user is asked', async () => {
    const h = harness(`*.example.test,!box.example.test ${KEY_A}\n`);
    h.fake.key = B;
    await h.connect();
    expect(h.t.state()).toBe('connected');
    expect(h.questions).toHaveLength(1);
  });

  it('a revoked key is refused even when a plain entry records it, and is never offered', async () => {
    const h = harness(`box.example.test ${KEY_A}\n@revoked * ${KEY_A}\n`);
    const err = await refusal(h.connect());
    expect(err.message).toContain(`revoked in ${h.user} line 2`);
    expect(h.questions).toEqual([]);
    expect(refusalLogs().at(-1)).toContain('ssh host key refused (revoked)');
    expect(h.notices).toHaveLength(1);

    const unknown = harness(`@revoked * ${KEY_A}\n`);
    await refusal(unknown.connect());
    expect(unknown.questions).toEqual([]);
    expect(existsSync(unknown.pins)).toBe(false);
  });

  it('a certificate authority entry cannot be verified: refused with a log line and a notice, never asked', async () => {
    const h = harness(`@cert-authority *.example.test ${KEY_R}\n`);
    const err = await refusal(h.connect());
    expect(err.message).toContain('certificate authority');
    expect(h.t.state()).toBe('failed');
    expect(h.questions).toEqual([]);
    expect(existsSync(h.pins)).toBe(false);
    expect(refusalLogs().at(-1)).toContain('ssh host key refused (unverifiable)');
    expect(h.notices).toEqual([
      { kind: 'refused', title: 'SSH connection to box.example.test refused', body: err.message.replace('Host key verification failed: ', '') },
    ]);
  });

  it('a line for the host that cannot be read is refused, never taken for an unknown host', async () => {
    const h = harness('box.example.test ssh-ed25519 broken*\n');
    expect((await refusal(h.connect())).message).toContain('cannot be read');
    expect(h.questions).toEqual([]);
  });

  it('a known_hosts file that cannot be read refuses the host', async () => {
    const h = harness();
    rmSync(h.user);
    mkdirSync(h.user);
    expect((await refusal(h.connect())).message).toContain('cannot be read (EISDIR)');
    expect(h.questions).toEqual([]);
  });

  it('the port forms: [host]:port names its port only; a plain entry also verifies another port', async () => {
    const h = harness(`[box.example.test]:2222 ${KEY_A}\n`);
    await h.connect(BOX_2222);
    expect(h.t.state()).toBe('connected');
    await h.t.disconnect();
    // Port 22 is another server: unknown, so the user is asked.
    await h.connect(BOX);
    expect(h.questions.map((q) => q.port)).toEqual([22]);

    const plain = harness(`box.example.test ${KEY_A}\n`);
    await plain.connect(BOX_2222);
    expect(plain.t.state()).toBe('connected');
    expect(plain.questions).toEqual([]);
  });

  it('a host recorded with keys of other types only is refused', async () => {
    const h = harness(`box.example.test ${KEY_C}\n`);
    const err = await refusal(h.connect());
    expect(err.message).toContain('records only ecdsa-sha2-nistp256');
    expect(h.questions).toEqual([]);
  });

  it('an alias is named beside the resolved host the key was checked for', async () => {
    mkdirSync(join(tmp, 'home', '.ssh'), { recursive: true });
    writeFileSync(join(tmp, 'home', '.ssh', 'config'), 'Host prod\n  HostName box.example.test\n');
    const h = harness(`${HASHED_BOX}\n`);
    h.fake.key = B;
    const err = await refusal(h.connect({ ...BOX, host: 'prod' }));
    expect(err.message).toMatch(/^Host key verification failed for prod: the host key of box\.example\.test has CHANGED/);
    expect(err.host).toBe('prod');
    // The recorded key of the resolved host connects under the alias.
    h.fake.key = A;
    await h.connect({ ...BOX, host: 'prod' });
    expect(h.t.state()).toBe('connected');
  });

  it('the lookup is case-insensitive in the host name', async () => {
    const h = harness(`${HASHED_BOX}\n`);
    h.fake.key = B;
    await refusal(h.connect({ ...BOX, host: 'BOX.Example.Test' }));
  });
});

describe('an unknown host (first use)', () => {
  it('is asked about with its fingerprint; on yes the key is recorded in the app file and the host connects', async () => {
    const h = harness(`web.example.test ${KEY_B}\n`);
    const before = readFileSync(h.user, 'utf8');
    await h.connect(BOX_2222);
    expect(h.t.state()).toBe('connected');
    expect(h.questions).toEqual([
      { host: 'box.example.test', port: 2222, keyType: 'ssh-ed25519', fingerprint: FINGERPRINT_A, pinnedPath: h.pins },
    ]);
    expect(readFileSync(h.pins, 'utf8').startsWith(`[box.example.test]:2222 ${KEY_A} `)).toBe(true);
    // The user's known_hosts is never written.
    expect(readFileSync(h.user, 'utf8')).toBe(before);
    // Two handshakes: the refused one, then the one checked against the recorded key.
    expect(h.fake.configs).toHaveLength(2);
    expect(h.fake.ended).toBe(1);
    expect(h.t.sockets.map((s) => s.destroyed)).toEqual([true, false]);
    expect(h.notices).toEqual([expect.objectContaining({ kind: 'pinned' })]);
    expect(
      getBuffer().some((e) => e.level === 'info' && e.message.includes('trusted on first use') && e.message.includes(FINGERPRINT_A)),
    ).toBe(true);
  });

  it('once recorded, the host connects with no question, and a different key is refused', async () => {
    const h = harness();
    await h.connect();
    await h.t.disconnect();
    expect(h.questions).toHaveLength(1);

    await h.connect();
    expect(h.t.state()).toBe('connected');
    expect(h.questions).toHaveLength(1);
    await h.t.disconnect();

    h.fake.key = B;
    const err = await refusal(h.connect());
    expect(err.message).toContain('CHANGED');
    expect(err.message).toContain(`${h.pins} line 1`);
    expect(h.questions).toHaveLength(1);
    // The refused key did not replace or join the recorded one.
    expect(readFileSync(h.pins, 'utf8').trim().split('\n')).toHaveLength(1);
  });

  it.each([
    ['declined', false as boolean | (() => Promise<boolean>)],
    ['dismissed (the dialog failed)', () => Promise.reject(new Error('window closed'))],
  ])('%s: refused, nothing recorded, no second handshake', async (_name, value) => {
    const h = harness();
    h.answer.value = value;
    const err = await refusal(h.connect());
    expect(err.message).toContain('was not accepted');
    expect(err.message).toContain(FINGERPRINT_A);
    expect(h.t.state()).toBe('failed');
    expect(h.questions).toHaveLength(1);
    expect(existsSync(h.pins)).toBe(false);
    expect(h.fake.configs).toHaveLength(1);
    expect(refusalLogs().at(-1)).toContain('ssh host key refused (declined)');
    // Asked again on the next attempt: a no is not remembered as a yes or a no.
    h.answer.value = true;
    await h.connect();
    expect(h.t.state()).toBe('connected');
    expect(h.questions).toHaveLength(2);
  });

  it('is refused without a question when the policy forbids first use', async () => {
    const h = harness();
    const err = await refusal(h.connect(BOX, false));
    expect(err.message).toContain('is not a known host');
    expect(h.questions).toEqual([]);
    expect(existsSync(h.pins)).toBe(false);
    expect(h.fake.configs).toHaveLength(1);
  });

  it('the state stays connecting while the user is asked, and no handshake is pending', async () => {
    const h = harness();
    const states: string[] = [];
    h.t.onStateChange((s) => states.push(s));
    let release!: (v: boolean) => void;
    h.answer.value = () =>
      new Promise<boolean>((resolve) => {
        release = resolve;
      });
    const connecting = h.connect();
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.questions).toHaveLength(1);
    expect(states).toEqual(['connecting']);
    expect(h.fake.ended).toBe(1);
    expect(h.t.sockets[0]!.destroyed).toBe(true);
    release(true);
    await connecting;
    expect(states).toEqual(['connecting', 'connected']);
  });

  it('a host that presents another key after the yes is refused: only the accepted key was recorded', async () => {
    const h = harness();
    h.fake.keys = [A, B];
    const err = await refusal(h.connect());
    expect(err.message).toContain('CHANGED');
    expect(h.t.state()).toBe('failed');
    expect(h.questions).toHaveLength(1);
    expect(readFileSync(h.pins, 'utf8')).toContain(KEY_A);
    expect(readFileSync(h.pins, 'utf8')).not.toContain(KEY_B.split(' ')[1]);
    expect(h.fake.configs).toHaveLength(2);
  });

  it('a transport disconnected while the user is asked does not connect afterwards', async () => {
    const h = harness();
    let release!: (v: boolean) => void;
    h.answer.value = () =>
      new Promise<boolean>((resolve) => {
        release = resolve;
      });
    const connecting = h.connect();
    await new Promise((resolve) => setImmediate(resolve));
    await h.t.disconnect();
    expect(h.t.state()).toBe('disconnected');
    release(true);
    await expect(connecting).rejects.toMatchObject({ phase: 'connect', message: 'SSH connect was cancelled' });
    expect(h.t.state()).toBe('disconnected');
    expect(h.fake.configs).toHaveLength(1);
  });

  it('a key that cannot be recorded is refused, saying why', async () => {
    const h = harness();
    writeFileSync(join(tmp, 'profile'), 'a file where the directory should be');
    const err = await refusal(h.connect());
    expect(err.message).toContain('could not be recorded');
    expect(h.t.state()).toBe('failed');
    expect(h.fake.configs).toHaveLength(1);
  });

  it('a host name that is a pattern is refused without a question', async () => {
    const h = harness();
    const err = await refusal(h.connect({ ...BOX, host: '*' }));
    expect(err.message).toContain('could not be recorded');
    expect(h.questions).toEqual([]);
    expect(existsSync(h.pins)).toBe(false);
  });
});

describe('the host key the client asks for', () => {
  const order = (h: Harness): unknown =>
    (h.fake.configs.at(-1)!['algorithms'] as Record<string, unknown>)['serverHostKey'];

  it('asks first for the key types recorded for the host', async () => {
    const h = harness(`box.example.test ${KEY_C}\n`);
    h.fake.key = C;
    await h.connect();
    const others = ['ssh-ed25519', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'];
    const asked = order(h) as { remove: string[]; append: RegExp[]; prepend: string[] };
    // The order of the keys is the order ssh2 applies them in: remove, then append.
    expect(Object.keys(asked)).toEqual(['remove', 'append', 'prepend']);
    expect(asked.remove).toEqual(others);
    expect(asked.prepend).toEqual([]);
    expect(others.every((name) => asked.append[0]!.test(name))).toBe(true);
    expect(asked.append[0]!.test('ecdsa-sha2-nistp256')).toBe(false);
    expect(asked.append[0]!.test('ssh-dss')).toBe(false);
  });

  it('an RSA key is asked for under every RSA signature algorithm', async () => {
    const h = harness(`${HASHED_BOX.replace(KEY_A, KEY_R)}\n`);
    h.fake.key = blob(KEY_R);
    await h.connect();
    expect((order(h) as { remove: string[] }).remove).toEqual([
      'ssh-ed25519',
      'ecdsa-sha2-nistp256',
      'ecdsa-sha2-nistp384',
      'ecdsa-sha2-nistp521',
    ]);
  });

  it('keeps the default order for an unknown host, and uses the recorded type after first use', async () => {
    const h = harness();
    h.fake.key = C;
    await h.connect();
    expect((h.fake.configs[0]!['algorithms'] as Record<string, unknown>)['serverHostKey']).toBeUndefined();
    expect((order(h) as { remove: string[] }).remove).not.toContain('ecdsa-sha2-nistp256');
    expect(h.fake.configs[0]!['algorithms']).toMatchObject({ compress: ['zlib@openssh.com', 'zlib', 'none'] });
  });
});

describe('through the shared host pool (what the app connects with)', () => {
  function pooled(knownHosts: string): Harness & { shared: SharedHostTransport } {
    const h = harness(knownHosts);
    const pool = new HostLinkPool({ createConnection: () => h.t });
    const shared = new SharedHostTransport(pool);
    return {
      ...h,
      shared,
      connect: (spec = BOX) => shared.connect(spec, { hostKeyPolicy: { knownHostsPath: h.user } }),
    };
  }

  it('a refused key fails the project connect with phase hostkey', async () => {
    const h = pooled(`${HASHED_BOX}\n`);
    h.fake.key = B;
    await refusal(h.connect());
    expect(h.shared.state()).toBe('failed');
  });

  it('an unknown host is asked about once and connects after the yes', async () => {
    const h = pooled('');
    await h.connect();
    expect(h.shared.state()).toBe('connected');
    expect(h.questions).toHaveLength(1);
  });
});

describe('the user and system known-hosts files read by default', () => {
  it('lists known_hosts, known_hosts2 and the system file, all read only', () => {
    const h = harness('');
    expect(h.t.defaultKnownHostsFiles()).toEqual([
      join(tmp, 'home', '.ssh', 'known_hosts'),
      join(tmp, 'home', '.ssh', 'known_hosts2'),
      '/etc/ssh/ssh_known_hosts',
    ]);
    // An explicit path replaces the whole default set.
    expect(h.t.defaultKnownHostsFiles()).not.toContain(h.user);
  });

  it('a revocation in ~/.ssh/known_hosts2 refuses a key recorded elsewhere, and nobody is asked', async () => {
    const h = harness('');
    mkdirSync(join(tmp, 'home', '.ssh'), { recursive: true });
    writeFileSync(join(tmp, 'home', '.ssh', 'known_hosts'), `box.example.test ${KEY_A}\n`);
    writeFileSync(join(tmp, 'home', '.ssh', 'known_hosts2'), `@revoked * ${KEY_A}\n`);
    const err = await refusal(h.t.connect(BOX));
    expect(err.message).toContain('revoked');
    expect(err.message).toContain('known_hosts2 line 1');
    expect(h.questions).toEqual([]);
    expect(existsSync(h.pins)).toBe(false);
  });

  it('a key recorded in known_hosts2 connects', async () => {
    const h = harness('');
    mkdirSync(join(tmp, 'home', '.ssh'), { recursive: true });
    writeFileSync(join(tmp, 'home', '.ssh', 'known_hosts2'), `box.example.test ${KEY_A}\n`);
    await h.t.connect(BOX);
    expect(h.t.state()).toBe('connected');
    expect(h.questions).toEqual([]);
  });
});

describe('a first-use offer that throws', () => {
  it('ends as a hostkey refusal with the state failed, never left connecting', async () => {
    const h = harness('');
    const throwing = new HostKeyTrust({
      pinnedPath: () => h.pins,
      confirm: async () => true,
      notify: () => undefined,
    });
    vi.spyOn(throwing, 'offer').mockRejectedValue(new Error('boom'));
    const t = new TestTransport(h.fake, throwing);
    const err = await refusal(t.connect(BOX, { hostKeyPolicy: { knownHostsPath: h.user } }));
    expect(err.message).toContain('boom');
    expect(t.state()).toBe('failed');
    expect(existsSync(h.pins)).toBe(false);
  });
});
