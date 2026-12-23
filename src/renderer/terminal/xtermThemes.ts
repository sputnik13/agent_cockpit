import type { ITheme } from '@xterm/xterm';
import { SCHEMES, type SchemeId, type SchemeRecord } from '@shared/schemes';
import type { AppSettings } from '@shared/settings';
import { activeScheme } from '../settings/scheme';

const ANSI_KEYS = [
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite',
] as const;

/** A scheme's terminal palette as an xterm theme, selected-text colour included. */
export function xtermThemeOf(scheme: SchemeRecord): ITheme {
  const t = scheme.terminal;
  const theme: ITheme = {
    background: t.bg,
    foreground: t.fg,
    cursor: t.cursor,
    cursorAccent: t.bg,
    selectionBackground: t.selection,
    selectionForeground: t.selectionFg,
  };
  ANSI_KEYS.forEach((key, i) => {
    theme[key] = t.ansi[i];
  });
  return theme;
}

/** Concrete terminal palettes, one per scheme, shared by xterm and the wterm Ghostty adapter. */
export const XTERM_THEMES: Record<SchemeId, ITheme> = Object.fromEntries(
  Object.values(SCHEMES).map((s) => [s.id, xtermThemeOf(s)]),
) as Record<SchemeId, ITheme>;

export type TerminalAppearance = Pick<AppSettings, 'colorScheme' | 'matchSystemScheme' | 'lightScheme' | 'darkScheme'>;

/** Themes of user schemes, built once per record (a re-read file is a new record). */
const userThemes = new WeakMap<SchemeRecord, ITheme>();

/** The xterm theme of the scheme in force (a built-in's from the table, a user scheme's built from its record). */
export function xtermThemeFor(settings: TerminalAppearance): ITheme {
  const scheme = activeScheme(settings);
  const builtIn = (XTERM_THEMES as Partial<Record<string, ITheme>>)[scheme.id];
  if (builtIn && SCHEMES[scheme.id as SchemeId] === scheme) return builtIn;
  let theme = userThemes.get(scheme);
  if (!theme) {
    theme = xtermThemeOf(scheme);
    userThemes.set(scheme, theme);
  }
  return theme;
}

/**
 * xterm's minimum contrast ratio for the scheme in force: High Contrast raises text a program colours itself to its
 * record's ratio; every other scheme leaves colours as the program chose (xterm's default, 1).
 */
export function minimumContrastRatioFor(settings: TerminalAppearance): number {
  return activeScheme(settings).terminal.minimumContrastRatio ?? 1;
}
