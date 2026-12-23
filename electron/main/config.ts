/**
 * App configuration file. Persists AppSettings to `userData/config.json` as
 * human-readable JSON (the inspectable config file), with defaults + validation
 * on read. Writes are atomic (a per-write temp file + rename).
 *
 * The file is the shared truth, not this process's copy of it
 * (docs/ARCHITECTURE.md "Settings persistence"):
 * - a save sets the keys its patch names on a FRESH read of the file, so a
 *   process holding an older copy cannot write back keys it never changed
 *   (another app process on the same profile once reverted the terminal backend
 *   this way). The merge is shallow and the result is normalized before it is
 *   written: a key this build does not know is dropped, an invalid value is
 *   replaced by its default, and an object-valued key the patch names is
 *   replaced whole, not merged;
 * - `loadSettings` re-reads the file when it changed on disk (a `stat` per call),
 *   so a running app sees another writer's change, and tells its listeners;
 * - the terminal backend in force is the one this process started with or
 *   switched to itself: a backend another writer put in the file is logged and
 *   used from the next launch, because a live switch goes through the switch
 *   flow (it ends the other backend's terminals) and a file edit does not;
 * - a file that cannot be parsed is never overwritten silently: the next save
 *   copies it aside (`config.json.unreadable-<time>.bak`) and says so in the log.
 */
import { app, shell } from 'electron';
import { copyFileSync, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { normalizeSettings, type AppSettings } from '@shared/settings';
import { logger } from './logger';

type ConfigSource = 'fresh' | 'existing';

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Resolve configuration at the one boundary that knows both the host platform
 * and whether a config file predates the Cockpit-mux default. Shared settings
 * normalization deliberately stays platform-neutral.
 *
 * Persisted-data rule for `terminalBackend` (docs/DESIGN.md "Terminal backend
 * default"): an explicit saved value of any kind is kept (except Cockpit mux on
 * Windows, which is not a target there); Cockpit mux is the default where the
 * choice is implicit on a fresh profile. An established profile whose file names
 * no backend keeps the legacy control-mode default: its terminals may be live
 * tmux sessions, and resolving it to Cockpit mux would move them under another
 * backend without the switch confirm. Every save since the key was added writes
 * it, so only a pre-May-2026 file or a profile that never saved lacks it.
 */
export function normalizeConfigSettings(
  input: unknown,
  source: ConfigSource,
  platform: NodeJS.Platform = process.platform,
): AppSettings {
  const raw = asRecord(input);
  if (platform === 'win32') {
    // wterm/libghostty and cockpit-mux are not Windows targets. Preserve every
    // non-mux explicit selection, but never let a synced mux preference route
    // a Windows client into the unsupported launcher.
    return normalizeSettings(
      {
        ...raw,
        ...(raw.terminalBackend === 'cockpit-mux' ? { terminalBackend: 'control-mode' } : {}),
      },
      { defaultTerminalBackend: 'control-mode' },
    );
  }

  if (source === 'fresh') {
    // Preserve WTerm as the fresh-install default without coupling the two
    // independently selectable settings. An explicit fresh config value wins.
    return normalizeSettings(
      { terminalRenderer: 'wterm', ...raw },
      { defaultTerminalBackend: 'cockpit-mux' },
    );
  }

  // Existing installations stay on their resolved backend. Never ask them to
  // migrate: an explicit choice remains intact, and the legacy implicit
  // default remains control-mode.
  return normalizeSettings(raw, { defaultTerminalBackend: 'control-mode' });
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
  platform?: NodeJS.Platform;
}

type FileRead =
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

  private get platform(): NodeJS.Platform {
    return this.opts.platform ?? process.platform;
  }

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

  private write(settings: AppSettings): void {
    const path = this.opts.path();
    // A temp name of its own: two writers never share one half-written temp file.
    const tmp = `${path}.${process.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n', 'utf8');
      renameSync(tmp, path);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
  }

  /** The first read: fresh or established profile, and the defaults a fresh one records. */
  private resolveInitial(): AppSettings {
    // No file location at all (no Electron app): the established-profile defaults, nothing written.
    if (this.location() === null) return normalizeConfigSettings({}, 'existing', this.platform);
    const read = this.read();
    if (read.kind === 'ok') {
      this.seen = this.fingerprint();
      return normalizeConfigSettings(read.raw, 'existing', this.platform);
    }
    if (read.kind === 'unreadable') {
      // Conservatively an established profile, so a damaged file does not flip a user from the former tmux
      // default to a new backend. The file is kept: the next save copies it aside before writing.
      logger.warn(
        `settings file ${this.opts.path()} cannot be read (${read.reason}); using defaults, and the next save keeps a copy of it`,
        'settings',
      );
      this.seen = this.fingerprint();
      return normalizeConfigSettings({}, 'existing', this.platform);
    }
    // Older releases did not write config.json until the user changed a
    // preference. The app database is durable evidence that this is an
    // established profile, so missing settings there must keep the legacy
    // control-mode default instead of opting the user into Cockpit mux.
    const profile = this.opts.profileDir();
    const source: ConfigSource = profile && existsSync(join(profile, 'store.db')) ? 'existing' : 'fresh';
    const settings = normalizeConfigSettings({}, source, this.platform);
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
    const fromDisk = normalizeConfigSettings(read.raw, 'existing', this.platform);
    if (fromDisk.terminalBackend !== previous.terminalBackend) {
      logger.warn(
        `settings file names terminal backend ${fromDisk.terminalBackend}, written outside this app; ` +
          `this run keeps ${previous.terminalBackend} (switch it in Preferences, or restart to use the file's)`,
        'settings',
      );
    }
    const next: AppSettings = { ...fromDisk, terminalBackend: previous.terminalBackend };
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
    const written = normalizeConfigSettings({ ...base, ...patch }, 'existing', this.platform);
    this.write(written);
    this.seen = this.fingerprint();
    // The backend in force changes only when the patch names it (see the module comment).
    const next: AppSettings =
      'terminalBackend' in patch ? written : { ...written, terminalBackend: current.terminalBackend };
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
