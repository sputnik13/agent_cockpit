/**
 * User-made scheme files (docs/design/ui-ux-revamp.md, package 18; the format is in docs/reference/colour-scheme-files.md).
 * A file in the profile's `themes/` directory holds one scheme in the same shape as a built-in record, every part but
 * the id, label and kind optional: what it leaves out comes from the built-in scheme it names in `basedOn` (else
 * Solarized Dark or Solarized Light, by its kind).
 *
 * The file is untrusted input, so it is read strictly: bounded size, UTF-8 only, bounded nesting (checked before it
 * is parsed), only the known keys (any other key, `__proto__` and `constructor` included, refuses the whole file),
 * colours only as `#rrggbb` (no CSS functions, `url()`, names or anything else a style could act on), a plain bounded
 * label. The record is built from scratch from the checked values, never by copying the parsed object, so nothing in
 * the file can reach an object's prototype. A bad file is refused with one line that says why; it never stops the
 * other files or the built-in schemes. Pure: no file system and no Electron (the main process reads the files).
 */
import {
  MAX_SCHEME_LABEL,
  SCHEMES,
  SCHEME_SYNTAX_KEYS,
  SCHEME_TERMINAL_COLOUR_KEYS,
  SCHEME_UI_KEYS,
  UNSAFE_TEXT_RE,
  USER_SCHEME_PREFIX,
  USER_SCHEME_SLUG_RE,
  isSchemeId,
  type SchemeId,
  type SchemeKind,
  type SchemeRecord,
  type SchemeTerminal,
  type UserSchemeId,
} from './schemes';

/** The largest scheme file read (a complete record is about 2 KiB). */
export const MAX_SCHEME_FILE_BYTES = 32 * 1024;
/** The deepest nesting a scheme file may have (`ui.host` and `terminal.ansi` are at depth 2). */
export const MAX_SCHEME_FILE_DEPTH = 3;
/** The format this build reads (`version`, when a file states one). */
export const SCHEME_FILE_VERSION = 1;
/** The directory under the profile (Electron `userData`) the files are read from. */
export const USER_SCHEMES_DIR = 'themes';

const TOP_KEYS = new Set(['version', 'id', 'label', 'kind', 'basedOn', 'ui', 'syntax', 'terminal']);
const UI_KEYS = new Set([...SCHEME_UI_KEYS, 'host']);
const SYNTAX_KEYS = new Set(SCHEME_SYNTAX_KEYS);
const TERMINAL_KEYS = new Set([...SCHEME_TERMINAL_COLOUR_KEYS, 'ansi', 'minimumContrastRatio']);
const COLOUR_RE = /^#[0-9a-fA-F]{6}$/;

/** What a file that was refused says (shown in Preferences and written to the log). */
export interface UserSchemeProblem {
  /** The file's base name. */
  file: string;
  /** One line: why it was not loaded. */
  problem: string;
}

/** A role of a loaded scheme under its contrast target (a warning; the scheme still loads). */
export interface ContrastNote {
  role: string;
  ratio: number;
  target: number;
}

/** A loaded user scheme, as Preferences lists it. */
export interface UserSchemeInfo {
  id: UserSchemeId;
  label: string;
  kind: SchemeKind;
  file: string;
  contrast: ContrastNote[];
}

/** What the loader found: the schemes to hold, what Preferences lists, and the refused files. */
export interface UserSchemesState {
  /** The directory the files are read from (shown so the user knows where to put them). */
  dir: string;
  schemes: SchemeRecord[];
  info: UserSchemeInfo[];
  problems: UserSchemeProblem[];
}

export type ParseResult = { ok: true; record: SchemeRecord; info: UserSchemeInfo } | { ok: false; problem: string };

class SchemeFileError extends Error {}

const fail = (message: string): never => {
  throw new SchemeFileError(message);
};

/** A key or value quoted in a message: printable, short. */
function quote(text: string): string {
  const plain = text.replace(/[^\x20-\x7e]/g, '?');
  return JSON.stringify(plain.length > 40 ? `${plain.slice(0, 40)}…` : plain);
}

/**
 * The deepest nesting of `[` and `{` outside strings, stopping as soon as it passes `limit` (so a file of a million
 * brackets costs one pass and no recursion). JSON.parse is never given a file that nests deeper.
 */
export function jsonDepthExceeds(text: string, limit: number): boolean {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 0x5c) i++; // backslash: skip the escaped character
      else if (c === 0x22) inString = false;
      continue;
    }
    if (c === 0x22) inString = true;
    else if (c === 0x7b || c === 0x5b) {
      depth++;
      if (depth > limit) return true;
    } else if (c === 0x7d || c === 0x5d) depth--;
  }
  return false;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

/** Own keys only, each one known; any other key (`__proto__`, `constructor`, a typo) refuses the file. */
function checkKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, where: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) fail(`unknown key ${quote(key)}${where ? ` in "${where}"` : ''}`);
  }
}

function colour(v: unknown, where: string): string {
  if (typeof v !== 'string' || !COLOUR_RE.test(v)) fail(`"${where}" must be a colour written #rrggbb`);
  return (v as string).toLowerCase();
}

function colourList(v: unknown, length: number, where: string): string[] {
  if (!Array.isArray(v) || v.length !== length) fail(`"${where}" must be a list of ${length} colours`);
  return (v as unknown[]).map((c, i) => colour(c, `${where}[${i}]`));
}

function section(v: unknown, where: string): Record<string, unknown> {
  if (v === undefined) return {};
  if (!isPlainObject(v)) fail(`"${where}" must be an object`);
  return v as Record<string, unknown>;
}

/** The base scheme for a kind when a file names none. */
export function defaultBaseFor(kind: SchemeKind): SchemeId {
  return kind === 'light' ? 'solarized-light' : 'solarized-dark';
}

/** Parse one scheme file's text. Never throws; a refused file gets one line that says why. */
export function parseUserSchemeText(text: string, file: string): ParseResult {
  try {
    if (text.length > MAX_SCHEME_FILE_BYTES) fail(`larger than ${MAX_SCHEME_FILE_BYTES / 1024} KiB`);
    const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    if (jsonDepthExceeds(body, MAX_SCHEME_FILE_DEPTH)) fail(`nested deeper than ${MAX_SCHEME_FILE_DEPTH} levels`);
    let raw: unknown;
    try {
      raw = JSON.parse(body);
    } catch (err) {
      fail(`not valid JSON (${err instanceof Error ? err.message.slice(0, 120) : 'parse error'})`);
    }
    return { ok: true, ...buildRecord(raw, file) };
  } catch (err) {
    if (err instanceof SchemeFileError) return { ok: false, problem: err.message };
    return { ok: false, problem: 'could not be read' };
  }
}

/** Parse a scheme file's bytes: UTF-8 only (a byte sequence that is not UTF-8 refuses the file). */
export function parseUserSchemeBytes(bytes: Uint8Array, file: string): ParseResult {
  if (bytes.byteLength > MAX_SCHEME_FILE_BYTES) return { ok: false, problem: `larger than ${MAX_SCHEME_FILE_BYTES / 1024} KiB` };
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, problem: 'not UTF-8 text' };
  }
  return parseUserSchemeText(text, file);
}

function buildRecord(raw: unknown, file: string): { record: SchemeRecord; info: UserSchemeInfo } {
  if (!isPlainObject(raw)) fail('must be a JSON object');
  const top = raw as Record<string, unknown>;
  checkKeys(top, TOP_KEYS, '');
  if (top['version'] !== undefined && top['version'] !== SCHEME_FILE_VERSION)
    fail(`"version" must be ${SCHEME_FILE_VERSION} (this build reads version ${SCHEME_FILE_VERSION})`);

  const slug = top['id'];
  if (typeof slug !== 'string' || !USER_SCHEME_SLUG_RE.test(slug))
    fail('"id" must be 1 to 40 lower-case letters, digits or dashes, starting with a letter or digit');
  if (isSchemeId(slug)) fail(`"id" ${quote(slug as string)} is a built-in scheme's; choose another`);
  const id = `${USER_SCHEME_PREFIX}${slug as string}` as UserSchemeId;

  const label = top['label'];
  if (typeof label !== 'string') fail('"label" must be text');
  const trimmed = (label as string).trim();
  if (trimmed.length === 0 || trimmed.length > MAX_SCHEME_LABEL) fail(`"label" must be 1 to ${MAX_SCHEME_LABEL} characters`);
  if (UNSAFE_TEXT_RE.test(trimmed)) fail('"label" holds control or formatting characters');

  const kind = top['kind'];
  if (kind !== 'dark' && kind !== 'light') fail('"kind" must be "dark" or "light"');

  const basedOn = top['basedOn'];
  if (basedOn !== undefined && !isSchemeId(basedOn)) fail(`"basedOn" must name a built-in scheme (${Object.keys(SCHEMES).join(', ')})`);
  const base = SCHEMES[(basedOn as SchemeId | undefined) ?? defaultBaseFor(kind as SchemeKind)];

  const ui = section(top['ui'], 'ui');
  checkKeys(ui, UI_KEYS, 'ui');
  const syntax = section(top['syntax'], 'syntax');
  checkKeys(syntax, SYNTAX_KEYS, 'syntax');
  const term = section(top['terminal'], 'terminal');
  checkKeys(term, TERMINAL_KEYS, 'terminal');

  // Built from scratch, key by key, from the base and the checked values.
  const pickUi = (k: string): string =>
    ui[k] === undefined ? (base.ui as unknown as Record<string, string>)[k]! : colour(ui[k], `ui.${k}`);
  const host = ui['host'] === undefined ? [...base.ui.host] : colourList(ui['host'], 4, 'ui.host');
  const uiOut = Object.fromEntries(SCHEME_UI_KEYS.map((k) => [k, pickUi(k)])) as unknown as SchemeRecord['ui'];
  uiOut.host = [host[0]!, host[1]!, host[2]!, host[3]!];
  const syntaxOut = Object.fromEntries(
    SCHEME_SYNTAX_KEYS.map((k) => [
      k,
      syntax[k] === undefined ? (base.syntax as unknown as Record<string, string>)[k]! : colour(syntax[k], `syntax.${k}`),
    ]),
  ) as unknown as SchemeRecord['syntax'];
  const termColours = Object.fromEntries(
    SCHEME_TERMINAL_COLOUR_KEYS.map((k) => [
      k,
      term[k] === undefined ? (base.terminal as unknown as Record<string, string>)[k]! : colour(term[k], `terminal.${k}`),
    ]),
  ) as Pick<SchemeTerminal, 'bg' | 'fg' | 'cursor' | 'selection' | 'selectionFg'>;
  const terminal: SchemeTerminal = {
    ...termColours,
    ansi: term['ansi'] === undefined ? [...base.terminal.ansi] : colourList(term['ansi'], 16, 'terminal.ansi'),
  };
  const mcr = term['minimumContrastRatio'];
  if (mcr !== undefined) {
    if (typeof mcr !== 'number' || !Number.isFinite(mcr) || mcr < 1 || mcr > 21)
      fail('"terminal.minimumContrastRatio" must be a number from 1 to 21');
    terminal.minimumContrastRatio = mcr as number;
  }

  const record: SchemeRecord = {
    id,
    label: trimmed,
    kind: kind as SchemeKind,
    origin: `Your scheme file ${file}, based on ${base.label}`.slice(0, 200).replace(UNSAFE_TEXT_RE, '?'),
    ui: uiOut,
    syntax: syntaxOut,
    terminal,
  };
  return { record, info: { id, label: trimmed, kind: kind as SchemeKind, file, contrast: contrastNotes(record) } };
}

// ---- Contrast (WCAG 2.x relative luminance), the warning Preferences shows ----

function channel(c: number): number {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16);
  return 0.2126 * channel((n >> 16) & 0xff) + 0.7152 * channel((n >> 8) & 0xff) + 0.0722 * channel(n & 0xff);
}

/** The contrast ratio of two `#rrggbb` colours, 1 to 21. */
export function contrastRatio(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/**
 * The roles of a scheme under their target (text 4.5:1, interface parts 3:1), against the backgrounds they are drawn
 * on most. Fewer pairs than the built-in review checked: a warning to look again, not a full audit.
 */
export function contrastNotes(r: SchemeRecord): ContrastNote[] {
  const { ui, terminal } = r;
  const pairs: Array<[string, string, string[], number]> = [
    ['Primary text', ui.fg, [ui.bg, ui.panel], 4.5],
    ['Strong text', ui.fgStrong, [ui.bg, ui.panel], 4.5],
    ['Secondary text', ui.dim, [ui.bg, ui.panel], 4.5],
    ['Accent as text', ui.accent, [ui.bg], 4.5],
    ['Text on accent fill', ui.onAccent, [ui.accent], 4.5],
    ['Added', ui.added, [ui.bg], 4.5],
    ['Removed', ui.removed, [ui.bg], 4.5],
    ['Warn', ui.warn, [ui.bg], 4.5],
    ['Terminal text', terminal.fg, [terminal.bg], 4.5],
    ['Control border', ui.controlEdge, [ui.bg], 3],
    ['Focus ring', ui.focus, [ui.bg], 3],
  ];
  const notes: ContrastNote[] = [];
  for (const [role, fg, backs, target] of pairs) {
    const ratio = Math.min(...backs.map((b) => contrastRatio(fg, b)));
    if (ratio < target) notes.push({ role, ratio: Math.floor(ratio * 10) / 10, target });
  }
  return notes;
}
