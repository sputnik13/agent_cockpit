import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, type AppSettings } from '@shared/settings';
import { SCHEMES } from '@shared/schemes';

const state = vi.hoisted(() => ({
  settings: null as unknown as AppSettings,
  savedListeners: new Set<(s: AppSettings) => void>(),
}));

vi.mock('electron', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  const nativeTheme = Object.assign(new Emitter(), { shouldUseDarkColors: true });
  return { nativeTheme };
});

vi.mock('./config', () => ({
  loadSettings: () => state.settings,
  onSettingsSaved: (listener: (s: AppSettings) => void) => {
    state.savedListeners.add(listener);
    return () => state.savedListeners.delete(listener);
  },
}));

const { nativeTheme } = (await import('electron')) as unknown as {
  nativeTheme: EventEmitter & { shouldUseDarkColors: boolean };
};
const {
  applyWindowColors,
  currentWindowColors,
  initialSchemeArgument,
  watchWindowScheme,
  windowColors,
} = await import('./windowScheme');

function fakeWindow(destroyed = false) {
  return {
    isDestroyed: () => destroyed,
    setBackgroundColor: vi.fn(),
    setTitleBarOverlay: vi.fn(),
  };
}

beforeEach(() => {
  state.settings = { ...DEFAULT_SETTINGS };
  state.savedListeners.clear();
  nativeTheme.shouldUseDarkColors = true;
  nativeTheme.removeAllListeners();
});

describe('window colours from the scheme', () => {
  it('are the background, title strip and caption colours of the scheme in force', () => {
    const nord = SCHEMES.nord.ui;
    expect(windowColors({ ...DEFAULT_SETTINGS, colorScheme: 'nord' }, false)).toEqual({
      background: nord.bg,
      titleBar: nord.panel,
      titleBarSymbol: nord.fg,
    });
  });

  it('follow the system with "Match the system" on', () => {
    const matching = {
      ...DEFAULT_SETTINGS,
      matchSystemScheme: true,
      lightScheme: 'github-light' as const,
    };
    expect(windowColors(matching, false).background).toBe(SCHEMES['github-light'].ui.bg);
    expect(windowColors(matching, true).background).toBe(SCHEMES['solarized-dark'].ui.bg);
  });

  it("name the saved scheme and Electron's system reading for a new window", () => {
    state.settings = { ...DEFAULT_SETTINGS, matchSystemScheme: true, darkScheme: 'gruvbox-dark' };
    expect(initialSchemeArgument()).toBe('--cockpit-scheme=gruvbox-dark');
    expect(currentWindowColors().background).toBe(SCHEMES['gruvbox-dark'].ui.bg);
    nativeTheme.shouldUseDarkColors = false;
    expect(initialSchemeArgument()).toBe('--cockpit-scheme=solarized-light');
  });
});

describe('applyWindowColors', () => {
  const colors = windowColors({ ...DEFAULT_SETTINGS, colorScheme: 'graphite' }, true);

  it('sets the background, and the title-bar overlay only when the window has one', () => {
    const plain = fakeWindow();
    applyWindowColors(plain, colors, false);
    expect(plain.setBackgroundColor).toHaveBeenCalledWith(colors.background);
    expect(plain.setTitleBarOverlay).not.toHaveBeenCalled();

    const overlaid = fakeWindow();
    applyWindowColors(overlaid, colors, true);
    expect(overlaid.setTitleBarOverlay).toHaveBeenCalledWith({
      color: colors.titleBar,
      symbolColor: colors.titleBarSymbol,
    });
  });

  it('leaves a destroyed window alone', () => {
    const gone = fakeWindow(true);
    applyWindowColors(gone, colors, true);
    expect(gone.setBackgroundColor).not.toHaveBeenCalled();
  });
});

describe('watchWindowScheme', () => {
  it('repaints every window after a settings save and after a system switch, until stopped', () => {
    const main = fakeWindow();
    const logs = fakeWindow();
    const stop = watchWindowScheme(
      () => [main, logs],
      (win) => win === main,
    );

    for (const listener of state.savedListeners)
      listener({ ...DEFAULT_SETTINGS, colorScheme: 'nord' });
    expect(main.setBackgroundColor).toHaveBeenLastCalledWith(SCHEMES.nord.ui.bg);
    expect(logs.setBackgroundColor).toHaveBeenLastCalledWith(SCHEMES.nord.ui.bg);
    expect(main.setTitleBarOverlay).toHaveBeenCalledTimes(1);
    expect(logs.setTitleBarOverlay).not.toHaveBeenCalled();

    state.settings = { ...DEFAULT_SETTINGS, matchSystemScheme: true };
    nativeTheme.shouldUseDarkColors = false;
    nativeTheme.emit('updated');
    expect(logs.setBackgroundColor).toHaveBeenLastCalledWith(SCHEMES['solarized-light'].ui.bg);

    stop();
    expect(state.savedListeners.size).toBe(0);
    nativeTheme.emit('updated');
    expect(logs.setBackgroundColor).toHaveBeenCalledTimes(2);
  });
});
