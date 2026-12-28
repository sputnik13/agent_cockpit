/**
 * Native window colours from the colour scheme (docs/design/ui-ux-revamp.md, "Colour schemes", Window background):
 * the background a window shows before its page paints (and while it resizes). It follows the scheme in force, so
 * there is no flash of another colour at startup and none after a scheme or system change.
 */
import { nativeTheme, type BrowserWindow } from 'electron';
import { DEFAULT_SCHEME_ID, INITIAL_SCHEME_SWITCH, SCHEMES, isSchemeId, resolveSchemeId, schemeRecord, type AnySchemeId } from '@shared/schemes';
import type { AppSettings } from '@shared/settings';
import { loadSettings, onSettingsSaved } from './config';

export interface WindowColors {
  /** The page background (`--color-bg`). */
  background: string;
}

type SchemeSettings = Pick<
  AppSettings,
  'colorScheme' | 'matchSystemScheme' | 'lightScheme' | 'darkScheme'
>;

function colorsOf(id: AnySchemeId): WindowColors {
  // A user scheme (package 18) is held in the shared registry once its file has loaded; resolveSchemeId never names
  // one that is not, so the fallback only guards a registry replaced in between.
  const { ui } = schemeRecord(id) ?? SCHEMES[DEFAULT_SCHEME_ID];
  return { background: ui.bg };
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
export type ColourableWindow = Pick<BrowserWindow, 'isDestroyed' | 'setBackgroundColor'>;

/** Paint `win`'s native colours. */
export function applyWindowColors(win: ColourableWindow, colors: WindowColors): void {
  if (win.isDestroyed()) return;
  win.setBackgroundColor(colors.background);
}

/**
 * Keep every open window's native colours on the scheme: after a settings change is written, and when the system
 * switches between light and dark (which moves the scheme in force while "Match the system" is on).
 */
export function watchWindowScheme(windows: () => ColourableWindow[]): () => void {
  const repaint = (colors: WindowColors): void => {
    for (const win of windows()) applyWindowColors(win, colors);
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
