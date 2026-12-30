// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SESSION_RECORD_LIMIT, filePermissionRecord, parseStartPermissions, sessionRecordKey } from './permissionRecord';

let dir = '';
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('the per-session permission record', () => {
  it('keeps values across instances (app runs) and drops a closed session', () => {
    dir = mkdtempSync(join(tmpdir(), 'perm-rec-'));
    const path = join(dir, 'sub', 'agent-permissions.json');
    const a = filePermissionRecord(() => path);
    a.set('s1', { approvalPolicy: 'never', sandbox: 'read-only' });
    a.set('s2', { permissionMode: 'auto' });
    const b = filePermissionRecord(() => path);
    expect(b.get('s1')).toEqual({ approvalPolicy: 'never', sandbox: 'read-only' });
    b.delete('s1');
    expect(filePermissionRecord(() => path).get('s1')).toBeUndefined();
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ s2: { permissionMode: 'auto' } });
  });

  (process.platform === 'win32' ? it.skip : it)('writes the record private, mode 0600', () => {
    dir = mkdtempSync(join(tmpdir(), 'perm-rec-'));
    const path = join(dir, 'sub', 'agent-permissions.json');
    filePermissionRecord(() => path).set('s1', { permissionMode: 'auto' });
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it('reads an unknown or edited value as no record', () => {
    dir = mkdtempSync(join(tmpdir(), 'perm-rec-'));
    const path = join(dir, 'agent-permissions.json');
    writeFileSync(path, JSON.stringify({ x: { permissionMode: 'delegate' }, y: { approvalPolicy: 'never' }, z: { permissionMode: 'plan' } }));
    const r = filePermissionRecord(() => path);
    expect(r.get('x')).toBeUndefined();
    expect(r.get('y')).toBeUndefined();
    expect(r.get('z')).toEqual({ permissionMode: 'plan' });
    expect(parseStartPermissions({ permissionMode: 'auto', extra: 1 })).toBeUndefined();
  });

  it('keeps a Codex reviewer, and reads a record without one as before', () => {
    const auto = { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' };
    expect(parseStartPermissions(auto)).toEqual(auto);
    expect(parseStartPermissions({ approvalPolicy: 'never', sandbox: 'read-only' })).toEqual({ approvalPolicy: 'never', sandbox: 'read-only' });
    // Codex's legacy alias, or an unknown reviewer, is no record (a reattach then falls back to the strict values).
    expect(parseStartPermissions({ ...auto, approvalsReviewer: 'guardian_subagent' })).toBeUndefined();
    expect(parseStartPermissions({ ...auto, approvalsReviewer: 'anyone' })).toBeUndefined();
    expect(parseStartPermissions({ permissionMode: 'auto', approvalsReviewer: 'user' })).toBeUndefined();
  });
});

describe('inspect: what a Pi start reads', () => {
  it('tells no entry, a valid level and an unknown value apart, and keeps an entry it cannot parse', () => {
    dir = mkdtempSync(join(tmpdir(), 'perm-rec-'));
    const path = join(dir, 'agent-permissions.json');
    writeFileSync(path, JSON.stringify({ ro: { toolAccess: 'tools-read-only' }, odd: { toolAccess: 'everything' }, extra: { toolAccess: 'tools-configured', x: 1 } }));
    const r = filePermissionRecord(() => path);
    expect(r.inspect('none')).toEqual({ state: 'none' });
    expect(r.inspect('ro')).toEqual({ state: 'valid', permissions: { toolAccess: 'tools-read-only' } });
    expect(r.inspect('odd')).toEqual({ state: 'unreadable' });
    expect(r.inspect('extra')).toEqual({ state: 'unreadable' });
    // Another write keeps the entries this build cannot parse (a dropped one would read as full access).
    r.set('new', { toolAccess: 'tools-configured' });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ odd: { toolAccess: 'everything' }, extra: { toolAccess: 'tools-configured', x: 1 } });
  });

  it('a record file that cannot be read makes every entry unreadable and is never written over in that run', () => {
    dir = mkdtempSync(join(tmpdir(), 'perm-rec-'));
    const path = join(dir, 'agent-permissions.json');
    writeFileSync(path, '{"ro": {"toolAccess": "tools-read-only"'); // cut short
    const r = filePermissionRecord(() => path);
    expect(r.inspect('ro')).toEqual({ state: 'unreadable' });
    expect(r.inspect('other')).toEqual({ state: 'unreadable' });
    r.set('ro', { toolAccess: 'tools-configured' });
    expect(r.inspect('ro')).toEqual({ state: 'valid', permissions: { toolAccess: 'tools-configured' } }); // this run's choice
    expect(readFileSync(path, 'utf8')).toBe('{"ro": {"toolAccess": "tools-read-only"');
  });

  // AT36: an agy entry has its own key, read only as an agy level; no other harness's entry reads as one.
  it('reads `{ agyLevel }` only as an agy level, and never mixes it with another key', () => {
    for (const level of ['plan', 'default', 'accept-edits', 'auto', 'skip-permissions']) {
      expect(parseStartPermissions({ agyLevel: level })).toEqual({ agyLevel: level });
    }
    expect(parseStartPermissions({ agyLevel: 'bypassPermissions' })).toBeUndefined();
    expect(parseStartPermissions({ agyLevel: 'Default' })).toBeUndefined();
    expect(parseStartPermissions({ agyLevel: 'default', permissionMode: 'default' })).toBeUndefined();
    expect(parseStartPermissions({ agyLevel: 'default', toolAccess: 'tools-read-only' })).toBeUndefined();
    // Claude's `default` stays Claude's: it has no agy key.
    expect(parseStartPermissions({ permissionMode: 'default' })).toEqual({ permissionMode: 'default' });
    expect(parseStartPermissions({ permissionMode: 'skip-permissions' })).toBeUndefined();
  });

  // GT20: a grok entry has its own key, read only as a grok level; no other harness's entry reads as one.
  it('reads `{ grokLevel }` only as a grok level, and never mixes it with another key (GT20)', () => {
    expect(parseStartPermissions({ grokLevel: 'ask' })).toEqual({ grokLevel: 'ask' });
    // A level grok is not offered (another harness's name for "do not ask" included) is no record.
    for (const level of ['auto', 'default', 'always-approve', 'bypassPermissions', 'skip-permissions', 'Ask', '']) {
      expect(parseStartPermissions({ grokLevel: level })).toBeUndefined();
    }
    expect(parseStartPermissions({ grokLevel: 'ask', agyLevel: 'default' })).toBeUndefined();
    expect(parseStartPermissions({ grokLevel: 'ask', permissionMode: 'default' })).toBeUndefined();
    expect(parseStartPermissions({ grokLevel: 'ask', toolAccess: 'tools-read-only' })).toBeUndefined();
    // Another harness's entry is still that harness's, with no grok key in it.
    expect(parseStartPermissions({ agyLevel: 'auto' })).toEqual({ agyLevel: 'auto' });
    expect(parseStartPermissions({ agyLevel: 'ask' })).toBeUndefined();
  });

  it('a grok entry is kept across app runs and leaves with its session', () => {
    dir = mkdtempSync(join(tmpdir(), 'perm-grok-'));
    const path = join(dir, 'agent-permissions.json');
    filePermissionRecord(() => path).set('g1', { grokLevel: 'ask' });
    // The stored form is the one key, so an older build (which knows no `grokLevel`) reads the entry as no record.
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ g1: { grokLevel: 'ask' } });
    const second = filePermissionRecord(() => path);
    expect(second.inspect('g1')).toEqual({ state: 'valid', permissions: { grokLevel: 'ask' } });
    second.delete('g1');
    expect(filePermissionRecord(() => path).inspect('g1')).toEqual({ state: 'none' });
  });
});

describe('the record by harness session (what a resume of an earlier conversation starts with)', () => {
  it('is keyed by harness, session id and host, so the same id on another host or harness is another entry', () => {
    const keys = [
      sessionRecordKey('local', 'claude', 'abcdefgh-1'),
      sessionRecordKey('host-a', 'claude', 'abcdefgh-1'),
      sessionRecordKey('local', 'codex', 'abcdefgh-1'),
      sessionRecordKey('local', 'claude', 'abcdefgh-2'),
    ];
    expect(new Set(keys).size).toBe(4);
    // The stored form: a file an earlier run of this build wrote is found by the same key.
    expect(sessionRecordKey('host-a', 'codex', 'thread-9')).toBe('codex thread-9 host-a');
  });

  it('keeps at most `limit` entries: the one written longest ago leaves, across app runs', () => {
    dir = mkdtempSync(join(tmpdir(), 'perm-rec-'));
    const path = join(dir, 'agent-session-permissions.json');
    const a = filePermissionRecord(() => path, { limit: 3 });
    a.set('s1', { permissionMode: 'plan' });
    a.set('s2', { permissionMode: 'default' });
    a.set('s3', { permissionMode: 'auto' });
    // Written again: s1 is now the newest, so s2 is the oldest.
    a.set('s1', { permissionMode: 'acceptEdits' });
    // A later run reads the file's own order.
    const b = filePermissionRecord(() => path, { limit: 3 });
    b.set('s4', { permissionMode: 'dontAsk' });
    expect(b.inspect('s2')).toEqual({ state: 'none' });
    expect(Object.keys(JSON.parse(readFileSync(path, 'utf8')) as object)).toEqual(['s3', 's1', 's4']);
    expect(b.get('s1')).toEqual({ permissionMode: 'acceptEdits' });
    // Rewriting an entry it holds drops nothing.
    b.set('s3', { permissionMode: 'plan' });
    expect(Object.keys(JSON.parse(readFileSync(path, 'utf8')) as object)).toEqual(['s1', 's4', 's3']);
  });

  it('a session written again is the newest wherever it stood, and writing it again never drops another', () => {
    dir = mkdtempSync(join(tmpdir(), 'perm-rec-'));
    const path = join(dir, 'agent-session-permissions.json');
    const keys = (): string[] => Object.keys(JSON.parse(readFileSync(path, 'utf8')) as object);
    const r = filePermissionRecord(() => path, { limit: 3 });
    r.set('s1', { permissionMode: 'plan' });
    r.set('s2', { permissionMode: 'plan' });
    // Below the limit: s1 moves behind s2, so s2 is the one that leaves first.
    r.set('s1', { permissionMode: 'default' });
    r.set('s3', { permissionMode: 'plan' });
    expect(keys()).toEqual(['s2', 's1', 's3']);
    // At the limit, an entry that is not the oldest is written again: nothing leaves.
    r.set('s1', { permissionMode: 'auto' });
    expect(keys()).toEqual(['s2', 's3', 's1']);
    r.set('s4', { permissionMode: 'plan' });
    expect(keys()).toEqual(['s3', 's1', 's4']);
    expect(r.get('s1')).toEqual({ permissionMode: 'auto' });
  });

  it('a file written with more entries than the limit is cut down to it at the next write', () => {
    dir = mkdtempSync(join(tmpdir(), 'perm-rec-'));
    const path = join(dir, 'agent-session-permissions.json');
    writeFileSync(path, JSON.stringify(Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((k) => [k, { permissionMode: 'plan' }]))));
    const r = filePermissionRecord(() => path, { limit: 2 });
    r.set('f', { permissionMode: 'auto' });
    expect(Object.keys(JSON.parse(readFileSync(path, 'utf8')) as object)).toEqual(['e', 'f']);
  });

  it('without a limit (the record by agent id) nothing ever leaves on a write, and the order is not touched', () => {
    dir = mkdtempSync(join(tmpdir(), 'perm-rec-'));
    const path = join(dir, 'agent-permissions.json');
    const r = filePermissionRecord(() => path);
    for (const id of ['a', 'b', 'c']) r.set(id, { permissionMode: 'plan' });
    r.set('a', { permissionMode: 'auto' });
    expect(Object.keys(JSON.parse(readFileSync(path, 'utf8')) as object)).toEqual(['a', 'b', 'c']);
    expect(SESSION_RECORD_LIMIT).toBeGreaterThanOrEqual(1000);
  });

  it('a file that cannot be read makes every session unreadable (a resume then asks, never the default)', () => {
    dir = mkdtempSync(join(tmpdir(), 'perm-rec-'));
    const path = join(dir, 'agent-session-permissions.json');
    writeFileSync(path, '{not json');
    const r = filePermissionRecord(() => path, { limit: 3 });
    expect(r.inspect(sessionRecordKey('local', 'claude', 'abcdefgh-1'))).toEqual({ state: 'unreadable' });
    r.set('k', { permissionMode: 'plan' });
    expect(readFileSync(path, 'utf8')).toBe('{not json');
  });
});
