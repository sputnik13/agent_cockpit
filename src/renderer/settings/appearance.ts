import { SCHEMES, onUserSchemesChange, type SchemeRecord } from '@shared/schemes';
import { fontStack, type AppSettings } from '@shared/settings';
import { activeScheme, onSystemAppearanceChange, schemeCssVars } from './scheme';

export type AppearanceSettings = Pick<
  AppSettings,
  'colorScheme' | 'matchSystemScheme' | 'lightScheme' | 'darkScheme' | 'fontFamily' | 'fontSize'
>;

/** The settings last applied, so a system light/dark switch can apply them again. */
let applied: AppearanceSettings | null = null;
let unwatchSystem: (() => void) | null = null;
let unwatchUserSchemes: (() => void) | null = null;

/**
 * Apply the colour scheme and font settings to this window's document (docs/design/ui-ux-revamp.md, "Colour
 * schemes"): the scheme in force writes its values as CSS variables on the root (Tailwind's tokens, the Dockview
 * theme, code colours and the depth values read them), `data-theme` names it and `color-scheme` gives native
 * controls its kind; the font variables feed the terminal, code and log surfaces. The main window and the Logs
 * window both use it, so they look the same. With "Match the system" on, a system switch applies it again, and so
 * does a change of the user schemes (package 18).
 */
export function applyAppearance(s: AppearanceSettings): void {
  applied = s;
  if (!unwatchSystem) unwatchSystem = onSystemAppearanceChange(() => applied && applyAppearance(applied));
  // A user scheme file loading (or going) can change the scheme in force without a settings change.
  if (!unwatchUserSchemes) unwatchUserSchemes = onUserSchemesChange(() => applied && applyAppearance(applied));
  applyScheme(activeScheme(s));
  const root = document.documentElement;
  root.style.setProperty('--font-mono', fontStack(s.fontFamily));
  root.style.setProperty('--mono-size', `${s.fontSize}px`);
}

function applyScheme(scheme: SchemeRecord): void {
  const root = document.documentElement;
  root.setAttribute('data-theme', scheme.id);
  root.style.colorScheme = scheme.kind;
  for (const [name, value] of Object.entries(schemeCssVars(scheme))) root.style.setProperty(name, value);
}

/**
 * Paint in the scheme main named when it created this window (`window.api.settings.initialScheme`), before the
 * settings arrive, so a window in a scheme other than the stylesheet's default does not first paint in that default.
 * Does nothing when main named none; {@link applyAppearance} takes over once the settings load.
 */
export function applyInitialScheme(): void {
  const id = typeof window !== 'undefined' ? window.api?.settings?.initialScheme : undefined;
  if (id && SCHEMES[id]) applyScheme(SCHEMES[id]);
}

/** Forget what was applied and stop watching the system (tests). */
export function resetAppearanceForTest(): void {
  unwatchSystem?.();
  unwatchSystem = null;
  unwatchUserSchemes?.();
  unwatchUserSchemes = null;
  applied = null;
}
