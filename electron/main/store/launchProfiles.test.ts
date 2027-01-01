import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent' } }));

import {
  readLaunchProfilesOn,
  resolveLaunchProfileOn,
  writeLaunchProfilesOn,
  writeProjectLaunchProfileOn,
} from './launchProfiles';
import { addProjectOn, listProjectsOn, removeProjectOn } from './projects';
import { runMigrations } from './sqlite';

const engineering = { key: 'ENGINEERING', label: 'Engineering' };
const content = { key: 'CONTENT', label: 'Content', location: '~/other/content' };
const config = { profiles: [engineering, content], defaultKey: engineering.key };

describe('launch profile settings', () => {
  it('preserves a newer app or project setting when a stale editor saves', () => {
    const db = new Database(':memory:');
    try {
      runMigrations(db);
      const saved = writeLaunchProfilesOn(db, config);
      writeLaunchProfilesOn(db, { ...config, defaultKey: content.key, expected: saved });
      expect(() => writeLaunchProfilesOn(db, { ...config, expected: saved })).toThrow(/changed in another window/u);
      expect(readLaunchProfilesOn(db).defaultKey).toBe(content.key);
      writeProjectLaunchProfileOn(db, 'p1', engineering.key, null);
      expect(() => writeProjectLaunchProfileOn(db, 'p1', null, null)).toThrow(/changed in another window/u);
      expect(resolveLaunchProfileOn(db, 'p1')?.key).toBe(engineering.key);
      writeLaunchProfilesOn(db, { ...config, profiles: [engineering, { ...content, location: '~/moved-content' }] });
      expect(() => writeProjectLaunchProfileOn(db, 'p1', content.key, engineering.key, saved.profiles[1].generation)).toThrow(/profile home changed/u);
      expect(resolveLaunchProfileOn(db, 'p1')?.key).toBe(engineering.key);
    } finally {
      db.close();
    }
  });

  it('derives no profile for a populated existing store and applies window, project, then app selection', () => {
    const db = new Database(':memory:');
    try {
      runMigrations(db);
      const project = addProjectOn(db, { label: 'existing', connection: { kind: 'local', rootPath: '/existing' } });
      expect(resolveLaunchProfileOn(db, project.id)).toBeNull();
      writeLaunchProfilesOn(db, config);
      expect(resolveLaunchProfileOn(db, project.id)?.key).toBe('ENGINEERING');
      writeProjectLaunchProfileOn(db, project.id, 'CONTENT');
      expect(resolveLaunchProfileOn(db, project.id)?.key).toBe('CONTENT');
      expect(resolveLaunchProfileOn(db, project.id, 'ENGINEERING')?.key).toBe('ENGINEERING');
      expect(listProjectsOn(db)).toMatchObject([{ id: project.id }]);
      removeProjectOn(db, project.id);
      expect(resolveLaunchProfileOn(db, project.id)?.key).toBe('ENGINEERING');
    } finally {
      db.close();
    }
  });

  it('retains a generation for display edits and rejects stale or invalid selections', () => {
    const db = new Database(':memory:');
    try {
      runMigrations(db);
      const first = writeLaunchProfilesOn(db, config).profiles[0];
      const saved = writeLaunchProfilesOn(db, { ...config, profiles: [{ ...engineering, label: 'Code' }, content] });
      expect(saved.profiles[0].generation).toBe(first.generation);
      writeProjectLaunchProfileOn(db, 'project', content.key);
      expect(() => writeLaunchProfilesOn(db, { ...config, defaultKey: 'unknown' })).toThrow(/default/u);
      expect(() => writeLaunchProfilesOn(db, { ...config, profiles: [engineering, { ...content, location: '~/../content' }] })).toThrow(/location/u);
      expect(() => writeLaunchProfilesOn(db, { ...config, profiles: [engineering, { ...content, key: 'engineering' }] })).toThrow(/unique/u);
      const sparseProfiles = [engineering];
      sparseProfiles.length = 2;
      expect(() => writeLaunchProfilesOn(db, { ...config, profiles: sparseProfiles })).toThrow(/configuration/u);
      expect(readLaunchProfilesOn(db)).toEqual(saved);
      const oldContent = resolveLaunchProfileOn(db, 'project')!;
      const changed = writeLaunchProfilesOn(db, { ...config, profiles: [engineering, { ...content, location: '/srv/content' }] });
      expect(changed.profiles[1].generation).not.toBe(oldContent.generation);
      writeLaunchProfilesOn(db, { profiles: [engineering], defaultKey: engineering.key });
      expect(() => resolveLaunchProfileOn(db, 'project')).toThrow(/no longer configured/u);
      const restored = writeLaunchProfilesOn(db, config);
      expect(restored.profiles[1].generation).not.toBe(oldContent.generation);
      writeProjectLaunchProfileOn(db, 'project', null);
      expect(resolveLaunchProfileOn(db, 'project')?.key).toBe(engineering.key);
    } finally {
      db.close();
    }
  });

  it('keeps project and window choices available when the app default is unprofiled', () => {
    const db = new Database(':memory:');
    try {
      runMigrations(db);
      const saved = writeLaunchProfilesOn(db, config);
      writeProjectLaunchProfileOn(db, 'p1', 'CONTENT');
      const updated = writeLaunchProfilesOn(db, { ...config, defaultKey: null, expected: saved });
      expect(readLaunchProfilesOn(db)).toEqual({ ...saved, defaultKey: null });
      expect(updated.profiles).toEqual(saved.profiles);
      expect(resolveLaunchProfileOn(db, 'p2')).toBeNull();
      expect(resolveLaunchProfileOn(db, 'p1')?.key).toBe('CONTENT');
      expect(resolveLaunchProfileOn(db, 'p2', 'ENGINEERING')?.key).toBe('ENGINEERING');
    } finally {
      db.close();
    }
  });
});
