/**
 * App settings — persisted to a JSON config file in the app's userData dir and
 * applied live to the renderer (theme tokens, fonts) and the terminal.
 */
import { DEFAULT_AGENT_PERMISSIONS, normalizeAgentPermissions, type AgentPermissions } from './agent/permissions';
import { HARNESS_IDS, type HarnessId } from './agent/types';
import {
  DEFAULT_DARK_SCHEME_ID,
  DEFAULT_LIGHT_SCHEME_ID,
  DEFAULT_SCHEME_ID,
  SCHEMES,
  isStoredSchemeId,
  schemeRecord,
  type AnySchemeId,
} from './schemes';

/**
 * The settings file's original light/dark value. Since the colour schemes (docs/design/ui-ux-revamp.md, "Colour
 * schemes") it is written for older builds only: they read nothing else, and keep only these two values. Nothing in
 * this build reads it except to migrate a file that has no `colorScheme` yet. See {@link legacyThemeFor}.
 */
export type ThemeId = 'solarized-dark' | 'solarized-light';

/**
 * Keys kept in the file for older builds and derived from other settings; they have no row in Preferences and a
 * settings patch does not set them (normalizing derives them again).
 */
export const LEGACY_MIRROR_KEYS = ['theme'] as const;

/**
 * The `theme` an older build should read for a scheme: Solarized Light for a light scheme, else Solarized Dark. A user
 * scheme whose file is not loaded now has no known kind: the `theme` already stored is kept when it is valid.
 */
export function legacyThemeFor(scheme: AnySchemeId, stored?: unknown): ThemeId {
  const kind = schemeRecord(scheme)?.kind;
  if (kind === undefined && (stored === 'solarized-dark' || stored === 'solarized-light')) return stored;
  return kind === 'light' ? 'solarized-light' : 'solarized-dark';
}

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
  /** `TasksMax` (process/task limit) of the `systemd-scope` cap. Ignored by `tmux` mode. */
  tasksMax: number;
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
  /** Legacy mirror of {@link colorScheme}'s kind, for older builds ({@link LEGACY_MIRROR_KEYS}). */
  theme: ThemeId;
  /**
   * The colour scheme of the whole app (both windows, terminals, code, diagrams). A file without it (written by an
   * older build) takes it from `theme`: `solarized-dark` and `solarized-light` name the same schemes in every build.
   */
  colorScheme: AnySchemeId;
  /** Follow the system's light or dark appearance with {@link lightScheme} and {@link darkScheme}. Off by default. */
  matchSystemScheme: boolean;
  /** The scheme used while the system is light and {@link matchSystemScheme} is on. */
  lightScheme: AnySchemeId;
  /** The scheme used while the system is dark and {@link matchSystemScheme} is on. */
  darkScheme: AnySchemeId;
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
  /**
   * Directories the user has approved for an agent harness session, per harness, as
   * resolved real paths (docs/design/unified-tabs.md "Launch and consent").
   * Written only by the main process's consent module (`agent:consent-*` IPC), never by
   * a settings patch. Nothing is written to a harness's own configuration. Default empty.
   */
  agentConsent: AgentConsent;
  /**
   * Raise an OS notification when an agent tab starts needing the user (a new pending approval
   * or question) while the window is not focused. Off by default. The text names the harness and
   * directory only, never anything from the conversation. A plain preference: unlike
   * `agentConsent` it is safe for a renderer settings patch to write.
   */
  agentNotify: boolean;
  /**
   * The permission mode each harness's agent sessions start with (Claude permission mode; Codex
   * approval policy and sandbox). A pane can change it for its running session only. Default is
   * today's behaviour: Claude asks, Codex `on-request` in `workspace-write`. Nothing is written to a
   * harness's own configuration (docs/design/agent-pane-controls.md "Permission modes").
   */
  agentPermissions: AgentPermissions;
  /**
   * How long an agent session with no app attached and nothing happening is kept running by its helper before the
   * helper ends it: {@link AGENT_IDLE_DEFAULT} (the helper's own 30 minutes), {@link AGENT_IDLE_NEVER}, or minutes
   * (up to {@link AGENT_IDLE_MAX_MIN}). It is given to a session when it is STARTED: a running session keeps the
   * period it was started with. Whatever it is, the project remembers its sessions and starts them again on connect
   * (docs/design/unified-tabs.md "Remembered sessions").
   */
  agentIdleMinutes: number;
}

/** Approved directories per agent harness: one list for every `HarnessId`. */
export type AgentConsent = Record<HarnessId, string[]>;

/** No directory approved for any harness. */
export const emptyAgentConsent = (): AgentConsent =>
  Object.fromEntries(HARNESS_IDS.map((h) => [h, [] as string[]])) as AgentConsent;

/** Default memory cap; the remote launcher lowers it to 50% of a small host's RAM. */
export const DEFAULT_DEV_ENV_MEMORY_MB = 32768;
export const DEFAULT_DEV_ENV_TASKS_MAX = 4096;
export const DEV_ENV_TASKS_MIN = 64;
export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'solarized-dark',
  colorScheme: DEFAULT_SCHEME_ID,
  matchSystemScheme: false,
  lightScheme: DEFAULT_LIGHT_SCHEME_ID,
  darkScheme: DEFAULT_DARK_SCHEME_ID,
  fontFamily: 'SF Mono',
  fontSize: 13,
  terminalBackend: 'control-mode',
  muxPersistScrollback: true,
  muxScrollbackLines: 10_000,
  terminalRenderer: 'dom',
  showAllChanges: false,
  showRunPanel: false,
  sessionIdleTimeoutMin: 20,
  devEnv: { mode: 'systemd-scope', memoryMaxMb: DEFAULT_DEV_ENV_MEMORY_MB, tasksMax: DEFAULT_DEV_ENV_TASKS_MAX },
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
  agentConsent: emptyAgentConsent(),
  agentNotify: false,
  agentPermissions: DEFAULT_AGENT_PERMISSIONS,
  agentIdleMinutes: 0,
};

/** `agentIdleMinutes`: the helper's own idle period (30 minutes). Never sent to the helper. */
export const AGENT_IDLE_DEFAULT = 0;
/** `agentIdleMinutes`: an idle session is never ended by its helper. */
export const AGENT_IDLE_NEVER = -1;
/** The longest idle period that can be chosen (minutes): seven days. Mirrors the helper's `maxIdleMinutes`. */
export const AGENT_IDLE_MAX_MIN = 7 * 24 * 60;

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

/** Every colour scheme by its label, in the order Preferences shows them. */
export const SCHEME_OPTIONS: SelectOptionDef[] = Object.values(SCHEMES).map((s) => ({ value: s.id, label: s.label }));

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

export const AGENT_IDLE_OPTIONS: SelectOptionDef[] = [
  { value: String(AGENT_IDLE_DEFAULT), label: 'Default (30 minutes)' },
  { value: '120', label: '2 hours' },
  { value: '480', label: '8 hours' },
  { value: '1440', label: '24 hours' },
  { value: String(AGENT_IDLE_MAX_MIN), label: '7 days' },
  { value: String(AGENT_IDLE_NEVER), label: 'Never' },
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
  // The scheme: a known `colorScheme`, else the one an older build's `theme` names (its two values are the same
  // schemes here), else the default. `theme` is then written back as the scheme's light/dark kind for older builds,
  // which drop every key they do not know when they save, so a file they wrote never carries a stale `colorScheme`.
  // A user scheme's id (`user:<id>`, package 18) is kept as written even while its file is missing or bad, so the
  // choice survives an edit; the scheme in force falls back to the default until the file loads (resolveSchemeId).
  const colorScheme: AnySchemeId = isStoredSchemeId(o.colorScheme)
    ? o.colorScheme
    : o.theme === 'solarized-light'
      ? 'solarized-light'
      : DEFAULT_SCHEME_ID;
  const theme = legacyThemeFor(colorScheme, o.theme);
  const matchSystemScheme = o.matchSystemScheme === true;
  const lightScheme = isStoredSchemeId(o.lightScheme) ? o.lightScheme : DEFAULT_LIGHT_SCHEME_ID;
  const darkScheme = isStoredSchemeId(o.darkScheme) ? o.darkScheme : DEFAULT_DARK_SCHEME_ID;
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
  const rawTasks = dm.tasksMax;
  const tasksMax =
    typeof rawTasks === 'number' && Number.isFinite(rawTasks) && rawTasks >= DEV_ENV_TASKS_MIN
      ? Math.floor(rawTasks)
      : DEFAULT_DEV_ENV_TASKS_MAX;
  const devEnv: DevEnvConfig = { mode: devEnvMode, memoryMaxMb, tasksMax };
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
  const agentConsent = normalizeAgentConsent(o.agentConsent);
  const agentNotify = o.agentNotify === true;
  const agentPermissions = normalizeAgentPermissions(o.agentPermissions);
  // Never, or a whole number of minutes within the bound; anything else is the helper's default.
  const rawAgentIdle = o.agentIdleMinutes;
  const agentIdleMinutes =
    typeof rawAgentIdle === 'number' &&
    Number.isInteger(rawAgentIdle) &&
    (rawAgentIdle === AGENT_IDLE_NEVER || (rawAgentIdle > 0 && rawAgentIdle <= AGENT_IDLE_MAX_MIN))
      ? rawAgentIdle
      : AGENT_IDLE_DEFAULT;
  return {
    theme,
    colorScheme,
    matchSystemScheme,
    lightScheme,
    darkScheme,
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
    agentConsent,
    agentNotify,
    agentPermissions,
    agentIdleMinutes,
  };
}

/** Keep only non-empty string paths, de-duplicated, in order; anything else is dropped. */
function normalizeAgentConsent(input: unknown): AgentConsent {
  const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const list = (v: unknown): string[] =>
    Array.isArray(v)
      ? [...new Set(v.filter((x): x is string => typeof x === 'string' && x.length > 0))]
      : [];
  return Object.fromEntries(HARNESS_IDS.map((h) => [h, list(o[h])])) as AgentConsent;
}
