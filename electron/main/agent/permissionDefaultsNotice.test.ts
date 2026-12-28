/**
 * The one-time notice of the converted permission defaults (./permissionDefaultsNotice.ts; docs/DESIGN.md "Agent
 * permission defaults (persisted data)"): due only after a conversion that changed something, handed out in one run
 * of the app, never when its marker cannot be written, and never throwing. The last block runs the real conversion
 * over a real settings file and the real `agent_cockpit_model_meta` table, as an upgraded profile's first start does.
 */
import Database from 'better-sqlite3';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent' }, shell: {} }));

import { ASK_PERMISSIONS, DEFAULT_AGENT_PERMISSIONS } from '@shared/agent/permissions';
import { ConfigStore } from '../config';
import { runMigrations } from '../store/sqlite';
import { getModelMetaOn, MODEL_META_KEYS, setModelMetaOn } from '../store/modelMeta';
import { autoDefaultMarkerOn, migrateAgentPermissionDefaults } from './permissionDefaultsMigration';
import { convertedOf, createPermissionDefaultsNotice, type DefaultsNoticeDeps } from './permissionDefaultsNotice';

const BACKUP = 'config.json.pre-auto-default.bak';
const CONVERTED = JSON.stringify({ at: '2026-12-25T10:00:00.000Z', outcome: 'converted', converted: ['claude', 'codex', 'agy'], backup: BACKUP });

let logs: Array<{ level: string; message: string }>;
beforeEach(() => {
  logs = [];
});

/** The two markers as a profile's database holds them, in memory. */
function rig(conversion: string | null, over: Partial<DefaultsNoticeDeps> = {}) {
  const state = { shown: null as string | null, sets: 0 };
  const deps: DefaultsNoticeDeps = {
    conversion: () => conversion,
    shown: {
      get: () => state.shown,
      set: (value) => {
        state.sets += 1;
        state.shown = value;
      },
    },
    folder: () => '/profile/dir',
    log: (level, message) => logs.push({ level, message }),
    now: () => new Date('2026-12-26T09:00:00.000Z'),
    ...over,
  };
  return { state, deps, notice: createPermissionDefaultsNotice(deps) };
}

describe("what the conversion's marker says was converted", () => {
  it('reads the harnesses and the backup name of a conversion that changed something', () => {
    expect(convertedOf(CONVERTED)).toEqual({ converted: ['claude', 'codex', 'agy'], backup: BACKUP });
    expect(convertedOf(JSON.stringify({ outcome: 'converted', converted: ['agy'], backup: 'config.json.pre-auto-default-2.bak' }))).toEqual({
      converted: ['agy'],
      backup: 'config.json.pre-auto-default-2.bak',
    });
  });

  it.each([
    ['no marker (the conversion has not run)', null],
    ['nothing to convert (a fresh profile, or other stored choices)', JSON.stringify({ at: 'x', outcome: 'nothing-to-convert' })],
    ['a settings file that could not be read', JSON.stringify({ at: 'x', outcome: 'unreadable' })],
    ['another outcome that names harnesses all the same', JSON.stringify({ outcome: 'nothing-to-convert', converted: ['claude'] })],
    ['a marker with no outcome', JSON.stringify({ converted: ['claude'] })],
    ['a conversion that names no harness', JSON.stringify({ outcome: 'converted', converted: [] })],
    ['a conversion that names only harnesses this build does not know', JSON.stringify({ outcome: 'converted', converted: ['other'] })],
    ['a marker that is not JSON', 'half done'],
    ['a marker of another shape', JSON.stringify(['converted'])],
    ['a marker with no list', JSON.stringify({ outcome: 'converted', converted: 'claude' })],
  ])('is nothing for %s', (_name, marker) => {
    expect(convertedOf(marker)).toBeNull();
  });

  it('keeps only the harnesses this build knows, in its own order, and a backup only when it is a plain file name', () => {
    expect(convertedOf(JSON.stringify({ outcome: 'converted', converted: ['agy', 'other', 'claude'], backup: '/Users/someone/config.json.bak' }))).toEqual({
      converted: ['claude', 'agy'],
      backup: null,
    });
    expect(convertedOf(JSON.stringify({ outcome: 'converted', converted: ['codex'], backup: 7 }))).toEqual({ converted: ['codex'], backup: null });
    expect(convertedOf(JSON.stringify({ outcome: 'converted', converted: ['codex'] }))).toEqual({ converted: ['codex'], backup: null });
  });
});

describe('the one-time notice of the converted permission defaults', () => {
  it('is due after a conversion that changed something: what was converted, the backup by name and the folder it is in', () => {
    const { notice, state } = rig(CONVERTED);
    expect(notice.take()).toEqual({ converted: ['claude', 'codex', 'agy'], backup: BACKUP, folder: '/profile/dir' });
    // Recorded as shown, once, with when.
    expect(JSON.parse(state.shown!)).toEqual({ at: '2026-12-26T09:00:00.000Z' });
    expect(state.sets).toBe(1);
    expect(logs).toEqual([]);
  });

  it.each([
    ['a fresh profile or one with nothing to convert', JSON.stringify({ at: 'x', outcome: 'nothing-to-convert' })],
    ['a settings file that could not be read', JSON.stringify({ at: 'x', outcome: 'unreadable' })],
    ['a conversion that has not run or did not complete', null],
  ])('is not due for %s, and writes nothing', (_name, marker) => {
    const { notice, state } = rig(marker);
    expect(notice.take()).toBeNull();
    expect(state.sets).toBe(0);
    expect(logs).toEqual([]);
  });

  it('is recorded as shown BEFORE it is handed out, stays for that run until dismissed, and is never due in a later run', () => {
    const order: string[] = [];
    const first = rig(CONVERTED);
    const set = first.deps.shown.set;
    first.deps.shown.set = (value) => {
      order.push('marked');
      set(value);
    };
    const taken = first.notice.take();
    order.push('handed out');
    expect(order).toEqual(['marked', 'handed out']);
    // The window reloads in the same run: still shown, and the marker is not written again.
    expect(first.notice.take()).toEqual(taken);
    expect(first.state.sets).toBe(1);
    first.notice.dismiss();
    expect(first.notice.take()).toBeNull();
    // A later run of the app: the marker is there, whether or not it was dismissed before.
    const later = rig(CONVERTED);
    later.state.shown = first.state.shown;
    expect(later.notice.take()).toBeNull();
    expect(later.state.sets).toBe(0);
  });

  it('a marker that cannot be written means no notice (it would come back at every start): its content is logged instead, with no path', () => {
    const { notice } = rig(CONVERTED, {
      shown: {
        get: () => null,
        set: () => {
          throw new Error('database is locked');
        },
      },
    });
    expect(notice.take()).toBeNull();
    // Decided once: the failing write is not tried again on every request of this run.
    expect(notice.take()).toBeNull();
    expect(logs).toHaveLength(1);
    expect(logs[0]!.level).toBe('warn');
    expect(logs[0]!.message).toContain('database is locked');
    expect(logs[0]!.message).toContain('claude, codex, agy');
    expect(logs[0]!.message).toContain(BACKUP);
    expect(logs[0]!.message).toContain('Preferences');
    expect(logs[0]!.message).not.toContain('/profile/dir');
  });

  it.each([
    ['its own marker', { shown: { get: () => { throw new Error('no such table'); }, set: () => undefined } }],
    ["the conversion's marker", { conversion: () => { throw new Error('no such table'); } }],
    ['the folder', { folder: () => { throw new Error('no profile'); } }],
  ] as Array<[string, Partial<DefaultsNoticeDeps>]>)('never throws when %s cannot be read: no notice, a WARN, and nothing marked', (_name, over) => {
    const { notice, state } = rig(CONVERTED, over);
    expect(() => notice.take()).not.toThrow();
    expect(notice.take()).toBeNull();
    expect(state.sets).toBe(0);
    expect(logs).toEqual([{ level: 'warn', message: expect.stringContaining('was not read') }]);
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

describe.skipIf(!dbUsable())('an upgraded profile, over the real conversion and the real agent_cockpit_model_meta table', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cockpit-auto-notice-'));
    file = join(dir, 'config.json');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const open = (): Database.Database => {
    const db = new Database(':memory:');
    runMigrations(db);
    return db;
  };
  /** What `electron/main/ipc/index.ts` wires, over this profile. */
  const noticeOn = (db: Database.Database) =>
    createPermissionDefaultsNotice({
      conversion: () => getModelMetaOn(db, MODEL_META_KEYS.agentPermissionsAutoDefault),
      shown: {
        get: () => getModelMetaOn(db, MODEL_META_KEYS.agentPermissionsAutoDefaultNotice),
        set: (value) => setModelMetaOn(db, MODEL_META_KEYS.agentPermissionsAutoDefaultNotice, value),
      },
      folder: () => dirname(file),
      log: (level, message) => logs.push({ level, message }),
    });
  const convert = (db: Database.Database, settings: unknown): string => {
    writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
    // An established profile.
    writeFileSync(join(dir, 'store.db'), 'profile');
    const store = new ConfigStore({ path: () => file, profileDir: () => dir });
    return migrateAgentPermissionDefaults({
      marker: autoDefaultMarkerOn(db),
      config: { path: () => file, readStored: () => store.readStored(), save: (patch) => store.save(patch) },
      log: () => undefined,
    });
  };

  it('a profile that stored Ask for one harness is told once: that harness, the backup that exists beside the file, and nothing in config.json', () => {
    const db = open();
    const stored = { claude: { permissionMode: 'plan' }, codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write' }, agy: { agyLevel: 'accept-edits' } };
    expect(convert(db, { fontSize: 15, agentPermissions: stored })).toBe('converted');
    const taken = noticeOn(db).take();
    expect(taken).toEqual({ converted: ['codex'], backup: BACKUP, folder: dir });
    // The backup it names is the file as it was.
    expect((JSON.parse(readFileSync(join(taken!.folder, taken!.backup!), 'utf8')) as { agentPermissions: unknown }).agentPermissions).toEqual(stored);
    // Its marker is a row of the model bookkeeping, never a settings key.
    expect(MODEL_META_KEYS.agentPermissionsAutoDefaultNotice).toBe('agent_permissions_auto_default_notice_v1');
    expect(getModelMetaOn(db, MODEL_META_KEYS.agentPermissionsAutoDefaultNotice)).not.toBeNull();
    expect(readFileSync(file, 'utf8')).not.toMatch(/notice|auto_default/i);
    // The next start of the app (a new notice over the same database): not due, and the conversion's marker is untouched.
    expect(noticeOn(db).take()).toBeNull();
    expect(JSON.parse(getModelMetaOn(db, MODEL_META_KEYS.agentPermissionsAutoDefault)!)).toMatchObject({ outcome: 'converted', converted: ['codex'] });
    expect(logs).toEqual([]);
    db.close();
  });

  it.each([
    ["a fresh profile's file, which already records Auto", { agentPermissions: JSON.parse(JSON.stringify(DEFAULT_AGENT_PERMISSIONS)) as unknown }],
    ['a profile that stores other choices', { agentPermissions: { claude: { permissionMode: 'plan' }, codex: { approvalPolicy: 'on-request', sandbox: 'read-only' }, agy: { agyLevel: 'plan' } } }],
    ['a profile that stores no permission defaults', { fontSize: 15 }],
  ])('%s converts nothing and is told nothing, at this start and at every later one', (_name, settings) => {
    const db = open();
    expect(convert(db, settings)).toBe('nothing-to-convert');
    expect(noticeOn(db).take()).toBeNull();
    expect(noticeOn(db).take()).toBeNull();
    expect(getModelMetaOn(db, MODEL_META_KEYS.agentPermissionsAutoDefaultNotice)).toBeNull();
    db.close();
  });

  it('a profile converted by an earlier build that had no notice is told at its first start with this one', () => {
    const db = open();
    expect(convert(db, { agentPermissions: JSON.parse(JSON.stringify(ASK_PERMISSIONS)) as unknown })).toBe('converted');
    // Starts of the earlier build: the conversion is done, and nothing read or wrote the notice's marker.
    expect(convert(db, JSON.parse(readFileSync(file, 'utf8')) as unknown)).toBe('done-before');
    expect(noticeOn(db).take()).toMatchObject({ converted: ['claude', 'codex', 'agy'], backup: BACKUP });
    expect(noticeOn(db).take()).toBeNull();
    db.close();
  });
});

describe('wiring (electron/main/ipc/index.ts)', () => {
  it('main builds the notice over the two model bookkeeping rows and the settings folder, and reads nothing until a window asks', () => {
    const ipc = readFileSync(join(__dirname, '..', 'ipc', 'index.ts'), 'utf8');
    const wired = ipc.slice(ipc.indexOf('defaultsNotice: createPermissionDefaultsNotice({'));
    expect(wired.startsWith('defaultsNotice: createPermissionDefaultsNotice({')).toBe(true);
    const block = wired.slice(0, wired.indexOf('}),'));
    expect(block).toContain('MODEL_META_KEYS.agentPermissionsAutoDefault)');
    expect(block).toContain('getModelMetaOn(getDb(), MODEL_META_KEYS.agentPermissionsAutoDefaultNotice)');
    expect(block).toContain('setModelMetaOn(getDb(), MODEL_META_KEYS.agentPermissionsAutoDefaultNotice, value)');
    expect(block).toContain('folder: () => dirname(configPath())');
    // Startup (electron/main/index.ts) never asks for it: only the window's own request does.
    const startup = readFileSync(join(__dirname, '..', 'index.ts'), 'utf8');
    expect(startup).not.toMatch(/defaultsNotice|permissionDefaultsNotice/);
    const handlers = readFileSync(join(__dirname, 'ipc.ts'), 'utf8');
    expect(handlers).toContain('ipcMain.handle(Channels.agentPermissionDefaultsNotice, () => ({ notice: deps.defaultsNotice?.take() ?? null }));');
  });
});
