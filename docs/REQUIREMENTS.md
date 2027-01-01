<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=requirements -->

# Requirements

## Objective

Provide a lightweight Electron desktop **agent cockpit** for driving a CLI
coding agent against a single active repository — local or remote over SSH —
while watching the work through first-class review surfaces. A
terminal running the agent is a first-class center surface, peer to the content
viewer, with the beads workgraph, change list, diff/preview content viewer, and
notes as read-only observers. The agent in the terminal performs every
repository write, and the surfaces are read-only projections sourced through a
transport-agnostic provider seam — with one exception: the beads **task detail**
surface mutates issue state through the `br` CLI (see NFR-2).

## Scope

In scope:

- Two operating modes behind one workspace-provider abstraction: **Local**
  (filesystem) and **Remote** (SSH).
- An embedded `xterm.js` terminal as a first-class, dockable center surface
  running an interactive CLI agent harness. Local and remote terminal sessions
  persist across restarts. The one terminal backend is **Cockpit mux**: a standalone
  Ghostty-native PTY multiplexer daemon with persistent local and remote sessions,
  rendered by the selected pane renderer (wterm/libghostty or xterm.js). Every profile
  uses it, whatever an older build stored, with no migration and no setting to choose
  another; terminal sessions an older build left in another multiplexer are not
  touched.
- A per-project **Run panel**: a saved run command (e.g. `npm run dev`) executed
  in its own persistent mux tty (terminal key `run`, kept out of the tab strip),
  with Run/Stop controls. It is a peer of the terminal in the left column.
- A **Sessions dialog** listing the Cockpit mux sessions of every project, with pin
  and destroy, and the agent panes no session of this app runs in (orphans).
- A **static-binary remote helper** (Go), auto-provisioned over SSH/SFTP on
  first connect, serving a narrow read RPC (file read, stat, git
  status/diff/worktrees, beads read, fs-watch) over the SSH channel — no bulk
  transfer or filesystem mount.
- A top horizontal **project tab strip**: exactly one active project visible at
  a time; user-controlled drag reordering (persisted), `Cmd/Ctrl+1..9` switching
  by tab position, and a Manage Projects dialog for deliberate removal. Multiple
  background sessions stay fully live: a backgrounded project's data keeps
  updating so a return is instant, with no warm/hot distinction.
- A Dockview workspace, themed to the shell, with two curated presets (**Edit**
  and **Review**) and a flip action; per-project layout persistence.
- Review surfaces carried forward from v1 and re-homed on the
  provider seam: beads workgraph, changes list, content viewer (unified diff,
  rendered Markdown with changed-block callouts, Mermaid, raw, image-compare),
  task detail, notes, since-seen. All are read-only except **task detail**, which
  mutates beads issue state via the `br` CLI (close/reopen/comment/create — NFR-2).
- **Unified terminal and agent tabs**: the centre terminal group shows one tab strip of
  terminal tabs (Cockpit mux windows) and agent tabs (native Claude, Codex, Pi or Antigravity sessions,
  run on any listed host the project uses, local or remote; experimental), with one `+` control, a per-project tab order, consent
  remembered once per directory, shared attention states and explicit hand-offs between the
  two kinds of tab (FR-16, FR-24, NFR-8). The former separate Agents dock panel is retired.
- A **terminal callback**: from any cockpit terminal pane (local or remote),
  `"$COCKPIT_CLI" open <path>` opens that file as a tab in the Content
  panel of the pane's own project, over a per-project, default-deny socket whose access
  control is the filesystem (FR-15, NFR-7).
- An **attention inbox**: one list, across projects, of the agent windows that need the user,
  stopped or finished while unattended, with a jump to each (FR-18).
- **Hosts**: the machines the projects run on, listed with their state and projects, named by
  the user, and connected or disconnected as a whole; each project shows its host (FR-19).
- An **All projects area**: a second dock beside the project workbench whose content does not
  change with the active project, holding the attention inbox and a Hosts list (FR-20).
- **Projects as groups of windows**: panels that show one location (a directory on a host) and
  follow the active window or stay pinned, on any host (FR-21); terminal and agent windows on any
  listed host, created, shown, reconnected and closed the same way on every host (FR-16, FR-22);
  projects created from a name and a folder, windows moved between projects, and
  delete and merge with an explicit choice for the windows (FR-23); every request addressed to
  its project or location (NFR-9).
- A renderer visual system: Tailwind v4 token layer, app-owned primitives, and
  Radix controls.
- A branded application/launcher icon derived from a transparent source image.

Out of scope:

- Multiple simultaneous diff/preview pairs beyond the single active content
  viewer.
- Editing files in-app (the agent edits; the app observes).
- Direct writes to the working tree or the beads SQLite DB (the app's only
  repository mutation is beads issue state through the `br` CLI, from task detail;
  the workgraph navigation views stay read-only — see NFR-2).
- Remote helper auto-update / version negotiation beyond one pinned protocol
  version with a hard-fail mismatch (which triggers a single re-provision).
- Windows, as the client or as a remote host. Terminals exist on the platforms a Cockpit
  mux artifact is built for: macOS on arm64 and Linux on amd64 or arm64, for the client
  and for a remote host alike. Any other platform gets no terminal, with the reason shown.
- Terminal callback operations other than `open`, and any callback operation that
  mutates repository, terminal or app state (see
  [the callback requirements](requirements/terminal-callback-socket.md)).
- OS notifications or a dock badge for finished turns and agent problems (only the existing
  opt-in notification for a new need exists), and Logs docked in the All projects area.
- Across hosts (FR-22): `cockpit open` from a terminal on a host other than the project folder's
  (no callback socket is bound there); the Run panel anywhere but the project folder; moving a
  live window to another host or another folder, or copying a conversation between hosts; a
  terminal window whose folder changes when the user changes directory in it; merging two host
  records that reach one machine; an agent on a host other than the project folder's shown as a
  split beside a terminal pane (it is a tab of its own); editing the address of a host that only
  other projects' windows use.

## Functional Requirements

- **FR-1 Projects.** A project is a named connection to a repository: `local`
  (a filesystem path) or `remote` (SSH host/user/port/identity + remote path;
  the remote path is absolute, and an add or edit with any other is refused).
  Projects are remembered in app-local SQLite and listed in a top tab strip with
  a type and connection-state badge, in a user-controlled (drag-reorderable,
  persisted) order, switchable by `Cmd/Ctrl+1..9`. Removing a project (via the
  Manage Projects dialog) never mutates the repository or remote host.
- **FR-2 Active project.** Exactly one project is active/visible at a time.
  Switching projects swaps the whole workspace context (terminal, views,
  layout).
- **FR-3 Background-live sessions.** Multiple projects may hold live sessions
  (local, or remote over SSH). A backgrounded session stays **fully live** —
  its terminal, watch, and helper RPC keep running and its Changes/Workgraph data
  stays current — so switching to an already-connected project shows its current
  data immediately with no fetch-on-switch spinner and never another project's
  data. A session ends only by explicit kill or remote idle aging-out, not by
  losing focus.
- **FR-4 Terminal.** Each active project exposes one or more interactive
  terminals bound to the project's working directory, suitable for running a CLI
  agent harness. The terminals are Cockpit mux panes; nothing selects another backend.
  A separately runnable Go daemon (Cockpit mux) owns PTYs, logical
  sessions/windows/panes, Ghostty terminal state, and private persisted
  keyframes/tails. The app connects locally through its protected Unix socket or
  remotely through a raw SSH exec bridge; both paths attach-seed a wterm DOM
  renderer, preserve input/output bytes, keep the history the renderer scrolls back
  through (there is no copy mode), support scoped broadcast, and provide terminal-session rescue controls. Each pane renders
  through a **pluggable renderer** selected by the `terminalRenderer` setting:
  `wterm` (a fresh profile's default) uses wterm's DOM renderer driven by the
  libghostty VT core, `dom` / `webgl` use xterm.js. A per-pane **zoom** toggle
  shows one pane of a window. The WTerm 0.5 path renders
  Kitty's direct PNG/RGB/RGBA transfer subset through bounded Ghostty-WASM image
  storage and a DOM-owned canvas overlay. File-path, shared-memory, URL, Sixel,
  iTerm2, animation, and virtual-placement transports remain unsupported. While
  the mux daemon remains alive, a WTerm renderer reload or reconnect receives a
  quiet direct-graphics seed after its text seed. The negotiated attachment also
  carries the renderer's physical cell dimensions, which resolve PNG placements
  that omit an explicit grid span; xterm and TTY clients receive none. Graphics
  are intentionally absent after daemon exit, restart,
  replacement, or handoff. libghostty WASM is
  served only from Cockpit's private packaged `cockpit-wasm:` endpoint, so the
  Electron `file:` renderer never needs a network fetch or a build-machine path.
  Mux-owned PTYs use `TERM=xterm-ghostty` and receive a private, pinned Ghostty
  terminfo cache, so local and remote hosts need no system-wide terminfo entry.
  Within a logical session, the user-visible placement of windows is durable
  state: creation order, close behavior, visible tab order, and previous/next
  navigation must not be inferred from opaque window IDs. Each logical session
  retains its own ordered window placement and selected window, while each
  window retains its selected pane and split tree. Reload, reconnect, daemon
  recovery, and handoff must restore that complete relationship before input is
  accepted. A future capability to link one window into several logical
  sessions would represent placement as a separate link/placement entity rather
  than make window identity ambiguous. A project opened with no mux window
  gets a first default-shell pane on the panel's first look at it in a
  renderer lifetime; after the user closes the last window (or its shell
  exits) the unified tab strip shows its empty start state instead of
  respawning one (FR-16). Cockpit
  mux topology is keyboard-first—there are no split/window manipulation
  buttons. A renderer-agnostic frontend command layer handles Cmd/Ctrl+T,
  Cmd/Ctrl+D, Cmd/Ctrl+Shift+D, Cmd/Ctrl+Alt+Arrow, Cmd/Ctrl+Shift+[ / ],
  Cmd/Ctrl+W, and Cmd/Ctrl+Shift+Z, then dispatches mux commands identically
  for xterm and WTerm (Cmd/Ctrl+T and Cmd/Ctrl+Shift+[ / ] delegate to the
  unified tab strip, FR-16). The Byobu mode (on by default) also applies to both renderers:
  `Ctrl+A` prefix `z/n/p/a` and bare `Shift+Arrow` are consumed before the
  renderer receives terminal bytes. The daemon is resident:
  quitting the app or disconnecting a project only closes the channel, and only
  the explicit "Shut down Cockpit mux" action stops it (refused while live
  sessions exist) and never starts one just to stop it; after a shutdown that
  stopped it the app starts no daemon on its own until the project is connected
  again, and a shutdown that stopped nothing blocks nothing (FR-17, MP13).
- **FR-5 Terminal resilience (remote).** On an _unexpected_ dropped link or app
  restart, re-attaching reconnects to the same mux pane with scrollback intact (the
  daemon seeds each pane's screen and history on attach); the agent process keeps
  running on the host throughout. A _user-initiated_ disconnect is
  explicit teardown/rebuild (FR-5a): scrollback is not preserved across it.
- **FR-5a Connection state machine.** Each project's connection state is owned
  by a single authoritative state machine in main with guarded transitions
  (`disconnected`/`connecting`/`connected`/`reconnecting`/`failed`); the status
  indicator, terminal, and panels are pure derivations of the emitted status.
  The connection is user-controlled from the status bar: Reconnect is offered
  for any connection of the project that is down (on its own folder's host or
  another host), and Disconnect (with confirmation) for a remote project's own
  folder's host while connected; a local project's own connection has no
  Disconnect there. A
  programmatic disconnect of a local project (the `projects:disconnect` call)
  reports `disconnected`, frees its terminals and watch, and reconnects on the
  project's next activation. A
  user-initiated disconnect tears down the project's terminal attachments and clears
  panels to an explicit "Disconnected" state; reconnect rebuilds a fresh
  provider (re-running helper provisioning), re-acquires + re-focuses the
  terminal, and reloads panels.
- **FR-6 Beads workgraph.** Detect a beads-backed repo and render its task
  graph (ready/in-progress/blocked, dependencies, selected task detail) as a
  first-class view, sourced through the active provider. The view toggles between
  a flat status-grouped list, a parent-child **tree**, and a focused dependency-
  **graph**, with the choice persisted per project. Double-clicking a tree row
  enters a **focus mode** that prunes to that node's ancestor context path plus
  its full subtree (state filter suspended for full context); a slim focus banner
  shows in both tree and graph views, and the graph auto-anchors on the focused
  node and expands its full reachable subgraph. The per-project state filter and
  focus anchor are persisted (sticky across project switches and app restarts).
  Clicking a related bead in the detail panel selects it; a completed
  (terminal-status) blocker is struck through in the Blocked-by list.
  **Reads** (graph, task) use the direct SQLite/JSONL path; **writes** — close,
  reopen, add comment, create child issue, and list comments — go through the
  `br` CLI via the provider (local `spawnSync`; remote over the helper exec RPC),
  surfaced inline in the task-detail panel with a pending state and `br`'s own
  error message shown inline. `br` is always invoked with an argv array (no
  shell). Writes are supported for both local and remote projects.
- **FR-7 Changeset + content viewer.** Show the live per-worktree changeset vs
  a selected baseline (default `HEAD`); render each file through the uniform
  per-type mode model — **Diff**, **Rendered**, and (text-like types only)
  **Raw** — defaulting to the best mode for the type: unified diff, rendered
  Markdown with changed-block callouts and Mermaid, sandboxed HTML preview,
  image compare/view, highlighted code, or structural folding for JSON/YAML
  (FR-13); binary files degrade to graceful
  placeholders that point at Download. Filtering/search across the change
  list. The Content panel holds **multiple open files as tabs** per project:
  opening a file from Changes, Explorer, or a link activates the tab already
  open for that file (identified by its fully-qualified, worktree-resolved
  path, however it was opened) or adds a new one; each tab is labelled with
  the filename and shows the full path on hover, can be closed, keeps its own
  view mode/zoom/scroll/find state while open, and is restored on restart.
  The rendered-
  Markdown mode is GFM-complete in a single whole-document parse so reference
  link definitions, footnote definitions, and reference images resolve across
  blocks; top-level elements are annotated with their source line range so the
  changed-block callout matches against the live `changedLineSet`. Themed
  prose typography (scoped `.agent-cockpit-markdown`, theme-token driven for
  both Solarized themes), syntax-highlighted fenced code (`rehype-highlight`,
  base16 Solarized), and a safe link/image transform (absolute http(s)/mailto
  anchors open via the platform shell with `target="_blank"` + `rel="noopener
noreferrer"`; relative links route through the local-file resolver, while
  empty and `javascript:` anchors stay inert. A fragment link safely scrolls
  and focuses its matching target within the current rendered preview only;
  authored target IDs are preserved and generated heading IDs never collide;
  only
  http(s)/`data:image/` image sources render) are part of this requirement.
  The Content-panel header also provides local 50–200% zoom controls in 10%
  steps, including a visible 100% reset; they never alter application or
  terminal scale.
  Bare/inline HTML written directly in Markdown prose also renders (a fenced
  ` ```html ` block still renders as a plain code listing, matching GitHub):
  it is sanitized against `hast-util-sanitize`'s `defaultSchema` (published as
  following GitHub's own Markdown HTML sanitization rules), extended with two
  narrow protocol widenings — `href` gains `file:`, `img[src]` gains
  `data:image/*` — since this app, unlike GitHub, has a local-repository
  focus, plus a `clobberPrefix` override to keep GFM footnote ids/hrefs
  consistent (accepted trade-off; full rationale in ARCHITECTURE.md
  "Untrusted repository content").
  A **find-in-file** affordance (Cmd/Ctrl+F) searches within the currently
  displayed file across the rendered/raw/diff modes: case-insensitive, with a
  match count, next/previous navigation, and highlighted matches that scroll into
  view. It is scoped to the content panel and does not hijack find from a focused
  input or terminal; image mode has no text search.
- **FR-8 Live updates.** File changes propagate to the views via a layered
  filesystem watch subsystem with a single authoritative watch policy
  (`src/shared/watch/policy.ts`). Local transport uses chokidar + `fs.watch`;
  remote transport sends a derived `WatchSpec` over the `watch.subscribe` RPC
  so the Go helper is policy-driven rather than hardcoding its own exclusions.
  All transports emit canonical events through one ingest pipeline and a central
  renderer dispatch hub; panels subscribe by `WatchCategory` interest and never
  re-implement path filtering. On a remote project, `br` flushes, commits, and
  branch switches auto-refresh the Changes and workgraph panels without a manual
  refresh. The Changes list hides `.git` and `.beads` entries by default (display
  concern, not a watch exclusion); a global **"show all changes"** toggle
  (`showAllChanges` in settings) reveals them. Updates are debounced with one
  shared constant, without stealing scroll position.
- **FR-9 Review state.** Mark reviewed files/hunks, leave local notes against
  project/worktree/file/hunk/block/bead, separate "changed now" from "already
  reviewed" (since-seen), export notes as Markdown. Stored app-local only.
- **FR-10 Layout.** Terminal and content viewer are independent dock panels (the
  terminal panel hosts both terminal and agent tabs, FR-16; a saved layout that still
  contains the retired Agents panel loads without it, with no layout discarded);
  ship two themed presets (Edit, Review); persist and restore layout per project
  and per view, so switching views keeps each view's own layout. The left column
  stacks Workgraph, Task, and Run. The default 3-column layout is proportional to
  the workspace width (`1:3:1`), and a Reset control restores the default at a
  chosen column ratio (`1:3:1`, `1:2:1`, `1:1:1`). Every dockable panel header
  offers a maximize/restore control (Dockview group maximize) that temporarily
  fills the dock area and restores the prior layout.
- **FR-11 Run panel.** Each project has an optional saved run command, persisted
  app-local. The Run panel executes it with Run/Stop controls; the tty stays
  interactive and the process survives IDE restarts. The run command lives in a
  dedicated persistent mux tty (terminal key `run`, one per project), never shown as
  a terminal tab and never moved to another project. Each tty (terminal tabs and the
  run tty) offers a reset control that reattaches its mux pane without killing it, to
  recover a wedged tty. Live terminal renderers belonging to non-active projects are
  reaped after an idle period to bound resource use; the mux pane survives so
  returning to the project reattaches it.
- **FR-12 Sessions management.** A management modal (opened from the terminal
  surface) lists the Cockpit mux sessions of every project (local and remote), pins
  or destroys one, and lists the agent panes no session of this app runs in
  (orphans), which it can only remove; an agent pane that has a tab is managed from
  the strip. Sessions of removed projects stay manageable.
- **FR-13 Structural folding for JSON/YAML.** JSON (`.json`/`.jsonc`) and
  YAML (`.yaml`/`.yml`) files offer a structural-folding **Rendered** view:
  collapsible objects/arrays/mappings/sequences/block scalars with
  always-visible fold toggles, an "N items" placeholder chip per collapsed
  region, and original source line numbers throughout. Everything rendered is
  the file's literal source text — formatting, comments, key order, number
  precision, and YAML anchors are preserved exactly; folding only hides
  lines, never rewrites them. Multi-document YAML streams render every
  document, stacked with labelled separators; YAML anchor definitions and
  aliases carry small linkage badges with tooltips. Parsing runs off the main
  thread; a file that fails to parse degrades to the plain
  syntax-highlighted view with a visible notice, never a blank pane. Files
  larger than the configurable `structuredFoldMaxMb` threshold (Preferences,
  default 10 MB, bounds 1–100) fall back to the plain syntax-highlighted line
  view with the mode switcher unchanged. This fallback is reachable via a
  dedicated read-cap override: a json/yaml file strictly between the
  threshold (T) and twice the threshold (R = 2T) reads successfully and
  degrades to the plain view; a file above R still refuses (the generic "too
  large to preview inline" placeholder, folding view unchanged) rather than
  degrading — remote additionally clamps R to a 12 MB effective ceiling (a
  frame-size constraint of the remote helper RPC). Diff is unchanged from
  other text-like files; Raw for json/yaml also reads at the same raised cap
  as Rendered (so the two never disagree about whether a given file is
  available to preview at all).
- **FR-14 Sortable, filterable table for CSV/TSV.** CSV (`.csv`) and TSV
  (`.tsv`) files offer a **Rendered** view that is a read-only table: the first
  record is the header, columns sort ascending/descending/off by clicking the
  header (all-numeric columns sort numerically, other columns in
  case-insensitive natural order, empty cells always last), and a text filter
  matches case-insensitively across every cell and reports "N of M rows".
  Quoted fields (embedded delimiters, newlines, doubled quotes), CRLF/LF line
  endings, a BOM, and ragged rows parse correctly. Responsiveness and memory
  are bounded: parsing, sorting and filtering run off the main thread, only
  the visible rows are rendered, and a file larger than a **memory budget
  derived from the renderer's remaining heap** (hard ceiling 32 MB, floor
  1 MB) is not loaded into the table at all — the view shows a notice naming
  the file size and the budget, and Diff and Raw remain fully available. The
  table is not wrappable and is not covered by find-in-file (the filter is its
  search); on a remote project the table is additionally limited to the remote
  helper's file-read cap.

- **FR-15 Terminal callback (`cockpit open`).** A process in a cockpit terminal pane (a
  user or an agent) runs `"$COCKPIT_CLI" open <path>` and the file opens — or is
  activated, if already open — as a tab in the Content panel of the pane's own
  project, with the usual tab identity (the fully-qualified path including the
  worktree). It works for local and remote projects, including splits and new windows
  (not panes created by the in-pane `cockpit-mux` commands). A project's panes only ever
  reach that project: two projects on one host never cross, even when the other started
  the mux daemon. A path inside a linked worktree opens with that worktree
  in its identity (also through a symlinked path); a path outside the project opens as
  an external file. The Content panel is shown without moving keyboard focus from the
  terminal; when showing it would hide the terminal, change the group in use, leave a
  maximized group or resize the terminal, the open is recorded and a status-bar cue
  offers to show it. With the project disconnected, never activated in this run of the
  app, or a stale or missing socket in the environment, the CLI exits non-zero within
  5 s with a clear message and the UI does not change; panes survive an app restart and
  work again once their project is re-activated. The channel is a
  general, versioned terminal → app socket whose only operation is `open`. The numbered
  requirements are in
  [docs/requirements/terminal-callback-socket.md](requirements/terminal-callback-socket.md).

- **FR-16 Unified terminal and agent tabs.** The terminal panel shows one tab strip whose
  tabs are terminal tabs (Cockpit mux windows) or agent tabs (one native harness session
  each), told apart by an icon; an agent may sit in a terminal window's split (FR-17). There is one
  way to create a tab on every host: the `+` button and Cmd/Ctrl+T open a terminal at once on the
  active tab's host, in the active tab's folder (no dialog); Cmd/Ctrl+Shift+T and "New agent…" in
  the menu beside `+` open the New agent dialog (agent, host, folder, a new or an earlier session,
  and the model, approval and effort the session starts with; every field has a default, so Enter
  starts and Esc starts nothing; Alt+1 to Alt+4 choose the agent and the one used last is
  preselected; the host and folder are the active tab's, or the project folder with no tab, and
  any listed host can be chosen, FR-22); "New terminal in another folder…" opens
  the same Host and Folder controls for a terminal. The folder field is an editable path with
  completion, a Browse tree and quick picks (this tab's folder, the project's folders on that
  host, recent folders) that only fill the field, and a folder that does not exist or cannot be
  read keeps Start disabled with the reason under the field. Completion, Browse and the check
  work on any listed host that is already connected, and never connect one: they show folder
  names only (a link to a folder is marked), at most 500 per folder and within 5 s, say when a
  list was cut short, and list a dot folder only once the typed name starts with a dot. On a
  host that is not connected, or one whose helper is older, the path is typed and checked when
  the window opens, and the dialog says so. A tab is named by its session title,
  its agent or "shell", never by its directory; a short folder hint follows the name only where it
  tells two tabs on the same host apart. Tabs of both types interleave in a free order saved per
  project; select, rename, reorder and close work for every tab; closing an agent tab ends
  its session and asks only while a turn or approval is pending. The first agent launch in a
  directory shows the consent disclosure (in the dialog, or inside the new tab for an entry with
  no dialog) and starts nothing until Start;
  the approval is remembered per harness and directory by the app and revocable in
  Settings. Agent tabs show needs-you, running and ended marks (not by colour alone), the
  status bar counts the agent tabs that need the user (all projects, and this project's share),
  Cmd/Ctrl+Shift+J jumps to the next one from any panel (the active project's first, then the
  longest-waiting one elsewhere, FR-18), and an optional OS notification (off by default)
  announces a new need while the window is unfocused. An agent command can be typed
  (never run) into a terminal tab, terminal output can be attached to an agent composer
  (never sent), and a session can switch between its native view and the harness TUI in a
  terminal tab of a local project (Antigravity has no terminal view). The agent pane itself
  is FR-24. An empty strip shows a start state. A project
  remembers its agent sessions: one whose host process ended while its tab was open (a helper
  ends an unattended, quiet session after an idle period, 30 minutes unless changed in
  Preferences) is started again, resuming its conversation in the same tab, when the project
  next connects. The
  numbered requirements (U1 to U13), constraints and accepted residuals are in
  [docs/requirements/unified-tabs.md](requirements/unified-tabs.md).

- **FR-17 Agent panes in the Cockpit mux topology.** In a local project, an agent session can have a pane in the daemon's topology: its own window, or a
  split beside a terminal pane. The daemon owns placement (window, layout, order, active pane,
  zoom) and restores it after a crash with every pane's key and host reference
  (`<profileHash>/<agentId>`); the helper's session broker owns whether the session exists and
  is live. The daemon stores an identity, never a process or content; a pane of a gone session
  shows ended in place with a resume path ("Resume session" only when the app saw a turn,
  otherwise "Start a new session here"); closing stops the session before the pane is destroyed;
  reconcile gives each live session exactly one pane, in a new last window; another profile's
  panes are left alone; main decides every destroy of an agent pane. An older daemon refuses a
  home holding an agent pane, and a daemon without the operation leaves agent tabs as they were.
  The daemon stays resident across app quit and project disconnect (FR-4). The numbered
  requirements (MP1 to MP13) are in
  [docs/requirements/mux-agent-panes.md](requirements/mux-agent-panes.md).

- **FR-18 Attention inbox.** One list, across every project, of the agent windows that need
  the user (an approval or a question), whose session stopped unexpectedly or failed to start
  again, or that finished a turn while the user was not looking at that window. A need stays
  until it is answered and cannot be dismissed; a problem or finished item leaves when its window
  is visited or when dismissed, and nothing is recorded for the window the user is looking at.
  Items are not kept across an app restart. The list opens from a top-bar Attention button (the
  count of windows that need the user, and a dot when a problem or finished item is unseen) and
  Cmd/Ctrl+Shift+A, and can be docked as a panel; project tabs carry the same count and dot for
  their project. Activating an item switches to its project and window and focuses the waiting
  request, without approving anything and without activating another dock panel, and the status
  bar says where it went. A project whose agent windows the app cannot see because it is not
  connected is named in the list with a Connect action, so the list never reads as complete when
  it is not. Design: [docs/design/ui-host-project-model.md](design/ui-host-project-model.md)
  ("Attention inbox") and [docs/ARCHITECTURE.md](ARCHITECTURE.md) ("Attention Inbox").

- **FR-19 Hosts.** Every project runs on one host: this computer, or the remote host its
  connection names. Projects whose connections resolve to the same account and machine (the
  same resolved user, host, port and identity file, so an SSH alias and the name it resolves
  to) are on one host, and share its connection. A Hosts dialog, opened from a top-bar Hosts
  button, Cmd/Ctrl+Shift+H or the status bar's host chip, lists each host with its short code,
  name, address, state in words with how long, and its projects, and offers the one action its
  state calls for: Connect (every project of the host connects; none becomes the active one),
  Disconnect (after saying that the host's projects disconnect while sessions keep running on
  the host), or Reconnect after a failure; it shows loading, empty and error states and every
  action is keyboard operable. A remote host can be renamed; an empty name restores the
  default, the alias or host name as typed. A remote host's address (user, host, port) can
  be edited: the dialog first shows every project that changes, which connected projects
  disconnect first and whether the address is the same machine, another one or another
  known host, and changes nothing until the user confirms; nothing reconnects by itself,
  and agents ask for consent again at the new address. "Add host…" lists a remote host
  (address, optional key file and name) without a project and without connecting it. A host added
  by mistake can be removed (Remove, offered only for a host added that way, then an explicit
  Remove host that the Enter or a held key that opened the confirm cannot reach); Remove is disabled, saying why, while a project, window, pinned
  panel or note uses the host or it is connected, and main checks that again. A removed host is no
  longer listed and the same address can be added again; no project and no consent change. A
  project's own project folder is changed from the folder list in Manage projects ("Change…"); that dialog
  is titled by the project's name and its project folder, and says that only that project changes and
  that the change disconnects the project on every host it uses. The status
  bar shows the host as a chip: its short code in its identity hue, with the state drawn on the
  border and a mark, never by hue alone. Project tabs and Manage projects rows name no host and
  no host code (the host of a project's project folder is only its default): a tab shows its position, a dot for
  the project's connections together, its name, its attention marks and a `! host` badge while
  one of its hosts is down, with the full connection in its
  tooltip, and every Manage projects row looks the same. A host's name never affects agent consent, which stays
  per project address. Hosts add data only: an existing profile loads unchanged, and an older
  build keeps working on a profile a newer one used. Design:
  [docs/design/ui-host-project-model.md](design/ui-host-project-model.md) ("Hosts dialog",
  "Host chip") and [docs/ARCHITECTURE.md](ARCHITECTURE.md) ("Hosts (first-class, derived from
  projects)").
- **FR-20 All projects area.** The window body is split once: the project area holds the
  workbench as before (its panels, saved layouts per project and per view, Edit and Review), and
  the All projects area is a second dock beside it whose content, arrangement, size and keyboard
  focus do not change when the active project changes. It holds the attention inbox and a Hosts
  list (docked Logs was dropped; work across projects and a Bottom or Left side are follow-ups) and never a terminal or a
  panel that follows the active project; no panel can be dragged between the two areas. It docks
  on the right at 340px by default, is resized by dragging (at least 280px wide, never leaving the
  project area under 720px wide or 360px tall), and shows and hides instantly. It starts hidden
  for every user until shown by a toggle at the right end of the top bar, Cmd/Ctrl+Shift+G (which
  also moves the keyboard in, and gives it back on hide), the Layout menu's "All projects area"
  section, or Dock in the Attention popover (which moves the keyboard into the docked list). A
  project switch (a project tab click or chord) leaves the keyboard in the area when it is there:
  no terminal or agent pane of the new project takes it on its own. Only a jump (activating a
  row) moves it into the project, and Ctrl+` still goes to the terminal. While the docked list is on
  screen the Attention button (which keeps the count) and Cmd/Ctrl+Shift+A move the keyboard into
  the list and back instead of opening the popover. Rows of the project on screen are tagged
  "here" with a stronger project name; a project switch never reorders, filters or scrolls the
  list, and "This project only" stays an off-by-default toggle. Maximising a project panel group
  fills the project area only. Closing the area's last panel hides it. The area is remembered in
  one new renderer value for the whole app (shown, side, sizes, arrangement); no saved project
  layout is read differently or rewritten, a project layout that holds the Attention panel keeps
  showing it, the settings file gains no key, and an older build ignores the value. Design:
  [docs/design/ui-global-area.md](design/ui-global-area.md) and
  [docs/ARCHITECTURE.md](ARCHITECTURE.md) ("All Projects Area").
- **FR-21 Panels by location.** Changes, Explorer and Workgraph show one location: a directory on
  one host. Each project has one panel setting: follow the active window (an agent window or a
  terminal window shows its own directory, on whichever host it runs; a terminal whose folder was
  not kept, and a tab that waits for its host, show the project's directory) or pin (to the
  project's directory or to another directory one of its windows uses, on any host; a pin at a
  location the project has no window, folder or earlier pin at is refused). A location on a host
  that is not connected stays the shown one: the panels then show that host's not-connected state
  with its reason and Reconnect, and no data; while that host is connecting they say so. A shown
  location that is not a project's own folder and is too broad to watch (the filesystem root, a
  home directory, a directory that contains a project folder) is read and shown but not watched:
  the chip says "not live", and the panels there change when the location is shown again or a
  panel is refreshed. A location chip at
  the left of each of those panels' first toolbar row names the directory and its host and says
  "following" (outlined) or "pinned" (filled); its menu sets the mode or pins to another of the
  project's locations, and a change of the shown location within a project is announced once to
  assistive technology. A panel never shows another location's data, not even for one frame of a
  project or window switch, also between windows on different hosts. Two projects at the same directory share its panel data and its worktree
  selection. A project an existing profile already had keeps what it showed: pinned to its
  directory, or following when "Follow terminal cwd" was on; a project added afterwards follows.
  File reads, downloads and line notes of a Content tab opened at another location stay at that
  location. Design: [docs/design/ui-host-project-model.md](design/ui-host-project-model.md)
  ("Panels and the location chip") and [docs/ARCHITECTURE.md](ARCHITECTURE.md) ("Panels by
  location").
- **FR-22 Windows on other hosts.** A project can run a
  terminal window or an agent window on a host other than its project folder's. An agent there is started
  from the New agent dialog, whose Host selector offers every listed host with its state (on a
  host that is not connected the folder is typed, as FR-16 says, and the tab waits for the host,
  then checks the folder and asks for the approval in the tab), or from a tab's "New <kind> in…";
  it is approved for that host only (an approval of the same path on this computer or on another
  host does not count, and nothing starts before it), runs on that host, and is restored,
  restarted, resumed, forked, rewound and closed there. Its tab is an agent tab of its own (never
  a split or a pane of a terminal window), and it follows the status of the project's connection
  to that host alone. An agent call never follows a host the window names: the host is the one
  the app recorded when the session started. One rule decides what is offered in a folder: a
  feature is available there when that folder's host is connected for the project and the
  feature's own precondition holds (an approval, an idle session, a listed window); which host the
  project folder is on is never a precondition, except for the Run panel and `cockpit open`,
  which stay at the project folder (see Out of scope). The
  window's host connects for the project without changing the active project, on a switch to the
  project and also for the project restored as the active one when the app starts, in the
  background (a host that does not connect then is a warning in the log and leaves Reconnect
  available, never a failed start); a host that is down
  affects only the windows on it, and the project folder's host going down leaves the windows on other hosts
  running. Main remembers each such window from the first time its host lists it and forgets it
  only when the user closes it. The Hosts dialog lists a host that only another project's windows
  use, and its Connect and Disconnect cover those windows. Such a window is its own tab in the project's strip, with a
  host chip on every tab once the project spans two hosts, and an offline card (Reconnect, Open
  Hosts, Show in Logs) while its host is down. The project's connection to each host has one
  status, and every surface shows that one: the same offline card and Reconnect for a tab on the
  project's own folder's host, the status bar ("project · tab · host folder" for the shown tab,
  and a list of the project's hosts with each one's state and Reconnect), the project tab (a
  `! host` badge while one of its hosts is down) and the Sessions dialog (sessions on every host
  the project is connected to). A host going down changes only what is on that host. ⌘T opens a
  terminal on the shown window's host, in
  that window's folder, exactly as on the project folder's host (main creates it and answers with the window); on
  a host that is down the tab is accepted and waits, opening when the host connects or saying
  why it could not (the folder is missing there); and
  "New terminal in another folder…" picks the host and folder. Selecting a project tab makes it active at
  once and never waits for, or reconnects, a connected host. Design:
  [docs/ARCHITECTURE.md](ARCHITECTURE.md) ("Windows on Other Hosts", "One Status per Presence").

- **FR-23 Projects as names; moving windows between projects.** A project is a name for a group of
  windows. Its stored connection is its **project folder**: a host and a folder on it, where a new tab
  opens when nothing else decides. The UI calls it nothing else: no "home", and a host is named by its
  name. "New project…" asks for a name (optional: an empty one is the folder's name) and, with the same
  Host and Folder controls as every create dialog, a folder on any listed host; that folder becomes the
  project folder and the project's first tab, a terminal, opens there. A first tab that is refused keeps
  the dialog open with the reason, a retry uses the same project, and cancelling leaves no project
  behind. "New project from folder…" is the one-step shortcut for a folder on this computer. A project
  that has a name and no tab yet (created by a move's "New project…", or left by a move that was
  refused) is listed in Manage projects under "No windows yet" with "Choose folder…", the same Host and
  Folder dialog, or takes its project folder from a tab moved into it. Manage projects lists, under each
  project, the folders it uses on every host: its project folder first, then the folder of every tab the
  app remembers, grouped by host, each with what runs in it. Only the project folder can be changed
  there ("Change…"): the existing edit of the project's connection, with the same consequences (the
  project is disconnected on every host it uses; what runs in its tabs keeps running) and the same
  limit (a project keeps the kind of connection it was created with: this computer, or a host over
  SSH). Every project
  can be renamed (a double-click or F2 on its tab, or "Rename…" in Manage projects); only the name
  changes, nothing disconnects, and the name stays across restarts. A terminal tab or an agent tab moves into
  another project by its tab menu ("Move to project…", keyboard operable) or by dragging it onto
  that project's tab; the window keeps running on the same host and nothing is written on the host
  for an agent window. A move never changes the host a window runs on. A terminal window
  may move into a project whose project folder is on another host, where it becomes one of that project's windows on
  another host (FR-22), and so may an agent window: its session keeps running on the host it is on
  and it becomes one of the target's agents on that host. A terminal window that shows an agent as a split moves the same way;
  into a project whose project folder is on another host the agent leaves the split first and arrives as a tab of its own. The Run panel's terminal, the host's first terminal session's tabs and a project's first tab
  while it has others are never moved, each with its reason; an older mux daemon is refused with
  "Reconnect to update". Deleting a project asks what happens to its windows (move them to another
  project, close them, or keep them as orphans; none is preselected) and reports what was done;
  merging a project into another moves all its windows and removes it. Windows whose project is
  gone (deleted with "Keep them, without a project", or removed by an older build) are listed as orphans with a one-time notice; an orphan agent
  window can be moved or forgotten, an orphan terminal window only forgotten. "Go to" (a top-bar button and Cmd/Ctrl+Shift+P)
  lists every window and every project with a tab (name-only projects are not listed) to jump
  to. A tab's menu offers "New <kind> in…": the agent dialog with that tab's harness chosen, or the
  terminal's Host and Folder dialog, starting from the tab's host and folder; it starts a new window and
  moves nothing. Design:
  [docs/design/ui-host-project-model.md](design/ui-host-project-model.md) and
  [docs/ARCHITECTURE.md](ARCHITECTURE.md) ("Moving Windows Between Projects").

- **FR-24 Native agent pane.** An agent tab shows one harness session (Claude, Codex, Pi or Antigravity)
  in a native pane: the transcript (Markdown, with Mermaid and Graphviz diagrams drawn in place once their
  fence closes), the plan, the subagents of the session, its approval and question cards, and a composer.
  A harness command that sets a preference is a native control (model, effort or thinking, permission mode
  and the like), applied to the running session only and never written to the harness's own
  configuration. A message sent while a turn runs waits in a visible queue whose entries can be edited or
  cancelled; when the turn ends the waiting messages go together as one message, except that a message
  starting with `/` or `!` goes alone. Where the harness can take a message into a running turn, Send now
  (one message) and Send all now (the queued messages up to the first command) add them to it without
  interrupting it. While such a turn runs, Enter in an empty message box sends all queued now and
  Cmd/Ctrl+Enter queues the typed text and does the same; Up in an empty box takes the newest back to edit. Cmd/Ctrl+W with focus in an agent tab closes
  that tab (asking while a turn or an approval is pending) and never closes the main window. Where the
  harness supports it the pane also offers images in a message, `@` file mentions from the session's
  directory, a typed `!command` run only after a per-command confirm (Codex, Pi), compaction (Codex,
  Pi) and a thread goal (Codex: set, clear, resume), Fork into a new tab (Claude, Codex, Antigravity),
  Rewind to an earlier message (Claude's file edits, Codex's history; dry-run and confirmed by main), and
  the launcher's earlier sessions to resume, archive or delete (a session held by any window of the profile
  is never acted on; main confirms a delete). The context meter, cost and plan limits follow the host's
  `harness.yaml`. Design: [docs/design/agent-pane-controls.md](design/agent-pane-controls.md),
  [docs/design/ui-subagents-area.md](design/ui-subagents-area.md) and
  [docs/reference/harness-yaml.md](reference/harness-yaml.md).

- **FR-25 Native agent launch profiles.** Preferences lists named profile homes and lets the user choose
  a named default or **No launch profile**. A project may override the app default and a new agent window
  may override the project. Resolve the selected home on the launch host. A named window uses its bound
  home for harness configuration, personal instructions and skills, account sign-in, earlier sessions,
  and subsequent session operations. Preserve that binding on reattach, restart, restore, and fork. A
  missing or changed home leaves the window recoverable. With no profile, use ordinary harness locations
  and preserve existing windows. Sign-in uses the harness's account flow without requiring API keys.
  [Design](design/agent-launch-profiles.md) · [Tests](test/agent-launch-profiles.md)

## Non-Functional Requirements

- **NFR-1 Security boundary.** The renderer stays sandboxed
  (`contextIsolation`, no `nodeIntegration`, `sandbox: true`). The terminal,
  PTY/SSH host, provider RPC, and file/process access live in the main process
  behind a narrow, input-validated preload bridge. Repository Markdown/Mermaid
  remain untrusted: Markdown (including bare inline HTML) is sanitized via
  `hast-util-sanitize` and DOMPurify before render; Mermaid/Graphviz compile to
  SVG via a bundled, same-origin library and that SVG output is likewise
  DOMPurify-sanitized before insertion (no iframe — the input is a narrow DSL,
  not arbitrary HTML).
- **NFR-2 Write boundary.** The app writes its app-local SQLite store and — as
  the single repository-mutating exception — beads issue state through the `br`
  CLI (close/reopen/comment/create). That path preserves `br`'s audit trail,
  policy gates, WAL handling, and JSONL sync, is always invoked with an argv array
  (no shell, so issue ids / titles / messages cannot inject), and never writes the
  working tree or the beads SQLite DB directly. All other repository mutation
  happens through the agent inside the terminal, never through app IPC.
  The Download capability adds one bounded, **non-repository** write: at
  explicit user request, a file is copied OUT of the repository to a
  user-chosen destination on the app host (native Save-as dialog in main; no
  file bytes cross IPC); it never writes into the repository, local or remote.
- **NFR-3 Remote footprint.** The only hard remote-host prerequisites are an
  SSH account on a supported platform (Linux or macOS, see Out of scope) and the
  ability to run the uploaded static binaries (the helper and the `cockpit-mux`
  daemon). No package manager, language runtime, terminal multiplexer, or root is
  required.
- **NFR-4 Reconnect.** Remote channels recover from dropped SSH connections
  without blanking the app shell; views show connection state and reconnect
  affordances.
- **NFR-5 Responsiveness.** Per-location data is kept isolated (one `byLocation`
  slice per shown location) and pushed in from outside React, so a single active
  project's interactions (terminal latency, diff render) stay responsive
  regardless of how many background sessions exist. The live set is bounded by
  explicit kill plus remote idle aging-out (`sessionIdleTimeoutMin`).
- **NFR-6 Untrusted content.** Repository file content is untrusted: large
  files degrade to size/binary notices, Markdown (including bare inline HTML)
  is sanitized, and Mermaid/Graphviz SVG output is sanitized before insertion
  into the same document.

- **NFR-7 Terminal callback boundary.** The callback socket is terminal → app only and
  default-deny: its single allowlisted operation, `open`, only reads and displays.
  Access control is the filesystem (a 0700 directory and a 0600 socket; the Linux helper
  also checks the peer uid) and the identity it carries (the project by socket, the pane by
  environment) is not a secret, so any process of the same user can use it — the stated
  trust boundary. Input is bounded (64 KiB frames, one request per connection, read
  deadlines, connection caps, a per-project rate limit) and a request can never name
  another project. Launching the app from inside a cockpit pane never makes its own panes
  call back into the outer app.

- **NFR-8 Agent consent and hand-off boundary.** Starting or restarting a harness (a
  native session or a harness terminal window) in a directory requires a recorded approval
  for that harness and directory; the main process resolves the directory's real path once,
  checks the record and starts the harness in the resolved path, and a renderer settings
  patch can never write the record. Nothing is written to a harness's own configuration or
  trust list. A new session starts with the default its profile stores, per harness. The shipped default is
  the harness's auto mode (Claude `auto`, Codex Auto-review, Antigravity Auto; Pi has no approval
  step, never asks and has no Preferences default): a new profile records it, and a profile that
  stored the earlier default (Ask) is converted to it once, with a copy of the settings file kept
  beside it, and is told so once in the window (what changed for which agent, where the copy is,
  where to change the default); that notice never holds up the start and never repeats. Any other
  stored default, and every existing session's own record, is kept exactly; a
  default that is not stored (an older build's settings save can drop it) is Ask, never an auto
  mode; and a harness that cannot run the default starts at Ask and says so. An earlier Claude or
  Codex conversation that is resumed (from the list of earlier sessions or from an ended pane) is
  not a new session: it starts at the level it last ran with, from the app's own record of that
  conversation, unless the user chose another in the dialog; a level in which nobody asks the user
  or there is no sandbox is restored only when it is the default, and otherwise the conversation
  resumes asking and says so; a conversation the app has no record of resumes at the default.
  Preferences can make any permission mode a harness offers the default; a default in which
  nobody asks the user (Claude bypass, Codex Full Access or Auto-review) that the profile does
  not hold already is saved only after an explicit confirm, enforced in main, and a stored
  config that names no Codex reviewer starts Codex with the user answering. A hand-off types only one line of printable text (at most 4096 characters, no
  control or Unicode format characters) through the terminal's own paste path, never a
  newline, and refuses (fails closed) when the target pane has input broadcast on or its
  broadcast state is not positively known (cannot be read, or the pane is not listed yet). A command is typed
  only into a terminal on the host of the agent it comes from (a path in it is a path on that host): the
  chooser lists only that host's connected terminal tabs and says so when the project has others, a tab on
  any other host is refused again at the moment of sending, and an agent that nothing places on a host
  reaches no terminal. The rule compares hosts; which host the project folder is on never decides. The OS notification carries no
  conversation text.

- **NFR-9 Explicit addressing.** Every read, beads write, Download, terminal and mux request from
  the renderer names the project, terminal scope or location it acts on, and main refuses a
  request that names none; no request is served by whichever project happens to be active, with
  no exception. A folder listing or folder check names a host and an absolute path, is answered
  only for a listed host that is already connected, and main refuses a path that is not absolute,
  holds a control character or is too long before anything is read. Design:
  [docs/ARCHITECTURE.md](ARCHITECTURE.md) ("Explicit addressing at the IPC boundary").

## Workflow

The high-level user loop:

1. Add a project (local path, or remote SSH target + remote path) and activate
   it from the top tab strip.
2. The cockpit connects the project's provider (immediate for local; SSH
   handshake + helper provisioning + mux daemon attach for remote) and restores that
   project's saved layout.
3. Drive the CLI coding agent in the embedded terminal. The agent performs all
   repository writes.
4. Watch the work through the read-only surfaces: the beads workgraph for task
   context, the changes list + content viewer for what the agent edited, the
   since-seen queue for what changed since the last review pass.
5. Mark reviewed state, leave local notes, and export notes as Markdown for
   handoff back to the agent.
6. Switch projects from the tab strip (or `Cmd/Ctrl+1..9`); only `activeId`
   moves — the outgoing project's session stays fully live (its data keeps
   updating in the background) and the incoming project's already-warm data
   renders immediately.

## External Dependencies

- **Electron** desktop shell (main + preload + sandboxed renderer).
- **React 18 + TypeScript**, built with Vite via `electron-vite`.
- **Dockview** workspace layout system.
- **Tailwind v4** token layer + **Radix** primitives for the visual system.
- **Cockpit mux** (`cockpit-mux/`, Go with the libghostty VT core) as the terminal daemon,
  built for macOS arm64 and Linux amd64 and arm64 and shipped with the app; **xterm.js** and
  **wterm** (`@wterm/dom`, `@wterm/ghostty`) as the pane renderers.
- **ssh2** for the remote SSH transport, SFTP upload, exec and streaming exec (the helper RPC
  and the mux bridge).
- **simple-git**, **chokidar**, **better-sqlite3** for local git/watch/beads
  reads, and the app-local SQLite store.
- **unified / remark / rehype / rehype-raw / rehype-sanitize / rehype-highlight**
  - **DOMPurify** for single-pass sanitized Markdown (including GitHub-style
    sanitized bare inline HTML) with syntax-highlighted fenced code; **mermaid**
    rendered inline as sanitized SVG (no iframe).
- **jsonc-parser** + **yaml** for source-mapped structural folding of
  JSON/YAML in the content viewer's Rendered mode (both zero-runtime-dependency).
- **Go** (`CGO_ENABLED=0` static cross-compile) for the remote helper binary.
- Remote host: SSH account, ability to run the uploaded helper and mux binaries.

## Acceptance Criteria

- Adding a local project and a remote project, switching between them, and
  having each show its own terminal, beads graph, and changeset.
- Killing the SSH link mid-agent-run and reconnecting returns to the same mux
  pane with the agent still running and scrollback preserved.
- Editing a file via the agent in the terminal updates the changes list and the
  content viewer for the active project, and does not update an inactive
  project's views.
- On a remote project: a `br` flush, a commit, and a branch switch each
  auto-refresh the Changes panel and the workgraph panel without a manual
  refresh (FR-8 remote transport parity).
- The Changes list hides `.beads` entries by default; enabling "show all
  changes" reveals them (FR-8 surface policy).
- The remote helper is uploaded and launched automatically on first remote
  connect with no manual host-side install.
- Renderer surfaces (shell, rail, Dockview host, panels, controls, rows,
  badges, dialogs, status) are styled through shared roles/components, not
  per-element inline styles.
- From a local mux pane, `"$COCKPIT_CLI" open ./README.md` opens or
  activates that file's tab in the pane's own project and the terminal keeps the
  keyboard; two projects on one host never cross (FR-15).
- With the project disconnected, never activated in this run of the app, or a stale or
  missing socket in the environment, the CLI exits non-zero within 5 s with a clear
  message and the UI does not change; after an app restart a pane of a re-activated
  project still works (FR-15, NFR-7).

- In an unapproved directory, a `+` Claude or Codex tab shows the consent disclosure with no
  host or process started until Start; the next launch there is immediate; Settings revokes
  it; terminal, Claude and Codex tabs dragged into an interleaved order keep it across a
  project switch and an app restart (FR-16, NFR-8).
- A pending agent approval in a background tab shows its mark and the status-bar count, and
  the jump chord selects it without changing any other dock group; "Type in terminal tab"
  leaves the command at the prompt unexecuted and a multi-line command is refused (FR-16,
  NFR-8).
- On the Cockpit mux, a window holding an agent pane beside a terminal pane survives a daemon
  SIGKILL and relaunch with the same layout, keys and agent tab names and order; reconciling
  again adds no pane; quitting the app leaves the daemon running, and after "Shut down Cockpit
  mux" stops it no daemon starts again until the project reconnects; when none was running it says
  so and blocks nothing (FR-17).
- With approvals pending in two projects, the Attention button counts both, each project tab its
  own; answering one removes its row and a need offers no Dismiss; a turn that finishes in a
  background window adds one Finished row that visiting the window clears, and a turn that finishes
  in the window on screen adds none; a disconnected project with agent windows is named with
  Connect; activating a row of the other project switches to it and focuses the request card
  without activating another dock panel, and the status bar says where it went (FR-18).
- With two projects on one host and one on another, the Hosts dialog lists two remote hosts with
  their projects; Connect on the first connects both of its projects over one connection without
  switching projects; Disconnect asks first and then leaves both disconnected; a rename shows on
  every chip; an older build opened on the same profile lists and edits its projects as before
  (FR-19).
- On a profile with no saved area value the window looks as before with the area hidden; the
  toggle shows it on the right at 340px holding Attention and the project area narrows once;
  with the keyboard in the docked list, Cmd/Ctrl+2 or a click on a project tab switches project
  and the keyboard stays in the list, whether a terminal or an agent
  tab is on screen in either project, while the rows keep their order and the "here" tags move;
  activating a row switches to its project and moves the keyboard into that window (to the
  request when it needs the user); Cmd/Ctrl+Shift+G hides the area and gives the keyboard back; a
  project layout holding the Attention panel still shows it; after a restart the area is as it was
  left, and no project layout or settings key changed (FR-20).
- With "Follow terminal cwd" off, an existing project's panels stay on its directory when an agent tab
  in another directory is shown and the chip reads "pinned"; choosing "Follow the active window"
  moves Changes, Explorer and Workgraph to the agent's directory together, and showing a terminal tab
  brings them back; pinning there keeps them on it across window and project switches and a
  reconnect; switching between two projects never shows one project's location in the other's
  panels (FR-21).
- A project opens a terminal window on a second host as its own tab without changing the active
  project; when that host goes down only that tab shows it offline (with Reconnect) and the tabs on the
  project folder's host keep accepting input. An agent started for the project on that second host asks for that
  host's approval before anything starts, runs there, and comes back in its tab after that host
  reconnects, while the project's own host's reconnect never starts it; an older build that opens
  the profile lists and starts nothing for it and keeps its record (FR-22).
- In a project with tabs on two hosts: Cmd/Ctrl+T on a tab on the second host opens a terminal
  there, in that tab's folder, at once; the New agent dialog opens with every field defaulted to
  the active tab's host and folder and Enter starts the session with no message sent; selecting
  tabs on the two hosts in turn moves Changes, Explorer and Workgraph to each tab's location with
  no frame of the other's data; when one host's link drops only its tabs are struck through, the
  project tab shows `! host` and the other host keeps working; Reconnect from the status bar or
  the host list returns to the same shells and the same agent session; after an app restart the
  project shown at startup reconnects the hosts its windows are on without a switch (FR-16, FR-21,
  FR-22).
- An agent tab moved by its menu or a drag onto another project's tab appears in that project with
  its session still running and nothing written on the host; the Run panel's terminal offers no
  move; deleting a
  project asks what to do with its windows and does it (FR-23).
- In an agent tab, picking a model, effort or permission mode changes the running session and
  writes nothing to the harness's configuration; two messages typed while a turn runs wait in the
  queue, can be edited or cancelled, and go as one message when the turn ends, while a `/` or `!`
  message goes alone (FR-24).
- A Content, Explorer, Changes, Workgraph, Download or terminal request that names no project is
  refused by main while another project is active, with no exception (NFR-9).
- Whatever a profile stored for the terminal backend, the app runs Cockpit mux with no prompt and
  no setting to choose another; no app, test or script run starts, queries or stops a process of
  the removed multiplexer; an isolated run stops only what it started and `npm run dev` keeps the
  historical development profile; on a remote host whose dev-environment scope is free the daemon
  and its panes run inside the capped scope, and a scope another process holds is left alone with
  an uncapped WARN (FR-4).

## Linked Documents

- [docs/DESIGN.md](DESIGN.md) — implementation design, flows, schema, and
  phasing.
- [docs/ARCHITECTURE.md](ARCHITECTURE.md) — cross-cutting boundaries, topology,
  and ownership.
- [docs/TEST_PLAN.md](TEST_PLAN.md) — test strategy and scope.
- [docs/requirements/terminal-callback-socket.md](requirements/terminal-callback-socket.md) —
  the numbered terminal callback socket requirements (FR-15, NFR-7).
- [docs/requirements/unified-tabs.md](requirements/unified-tabs.md) — the numbered unified
  terminal and agent tab requirements (FR-16, NFR-8).
- [docs/requirements/mux-agent-panes.md](requirements/mux-agent-panes.md) — the numbered
  agent panes in the Cockpit mux topology requirements (FR-17).
