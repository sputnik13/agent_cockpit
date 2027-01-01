import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type Database from 'better-sqlite3';
import {
  LAUNCH_PROFILE_KEY,
  LAUNCH_PROFILE_GENERATION,
  type LaunchProfileConfiguration,
  type LaunchProfileDefinition,
  type LaunchProfileEntry,
  type LaunchProfileRegistry,
} from '@shared/agent/launchProfiles';
import { deleteModelMetaOn, getModelMetaOn, MODEL_META_KEYS, setModelMetaJsonOn } from './modelMeta';

type DB = Database.Database;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid launch profile configuration');
  return value as Record<string, unknown>;
}

function profileKey(value: unknown): string {
  if (typeof value !== 'string' || !LAUNCH_PROFILE_KEY.test(value)) throw new Error('Invalid launch profile key');
  return value;
}

function parseDefinition(value: unknown): LaunchProfileDefinition {
  const { key, label, location } = object(value);
  if (typeof label !== 'string' || !label.trim() || label.length > 100 || /\p{Cc}/u.test(label)) {
    throw new Error('Invalid launch profile label');
  }
  if (location === undefined) return { key: profileKey(key), label };
  if (
    typeof location !== 'string' || location.length > 4096 || /\p{Cc}/u.test(location) ||
    !(location.startsWith('/') || location.startsWith('~/')) ||
    location.replace(/^~?\//u, '').split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    throw new Error('Launch profile location must be a clean absolute or home-relative host path');
  }
  return { key: profileKey(key), label, location };
}

function parseConfiguration(value: unknown): LaunchProfileConfiguration {
  const { profiles, defaultKey } = object(value);
  if (!Array.isArray(profiles) || profiles.length > 50) throw new Error('Invalid launch profile list');
  const definitions = Array.from(profiles, parseDefinition);
  const keys = new Set(definitions.map(({ key }) => key.toLowerCase()));
  if (keys.size !== definitions.length) throw new Error('Launch profile keys must be unique');
  const selected = defaultKey === null ? null : profileKey(defaultKey);
  if (selected !== null && !definitions.some(({ key }) => key === selected)) {
    throw new Error('The default launch profile must be in the configured list');
  }
  return { profiles: definitions, defaultKey: selected };
}

export function readLaunchProfilesOn(db: DB): LaunchProfileRegistry {
  const raw = getModelMetaOn(db, MODEL_META_KEYS.agentLaunchProfiles);
  if (raw === null) return { profiles: [], defaultKey: null };
  const stored = object(JSON.parse(raw) as unknown);
  const { profiles, defaultKey } = parseConfiguration(stored);
  const entries = profiles.map((profile, index): LaunchProfileEntry => {
    const { generation } = object((stored.profiles as unknown[])[index]);
    if (typeof generation !== 'string' || !LAUNCH_PROFILE_GENERATION.test(generation)) throw new Error('Invalid launch profile generation');
    return { ...profile, generation };
  });
  return { profiles: entries, defaultKey };
}

export function writeLaunchProfilesOn(db: DB, input: unknown): LaunchProfileRegistry {
  const { profiles, defaultKey } = parseConfiguration(input);
  const { expected } = object(input);
  return db.transaction(() => {
    const before = readLaunchProfilesOn(db);
    if (expected !== undefined && !isDeepStrictEqual(expected, before)) {
      throw new Error('Launch profiles changed in another window. Reload before saving.');
    }
    const previous = new Map(before.profiles.map((entry) => [entry.key, entry]));
    const registry = {
      defaultKey,
      profiles: profiles.map((profile) => {
        const prior = previous.get(profile.key);
        const generation = prior && prior.location === profile.location ? prior.generation : randomUUID();
        return { ...profile, generation };
      }),
    };
    setModelMetaJsonOn(db, MODEL_META_KEYS.agentLaunchProfiles, registry);
    return registry;
  })();
}

function projectSettingKey(projectId: string): string {
  return `agent.launch-profile.project:${projectId}`;
}

export function readProjectLaunchProfileOn(db: DB, projectId: string): string | null {
  const raw = getModelMetaOn(db, projectSettingKey(projectId));
  return raw === null ? null : profileKey(JSON.parse(raw) as unknown);
}

export function writeProjectLaunchProfileOn(db: DB, projectId: string, key: unknown, expected?: unknown, generation?: unknown): void {
  const selected = key === null ? null : profileKey(key);
  db.transaction(() => {
    if (expected !== undefined && readProjectLaunchProfileOn(db, projectId) !== expected) {
      throw new Error('The project profile changed in another window. Reload before saving.');
    }
    if (selected === null) {
      deleteModelMetaOn(db, projectSettingKey(projectId));
      return;
    }
    const entry = findProfile(readLaunchProfilesOn(db), selected);
    if (generation !== undefined && entry.generation !== generation) {
      throw new Error('The selected profile home changed. Reload before saving.');
    }
    setModelMetaJsonOn(db, projectSettingKey(projectId), selected);
  })();
}

function findProfile(registry: LaunchProfileRegistry, key: string): LaunchProfileEntry {
  const entry = registry.profiles.find((profile) => profile.key === key);
  if (!entry) throw new Error(`Launch profile "${key}" is no longer configured`);
  return entry;
}

/** An unavailable explicit or project selection never falls through to another account. */
export function resolveLaunchProfileOn(db: DB, projectId: string, override?: unknown): LaunchProfileEntry | null {
  const registry = readLaunchProfilesOn(db);
  const key = override === undefined ? readProjectLaunchProfileOn(db, projectId) ?? registry.defaultKey : profileKey(override);
  return key === null ? null : findProfile(registry, key);
}
