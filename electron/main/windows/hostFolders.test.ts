/**
 * How main reads folders on one host (./hostFolders.ts): this computer with plain `fs`, and another host through
 * the folder methods of the REAL helper (`remote-helper`, built here and driven over local pipes; no ssh, no remote
 * host). Both must answer the same thing for the same tree: folder names only, the dot rule, links marked and never
 * entered, the cap and the time limit said out loud. Then what main makes of a helper's answer whatever it holds,
 * and how an older helper (no folder methods) and a silent one are told apart.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FOLDER_LIST_CAP } from '@shared/folders';
import { buildHelper } from '../agent/testing/brokerRig';
import { FrameDecoder, HelperRpcClient, encodeFrame } from '../providers/remote/rpcClient';
import {
  checkLocalFolder,
  FolderReadsTimeout,
  FolderReadsUnsupported,
  helperFolderReads,
  listLocalFolders,
  localFolderReads,
  parseFolderFacts,
  parseFolderListing,
  type FolderFacts,
  type FolderListing,
  type HostFolderReads,
} from './hostFolders';

const isRoot = process.geteuid?.() === 0;
let root: string;
let tree: string;
let repo: string;
let helperBin: string;
let helper: ChildProcess;
let client: HelperRpcClient;

const git = (cwd: string, ...args: string[]): void => {
  execFileSync('git', args, {
    cwd,
    stdio: 'ignore',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' },
  });
};

beforeAll(async () => {
  // Outside any repository (the git state of a plain folder is "none").
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ac-folders-')));
  tree = join(root, 'tree');
  for (const name of ['api', 'Apps', 'web', '.config', '.git', 'locked', 'api/inner']) mkdirSync(join(tree, name), { recursive: true });
  for (const name of ['notes.md', '.env', 'api.txt']) writeFileSync(join(tree, name), 'secret');
  symlinkSync(join(tree, 'api'), join(tree, 'api-link'));
  symlinkSync(join(tree, 'notes.md'), join(tree, 'file-link'));
  symlinkSync(join(tree, 'nowhere'), join(tree, 'dangling'));
  execFileSync('mkfifo', [join(tree, 'pipe')]);
  chmodSync(join(tree, 'locked'), 0);

  repo = join(root, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  git(repo, 'init', '-b', 'feat/x');
  writeFileSync(join(repo, 'a.txt'), 'a');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-m', 'one');

  // The real helper, serving its RPC over this process's pipes.
  helperBin = join(root, 'helper');
  buildHelper(helperBin);
  const home = join(root, 'home');
  mkdirSync(home);
  helper = spawn(helperBin, [], { env: { PATH: process.env['PATH'] ?? '', HOME: home, SHELL: '/bin/sh' }, stdio: ['pipe', 'pipe', 'ignore'] });
  client = new HelperRpcClient({ stdin: helper.stdin!, stdout: helper.stdout! });
  await client.handshake();
}, 180_000);

afterAll(() => {
  helper?.stdin?.end();
  helper?.kill();
  try {
    chmodSync(join(tree, 'locked'), 0o755);
  } catch {
    /* already gone */
  }
  rmSync(root, { recursive: true, force: true });
});

const names = (l: FolderListing): string[] => l.folders.map((f) => (f.link ? `${f.name}@` : f.name));

/**
 * A check whose git read had time to answer. Each git read has a 1 s limit and answers `unknown` past it, which a
 * loaded test machine reaches; the rules below are about what git says once it does.
 */
async function settledCheck(reads: HostFolderReads, path: string): Promise<FolderFacts> {
  let facts = await reads.check(path);
  for (let i = 0; i < 5 && facts.git === 'unknown'; i += 1) facts = await reads.check(path);
  return facts;
}

/** Every rule holds on this computer and through the real helper alike. */
describe.each([
  ['this computer (plain fs)', (): HostFolderReads => localFolderReads()],
  ['another host (the real helper over pipes)', (): HostFolderReads => helperFolderReads(() => client)],
])('folders on %s', (_where, reads) => {
  it('lists folder names only: no file, no link to a file, no dangling link, no pipe, no dot name', async () => {
    const listing = await reads().list(tree, '');
    expect(listing.status).toBe('ok');
    expect(listing.truncated).toBeNull();
    // Sorted with case ignored; the link to a folder is marked.
    expect(names(listing)).toEqual(['api', 'api-link@', 'Apps', 'locked', 'web']);
    for (const f of listing.folders) expect(Object.keys(f).sort()).toEqual(['link', 'name']);
    expect(JSON.stringify(listing)).not.toMatch(/secret|notes\.md|api\.txt|\.env/);
  });

  it('lists a dot folder only once the typed name starts with a dot', async () => {
    expect(names(await reads().list(tree, 'g'))).toEqual([]);
    expect(names(await reads().list(tree, '.'))).toEqual(['.config', '.git']);
    expect(names(await reads().list(tree, '.g'))).toEqual(['.git']);
  });

  it('narrows by the typed name, ignoring case', async () => {
    expect(names(await reads().list(tree, 'AP'))).toEqual(['api', 'api-link@', 'Apps']);
    expect(names(await reads().list(tree, 'link'))).toEqual(['api-link@']);
  });

  it('never enters a link, and lists a link that is named (the typed path is resolved as typed)', async () => {
    expect(names(await reads().list(tree, ''))).not.toContain('inner');
    expect(names(await reads().list(join(tree, 'api-link'), ''))).toEqual(['inner']);
  });

  it('says why a path cannot be listed, and never waits on a named pipe', async () => {
    for (const path of [join(tree, 'nope'), join(tree, 'notes.md'), join(tree, 'notes.md', 'x'), join(tree, 'dangling'), join(tree, 'pipe')]) {
      await expect(reads().list(path, '')).resolves.toEqual({ status: 'missing', folders: [], truncated: null });
    }
    if (!isRoot) await expect(reads().list(join(tree, 'locked'), '')).resolves.toEqual({ status: 'unreadable', folders: [], truncated: null });
  });

  it('checks a folder: usable, missing, unreadable, and the git branch it is on, and nothing else', async () => {
    await expect(settledCheck(reads(), tree)).resolves.toEqual({ status: 'ok', git: null });
    await expect(settledCheck(reads(), join(tree, 'api-link'))).resolves.toEqual({ status: 'ok', git: null });
    await expect(reads().check(join(tree, 'nope'))).resolves.toEqual({ status: 'missing', git: null });
    await expect(reads().check(join(tree, 'notes.md'))).resolves.toEqual({ status: 'missing', git: null });
    await expect(reads().check(join(tree, 'pipe'))).resolves.toEqual({ status: 'missing', git: null });
    if (!isRoot) await expect(reads().check(join(tree, 'locked'))).resolves.toEqual({ status: 'unreadable', git: null });
    await expect(settledCheck(reads(), join(repo, 'src'))).resolves.toEqual({ status: 'ok', git: { branch: 'feat/x' } });
    // Git's own directory is a folder, and not a work tree: no branch is claimed for it.
    await expect(settledCheck(reads(), join(repo, '.git'))).resolves.toEqual({ status: 'ok', git: null });
  });
});

describe('a detached head', () => {
  it('is a repository with no branch, on this computer and through the helper', async () => {
    const detached = join(root, 'detached');
    mkdirSync(detached);
    git(detached, 'init', '-b', 'main');
    writeFileSync(join(detached, 'a.txt'), 'a');
    git(detached, 'add', 'a.txt');
    git(detached, 'commit', '-m', 'one');
    git(detached, 'checkout', '--detach');
    await expect(settledCheck(localFolderReads(), detached)).resolves.toEqual({ status: 'ok', git: { branch: null } });
    await expect(settledCheck(helperFolderReads(() => client), detached)).resolves.toEqual({ status: 'ok', git: { branch: null } });
  });
});

describe('the bounds of a listing on this computer', () => {
  it('stops at the cap and says so; exactly the cap is whole', async () => {
    const now = Date.now;
    const cut = await listLocalFolders(tree, '', { cap: 3, timeMs: 5000, now });
    expect(cut.folders).toHaveLength(3);
    expect(cut.truncated).toBe('entries');
    const whole = await listLocalFolders(tree, '', { cap: 5, timeMs: 5000, now });
    expect(whole.folders).toHaveLength(5);
    expect(whole.truncated).toBeNull();
  });

  it('stops at the time limit and says so, with what it had found', async () => {
    // A clock that passes the limit after the folder was opened and two entries were read.
    let reads = 0;
    const now = (): number => (reads++ < 5 ? 0 : 10_000);
    const listing = await listLocalFolders(tree, '', { cap: FOLDER_LIST_CAP, timeMs: 5000, now });
    expect(listing.status).toBe('ok');
    expect(listing.truncated).toBe('time');
    expect(listing.folders.length).toBeLessThan(5);
    // A limit that passed while the folder was being opened reads no entry at all.
    const none = await listLocalFolders(tree, '', { cap: FOLDER_LIST_CAP, timeMs: 5000, now: (() => { let n = 0; return () => (n++ < 2 ? 0 : 10_000); })() });
    expect(none).toEqual({ status: 'ok', folders: [], truncated: 'time' });
  });

  it('a check whose git read cannot say reports the folder usable with its git state unknown', async () => {
    await expect(checkLocalFolder(tree, async () => 'unknown')).resolves.toEqual({ status: 'ok', git: 'unknown' });
    // A folder that is not usable is never handed to git.
    const gitRead = vi.fn(async () => null);
    await expect(checkLocalFolder(join(tree, 'nope'), gitRead)).resolves.toEqual({ status: 'missing', git: null });
    expect(gitRead).not.toHaveBeenCalled();
  });
});

describe("the helper's own limits", () => {
  it('caps a listing at 500 names and says so; typing narrows it to a whole one', async () => {
    const big = join(root, 'big');
    mkdirSync(big);
    for (let i = 0; i < FOLDER_LIST_CAP + 20; i++) mkdirSync(join(big, `d${String(i).padStart(4, '0')}`));
    const reads = helperFolderReads(() => client);
    const cut = await reads.list(big, '');
    expect(cut.folders).toHaveLength(500);
    expect(cut.truncated).toBe('entries');
    const narrowed = await reads.list(big, 'd04');
    expect(narrowed.folders).toHaveLength(100);
    expect(narrowed.truncated).toBeNull();
    // This computer, same tree, same cap.
    const local = await localFolderReads().list(big, '');
    expect(local.folders).toHaveLength(500);
    expect(local.truncated).toBe('entries');
  });

  it('refuses a path that is not absolute or holds a control character, itself', async () => {
    await expect(client.folderList('relative/path', '')).rejects.toThrow(/absolute/);
    await expect(client.folderList('/a\nb', '')).rejects.toThrow(/control character/);
    await expect(client.folderCheck('relative/path')).rejects.toThrow(/absolute/);
    await expect(client.folderList(tree, 'a/b')).rejects.toThrow(/one name/);
  });

  it('answers a method it does not know the way an older helper answers the folder methods', async () => {
    const call = (client as unknown as { call: (m: string, p: object) => Promise<unknown> }).call.bind(client);
    await expect(call('folderTree', {})).rejects.toThrow('unknown method "folderTree"');
  });
});

/** A helper stand-in: each request is answered by `respond` (a result, or an error text), or never when it returns undefined. */
function fakeHelper(respond: (method: string, params: Record<string, unknown>) => { result: unknown } | { error: string } | undefined): HelperRpcClient {
  const toClient = new PassThrough();
  const toServer = new PassThrough();
  const decoder = new FrameDecoder();
  toServer.on('data', (chunk: Buffer) => {
    for (const msg of decoder.push(chunk)) {
      const req = msg as { id: number; method: string; params: Record<string, unknown> };
      const answer = respond(req.method, req.params);
      if (answer === undefined) continue;
      toClient.write(encodeFrame('error' in answer ? { id: req.id, result: null, error: answer.error } : { id: req.id, result: answer.result, error: null }));
    }
  });
  return new HelperRpcClient({ stdin: toServer, stdout: toClient });
}

describe('a helper that cannot answer', () => {
  it('an older helper (it does not know the folder methods) is told apart from every other failure', async () => {
    // Exactly what `remote-helper/main.go` answers for a method it has no case for.
    const older = fakeHelper((method) => ({ error: `unknown method "${method}"` }));
    const reads = helperFolderReads(() => older);
    await expect(reads.list('/srv', '')).rejects.toBeInstanceOf(FolderReadsUnsupported);
    await expect(reads.check('/srv')).rejects.toBeInstanceOf(FolderReadsUnsupported);
    // Another error of the same method is not "older".
    const broken = helperFolderReads(() => fakeHelper(() => ({ error: 'folderList: read /srv: input/output error' })));
    await expect(broken.list('/srv', '')).rejects.not.toBeInstanceOf(FolderReadsUnsupported);
    await expect(broken.list('/srv', '')).rejects.toThrow(/input\/output error/);
  });

  it('a helper that says it ran out of time, and one that never answers, are a timeout', async () => {
    const slow = helperFolderReads(() => fakeHelper((method) => ({ error: `${method}: timed out` })));
    await expect(slow.list('/srv', '')).rejects.toBeInstanceOf(FolderReadsTimeout);
    await expect(slow.check('/srv')).rejects.toBeInstanceOf(FolderReadsTimeout);
    const silent = helperFolderReads(() => fakeHelper(() => undefined), 30);
    const started = Date.now();
    await expect(silent.list('/srv', '')).rejects.toBeInstanceOf(FolderReadsTimeout);
    await expect(silent.check('/srv')).rejects.toBeInstanceOf(FolderReadsTimeout);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('a host that went down between the lookup and the read fails the read (it is never connected again here)', async () => {
    const rpc = vi.fn(() => {
      throw new Error('the host is not connected (helper RPC unavailable)');
    });
    await expect(helperFolderReads(rpc).list('/srv', '')).rejects.toThrow(/not connected/);
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('sends the path and the typed name and nothing else', async () => {
    const seen: Array<{ method: string; params: Record<string, unknown> }> = [];
    const reads = helperFolderReads(() =>
      fakeHelper((method, params) => {
        seen.push({ method, params });
        return { result: method === 'folderList' ? { status: 'ok', folders: [] } : { status: 'ok', git: 'none' } };
      }),
    );
    await reads.list('/srv/app', '.g');
    await reads.check('/srv/app');
    expect(seen).toEqual([
      { method: 'folderList', params: { path: '/srv/app', prefix: '.g' } },
      { method: 'folderCheck', params: { path: '/srv/app' } },
    ]);
  });
});

describe("what main makes of a helper's answer", () => {
  it('keeps folder names only, whatever else was sent', () => {
    const listing = parseFolderListing(
      {
        status: 'ok',
        folders: [
          { name: 'web', link: false, size: 4096, mtime: 'x', content: 'secret' },
          { name: 'api', link: true },
          { name: 'a/b' }, // a path, not a name
          { name: '..' },
          { name: 'evil\u001b[2J' }, // a control character
          { name: 'a\nb' },
          { name: '' },
          { name: 7 },
          'api',
          null,
          { name: 'api' }, // a name sent twice
          { name: 'x'.repeat(256) },
        ],
      },
      '',
    );
    expect(listing).toEqual({
      status: 'ok',
      folders: [
        { name: 'api', link: true },
        { name: 'web', link: false },
      ],
      truncated: null,
    });
  });

  it('applies the dot rule and the typed name again', () => {
    const sent = { status: 'ok', folders: [{ name: '.ssh' }, { name: 'api' }, { name: 'web' }, { name: '.git' }] };
    expect(names(parseFolderListing(sent, ''))).toEqual(['api', 'web']);
    expect(names(parseFolderListing(sent, 'ap'))).toEqual(['api']);
    expect(names(parseFolderListing(sent, '.'))).toEqual(['.git', '.ssh']);
    expect(names(parseFolderListing(sent, '.s'))).toEqual(['.ssh']);
  });

  it('holds the cap whatever was sent, and then says the listing was cut short', () => {
    const folders = Array.from({ length: FOLDER_LIST_CAP + 300 }, (_v, i) => ({ name: `d${i}` }));
    const listing = parseFolderListing({ status: 'ok', folders }, '');
    expect(listing.folders).toHaveLength(500);
    expect(listing.truncated).toBe('entries');
    expect(parseFolderListing({ status: 'ok', folders: folders.slice(0, FOLDER_LIST_CAP) }, '').truncated).toBeNull();
    // The helper's own word is kept, and a word main does not know still means "not whole".
    expect(parseFolderListing({ status: 'ok', folders: [], truncated: 'time' }, '').truncated).toBe('time');
    expect(parseFolderListing({ status: 'ok', folders: [], truncated: 'entries' }, '').truncated).toBe('entries');
    expect(parseFolderListing({ status: 'ok', folders: [], truncated: 'whatever' }, '').truncated).toBe('time');
    expect(parseFolderListing({ status: 'ok', folders: [], truncated: '' }, '').truncated).toBeNull();
  });

  it('a path that is no folder carries no names, and an answer that is not a listing is an error', () => {
    expect(parseFolderListing({ status: 'missing', folders: [{ name: 'api' }] }, '')).toEqual({ status: 'missing', folders: [], truncated: null });
    expect(parseFolderListing({ status: 'unreadable' }, '')).toEqual({ status: 'unreadable', folders: [], truncated: null });
    for (const bad of [null, 'ok', [], { status: 'fine', folders: [] }, { status: 'ok' }, { status: 'ok', folders: 'api' }, { folders: [] }]) {
      expect(() => parseFolderListing(bad, '')).toThrow(/not a folder answer/);
    }
  });

  it('reads a check as usable or not and a git state, and shows no branch that is not plain text', () => {
    expect(parseFolderFacts({ status: 'ok', git: 'repo', branch: 'main' })).toEqual({ status: 'ok', git: { branch: 'main' } });
    expect(parseFolderFacts({ status: 'ok', git: 'repo' })).toEqual({ status: 'ok', git: { branch: null } });
    expect(parseFolderFacts({ status: 'ok', git: 'repo', branch: 'x\u001b[31m' })).toEqual({ status: 'ok', git: { branch: null } });
    expect(parseFolderFacts({ status: 'ok', git: 'repo', branch: 7 })).toEqual({ status: 'ok', git: { branch: null } });
    expect(parseFolderFacts({ status: 'ok', git: 'none', branch: 'main' })).toEqual({ status: 'ok', git: null });
    expect(parseFolderFacts({ status: 'ok', git: 'unknown' })).toEqual({ status: 'ok', git: 'unknown' });
    expect(parseFolderFacts({ status: 'ok' })).toEqual({ status: 'ok', git: 'unknown' });
    expect(parseFolderFacts({ status: 'missing', git: 'repo', branch: 'main' })).toEqual({ status: 'missing', git: null });
    expect(parseFolderFacts({ status: 'ok', git: 'repo', branch: 'main', realPath: '/x', entries: ['a'] })).toEqual({ status: 'ok', git: { branch: 'main' } });
    for (const bad of [null, 'ok', [], { status: 'yes' }, {}]) expect(() => parseFolderFacts(bad)).toThrow(/not a folder answer/);
  });
});
