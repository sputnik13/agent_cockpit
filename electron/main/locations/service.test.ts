/**
 * Location-addressed calls in main (step 4, P4.2): T19 for the location form (a location no record names, or one on
 * another host, is refused) and the records that own a location (homes and window records).
 */
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Location } from '@shared/hostProject/keys';
import type { ConnectionSpec } from '../providers/types';
import { LocalLocationReads } from '../providers/local/locationReads';
import { RemoteLocationReads } from '../providers/remote/locationReads';
import type { HelperRpcClient } from '../providers/remote/rpcClient';
import { HostNotConnectedError, LocationReadUnsupportedError, LocationRefusedError } from './errors';
import { LocationService, NO_LOCATIONS, ownedLocationsOf, parseLocation, type OwnedLocation } from './service';
import type { LocationReads } from './types';

const fakeReads = {} as LocationReads;

function service(owned: OwnedLocation[], opts: { knownHostIds?: string[]; down?: string[] } = {}) {
  return new LocationService({
    owned: () => owned,
    knownHostIds: () => opts.knownHostIds ?? ['local'],
    target: (location: Location) => {
      if (opts.down?.includes(location.hostId)) throw new HostNotConnectedError(location.hostId);
      return { location, reads: fakeReads, byteExact: location.hostId === 'local' };
    },
  });
}

function refusal(fn: () => unknown): { kind?: string; reason?: string } {
  try {
    fn();
  } catch (err) {
    return err as { kind?: string; reason?: string };
  }
  throw new Error('expected a refusal');
}

const OWNED: OwnedLocation[] = [
  { projectId: 'A', hostId: 'local', root: '/repo/a' },
  { projectId: 'B', hostId: 'h-1', root: '/srv/b/' },
  { projectId: 'C', hostId: 'h-1', root: '/srv/b' },
];

describe('LocationService.resolve (T19, location form)', () => {
  it('serves a location a record names on that host, root canonical', () => {
    const s = service(OWNED, { knownHostIds: ['local', 'h-1', 'h-2'] });
    expect(s.resolve({ hostId: 'local', root: '/repo/a/' })).toEqual({ hostId: 'local', root: '/repo/a' });
    expect(s.resolve({ hostId: 'h-1', root: '/srv/b' }, 'B')).toEqual({ hostId: 'h-1', root: '/srv/b' });
    expect(s.resolve({ hostId: 'h-1', root: '/srv/b' }, 'C')).toEqual({ hostId: 'h-1', root: '/srv/b' });
  });

  it('refuses the root of a location on ANOTHER host (host mismatch)', () => {
    const s = service(OWNED, { knownHostIds: ['local', 'h-1', 'h-2'] });
    expect(refusal(() => s.resolve({ hostId: 'h-2', root: '/repo/a' }))).toMatchObject({
      kind: 'location-refused',
      reason: 'host-mismatch',
    });
    expect(refusal(() => s.resolve({ hostId: 'local', root: '/srv/b' }))).toMatchObject({ reason: 'host-mismatch' });
  });

  it('refuses an unknown host, and a known host with a root no record names', () => {
    const s = service(OWNED, { knownHostIds: ['local', 'h-1', 'h-2'] });
    expect(refusal(() => s.resolve({ hostId: 'h-9', root: '/nowhere' }))).toMatchObject({ reason: 'unknown-host' });
    expect(refusal(() => s.resolve({ hostId: 'h-2', root: '/nowhere' }))).toMatchObject({ reason: 'unknown-location' });
    expect(refusal(() => s.resolve({ hostId: 'local', root: '/repo' }))).toMatchObject({ reason: 'unknown-location' });
  });

  it("refuses a location that is not the named project's", () => {
    const s = service(OWNED);
    expect(refusal(() => s.resolve({ hostId: 'local', root: '/repo/a' }, 'B'))).toMatchObject({
      reason: 'project-mismatch',
    });
  });

  it('refuses a malformed location', () => {
    const s = service(OWNED);
    for (const bad of [null, 'local', {}, { hostId: '', root: '/x' }, { hostId: 'local', root: 'rel' }, { hostId: 'a\0b', root: '/x' }]) {
      expect(refusal(() => s.resolve(bad)), JSON.stringify(bad)).toMatchObject({ reason: 'invalid' });
    }
    expect(() => parseLocation({ hostId: 'local', root: '/x//' })).not.toThrow();
  });

  it('never connects a host: a read of a location whose host is down fails typed', () => {
    const s = service(OWNED, { knownHostIds: ['local', 'h-1'], down: ['h-1'] });
    expect(refusal(() => s.target({ hostId: 'h-1', root: '/srv/b' }))).toMatchObject({ kind: 'host-not-connected' });
  });

  it('with no service wired, every location is refused', () => {
    expect(refusal(() => NO_LOCATIONS.target({ hostId: 'local', root: '/repo/a' }))).toBeInstanceOf(LocationRefusedError);
  });
});

describe('ownedLocationsOf (the records that own a location)', () => {
  const projects: Array<{ id: string; connection: ConnectionSpec }> = [
    { id: 'A', connection: { kind: 'local', rootPath: '/repo/a' } },
    { id: 'R', connection: { kind: 'remote', host: 'box', user: 'u', port: 22, remotePath: '/srv/r' } },
    { id: 'X', connection: { kind: 'remote', host: 'nohost', user: 'u', port: 22, remotePath: '/srv/x' } },
  ];
  const homeOf = (spec: ConnectionSpec): Location => {
    if (spec.kind === 'local') return { hostId: 'local', root: spec.rootPath };
    if (spec.host === 'nohost') throw new Error('no identity');
    return { hostId: 'h-box', root: spec.remotePath };
  };

  it("lists each project's home and each window's location (resolved root, home when inside it, else its directory)", () => {
    const owned = ownedLocationsOf(
      projects,
      [
        { projectId: 'A', hostId: 'local', directory: '/repo/a/sub', locationRoot: null },
        { projectId: 'A', hostId: 'local', directory: '/elsewhere/w', locationRoot: null },
        { projectId: 'A', hostId: 'h-box', directory: '/repo/a', locationRoot: null },
        { projectId: 'R', hostId: 'h-box', directory: '/srv/r/deep', locationRoot: '/srv/r/deep' },
      ],
      homeOf,
    );
    expect(owned).toEqual([
      { projectId: 'A', hostId: 'local', root: '/repo/a' },
      { projectId: 'R', hostId: 'h-box', root: '/srv/r' },
      { projectId: 'A', hostId: 'local', root: '/repo/a' },
      { projectId: 'A', hostId: 'local', root: '/elsewhere/w' },
      // Same path, other host: not inside the (local) home, so its own directory.
      { projectId: 'A', hostId: 'h-box', root: '/repo/a' },
      { projectId: 'R', hostId: 'h-box', root: '/srv/r/deep' },
    ]);
  });

  it('a panel pin of a listed project is owned even with no window there; a removed project\'s pin is not (P4.3)', () => {
    const owned = ownedLocationsOf(projects, [], homeOf, [
      { projectId: 'A', hostId: 'local', root: '/pinned' },
      { projectId: 'gone', hostId: 'local', root: '/other' },
    ]);
    expect(owned).toContainEqual({ projectId: 'A', hostId: 'local', root: '/pinned' });
    expect(owned.some((o) => o.projectId === 'gone')).toBe(false);
  });
});

describe('location read surfaces', () => {
  it('a local location reads files under its own root', async () => {
    const root = mkdtempSync(join(tmpdir(), 'loc-reads-'));
    mkdirSync(join(root, 'd'));
    writeFileSync(join(root, 'd', 'f.txt'), 'hello');
    const reads = new LocalLocationReads(root);
    expect((await reads.readFile('d/f.txt')).content).toBe('hello');
    expect((await reads.listDir('d')).map((e) => e.name)).toEqual(['f.txt']);
    expect((await reads.stat('d')).isDir).toBe(true);
  });

  it('a remote location reads over the given RPC with its root as the base, and refuses SFTP reads without a transport', async () => {
    const calls: Array<[string, unknown[]]> = [];
    const rpc = new Proxy(
      {},
      {
        get: (_t, name: string) =>
          async (...args: unknown[]) => {
            calls.push([name, args]);
            if (name === 'stat') return { exists: true, size: 1, isDir: false, mtime: 'x' };
            if (name === 'gitStatus') return [];
            return {};
          },
      },
    ) as unknown as HelperRpcClient;
    const reads = new RemoteLocationReads('/srv/loc', () => rpc, null);
    await reads.stat('a.txt');
    await reads.getChangeset('');
    expect(calls).toEqual([
      ['stat', ['/srv/loc/a.txt']],
      ['gitStatus', ['/srv/loc', undefined]],
    ]);
    await expect(reads.readFileBytes('a.bin')).rejects.toBeInstanceOf(LocationReadUnsupportedError);
    await expect(reads.exportFile('a.bin', '/tmp/never')).rejects.toMatchObject({ kind: 'location-read-unsupported' });
  });
});
