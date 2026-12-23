import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const electronState = vi.hoisted(() => ({ userDataPath: '' }));
vi.mock('electron', () => ({ app: { getPath: () => electronState.userDataPath }, shell: {} }));

import { normalizeConfigSettings } from './config';

let profilePath: string | null = null;

afterEach(() => {
  if (profilePath) rmSync(profilePath, { recursive: true, force: true });
  profilePath = null;
  electronState.userDataPath = '';
  vi.resetModules();
});

describe('normalizeConfigSettings — Cockpit-mux default promotion', () => {
  it('selects cockpit-mux only for fresh macOS/Linux configurations', () => {
    for (const platform of ['darwin', 'linux'] as NodeJS.Platform[]) {
      const settings = normalizeConfigSettings({}, 'fresh', platform);
      expect(settings.terminalBackend).toBe('cockpit-mux');
      expect(settings.terminalRenderer).toBe('wterm');
    }
  });

  it('keeps an explicit fresh renderer choice while defaulting an omitted one to wterm', () => {
    const settings = normalizeConfigSettings({ terminalRenderer: 'dom' }, 'fresh', 'darwin');
    expect(settings.terminalBackend).toBe('cockpit-mux');
    expect(settings.terminalRenderer).toBe('dom');
  });

  it('silently preserves an existing backend despite a legacy pending migration flag', () => {
    const settings = normalizeConfigSettings(
      { terminalBackend: 'session-per-tab', terminalBackendMigration: 'pending' },
      'existing',
      'darwin',
    );
    expect(settings.terminalBackend).toBe('session-per-tab');
    expect(settings).not.toHaveProperty('terminalBackendMigration');
  });

  it('keeps an existing implicit legacy default on control-mode without prompting', () => {
    const settings = normalizeConfigSettings(
      { terminalBackendMigration: 'pending' },
      'existing',
      'linux',
    );
    expect(settings.terminalBackend).toBe('control-mode');
    expect(settings).not.toHaveProperty('terminalBackendMigration');
  });

  it('keeps an established profile on control-mode when its legacy config file is absent', async () => {
    profilePath = mkdtempSync(join(tmpdir(), 'cockpit-existing-profile-'));
    writeFileSync(join(profilePath, 'store.db'), 'legacy profile marker');
    electronState.userDataPath = profilePath;
    vi.resetModules();

    const { loadSettings } = await import('./config');
    expect(loadSettings().terminalBackend).toBe('control-mode');
  });

  it('preserves stored settings in a populated profile when a later build loads it', async () => {
    profilePath = mkdtempSync(join(tmpdir(), 'cockpit-populated-profile-'));
    const config = {
      terminalBackend: 'control-mode',
      terminalRenderer: 'dom',
      fontSize: 17,
    };
    const configContents = `${JSON.stringify(config, null, 2)}\n`;
    writeFileSync(join(profilePath, 'config.json'), configContents);
    writeFileSync(join(profilePath, 'store.db'), 'populated profile fixture');
    electronState.userDataPath = profilePath;
    vi.resetModules();

    const { loadSettings } = await import('./config');
    const settings = loadSettings();

    expect(settings.terminalBackend).toBe('control-mode');
    expect(settings.terminalRenderer).toBe('dom');
    expect(settings.fontSize).toBe(17);
    expect(readFileSync(join(profilePath, 'config.json'), 'utf8')).toBe(configContents);
    expect(readFileSync(join(profilePath, 'store.db'), 'utf8')).toBe('populated profile fixture');
  });

  it('persists fresh defaults so a second launch keeps Cockpit mux after store.db exists', async () => {
    profilePath = mkdtempSync(join(tmpdir(), 'cockpit-fresh-profile-'));
    electronState.userDataPath = profilePath;
    vi.resetModules();

    const { loadSettings } = await import('./config');
    expect(loadSettings().terminalBackend).toBe('cockpit-mux');
    expect(existsSync(join(profilePath, 'config.json'))).toBe(true);
    expect(JSON.parse(readFileSync(join(profilePath, 'config.json'), 'utf8')).terminalBackend).toBe(
      'cockpit-mux',
    );

    // The database is created after first-run settings resolution. On the next
    // launch, the persisted selection remains authoritative.
    writeFileSync(join(profilePath, 'store.db'), 'initialized after first-run settings');
    vi.resetModules();
    const secondLaunch = await import('./config');
    expect(secondLaunch.loadSettings().terminalBackend).toBe('cockpit-mux');
  });

  it('never selects cockpit-mux on Windows', () => {
    expect(normalizeConfigSettings({}, 'fresh', 'win32').terminalBackend).toBe('control-mode');
    expect(
      normalizeConfigSettings({ terminalBackend: 'cockpit-mux' }, 'existing', 'win32')
        .terminalBackend,
    ).toBe('control-mode');
    expect(
      normalizeConfigSettings({ terminalBackend: 'session-per-tab' }, 'existing', 'win32')
        .terminalBackend,
    ).toBe('session-per-tab');
  });
});

describe('settings file round trip across the Preferences redesign', () => {
  // Every key, most of them changed, as the build before the redesign writes it (pretty JSON, trailing newline),
  // including a font size above the new stepper's 10 to 24 range.
  const OLD_FILE = {
    theme: 'solarized-light',
    fontFamily: 'Menlo',
    fontSize: 30,
    terminalBackend: 'session-per-tab',
    muxPersistScrollback: false,
    muxScrollbackLines: 50000,
    terminalRenderer: 'wterm',
    showAllChanges: true,
    showRunPanel: true,
    sessionIdleTimeoutMin: 0,
    devEnv: { mode: 'tmux', memoryMaxMb: 8192, tasksMax: 512 },
    byobuKeybindings: false,
    followTerminalCwd: true,
    deterministicSessionNames: true,
    tmuxPauseMode: true,
    tmuxFormatSubscriptions: true,
    workgraphColumnsSoftCap: 4,
    wrapLines: true,
    renderedDiffHighlighting: false,
    structuredFoldMaxMb: 25,
    contentMode: 'raw',
    diagramWidth: 'fit',
    agentConsent: { claude: ['/work/app'], codex: [], pi: [] },
    agentNotify: true,
    agentPermissions: {
      claude: { permissionMode: 'plan' },
      codex: { approvalPolicy: 'on-request', sandbox: 'read-only' },
    },
    agentIdleMinutes: 120,
  };

  // The colour scheme keys the scheme package added; an old file has none and takes them from `theme`.
  const SCHEME_KEYS = {
    colorScheme: 'solarized-light',
    matchSystemScheme: false,
    lightScheme: 'solarized-light',
    darkScheme: 'solarized-dark',
  };

  // The agy keys an old file lacks: read as no agy approval and the Ask default (nothing is written for them).
  const AGY_KEYS = {
    agentConsent: { ...OLD_FILE.agentConsent, agy: [] },
    agentPermissions: { ...OLD_FILE.agentPermissions, agy: { agyLevel: 'default' } },
  };

  it('loads an old file unchanged, and what the new dialog writes loads the same in the old build', async () => {
    profilePath = mkdtempSync(join(tmpdir(), 'cockpit-roundtrip-profile-'));
    const contents = `${JSON.stringify(OLD_FILE, null, 2)}\n`;
    writeFileSync(join(profilePath, 'config.json'), contents);
    writeFileSync(join(profilePath, 'store.db'), 'profile');
    electronState.userDataPath = profilePath;
    vi.resetModules();

    const { loadSettings, saveSettings } = await import('./config');
    // Every stored value comes back as written, the out-of-range font size included, and the old light theme is
    // the Solarized Light scheme; loading writes nothing.
    expect(loadSettings()).toEqual({ ...OLD_FILE, ...SCHEME_KEYS, ...AGY_KEYS });
    expect(readFileSync(join(profilePath, 'config.json'), 'utf8')).toBe(contents);

    // The patches the new dialog sends: a font step from the stored size, one limit reset with its siblings kept.
    saveSettings({ fontSize: 29 });
    saveSettings({ devEnv: { mode: 'tmux', memoryMaxMb: 32768, tasksMax: 512 } });
    const written = JSON.parse(readFileSync(join(profilePath, 'config.json'), 'utf8')) as Record<string, unknown>;
    // Every old key keeps its meaning and its value (theme included); the scheme keys are added beside them.
    expect(written).toEqual({
      ...OLD_FILE,
      ...SCHEME_KEYS,
      ...AGY_KEYS,
      fontSize: 29,
      devEnv: { mode: 'tmux', memoryMaxMb: 32768, tasksMax: 512 },
    });
    // The old build drops the keys it does not know; what is left reads the same here.
    const oldBuildView = Object.fromEntries(Object.keys(OLD_FILE).map((k) => [k, written[k]]));
    expect(normalizeConfigSettings(oldBuildView, 'existing')).toEqual(written);
  });

  it('writes a scheme an old build reads as the nearest of its two themes', async () => {
    profilePath = mkdtempSync(join(tmpdir(), 'cockpit-roundtrip-profile-'));
    writeFileSync(join(profilePath, 'config.json'), `${JSON.stringify(OLD_FILE, null, 2)}\n`);
    writeFileSync(join(profilePath, 'store.db'), 'profile');
    electronState.userDataPath = profilePath;
    vi.resetModules();

    const { saveSettings } = await import('./config');
    const read = (): Record<string, unknown> =>
      JSON.parse(readFileSync(join(profilePath, 'config.json'), 'utf8')) as Record<string, unknown>;
    saveSettings({ colorScheme: 'github-light' });
    expect(read()).toMatchObject({ colorScheme: 'github-light', theme: 'solarized-light' });
    saveSettings({ colorScheme: 'nord' });
    expect(read()).toMatchObject({ colorScheme: 'nord', theme: 'solarized-dark' });
    saveSettings({ colorScheme: 'solarized-dark-classic' });
    expect(read()).toMatchObject({ colorScheme: 'solarized-dark-classic', theme: 'solarized-dark' });
  });
});

describe('saveSettings and the settings file', () => {
  it('keeps the settings in force when the file cannot be written', async () => {
    profilePath = mkdtempSync(join(tmpdir(), 'cockpit-unwritable-profile-'));
    const before = `${JSON.stringify({ fontSize: 14, terminalBackend: 'control-mode' }, null, 2)}\n`;
    writeFileSync(join(profilePath, 'config.json'), before);
    writeFileSync(join(profilePath, 'store.db'), 'profile');
    electronState.userDataPath = profilePath;
    vi.resetModules();

    const { loadSettings, saveSettings } = await import('./config');
    expect(loadSettings().fontSize).toBe(14);
    // The atomic write creates a temp file beside config.json; a read-only profile folder makes it fail.
    chmodSync(profilePath, 0o555);
    try {
      expect(() => saveSettings({ fontSize: 20 })).toThrow();
    } finally {
      chmodSync(profilePath, 0o755);
    }
    expect(loadSettings().fontSize).toBe(14);
    expect(readFileSync(join(profilePath, 'config.json'), 'utf8')).toBe(before);
    expect(readdirSync(profilePath).filter((f) => f.endsWith('.tmp'))).toEqual([]);

    expect(saveSettings({ fontSize: 20 }).fontSize).toBe(20);
    expect(loadSettings().fontSize).toBe(20);
  });

  it('reveals the file when it exists and its folder when it does not', async () => {
    profilePath = mkdtempSync(join(tmpdir(), 'cockpit-reveal-profile-'));
    const { revealSettingsFile } = await import('./config');
    const fm = { showItemInFolder: vi.fn(), openPath: vi.fn(async () => '') };
    const file = join(profilePath, 'config.json');

    await revealSettingsFile(file, fm);
    expect(fm.openPath).toHaveBeenCalledWith(profilePath);
    expect(fm.showItemInFolder).not.toHaveBeenCalled();

    writeFileSync(file, '{}\n');
    await revealSettingsFile(file, fm);
    expect(fm.showItemInFolder).toHaveBeenCalledWith(file);

    rmSync(file);
    fm.openPath.mockResolvedValueOnce('no application');
    await expect(revealSettingsFile(file, fm)).rejects.toThrow('no application');
  });
});

/**
 * Two app processes on one profile, as two ConfigStores over one file. The bug this pins: a process that read the
 * file before another one switched the backend wrote its whole stale copy back on its next unrelated save, so the
 * user's backend "kept switching back to tmux".
 */
describe('ConfigStore: the file is the shared truth (two processes, one profile)', () => {
  const twoStores = async (
    initial: Record<string, unknown> | string | null,
  ): Promise<{ file: string; a: import('./config').ConfigStore; b: import('./config').ConfigStore; read: () => Record<string, unknown> }> => {
    profilePath = mkdtempSync(join(tmpdir(), 'cockpit-shared-profile-'));
    writeFileSync(join(profilePath, 'store.db'), 'profile');
    const file = join(profilePath, 'config.json');
    if (initial !== null) {
      writeFileSync(file, typeof initial === 'string' ? initial : `${JSON.stringify(initial, null, 2)}\n`);
    }
    const { ConfigStore } = await import('./config');
    const dir = profilePath;
    const make = (): import('./config').ConfigStore =>
      new ConfigStore({ path: () => file, profileDir: () => dir, platform: 'darwin' });
    return {
      file,
      a: make(),
      b: make(),
      read: () => JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>,
    };
  };

  it("a stale process saving an unrelated key does not revert the other's backend", async () => {
    const { a, b, read } = await twoStores({ terminalBackend: 'control-mode', fontSize: 13 });
    expect(a.load().terminalBackend).toBe('control-mode');
    expect(b.load().terminalBackend).toBe('control-mode'); // B now holds a copy that will go stale

    a.save({ terminalBackend: 'cockpit-mux' });
    b.save({ wrapLines: true });

    expect(read()).toMatchObject({ terminalBackend: 'cockpit-mux', wrapLines: true, fontSize: 13 });
    expect(a.load().terminalBackend).toBe('cockpit-mux');
    // A sees B's change to the file; B keeps the backend it runs until it switches or restarts.
    expect(a.load().wrapLines).toBe(true);
    expect(b.load().terminalBackend).toBe('control-mode');
  });

  it('interleaved saves of different keys keep every one', async () => {
    const { a, b, read } = await twoStores({ terminalBackend: 'cockpit-mux' });
    a.load();
    b.load();
    a.save({ fontSize: 15 });
    b.save({ showAllChanges: true });
    a.save({ diagramWidth: 'fit' });
    b.save({ agentNotify: true });
    expect(read()).toMatchObject({
      terminalBackend: 'cockpit-mux',
      fontSize: 15,
      showAllChanges: true,
      diagramWidth: 'fit',
      agentNotify: true,
    });
  });

  it('tells listeners about a change another writer made, and adopts every key but the backend', async () => {
    const { a, b } = await twoStores({ terminalBackend: 'cockpit-mux' });
    a.load();
    const seen: { fontSize: number; origin: string }[] = [];
    a.onChange((s, change) => seen.push({ fontSize: s.fontSize, origin: change.origin }));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    b.save({ fontSize: 18, terminalBackend: 'control-mode' });
    const after = a.load();
    expect(after.fontSize).toBe(18);
    expect(after.terminalBackend).toBe('cockpit-mux');
    expect(seen).toEqual([{ fontSize: 18, origin: 'external' }]);
    // Unchanged on disk: no second notification.
    a.load();
    expect(seen).toHaveLength(1);
    // A's own later save leaves the backend another writer chose in the file alone.
    a.save({ fontSize: 19 });
    expect(new (await import('./config')).ConfigStore({ path: () => join(profilePath!, 'config.json'), profileDir: () => profilePath!, platform: 'darwin' }).load().terminalBackend).toBe('control-mode');
  });

  it('never overwrites an unparseable file silently: the next save keeps a copy', async () => {
    const broken = '{ "terminalBackend": "cockpit-mux", ';
    const { a, file, read } = await twoStores(broken);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // Treated as an established profile (legacy default), and loading leaves the file alone.
    expect(a.load().terminalBackend).toBe('control-mode');
    expect(readFileSync(file, 'utf8')).toBe(broken);

    a.save({ fontSize: 16 });
    const backups = readdirSync(profilePath!).filter((f) => f.startsWith('config.json.unreadable-'));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(profilePath!, backups[0]!), 'utf8')).toBe(broken);
    expect(read()).toMatchObject({ fontSize: 16 });
  });

  it('keeps the settings in force when the file turns unparseable while the app runs', async () => {
    const { a, b, file } = await twoStores({ terminalBackend: 'cockpit-mux', fontSize: 14 });
    a.load();
    b.load();
    const changes: unknown[] = [];
    a.onChange((s) => changes.push(s));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    writeFileSync(file, 'not json');
    expect(a.load()).toMatchObject({ terminalBackend: 'cockpit-mux', fontSize: 14 });
    expect(changes).toEqual([]);
  });

  it('writes the in-force settings when the file was deleted under a running app', async () => {
    const { a, file, read } = await twoStores({ terminalBackend: 'cockpit-mux', fontSize: 14 });
    a.load();
    rmSync(file);
    expect(a.load().fontSize).toBe(14);
    a.save({ wrapLines: true });
    expect(read()).toMatchObject({ terminalBackend: 'cockpit-mux', fontSize: 14, wrapLines: true });
  });
});

/**
 * The terminal backend persisted-data rule (docs/DESIGN.md "Terminal backend default"), through the real load path
 * from a populated file: every explicit value survives, the implicit default is Cockpit mux on a fresh profile and
 * the legacy control mode on an established one, and Windows never runs the mux.
 */
describe('terminal backend: explicit choices kept, implicit default resolved once', () => {
  const loadFrom = async (
    file: Record<string, unknown> | null,
    opts: { established: boolean; platform?: NodeJS.Platform },
  ): Promise<string> => {
    profilePath = mkdtempSync(join(tmpdir(), 'cockpit-backend-rule-'));
    if (opts.established) writeFileSync(join(profilePath, 'store.db'), 'profile');
    if (file) writeFileSync(join(profilePath, 'config.json'), `${JSON.stringify(file)}\n`);
    const { ConfigStore } = await import('./config');
    const dir = profilePath;
    return new ConfigStore({
      path: () => join(dir, 'config.json'),
      profileDir: () => dir,
      platform: opts.platform ?? 'darwin',
    }).load().terminalBackend;
  };

  it('keeps an explicit control-mode', async () => {
    expect(await loadFrom({ terminalBackend: 'control-mode' }, { established: true })).toBe('control-mode');
  });
  it('keeps an explicit session-per-tab', async () => {
    expect(await loadFrom({ terminalBackend: 'session-per-tab' }, { established: true })).toBe('session-per-tab');
  });
  it('keeps an explicit cockpit-mux', async () => {
    expect(await loadFrom({ terminalBackend: 'cockpit-mux' }, { established: true })).toBe('cockpit-mux');
  });
  it('resolves a missing key to cockpit-mux on a fresh profile (no file, no store.db)', async () => {
    expect(await loadFrom(null, { established: false })).toBe('cockpit-mux');
  });
  it('resolves a missing key in an established profile to the legacy control-mode (its tmux sessions stay theirs)', async () => {
    expect(await loadFrom({ fontSize: 13 }, { established: true })).toBe('control-mode');
    expect(await loadFrom(null, { established: true })).toBe('control-mode');
  });
  it('keeps the Windows override: never cockpit-mux, other explicit choices kept', async () => {
    expect(await loadFrom({ terminalBackend: 'cockpit-mux' }, { established: true, platform: 'win32' })).toBe('control-mode');
    expect(await loadFrom({ terminalBackend: 'session-per-tab' }, { established: true, platform: 'win32' })).toBe('session-per-tab');
    expect(await loadFrom(null, { established: false, platform: 'win32' })).toBe('control-mode');
  });
});
