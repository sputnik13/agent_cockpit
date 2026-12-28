/**
 * The one-time conversion of a stored Ask default to Auto (docs/DESIGN.md "Agent permission defaults (persisted
 * data)"), over the real ConfigStore and real files in a temporary profile. The marker is a small transactional
 * stand-in here and the real `agent_cockpit_model_meta` table in the last block.
 */
import Database from 'better-sqlite3';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent' }, shell: {} }));

import { ASK_PERMISSIONS, DEFAULT_AGENT_PERMISSIONS } from '@shared/agent/permissions';
import { ConfigStore } from '../config';
import { runMigrations } from '../store/sqlite';
import { getModelMetaOn, MODEL_META_KEYS } from '../store/modelMeta';
import {
  autoDefaultMarkerOn,
  backupSettingsFile,
  migrateAgentPermissionDefaults,
  type AutoDefaultDeps,
  type AutoDefaultMarker,
} from './permissionDefaultsMigration';

const ASK = JSON.parse(JSON.stringify(ASK_PERMISSIONS)) as Record<string, unknown>;
const AUTO = JSON.parse(JSON.stringify(DEFAULT_AGENT_PERMISSIONS)) as Record<string, unknown>;
const BACKUP = 'config.json.pre-auto-default.bak';

let dir: string;
let file: string;
let logs: Array<{ level: string; message: string }>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cockpit-auto-default-'));
  file = join(dir, 'config.json');
  logs = [];
});
afterEach(() => {
  chmodSync(dir, 0o755);
  rmSync(dir, { recursive: true, force: true });
});

/** A marker with the real one's contract: a throw inside `atomically` undoes the sets made in it. */
function memoryMarker(): AutoDefaultDeps['marker'] & { value: string | null; sets: number } {
  const m = {
    value: null as string | null,
    sets: 0,
    get: () => m.value,
    set: (value: string) => {
      m.sets += 1;
      m.value = value;
    },
    atomically: <T>(fn: () => T): T => {
      const before = m.value;
      try {
        return fn();
      } catch (error) {
        m.value = before;
        throw error;
      }
    },
  };
  return m;
}

const write = (settings: unknown): string => {
  const text = `${JSON.stringify(settings, null, 2)}\n`;
  writeFileSync(file, text, { mode: 0o644 });
  // An established profile.
  writeFileSync(join(dir, 'store.db'), 'profile');
  return text;
};
const onDisk = (): Record<string, unknown> => JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
const backups = (): string[] => readdirSync(dir).filter((f) => f.includes('pre-auto-default')).sort();
const newStore = (): ConfigStore => new ConfigStore({ path: () => file, profileDir: () => dir });

function depsFor(store: ConfigStore, marker: AutoDefaultDeps['marker'], over: Partial<AutoDefaultDeps['config']> = {}): AutoDefaultDeps {
  return {
    marker,
    config: { path: () => file, readStored: () => store.readStored(), save: (patch) => store.save(patch), ...over },
    log: (level, message) => logs.push({ level, message }),
    now: () => new Date('2026-12-25T10:00:00.000Z'),
  };
}
const markerOf = (m: { value: string | null }): AutoDefaultMarker => JSON.parse(m.value!) as AutoDefaultMarker;

describe('the one-time conversion of a stored Ask default to Auto', () => {
  it('converts a profile that stored the earlier default: Auto in the file, the file as it was kept beside it (0600), the marker set', () => {
    const before = write({ fontSize: 15, agentPermissions: ASK });
    const store = newStore();
    expect(store.load().agentPermissions).toEqual(ASK);
    const marker = memoryMarker();
    expect(migrateAgentPermissionDefaults(depsFor(store, marker))).toBe('converted');
    // Only the permission defaults changed.
    expect(onDisk().agentPermissions).toEqual(AUTO);
    expect(onDisk().fontSize).toBe(15);
    expect(store.load().agentPermissions).toEqual(AUTO);
    // The backup is the file byte for byte, readable by the user only.
    expect(backups()).toEqual([BACKUP]);
    expect(readFileSync(join(dir, BACKUP), 'utf8')).toBe(before);
    expect(statSync(join(dir, BACKUP)).mode & 0o777).toBe(0o600);
    expect(markerOf(marker)).toEqual({ at: '2026-12-25T10:00:00.000Z', outcome: 'converted', converted: ['claude', 'codex', 'agy'], backup: BACKUP });
    expect(logs).toEqual([{ level: 'info', message: expect.stringContaining(join(dir, BACKUP)) }]);
  });

  it('converts only what equals the earlier default, per harness: every other stored value stays exactly', () => {
    const stored = { claude: { permissionMode: 'plan' }, codex: { approvalPolicy: 'on-request', sandbox: 'read-only' }, agy: { agyLevel: 'default' } };
    write({ agentPermissions: stored });
    const marker = memoryMarker();
    expect(migrateAgentPermissionDefaults(depsFor(newStore(), marker))).toBe('converted');
    expect(onDisk().agentPermissions).toEqual({ ...stored, agy: { agyLevel: 'auto' } });
    expect(markerOf(marker).converted).toEqual(['agy']);
  });

  it.each([
    ['other choices (Plan, Read Only, Accept edits)', { agentPermissions: { claude: { permissionMode: 'plan' }, codex: { approvalPolicy: 'on-request', sandbox: 'read-only' }, agy: { agyLevel: 'accept-edits' } } }],
    ['dangerous choices (bypass, Full Access, Skip permissions)', { agentPermissions: { claude: { permissionMode: 'bypassPermissions' }, codex: { approvalPolicy: 'never', sandbox: 'danger-full-access' }, agy: { agyLevel: 'skip-permissions' } } }],
    ["a fresh profile's file, which already records Auto", { terminalRenderer: 'wterm', agentPermissions: AUTO }],
    ['no permission defaults at all (they read as Ask and stay unstored)', { fontSize: 15 }],
    ['a value of a shape this build cannot read', { agentPermissions: 'auto' }],
  ])('writes nothing to the settings file when it stores %s, and sets the marker', (_name, settings) => {
    const before = write(settings);
    const marker = memoryMarker();
    expect(migrateAgentPermissionDefaults(depsFor(newStore(), marker))).toBe('nothing-to-convert');
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(backups()).toEqual([]);
    expect(markerOf(marker)).toEqual({ at: '2026-12-25T10:00:00.000Z', outcome: 'nothing-to-convert' });
    expect(logs).toEqual([]);
  });

  it('an established profile with no settings file gets none: nothing to convert, the marker set', () => {
    writeFileSync(join(dir, 'store.db'), 'profile');
    const store = newStore();
    expect(store.load().agentPermissions).toEqual(ASK);
    const marker = memoryMarker();
    expect(migrateAgentPermissionDefaults(depsFor(store, marker))).toBe('nothing-to-convert');
    expect(existsSync(file)).toBe(false);
    expect(marker.value).not.toBeNull();
  });

  it('a brand-new profile: its first file records Auto, nothing is converted, the marker is set, and a later Ask stays', () => {
    const store = newStore();
    expect(store.load().agentPermissions).toEqual(AUTO);
    const first = readFileSync(file, 'utf8');
    const marker = memoryMarker();
    expect(migrateAgentPermissionDefaults(depsFor(store, marker))).toBe('nothing-to-convert');
    expect(readFileSync(file, 'utf8')).toBe(first);
    expect(backups()).toEqual([]);
    store.save({ agentPermissions: ASK_PERMISSIONS });
    expect(migrateAgentPermissionDefaults(depsFor(newStore(), marker))).toBe('done-before');
    expect(onDisk().agentPermissions).toEqual(ASK);
  });

  it('runs once: with the marker set, an Ask the user chose afterwards is never converted, and nothing is read or written', () => {
    write({ agentPermissions: ASK });
    const store = newStore();
    const marker = memoryMarker();
    expect(migrateAgentPermissionDefaults(depsFor(store, marker))).toBe('converted');
    const recorded = marker.value;
    // The user goes back to Ask in Preferences.
    store.save({ agentPermissions: ASK_PERMISSIONS });
    const chosen = readFileSync(file, 'utf8');
    const readStored = vi.fn(() => store.readStored());
    const save = vi.fn((patch: Parameters<ConfigStore['save']>[0]) => store.save(patch));
    expect(migrateAgentPermissionDefaults(depsFor(newStore(), marker, { readStored, save }))).toBe('done-before');
    expect(readFileSync(file, 'utf8')).toBe(chosen);
    expect(newStore().load().agentPermissions).toEqual(ASK);
    expect(readStored).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(marker.value).toBe(recorded);
    expect(backups()).toEqual([BACKUP]);
  });

  it("after the conversion an older build's save that drops the key leaves Ask, and the conversion does not run again", () => {
    write({ fontSize: 15, agentPermissions: ASK });
    const marker = memoryMarker();
    expect(migrateAgentPermissionDefaults(depsFor(newStore(), marker))).toBe('converted');
    // A build from before the key saves its whole object without it; then one that knows the key writes its Ask.
    writeFileSync(file, `${JSON.stringify({ fontSize: 16 })}\n`);
    expect(migrateAgentPermissionDefaults(depsFor(newStore(), marker))).toBe('done-before');
    expect(newStore().load().agentPermissions).toEqual(ASK);
    writeFileSync(file, `${JSON.stringify({ fontSize: 16, agentPermissions: ASK })}\n`);
    expect(migrateAgentPermissionDefaults(depsFor(newStore(), marker))).toBe('done-before');
    expect(newStore().load().agentPermissions).toEqual(ASK);
  });

  it("is written through the store's merge into a fresh read: another process's change of another key is kept", () => {
    write({ fontSize: 15, agentPermissions: ASK });
    const mine = newStore();
    mine.load();
    // Another app process on the profile changes a preference after this one read the file.
    newStore().save({ fontSize: 22 });
    expect(migrateAgentPermissionDefaults(depsFor(mine, memoryMarker()))).toBe('converted');
    expect(onDisk()).toMatchObject({ fontSize: 22, agentPermissions: AUTO });
  });

  it('never writes over an existing backup: the next numbered name is used and the earlier file is kept', () => {
    const before = write({ agentPermissions: ASK });
    writeFileSync(join(dir, BACKUP), 'an earlier backup');
    writeFileSync(join(dir, 'config.json.pre-auto-default-2.bak'), 'and another');
    const marker = memoryMarker();
    expect(migrateAgentPermissionDefaults(depsFor(newStore(), marker))).toBe('converted');
    expect(readFileSync(join(dir, BACKUP), 'utf8')).toBe('an earlier backup');
    expect(readFileSync(join(dir, 'config.json.pre-auto-default-2.bak'), 'utf8')).toBe('and another');
    expect(readFileSync(join(dir, 'config.json.pre-auto-default-3.bak'), 'utf8')).toBe(before);
    expect(markerOf(marker).backup).toBe('config.json.pre-auto-default-3.bak');
    expect(backupSettingsFile(file)).toBe(join(dir, 'config.json.pre-auto-default-4.bak'));
  });

  it('a settings file that cannot be read is never converted: untouched, no backup, a WARN, the marker set so a later stored Ask stays', () => {
    writeFileSync(file, '{ not json');
    writeFileSync(join(dir, 'store.db'), 'profile');
    const store = newStore();
    const marker = memoryMarker();
    expect(migrateAgentPermissionDefaults(depsFor(store, marker))).toBe('unreadable');
    expect(readFileSync(file, 'utf8')).toBe('{ not json');
    expect(backups()).toEqual([]);
    expect(markerOf(marker).outcome).toBe('unreadable');
    expect(logs).toEqual([{ level: 'warn', message: expect.stringContaining('cannot be read') }]);
    // The next save replaces the damaged file with what is in force (Ask): that Ask is not an earlier default to convert.
    store.save({ fontSize: 16 });
    expect(onDisk().agentPermissions).toEqual(ASK);
    expect(migrateAgentPermissionDefaults(depsFor(newStore(), marker))).toBe('done-before');
    expect(onDisk().agentPermissions).toEqual(ASK);
  });

  describe('a failure leaves the marker unset, the profile as stored, a WARN, and the next start tries again', () => {
    it('the write fails: the marker is rolled back and the file is unchanged', () => {
      const before = write({ agentPermissions: ASK });
      const store = newStore();
      const marker = memoryMarker();
      const save = vi.fn(() => {
        throw new Error('EACCES: the profile is read-only');
      });
      expect(migrateAgentPermissionDefaults(depsFor(store, marker, { save }))).toBe('failed');
      expect(save).toHaveBeenCalledTimes(1);
      expect(marker.value).toBeNull();
      expect(readFileSync(file, 'utf8')).toBe(before);
      expect(store.load().agentPermissions).toEqual(ASK);
      expect(logs).toEqual([{ level: 'warn', message: expect.stringContaining('EACCES: the profile is read-only') }]);
      // The next start completes it (the first attempt's backup is kept, a second one made).
      expect(migrateAgentPermissionDefaults(depsFor(newStore(), marker))).toBe('converted');
      expect(onDisk().agentPermissions).toEqual(AUTO);
      expect(markerOf(marker).outcome).toBe('converted');
      expect(backups()).toEqual(['config.json.pre-auto-default-2.bak', BACKUP]);
    });

    it("the marker's commit fails after the file was written: the WARN says the file was converted and names the backup, and the next start only sets the marker", () => {
      write({ agentPermissions: ASK });
      const marker = memoryMarker();
      const atomically = marker.atomically.bind(marker);
      marker.atomically = <T>(fn: () => T): T =>
        atomically(() => {
          fn();
          throw new Error('SQLITE_BUSY: database is locked');
        });
      expect(migrateAgentPermissionDefaults(depsFor(newStore(), marker))).toBe('failed');
      expect(marker.value).toBeNull();
      // The file was written before the commit failed: the message must not claim otherwise.
      expect(onDisk().agentPermissions).toEqual(AUTO);
      expect(logs).toHaveLength(1);
      expect(logs[0]!.level).toBe('warn');
      expect(logs[0]!.message).toContain('was converted to Auto');
      expect(logs[0]!.message).toContain(join(dir, BACKUP));
      expect(logs[0]!.message).toContain('SQLITE_BUSY');
      expect(logs[0]!.message).not.toMatch(/as it was and|nothing was converted/);
      // The next start finds Auto stored: nothing more is written, no second backup, the marker is set.
      marker.atomically = atomically;
      const text = readFileSync(file, 'utf8');
      expect(migrateAgentPermissionDefaults(depsFor(newStore(), marker))).toBe('nothing-to-convert');
      expect(readFileSync(file, 'utf8')).toBe(text);
      expect(backups()).toEqual([BACKUP]);
      expect(marker.value).not.toBeNull();
    });

    it('the marker cannot be written: nothing is backed up or written', () => {
      const before = write({ agentPermissions: ASK });
      const marker = memoryMarker();
      marker.set = () => {
        throw new Error('no such table: agent_cockpit_model_meta');
      };
      const save = vi.fn();
      expect(migrateAgentPermissionDefaults(depsFor(newStore(), marker, { save }))).toBe('failed');
      expect(save).not.toHaveBeenCalled();
      expect(readFileSync(file, 'utf8')).toBe(before);
      expect(backups()).toEqual([]);
      expect(marker.value).toBeNull();
      expect(logs).toEqual([{ level: 'warn', message: expect.stringContaining('no such table') }]);
    });

    it('the backup cannot be written: the file is not changed', () => {
      const before = write({ agentPermissions: ASK });
      const marker = memoryMarker();
      const save = vi.fn();
      chmodSync(dir, 0o555);
      try {
        expect(migrateAgentPermissionDefaults(depsFor(newStore(), marker, { save }))).toBe('failed');
      } finally {
        chmodSync(dir, 0o755);
      }
      expect(save).not.toHaveBeenCalled();
      expect(readFileSync(file, 'utf8')).toBe(before);
      expect(backups()).toEqual([]);
      expect(marker.value).toBeNull();
      expect(logs).toEqual([{ level: 'warn', message: expect.stringContaining('did not complete') }]);
    });

    it('the marker cannot be read: nothing is converted (whether it ran before is not known)', () => {
      const before = write({ agentPermissions: ASK });
      const marker = memoryMarker();
      marker.get = () => {
        throw new Error('database is locked');
      };
      const readStored = vi.fn();
      expect(migrateAgentPermissionDefaults(depsFor(newStore(), marker, { readStored }))).toBe('failed');
      expect(readStored).not.toHaveBeenCalled();
      expect(readFileSync(file, 'utf8')).toBe(before);
      expect(backups()).toEqual([]);
    });
  });
});

function dbUsable(): boolean {
  try {
    new Database(':memory:').close();
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!dbUsable())('the marker in agent_cockpit_model_meta', () => {
  const open = (): Database.Database => {
    const db = new Database(':memory:');
    runMigrations(db);
    return db;
  };

  it('is one row of the model bookkeeping, absent until the conversion ran, and a throw inside the transaction undoes it', () => {
    const db = open();
    const marker = autoDefaultMarkerOn(db);
    expect(marker.get()).toBeNull();
    expect(() =>
      marker.atomically(() => {
        marker.set('half done');
        expect(marker.get()).toBe('half done');
        throw new Error('the write failed');
      }),
    ).toThrow('the write failed');
    expect(marker.get()).toBeNull();
    expect(marker.atomically(() => (marker.set('done'), 7))).toBe(7);
    expect(getModelMetaOn(db, MODEL_META_KEYS.agentPermissionsAutoDefault)).toBe('done');
    expect(MODEL_META_KEYS.agentPermissionsAutoDefault).toBe('agent_permissions_auto_default_v1');
    db.close();
  });

  it('over the real table: converts once, records it, and a failed write leaves no row', () => {
    const before = write({ agentPermissions: ASK });
    const db = open();
    const failing = depsFor(newStore(), autoDefaultMarkerOn(db), {
      save: () => {
        throw new Error('disk full');
      },
    });
    expect(migrateAgentPermissionDefaults(failing)).toBe('failed');
    expect(getModelMetaOn(db, MODEL_META_KEYS.agentPermissionsAutoDefault)).toBeNull();
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(migrateAgentPermissionDefaults(depsFor(newStore(), autoDefaultMarkerOn(db)))).toBe('converted');
    expect(JSON.parse(getModelMetaOn(db, MODEL_META_KEYS.agentPermissionsAutoDefault)!)).toMatchObject({ outcome: 'converted', converted: ['claude', 'codex', 'agy'] });
    newStore().save({ agentPermissions: ASK_PERMISSIONS });
    expect(migrateAgentPermissionDefaults(depsFor(newStore(), autoDefaultMarkerOn(db)))).toBe('done-before');
    expect(onDisk().agentPermissions).toEqual(ASK);
    db.close();
  });
});

describe('startup wiring (electron/main/index.ts)', () => {
  it('runs the conversion once the settings are loaded and the store is open, before any IPC is registered', () => {
    const source = readFileSync(join(__dirname, '..', 'index.ts'), 'utf8');
    const at = (text: string): number => {
      const i = source.indexOf(text);
      expect(i, text).toBeGreaterThan(-1);
      return i;
    };
    const run = at('migrateAgentPermissionDefaults({');
    expect(at('\n  loadSettings();')).toBeLessThan(run);
    expect(at('openStoreWithRetry(getDb')).toBeLessThan(run);
    expect(run).toBeLessThan(at('registerIpc('));
    expect(source).toContain('marker: autoDefaultMarkerOn(getDb())');
    expect(source).toContain('config: { path: configPath, readStored: readStoredSettings, save: saveSettings }');
  });
});
