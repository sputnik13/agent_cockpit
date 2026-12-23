/**
 * Native window colours from the colour scheme (docs/design/ui-ux-revamp.md, "Colour schemes", Window background):
 * the background a window shows before its page paints (and while it resizes), and on Windows the title-bar overlay
 * behind the caption buttons, which sits over the renderer's title strip (`bg-panel`). Both follow the scheme in
 * force, so there is no flash of another colour at startup and none after a scheme or system change.
 */
import { nativeTheme, type BrowserWindow } from 'electron';
import { DEFAULT_SCHEME_ID, INITIAL_SCHEME_SWITCH, SCHEMES, isSchemeId, resolveSchemeId, schemeRecord, type AnySchemeId } from '@shared/schemes';
import type { AppSettings } from '@shared/settings';
import { loadSettings, onSettingsSaved } from './config';

export interface WindowColors {
  /** The page background (`--color-bg`). */
  background: string;
  /** The title strip (`--color-panel`) and the caption symbols on it (`--color-fg`). */
  titleBar: string;
  titleBarSymbol: string;
}

type SchemeSettings = Pick<
  AppSettings,
  'colorScheme' | 'matchSystemScheme' | 'lightScheme' | 'darkScheme'
>;

function colorsOf(id: AnySchemeId): WindowColors {
  // A user scheme (package 18) is held in the shared registry once its file has loaded; resolveSchemeId never names
  // one that is not, so the fallback only guards a registry replaced in between.
  const { ui } = schemeRecord(id) ?? SCHEMES[DEFAULT_SCHEME_ID];
  return { background: ui.bg, titleBar: ui.panel, titleBarSymbol: ui.fg };
}

/** The colours of the scheme in force for `settings`, with the system showing dark or not. */
export function windowColors(settings: SchemeSettings, systemDark: boolean): WindowColors {
  return colorsOf(resolveSchemeId(settings, systemDark));
}

/** The scheme in force now: the saved settings and the system appearance as Electron reports it. */
export function currentSchemeId(): AnySchemeId {
  return resolveSchemeId(loadSettings(), nativeTheme.shouldUseDarkColors);
}

/**
 * The command-line switch that lets a new window's page paint in the scheme in force (read by the preload). A user
 * scheme is not named there (the preload knows only built-in records): the page paints the stylesheet's default until
 * the settings and the user schemes arrive, a moment later, while the native background is already the user scheme's.
 */
export function initialSchemeArgument(): string {
  const id = currentSchemeId();
  return `${INITIAL_SCHEME_SWITCH}${isSchemeId(id) ? id : ''}`;
}

/** The colours now: the saved settings and the system appearance as Electron reports it. */
export function currentWindowColors(): WindowColors {
  return colorsOf(currentSchemeId());
}

/** What {@link applyWindowColors} needs of a window. */
export type ColourableWindow = Pick<BrowserWindow, 'isDestroyed' | 'setBackgroundColor'> &
  Partial<Pick<BrowserWindow, 'setTitleBarOverlay'>>;

/**
 * Paint `win`'s native colours. The title-bar overlay exists only on a Windows window created with one (the main
 * window); elsewhere `titleBarOverlay` is false and nothing is set.
 */
export function applyWindowColors(
  win: ColourableWindow,
  colors: WindowColors,
  titleBarOverlay: boolean,
): void {
  if (win.isDestroyed()) return;
  win.setBackgroundColor(colors.background);
  if (titleBarOverlay && win.setTitleBarOverlay) {
    win.setTitleBarOverlay({ color: colors.titleBar, symbolColor: colors.titleBarSymbol });
  }
}

/**
 * Keep every open window's native colours on the scheme: after a settings change is written, and when the system
 * switches between light and dark (which moves the scheme in force while "Match the system" is on).
 * `titleBarOverlay(win)` says whether a window has an overlay to paint.
 */
export function watchWindowScheme(
  windows: () => ColourableWindow[],
  titleBarOverlay: (win: ColourableWindow) => boolean,
): () => void {
  const repaint = (colors: WindowColors): void => {
    for (const win of windows()) applyWindowColors(win, colors, titleBarOverlay(win));
  };
  const offSaved = onSettingsSaved((settings) =>
    repaint(windowColors(settings, nativeTheme.shouldUseDarkColors)),
  );
  const onSystem = (): void => repaint(currentWindowColors());
  nativeTheme.on('updated', onSystem);
  return () => {
    offSaved();
    nativeTheme.off('updated', onSystem);
  };
}
