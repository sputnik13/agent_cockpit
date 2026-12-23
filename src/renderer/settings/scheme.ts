/**
 * The colour scheme in this window (docs/design/ui-ux-revamp.md, "Colour schemes"): which record is in force given
 * the settings and the system appearance, and the CSS variables the apply step writes for it. No store here, so the
 * terminals and the apply step can use it without a cycle; {@link useSchemeId} is the React side.
 */
import {
  KIND_DEPTH,
  getUserSchemesVersion,
  isUserSchemeId,
  resolveScheme,
  resolveSchemeId,
  type AnySchemeId,
  type SchemeChoice,
  type SchemeRecord,
} from '@shared/schemes';

const DARK_QUERY = '(prefers-color-scheme: dark)';

function darkQuery(): MediaQueryList | null {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(DARK_QUERY)
    : null;
}

/**
 * Whether the system shows dark now. Electron answers the media query from the system appearance (the main process
 * reads the same through `nativeTheme`). Without a media query (a test environment) the answer is dark, the app's
 * default kind.
 */
export function systemIsDark(): boolean {
  const query = darkQuery();
  return query ? query.matches : true;
}

/** Call `listener` when the system switches between light and dark. Returns the unsubscribe. */
export function onSystemAppearanceChange(listener: () => void): () => void {
  const query = darkQuery();
  if (!query) return () => {};
  query.addEventListener('change', listener);
  return () => query.removeEventListener('change', listener);
}

/** The scheme in force in this window now. */
export function activeSchemeId(choice: SchemeChoice): AnySchemeId {
  return resolveSchemeId(choice, systemIsDark());
}

/**
 * A key that changes whenever what a scheme id draws changes: the id itself for a built-in scheme, the id and the
 * user schemes' version for a user scheme (a file edited and read again keeps its id but not its colours). Surfaces
 * that apply a scheme once and keep it (terminals, Mermaid) key on this, not on the id.
 */
export function schemeKeyOf(id: AnySchemeId): string {
  return isUserSchemeId(id) ? `${id}@${getUserSchemesVersion()}` : id;
}

export function activeSchemeKey(choice: SchemeChoice): string {
  return schemeKeyOf(activeSchemeId(choice));
}

export function activeScheme(choice: SchemeChoice): SchemeRecord {
  return resolveScheme(choice, systemIsDark());
}

/**
 * The CSS variables a scheme sets on the document root: every `--color-*` token Tailwind's utilities and the
 * Dockview theme read, the host hues, the `--syn-*` code colours, the 16 terminal colours (`--ansi-0` to `--ansi-15`,
 * for DOM surfaces that draw terminal text, such as the mux copy overlay) and the depth values of its kind.
 */
export function schemeCssVars(scheme: SchemeRecord): Record<string, string> {
  const { ui, syntax, terminal } = scheme;
  const depth = KIND_DEPTH[scheme.kind];
  const vars: Record<string, string> = {
    '--color-bg': ui.bg,
    '--color-panel': ui.panel,
    '--color-panel-2': ui.panel2,
    '--color-elev': ui.elev,
    '--color-fg-strong': ui.fgStrong,
    '--color-fg': ui.fg,
    '--color-dim': ui.dim,
    '--color-muted': ui.muted,
    '--color-accent': ui.accent,
    '--color-on-accent': ui.onAccent,
    '--color-focus': ui.focus,
    '--color-edge': ui.edge,
    '--color-edge-strong': ui.edgeStrong,
    '--color-control-edge': ui.controlEdge,
    '--color-added': ui.added,
    '--color-removed': ui.removed,
    '--color-warn': ui.warn,
    '--color-info': ui.info,
    '--color-scrim': depth.scrim,
    '--elevation-menu': depth.elevationMenu,
    '--elevation-dialog': depth.elevationDialog,
    '--syn-keyword': syntax.keyword,
    '--syn-string': syntax.string,
    '--syn-number': syntax.number,
    '--syn-comment': syntax.comment,
    '--syn-function': syntax.func,
    '--syn-type': syntax.type,
    '--syn-constant': syntax.constant,
  };
  ui.host.forEach((hue, i) => {
    vars[`--color-host-${i + 1}`] = hue;
  });
  terminal.ansi.forEach((colour, i) => {
    vars[`--ansi-${i}`] = colour;
  });
  return vars;
}
