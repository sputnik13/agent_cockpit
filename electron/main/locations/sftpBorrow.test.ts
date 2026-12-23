/**
 * The borrowed SFTP of a remote location (step 4, P4.3): which project's transport a byte-exact location read uses,
 * the guards on lending it, and what a read does when the lender goes away (before or during the read).
 */
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { RemoteProvider } from '../providers/remote';
import { RemoteLocationReads, type LocationSftp } from '../providers/remote/locationReads';
import type { HelperRpcClient } from '../providers/remote/rpcClient';
import { LocationReadUnsupportedError } from './errors';
import { sftpOnHostOf } from './sftpBorrow';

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
