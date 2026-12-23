import { create } from 'zustand';
import { DEFAULT_SETTINGS, type AppSettings } from '@shared/settings';
import { applyAppearance } from './appearance';
import type { AgentPermissions } from '@shared/agent/permissions';
import { ipcErrorText } from '../providerClient/ipcError';
import { showToast } from '../ui/Toast';
import type { SettingsCategory } from './settingsCatalog';

/**
 * Where the last save stands (docs/design/ui-ux-revamp.md, Preferences "Footer status"). A failed save says
 * why and keeps the change it tried, so Retry sends it again.
 */
export type SaveState =
  | { kind: 'saved' }
  | { kind: 'saving' }
  | { kind: 'failed'; reason: string; retry: () => void };

/**
 * Renderer settings store. Loads from the persisted config file via IPC, applies
 * the colour scheme and font live (appearance.ts writes the scheme's values as
 * CSS variables; they feed every surface), and persists changes. Also owns the Preferences
 * dialog open state and where the last save stands.
 */
interface SettingsState {
  settings: AppSettings;
  open: boolean;
  /** The category Preferences shows when it opens; Appearance unless an action asked for another. */
  openCategory: SettingsCategory;
  /** System font families (loaded lazily); empty until fetched. */
  fonts: string[];
  save: SaveState;
  /**
   * The settings changed and saved since Preferences last opened, as `key` or `key.field` for a nested
   * value (`devEnv.memoryMaxMb`). The footer counts those that apply on the next connect.
   */
  savedPaths: string[];
  load: () => Promise<void>;
  loadFonts: () => Promise<void>;
  /** Apply at once, then persist. Resolves false when the save failed (the shown value goes back). */
  set: (patch: Partial<AppSettings>) => Promise<boolean>;
  /** The agent permission defaults go through their own channel: main checks the confirm. Not optimistic. */
  setAgentPermissions: (permissions: AgentPermissions, confirmed: boolean) => Promise<boolean>;
  setOpen: (open: boolean) => void;
  /** Open Preferences at `category` (the terminal's "Terminal settings" action). */
  openAt: (category: SettingsCategory) => void;
}

const applySettings = applyAppearance;

/** The values `patch` changes, by path; a nested object counts per field. */
export function changedPaths(before: AppSettings, patch: Partial<AppSettings>): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(patch)) {
    const prev = (before as unknown as Record<string, unknown>)[key];
    if (value && typeof value === 'object' && !Array.isArray(value) && prev && typeof prev === 'object') {
      for (const [field, v] of Object.entries(value as Record<string, unknown>)) {
        if (JSON.stringify(v) !== JSON.stringify((prev as Record<string, unknown>)[field])) out.push(`${key}.${field}`);
      }
    } else if (JSON.stringify(value) !== JSON.stringify(prev)) {
      out.push(key);
    }
  }
  return out;
}

/** Saves in flight; the footer says "Saving" until every one has settled. */
let inFlight = 0;
/**
 * The changes whose last save failed, by key, and a refused permission default. A failure stays (footer and
 * Retry) until a later save of the same keys succeeds; another key saving does not clear it.
 */
let failedPatch: Partial<AppSettings> = {};
let failedPermissions: { permissions: AgentPermissions; confirmed: boolean } | null = null;
const hasFailure = (): boolean => Object.keys(failedPatch).length > 0 || failedPermissions !== null;

/** Forget recorded failures (tests). */
export function resetSaveFailures(): void {
  failedPatch = {};
  failedPermissions = null;
  inFlight = 0;
}

export const useSettingsStore = create<SettingsState>((set, get) => {
  /** Where saving stands once a save has settled or a failure was resolved. */
  const settleState = (): void => {
    if (hasFailure()) return; // the failure, with its reason and Retry, stays until resolved
    set({ save: inFlight > 0 ? { kind: 'saving' } : { kind: 'saved' } });
  };
  const settle = (): void => {
    inFlight = Math.max(0, inFlight - 1);
    settleState();
  };
  /** Send every failed change again, each through its own channel. */
  const retryFailed = (): void => {
    const patch = failedPatch;
    const permissions = failedPermissions;
    if (Object.keys(patch).length > 0) void get().set(patch);
    if (permissions) void get().setAgentPermissions(permissions.permissions, permissions.confirmed);
  };
  const fail = (reason: string): void => {
    set({ save: { kind: 'failed', reason, retry: retryFailed } });
    // Inside Preferences the footer says it; elsewhere (a Content toggle) a toast does.
    if (!get().open) {
      showToast({ tone: 'error', message: 'Could not save preferences', detail: reason, actions: [{ label: 'Retry', onAction: retryFailed }] });
    }
  };
  const noteSaved = (paths: string[]): void => {
    if (paths.length === 0) return;
    const savedPaths = get().savedPaths;
    set({ savedPaths: [...savedPaths, ...paths.filter((p) => !savedPaths.includes(p))] });
  };
  /** What main holds now, or null when it cannot be read. */
  const readSaved = (): Promise<AppSettings | null> =>
    Promise.resolve()
      .then(() => window.api.settings.get())
      .catch(() => null);

  return {
    settings: DEFAULT_SETTINGS,
    open: false,
    openCategory: 'appearance',
    fonts: [],
    save: { kind: 'saved' },
    savedPaths: [],

    loadFonts: async () => {
      if (get().fonts.length > 0) return;
      try {
        const fonts = await window.api.settings.listFonts();
        set({ fonts });
      } catch {
        /* keep empty -> dialog falls back to the curated list */
      }
    },

    load: async () => {
      try {
        const settings = await window.api.settings.get();
        applySettings(settings);
        set({ settings });
      } catch {
        applySettings(DEFAULT_SETTINGS);
      }
    },

    set: async (patch) => {
      // Optimistic apply for instant feedback, then persist.
      const before = get().settings;
      const paths = changedPaths(before, patch);
      const keys = Object.keys(patch) as (keyof AppSettings)[];
      const previous = Object.fromEntries(
        keys.map((k) => [k, (before as unknown as Record<string, unknown>)[k]]),
      ) as Partial<AppSettings>;
      const next = { ...before, ...patch };
      applySettings(next);
      inFlight++;
      set({ settings: next, ...(hasFailure() ? {} : { save: { kind: 'saving' as const } }) });
      try {
        const saved = await window.api.settings.set(patch);
        applySettings(saved);
        set({ settings: saved });
        noteSaved(paths);
        // This save resolves an earlier failure of the same keys.
        const rest = { ...failedPatch } as Record<string, unknown>;
        for (const k of keys) delete rest[k];
        failedPatch = rest as Partial<AppSettings>;
        settle();
        return true;
      } catch (err) {
        // Not written, so not in force: show what main holds for these keys. Reading it back covers two
        // overlapping failed saves of one key, where the value before the later one was never saved either.
        const truth = await readSaved();
        const source = (truth ?? previous) as unknown as Record<string, unknown>;
        const restored = Object.fromEntries(keys.map((k) => [k, source[k]])) as Partial<AppSettings>;
        const reverted = { ...get().settings, ...restored };
        applySettings(reverted);
        set({ settings: reverted });
        failedPatch = { ...failedPatch, ...patch };
        inFlight = Math.max(0, inFlight - 1);
        fail(ipcErrorText(err));
        return false;
      }
    },

    setAgentPermissions: async (permissions, confirmed) => {
      const paths = changedPaths(get().settings, { agentPermissions: permissions }).length > 0 ? ['agentPermissions'] : [];
      inFlight++;
      if (!hasFailure()) set({ save: { kind: 'saving' } });
      try {
        const saved = await window.api.agent.setPermissionDefaults(permissions, confirmed);
        applySettings(saved);
        set({ settings: saved });
        noteSaved(paths);
        failedPermissions = null;
        settle();
        return true;
      } catch (err) {
        // Refused or not written: the shown value stays the saved one.
        failedPermissions = { permissions, confirmed };
        inFlight = Math.max(0, inFlight - 1);
        fail(ipcErrorText(err));
        return false;
      }
    },

    setOpen: (open) =>
      set(
        open
          ? { open, savedPaths: [], ...(get().save.kind === 'failed' ? {} : { save: { kind: 'saved' } }) }
          : { open, openCategory: 'appearance' },
      ),

    openAt: (category) => {
      set({ openCategory: category });
      get().setOpen(true);
    },
  };
});

/** Apply settings on boot and keep in sync with external changes. */
export function initSettingsSync(): () => void {
  void useSettingsStore.getState().load();
  return window.api.events.onSettingsChanged((s) => {
    applySettings(s);
    useSettingsStore.setState({ settings: s });
  });
}
