/**
 * Every row of Preferences, as data (docs/design/ui-ux-revamp.md, "Preferences redesign"): its category and
 * section, its name and always-visible description, the names it had before (search finds those too), and the
 * tags that say when a change takes effect. Pure: no store and no IPC, so search and the changed-from-default
 * check are tested on their own. Each page renders the control of a row by its id.
 *
 * The tags come from how each setting is read today, not from the mockup:
 * - Applies on next connect: read when a project's connection starts (devEnv resolves the launcher at connect).
 *   The descriptions say exactly when.
 * - New sessions only: given to an agent session when it starts (idle period, permission defaults).
 * - Experimental: a setting whose behaviour may still change (no row carries it now).
 * The Cockpit mux scrollback pair has no tag: main sends it to the daemon before every topology read (polled for
 * the project on screen), create and reattach, and the daemon applies it at once.
 *
 * Cockpit mux is the only terminal backend, so the backend has no row: it is a legacy mirror
 * ({@link LEGACY_MIRROR_KEYS}), like `theme`.
 */
import { DEFAULT_SETTINGS, LEGACY_MIRROR_KEYS, type AppSettings } from '@shared/settings';

export type SettingsCategory = 'appearance' | 'terminal' | 'agents' | 'panels' | 'hosts' | 'keyboard' | 'maintenance';

export const CATEGORIES: { id: SettingsCategory; label: string }[] = [
  { id: 'appearance', label: 'Appearance' },
  { id: 'terminal', label: 'Terminal' },
  { id: 'agents', label: 'Agents' },
  { id: 'panels', label: 'Panels' },
  { id: 'hosts', label: 'Hosts and limits' },
  { id: 'keyboard', label: 'Keyboard' },
  { id: 'maintenance', label: 'Maintenance' },
];

export const CATEGORY_LABEL = Object.fromEntries(CATEGORIES.map((c) => [c.id, c.label])) as Record<
  SettingsCategory,
  string
>;

export type SettingTag = 'next-connect' | 'new-sessions' | 'experimental';

export const TAG_LABEL: Record<SettingTag, string> = {
  'next-connect': 'Applies on next connect',
  'new-sessions': 'New sessions only',
  experimental: 'Experimental',
};

export interface SettingDef {
  /**
   * Unique. For a stored setting it is its path in `AppSettings` (`fontSize`, `devEnv.memoryMaxMb`), which is
   * how the changed-from-default check, Reset and the footer's pending count find it; an action row (a button,
   * a list) has an id of its own and `resettable: false`.
   */
  id: string;
  category: SettingsCategory;
  section: string;
  name: string;
  description: string;
  /** Today's and earlier labels, so a search for an old name still finds the row. */
  formerNames?: string[];
  tags?: SettingTag[];
  /**
   * Whether the row is a stored value with one fixed default (dot and Reset). False for an action, a list, and
   * a value whose default depends on the install (the renderer: a new profile starts on wterm, an older one
   * stayed on DOM).
   */
  resettable: boolean;
}

const row = (d: Omit<SettingDef, 'resettable'> & { resettable?: boolean }): SettingDef => ({ resettable: true, ...d });

export const SETTINGS: SettingDef[] = [
  // ---- Appearance
  row({
    id: 'colorScheme',
    category: 'appearance',
    section: 'Colour scheme',
    name: 'Colour scheme',
    description:
      'Colours for the whole app: panels, code, diagrams, terminals and the Logs window. Each sample shows the scheme as it draws text, code and changes.',
    formerNames: ['Color theme', 'Theme'],
  }),
  row({
    id: 'matchSystemScheme',
    category: 'appearance',
    section: 'Colour scheme',
    name: 'Match the system',
    description: 'Switch between a light and a dark scheme when the system does.',
  }),
  row({
    id: 'lightScheme',
    category: 'appearance',
    section: 'Colour scheme',
    name: 'When the system is light',
    description: 'The scheme used while the system is light and Match the system is on.',
  }),
  row({
    id: 'darkScheme',
    category: 'appearance',
    section: 'Colour scheme',
    name: 'When the system is dark',
    description: 'The scheme used while the system is dark and Match the system is on.',
  }),
  row({
    id: 'fontFamily',
    category: 'appearance',
    section: 'Text',
    name: 'Terminal and code font',
    description: 'Used in terminals, code, diffs and paths. Pick an installed font.',
    formerNames: ['Font family'],
  }),
  row({
    id: 'fontSize',
    category: 'appearance',
    section: 'Text',
    name: 'Font size',
    description: 'Terminals and code. Any size from 10 to 24 px, one step at a time.',
  }),
  row({
    id: 'diagramWidth',
    category: 'appearance',
    section: 'Diagrams',
    name: 'Diagram width',
    description:
      "How wide Mermaid and Graphviz diagrams are drawn in the Content panel. A diagram's own toolbar can change it for that diagram.",
  }),

  // ---- Terminal
  row({
    id: 'followTerminalCwd',
    category: 'terminal',
    section: 'Behaviour',
    name: "Changes follows the terminal's directory",
    description:
      "Showing an agent tab switches Changes and Explorer to the worktree that holds the agent session's directory.",
    formerNames: ['Changes panel follows terminal cwd'],
  }),
  row({
    id: 'byobuKeybindings',
    category: 'terminal',
    section: 'Behaviour',
    name: 'Byobu-style keys',
    description:
      "Ctrl+a, then z to zoom, n or p for the next or previous tab, a to send Ctrl+a; Shift+Arrow moves between panes. Turn off if a program needs Ctrl+a. The app's own shortcuts always work.",
    formerNames: ['Byobu/screen keybindings', 'Screen keybindings'],
  }),
  row({
    id: 'terminalRenderer',
    category: 'terminal',
    section: 'Renderer',
    name: 'Renderer',
    description: 'How terminal text is drawn. Terminals opened afterwards use it.',
    formerNames: ['Terminal renderer'],
    resettable: false,
  }),
  row({
    id: 'muxScrollbackLines',
    category: 'terminal',
    section: 'Cockpit mux',
    name: 'Scrollback',
    description:
      'Lines Cockpit mux keeps for each pane; the count kept can vary slightly. A change reaches the project on screen within a moment, and a lower count drops older lines from its open panes too. Other connected projects get it when you switch to them or open a terminal there; other hosts when they next connect.',
    formerNames: ['Cockpit mux live scrollback lines', 'Mux scrollback lines'],
  }),
  row({
    id: 'muxPersistScrollback',
    category: 'terminal',
    section: 'Cockpit mux',
    name: 'Keep scrollback across restarts',
    description:
      "Cockpit mux keeps terminal content in its private database on the host so it can recover it. Turning it off erases that stored content as soon as a connected Cockpit mux project receives the setting: within a moment for the project on screen, for other connected projects when you switch to them or open a terminal there, and on other hosts when they next connect. Turning it off asks first.",
    formerNames: ['Persist Cockpit mux scrollback', 'Persist mux scrollback'],
  }),

  // ---- Agents
  row({
    id: 'agentNotify',
    category: 'agents',
    section: 'Sessions',
    name: 'Notify when an agent needs me',
    description:
      'A system notification when an agent waits for an approval or an answer while this window is not focused. It names the agent, the directory and the project, so anyone who can see your screen can read them; nothing from the conversation is shown.',
    formerNames: ['Notify when an agent needs you'],
  }),
  row({
    id: 'agentIdleMinutes',
    category: 'agents',
    section: 'Sessions',
    name: 'End idle sessions after',
    description:
      'How long a session with no app attached and nothing happening keeps running on its host. A running session keeps the period it started with, and a host with an older helper keeps the default. When a session ends this way, its project starts it again on the next connect.',
    formerNames: ['Keep idle agent sessions running'],
    tags: ['new-sessions'],
  }),
  row({
    id: 'agentLaunchProfiles',
    category: 'agents',
    section: 'Sessions',
    name: 'Launch profiles',
    description: 'Choose the default home for agent configuration, skills, sign-in and sessions. Projects can set a different default.',
    resettable: false,
  }),
  row({
    id: 'agentPermissions',
    category: 'agents',
    section: 'Sessions',
    name: 'Default permissions',
    description:
      "What a new session may do without asking; the default is Auto on every agent. A pane can change it for its running session only. Nothing is written to Claude's or Codex's own settings.",
    formerNames: ['Agent permission defaults', 'Claude permission mode', 'Codex permissions'],
    tags: ['new-sessions'],
  }),
  row({
    id: 'agentConsent',
    category: 'agents',
    section: 'Approved directories',
    name: 'Approved directories',
    description:
      "Starting an agent in a directory approves it for that agent: its project settings, hooks, plugins and MCP servers load. Remove one to be asked again. Nothing is written to the agent's own configuration.",
    formerNames: ['Approved agent directories'],
    resettable: false,
  }),

  // ---- Panels
  row({
    id: 'showRunPanel',
    category: 'panels',
    section: 'Layout',
    name: 'Show the Run panel',
    description:
      "Puts the Run panel in a view's layout when the layout is reset. The Layout menu opens it at any time.",
    formerNames: ['Show Run panel'],
  }),
  row({
    id: 'showAllChanges',
    category: 'panels',
    section: 'Changes',
    name: 'Show .git and .beads in Changes',
    description: 'List changes inside .git and .beads too. They are watched either way; this only shows them.',
    formerNames: ['Show all files in Changes panel', 'Show all changes'],
  }),
  row({
    id: 'wrapLines',
    category: 'panels',
    section: 'Content',
    name: 'Wrap long lines',
    description: "Wrap long lines in diffs and files instead of scrolling sideways. The same as the Content panel's Wrap button.",
    formerNames: ['Wrap lines'],
  }),
  row({
    id: 'renderedDiffHighlighting',
    category: 'panels',
    section: 'Content',
    name: 'Highlight changes in the rendered view',
    description: "Mark changed blocks and words in rendered Markdown. The same as the Content panel's highlight checkbox.",
    formerNames: ['Diff highlighting', 'Rendered diff highlighting'],
  }),
  row({
    id: 'contentMode',
    category: 'panels',
    section: 'Content',
    name: 'Mode for the next file',
    description:
      'Diff, Rendered or Raw for the next file opened in Content; Automatic picks by the kind of file. Choosing a mode in the Content panel sets this too.',
    formerNames: ['Default Content mode', 'Content mode'],
  }),
  row({
    id: 'structuredFoldMaxMb',
    category: 'panels',
    section: 'Content',
    name: 'Largest file to fold',
    description: 'JSON and YAML files up to this size can be folded by their structure; larger ones show as plain lines.',
    formerNames: ['Structural fold max size (MB)'],
  }),
  row({
    id: 'workgraphColumnsSoftCap',
    category: 'panels',
    section: 'Workgraph',
    name: 'Workgraph columns',
    description: 'Epic columns that fit side by side in the Columns view. Pinning more is allowed and shows a density hint.',
    formerNames: ['Workgraph side-by-side columns'],
  }),

  // ---- Hosts and limits
  row({
    id: 'sessionIdleTimeoutMin',
    category: 'hosts',
    section: 'Remote projects',
    name: 'Disconnect an idle remote project after',
    description:
      'A remote project left unused this long is disconnected to free its connection and memory. Its terminals keep running on the host, and it reconnects when you select it. 0 never disconnects. Local projects are never disconnected.',
    formerNames: ['Idle session timeout (minutes)', 'Session idle timeout'],
  }),
  row({
    id: 'devEnv.mode',
    category: 'hosts',
    section: 'Limits on each remote host',
    name: 'How terminals start on a host',
    description:
      "A systemd scope holds a remote host's terminals under the memory and process limits below (Linux with lingering enabled). No cap runs them without limits. A host that cannot use the scope runs them without limits and says so in Logs.",
    formerNames: ['Dev environment mode'],
    tags: ['next-connect'],
  }),
  row({
    id: 'devEnv.memoryMaxMb',
    category: 'hosts',
    section: 'Limits on each remote host',
    name: 'Memory limit for terminals',
    description:
      "The most memory a host's terminals may use together, shared by every project on that host. A runaway process is stopped inside the scope instead of the host running out. 32768 MB, or half the host's memory if that is less. systemd scope only.",
    formerNames: ['Dev environment memory cap (MB)', 'Memory cap'],
    tags: ['next-connect'],
  }),
  row({
    id: 'devEnv.tasksMax',
    category: 'hosts',
    section: 'Limits on each remote host',
    name: 'Process limit',
    description: "The most processes and threads a host's terminals may start (TasksMax). systemd scope only.",
    formerNames: ['Dev environment process limit', 'Tasks max'],
    tags: ['next-connect'],
  }),

  // ---- Keyboard
  row({
    id: 'shortcuts',
    category: 'keyboard',
    section: 'Shortcuts',
    name: 'Keyboard shortcuts',
    description: "The app's shortcuts. They cannot be changed.",
    formerNames: ['Keybindings', 'Hotkeys'],
    resettable: false,
  }),
  row({
    id: 'composerKeys',
    category: 'keyboard',
    section: 'Agent message box',
    name: 'Message box keys',
    description:
      'Readline: command-line editing keys in an agent message box (Ctrl+K, Ctrl+Y, Ctrl+R and more; F1 lists them). System: a plain text field. Terminal panes are unchanged either way.',
    formerNames: ['Composer keys', 'Readline', 'Emacs keys'],
    // Kept in the profile's database, not the settings file (an older build's save would drop it).
    resettable: false,
  }),
  row({
    id: 'rememberSentMessages',
    category: 'keyboard',
    section: 'Agent message box',
    name: 'Remember sent messages',
    description:
      "Keep the messages you send from an agent message box in this app's profile, per project, for Up and Ctrl+R after a restart. Off: kept only until the app quits. A message starting with a space is never kept.",
    formerNames: ['Prompt history', 'Message history'],
    resettable: false,
  }),
  row({
    id: 'clearSentMessages',
    category: 'keyboard',
    section: 'Agent message box',
    name: 'Clear sent-message history',
    description: 'Forget the sent messages kept for Up and Ctrl+R: of the project on screen, or of every project.',
    formerNames: ['Clear history', 'Clear prompt history'],
    resettable: false,
  }),

  // ---- Maintenance
  row({
    id: 'settingsFile',
    category: 'maintenance',
    section: 'Files',
    name: 'Preferences file',
    description: 'Where these settings are stored.',
    formerNames: ['Config file', 'config.json'],
    resettable: false,
  }),
  row({
    id: 'logs',
    category: 'maintenance',
    section: 'Files',
    name: 'Logs',
    description: "What the app has logged, in the Logs window. The log file is kept with the app's data.",
    formerNames: ['Diagnostics', 'Log files'],
    resettable: false,
  }),
  row({
    id: 'muxShutdown',
    category: 'maintenance',
    section: 'Danger zone',
    name: 'Shut down Cockpit mux',
    description:
      "Stops the Cockpit mux daemon of every open project. A daemon that still holds live sessions refuses and keeps running, so end those terminals first. It never starts a daemon to stop it, and none starts again until its project reconnects. Quitting the app or disconnecting leaves the daemon running.",
    formerNames: ['Cockpit mux daemon', 'Shut down the terminal service'],
    resettable: false,
  }),
  row({
    id: 'forgetConsent',
    category: 'maintenance',
    section: 'Danger zone',
    name: 'Forget approved directories',
    description: 'Agents ask again before starting in any directory.',
    resettable: false,
  }),
  row({
    id: 'resetAll',
    category: 'maintenance',
    section: 'Danger zone',
    name: 'Reset all preferences',
    description:
      'Back to the defaults. The terminal renderer, approved directories, projects and layouts are kept.',
    formerNames: ['Restore defaults'],
    resettable: false,
  }),
];

export const SETTING_BY_ID = new Map(SETTINGS.map((d) => [d.id, d]));

/** The rows of one category, in order, grouped by section. */
export function sectionsOf(category: SettingsCategory): { section: string; rows: SettingDef[] }[] {
  const out: { section: string; rows: SettingDef[] }[] = [];
  for (const d of SETTINGS) {
    if (d.category !== category) continue;
    const last = out[out.length - 1];
    if (last && last.section === d.section) last.rows.push(d);
    else out.push({ section: d.section, rows: [d] });
  }
  return out;
}

/** The value at a setting's path (`devEnv.memoryMaxMb`). */
export function valueAt(s: AppSettings, id: string): unknown {
  return id.split('.').reduce<unknown>((v, k) => (v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined), s);
}

/** A stored setting whose value differs from its default. */
export function isChanged(def: SettingDef, s: AppSettings): boolean {
  return def.resettable && JSON.stringify(valueAt(s, def.id)) !== JSON.stringify(valueAt(DEFAULT_SETTINGS, def.id));
}

/** The patch that puts one stored setting back to its default (a nested field keeps its siblings). */
export function resetPatch(def: SettingDef, s: AppSettings): Partial<AppSettings> {
  const [key, field] = def.id.split('.') as [keyof AppSettings, string | undefined];
  if (field === undefined) return { [key]: DEFAULT_SETTINGS[key] } as Partial<AppSettings>;
  const current = s[key] as unknown as Record<string, unknown>;
  const fallback = DEFAULT_SETTINGS[key] as unknown as Record<string, unknown>;
  return { [key]: { ...current, [field]: fallback[field] } } as Partial<AppSettings>;
}

/**
 * Every stored setting back to its default, except what Reset all keeps: the terminal renderer (its default
 * depends on the install), approved directories (Forget approved directories) and the permission defaults (saved
 * through their own channel by the caller), and the legacy mirrors ({@link LEGACY_MIRROR_KEYS}: derived again by
 * main, written for older builds only).
 */
export function resetAllPatch(): Partial<AppSettings> {
  const {
    terminalRenderer: _renderer,
    agentConsent: _consent,
    agentPermissions: _permissions,
    ...rest
  } = DEFAULT_SETTINGS;
  for (const key of LEGACY_MIRROR_KEYS) delete (rest as Record<string, unknown>)[key];
  return rest;
}

export interface SearchHit {
  def: SettingDef;
  /** Which text matched first, for the result line. */
  matched: 'name' | 'description' | 'former';
}

/** The words of a query, lower case. */
export function queryTerms(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

/**
 * Rows whose name, description or a former name holds every word of `query` (case does not matter; the words
 * may be in different places). An empty query finds nothing.
 */
export function searchSettings(query: string): SearchHit[] {
  const terms = queryTerms(query);
  if (terms.length === 0) return [];
  const hits: SearchHit[] = [];
  for (const def of SETTINGS) {
    const name = def.name.toLowerCase();
    const description = def.description.toLowerCase();
    const former = (def.formerNames ?? []).join(' \n ').toLowerCase();
    const all = `${name}\n${description}\n${former}`;
    if (!terms.every((t) => all.includes(t))) continue;
    const matched = terms.some((t) => name.includes(t))
      ? 'name'
      : terms.some((t) => description.includes(t))
        ? 'description'
        : 'former';
    hits.push({ def, matched });
  }
  return hits;
}

/** Hits per category, for the counts in the category list. */
export function hitCounts(hits: SearchHit[]): Partial<Record<SettingsCategory, number>> {
  const counts: Partial<Record<SettingsCategory, number>> = {};
  for (const h of hits) counts[h.def.category] = (counts[h.def.category] ?? 0) + 1;
  return counts;
}
