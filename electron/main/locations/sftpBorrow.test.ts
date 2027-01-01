/**
 * The borrowed SFTP of a remote location: which project's transport a byte-exact location read uses,
 * the guards on lending it, and what a read does when the lender goes away (before or during the read).
 */
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { RemoteProvider } from '../providers/remote';
import { RemoteLocationReads, type LocationSftp } from '../providers/remote/locationReads';
import type { HelperRpcClient } from '../providers/remote/rpcClient';
import { LocationReadUnsupportedError } from './errors';
import { lenderOrder, sftpOnHostOf } from './sftpBorrow';

const SPEC = { kind: 'remote' as const, host: 'example.invalid', user: 'deploy', port: 22, remotePath: '/srv/repo' };

/** A RemoteProvider whose phase and host are set as a connect would leave them (no SSH). */
function provider(opts: { phase: string; up: boolean; hostKey: string }): RemoteProvider {
  const p = new RemoteProvider('p', SPEC);
  const internals = p as unknown as { phase: string; host: { isUp: () => boolean; key: string } };
  internals.phase = opts.phase;
  internals.host = { isUp: () => opts.up, key: opts.hostKey };
  return p;
}

const lender = (name: string, sftp: LocationSftp | null) => ({ name, locationSftp: () => sftp });
const fakeSftp = (tag: string, body: () => Readable = () => Readable.from([Buffer.from(tag)])): LocationSftp & { tag: string } => ({
  tag,
  stat: async () => ({ exists: true, isDir: false, size: tag.length, mtime: 'x' }) as never,
  createReadStream: async () => body() as never,
});

describe('RemoteProvider.locationSftp lends its transport only on its own host, connected', () => {
  it('lends on its host while ready and up', () => {
    expect(provider({ phase: 'ready', up: true, hostKey: 'h' }).locationSftp('h')).not.toBeNull();
  });
  it('refuses another host', () => {
    expect(provider({ phase: 'ready', up: true, hostKey: 'h' }).locationSftp('other')).toBeNull();
  });
  it('refuses while not ready (connecting, disconnected)', () => {
    expect(provider({ phase: 'connecting', up: true, hostKey: 'h' }).locationSftp('h')).toBeNull();
    expect(provider({ phase: 'idle', up: true, hostKey: 'h' }).locationSftp('h')).toBeNull();
  });
  it('refuses while its host link is down', () => {
    expect(provider({ phase: 'ready', up: false, hostKey: 'h' }).locationSftp('h')).toBeNull();
  });
});

describe('sftpOnHostOf: the first connected lender on the host, in order', () => {
  it('skips a provider that cannot lend and one that refuses; none is null', () => {
    const a = fakeSftp('a');
    expect(sftpOnHostOf([{}, null, lender('x', null), lender('y', a), lender('z', fakeSftp('z'))], 'h')).toBe(a);
    expect(sftpOnHostOf([lender('x', null)], 'h')).toBeNull();
    expect(sftpOnHostOf([], 'h')).toBeNull();
  });
});

describe('a location read with a borrowed SFTP', () => {
  const rpc = {} as HelperRpcClient;

  it('reads an automatic image only if its canonical remote path is inside the worktree', async () => {
    const transport = fakeSftp('image');
    const createReadStream = vi.fn(transport.createReadStream);
    const reads = new RemoteLocationReads('/srv/loc', () => rpc, () => ({
      ...transport,
      realpath: async (path) => path.endsWith('outside.png') ? '/srv/other/image.png' : path.replace('/srv/loc', '/srv/checkout'),
      createReadStream,
    }));
    await expect(reads.readFileBytes('inside.png', { confineToWorktree: true })).resolves.toMatchObject({ reason: null });
    await expect(reads.readFileBytes('outside.png', { confineToWorktree: true })).resolves.toMatchObject({ reason: 'missing' });
    expect(createReadStream).toHaveBeenCalledExactlyOnceWith('/srv/checkout/inside.png');
  });

  it('none connected: byte-exact reads refuse location-read-unsupported, naming why', async () => {
    const reads = new RemoteLocationReads('/srv/loc', () => rpc, () => null);
    await expect(reads.readFileBytes('a.bin')).rejects.toBeInstanceOf(LocationReadUnsupportedError);
    await expect(reads.exportFile('a.bin', '/nonexistent/x')).rejects.toThrow(/no connected project on its host/);
  });

  it('looks the lender up again at each read: one that disconnected is not used, another one is', async () => {
    let current: LocationSftp | null = fakeSftp('first');
    const reads = new RemoteLocationReads('/srv/loc', () => rpc, () => current);
    const dir = mkdtempSync(join(tmpdir(), 'ac-sftp-borrow-'));
    await reads.exportFile('a.bin', join(dir, 'one'));
    current = null;
    await expect(reads.exportFile('a.bin', join(dir, 'two'))).rejects.toMatchObject({ kind: 'location-read-unsupported' });
    current = fakeSftp('second');
    await reads.exportFile('a.bin', join(dir, 'three'));
    expect(readdirSync(dir).sort()).toEqual(['one', 'three']);
  });

  it('the lender disconnecting mid-read fails the download and leaves no partial file', async () => {
    const dying = fakeSftp('x', () => {
      const r = new Readable({ read() {} });
      r.push(Buffer.alloc(1024, 1));
      setTimeout(() => r.destroy(new Error('channel closed')), 5);
      return r;
    });
    const reads = new RemoteLocationReads('/srv/loc', () => rpc, () => dying);
    const dir = mkdtempSync(join(tmpdir(), 'ac-sftp-borrow-'));
    await expect(reads.exportFile('a.bin', join(dir, 'out'))).rejects.toThrow(/channel closed/);
    expect(existsSync(join(dir, 'out'))).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe('lenderOrder: project folder sessions first, then presences on other hosts', () => {
  it('keeps listOpen() order first and appends every other session once', () => {
    expect(lenderOrder(['b', 'a'], ['a', 'a\0h2', 'b', 'c\0h2'])).toEqual(['b', 'a', 'a\0h2', 'c\0h2']);
  });

  it('a location reached only through a presence on another host borrows that presence\'s SFTP', () => {
    // No project folder session is on the host: the first lender able to lend is the presence.
    const sessions: Record<string, ReturnType<typeof lender>> = {
      a: lender('a (its folder is on another host)', null),
      'a\0h2': lender('a on h2', fakeSftp('presence')),
    };
    const order = lenderOrder(['a'], Object.keys(sessions));
    expect((sftpOnHostOf(order.map((id) => sessions[id]), 'h2') as { tag?: string } | null)?.tag).toBe('presence');
    // Without the presences nothing lends (the read would refuse `location-read-unsupported`).
    expect(sftpOnHostOf(lenderOrder(['a'], ['a']).map((id) => sessions[id]), 'h2')).toBeNull();
  });

  it('a project folder session on the host is still preferred to a presence', () => {
    const sessions: Record<string, ReturnType<typeof lender>> = {
      'a\0h2': lender('a on h2', fakeSftp('presence')),
      b: lender('b at h2', fakeSftp('home')),
    };
    const order = lenderOrder(['b'], Object.keys(sessions));
    expect((sftpOnHostOf(order.map((id) => sessions[id]), 'h2') as { tag?: string } | null)?.tag).toBe('home');
  });
});
