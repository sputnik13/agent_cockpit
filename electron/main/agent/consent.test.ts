import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_SETTINGS, normalizeSettings, type AppSettings } from '@shared/settings';
import { DEFAULT_AGENT_PERMISSIONS } from '@shared/agent/permissions';
import {
  checkConsent,
  listConsent,
  recordConsent,
  removeConsent,
  withoutConsent,
  type ConsentStore,
} from './consent';

let root: string;
let settings: AppSettings;
const store: ConsentStore = {
  load: () => settings,
  save: (patch) => (settings = normalizeSettings({ ...settings, ...patch })),
};

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'consent-')));
  settings = DEFAULT_SETTINGS;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('agent consent record', () => {
  it('is empty by default and backward-compatible with a settings file that lacks the key', () => {
    expect(DEFAULT_SETTINGS.agentConsent).toEqual({ claude: [], codex: [], pi: [], agy: [], grok: [] });
    expect(normalizeSettings({ theme: 'solarized-light' }).agentConsent).toEqual({ claude: [], codex: [], pi: [], agy: [], grok: [] });
    expect(normalizeSettings({ agentConsent: { claude: ['/a', 3, '', '/a'], codex: 'x' } }).agentConsent).toEqual({
      claude: ['/a'],
      codex: [],
      pi: [],
      agy: [],
      grok: [],
    });
  });

  it('records per harness and checks by resolved real path', async () => {
    const dir = join(root, 'proj');
    mkdirSync(dir);
    expect(await checkConsent(store, 'claude', dir)).toEqual({ consented: false, path: dir });
    expect(await recordConsent(store, 'claude', dir)).toBe(dir);
    expect((await checkConsent(store, 'claude', dir)).consented).toBe(true);
    // Claude and Codex load different things: one approval never covers the other.
    expect((await checkConsent(store, 'codex', dir)).consented).toBe(false);
    // Recording twice keeps one entry.
    await recordConsent(store, 'claude', dir);
    expect(settings.agentConsent.claude).toEqual([dir]);
  });

  it('resolves symlinks, and treats a subdirectory as a different directory', async () => {
    const dir = join(root, 'proj');
    const sub = join(dir, 'sub');
    mkdirSync(sub, { recursive: true });
    symlinkSync(dir, join(root, 'link'));
    await recordConsent(store, 'claude', join(root, 'link'));
    expect(settings.agentConsent.claude).toEqual([dir]);
    expect((await checkConsent(store, 'claude', dir)).consented).toBe(true);
    expect((await checkConsent(store, 'claude', sub)).consented).toBe(false);
  });

  it('refuses a missing or relative directory and never matches one', async () => {
    await expect(recordConsent(store, 'claude', join(root, 'nope'))).rejects.toThrow(/not a directory/);
    await expect(recordConsent(store, 'claude', 'relative/dir')).rejects.toThrow();
    expect(await checkConsent(store, 'claude', join(root, 'nope'))).toEqual({ consented: false, path: null });
  });

  it('lists entries, marks a deleted directory missing, and removes one', async () => {
    const a = join(root, 'a');
    const b = join(root, 'b');
    mkdirSync(a);
    mkdirSync(b);
    await recordConsent(store, 'claude', a);
    await recordConsent(store, 'codex', b);
    rmSync(b, { recursive: true });
    expect(await listConsent(store)).toEqual([
      { harness: 'claude', path: a, exists: true },
      { harness: 'codex', path: b, exists: false },
    ]);
    // A record for a missing directory is ignored at launch.
    expect((await checkConsent(store, 'codex', b)).consented).toBe(false);
    removeConsent(store, 'codex', b);
    expect(settings.agentConsent).toEqual({ claude: [a], codex: [], pi: [], agy: [], grok: [] });
  });

  it('a renderer settings patch can never write the record', () => {
    expect(withoutConsent({ wrapLines: true, agentConsent: { claude: ['/x'], codex: [] } })).toEqual({ wrapLines: true });
    // Agent permission defaults must be valid: an unknown value is refused, not saved.
    const ok = {
      claude: { permissionMode: 'auto' as const },
      codex: { approvalPolicy: 'untrusted' as const, sandbox: 'read-only' as const },
      agy: { agyLevel: 'accept-edits' as const },
    };
    expect(withoutConsent({ agentPermissions: ok })).toEqual({ agentPermissions: ok });
    expect(() => withoutConsent({ agentPermissions: { ...ok, claude: { permissionMode: 'delegate' } } as never })).toThrow(/invalid agent permission/);
    // A dangerous default needs the confirmed channel, never a plain settings patch.
    expect(() => withoutConsent({ agentPermissions: { ...ok, codex: { approvalPolicy: 'never', sandbox: 'read-only' } } })).toThrow(/explicit confirmation/);
    expect(() =>
      withoutConsent({ agentPermissions: { ...ok, codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' } } }),
    ).toThrow(/explicit confirmation/);
    // agy's Skip permissions default (AT28): never through a plain settings patch.
    expect(() => withoutConsent({ agentPermissions: { ...ok, agy: { agyLevel: 'skip-permissions' } } })).toThrow(/explicit confirmation/);
    // agy Auto is a level Preferences stores and is not dangerous: a plain patch may carry it.
    expect(withoutConsent({ agentPermissions: { ...ok, agy: { agyLevel: 'auto' } } })).toEqual({ agentPermissions: { ...ok, agy: { agyLevel: 'auto' } } });
    expect(() => withoutConsent({ agentPermissions: { ...ok, agy: { agyLevel: 'yolo' } } as never })).toThrow(/invalid agent permission/);
    // The shipped default holds Codex Auto-review: a plain patch cannot write even that, whatever is in force.
    expect(() => withoutConsent({ agentPermissions: DEFAULT_AGENT_PERMISSIONS })).toThrow(/explicit confirmation/);
  });
});
