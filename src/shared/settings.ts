/**
 * App settings — persisted to a JSON config file in the app's userData dir and
 * applied live to the renderer (theme tokens, fonts) and the terminal.
 */
export type ThemeId = 'solarized-dark' | 'solarized-light';

/**
 * Terminal backend: `session-per-tab` runs one tmux session per terminal tab
 * (the original model); `control-mode` drives a single per-project `tmux -CC`
 * control session mapping tmux windows->tabs and panes->splits.
 */
export type TerminalBackend = 'session-per-tab' | 'control-mode' | 'cockpit-mux';

/**
 * xterm renderer for control-mode panes. `dom` is xterm's built-in renderer
 * (no addon) — broadly compatible and artifact-free. `webgl` paints to a GPU
 * canvas (cheaper layout for large grids) but is opt-in: on this xterm line it
 * can briefly show stale cells right after a pane first loads. Canvas is
 * intentionally absent — xterm deprecated it and there is no clean release for
 * our xterm major, so the realistic choices are `dom` (default) and `webgl`.
 */
/**
 * Control-mode pane renderer. `dom` and `webgl` both use the xterm.js adapter
 * (the latter loads xterm's WebGL addon); `wterm` uses the wterm adapter (DOM
 * rendering + the libghostty VT core). Default `dom`.
 */
export type TerminalRenderer = 'dom' | 'webgl' | 'wterm';

/** Finite live Ghostty history target. The daemon prunes page-by-page. */
export const MUX_SCROLLBACK_LINES_MIN = 1;
export const MUX_SCROLLBACK_LINES_MAX = 1_000_000;

/** Inline diagram (Mermaid/Graphviz) width: `centered` is an 80%-of-column,
 *  horizontally centered frame with the diagram scaled to fill it (full
 *  height, no inner scroll); `natural` sizes the frame to the rendered
 *  diagram (capped at the column); `fit` fills the column. */
export type DiagramWidth = 'centered' | 'natural' | 'fit';

/**
 * How a project's dev environment (its control-mode tmux server and therefore
 * every pane / process beneath it) is launched on the host. `systemd-scope`
 * wraps the tmux server in a memory-capped systemd transient scope (the default,
 * Linux + lingering only); `tmux` is straight tmux with no cap — both an explicit
 * choice AND the automatic, surfaced fallback when a host can't support the scope.
 * (`devcontainer` is reserved for a future mode and is not offered here.)
 */
export type DevEnvMode = 'systemd-scope' | 'tmux';

export interface DevEnvConfig {
  mode: DevEnvMode;
  /** Hard memory cap (MB) applied to each project's tmux server in
   *  `systemd-scope` mode (`MemoryMax`). Ignored by `tmux` mode. */
  memoryMaxMb: number;
}

/**
 * Content panel view mode (Diff/Rendered/Raw). Mirrors
 * `src/renderer/content/modeSwitcher.tsx`'s `ContentMode` — redeclared here
 * rather than imported, because `src/shared/` must stay renderer/main-agnostic
 * (it is consumed by `electron/main/config.ts` too) and that module is a
 * renderer-owned `.tsx` component file. Keep these three literal values in
 * sync if `ContentMode` there ever changes.
 */
export type ContentMode = 'diff' | 'rendered' | 'raw';

export interface AppSettings {
  theme: ThemeId;
  /** Monospace family for the terminal and code/diff surfaces. */
  fontFamily: string;
  /** Base monospace font size in px. */
  fontSize: number;
  /** Which terminal backend the workbench uses. */
  terminalBackend: TerminalBackend;
  /** Persist Cockpit-mux screen content and scrollback for crash recovery. */
  muxPersistScrollback: boolean;
  /** Target number of physical lines retained in each live Cockpit-mux pane. */
  muxScrollbackLines: number;
  /** xterm renderer for control-mode panes. */
  terminalRenderer: TerminalRenderer;
  /**
   * Show all changed files in the Changes panel, including entries the watch
   * policy hides by default (`.git`, `.beads`). Off by default — these stores
   * are noise in the changeset. Display-only; it does not affect watching.
   */
  showAllChanges: boolean;
  /**
   * Show the Run panel and create its dedicated `run-1` tmux window. Off by
   * default — the panel consumes a lot of space and isn't always useful. When
   * off, the Run panel is omitted from the default layout and `run-1` is not
   * created on attach; it remains available in the Panels reopen menu and is
   * created on demand when opened. An already-existing `run-1` is never reaped
   * because of this setting.
   */
  showRunPanel: boolean;
  /**
   * Idle timeout (minutes) after which an unused remote session is aged out
   * (disconnected via clean teardown; the project stays in the list and
   * server-side tmux survives). `0` disables aging-out entirely. Default 20.
   */
  sessionIdleTimeoutMin: number;
  /**
   * How each project's dev environment is launched on the host (global, applies
   * to all projects for now). Default: `systemd-scope` capped at 16 GB; falls
   * back to straight `tmux` (surfaced) on hosts that can't support the scope.
   */
  devEnv: DevEnvConfig;
  /**
   * Enable byobu/screen-style keybindings in the control-mode terminal: a
   * `Ctrl+a` prefix (z=zoom, n/p=next/prev tab, a=literal Ctrl+a) plus
   * Shift+Arrow pane navigation. On by default so Cockpit mux follows the
   * established Byobu contract; `Ctrl+a,a` forwards a literal Ctrl+a to the
   * shell. Set false to retain readline beginning-of-line. The existing
   * ⌘-based shortcuts are unaffected and coexist.
   */
  byobuKeybindings: boolean;
  /**
   * When on, the Changes view auto-selects the worktree matching the active
   * terminal pane's current directory (longest-prefix match against the known
   * worktree list). Updates within ~1.5 s of a `cd`. Off by default.
   */
  followTerminalCwd: boolean;
  /**
   * Derive tmux session names from a hash of the project ROOT (local rootPath /
   * remote repo path) instead of the per-machine random project id. When on,
   * opening the same project from different client machines maps to the SAME
   * tmux session, so they share it (attach to the same panes). Off by default —
   * turning it on changes session names, leaving any existing per-machine
   * sessions orphaned (one-time). Resolved at session-open time, so toggling
   * never renames a live session. Mainly useful for remote projects.
   */
  deterministicSessionNames: boolean;
  /**
   * Enable tmux server-side flow control (pause-mode) for control-mode terminals
   * on tmux >= 3.2. When on, the client sets `refresh-client -fpause-after=N` so
   * tmux pauses a pane's output (and the client resumes + re-seeds it on focus)
   * if the client falls behind — bounding memory for a flooding pane. Off by
   * default: it switches `%output` to `%extended-output` server-side and needs
   * live verification per host, so it is opt-in. No effect on tmux < 3.2.
   */
  tmuxPauseMode: boolean;
  /**
   * Use tmux format subscriptions (`refresh-client -B`) for control-mode pane
   * titles and mouse flags on tmux >= 3.2, instead of screen-scraping titles and
   * polling `display-message` for mouse mode. tmux pushes `%subscription-changed`
   * when a subscribed format changes. Off by default: experimental and host-
   * dependent. On tmux < 3.2 (or when off) the scrape/poll path is used. */
  tmuxFormatSubscriptions: boolean;
  /**
   * Comfortable column count for the workgraph side-by-side `Columns` view. Up to
   * this many pinned-epic columns fill the panel; pinning beyond it is
   * warn-and-allow (the column is still shown, with a non-blocking density
   * signal). Raising it (e.g. to 3) suppresses the signal at the higher count.
   * Default 2.
   */
  workgraphColumnsSoftCap: number;
  /**
   * Soft-wrap long lines in the Content panel's code views (diff + raw) instead
   * of scrolling them horizontally. Off by default (horizontal scroll). Toggled
   * from the control at the top of the Content panel; persisted so the choice
   * survives file switches and restarts. Line-number gutters stay aligned in
   * both modes.
   */
  wrapLines: boolean;
  /**
   * Show diff highlighting (per-item/intraline change decoration — see
   * docs/design/ui-rendered-markdown-diff.md) in the Content panel's Rendered
   * markdown view. On by default. Toggled from the checkbox at the top of the
   * Content panel (shown only for the rendered-markdown view); persisted so
   * the choice survives file switches and restarts, same as `wrapLines`.
   * Purely a display gate: turning it off does not affect which diff data is
   * fetched, only whether `RenderedMarkdown` is given it to render with.
   */
  renderedDiffHighlighting: boolean;
  /**
   * Largest JSON/YAML file (MB) the Content panel will structurally fold.
   * Above this size the file falls back to the plain syntax-highlighted line
   * view (ContentViewer's `effectiveCls` degrade) instead of the structural
   * fold view — folding a very large document is the more expensive
   * presentation. Default 10. Bounds: `STRUCTURED_FOLD_MAX_MB_MIN`/`_MAX`.
   * Name and bounds are PINNED (see local_repo_explorer-jp2f.4) so the
   * folding-view leaves that consume it all agree — do not rename.
   */
  structuredFoldMaxMb: number;
  /**
   * Last explicitly-chosen Content panel mode (Diff/Rendered/Raw), remembered
   * globally across files and projects so opening a new file seeds the mode
   * switcher from it instead of always recomputing the per-class default.
   * `null` = no remembered preference yet (falls back to `defaultModeFor`'s
   * per-class default). Only ever written on an explicit user mode change —
   * never by the per-selection reclassification-safety fallback
   * (`effectiveMode` in ContentViewer.tsx), which corrects display only.
   */
  contentMode: ContentMode | null;
  /**
   * Default width of inline diagrams in the Content panel (see `DiagramWidth`).
   * Each diagram's toolbar can override it for that instance only. Default
   * `natural`; any unrecognized persisted value normalizes to `natural`.
   */
  diagramWidth: DiagramWidth;
}

export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'solarized-dark',
  fontFamily: 'SF Mono',
  fontSize: 13,
  terminalBackend: 'control-mode',
  muxPersistScrollback: true,
  muxScrollbackLines: 10_000,
  terminalRenderer: 'dom',
  showAllChanges: false,
  showRunPanel: false,
  sessionIdleTimeoutMin: 20,
  devEnv: { mode: 'systemd-scope', memoryMaxMb: 16384 },
  byobuKeybindings: true,
  followTerminalCwd: false,
  deterministicSessionNames: false,
  tmuxPauseMode: false,
  tmuxFormatSubscriptions: false,
  workgraphColumnsSoftCap: 2,
  wrapLines: false,
  renderedDiffHighlighting: true,
  structuredFoldMaxMb: 10,
  contentMode: null,
  diagramWidth: 'centered',
};

/** Upper sanity bound for the idle timeout (minutes) — one day. */
export const SESSION_IDLE_TIMEOUT_MAX_MIN = 1440;

/** Bounds for the workgraph columns soft cap (comfortable column count). */
export const WORKGRAPH_COLUMNS_SOFT_CAP_MIN = 1;
export const WORKGRAPH_COLUMNS_SOFT_CAP_MAX = 6;

/** Floor for the dev-env memory cap (MB). Below this a tmux server can't run. */
export const DEV_ENV_MEMORY_MIN_MB = 256;

/**
 * Bounds for `structuredFoldMaxMb` (MB). Name and bounds PINNED here — see
 * the field's doc comment on `AppSettings`.
 */
export const STRUCTURED_FOLD_MAX_MB_MIN = 1;
export const STRUCTURED_FOLD_MAX_MB_MAX = 100;

/**
 * Read-cap override (bytes) for a json/yaml-classed file read, derived from
 * the live `structuredFoldMaxMb` setting — passed as `FileReadOptions.maxBytes`
 * (`src/shared/providers/types.ts`) by ContentViewer.tsx for json/yaml paths
 * ONLY, threaded into both RawFile.tsx and FoldingView.tsx (local_repo_explorer-
 * ftbq). Exists because the underlying text-read cap
 * (`electron/main/git/files.ts`'s `DEFAULT_MAX_BYTES`, 256 KiB) is smaller than
 * `STRUCTURED_FOLD_MAX_MB_MIN` (1 MB): without an override, EVERY file large
 * enough to ever exceed the fold threshold is refused by the read cap first, so
 * the structural-fold size degrade (ContentViewer's `oversizedStructured`,
 * which needs a CONFIRMED-text `sizeBytes` to compare against the threshold)
 * can never observe a successful over-threshold read and can never fire.
 *
 * The cap is 2x the threshold, deliberately STRICTLY GREATER than it: the cap
 * must exceed the threshold so `sizeBytes > structuredFoldMaxMb * 1024 * 1024`
 * can actually be observed true for a SUCCESSFUL (non-refused) read — a cap
 * exactly equal to the threshold would make every over-threshold file refuse
 * at the read layer before the degrade's own size comparison ever runs,
 * reproducing the same unreachable-degrade bug this function fixes. 2x gives a
 * full threshold-width band, `(T, 2T]`, over which the degrade is observable
 * (a file at exactly `T` bytes still folds — see `oversizedStructured`'s
 * strict `>`), and it scales with the user's own setting rather than a fixed
 * constant.
 *
 * Bounded only by the setting's own `STRUCTURED_FOLD_MAX_MB_MAX` (100 MB) —
 * worst case 200 MiB, and only if the user explicitly configures the maximum.
 * The remote path clamps this further to a 12 MiB effective cap inside the Go
 * helper (`remote-helper/commands.go`'s `maxReadFileCapBytes`, an RPC
 * frame-size constraint this function does not need to know about) — this
 * function is transport-agnostic and always returns the same value.
 *
 * A pure function of the setting value alone — no I/O, no clamping beyond the
 * multiply (the setting itself is already clamped by `normalizeSettings`).
 */
export function structuredFoldReadMaxBytes(structuredFoldMaxMb: number): number {
  return structuredFoldMaxMb * 2 * 1024 * 1024;
}

export interface SelectOptionDef {
  value: string;
  label: string;
}

export const THEME_OPTIONS: SelectOptionDef[] = [
  { value: 'solarized-dark', label: 'Solarized Dark' },
  { value: 'solarized-light', label: 'Solarized Light' },
];

export const FONT_FAMILY_OPTIONS: SelectOptionDef[] = [
  'SF Mono',
  'Menlo',
  'Monaco',
  'JetBrains Mono',
  'Fira Code',
  'Cascadia Code',
  'Source Code Pro',
  'IBM Plex Mono',
  'Consolas',
  'monospace',
].map((f) => ({ value: f, label: f }));

export const FONT_SIZE_OPTIONS: SelectOptionDef[] = [10, 11, 12, 13, 14, 15, 16, 18, 20].map(
  (n) => ({
    value: String(n),
    label: `${n}px`,
  }),
);

export const TERMINAL_BACKEND_OPTIONS: SelectOptionDef[] = [
  { value: 'session-per-tab', label: 'Session per tab' },
  { value: 'control-mode', label: 'tmux control mode (-CC)' },
  { value: 'cockpit-mux', label: 'Cockpit mux (experimental)' },
];

export const TERMINAL_RENDERER_OPTIONS: SelectOptionDef[] = [
  { value: 'dom', label: 'xterm.js — DOM (default)' },
  { value: 'webgl', label: 'xterm.js — WebGL (experimental)' },
  { value: 'wterm', label: 'wterm — DOM + libghostty (experimental)' },
];

export const DIAGRAM_WIDTH_OPTIONS: SelectOptionDef[] = [
  { value: 'centered', label: 'Centered (80%)' },
  { value: 'natural', label: 'Natural size' },
  { value: 'fit', label: 'Fit panel' },
];

export const DEV_ENV_MODE_OPTIONS: SelectOptionDef[] = [
  { value: 'systemd-scope', label: 'systemd scope (memory-capped)' },
  { value: 'tmux', label: 'Straight tmux (no cap)' },
];

/** Full font-family stack (chosen family + monospace fallback) for CSS/xterm. */
export function fontStack(family: string): string {
  return family === 'monospace' ? 'monospace' : `'${family}', ui-monospace, monospace`;
}

export interface NormalizeSettingsOptions {
  /**
   * Backend used only when the supplied settings do not name one. The Electron
   * main process supplies the platform- and install-aware default; shared and
   * renderer callers retain the conservative control-mode baseline.
   */
  defaultTerminalBackend?: TerminalBackend;
}

/** Merge a partial/untrusted config object onto defaults with light validation. */
export function normalizeSettings(
  input: unknown,
  options: NormalizeSettingsOptions = {},
): AppSettings {
  const o = (input && typeof input === 'object' ? input : {}) as Partial<AppSettings>;
  const theme: ThemeId = o.theme === 'solarized-light' ? 'solarized-light' : 'solarized-dark';
  const fontFamily =
    typeof o.fontFamily === 'string' && o.fontFamily.length > 0
      ? o.fontFamily
      : DEFAULT_SETTINGS.fontFamily;
  const fontSize =
    typeof o.fontSize === 'number' && o.fontSize >= 8 && o.fontSize <= 32
      ? o.fontSize
      : DEFAULT_SETTINGS.fontSize;
  const defaultTerminalBackend =
    options.defaultTerminalBackend === 'session-per-tab' ||
    options.defaultTerminalBackend === 'cockpit-mux'
      ? options.defaultTerminalBackend
      : 'control-mode';
  const terminalBackend: TerminalBackend =
    o.terminalBackend === 'session-per-tab' ||
    o.terminalBackend === 'control-mode' ||
    o.terminalBackend === 'cockpit-mux'
      ? o.terminalBackend
      : defaultTerminalBackend;
  // Mux recovery is useful by default, but a strict false is a privacy choice.
  // Missing or malformed values retain the backwards-compatible durable default.
  const muxPersistScrollback = o.muxPersistScrollback !== false;
  const rawMuxScrollbackLines = o.muxScrollbackLines;
  const muxScrollbackLines =
    typeof rawMuxScrollbackLines === 'number' &&
    Number.isFinite(rawMuxScrollbackLines) &&
    rawMuxScrollbackLines >= MUX_SCROLLBACK_LINES_MIN
      ? Math.min(Math.floor(rawMuxScrollbackLines), MUX_SCROLLBACK_LINES_MAX)
      : DEFAULT_SETTINGS.muxScrollbackLines;
  const selectedTerminalRenderer: TerminalRenderer =
    o.terminalRenderer === 'webgl' ? 'webgl' : o.terminalRenderer === 'wterm' ? 'wterm' : 'dom';
  // Renderer and PTY/multiplexing backend are independent axes. The mux owns
  // protocol/lifecycle/history; every supported renderer consumes the same raw
  // byte stream and participates in the same controller contract.
  const terminalRenderer: TerminalRenderer = selectedTerminalRenderer;
  const showAllChanges = o.showAllChanges === true;
  const showRunPanel = o.showRunPanel === true;
  // Cockpit mux is keyboard-first and follows Byobu by default. Preserve an
  // explicit false for users who need Ctrl+A as readline's beginning-of-line.
  const byobuKeybindings = o.byobuKeybindings !== false;
  const followTerminalCwd = o.followTerminalCwd === true;
  const deterministicSessionNames = o.deterministicSessionNames === true;
  const tmuxPauseMode = o.tmuxPauseMode === true;
  const tmuxFormatSubscriptions = o.tmuxFormatSubscriptions === true;
  const wrapLines = o.wrapLines === true;
  // Default true (unlike the other opt-in booleans above): this preserves
  // the pre-toggle behavior of always showing diff highlighting for anyone
  // upgrading from a config file written before this setting existed.
  const renderedDiffHighlighting = o.renderedDiffHighlighting !== false;
  // contentMode: accept only the three valid mode strings; anything else
  // (missing, malformed, or a stale/unrecognized value) falls back to null
  // ("no remembered preference") rather than a concrete mode — unlike
  // terminalRenderer's fallback-to-'dom' pattern, null IS itself the valid
  // default here (ContentViewer then falls back to its own defaultModeFor).
  const contentMode: ContentMode | null =
    o.contentMode === 'diff' || o.contentMode === 'rendered' || o.contentMode === 'raw'
      ? o.contentMode
      : null;
  const diagramWidth: DiagramWidth =
    o.diagramWidth === 'fit' || o.diagramWidth === 'natural' ? o.diagramWidth : 'centered';
  // Idle timeout: 0 = disabled; reject negatives/non-numbers -> default; clamp
  // to an upper sanity bound. Mirrors the fontSize precedent (validate then
  // fall back to the default on invalid input).
  const rawIdle = o.sessionIdleTimeoutMin;
  const sessionIdleTimeoutMin =
    typeof rawIdle === 'number' && Number.isFinite(rawIdle) && rawIdle >= 0
      ? Math.min(Math.floor(rawIdle), SESSION_IDLE_TIMEOUT_MAX_MIN)
      : DEFAULT_SETTINGS.sessionIdleTimeoutMin;
  // devEnv: mode falls back to the default on anything but the two valid values;
  // memoryMaxMb must be a finite number >= the floor (else default), floored.
  const dm = (o.devEnv && typeof o.devEnv === 'object' ? o.devEnv : {}) as Partial<DevEnvConfig>;
  const devEnvMode: DevEnvMode = dm.mode === 'tmux' ? 'tmux' : 'systemd-scope';
  const rawMem = dm.memoryMaxMb;
  const memoryMaxMb =
    typeof rawMem === 'number' && Number.isFinite(rawMem) && rawMem >= DEV_ENV_MEMORY_MIN_MB
      ? Math.floor(rawMem)
      : DEFAULT_SETTINGS.devEnv.memoryMaxMb;
  const devEnv: DevEnvConfig = { mode: devEnvMode, memoryMaxMb };
  // Columns soft cap: finite integer clamped to [MIN, MAX]; else default.
  const rawCap = o.workgraphColumnsSoftCap;
  const workgraphColumnsSoftCap =
    typeof rawCap === 'number' &&
    Number.isFinite(rawCap) &&
    rawCap >= WORKGRAPH_COLUMNS_SOFT_CAP_MIN
      ? Math.min(Math.floor(rawCap), WORKGRAPH_COLUMNS_SOFT_CAP_MAX)
      : DEFAULT_SETTINGS.workgraphColumnsSoftCap;
  // Structural-fold max size (MB): same clamp shape as the columns soft cap
  // above — a finite number >= MIN clamps (floored) to MAX; anything else
  // (non-number, NaN, Infinity, < MIN, or missing) falls back to the
  // default. Deliberate asymmetry, mirrored exactly from workgraphColumnsSoftCap:
  // a too-SMALL value falls back to the DEFAULT rather than clamping up to MIN.
  const rawFoldMaxMb = o.structuredFoldMaxMb;
  const structuredFoldMaxMb =
    typeof rawFoldMaxMb === 'number' &&
    Number.isFinite(rawFoldMaxMb) &&
    rawFoldMaxMb >= STRUCTURED_FOLD_MAX_MB_MIN
      ? Math.min(Math.floor(rawFoldMaxMb), STRUCTURED_FOLD_MAX_MB_MAX)
      : DEFAULT_SETTINGS.structuredFoldMaxMb;
  return {
    theme,
    fontFamily,
    fontSize,
    terminalBackend,
    muxPersistScrollback,
    muxScrollbackLines,
    terminalRenderer,
    showAllChanges,
    showRunPanel,
    sessionIdleTimeoutMin,
    devEnv,
    byobuKeybindings,
    followTerminalCwd,
    deterministicSessionNames,
    tmuxPauseMode,
    tmuxFormatSubscriptions,
    workgraphColumnsSoftCap,
    wrapLines,
    renderedDiffHighlighting,
    structuredFoldMaxMb,
    contentMode,
    diagramWidth,
  };
}
