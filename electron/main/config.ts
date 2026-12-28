/**
 * App configuration file. Persists AppSettings to `userData/config.json` as
 * human-readable JSON (the inspectable config file), with defaults + validation
 * on read. Writes are atomic (a per-write temp file + rename).
 *
 * The file is the shared truth, not this process's copy of it
 * (docs/ARCHITECTURE.md "Settings persistence"):
 * - a save sets the keys its patch names on a FRESH read of the file, so a
 *   process holding an older copy cannot write back keys it never changed
 *   (another app process on the same profile once reverted a setting this way).
 *   The merge is shallow and the result is normalized before it is written: a
 *   key this build does not know is dropped, an invalid value is replaced by its
 *   default, and an object-valued key the patch names is replaced whole, not
 *   merged;
 * - `loadSettings` re-reads the file when it changed on disk (a `stat` per call),
 *   so a running app sees another writer's change, and tells its listeners;
 * - a file that cannot be parsed is never overwritten silently: the next save
 *   copies it aside (`config.json.unreadable-<time>.bak`) and says so in the log.
 *
 * Cockpit mux is the only terminal backend (docs/DESIGN.md "Terminal backend
 * default"): whatever the file names, `terminalBackend` is `cockpit-mux` in force
 * and every save writes that constant, kept only so an older build that opens the
 * profile reads it. Nothing is written at startup for it.
 */
import { app, shell } from 'electron';
import { copyFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { writeFileAtomicSync } from './atomicWrite';
import { dirname, join } from 'node:path';
import { normalizeSettings, type AppSettings } from '@shared/settings';
import { DEFAULT_AGENT_PERMISSIONS } from '@shared/agent/permissions';
import { logger } from './logger';

type ConfigSource = 'fresh' | 'existing';

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Resolve configuration at the one boundary that knows whether a config file
 * predates the current defaults.
 *
 * Persisted-data rules (docs/DESIGN.md "Terminal backend default"), all in the
 * shared normalizer except the renderer default:
 * - `terminalBackend`: any stored value, an absent key and an unreadable file all
 *   resolve to Cockpit mux. No migration and no prompt.
 * - the renderer: a fresh profile defaults an omitted renderer to wterm; an
 *   established one keeps the shared default. An explicit value always wins.
 * - `devEnv.mode`: `systemd-scope` or no value is the cap; any other string (an
 *   older build's uncapped value included) is `none`, and is written so.
 * - a key this build does not know (the settings of the removed backends
 *   included) has no effect and is not written again, so the next save drops it;
 *   an older build then reads its own default.
 * - `agentPermissions` (docs/DESIGN.md "Agent permission defaults (persisted
 *   data)"): a stored value is kept exactly; a value that is not stored (the key,
 *   a harness, a field), one this build cannot read and a file that cannot be
 *   read at all are Ask, by the shared normalizer. The shipped default (Auto) is
 *   in force only where it is WRITTEN: here, into a fresh profile's first file,
 *   and by the one-time conversion (agent/permissionDefaultsMigration.ts). So an
 *   older build's save that drops the key leaves Ask, never Auto.
 */
export function normalizeConfigSettings(input: unknown, source: ConfigSource): AppSettings {
  const raw = asRecord(input);
  return normalizeSettings(
    source === 'fresh' ? { terminalRenderer: 'wterm', agentPermissions: DEFAULT_AGENT_PERMISSIONS, ...raw } : raw,
  );
}

/** Why the in-force settings changed: this process saved them, or another writer changed the file. */
export interface SettingsChange {
  previous: AppSettings;
  origin: 'save' | 'external';
}

type SettingsListener = (settings: AppSettings, change: SettingsChange) => void;

export interface ConfigStoreOptions {
  /** The settings file. */
  path: () => string;
  /** The profile directory, to tell an established profile (it has `store.db`) from a fresh one. */
  profileDir: () => string | undefined;
}

/** One read of the settings file as it is stored: its object, or why there is none. */
export type FileRead =
  | { kind: 'ok'; raw: Record<string, unknown> }
  | { kind: 'missing' }
  | { kind: 'unreadable'; reason: string };

const sameSettings = (a: AppSettings, b: AppSettings): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * One process's view of the settings file. The app uses a single instance (the module functions below); tests
 * build two over one file to stand for two app processes on one profile.
 */
export class ConfigStore {
  private cache: AppSettings | null = null;
  /** Identity of the file the cache reflects (`ino:size:mtime`), or null when there was none. */
  private seen: string | null = null;
  private readonly listeners = new Set<SettingsListener>();

  constructor(private readonly opts: ConfigStoreOptions) {}

  /** Call `listener` with the settings each time those in force change (a save, or another writer's change). */
  onChange(listener: SettingsListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(settings: AppSettings, change: SettingsChange): void {
    for (const listener of this.listeners) {
      try {
        listener(settings, change);
      } catch {
        // The settings are in force: a listener's failure is not the change's.
      }
    }
  }

  /** The file's path, or null when there is none to resolve (no Electron app, as under unit tests). */
  private location(): string | null {
    try {
      return this.opts.path();
    } catch {
      return null;
    }
  }

  private fingerprint(): string | null {
    const path = this.location();
    if (path === null) return null;
    try {
      const st = statSync(path);
      return `${st.ino}:${st.size}:${st.mtimeMs}`;
    } catch {
      return null;
    }
  }

  private read(): FileRead {
    const path = this.location();
    if (path === null) return { kind: 'missing' };
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      return code === 'ENOENT' ? { kind: 'missing' } : { kind: 'unreadable', reason: String(error) };
    }
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { kind: 'unreadable', reason: 'not a JSON object' };
      }
      return { kind: 'ok', raw: parsed as Record<string, unknown> };
    } catch (error) {
      return { kind: 'unreadable', reason: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * A fresh read of the file AS STORED, not normalized: which keys it holds, and their values as written. For the
   * one-time conversions, which must tell a stored value from one that only reads as the same.
   */
  readStored(): FileRead {
    return this.read();
  }

  private write(settings: AppSettings): void {
    const path = this.opts.path();
    writeFileAtomicSync(path, JSON.stringify(settings, null, 2) + '\n');
  }

  /** The first read: fresh or established profile, and the defaults a fresh one records. */
  private resolveInitial(): AppSettings {
    // No file location at all (no Electron app): the established-profile defaults, nothing written.
    if (this.location() === null) return normalizeConfigSettings({}, 'existing');
    const read = this.read();
    if (read.kind === 'ok') {
      this.seen = this.fingerprint();
      return normalizeConfigSettings(read.raw, 'existing');
    }
    if (read.kind === 'unreadable') {
      // Conservatively an established profile, so a damaged file does not change the renderer default.
      // The file is kept: the next save copies it aside before writing.
      logger.warn(
        `settings file ${this.opts.path()} cannot be read (${read.reason}); using defaults, and the next save keeps a copy of it`,
        'settings',
      );
      this.seen = this.fingerprint();
      // Nothing of the file is known, so nothing reads as stored: the agent permission defaults are Ask (never the
      // shipped Auto: a profile that stored Ask must not start sessions looser because its file was damaged).
      return normalizeConfigSettings({}, 'existing');
    }
    // Older releases did not write config.json until the user changed a
    // preference. The app database is durable evidence that this is an
    // established profile, which keeps the shared renderer default instead of
    // the fresh-install one.
    const profile = this.opts.profileDir();
    const source: ConfigSource = profile && existsSync(join(profile, 'store.db')) ? 'existing' : 'fresh';
    const settings = normalizeConfigSettings({}, source);
    // Record the resolved first-run defaults. Besides making them inspectable,
    // this keeps a newly initialized store.db from making the next launch look
    // like a legacy profile with no config.
    if (source === 'fresh') this.write(settings);
    this.seen = this.fingerprint();
    return settings;
  }

  /** The settings in force; re-reads the file first when it changed on disk since this process last saw it. */
  load(): AppSettings {
    if (!this.cache) {
      this.cache = this.resolveInitial();
      return this.cache;
    }
    const now = this.fingerprint();
    // Unchanged, or gone (a file deleted under a running app changes nothing in force).
    if (now === null || now === this.seen) return this.cache;
    this.seen = now;
    const read = this.read();
    if (read.kind !== 'ok') {
      if (read.kind === 'unreadable') {
        logger.warn(
          `settings file ${this.opts.path()} changed on disk and cannot be read (${read.reason}); keeping the settings in force`,
          'settings',
        );
      }
      return this.cache;
    }
    const previous = this.cache;
    const next = normalizeConfigSettings(read.raw, 'existing');
    if (!sameSettings(next, previous)) {
      this.cache = next;
      this.notify(next, { previous, origin: 'external' });
    }
    return this.cache;
  }

  /**
   * Apply `patch` and write the file. The patch's top-level keys are set on a fresh read of the file, then the whole
   * object is normalized: a key the patch does not name keeps what the file holds now when that value is valid
   * (an invalid one becomes its default), keys this build does not know are dropped, and an object-valued key the
   * patch names replaces the file's value whole. The new value is kept only once it is written: a failed write
   * throws and leaves the settings in force (and what `load` returns) as they were, so the renderer can say the
   * change was not saved and offer Retry.
   */
  save(patch: Partial<AppSettings>): AppSettings {
    const current = this.load();
    const read = this.read();
    let base: Record<string, unknown>;
    if (read.kind === 'ok') {
      base = read.raw;
    } else {
      if (read.kind === 'unreadable') this.keepUnreadable(read.reason);
      // Nothing usable on disk: what is in force is the best record of it.
      base = { ...current };
    }
    const next = normalizeConfigSettings({ ...base, ...patch }, 'existing');
    this.write(next);
    this.seen = this.fingerprint();
    this.cache = next;
    this.notify(next, { previous: current, origin: 'save' });
    return next;
  }

  /** Copy a file that cannot be parsed aside before it is replaced. Throws when the copy fails: no silent loss. */
  private keepUnreadable(reason: string): void {
    const path = this.opts.path();
    if (!existsSync(path)) return;
    const backup = `${path}.unreadable-${new Date().toISOString().replace(/[:.]/g, '-')}.bak`;
    copyFileSync(path, backup);
    logger.warn(`settings file ${path} cannot be read (${reason}); kept it as ${backup} and wrote a new one`, 'settings');
  }
}

/** The settings file (`userData/config.json`). It may not exist yet: an established profile has none until a change. */
export function configPath(): string {
  return join(app.getPath('userData'), 'config.json');
}

const store = new ConfigStore({ path: configPath, profileDir: () => app?.getPath?.('userData') });

/**
 * Call `listener` with the settings each time those in force change: a save by this process (`origin: 'save'`)
 * or a change another writer made to the file (`origin: 'external'`). Returns the unsubscribe.
 */
export function onSettingsSaved(listener: SettingsListener): () => void {
  return store.onChange(listener);
}

export function loadSettings(): AppSettings {
  return store.load();
}

/** See {@link ConfigStore.readStored}. */
export function readStoredSettings(): FileRead {
  return store.readStored();
}

/** See {@link ConfigStore.save}. */
export function saveSettings(patch: Partial<AppSettings>): AppSettings {
  return store.save(patch);
}

/** What `revealSettingsFile` needs from Electron's `shell`. */
export interface FileManager {
  showItemInFolder(path: string): void;
  openPath(path: string): Promise<string>;
}

/**
 * Show the settings file in the system file manager. An established profile has no file until its first change,
 * so then its folder is opened instead. Rejects with the file manager's reason when the folder cannot be opened.
 */
export async function revealSettingsFile(path: string = configPath(), fileManager: FileManager = shell): Promise<void> {
  if (existsSync(path)) {
    fileManager.showItemInFolder(path);
    return;
  }
  const reason = await fileManager.openPath(dirname(path));
  if (reason) throw new Error(`could not open ${dirname(path)}: ${reason}`);
}
