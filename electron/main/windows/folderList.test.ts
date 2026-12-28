/**
 * `folders:list` (./folderList.ts): the folders inside a path on a host, for completion and Browse. What is refused
 * before any host is asked (a host main does not list, a host nothing is connected to, a path or a typed name of the
 * wrong shape), that the answer holds folder names only and never more than the cap, and how a host that cannot
 * answer is reported.
 */
import { describe, expect, it, vi } from 'vitest';
import { FOLDER_LIST_CAP, type FolderEntry } from '@shared/folders';
import { clampListing, listFolders, type FolderReadDeps } from './folderList';
import { FolderReadsTimeout, FolderReadsUnsupported, type FolderListing, type HostFolderReads } from './hostFolders';

const folder = (name: string, link = false): FolderEntry => ({ name, link });
const whole = (...names: string[]): FolderListing => ({ status: 'ok', folders: names.map((n) => folder(n)), truncated: null });

function setup(listing: FolderListing | Error = whole('api', 'web'), over: Partial<FolderReadDeps> = {}) {
  const list = vi.fn(async (_path: string, _prefix: string): Promise<FolderListing> => {
    if (listing instanceof Error) throw listing;
    return listing;
  });
  const check = vi.fn();
  const reads: HostFolderReads = { list, check };
  const warn = vi.fn();
  const deps: FolderReadDeps = {
    hostKnown: vi.fn((id: string) => id === 'local' || id === 'host-2'),
    hostName: vi.fn((id: string) => (id === 'local' ? 'This computer' : 'build-box')),
    reads: vi.fn(() => reads),
    warn,
    ...over,
  };
  return { deps, list, check, warn };
}
const request = (over: Record<string, unknown> = {}) => ({ hostId: 'host-2', path: '/srv', ...over });

describe('folders:list', () => {
  it('answers the folders of the named path on the named host, narrowed by the name being typed', async () => {
    const s = setup({ status: 'ok', folders: [folder('api'), folder('apps', true)], truncated: null });
    await expect(listFolders(s.deps, request({ prefix: 'ap' }))).resolves.toEqual({
      ok: true,
      folders: [
        { name: 'api', link: false },
        { name: 'apps', link: true },
      ],
      truncated: null,
    });
    expect(s.deps.reads).toHaveBeenCalledWith('host-2');
    expect(s.list).toHaveBeenCalledWith('/srv', 'ap');
    // No typed name is an empty one (so no dot folder is asked for).
    await listFolders(s.deps, request());
    expect(s.list).toHaveBeenLastCalledWith('/srv', '');
  });

  it('needs no project: it is addressed by host and path alone, and this computer is a host like any other', async () => {
    const s = setup();
    await expect(listFolders(s.deps, { hostId: 'local', path: '/' })).resolves.toMatchObject({ ok: true });
    expect(s.deps.reads).toHaveBeenCalledWith('local');
  });

  it.each([
    ['no host', { hostId: undefined }, /names no host/],
    ['an empty host', { hostId: '' }, /names no host/],
    ['a host that is not text', { hostId: 7 }, /names no host/],
    ['a relative path', { path: 'srv/app' }, /absolute/],
    ['a home shorthand', { path: '~/app' }, /absolute/],
    ['an empty path', { path: '' }, /Type a folder/],
    ['a path that is not text', { path: ['/srv'] }, /Type a folder/],
    ['a line break in the path', { path: '/srv/a\nb' }, /control character/],
    ['a NUL in the path', { path: '/srv/a\u0000b' }, /control character/],
    ['an escape in the path', { path: '/srv/\u001b[2J' }, /control character/],
    ['a path that is too long', { path: `/${'a'.repeat(4096)}` }, /too long/],
    ['a typed name that is a path', { prefix: 'app/src' }, /folder name/],
    ['a typed name with a control character', { prefix: 'a\tb' }, /folder name/],
    ['a typed name that is not text', { prefix: 7 }, /folder name/],
    ['a typed name that is too long', { prefix: 'a'.repeat(256) }, /folder name/],
  ])('refuses %s before any host is looked up', async (_name, over, message) => {
    const s = setup();
    const result = await listFolders(s.deps, request(over));
    expect(result).toMatchObject({ ok: false, reason: 'invalid' });
    expect(result.ok === false && result.message).toMatch(message);
    expect(s.deps.hostKnown).not.toHaveBeenCalled();
    expect(s.deps.reads).not.toHaveBeenCalled();
    expect(s.list).not.toHaveBeenCalled();
  });

  it('refuses a request that is no object', async () => {
    await expect(listFolders(setup().deps, undefined)).resolves.toMatchObject({ ok: false, reason: 'invalid' });
    await expect(listFolders(setup().deps, '/srv')).resolves.toMatchObject({ ok: false, reason: 'invalid' });
  });

  it('refuses a host main does not list, and asks for no way to read it', async () => {
    const s = setup();
    await expect(listFolders(s.deps, request({ hostId: 'host-x' }))).resolves.toMatchObject({ ok: false, reason: 'unknown-host' });
    expect(s.deps.reads).not.toHaveBeenCalled();
  });

  it('never connects: a listed host nothing is connected to is refused and nothing is read', async () => {
    const s = setup(undefined, { reads: vi.fn(() => null) });
    await expect(listFolders(s.deps, request())).resolves.toEqual({
      ok: false,
      reason: 'not-connected',
      message: 'Not connected to build-box: its folders cannot be listed. Type the path.',
    });
    expect(s.list).not.toHaveBeenCalled();
  });

  it('a host whose helper has no folder listing says so (the path is then typed)', async () => {
    const s = setup(new FolderReadsUnsupported());
    await expect(listFolders(s.deps, request())).resolves.toEqual({
      ok: false,
      reason: 'unsupported',
      message: 'build-box runs an older helper that cannot list folders. Type the path.',
    });
  });

  it('a host that does not answer in time, and a read that fails, are told apart', async () => {
    await expect(listFolders(setup(new FolderReadsTimeout()).deps, request())).resolves.toMatchObject({ ok: false, reason: 'timeout' });
    const failing = setup(new Error('helper stream closed'));
    await expect(listFolders(failing.deps, request())).resolves.toMatchObject({ ok: false, reason: 'failed' });
    expect(failing.warn).toHaveBeenCalledWith(expect.stringContaining('helper stream closed'));
  });

  it('a path that is no folder is missing, and one that cannot be listed is unreadable', async () => {
    await expect(listFolders(setup({ status: 'missing', folders: [], truncated: null }).deps, request())).resolves.toMatchObject({
      ok: false,
      reason: 'missing',
    });
    await expect(listFolders(setup({ status: 'unreadable', folders: [], truncated: null }).deps, request())).resolves.toMatchObject({
      ok: false,
      reason: 'unreadable',
    });
  });

  it('a listing that was cut short says why', async () => {
    await expect(listFolders(setup({ ...whole('api'), truncated: 'entries' }).deps, request())).resolves.toMatchObject({ ok: true, truncated: 'entries' });
    await expect(listFolders(setup({ ...whole('api'), truncated: 'time' }).deps, request())).resolves.toMatchObject({ ok: true, truncated: 'time' });
  });

  it('never answers more than the cap, whatever the host read: the rest is dropped and the listing says it was cut short', async () => {
    const names = Array.from({ length: FOLDER_LIST_CAP + 40 }, (_v, i) => `d${String(i).padStart(4, '0')}`);
    const result = await listFolders(setup(whole(...names)).deps, request());
    expect(result.ok && result.folders).toHaveLength(500);
    expect(result).toMatchObject({ ok: true, truncated: 'entries' });
    // Exactly the cap is whole; a reason already given is kept.
    expect(clampListing(whole(...names.slice(0, FOLDER_LIST_CAP)))).toMatchObject({ truncated: null });
    expect(clampListing({ ...whole(...names), truncated: 'time' })).toMatchObject({ truncated: 'time' });
  });

  it('holds a name and a link mark per folder and nothing else, whatever a reader held', async () => {
    const leaky = { status: 'ok', folders: [{ name: 'api', link: false, size: 12, mtime: 'now', content: 'secret' }], truncated: null } as unknown as FolderListing;
    await expect(listFolders(setup(leaky).deps, request())).resolves.toEqual({ ok: true, folders: [{ name: 'api', link: false }], truncated: null });
  });
});
