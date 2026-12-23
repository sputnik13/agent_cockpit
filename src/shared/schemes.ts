/**
 * Colour schemes as data (docs/design/ui-ux-revamp.md, "Colour schemes"). A scheme is one record of values for the
 * same roles: the interface tokens, the seven code colours and the terminal palette. Adding a scheme adds a record
 * here and no CSS: the renderer's apply step writes a record's values as CSS variables, the terminals build their
 * theme from it, and the main process reads its background for a window's first paint.
 *
 * The values are the reviewed records in design/mockups/ux-revamp/schemes.json (schemes.test.ts keeps the two
 * equal), plus `minimumContrastRatio` for High Contrast's terminal. Pure data: no DOM, no Electron, so the main
 * process and the renderer share it.
 */

export type SchemeId =
  | 'solarized-dark'
  | 'graphite'
  | 'nord'
  | 'gruvbox-dark'
  | 'solarized-light'
  | 'github-light'
  | 'high-contrast'
  | 'solarized-dark-classic';

/**
 * A user-made scheme's id (package 18): `user:` and the id its file names. The prefix keeps every user id apart from
 * the built-in ids, so a file can never stand in for a built-in scheme, and an older build reads a stored user id as
 * unknown and falls back (it has no scheme by that name).
 */
export type UserSchemeId = `user:${string}`;

/** A built-in or a user-made scheme's id: what the settings may store. */
export type AnySchemeId = SchemeId | UserSchemeId;

/** Whether a scheme is drawn light on dark or dark on light (native `color-scheme`, shadows, the legacy setting). */
export type SchemeKind = 'dark' | 'light';

/** Interface roles; each is one `--color-*` token (`panel2` is `--color-panel-2`, `fgStrong` `--color-fg-strong`). */
export interface SchemeUi {
  bg: string;
  panel: string;
  panel2: string;
  elev: string;
  fgStrong: string;
  fg: string;
  dim: string;
  muted: string;
  accent: string;
  onAccent: string;
  focus: string;
  edge: string;
  edgeStrong: string;
  controlEdge: string;
  added: string;
  removed: string;
  warn: string;
  info: string;
  /** The four host identity hues (`--color-host-1` to `--color-host-4`). */
  host: [string, string, string, string];
}

/** Code colours (`--syn-*`). */
export interface SchemeSyntax {
  keyword: string;
  string: string;
  number: string;
  comment: string;
  func: string;
  type: string;
  constant: string;
}

export interface SchemeTerminal {
  bg: string;
  fg: string;
  cursor: string;
  selection: string;
  /** Text drawn on the selection. */
  selectionFg: string;
  /** The 16 ANSI colours: black, red, green, yellow, blue, magenta, cyan, white, then the bright eight. */
  ansi: string[];
  /** xterm's minimum contrast ratio for text a program colours itself; only High Contrast sets it. */
  minimumContrastRatio?: number;
}

export interface SchemeRecord {
  id: AnySchemeId;
  label: string;
  kind: SchemeKind;
  /** Where the palette comes from and how it was adjusted. */
  origin: string;
  ui: SchemeUi;
  syntax: SchemeSyntax;
  terminal: SchemeTerminal;
}

export const SCHEMES: Record<SchemeId, SchemeRecord & { id: SchemeId }> = {
  'solarized-dark': {
    id: 'solarized-dark',
    label: 'Solarized Dark',
    kind: 'dark',
    origin: 'Solarized, with text and status roles raised to meet AA on its own backgrounds',
    ui: {
      bg: '#002b36',
      panel: '#073642',
      panel2: '#0a3a47',
      elev: '#0d4150',
      fgStrong: '#eee8d5',
      fg: '#c3cdcb',
      dim: '#9ba9a9',
      muted: '#586e75',
      accent: '#45a4ed',
      onAccent: '#002b36',
      focus: '#45a4ed',
      edge: '#124451',
      edgeStrong: '#1c5565',
      controlEdge: '#538696',
      added: '#a3b83a',
      removed: '#fe897c',
      warn: '#d3a738',
      info: '#45a4ed',
      host: ['#8f96ec', '#3baea4', '#ff67a9', '#fb7748'],
    },
    syntax: {
      keyword: '#97ac29',
      string: '#41b2a9',
      number: '#fe73ae',
      comment: '#8ea5ad',
      func: '#4aa9f2',
      type: '#c89c29',
      constant: '#fe7d4f',
    },
    terminal: {
      bg: '#002b36',
      fg: '#93a1a1',
      cursor: '#93a1a1',
      selection: '#0d4150',
      selectionFg: '#eee8d5',
      ansi: [
        '#073642',
        '#dc322f',
        '#859900',
        '#b58900',
        '#268bd2',
        '#d33682',
        '#2aa198',
        '#eee8d5',
        '#586e75',
        '#cb4b16',
        '#5e747b',
        '#657b83',
        '#839496',
        '#6c71c4',
        '#93a1a1',
        '#fdf6e3',
      ],
    },
  },
  graphite: {
    id: 'graphite',
    label: 'Graphite',
    kind: 'dark',
    origin: 'Original: neutral grey surfaces, soft desaturated accents',
    ui: {
      bg: '#1b1d20',
      panel: '#222528',
      panel2: '#282b2f',
      elev: '#31353b',
      fgStrong: '#eceef1',
      fg: '#c5c9cf',
      dim: '#969ea8',
      muted: '#666d76',
      accent: '#7aa2d6',
      onAccent: '#1b1d20',
      focus: '#7aa2d6',
      edge: '#2c3035',
      edgeStrong: '#3a3f46',
      controlEdge: '#717985',
      added: '#8fb573',
      removed: '#eb857e',
      warn: '#d6a85c',
      info: '#7aa2d6',
      host: ['#b294d6', '#62b6b0', '#d68fb0', '#d9925e'],
    },
    syntax: {
      keyword: '#b294d6',
      string: '#8fb573',
      number: '#d9925e',
      comment: '#9098a2',
      func: '#7aa2d6',
      type: '#62b6b0',
      constant: '#d6a85c',
    },
    terminal: {
      bg: '#1b1d20',
      fg: '#c5c9cf',
      cursor: '#c5c9cf',
      selection: '#3a4450',
      selectionFg: '#eceef1',
      ansi: [
        '#222528',
        '#e07b76',
        '#8fb573',
        '#d6a85c',
        '#7aa2d6',
        '#b294d6',
        '#62b6b0',
        '#c5c9cf',
        '#666d76',
        '#f09a95',
        '#a9cc8e',
        '#e8c07c',
        '#9bbbe6',
        '#c8afe6',
        '#84cdc7',
        '#eceef1',
      ],
    },
  },
  nord: {
    id: 'nord',
    label: 'Nord',
    kind: 'dark',
    origin: 'Nord by Arctic Ice Studio',
    ui: {
      bg: '#2e3440',
      panel: '#343b48',
      panel2: '#3b4252',
      elev: '#434c5e',
      fgStrong: '#eceff4',
      fg: '#d8dee9',
      dim: '#b3bccd',
      muted: '#6d7a94',
      accent: '#88c0d0',
      onAccent: '#2e3440',
      focus: '#88c0d0',
      edge: '#3b4252',
      edgeStrong: '#4c566a',
      controlEdge: '#7f8da6',
      added: '#b1cd9a',
      removed: '#ffafb4',
      warn: '#ebcb8b',
      info: '#88c0d0',
      host: ['#c9a2c2', '#8fbcbb', '#e89d85', '#90b1d1'],
    },
    syntax: {
      keyword: '#98b9d9',
      string: '#a3be8c',
      number: '#d1aaca',
      comment: '#a8b6d1',
      func: '#88c0d0',
      type: '#91bebd',
      constant: '#f0a48d',
    },
    terminal: {
      bg: '#2e3440',
      fg: '#d8dee9',
      cursor: '#d8dee9',
      selection: '#434c5e',
      selectionFg: '#eceff4',
      ansi: [
        '#3b4252',
        '#bf616a',
        '#a3be8c',
        '#ebcb8b',
        '#81a1c1',
        '#b48ead',
        '#88c0d0',
        '#e5e9f0',
        '#4c566a',
        '#bf616a',
        '#a3be8c',
        '#ebcb8b',
        '#81a1c1',
        '#b48ead',
        '#8fbcbb',
        '#eceff4',
      ],
    },
  },
  'gruvbox-dark': {
    id: 'gruvbox-dark',
    label: 'Gruvbox Dark',
    kind: 'dark',
    origin: 'Gruvbox by Pavel Pertsev (medium contrast)',
    ui: {
      bg: '#282828',
      panel: '#32302f',
      panel2: '#3c3836',
      elev: '#504945',
      fgStrong: '#fbf1c7',
      fg: '#ebdbb2',
      dim: '#c8b8a3',
      muted: '#7c6f64',
      accent: '#88aa9d',
      onAccent: '#282828',
      focus: '#88aa9d',
      edge: '#3c3836',
      edgeStrong: '#504945',
      controlEdge: '#928374',
      added: '#babd29',
      removed: '#ff9a88',
      warn: '#fabd2f',
      info: '#88aa9d',
      host: ['#da8ca1', '#8ec07c', '#fe8019', '#8fa8d8'],
    },
    syntax: {
      keyword: '#fe806d',
      string: '#b8bb26',
      number: '#dd8fa4',
      comment: '#b3a393',
      func: '#8ec07c',
      type: '#fabd2f',
      constant: '#ff852c',
    },
    terminal: {
      bg: '#282828',
      fg: '#ebdbb2',
      cursor: '#ebdbb2',
      selection: '#504945',
      selectionFg: '#fbf1c7',
      ansi: [
        '#282828',
        '#d73128',
        '#98971a',
        '#d79921',
        '#458588',
        '#b16286',
        '#689d6a',
        '#a89984',
        '#928374',
        '#fb4934',
        '#b8bb26',
        '#fabd2f',
        '#83a598',
        '#d3869b',
        '#8ec07c',
        '#ebdbb2',
      ],
    },
  },
  'solarized-light': {
    id: 'solarized-light',
    label: 'Solarized Light',
    kind: 'light',
    origin: 'Solarized, with text and status roles darkened to meet AA on its own backgrounds',
    ui: {
      bg: '#fdf6e3',
      panel: '#eee8d5',
      panel2: '#e7e0cd',
      elev: '#ddd6c1',
      fgStrong: '#073642',
      fg: '#2f444b',
      dim: '#4a6067',
      muted: '#93a1a1',
      accent: '#0068a5',
      onAccent: '#fdf6e3',
      focus: '#0068a5',
      edge: '#ddd6c1',
      edgeStrong: '#cabf9f',
      controlEdge: '#748181',
      added: '#525e02',
      removed: '#af0010',
      warn: '#715500',
      info: '#0068a5',
      host: ['#575bab', '#076f68', '#bc196f', '#b23c04'],
    },
    syntax: {
      keyword: '#586501',
      string: '#006c65',
      number: '#b7106b',
      comment: '#546161',
      func: '#05649d',
      type: '#795b03',
      constant: '#aa3700',
    },
    terminal: {
      bg: '#fdf6e3',
      fg: '#586e75',
      cursor: '#586e75',
      selection: '#eee8d5',
      selectionFg: '#073642',
      ansi: [
        '#073642',
        '#dc322f',
        '#849708',
        '#b38808',
        '#268bd2',
        '#d33682',
        '#259e95',
        '#eee8d5',
        '#002b36',
        '#cb4b16',
        '#586e75',
        '#657b83',
        '#829294',
        '#6c71c4',
        '#829090',
        '#fdf6e3',
      ],
    },
  },
  'github-light': {
    id: 'github-light',
    label: 'GitHub Light',
    kind: 'light',
    origin: 'GitHub Primer light colours',
    ui: {
      bg: '#ffffff',
      panel: '#f6f8fa',
      panel2: '#eff2f5',
      elev: '#e6eaef',
      fgStrong: '#010409',
      fg: '#1f2328',
      dim: '#59636e',
      muted: '#818b98',
      accent: '#0969da',
      onAccent: '#ffffff',
      focus: '#0969da',
      edge: '#d8dee4',
      edgeStrong: '#d0d7de',
      controlEdge: '#818b98',
      added: '#00732c',
      removed: '#c20a23',
      warn: '#875a03',
      info: '#0969da',
      host: ['#814edd', '#167980', '#bd3787', '#b94c04'],
    },
    syntax: {
      keyword: '#c81728',
      string: '#0a3069',
      number: '#0550ae',
      comment: '#5d666f',
      func: '#7844d3',
      type: '#953800',
      constant: '#0550ae',
    },
    terminal: {
      bg: '#ffffff',
      fg: '#1f2328',
      cursor: '#1f2328',
      selection: '#cfe3fb',
      selectionFg: '#010409',
      ansi: [
        '#24292f',
        '#cf222e',
        '#116329',
        '#4d2d00',
        '#0969da',
        '#8250df',
        '#1b7c83',
        '#6e7781',
        '#57606a',
        '#a40e26',
        '#1a7f37',
        '#633c01',
        '#218bff',
        '#a475f9',
        '#3192aa',
        '#8c959f',
      ],
    },
  },
  'high-contrast': {
    id: 'high-contrast',
    label: 'High Contrast',
    kind: 'dark',
    origin:
      'Original: black surfaces, white text, strong borders; every text role at 7:1 or better',
    ui: {
      bg: '#000000',
      panel: '#0b0b0b',
      panel2: '#161616',
      elev: '#262626',
      fgStrong: '#ffffff',
      fg: '#ffffff',
      dim: '#d0d0d0',
      muted: '#a6a6a6',
      accent: '#6cb6ff',
      onAccent: '#000000',
      focus: '#ffd33d',
      edge: '#5c5c5c',
      edgeStrong: '#9a9a9a',
      controlEdge: '#c8c8c8',
      added: '#56d364',
      removed: '#ff7b72',
      warn: '#ffab45',
      info: '#6cb6ff',
      host: ['#d2a8ff', '#56d4dd', '#ff9bce', '#c8e64c'],
    },
    syntax: {
      keyword: '#d2a8ff',
      string: '#7ee787',
      number: '#ffab45',
      comment: '#b0b0b0',
      func: '#6cb6ff',
      type: '#56d4dd',
      constant: '#f2cc60',
    },
    terminal: {
      bg: '#000000',
      fg: '#ffffff',
      cursor: '#ffffff',
      selection: '#264f78',
      selectionFg: '#ffffff',
      ansi: [
        '#000000',
        '#ff7b72',
        '#56d364',
        '#f2cc60',
        '#6cb6ff',
        '#d2a8ff',
        '#56d4dd',
        '#e6e6e6',
        '#a6a6a6',
        '#ffa198',
        '#7ee787',
        '#ffdf5d',
        '#a5d6ff',
        '#e2c5ff',
        '#b3f0ff',
        '#ffffff',
      ],
      minimumContrastRatio: 7,
    },
  },
  'solarized-dark-classic': {
    id: 'solarized-dark-classic',
    label: 'Solarized Dark (classic)',
    kind: 'dark',
    origin: 'Solarized by Ethan Schoonover; the values the app ships today',
    ui: {
      bg: '#002b36',
      panel: '#073642',
      panel2: '#0a3a47',
      elev: '#0d4150',
      fgStrong: '#93a1a1',
      fg: '#93a1a1',
      dim: '#586e75',
      muted: '#43585f',
      accent: '#268bd2',
      onAccent: '#ffffff',
      focus: '#268bd2',
      edge: '#0f3e4b',
      edgeStrong: '#164b5a',
      controlEdge: '#164b5a',
      added: '#859900',
      removed: '#dc322f',
      warn: '#b58900',
      info: '#268bd2',
      host: ['#6c71c4', '#2aa198', '#d33682', '#cb4b16'],
    },
    syntax: {
      keyword: '#859900',
      string: '#2aa198',
      number: '#d33682',
      comment: '#586e75',
      func: '#268bd2',
      type: '#b58900',
      constant: '#cb4b16',
    },
    terminal: {
      bg: '#002b36',
      fg: '#93a1a1',
      cursor: '#93a1a1',
      selection: '#0d4150',
      selectionFg: '#93a1a1',
      ansi: [
        '#073642',
        '#dc322f',
        '#859900',
        '#b58900',
        '#268bd2',
        '#d33682',
        '#2aa198',
        '#eee8d5',
        '#586e75',
        '#cb4b16',
        '#586e75',
        '#657b83',
        '#839496',
        '#6c71c4',
        '#93a1a1',
        '#fdf6e3',
      ],
    },
  },
};

/** Every scheme, in the order Preferences shows them: the dark ones, then the light ones, High Contrast and classic. */
export const SCHEME_IDS: SchemeId[] = Object.keys(SCHEMES) as SchemeId[];

/** The default scheme (open decision 1: the tuned Solarized Dark). */
export const DEFAULT_SCHEME_ID: SchemeId = 'solarized-dark';
/** What "Match the system" uses until the user picks its light and dark schemes. */
export const DEFAULT_LIGHT_SCHEME_ID: SchemeId = 'solarized-light';
export const DEFAULT_DARK_SCHEME_ID: SchemeId = 'solarized-dark';

export function isSchemeId(value: unknown): value is SchemeId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(SCHEMES, value);
}

// ---- User-made schemes (package 18) ----

export const USER_SCHEME_PREFIX = 'user:';
/** The id part of a user scheme file: a lower-case slug of 1 to 40 letters, digits and dashes. */
export const USER_SCHEME_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** The most user schemes held at once (the loader reads no more files than this). */
export const MAX_USER_SCHEMES = 24;
/** The longest label a scheme may have. */
export const MAX_SCHEME_LABEL = 40;

/** A well-formed user scheme id, loaded or not. */
export function isUserSchemeId(value: unknown): value is UserSchemeId {
  return (
    typeof value === 'string' &&
    value.startsWith(USER_SCHEME_PREFIX) &&
    USER_SCHEME_SLUG_RE.test(value.slice(USER_SCHEME_PREFIX.length))
  );
}

/**
 * An id the settings keep as written: a built-in id, or a well-formed user id even when its file is not loaded now
 * (a file being edited, or removed), so the choice survives and resolution falls back until the file is good.
 */
export function isStoredSchemeId(value: unknown): value is AnySchemeId {
  return isSchemeId(value) || isUserSchemeId(value);
}

const HEX_COLOUR_RE = /^#[0-9a-f]{6}$/;
/** Text a label may not hold: control, format (bidi, zero-width) and line or paragraph separator characters. */
export const UNSAFE_TEXT_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

const UI_KEYS = [
  'bg', 'panel', 'panel2', 'elev', 'fgStrong', 'fg', 'dim', 'muted', 'accent', 'onAccent', 'focus', 'edge',
  'edgeStrong', 'controlEdge', 'added', 'removed', 'warn', 'info',
] as const satisfies ReadonlyArray<Exclude<keyof SchemeUi, 'host'>>;
const SYNTAX_KEYS = ['keyword', 'string', 'number', 'comment', 'func', 'type', 'constant'] as const satisfies ReadonlyArray<
  keyof SchemeSyntax
>;
const TERMINAL_COLOUR_KEYS = ['bg', 'fg', 'cursor', 'selection', 'selectionFg'] as const satisfies ReadonlyArray<
  Exclude<keyof SchemeTerminal, 'ansi' | 'minimumContrastRatio'>
>;
export const SCHEME_UI_KEYS: readonly string[] = UI_KEYS;
export const SCHEME_SYNTAX_KEYS: readonly string[] = SYNTAX_KEYS;
export const SCHEME_TERMINAL_COLOUR_KEYS: readonly string[] = TERMINAL_COLOUR_KEYS;

const isHex = (v: unknown): v is string => typeof v === 'string' && HEX_COLOUR_RE.test(v);

/**
 * Whether a record is safe to apply: every colour a `#rrggbb` value (nothing a CSS variable could read as a function,
 * a `url()` or another property), a bounded plain label, a known kind, exactly four host hues and sixteen terminal
 * colours. A second line of defence: the loader already built the record from a strictly checked file, and the
 * renderer checks again what main sends before any value reaches a style.
 */
export function isSafeSchemeRecord(r: unknown): r is SchemeRecord {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return false;
  const rec = r as Partial<Record<keyof SchemeRecord, unknown>>;
  if (!isStoredSchemeId(rec.id)) return false;
  if (typeof rec.label !== 'string' || rec.label.length === 0 || rec.label.length > MAX_SCHEME_LABEL || UNSAFE_TEXT_RE.test(rec.label))
    return false;
  if (rec.kind !== 'dark' && rec.kind !== 'light') return false;
  if (typeof rec.origin !== 'string' || rec.origin.length > 200 || UNSAFE_TEXT_RE.test(rec.origin)) return false;
  const ui = rec.ui as Record<string, unknown> | undefined;
  const syntax = rec.syntax as Record<string, unknown> | undefined;
  const term = rec.terminal as Record<string, unknown> | undefined;
  if (!ui || !syntax || !term || typeof ui !== 'object' || typeof syntax !== 'object' || typeof term !== 'object') return false;
  if (!UI_KEYS.every((k) => isHex(ui[k]))) return false;
  if (!Array.isArray(ui['host']) || ui['host'].length !== 4 || !ui['host'].every(isHex)) return false;
  if (!SYNTAX_KEYS.every((k) => isHex(syntax[k]))) return false;
  if (!TERMINAL_COLOUR_KEYS.every((k) => isHex(term[k]))) return false;
  if (!Array.isArray(term['ansi']) || term['ansi'].length !== 16 || !term['ansi'].every(isHex)) return false;
  const mcr = term['minimumContrastRatio'];
  if (mcr !== undefined && !(typeof mcr === 'number' && Number.isFinite(mcr) && mcr >= 1 && mcr <= 21)) return false;
  return true;
}

let userSchemes: ReadonlyMap<UserSchemeId, SchemeRecord> = new Map();
let userSchemesVersion = 0;
const userSchemeListeners = new Set<() => void>();

/**
 * Hold these user schemes (replacing the ones held). A record that is not a user id or not safe is dropped, as are
 * a repeated id and any past {@link MAX_USER_SCHEMES}. Each record is copied, so a caller cannot change it later.
 */
export function setUserSchemes(records: readonly unknown[]): void {
  const next = new Map<UserSchemeId, SchemeRecord>();
  for (const r of records) {
    if (next.size >= MAX_USER_SCHEMES) break;
    if (!isSafeSchemeRecord(r) || !isUserSchemeId(r.id) || next.has(r.id)) continue;
    next.set(r.id, copyRecord(r));
  }
  userSchemes = next;
  userSchemesVersion += 1;
  for (const l of [...userSchemeListeners]) {
    try {
      l();
    } catch {
      /* a listener never breaks the others */
    }
  }
}

function copyRecord(r: SchemeRecord): SchemeRecord {
  const ui = Object.fromEntries(UI_KEYS.map((k) => [k, r.ui[k]])) as Omit<SchemeUi, 'host'>;
  const syntax = Object.fromEntries(SYNTAX_KEYS.map((k) => [k, r.syntax[k]])) as unknown as SchemeSyntax;
  const terminal: SchemeTerminal = {
    bg: r.terminal.bg,
    fg: r.terminal.fg,
    cursor: r.terminal.cursor,
    selection: r.terminal.selection,
    selectionFg: r.terminal.selectionFg,
    ansi: [...r.terminal.ansi],
  };
  if (r.terminal.minimumContrastRatio !== undefined) terminal.minimumContrastRatio = r.terminal.minimumContrastRatio;
  return {
    id: r.id,
    label: r.label,
    kind: r.kind,
    origin: r.origin,
    ui: { ...ui, host: [r.ui.host[0], r.ui.host[1], r.ui.host[2], r.ui.host[3]] },
    syntax,
    terminal,
  };
}

/** The user schemes held now, in the order they were given (the loader sorts by file name). */
export function userSchemeList(): SchemeRecord[] {
  return [...userSchemes.values()];
}

/** Bumped on every {@link setUserSchemes}; React reads it through `useSyncExternalStore`. */
export function getUserSchemesVersion(): number {
  return userSchemesVersion;
}

/** Call `listener` when the held user schemes change. Returns the unsubscribe. */
export function onUserSchemesChange(listener: () => void): () => void {
  userSchemeListeners.add(listener);
  return () => userSchemeListeners.delete(listener);
}

/** The record of a built-in id or a held user id; undefined for anything else. */
export function schemeRecord(id: unknown): SchemeRecord | undefined {
  if (isSchemeId(id)) return SCHEMES[id];
  if (isUserSchemeId(id)) return userSchemes.get(id);
  return undefined;
}

/** An id that names a record now: a built-in, or a user scheme whose file is loaded. */
export function isKnownSchemeId(value: unknown): value is AnySchemeId {
  return schemeRecord(value) !== undefined;
}

/**
 * The command-line switch that tells a window's preload which scheme is in force when the window is created, so the
 * page can paint in it before the settings arrive (the main process adds it to `additionalArguments`).
 */
export const INITIAL_SCHEME_SWITCH = '--cockpit-scheme=';

/** The scheme named by {@link INITIAL_SCHEME_SWITCH} in `argv`, if any is and it is known. */
export function initialSchemeFromArgv(argv: readonly string[]): SchemeId | undefined {
  const arg = argv.find((a) => a.startsWith(INITIAL_SCHEME_SWITCH));
  const id = arg?.slice(INITIAL_SCHEME_SWITCH.length);
  return isSchemeId(id) ? id : undefined;
}

/** The scheme choices stored in the settings. */
export interface SchemeChoice {
  colorScheme: AnySchemeId;
  matchSystemScheme: boolean;
  lightScheme: AnySchemeId;
  darkScheme: AnySchemeId;
}

/**
 * The scheme in force: the chosen one, or, with "Match the system" on, the light or dark choice for what the system
 * shows now. The renderer and the main process call it with their own reading of the system appearance.
 */
export function resolveSchemeId(choice: SchemeChoice, systemDark: boolean): AnySchemeId {
  // An unknown or missing id (settings from a main process older than this renderer, which has no scheme keys, or a
  // user scheme whose file is missing or bad now) falls back to the defaults rather than naming no record.
  const pick = (id: unknown, fallback: SchemeId): AnySchemeId => (isKnownSchemeId(id) ? id : fallback);
  if (!choice.matchSystemScheme) return pick(choice.colorScheme, DEFAULT_SCHEME_ID);
  return systemDark
    ? pick(choice.darkScheme, DEFAULT_DARK_SCHEME_ID)
    : pick(choice.lightScheme, DEFAULT_LIGHT_SCHEME_ID);
}

/** The record of the scheme in force (always a record: an unknown id has already fallen back). */
export function resolveScheme(choice: SchemeChoice, systemDark: boolean): SchemeRecord {
  return schemeRecord(resolveSchemeId(choice, systemDark)) ?? SCHEMES[DEFAULT_SCHEME_ID];
}

/** Depth values that depend only on the kind: the dialog backdrop and the two shadows. */
export const KIND_DEPTH: Record<
  SchemeKind,
  { scrim: string; elevationMenu: string; elevationDialog: string }
> = {
  dark: {
    scrim: 'rgba(0, 0, 0, 0.55)',
    elevationMenu: '0 6px 18px rgba(0, 0, 0, 0.45)',
    elevationDialog: '0 16px 44px rgba(0, 0, 0, 0.55)',
  },
  light: {
    scrim: 'rgba(40, 40, 40, 0.35)',
    elevationMenu: '0 6px 18px rgba(0, 0, 0, 0.16)',
    elevationDialog: '0 16px 44px rgba(0, 0, 0, 0.22)',
  },
};
