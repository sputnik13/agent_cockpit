import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const electronState = vi.hoisted(() => ({ userDataPath: '' }));
vi.mock('electron', () => ({ app: { getPath: () => electronState.userDataPath }, shell: {} }));

import { normalizeConfigSettings } from './config';
import type { AppSettings } from '@shared/settings';

let profilePath: string | null = null;

afterEach(() => {
  if (profilePath) rmSync(profilePath, { recursive: true, force: true });
  profilePath = null;
  electronState.userDataPath = '';
  vi.resetModules();
});

describe('normalizeConfigSettings: Cockpit mux is the only terminal backend', () => {
  it('a fresh profile runs Cockpit mux and defaults an omitted renderer to wterm', () => {
    const settings = normalizeConfigSettings({}, 'fresh');
    expect(settings.terminalBackend).toBe('cockpit-mux');
    expect(settings.terminalRenderer).toBe('wterm');
  });

  it('keeps an explicit fresh renderer choice', () => {
    const settings = normalizeConfigSettings({ terminalRenderer: 'dom' }, 'fresh');
    expect(settings.terminalBackend).toBe('cockpit-mux');
    expect(settings.terminalRenderer).toBe('dom');
  });

  it('resolves every stored backend value, and none, to Cockpit mux on either kind of profile', () => {
    for (const source of ['fresh', 'existing'] as const) {
      for (const terminalBackend of ['control-mode', 'session-per-tab', 'cockpit-mux', 'x', 42, null, undefined]) {
        const settings = normalizeConfigSettings(
          terminalBackend === undefined ? {} : { terminalBackend, terminalBackendMigration: 'pending' },
          source,
        );
        expect(settings.terminalBackend, `${source} ${String(terminalBackend)}`).toBe('cockpit-mux');
        expect(settings).not.toHaveProperty('terminalBackendMigration');
      }
    }
    expect(normalizeConfigSettings('not an object', 'existing').terminalBackend).toBe('cockpit-mux');
  });

  it('an established profile with no settings file runs Cockpit mux, keeps the DOM renderer and writes nothing', async () => {
    profilePath = mkdtempSync(join(tmpdir(), 'cockpit-existing-profile-'));
    writeFileSync(join(profilePath, 'store.db'), 'legacy profile marker');
    electronState.userDataPath = profilePath;
    vi.resetModules();

    const { loadSettings } = await import('./config');
    expect(loadSettings().terminalBackend).toBe('cockpit-mux');
    expect(loadSettings().terminalRenderer).toBe('dom');
    expect(existsSync(join(profilePath, 'config.json'))).toBe(false);
  });

  it('loading a profile an older build saved puts Cockpit mux in force and leaves the file as it was', async () => {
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

    expect(settings.terminalBackend).toBe('cockpit-mux');
    expect(settings.terminalRenderer).toBe('dom');
    expect(settings.fontSize).toBe(17);
    // No startup write: an older build opening the profile before the next save reads its own value.
    expect(readFileSync(join(profilePath, 'config.json'), 'utf8')).toBe(configContents);
    expect(readFileSync(join(profilePath, 'store.db'), 'utf8')).toBe('populated profile fixture');
  });

  it('persists fresh defaults so a second launch keeps them after store.db exists', async () => {
    profilePath = mkdtempSync(join(tmpdir(), 'cockpit-fresh-profile-'));
    electronState.userDataPath = profilePath;
    vi.resetModules();

    const { loadSettings } = await import('./config');
    expect(loadSettings().terminalBackend).toBe('cockpit-mux');
    expect(existsSync(join(profilePath, 'config.json'))).toBe(true);
    const written = JSON.parse(readFileSync(join(profilePath, 'config.json'), 'utf8')) as Record<string, unknown>;
    expect(written).toMatchObject({ terminalBackend: 'cockpit-mux', terminalRenderer: 'wterm' });

    // The database is created after first-run settings resolution. On the next
    // launch, the persisted renderer remains authoritative.
    writeFileSync(join(profilePath, 'store.db'), 'initialized after first-run settings');
    vi.resetModules();
    const secondLaunch = await import('./config');
    expect(secondLaunch.loadSettings()).toMatchObject({ terminalBackend: 'cockpit-mux', terminalRenderer: 'wterm' });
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

  // The agy keys an old file lacks: read as no agy approval and, with no agy level stored, Ask (a value that is not
  // stored never reads as the shipped Auto); nothing is written for them at load.
  const AGY_KEYS = {
    agentConsent: { ...OLD_FILE.agentConsent, agy: [], grok: [] },
    agentPermissions: { ...OLD_FILE.agentPermissions, agy: { agyLevel: 'default' } },
  };

  // The settings of the removed backends: this build does not know them, so they have no effect and are not in force.
  const { tmuxPauseMode: _p, tmuxFormatSubscriptions: _f, deterministicSessionNames: _d, ...KNOWN } = OLD_FILE;

  // What this build puts in force over the old file's values.
  const NOW_IN_FORCE = {
    terminalBackend: 'cockpit-mux',
    devEnv: { mode: 'none', memoryMaxMb: 8192, tasksMax: 512 },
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
    // the Solarized Light scheme; except that Cockpit mux is the backend in force, the old uncapped dev environment
    // reads as no cap, and the settings of the removed backends have no effect. Loading writes nothing.
    expect(loadSettings()).toEqual({ ...KNOWN, ...SCHEME_KEYS, ...AGY_KEYS, ...NOW_IN_FORCE });
    expect(readFileSync(join(profilePath, 'config.json'), 'utf8')).toBe(contents);

    // The patches the new dialog sends: a font step from the stored size, one limit reset with its siblings kept.
    saveSettings({ fontSize: 29 });
    saveSettings({ devEnv: { mode: 'none', memoryMaxMb: 32768, tasksMax: 512 } });
    const written = JSON.parse(readFileSync(join(profilePath, 'config.json'), 'utf8')) as Record<string, unknown>;
    // Every other old key keeps its meaning and its value (theme included); the scheme keys are added beside them;
    // the backend is the constant and the settings of the removed backends are gone.
    expect(written).toEqual({
      ...KNOWN,
      ...SCHEME_KEYS,
      ...AGY_KEYS,
      terminalBackend: 'cockpit-mux',
      fontSize: 29,
      devEnv: { mode: 'none', memoryMaxMb: 32768, tasksMax: 512 },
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

describe('agent permission defaults: a stored value is kept exactly; one that is not stored is Ask; Auto is in force only where it was written', () => {
  const ASK = {
    claude: { permissionMode: 'default' },
    codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write' },
    agy: { agyLevel: 'default' },
  };
  const AUTO = {
    claude: { permissionMode: 'auto' },
    codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' },
    agy: { agyLevel: 'auto' },
  };
  const launch = async (files: Record<string, string>) => {
    profilePath = mkdtempSync(join(tmpdir(), 'cockpit-permissions-profile-'));
    for (const [name, contents] of Object.entries(files)) writeFileSync(join(profilePath, name), contents);
    electronState.userDataPath = profilePath;
    vi.resetModules();
    return import('./config');
  };
  const onDisk = (): Record<string, unknown> => JSON.parse(readFileSync(join(profilePath!, 'config.json'), 'utf8')) as Record<string, unknown>;

  it('a fresh profile starts new sessions at Auto on every harness, and records it', async () => {
    const { loadSettings } = await launch({});
    expect(loadSettings().agentPermissions).toEqual(AUTO);
    expect(onDisk().agentPermissions).toEqual(AUTO);
  });

  it("a profile whose file holds an older build's Ask keeps Ask: at load, after an unrelated save, and at the next launch", async () => {
    // What every older build wrote on any save: its own defaults, whether or not the user chose them.
    const contents = `${JSON.stringify({ fontSize: 15, agentPermissions: ASK }, null, 2)}\n`;
    const { loadSettings, saveSettings } = await launch({ 'config.json': contents, 'store.db': 'profile' });
    expect(loadSettings().agentPermissions).toEqual(ASK);
    // Loading writes nothing.
    expect(readFileSync(join(profilePath!, 'config.json'), 'utf8')).toBe(contents);
    saveSettings({ fontSize: 16 });
    expect(onDisk().agentPermissions).toEqual(ASK);
    expect(loadSettings().agentPermissions).toEqual(ASK);
    vi.resetModules();
    const next = await import('./config');
    expect(next.loadSettings().agentPermissions).toEqual(ASK);
  });

  it('a stored non-default choice (Plan, Read Only, Skip permissions) is kept exactly too', async () => {
    const chosen = {
      claude: { permissionMode: 'plan' },
      codex: { approvalPolicy: 'on-request', sandbox: 'read-only' },
      agy: { agyLevel: 'skip-permissions' },
    };
    const { loadSettings, saveSettings } = await launch({ 'config.json': JSON.stringify({ agentPermissions: chosen }), 'store.db': 'profile' });
    expect(loadSettings().agentPermissions).toEqual(chosen);
    saveSettings({ wrapLines: true });
    expect(onDisk().agentPermissions).toEqual(chosen);
  });

  it('an established profile with no settings file, or a file with no permission defaults, reads Ask, and nothing is written at load', async () => {
    const none = await launch({ 'store.db': 'profile' });
    expect(none.loadSettings().agentPermissions).toEqual(ASK);
    expect(existsSync(join(profilePath!, 'config.json'))).toBe(false);
    rmSync(profilePath!, { recursive: true, force: true });
    const contents = `${JSON.stringify({ fontSize: 15 })}\n`;
    const noKey = await launch({ 'config.json': contents, 'store.db': 'profile' });
    expect(noKey.loadSettings().agentPermissions).toEqual(ASK);
    expect(readFileSync(join(profilePath!, 'config.json'), 'utf8')).toBe(contents);
  });

  it("an older build's save that drops the key, or a harness it does not know, leaves Ask in force: never Auto, at the next launch and under a running app", async () => {
    // A profile at Auto (this build wrote it).
    const stored = `${JSON.stringify({ fontSize: 15, agentPermissions: AUTO }, null, 2)}\n`;
    const { loadSettings } = await launch({ 'config.json': stored, 'store.db': 'profile' });
    expect(loadSettings().agentPermissions).toEqual(AUTO);
    // A build from before the key existed saves a preference: its whole object, without the key.
    const file = join(profilePath!, 'config.json');
    writeFileSync(file, `${JSON.stringify({ fontSize: 16, theme: 'solarized-dark' }, null, 2)}\n`);
    // The running app re-reads the changed file: Ask, not the shipped default.
    expect(loadSettings().agentPermissions).toEqual(ASK);
    // A build from before agy had a default keeps Claude and Codex and drops agy: agy is Ask, the others as stored.
    const { agy: _agy, ...withoutAgy } = AUTO;
    writeFileSync(file, `${JSON.stringify({ fontSize: 17, agentPermissions: withoutAgy }, null, 2)}\n`);
    expect(loadSettings().agentPermissions).toEqual({ ...withoutAgy, agy: { agyLevel: 'default' } });
    // The same at the next launch.
    vi.resetModules();
    const next = await import('./config');
    expect(next.loadSettings().agentPermissions).toEqual({ ...withoutAgy, agy: { agyLevel: 'default' } });
    writeFileSync(file, `${JSON.stringify({ fontSize: 18 })}\n`);
    vi.resetModules();
    expect((await import('./config')).loadSettings().agentPermissions).toEqual(ASK);
  });

  it('a save of an unrelated key on a file with no permission defaults, or with a harness missing, writes Ask for what was missing: never Auto, in the file and in force', async () => {
    // No key at all (an older build's save dropped it): this build's next save of anything else records Ask.
    const none = await launch({ 'config.json': `${JSON.stringify({ fontSize: 15 })}\n`, 'store.db': 'profile' });
    none.saveSettings({ fontSize: 16 });
    expect(onDisk().agentPermissions).toEqual(ASK);
    expect(none.loadSettings().agentPermissions).toEqual(ASK);
    vi.resetModules();
    expect((await import('./config')).loadSettings().agentPermissions).toEqual(ASK);
    rmSync(profilePath!, { recursive: true, force: true });
    // A harness missing (an older build's save dropped agy): the stored ones stay exactly, the missing one is Ask.
    const partial = { claude: { permissionMode: 'plan' }, codex: { approvalPolicy: 'untrusted', sandbox: 'read-only' } };
    const some = await launch({ 'config.json': JSON.stringify({ fontSize: 15, agentPermissions: partial }), 'store.db': 'profile' });
    some.saveSettings({ wrapLines: true });
    expect(onDisk().agentPermissions).toEqual({ ...partial, agy: ASK.agy });
    expect(some.loadSettings().agentPermissions).toEqual({ ...partial, agy: ASK.agy });
    rmSync(profilePath!, { recursive: true, force: true });
    // The same when another writer drops the key under a running app and this process then saves.
    const running = await launch({ 'config.json': JSON.stringify({ fontSize: 15, agentPermissions: AUTO }), 'store.db': 'profile' });
    expect(running.loadSettings().agentPermissions).toEqual(AUTO);
    writeFileSync(join(profilePath!, 'config.json'), `${JSON.stringify({ fontSize: 17 })}\n`);
    running.saveSettings({ wrapLines: true });
    expect(onDisk().agentPermissions).toEqual(ASK);
    expect(running.loadSettings().agentPermissions).toEqual(ASK);
  });

  it('a stored value of a shape this build cannot read is Ask', async () => {
    for (const agentPermissions of ['auto', null, 7, [], { claude: 'auto', codex: null, agy: 'auto' }]) {
      const { loadSettings } = await launch({ 'config.json': JSON.stringify({ agentPermissions }), 'store.db': 'profile' });
      expect(loadSettings().agentPermissions).toEqual(ASK);
      rmSync(profilePath!, { recursive: true, force: true });
    }
  });

  it('a file that cannot be read is Ask, never the shipped default: what it stored is not known', async () => {
    const { loadSettings, saveSettings } = await launch({ 'config.json': '{ not json', 'store.db': 'profile' });
    expect(loadSettings().agentPermissions).toEqual(ASK);
    // The next save keeps a copy of the damaged file and writes Ask, not Auto.
    saveSettings({ fontSize: 16 });
    expect(onDisk().agentPermissions).toEqual(ASK);
    expect(readdirSync(profilePath!).some((f) => f.startsWith('config.json.unreadable-'))).toBe(true);
  });

  it("a fresh profile's Auto is a stored value like any other: it survives this build's own save and the next launch", async () => {
    const { loadSettings, saveSettings } = await launch({});
    saveSettings({ fontSize: 16 });
    expect(onDisk().agentPermissions).toEqual(AUTO);
    expect(loadSettings().agentPermissions).toEqual(AUTO);
    vi.resetModules();
    expect((await import('./config')).loadSettings().agentPermissions).toEqual(AUTO);
    // Only the fresh kind writes it: the same empty input on an established profile is Ask.
    expect(normalizeConfigSettings({}, 'fresh').agentPermissions).toEqual(AUTO);
    expect(normalizeConfigSettings({}, 'existing').agentPermissions).toEqual(ASK);
    // A fresh profile's explicit value wins over the shipped one.
    expect(normalizeConfigSettings({ agentPermissions: ASK }, 'fresh').agentPermissions).toEqual(ASK);
  });
});

describe('saveSettings and the settings file', () => {
  it('keeps the settings in force when the file cannot be written', async () => {
    profilePath = mkdtempSync(join(tmpdir(), 'cockpit-unwritable-profile-'));
    const before = `${JSON.stringify({ fontSize: 14, terminalBackend: 'cockpit-mux' }, null, 2)}\n`;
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
 * file before another one changed a setting wrote its whole stale copy back on its next unrelated save, so the
 * other process's change was reverted.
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
    const make = (): import('./config').ConfigStore => new ConfigStore({ path: () => file, profileDir: () => dir });
    return {
      file,
      a: make(),
      b: make(),
      read: () => JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>,
    };
  };

  it("a stale process saving an unrelated key does not revert the other's change", async () => {
    const { a, b, read } = await twoStores({ fontSize: 13, diagramWidth: 'natural' });
    expect(a.load().diagramWidth).toBe('natural');
    expect(b.load().diagramWidth).toBe('natural'); // B now holds a copy that will go stale

    a.save({ diagramWidth: 'fit' });
    b.save({ wrapLines: true });

    expect(read()).toMatchObject({ diagramWidth: 'fit', wrapLines: true, fontSize: 13 });
    // Each sees the other's change to the file.
    expect(a.load().wrapLines).toBe(true);
    expect(b.load().diagramWidth).toBe('fit');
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

  it('tells listeners about a change another writer made and adopts it', async () => {
    const { a, b } = await twoStores({ terminalBackend: 'cockpit-mux' });
    a.load();
    const seen: { fontSize: number; origin: string }[] = [];
    a.onChange((s, change) => seen.push({ fontSize: s.fontSize, origin: change.origin }));

    b.save({ fontSize: 18 });
    const after = a.load();
    expect(after.fontSize).toBe(18);
    expect(seen).toEqual([{ fontSize: 18, origin: 'external' }]);
    // Unchanged on disk: no second notification.
    a.load();
    expect(seen).toHaveLength(1);
  });

  it('never overwrites an unparseable file silently: the next save keeps a copy', async () => {
    const broken = '{ "terminalBackend": "control-mode", ';
    const { a, file, read } = await twoStores(broken);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // Cockpit mux in force on an established profile, and loading leaves the file alone.
    expect(a.load()).toMatchObject({ terminalBackend: 'cockpit-mux', terminalRenderer: 'dom' });
    expect(readFileSync(file, 'utf8')).toBe(broken);

    a.save({ fontSize: 16 });
    const backups = readdirSync(profilePath!).filter((f) => f.startsWith('config.json.unreadable-'));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(profilePath!, backups[0]!), 'utf8')).toBe(broken);
    expect(read()).toMatchObject({ fontSize: 16, terminalBackend: 'cockpit-mux' });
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
 * The terminal backend persisted-data rule (docs/DESIGN.md "Terminal backend default"), through the real load and
 * save path with two processes on one file: whatever the file holds, Cockpit mux is in force, a save writes the
 * constant, and nothing is said about a backend another writer put in the file.
 */
describe('terminal backend: every stored value resolves to Cockpit mux; a save writes the constant', () => {
  const VALUES: Array<[string, unknown]> = [
    ['control-mode', 'control-mode'],
    ['session-per-tab', 'session-per-tab'],
    ['cockpit-mux', 'cockpit-mux'],
    ['"x"', 'x'],
    ['42', 42],
    ['absent', undefined],
  ];

  for (const [label, value] of VALUES) {
    it(`${label}: Cockpit mux in force in both processes; the next save writes cockpit-mux; no backend warning`, async () => {
      profilePath = mkdtempSync(join(tmpdir(), 'cockpit-backend-rule-'));
      writeFileSync(join(profilePath, 'store.db'), 'profile');
      const file = join(profilePath, 'config.json');
      const initial: Record<string, unknown> = { fontSize: 13 };
      if (value !== undefined) initial['terminalBackend'] = value;
      const contents = `${JSON.stringify(initial)}\n`;
      writeFileSync(file, contents);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { ConfigStore } = await import('./config');
      const dir = profilePath;
      const a = new ConfigStore({ path: () => file, profileDir: () => dir });
      const b = new ConfigStore({ path: () => file, profileDir: () => dir });

      expect(a.load().terminalBackend).toBe('cockpit-mux');
      expect(b.load().terminalBackend).toBe('cockpit-mux');
      expect(readFileSync(file, 'utf8')).toBe(contents); // no startup write

      // Another writer puts an older backend in the file: still Cockpit mux in force, and no warning about it.
      writeFileSync(file, `${JSON.stringify({ ...initial, terminalBackend: 'control-mode', fontSize: 14 })}\n`);
      expect(a.load()).toMatchObject({ terminalBackend: 'cockpit-mux', fontSize: 14 });

      b.save({ wrapLines: true });
      expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ terminalBackend: 'cockpit-mux', wrapLines: true });
      expect(a.load().terminalBackend).toBe('cockpit-mux');
      expect(warn.mock.calls.some((c) => /backend/i.test(String(c[0])))).toBe(false);
      warn.mockRestore();
    });
  }
});

describe('the settings of the removed backends: no effect, gone after the next save', () => {
  it('ignores each, writes nothing at load, drops them at the next save and keeps every other key', async () => {
    profilePath = mkdtempSync(join(tmpdir(), 'cockpit-retired-keys-'));
    writeFileSync(join(profilePath, 'store.db'), 'profile');
    const file = join(profilePath, 'config.json');
    const initial = {
      terminalBackend: 'control-mode',
      tmuxPauseMode: true,
      tmuxFormatSubscriptions: true,
      deterministicSessionNames: true,
      fontSize: 15,
      followTerminalCwd: true,
      agentConsent: { claude: ['/work/app'], codex: ['/work/b'], pi: [], agy: [], grok: [] },
    };
    const contents = `${JSON.stringify(initial, null, 2)}\n`;
    writeFileSync(file, contents);
    const { ConfigStore } = await import('./config');
    const dir = profilePath;
    const store = new ConfigStore({ path: () => file, profileDir: () => dir });

    const RETIRED = ['tmuxPauseMode', 'tmuxFormatSubscriptions', 'deterministicSessionNames'];
    const loaded = store.load();
    for (const key of RETIRED) expect(loaded, key).not.toHaveProperty(key);
    expect(loaded).toMatchObject({
      terminalBackend: 'cockpit-mux',
      fontSize: 15,
      followTerminalCwd: true,
      agentConsent: initial.agentConsent,
    });
    expect(readFileSync(file, 'utf8')).toBe(contents);

    store.save({ wrapLines: true });
    const written = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    for (const key of RETIRED) expect(written, key).not.toHaveProperty(key);
    expect(written).toMatchObject({
      terminalBackend: 'cockpit-mux',
      fontSize: 15,
      followTerminalCwd: true,
      wrapLines: true,
      agentConsent: initial.agentConsent,
    });
    // A patch naming one cannot write it either, nor a patch naming another backend.
    store.save({ tmuxPauseMode: true, terminalBackend: 'control-mode' } as unknown as Partial<AppSettings>);
    expect(store.load()).not.toHaveProperty('tmuxPauseMode');
    expect(JSON.parse(readFileSync(file, 'utf8'))).not.toHaveProperty('tmuxPauseMode');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ terminalBackend: 'cockpit-mux' });
  });
});

describe('devEnv.mode: systemd-scope or no string is the cap; any other string means no cap, written as none', () => {
  const CASES: Array<[string, unknown, 'systemd-scope' | 'none']> = [
    ['systemd-scope', 'systemd-scope', 'systemd-scope'],
    ['absent', undefined, 'systemd-scope'],
    ["an older build's uncapped value", 'tmux', 'none'],
    ['none', 'none', 'none'],
    ['garbage', 'garbage', 'none'],
    ['not a string', 42, 'systemd-scope'],
  ];
  for (const [label, mode, expected] of CASES) {
    it(`${label} reads as ${expected} and is written so`, async () => {
      profilePath = mkdtempSync(join(tmpdir(), 'cockpit-devenv-mode-'));
      writeFileSync(join(profilePath, 'store.db'), 'profile');
      const file = join(profilePath, 'config.json');
      const devEnv: Record<string, unknown> = { memoryMaxMb: 8192, tasksMax: 512 };
      if (mode !== undefined) devEnv['mode'] = mode;
      writeFileSync(file, `${JSON.stringify({ devEnv })}\n`);
      const { ConfigStore } = await import('./config');
      const dir = profilePath;
      const store = new ConfigStore({ path: () => file, profileDir: () => dir });
      expect(store.load().devEnv).toEqual({ mode: expected, memoryMaxMb: 8192, tasksMax: 512 });
      store.save({ fontSize: 14 });
      expect((JSON.parse(readFileSync(file, 'utf8')) as { devEnv: unknown }).devEnv).toEqual({
        mode: expected,
        memoryMaxMb: 8192,
        tasksMax: 512,
      });
    });
  }
});

describe('ConfigStore: the file bytes are the shared format an older build also reads', () => {
  it('a save writes two-space-indented JSON of the whole settings ending in exactly one newline', async () => {
    profilePath = mkdtempSync(join(tmpdir(), 'cockpit-bytes-profile-'));
    const file = join(profilePath, 'config.json');
    writeFileSync(file, `${JSON.stringify({ fontSize: 15 }, null, 2)}\n`);
    const { ConfigStore } = await import('./config');
    const dir = profilePath;
    const store = new ConfigStore({ path: () => file, profileDir: () => dir });
    store.load();
    store.save({ wrapLines: true });
    const text = readFileSync(file, 'utf8');
    const parsed = JSON.parse(text) as unknown;
    expect(text).toBe(`${JSON.stringify(parsed, null, 2)}\n`);
    expect(text.endsWith('\n')).toBe(true);
    expect(text.endsWith('\n\n')).toBe(false);
    expect(text).toContain('\n  "fontSize": 15,\n');
  });
});
