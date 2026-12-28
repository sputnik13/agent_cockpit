/**
 * `folders:check` (./folderCheck.ts): what the Host and Folder control shows before a create. The order of the
 * refusals (a bad path never reaches a host; a host nothing is connected to is never read and never connected),
 * that it answers for any listed host, and that it says nothing about a folder beyond usable and its git branch.
 */
import { describe, expect, it, vi } from 'vitest';
import { FOLDER_CHECK_DEFERRED } from '@shared/folders';
import { checkFolder, type FolderCheckDeps } from './folderCheck';
import { FolderReadsTimeout, FolderReadsUnsupported, type FolderFacts, type HostFolderReads } from './hostFolders';

function setup(facts: FolderFacts | Error = { status: 'ok', git: { branch: 'main' } }, over: Partial<FolderCheckDeps> = {}) {
  const check = vi.fn(async (_path: string): Promise<FolderFacts> => {
    if (facts instanceof Error) throw facts;
    return facts;
  });
  const list = vi.fn();
  const reads: HostFolderReads = { check, list };
  const warn = vi.fn();
  const deps: FolderCheckDeps = {
    homeOf: vi.fn(() => ({ hostId: 'local', root: '/work/api' })),
    hostKnown: vi.fn(() => true),
    hostName: vi.fn((id: string) => (id === 'local' ? 'This computer' : 'build-box')),
    reads: vi.fn(() => reads),
    warn,
    ...over,
  };
  return { deps, check, list, warn };
}
const request = (over: Record<string, unknown> = {}) => ({ projectId: 'p1', hostId: 'local', path: '/work/api', ...over });

describe('folders:check', () => {
  it('answers that the folder can be used and its git branch, and nothing else about it', async () => {
    const s = setup();
    await expect(checkFolder(s.deps, request())).resolves.toEqual({ ok: true, git: { branch: 'main' } });
    expect(s.check).toHaveBeenCalledWith('/work/api');
    // The check never lists what the folder holds.
    expect(s.list).not.toHaveBeenCalled();
  });

  it("answers for a host other than the project folder's, read on that host", async () => {
    const s = setup({ status: 'ok', git: null });
    await expect(checkFolder(s.deps, request({ hostId: 'host-2', path: '/srv/app' }))).resolves.toEqual({ ok: true, git: null });
    expect(s.deps.reads).toHaveBeenCalledWith('host-2');
    expect(s.check).toHaveBeenCalledWith('/srv/app');
  });

  it.each([
    ['a relative path', { path: 'work/api' }, /absolute/],
    ['an empty path', { path: '' }, /Type a folder/],
    ['a control character', { path: '/work/a\nb' }, /control character/],
    ['a NUL', { path: '/work/a\u0000b' }, /control character/],
    ['a path that is too long', { path: `/${'a'.repeat(4096)}` }, /too long/],
    ['a path that is not text', { path: 7 }, /Type a folder/],
    ['no project', { projectId: '' }, /no project or host/],
    ['no host', { hostId: undefined }, /no project or host/],
  ])('refuses %s before anything is looked up', async (_name, over, message) => {
    const s = setup();
    const result = await checkFolder(s.deps, request(over));
    expect(result).toMatchObject({ ok: false, reason: 'invalid' });
    expect(result.ok === false && result.message).toMatch(message);
    expect(s.deps.homeOf).not.toHaveBeenCalled();
    expect(s.deps.hostKnown).not.toHaveBeenCalled();
    expect(s.deps.reads).not.toHaveBeenCalled();
  });

  it('refuses a request that is no object', async () => {
    await expect(checkFolder(setup().deps, null)).resolves.toMatchObject({ ok: false, reason: 'invalid' });
  });

  it('refuses a project that no longer exists', async () => {
    const s = setup(undefined, { homeOf: () => null });
    await expect(checkFolder(s.deps, request())).resolves.toMatchObject({ ok: false, reason: 'unknown-project' });
    expect(s.deps.reads).not.toHaveBeenCalled();
  });

  it('refuses a host main does not list, and asks for no way to read it', async () => {
    const s = setup(undefined, { hostKnown: () => false });
    await expect(checkFolder(s.deps, request({ hostId: 'host-x' }))).resolves.toMatchObject({ ok: false, reason: 'unknown-host' });
    expect(s.deps.reads).not.toHaveBeenCalled();
  });

  it('never connects: a host nothing is connected to is not read, and the folder is checked when the window opens', async () => {
    const s = setup(undefined, { reads: vi.fn(() => null) });
    await expect(checkFolder(s.deps, request({ hostId: 'host-2' }))).resolves.toEqual({
      ok: false,
      reason: 'not-connected',
      message: 'Not connected to build-box: the folder is checked when the window opens.',
    });
    expect(s.check).not.toHaveBeenCalled();
  });

  it('a host whose helper is older says so, and the folder is checked when the window opens', async () => {
    const s = setup(new FolderReadsUnsupported());
    const result = await checkFolder(s.deps, request({ hostId: 'host-2' }));
    expect(result).toEqual({
      ok: false,
      reason: 'unsupported',
      message: 'build-box runs an older helper that cannot check folders: the folder is checked when the window opens.',
    });
  });

  it('a host that does not answer in time, or whose read fails, defers the check too', async () => {
    await expect(checkFolder(setup(new FolderReadsTimeout()).deps, request())).resolves.toMatchObject({ ok: false, reason: 'timeout' });
    const failing = setup(new Error('helper stream closed'));
    await expect(checkFolder(failing.deps, request())).resolves.toMatchObject({ ok: false, reason: 'failed' });
    // What failed goes to the log, not to the user's line.
    expect(failing.warn).toHaveBeenCalledWith(expect.stringContaining('helper stream closed'));
    for (const reason of ['not-connected', 'unsupported', 'timeout', 'failed'] as const) expect(FOLDER_CHECK_DEFERRED).toContain(reason);
  });

  it('a path that is no folder is missing, and one that cannot be listed is unreadable', async () => {
    await expect(checkFolder(setup({ status: 'missing', git: null }).deps, request())).resolves.toEqual({
      ok: false,
      reason: 'missing',
      message: 'No such folder on This computer.',
    });
    await expect(checkFolder(setup({ status: 'unreadable', git: null }).deps, request())).resolves.toEqual({
      ok: false,
      reason: 'unreadable',
      message: 'That folder cannot be read on This computer.',
    });
  });

  it('a folder in no git repository passes with no git state, and one git could not read says so', async () => {
    await expect(checkFolder(setup({ status: 'ok', git: null }).deps, request())).resolves.toEqual({ ok: true, git: null });
    await expect(checkFolder(setup({ status: 'ok', git: 'unknown' }).deps, request())).resolves.toEqual({ ok: true, git: 'unknown' });
    await expect(checkFolder(setup({ status: 'ok', git: { branch: null } }).deps, request())).resolves.toEqual({ ok: true, git: { branch: null } });
  });
});
