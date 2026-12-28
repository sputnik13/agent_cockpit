/**
 * Host-key trust rules (`knownHosts.ts`): the known-hosts formats OpenSSH writes,
 * the verdict for a presented key, and the one writer of the app's own file.
 *
 * The key and hashed-name fixtures were written by the real `ssh-keygen`
 * (`ssh-keygen -t ...`, `ssh-keygen -H`), so the parser is checked against what
 * OpenSSH produces, not against this module's own idea of the format.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const electron = vi.hoisted(() => ({
  userData: '',
  response: 0,
  boxes: [] as Array<{ window: unknown; options: Record<string, unknown> }>,
  windows: [] as unknown[],
  notifications: [] as Array<{ title: string; body: string }>,
  notificationsSupported: true,
  instances: [] as Array<{ handlers: Map<string, () => void> }>,
}));

vi.mock('electron', () => ({
  app: { getPath: () => electron.userData },
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => electron.windows },
  dialog: {
    showMessageBox: async (...args: unknown[]) => {
      const options = (args.length === 2 ? args[1] : args[0]) as Record<string, unknown>;
      electron.boxes.push({ window: args.length === 2 ? args[0] : null, options });
      return { response: electron.response };
    },
  },
  Notification: class {
    static isSupported(): boolean {
      return electron.notificationsSupported;
    }
    readonly handlers = new Map<string, () => void>();
    constructor(private readonly options: { title: string; body: string }) {
      electron.instances.push(this);
    }
    on(event: string, fn: () => void): this {
      this.handlers.set(event, fn);
      return this;
    }
    show(): void {
      electron.notifications.push(this.options);
    }
  },
}));

import {
  appHostKeyTrust,
  heldNotificationCount,
  checkHostKey,
  fingerprintOf,
  HostKeyTrust,
  hostFieldMatches,
  hostKeyNames,
  keyTypeOf,
  knownKeyTypes,
  matchPattern,
  parseKnownHosts,
  PINNED_HOSTS_FILE,
  readKnownHostsFile,
  refusalMessage,
  unknownHostPrompt,
  verifyHostKey,
  type HostKeyNotice,
  type HostKeyQuestion,
  type HostKeyVerdict,
} from './knownHosts';
import { getBuffer } from '../../logger';

// Public keys written by `ssh-keygen` (the private halves were deleted unused).
const KEY_A = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGs4roFnG/56Kb1YD/QNVSRVGm5kWUakqn6sd3iqnAzd';
const KEY_B = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB+raDQAjjRQXgO8WwxY/A1YYYV3HTWg/kkeMOrtskKV';
const KEY_C =
  'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBNOXUz6ILX7y/akhtzSY7VDXfAPviDmSlS2+oqgnucZJHLGP4wBU3Bx4kfpkQnyuFMCtZ4AnjpRZUIzQZMM2dh8=';
const KEY_R =
  'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQDLWq/rG9zNx9itgMilCe+XqRbHu6O+cQGK3OaxTAt/1PibYXb/Q+NzA3qEO6YBNx8SKdjOBhusKnuBtGorTAt3X1tu5cZlxSnLkKEf1WSU8Q8q00oAn56bHF0ZVJ+1W3NYwDw70KbrVra/FiFXoJ7Cik2Z+Xlr5+xuROWiAPwbtmh296KI6Z9voty31MDSOzskiwscHGNbZZOmrb1LwsUkqWUPT0ALAGDBZpIAW76676Xbn0eLa+ZzcMq/DvrHl/OLn/VCM9AdnRePWHsIk6dqZrKzxsshjyQSYt7OMUiacxakTGUGI7CDxcM/lTscuYzycrimJ3oMlNsQSD3u/neZ';
// `ssh-keygen -lf` of the keys above.
const FINGERPRINT_A = 'SHA256:AGEj2xY44gbqvZwxvdTZR3MiwBmmOVVxtvOx/KppCn8';
const FINGERPRINT_R = 'SHA256:6rZ/gGDRw7sOaiyPKzhlLVOrX2Ige953Vm4LYFwOCxw';
// `ssh-keygen -H` of "box.example.test <KEY_A>" and "[box.example.test]:2222 <KEY_A>".
const HASHED_BOX = `|1|QeV8A3mzDvVGHh2RXumq0iMIQcU=|iQXOEQJ+zPcKawnj9OuNYy6/TKw= ${KEY_A}`;
const HASHED_BOX_2222 = `|1|X4kov5bpxUNBjJ9VRHKi4bnGS7o=|a5GLay+1NAr7JvwOBPQCuDvLKeY= ${KEY_A}`;

const blob = (line: string): Buffer => Buffer.from(line.split(' ')[1]!, 'base64');
const A = blob(KEY_A);
const B = blob(KEY_B);
const C = blob(KEY_C);
const R = blob(KEY_R);

/** The verdict for `key` presented by `host:port` against one known-hosts text. */
const verdict = (text: string, host: string, port: number, key: Buffer): HostKeyVerdict =>
  checkHostKey(parseKnownHosts(text, 'known_hosts'), { host, port, key });

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'known-hosts-'));
  electron.userData = join(tmp, 'userData');
  electron.response = 0;
  electron.boxes.length = 0;
  electron.windows = [];
  electron.notifications.length = 0;
  electron.notificationsSupported = true;
  electron.instances.length = 0;
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('key blobs', () => {
  it('reads the key type a wire blob names', () => {
    expect(keyTypeOf(A)).toBe('ssh-ed25519');
    expect(keyTypeOf(C)).toBe('ecdsa-sha2-nistp256');
    expect(keyTypeOf(R)).toBe('ssh-rsa');
    expect(keyTypeOf(Buffer.from([0, 0, 0]))).toBeNull();
    expect(keyTypeOf(Buffer.from([0, 0, 0, 9, 0x61]))).toBeNull();
  });

  it('prints the fingerprint ssh-keygen -lf prints', () => {
    expect(fingerprintOf(A)).toBe(FINGERPRINT_A);
    expect(fingerprintOf(R)).toBe(FINGERPRINT_R);
  });
});

describe('host names and patterns', () => {
  it('names a host as OpenSSH records it: plain on port 22, [host]:port elsewhere, lowercased', () => {
    expect(hostKeyNames('Box.Example.TEST', 22)).toEqual({ name: 'box.example.test', plain: null });
    expect(hostKeyNames('Box.Example.TEST', 2222)).toEqual({
      name: '[box.example.test]:2222',
      plain: 'box.example.test',
    });
    expect(hostKeyNames('::1', 2200)).toEqual({ name: '[::1]:2200', plain: '::1' });
  });

  it('matches * and ? as OpenSSH does', () => {
    expect(matchPattern('box.example.test', '*.example.test')).toBe(true);
    expect(matchPattern('example.test', '*.example.test')).toBe(false);
    expect(matchPattern('box1', 'box?')).toBe(true);
    expect(matchPattern('box', 'box?')).toBe(false);
    expect(matchPattern('box12', 'box?')).toBe(false);
    expect(matchPattern('a.b.c', '*')).toBe(true);
    expect(matchPattern('', '*')).toBe(true);
    expect(matchPattern('abcabc', '*abc')).toBe(true);
    expect(matchPattern('abcabd', '*abc')).toBe(false);
    expect(matchPattern('192.168.1.20', '192.168.1.*')).toBe(true);
    expect(matchPattern('box', 'box')).toBe(true);
    expect(matchPattern('boxx', 'box')).toBe(false);
  });

  it('a long run of stars does not hang', () => {
    const started = Date.now();
    expect(matchPattern(`${'a'.repeat(250)}b`, `${'*a'.repeat(60)}c`)).toBe(false);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('a pattern list matches when one pattern matches and no negated one does', () => {
    expect(hostFieldMatches('alpha,box.example.test', 'box.example.test')).toBe(true);
    expect(hostFieldMatches('*.example.test,!box.example.test', 'box.example.test')).toBe(false);
    expect(hostFieldMatches('!box.example.test,*.example.test', 'box.example.test')).toBe(false);
    expect(hostFieldMatches('*.example.test,!box.example.test', 'web.example.test')).toBe(true);
    // A negated pattern alone never makes a line match.
    expect(hostFieldMatches('!other.example.test', 'box.example.test')).toBe(false);
    expect(hostFieldMatches('BOX.Example.Test', 'box.example.test')).toBe(true);
    expect(hostFieldMatches('[box.example.test]:2222', '[box.example.test]:2222')).toBe(true);
    expect(hostFieldMatches('[box.example.test]:2222', 'box.example.test')).toBe(false);
  });

  it('evaluates the hashed names ssh-keygen -H wrote', () => {
    const [hashed] = HASHED_BOX.split(' ');
    const [hashedPort] = HASHED_BOX_2222.split(' ');
    expect(hostFieldMatches(hashed!, 'box.example.test')).toBe(true);
    expect(hostFieldMatches(hashed!, 'web.example.test')).toBe(false);
    expect(hostFieldMatches(hashed!, '[box.example.test]:2222')).toBe(false);
    expect(hostFieldMatches(hashedPort!, '[box.example.test]:2222')).toBe(true);
    expect(hostFieldMatches(hashedPort!, 'box.example.test')).toBe(false);
  });

  it('a hashed name it cannot evaluate is "cannot tell", never a match', () => {
    expect(hostFieldMatches('|2|QeV8A3mzDvVGHh2RXumq0iMIQcU=|iQXOEQJ+zPcKawnj9OuNYy6/TKw=', 'box.example.test')).toBeNull();
    expect(hostFieldMatches('|1|QeV8A3mzDvVGHh2RXumq0iMIQcU=', 'box.example.test')).toBeNull();
    expect(hostFieldMatches('|1|not base64!|iQXOEQJ+zPcKawnj9OuNYy6/TKw=', 'box.example.test')).toBeNull();
    expect(hostFieldMatches('|1|QeV8A3mzDvVGHh2RXumq0iMIQcU=|c2hvcnQ=', 'box.example.test')).toBeNull();
  });
});

describe('parseKnownHosts', () => {
  it('reads plain, hashed, marked and commented lines with their line numbers', () => {
    const entries = parseKnownHosts(
      [
        '# a comment',
        '',
        `box.example.test,192.0.2.7 ${KEY_A} a trailing comment`,
        HASHED_BOX,
        `@revoked * ${KEY_B}`,
        `@cert-authority *.corp.example.test ${KEY_R}`,
        `\t web.example.test\t${KEY_C}`,
      ].join('\r\n'),
      '/kh',
    );
    expect(entries.map((e) => [e.line, e.marker, e.hosts, e.keyType])).toEqual([
      [3, 'plain', 'box.example.test,192.0.2.7', 'ssh-ed25519'],
      [4, 'plain', HASHED_BOX.split(' ')[0], 'ssh-ed25519'],
      [5, 'revoked', '*', 'ssh-ed25519'],
      [6, 'cert-authority', '*.corp.example.test', 'ssh-rsa'],
      [7, 'plain', 'web.example.test', 'ecdsa-sha2-nistp256'],
    ]);
    expect(entries[0]!.key!.equals(A)).toBe(true);
    expect(entries[0]!.file).toBe('/kh');
  });

  it('keeps a line it cannot read as an entry with no key (never drops it)', () => {
    const entries = parseKnownHosts(
      [
        'box.example.test ssh-ed25519 not*base64',
        'box.example.test ssh-ed25519',
        // The type column must be the type the blob itself names.
        `box.example.test ssh-rsa ${KEY_A.split(' ')[1]}`,
        `@weird box.example.test ${KEY_A}`,
        'box.example.test 1024 35 1234567890',
      ].join('\n'),
      '/kh',
    );
    expect(entries.map((e) => [e.marker, e.key])).toEqual([
      ['plain', null],
      ['plain', null],
      ['plain', null],
      ['unreadable', A],
      ['plain', null],
    ]);
  });
});

describe('checkHostKey', () => {
  it('a plain entry: the recorded key verifies, another key of that type is a change', () => {
    const text = `box.example.test ${KEY_A}\n`;
    expect(verdict(text, 'box.example.test', 22, A)).toEqual({ kind: 'ok', at: { file: 'known_hosts', line: 1 } });
    expect(verdict(text, 'box.example.test', 22, B)).toEqual({
      kind: 'changed',
      at: { file: 'known_hosts', line: 1 },
    });
    expect(verdict(text, 'BOX.example.test', 22, A).kind).toBe('ok');
  });

  it('a hashed entry with a different key is a change, with the same key a match', () => {
    expect(verdict(`${HASHED_BOX}\n`, 'box.example.test', 22, B).kind).toBe('changed');
    expect(verdict(`${HASHED_BOX}\n`, 'box.example.test', 22, A).kind).toBe('ok');
    // The hash names one host only: any other host is unknown.
    expect(verdict(`${HASHED_BOX}\n`, 'web.example.test', 22, A).kind).toBe('unknown');
  });

  it('a hashed entry written here verifies like one ssh-keygen wrote', () => {
    const salt = randomBytes(20);
    const hash = createHmac('sha1', salt).update('10.0.0.5').digest();
    const line = `|1|${salt.toString('base64')}|${hash.toString('base64')} ${KEY_C}\n`;
    expect(verdict(line, '10.0.0.5', 22, C).kind).toBe('ok');
    expect(verdict(line, '10.0.0.5', 22, A).kind).toBe('other-type');
    expect(verdict(line, '10.0.0.6', 22, C).kind).toBe('unknown');
  });

  it('wildcard and negated patterns are evaluated', () => {
    const text = `*.example.test,!blocked.example.test ${KEY_A}\n`;
    expect(verdict(text, 'box.example.test', 22, A).kind).toBe('ok');
    expect(verdict(text, 'box.example.test', 22, B).kind).toBe('changed');
    // The negation takes the line away from this host: nothing names it.
    expect(verdict(text, 'blocked.example.test', 22, A).kind).toBe('unknown');
    expect(verdict(text, 'box.example.org', 22, A).kind).toBe('unknown');
  });

  it('the [host]:port form names a non-default port; the plain name does not stand for it', () => {
    const text = `[box.example.test]:2222 ${KEY_A}\n`;
    expect(verdict(text, 'box.example.test', 2222, A).kind).toBe('ok');
    expect(verdict(text, 'box.example.test', 2222, B).kind).toBe('changed');
    expect(verdict(text, 'box.example.test', 22, A).kind).toBe('unknown');
    expect(verdict(text, 'box.example.test', 2223, A).kind).toBe('unknown');
    expect(verdict(`${HASHED_BOX_2222}\n`, 'box.example.test', 2222, A).kind).toBe('ok');
    expect(verdict(`${HASHED_BOX_2222}\n`, 'box.example.test', 2222, B).kind).toBe('changed');
  });

  it('on a non-default port a key recorded under the plain name matches, and only a match counts there', () => {
    const text = `box.example.test ${KEY_A}\n`;
    expect(verdict(text, 'box.example.test', 2222, A).kind).toBe('ok');
    // Another server on another port: its key is new, not a change of the port-22 key.
    expect(verdict(text, 'box.example.test', 2222, B).kind).toBe('unknown');
    // A line for the port itself decides before the plain name is looked at.
    const both = `box.example.test ${KEY_A}\n[box.example.test]:2222 ${KEY_B}\n`;
    expect(verdict(both, 'box.example.test', 2222, A).kind).toBe('changed');
    expect(verdict(both, 'box.example.test', 2222, B).kind).toBe('ok');
  });

  it('a revoked key is refused even when a plain entry records it', () => {
    const text = `box.example.test ${KEY_A}\n@revoked * ${KEY_A}\n`;
    expect(verdict(text, 'box.example.test', 22, A)).toEqual({
      kind: 'revoked',
      at: { file: 'known_hosts', line: 2 },
    });
    // Another key is not revoked by that line.
    expect(verdict(`box.example.test ${KEY_B}\n@revoked * ${KEY_A}\n`, 'box.example.test', 22, B).kind).toBe('ok');
    // A revocation for other hosts does not reach this one.
    expect(verdict(`box.example.test ${KEY_A}\n@revoked web.example.test ${KEY_A}\n`, 'box.example.test', 22, A).kind).toBe('ok');
    // Revoked for an unknown host: refused, never offered to the user.
    expect(verdict(`@revoked * ${KEY_A}\n`, 'new.example.test', 22, A).kind).toBe('revoked');
    // A revocation under the plain name reaches every port of the host.
    expect(verdict(`@revoked box.example.test ${KEY_A}\n`, 'box.example.test', 2222, A).kind).toBe('revoked');
  });

  it('a revocation line for this host that cannot be read refuses', () => {
    const text = `box.example.test ${KEY_A}\n@revoked box.example.test ssh-ed25519 broken*\n`;
    expect(verdict(text, 'box.example.test', 22, A)).toEqual({
      kind: 'unverifiable',
      why: 'unreadable-line',
      at: { file: 'known_hosts', line: 2 },
    });
  });

  it('a certificate authority cannot be verified: the host is refused, not unknown', () => {
    const text = `@cert-authority *.example.test ${KEY_R}\n`;
    expect(verdict(text, 'box.example.test', 22, A)).toEqual({
      kind: 'unverifiable',
      why: 'cert-authority',
      at: { file: 'known_hosts', line: 1 },
    });
    // Presenting the authority's own key is no proof either.
    expect(verdict(text, 'box.example.test', 22, R).kind).toBe('unverifiable');
    expect(verdict(text, 'box.example.test', 2222, A).kind).toBe('unverifiable');
    expect(verdict(text, 'box.example.org', 22, A).kind).toBe('unknown');
    // The host's own recorded key still verifies it.
    expect(verdict(`${text}box.example.test ${KEY_A}\n`, 'box.example.test', 22, A).kind).toBe('ok');
    expect(verdict(`${text}box.example.test ${KEY_A}\n`, 'box.example.test', 22, B).kind).toBe('changed');
  });

  it('a line for this host that cannot be read refuses unless another line verifies the key', () => {
    const broken = 'box.example.test ssh-ed25519 broken*\n';
    expect(verdict(broken, 'box.example.test', 22, A)).toEqual({
      kind: 'unverifiable',
      why: 'unreadable-line',
      at: { file: 'known_hosts', line: 1 },
    });
    expect(verdict(`@weird box.example.test ${KEY_A}\n`, 'box.example.test', 22, A).kind).toBe('unverifiable');
    expect(verdict(`${broken}box.example.test ${KEY_A}\n`, 'box.example.test', 22, A).kind).toBe('ok');
    expect(verdict(broken, 'web.example.test', 22, A).kind).toBe('unknown');
  });

  it('keys of other types only: refused with the types that are recorded', () => {
    const text = `box.example.test ${KEY_C}\nbox.example.test ${KEY_R}\n`;
    expect(verdict(text, 'box.example.test', 22, A)).toEqual({
      kind: 'other-type',
      at: { file: 'known_hosts', line: 1 },
      knownTypes: ['ecdsa-sha2-nistp256', 'ssh-rsa'],
    });
    expect(verdict(text, 'box.example.test', 22, C).kind).toBe('ok');
    expect(verdict(text, 'box.example.test', 22, R).kind).toBe('ok');
  });

  it('any one of several recorded keys verifies', () => {
    const text = `box.example.test ${KEY_B}\nbox.example.test ${KEY_A}\n`;
    expect(verdict(text, 'box.example.test', 22, A)).toEqual({ kind: 'ok', at: { file: 'known_hosts', line: 2 } });
  });

  it('a host no line names is unknown; an empty file knows nobody', () => {
    expect(verdict('', 'box.example.test', 22, A)).toEqual({ kind: 'unknown' });
    expect(verdict(`web.example.test ${KEY_A}\n`, 'box.example.test', 22, A)).toEqual({ kind: 'unknown' });
  });

  it('a presented key that cannot be read is refused', () => {
    expect(verdict(`box.example.test ${KEY_A}\n`, 'box.example.test', 22, Buffer.from([1, 2, 3]))).toEqual({
      kind: 'unverifiable',
      why: 'presented-key',
    });
  });

  it('a canonicalizer can only equate two encodings of one key', () => {
    const canonical = (b: Buffer): Buffer | null => (b.equals(A) || b.equals(B) ? Buffer.from('same') : null);
    const check = { host: 'box.example.test', port: 22, key: B, canonical };
    expect(checkHostKey(parseKnownHosts(`box.example.test ${KEY_A}\n`, 'kh'), check).kind).toBe('ok');
    // Null from the canonicalizer is not equality.
    const none = { ...check, canonical: () => null };
    expect(checkHostKey(parseKnownHosts(`box.example.test ${KEY_A}\n`, 'kh'), none).kind).toBe('changed');
  });
});

describe('knownKeyTypes', () => {
  it('lists the plain key types recorded for the host, by its own name first', () => {
    const entries = parseKnownHosts(
      [
        `box.example.test ${KEY_C}`,
        `box.example.test ${KEY_R}`,
        `@cert-authority box.example.test ${KEY_A}`,
        `@revoked box.example.test ${KEY_B}`,
        `[box.example.test]:2222 ${KEY_A}`,
        `web.example.test ${KEY_A}`,
        HASHED_BOX,
      ].join('\n'),
      'kh',
    );
    expect(knownKeyTypes(entries, 'box.example.test', 22)).toEqual(['ecdsa-sha2-nistp256', 'ssh-rsa', 'ssh-ed25519']);
    expect(knownKeyTypes(entries, 'box.example.test', 2222)).toEqual(['ssh-ed25519']);
    // No line for the port: the plain name's types.
    expect(knownKeyTypes(entries, 'web.example.test', 2200)).toEqual(['ssh-ed25519']);
    expect(knownKeyTypes(entries, 'nobody.example.test', 22)).toEqual([]);
  });
});

describe('known-hosts files', () => {
  it('a missing file is an empty one', () => {
    expect(readKnownHostsFile(join(tmp, 'absent'))).toEqual({ entries: [], error: null });
    expect(readKnownHostsFile(join(tmp, 'absent', 'deeper'))).toEqual({ entries: [], error: null });
    writeFileSync(join(tmp, 'file'), '');
    expect(readKnownHostsFile(join(tmp, 'file', 'under-a-file'))).toEqual({ entries: [], error: null });
  });

  it('a file that exists and cannot be read refuses every host (it may hold a revocation)', () => {
    const dir = join(tmp, 'a-directory');
    mkdirSync(dir);
    const check = { host: 'box.example.test', port: 22, key: A };
    expect(verifyHostKey(check, [dir])).toEqual({
      kind: 'unverifiable',
      why: 'unreadable-file',
      at: { file: dir, line: 0 },
      detail: 'EISDIR',
    });
    const known = join(tmp, 'known_hosts');
    writeFileSync(known, `box.example.test ${KEY_A}\n`);
    // Also when the other file would verify the key.
    expect(verifyHostKey(check, [known, dir]).kind).toBe('unverifiable');
    expect(verifyHostKey(check, [known, join(tmp, 'absent')]).kind).toBe('ok');
  });

  it('the files are read together: a key in either verifies, a revocation in either refuses', () => {
    const user = join(tmp, 'known_hosts');
    const pins = join(tmp, 'pins');
    const check = { host: 'box.example.test', port: 22, key: A };
    writeFileSync(user, '');
    writeFileSync(pins, `box.example.test ${KEY_A}\n`);
    expect(verifyHostKey(check, [user, pins])).toEqual({ kind: 'ok', at: { file: pins, line: 1 } });
    // The pinned key changed: refused, although the user's file says nothing.
    expect(verifyHostKey({ ...check, key: B }, [user, pins])).toEqual({ kind: 'changed', at: { file: pins, line: 1 } });
    // The user later recorded the new key with ssh: either recorded key verifies.
    writeFileSync(user, `box.example.test ${KEY_B}\n`);
    expect(verifyHostKey({ ...check, key: B }, [user, pins]).kind).toBe('ok');
    writeFileSync(user, `@revoked * ${KEY_A}\n`);
    expect(verifyHostKey(check, [user, pins]).kind).toBe('revoked');
  });
});

describe('refusalMessage', () => {
  const check = { host: 'Box.Example.Test', port: 2222, key: A };
  const at = { file: '/home/me/.ssh/known_hosts', line: 7 };

  it('names the host, the presented key by type and fingerprint, and the deciding line', () => {
    const changed = refusalMessage({ kind: 'changed', at }, check);
    expect(changed).toContain('[box.example.test]:2222');
    expect(changed).toContain('CHANGED');
    expect(changed).toContain(`ssh-ed25519 key ${FINGERPRINT_A}`);
    expect(changed).toContain('/home/me/.ssh/known_hosts line 7');
    expect(refusalMessage({ kind: 'revoked', at }, check)).toContain('revoked in /home/me/.ssh/known_hosts line 7');
    expect(refusalMessage({ kind: 'unverifiable', why: 'cert-authority', at }, check)).toContain('certificate authority');
    expect(refusalMessage({ kind: 'unverifiable', why: 'unreadable-line', at }, check)).toContain('cannot be read');
    expect(
      refusalMessage({ kind: 'unverifiable', why: 'unreadable-file', at: { file: '/kh', line: 0 }, detail: 'EACCES' }, check),
    ).toContain('/kh cannot be read (EACCES)');
    expect(refusalMessage({ kind: 'other-type', at, knownTypes: ['ssh-rsa'] }, check)).toContain('records only ssh-rsa');
    expect(refusalMessage({ kind: 'declined' }, check)).toContain('was not accepted');
    expect(refusalMessage({ kind: 'unknown' }, check)).toContain('is not a known host');
    expect(refusalMessage({ kind: 'not-recorded', detail: 'EACCES' }, check)).toContain('could not be recorded: EACCES');
  });

  it('never carries the key itself', () => {
    const keyText = KEY_A.split(' ')[1]!;
    for (const refusal of [
      { kind: 'changed', at } as const,
      { kind: 'revoked', at } as const,
      { kind: 'declined' } as const,
      { kind: 'unknown' } as const,
    ]) {
      expect(refusalMessage(refusal, check)).not.toContain(keyText);
    }
  });
});

interface TrustHarness {
  trust: HostKeyTrust;
  pins: string;
  questions: HostKeyQuestion[];
  notices: HostKeyNotice[];
  answer: { value: boolean | Promise<boolean> | (() => Promise<boolean>) };
  clock: { now: number };
}

function makeTrust(): TrustHarness {
  const pins = join(tmp, 'profile', PINNED_HOSTS_FILE);
  const questions: HostKeyQuestion[] = [];
  const notices: HostKeyNotice[] = [];
  const answer: TrustHarness['answer'] = { value: true };
  const clock = { now: 1_000_000 };
  const trust = new HostKeyTrust(
    {
      pinnedPath: () => pins,
      confirm: async (question) => {
        questions.push(question);
        return typeof answer.value === 'function' ? answer.value() : answer.value;
      },
      notify: (notice) => {
        notices.push(notice);
      },
    },
    () => clock.now,
  );
  return { trust, pins, questions, notices, answer, clock };
}

const logLines = (): string[] => getBuffer().map((e) => `${e.level} ${e.message}`);

describe('HostKeyTrust.offer (first use)', () => {
  it('asks with the fingerprint and, on yes, records the key in the app file only', async () => {
    const h = makeTrust();
    const user = join(tmp, 'known_hosts');
    writeFileSync(user, `web.example.test ${KEY_B}\n`);
    const before = readFileSync(user, 'utf8');

    expect(await h.trust.offer('Box.Example.Test', 2222, A, 'box')).toEqual({ result: 'pinned' });

    expect(h.questions).toEqual([
      {
        host: 'box.example.test',
        port: 2222,
        alias: 'box',
        keyType: 'ssh-ed25519',
        fingerprint: FINGERPRINT_A,
        pinnedPath: h.pins,
      },
    ]);
    const written = readFileSync(h.pins, 'utf8');
    expect(written).toMatch(new RegExp(`^\\[box\\.example\\.test\\]:2222 ${KEY_A.replace(/[+/]/g, '\\$&')} agent-cockpit-first-use-\\S+\\n$`));
    // The recorded line verifies the key it was written for, and refuses another.
    expect(verifyHostKey({ host: 'box.example.test', port: 2222, key: A }, [user, h.pins]).kind).toBe('ok');
    expect(verifyHostKey({ host: 'box.example.test', port: 2222, key: B }, [user, h.pins]).kind).toBe('changed');
    // The user's own file is untouched, and no temporary file is left behind.
    expect(readFileSync(user, 'utf8')).toBe(before);
    expect(readdirSync(join(tmp, 'profile'))).toEqual([PINNED_HOSTS_FILE]);
    // A log line and a visible notice, with the fingerprint and without the key.
    expect(logLines().some((l) => l.startsWith('info ssh host key: [box.example.test]:2222 trusted on first use') && l.includes(FINGERPRINT_A))).toBe(true);
    expect(h.notices).toEqual([
      { kind: 'pinned', title: 'SSH host key saved', body: `[box.example.test]:2222 is now trusted (ssh-ed25519 ${FINGERPRINT_A}).` },
    ]);
  });

  it('a default-port host is recorded under its plain name, with no alias when it is the host', async () => {
    const h = makeTrust();
    await h.trust.offer('box.example.test', 22, A, 'BOX.example.test');
    expect(h.questions[0]!.alias).toBeUndefined();
    expect(readFileSync(h.pins, 'utf8').startsWith(`box.example.test ${KEY_A} `)).toBe(true);
  });

  it.each([
    ['declined', false as boolean | (() => Promise<boolean>)],
    ['a dialog that failed', () => Promise.reject(new Error('no window'))],
    ['an answer that is not a plain yes', (() => Promise.resolve('yes')) as unknown as () => Promise<boolean>],
  ])('%s records nothing', async (_name, value) => {
    const h = makeTrust();
    h.answer.value = value;
    expect(await h.trust.offer('box.example.test', 22, A)).toEqual({ result: 'declined' });
    expect(existsSync(h.pins)).toBe(false);
    expect(existsSync(join(tmp, 'profile'))).toBe(false);
    expect(h.notices).toEqual([]);
  });

  it('keeps the keys already recorded and adds one line, ending a file left without a newline', async () => {
    const h = makeTrust();
    mkdirSync(join(tmp, 'profile'));
    writeFileSync(h.pins, `web.example.test ${KEY_B}`);
    await h.trust.offer('box.example.test', 22, A);
    const lines = readFileSync(h.pins, 'utf8').split('\n');
    expect(lines[0]).toBe(`web.example.test ${KEY_B}`);
    expect(lines[1]!.startsWith(`box.example.test ${KEY_A} `)).toBe(true);
    expect(lines).toHaveLength(3);
  });

  it('concurrent offers of one key for one host ask once', async () => {
    const h = makeTrust();
    let release!: (v: boolean) => void;
    h.answer.value = new Promise<boolean>((resolve) => {
      release = resolve;
    });
    const first = h.trust.offer('box.example.test', 22, A);
    const second = h.trust.offer('BOX.example.test', 22, A);
    // Another key, or another port, is another question.
    const other = h.trust.offer('box.example.test', 22, B);
    release(true);
    expect(await Promise.all([first, second, other])).toEqual([
      { result: 'pinned' },
      { result: 'pinned' },
      { result: 'pinned' },
    ]);
    expect(h.questions).toHaveLength(2);
    expect(readFileSync(h.pins, 'utf8').trim().split('\n')).toHaveLength(2);
    // Settled and recorded: the next offer finds the line and asks nothing.
    await h.trust.offer('box.example.test', 22, A);
    expect(h.questions).toHaveLength(2);
  });

  it.each(['*', '*.example.test', 'a,b', '!box', '|1|x|y', 'box example', '@revoked', '[box]:22', 'box#1', ''])(
    'a host name that would be a pattern or a marker (%j) is never asked about or recorded',
    async (host) => {
      const h = makeTrust();
      const offer = await h.trust.offer(host, 22, A);
      expect(offer.result).toBe('not-recorded');
      expect(h.questions).toEqual([]);
      expect(existsSync(h.pins)).toBe(false);
    },
  );

  it('an IPv6 address and an underscore name can be recorded', async () => {
    const h = makeTrust();
    expect((await h.trust.offer('::1', 2200, A)).result).toBe('pinned');
    expect((await h.trust.offer('build_box', 22, A)).result).toBe('pinned');
    const user = join(tmp, 'absent');
    expect(verifyHostKey({ host: '::1', port: 2200, key: A }, [user, h.pins]).kind).toBe('ok');
    expect(verifyHostKey({ host: 'build_box', port: 22, key: A }, [user, h.pins]).kind).toBe('ok');
  });

  it('a key that cannot be read, or a port that is none, is not recorded', async () => {
    const h = makeTrust();
    expect((await h.trust.offer('box.example.test', 22, Buffer.from([1, 2]))).result).toBe('not-recorded');
    expect((await h.trust.offer('box.example.test', 0, A)).result).toBe('not-recorded');
    expect((await h.trust.offer('box.example.test', 70000, A)).result).toBe('not-recorded');
    expect(h.questions).toEqual([]);
  });

  it('writes a temporary file beside the pin file and renames it into place; the old file is never modified', async () => {
    const h = makeTrust();
    mkdirSync(join(tmp, 'profile'));
    writeFileSync(h.pins, `web.example.test ${KEY_B}\n`);
    // A second name for the old file: an in-place write would change it, a rename leaves it as it was.
    const old = join(tmp, 'old-pins');
    linkSync(h.pins, old);
    const inode = statSync(h.pins).ino;
    await h.trust.offer('box.example.test', 22, A);
    expect(statSync(h.pins).ino).not.toBe(inode);
    expect(readFileSync(old, 'utf8')).toBe(`web.example.test ${KEY_B}\n`);
    expect(readFileSync(h.pins, 'utf8')).toContain(`box.example.test ${KEY_A} `);
    expect(readdirSync(join(tmp, 'profile'))).toEqual([PINNED_HOSTS_FILE]);
  });

  it('creates the pin file readable by its owner only, whatever the umask', async () => {
    const h = makeTrust();
    // A permissive umask is what exposes a mode wider than 0600; a restrictive one would hide it.
    let before: number | null = null;
    try {
      before = process.umask(0);
    } catch {
      // A worker thread cannot change the umask: the test then runs under the ambient one.
    }
    try {
      await h.trust.offer('box.example.test', 22, A);
    } finally {
      if (before !== null) process.umask(before);
    }
    expect(statSync(h.pins).mode & 0o777).toBe(0o600);
    // The second offer replaces the file: the mode holds.
    await h.trust.offer('web.example.test', 22, B);
    expect(statSync(h.pins).mode & 0o777).toBe(0o600);
  });

  it('a key already recorded in the pin file is neither asked about nor written again', async () => {
    const h = makeTrust();
    expect(await h.trust.offer('box.example.test', 22, A)).toEqual({ result: 'pinned' });
    const once = readFileSync(h.pins, 'utf8');
    h.questions.length = 0;
    // Settled offers do not share a question; the file is what remembers.
    expect(await h.trust.offer('Box.Example.Test', 22, A, 'box')).toEqual({ result: 'pinned' });
    expect(h.questions).toEqual([]);
    expect(readFileSync(h.pins, 'utf8')).toBe(once);
    // A different key for that host is still its own question.
    await h.trust.offer('box.example.test', 22, B);
    expect(h.questions).toHaveLength(1);
  });

  it('a key recorded while the user was answering is not written a second time', async () => {
    const h = makeTrust();
    h.answer.value = async () => {
      mkdirSync(join(tmp, 'profile'), { recursive: true });
      writeFileSync(h.pins, `box.example.test ${KEY_A} agent-cockpit-first-use-other\n`);
      return true;
    };
    expect(await h.trust.offer('box.example.test', 22, A)).toEqual({ result: 'pinned' });
    expect(readFileSync(h.pins, 'utf8').trim().split('\n')).toHaveLength(1);
    expect(h.notices).toEqual([]);
  });

  it('a write that fails is reported and leaves no partial file', async () => {
    const h = makeTrust();
    mkdirSync(join(tmp, 'profile'));
    chmodSync(join(tmp, 'profile'), 0o500);
    try {
      const offer = await h.trust.offer('box.example.test', 22, A);
      expect(offer.result).toBe('not-recorded');
      expect(readdirSync(join(tmp, 'profile'))).toEqual([]);
      expect(h.notices).toEqual([]);
    } finally {
      chmodSync(join(tmp, 'profile'), 0o700);
    }
  });
});

describe('HostKeyTrust.refused', () => {
  const check = { host: 'box.example.test', port: 22, key: A };
  const at = { file: '/kh', line: 3 };

  it('writes a log line and shows a notice, and returns the sentence for the error', () => {
    const h = makeTrust();
    const message = h.trust.refused({ kind: 'changed', at }, check);
    expect(message).toBe(refusalMessage({ kind: 'changed', at }, check));
    expect(logLines()).toContain(`warn ssh host key refused (changed): ${message}`);
    expect(h.notices).toEqual([{ kind: 'refused', title: 'SSH connection to box.example.test refused', body: message }]);
  });

  it('does not repeat the notice for one host and reason within a minute; the log line is always written', () => {
    const h = makeTrust();
    h.trust.refused({ kind: 'changed', at }, check);
    h.clock.now += 59_000;
    h.trust.refused({ kind: 'changed', at }, check);
    expect(h.notices).toHaveLength(1);
    h.trust.refused({ kind: 'revoked', at }, check);
    h.trust.refused({ kind: 'changed', at }, { ...check, host: 'web.example.test' });
    expect(h.notices).toHaveLength(3);
    h.clock.now += 1_000;
    h.trust.refused({ kind: 'changed', at }, check);
    expect(h.notices).toHaveLength(4);
    expect(logLines().filter((l) => l.startsWith('warn ssh host key refused (changed): the host key of box.example.test')).length).toBeGreaterThanOrEqual(3);
  });

  it("the user's own no is logged, not announced back to them", () => {
    const h = makeTrust();
    const message = h.trust.refused({ kind: 'declined' }, check);
    expect(logLines()).toContain(`warn ssh host key refused (declined): ${message}`);
    expect(h.notices).toEqual([]);
  });

  it('a notice that cannot be shown changes nothing', () => {
    const trust = new HostKeyTrust({
      pinnedPath: () => join(tmp, 'pins'),
      confirm: async () => true,
      notify: () => {
        throw new Error('no notification centre');
      },
    });
    expect(() => trust.refused({ kind: 'revoked', at }, check)).not.toThrow();
  });
});

describe("the app's own trust (native dialog, userData file)", () => {
  it('asks in a native dialog whose default and dismiss answer is Cancel, and records only on the other button', async () => {
    const trust = appHostKeyTrust();
    const pins = join(electron.userData, PINNED_HOSTS_FILE);
    expect(trust.pinnedPath()).toBe(pins);

    electron.response = 0;
    expect(await trust.offer('box.example.test', 2222, A, 'box')).toEqual({ result: 'declined' });
    expect(existsSync(pins)).toBe(false);
    expect(electron.boxes).toHaveLength(1);
    const { options, window } = electron.boxes[0]!;
    expect(window).toBeNull();
    expect(options).toMatchObject({
      type: 'warning',
      buttons: ['Cancel', 'Trust This Host'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      message: 'Trust the SSH host box (box.example.test port 2222)?',
    });
    expect(options['detail']).toContain(FINGERPRINT_A);
    expect(options['detail']).toContain(pins);

    electron.response = 1;
    expect(await trust.offer('box.example.test', 2222, A, 'box')).toEqual({ result: 'pinned' });
    expect(readFileSync(pins, 'utf8').startsWith(`[box.example.test]:2222 ${KEY_A} `)).toBe(true);
    expect(electron.notifications).toEqual([
      { title: 'SSH host key saved', body: `[box.example.test]:2222 is now trusted (ssh-ed25519 ${FINGERPRINT_A}).` },
    ]);
  });

  it('attaches the dialog to a window when there is one', async () => {
    const win = { id: 1 };
    electron.windows = [win];
    await appHostKeyTrust().offer('box.example.test', 22, A);
    expect(electron.boxes[0]!.window).toBe(win);
  });

  it('holds each notification until the system reports it done', async () => {
    electron.response = 1;
    const before = heldNotificationCount();
    await appHostKeyTrust().offer('box.example.test', 22, A);
    expect(heldNotificationCount()).toBe(before + 1);
    electron.instances.at(-1)!.handlers.get('close')!();
    expect(heldNotificationCount()).toBe(before);
  });

  it('holds only a bounded number when no close is ever reported', async () => {
    electron.response = 1;
    for (let i = 0; i < 40; i += 1) {
      await appHostKeyTrust().offer(`h${i}.example.test`, 22, A);
    }
    expect(heldNotificationCount()).toBeLessThanOrEqual(16);
  });

  it('shows no notification where the system has none, and still records', async () => {
    electron.notificationsSupported = false;
    electron.response = 1;
    expect((await appHostKeyTrust().offer('box.example.test', 22, A)).result).toBe('pinned');
    expect(electron.notifications).toEqual([]);
  });
});

describe('unknownHostPrompt', () => {
  const question: HostKeyQuestion = {
    host: 'box.example.test',
    port: 22,
    keyType: 'ssh-ed25519',
    fingerprint: FINGERPRINT_A,
    pinnedPath: '/profile/ssh_known_hosts',
  };

  it('shows the host, the key type and fingerprint, and where the key is recorded', () => {
    const { message, detail } = unknownHostPrompt(question);
    expect(message).toBe('Trust the SSH host box.example.test?');
    expect(detail).toContain(`Its ssh-ed25519 key fingerprint is:\n${FINGERPRINT_A}`);
    expect(detail).toContain("records the key in Agent Cockpit's own file (/profile/ssh_known_hosts)");
    expect(detail).toContain('Your ~/.ssh/known_hosts is not changed.');
  });

  it('an alias cannot smuggle control or direction characters into the dialog', () => {
    const { message } = unknownHostPrompt({ ...question, alias: 'prod\u202e\n\u0007 trusted' });
    expect(message).toBe('Trust the SSH host prod trusted (box.example.test)?');
  });
});
