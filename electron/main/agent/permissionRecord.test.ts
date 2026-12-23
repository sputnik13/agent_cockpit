// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { filePermissionRecord, parseStartPermissions } from './permissionRecord';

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
});
