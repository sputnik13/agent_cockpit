// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, type AppSettings } from '@shared/settings';

const api = vi.hoisted(() => {
  const fake = {
    settings: { set: vi.fn(), get: vi.fn(), listFonts: vi.fn() },
    agent: { setPermissionDefaults: vi.fn() },
  };
  (globalThis as unknown as { window: Record<string, unknown> }).window.api = fake;
  return fake;
});
const toast = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock('../ui/Toast', () => toast);

import { changedPaths, resetSaveFailures, useSettingsStore } from './settingsStore';

/** What main holds; a successful save updates it, a failed one does not. */
let onDisk: AppSettings;

beforeEach(() => {
  resetSaveFailures();
  onDisk = DEFAULT_SETTINGS;
  api.settings.get.mockImplementation(async () => onDisk);
  useSettingsStore.setState({
    settings: DEFAULT_SETTINGS,
    open: true,
    openCategory: 'appearance',
    save: { kind: 'saved' },
    savedPaths: [],
  });
});
afterEach(() => vi.clearAllMocks());

describe('changedPaths', () => {
  it('lists changed keys, and nested objects per field', () => {
    expect(changedPaths(DEFAULT_SETTINGS, { fontSize: 14, theme: DEFAULT_SETTINGS.theme })).toEqual(['fontSize']);
    expect(
      changedPaths(DEFAULT_SETTINGS, { devEnv: { ...DEFAULT_SETTINGS.devEnv, memoryMaxMb: 1024, tasksMax: 100 } }),
    ).toEqual(['devEnv.memoryMaxMb', 'devEnv.tasksMax']);
    expect(changedPaths(DEFAULT_SETTINGS, { contentMode: null })).toEqual([]);
  });
});

describe('settings store saves', () => {
  it('applies at once, says saving, then saved, and remembers what was saved', async () => {
    let resolve!: (s: AppSettings) => void;
    api.settings.set.mockReturnValue(new Promise<AppSettings>((r) => (resolve = r)));
    const done = useSettingsStore.getState().set({ fontSize: 14 });
    expect(useSettingsStore.getState().settings.fontSize).toBe(14);
    expect(useSettingsStore.getState().save.kind).toBe('saving');
    resolve({ ...DEFAULT_SETTINGS, fontSize: 14 });
    expect(await done).toBe(true);
    expect(useSettingsStore.getState().save.kind).toBe('saved');
    expect(useSettingsStore.getState().savedPaths).toEqual(['fontSize']);
  });

  it('a failed save puts the shown value back, says why, and Retry sends the change again', async () => {
    onDisk = { ...DEFAULT_SETTINGS, fontSize: 30 };
    useSettingsStore.setState({ settings: onDisk });
    api.settings.set.mockRejectedValueOnce(new Error('EACCES: permission denied'));
    expect(await useSettingsStore.getState().set({ fontSize: 29 })).toBe(false);
    const state = useSettingsStore.getState();
    expect(state.settings.fontSize).toBe(30);
    expect(state.save).toMatchObject({ kind: 'failed', reason: expect.stringContaining('permission denied') });
    expect(state.savedPaths).toEqual([]);
    // Inside Preferences the footer says it, not a toast.
    expect(toast.showToast).not.toHaveBeenCalled();

    api.settings.set.mockResolvedValueOnce({ ...DEFAULT_SETTINGS, fontSize: 29 });
    if (state.save.kind !== 'failed') throw new Error('not failed');
    state.save.retry();
    await vi.waitFor(() => expect(useSettingsStore.getState().save.kind).toBe('saved'));
    expect(api.settings.set).toHaveBeenLastCalledWith({ fontSize: 29 });
    expect(useSettingsStore.getState().settings.fontSize).toBe(29);
  });

  it('a failed save with Preferences closed shows a toast with Retry', async () => {
    useSettingsStore.setState({ open: false });
    api.settings.set.mockRejectedValueOnce(new Error('disk full'));
    await useSettingsStore.getState().set({ wrapLines: true });
    expect(useSettingsStore.getState().settings.wrapLines).toBe(false);
    expect(toast.showToast).toHaveBeenCalledWith(
      expect.objectContaining({ tone: 'error', message: 'Could not save preferences', actions: [expect.objectContaining({ label: 'Retry' })] }),
    );
  });

  it('a refused permission default keeps the saved value and records the failure', async () => {
    api.agent.setPermissionDefaults.mockRejectedValueOnce(new Error('needs an explicit confirmation'));
    const next = { ...DEFAULT_SETTINGS.agentPermissions, claude: { permissionMode: 'auto' as const } };
    expect(await useSettingsStore.getState().setAgentPermissions(next, false)).toBe(false);
    expect(useSettingsStore.getState().settings.agentPermissions).toEqual(DEFAULT_SETTINGS.agentPermissions);
    expect(useSettingsStore.getState().save.kind).toBe('failed');
    expect(api.settings.set).not.toHaveBeenCalled();
  });
});

describe('settings store failures', () => {
  it('two overlapping failed saves of one key show the value main holds, not the first unsaved one', async () => {
    onDisk = { ...DEFAULT_SETTINGS, fontSize: 14 };
    useSettingsStore.setState({ settings: onDisk });
    const rejects: ((e: Error) => void)[] = [];
    api.settings.set.mockImplementation(() => new Promise((_, reject) => rejects.push(reject)));
    const first = useSettingsStore.getState().set({ fontSize: 15 });
    const second = useSettingsStore.getState().set({ fontSize: 16 });
    expect(useSettingsStore.getState().settings.fontSize).toBe(16);
    rejects[0]!(new Error('disk full'));
    await first;
    rejects[1]!(new Error('disk full'));
    await second;
    expect(useSettingsStore.getState().settings.fontSize).toBe(14);
    expect(document.documentElement.style.getPropertyValue('--mono-size')).toBe('14px');
  });

  it('falls back to the value before the save when main cannot be read', async () => {
    useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, fontSize: 14 } });
    api.settings.get.mockRejectedValue(new Error('gone'));
    api.settings.set.mockRejectedValueOnce(new Error('disk full'));
    await useSettingsStore.getState().set({ fontSize: 15 });
    expect(useSettingsStore.getState().settings.fontSize).toBe(14);
  });

  it('keeps a failure and its Retry until the failed key saves, whatever else saves meanwhile', async () => {
    api.settings.set.mockRejectedValueOnce(new Error('disk full'));
    await useSettingsStore.getState().set({ fontSize: 15 });
    expect(useSettingsStore.getState().save.kind).toBe('failed');

    api.settings.set.mockImplementation(async (patch: Partial<AppSettings>) => (onDisk = { ...onDisk, ...patch }));
    await useSettingsStore.getState().set({ wrapLines: true });
    expect(useSettingsStore.getState().save).toMatchObject({ kind: 'failed', reason: expect.stringContaining('disk full') });

    const state = useSettingsStore.getState().save;
    if (state.kind !== 'failed') throw new Error('not failed');
    state.retry();
    await vi.waitFor(() => expect(useSettingsStore.getState().save.kind).toBe('saved'));
    expect(api.settings.set).toHaveBeenLastCalledWith({ fontSize: 15 });
    expect(useSettingsStore.getState().settings.fontSize).toBe(15);
  });

  it('a later successful save of the failed key resolves the failure', async () => {
    api.settings.set.mockRejectedValueOnce(new Error('disk full'));
    await useSettingsStore.getState().set({ fontSize: 15 });
    api.settings.set.mockImplementation(async (patch: Partial<AppSettings>) => (onDisk = { ...onDisk, ...patch }));
    await useSettingsStore.getState().set({ fontSize: 13 });
    expect(useSettingsStore.getState().save.kind).toBe('saved');
  });
});

describe('opening Preferences', () => {
  it('opens at a category, and closing goes back to Appearance', () => {
    useSettingsStore.setState({ open: false, savedPaths: ['fontSize'] });
    useSettingsStore.getState().openAt('terminal');
    expect(useSettingsStore.getState()).toMatchObject({ open: true, openCategory: 'terminal', savedPaths: [] });
    useSettingsStore.getState().setOpen(false);
    expect(useSettingsStore.getState().openCategory).toBe('appearance');
  });

  it('keeps a failed save across opening so Retry is still offered', () => {
    const retry = vi.fn();
    useSettingsStore.setState({ open: false, save: { kind: 'failed', reason: 'x', retry } });
    useSettingsStore.getState().setOpen(true);
    expect(useSettingsStore.getState().save.kind).toBe('failed');
  });
});
