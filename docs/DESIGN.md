<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=design -->

# Design

## Overview

### Summary

The Agent Cockpit is an Electron app with a sandboxed React renderer and a
capability-bearing main process. The defining abstraction is the
**`WorkspaceProvider`**: a transport-agnostic interface the renderer's panels
consume for terminal, git, filesystem, beads, watch, and lifecycle, regardless
of whether the active project is local or accessed over SSH. Two
implementations — `LocalProvider` and `RemoteProvider` — satisfy it, and panels
never know which transport backs the active provider. This document covers the
implementation-level realization of the requirements; the durable cross-cutting
structure (seam, three-tier remote topology, session lifecycle, boundaries)
lives in [docs/ARCHITECTURE.md](ARCHITECTURE.md).

<!-- AI NOTE: source: src/shared/providers/types.ts:412 (WorkspaceProvider interface) -->

### Diagram

```mermaid
flowchart LR
  subgraph Renderer["Renderer (sandboxed)"]
    Tabs["ProjectTabs / StatusRegion"]
    Workspace["Dockview Workspace"]
    Term["xterm.js Terminal + Run panels"]
    Beads["Workgraph / Task"]
    Changes["Changes + ContentViewer"]
    Notes["Notes / SinceSeen / Sessions"]
    Stores["zustand stores"]
    Client["providerClient (cockpit)"]
  end
  subgraph Preload["Preload (contextBridge)"]
    Api["window.api"]
  end
  subgraph Main["Main (privileged)"]
    Ipc["provider IPC bridge"]
    SM["SessionManager"]
    Reg["ProviderRegistry"]
    LP["LocalProvider"]
    RP["RemoteProvider"]
    Store[("app SQLite")]
  end
  Tabs & Workspace & Term & Beads & Changes & Notes --> Stores
  Stores --> Client --> Api
  Api -. typed IPC .-> Ipc
  Ipc --> SM --> Reg
  Reg --> LP
  Reg --> RP
  Ipc --> Store
  LP -->|simple-git, chokidar, fs| LocalRepo[("Local repo")]
  LP -. MessagePack over a Unix socket .-> LocalMux["cockpit-mux daemon (this computer)"]
  LocalMux --> LocalRepo
  RP -->|ssh2| Host
  subgraph Host["Remote host"]
    Mux["cockpit-mux daemon: terminal panes"]
    Helper["Go static helper"]
    RemoteRepo[("Remote repo")]
  end
  RP -. mux bridge over an exec channel .-> Mux
  RP -. JSON-RPC over exec channel .-> Helper
  Helper --> RemoteRepo
  Mux --> RemoteRepo
```

## Use Cases

### UC-1 Drive a Local Agent and Review Its Edits

#### Summary

A user adds a local repository, runs a CLI coding agent in the embedded
terminal, and watches the resulting changeset update live in the read-only
surfaces.

#### Walkthrough

1. The user adds a local project; `addProject` persists a `local` row in
   `agent_cockpit_projects` with the `LocalConnectionSpec` JSON, and the
   `ProjectTabs` strip shows it.
2. Activating it calls `projects:activate`. `SessionManager.activate` opens a
   `LocalProvider` if not already live (connect is immediate — local has no
   transport) and sets/persists `activeId`; other live sessions are left fully
   active (no suspend).
3. `Workspace` applies the project's saved Dockview layout (or the default
   `edit` preset) and `TerminalPanel` calls `terminal:open`. The provider
   opens a pane in the project's Cockpit mux session (starting this computer's
   daemon on first use), with the repo root as its directory, and streams
   `evtTerminalData` to the pane renderer.
4. The user runs an agent; it edits files. `LocalWatchManager` (chokidar,
   debounced, pausable) emits `evtWatch`, which the renderer uses to refetch the
   changeset and beads graph for the active worktree.
5. `ChangesPanel` lists files (status badges, filter/search). Selecting one
   loads it into `ContentViewer`, which classifies the file
   (markdown/html/image/text/json/yaml) and offers the uniform **Diff /
   Rendered / Raw** modes for that class (see ARCHITECTURE "Content Modes &
   Bounded Binary-Preview Reads"): Diff is a unified diff via `parsePatch`
   (for images, the before/after compare), Rendered is the nicest
   presentation — rendered Markdown with `mapHunksToBlocks` changed-block
   callouts (with inline Mermaid + Graphviz diagrams), sandboxed HTML
   preview, highlighted code, structurally-folded JSON/YAML (see
   ARCHITECTURE "Content Panel Structural Folding (JSON/YAML)"), or the
   working-tree image — and Raw is plain text.
6. The user marks reviewed state, leaves notes (`notes:create`), and the
   since-seen queue separates "changed now" from "already reviewed".

#### Details

Concrete example: editing `docs/DESIGN.md` produces a chokidar event on the
repo root; the renderer refetches `provider:getChangeset` for the worktree,
`ContentViewer` defaults `.md` to rendered Markdown, and `mapHunksToBlocks`
flags the changed paragraphs with `[changed]` callouts without scrolling the
panel.

#### References

<!-- AI NOTE: source: electron/main/providers/local/index.ts:40 ; electron/main/providers/providerBase.ts:51 -->
<!-- AI NOTE: source: electron/main/providers/sessionManager.ts:158 -->
<!-- AI NOTE: source: src/renderer/content/ContentViewer.tsx, src/renderer/content/hunkMap.ts -->

### UC-2 Connect a Remote Project and Survive a Dropped SSH Link

#### Summary

A user adds an SSH target, the cockpit auto-provisions the Go helper and the
Cockpit mux daemon, opens terminal panes the daemon keeps running, and a dropped
link reconnects to the same panes with their content intact.

#### Key Design Rationale

Persistence and read access are split across two channels on purpose: the
terminal panes run under the host's Cockpit mux daemon, reached over its own exec
channel (so they survive a disconnect and an app restart), while the helper RPC
runs on a separate exec channel so read/diff/watch traffic never pollutes terminal
scrollback. The host does the
watch/diff/read work and streams results — the client never mounts or mirrors
the tree (VS Code Remote-inspired thin client).

#### Walkthrough

1. The user adds a `remote` project (host/user/port/identity + remote path);
   the spec is persisted as JSON in `agent_cockpit_projects`.
2. Activation creates a `RemoteProvider` on its host's `HostConnection` (one per
   host identity, shared by every project on the host; ARCHITECTURE.md → "Shared
   SSH Connection per Host"). `connect()` acquires the host, then `ensure()`s it
   (the first project's call connects it: SSH, helper launch, dev-environment
   `ensure()`; later ones find it up), then connects the project's own transport,
   then binds its callback socket. Both the host and the project build their
   transport via `createRemoteTransport()`: a `SharedHostTransport` over the host's
   shared SSH connections (`HostLink`). `transport.connect` reuses a live pooled
   connection for the same resolved user, host, port, identity file and host-key
   policy, or joins the single in-flight handshake, or starts one: an
   `Ssh2Transport` handshake (explicit identity file, else `$SSH_AUTH_SOCK`
   agent, SSH keepalive on) that accepts the host only when its key is recorded
   for it in the user's `known_hosts` or the app's own `userData/ssh_known_hosts`
   (hashed names, patterns, `[host]:port` and `@revoked` evaluated; a changed,
   revoked or unverifiable host is refused), mapping failures to a typed
   `RemoteTransportError` with a phase (incl. `hostkey`). A host no line names is
   offered to the user in main's native dialog with the key's SHA256 fingerprint;
   only their yes records the key in the app's file, and the handshake is then
   run once more against it (see "SSH host keys (persisted data)"). Every waiter
   of a failed handshake gets that error. For remote,
   the host is `connected` only after its helper RPC is ready (after `launch()`)
   and its dev environment is ensured, and a project only after that, its own
   transport and its callback bind, so a read at `connected` never hits "helper
   unavailable".
3. `RemoteHelperLauncher.launch` runs `uname -sm`, selects the matching binary
   from the local `remote-helper/dist` manifest, SFTP-uploads it to
   `~/.agent-cockpit/helper-<version>-<sourceHash12>-<os>-<arch>` (keyed on the
   build's source hash, so one path is one build; a present file is skipped if it
   reports the current source hash; every write is uploaded beside, then renamed
   into place, so the final name never holds a partial file and a helper still
   running from it keeps its inode; old builds are not pruned), `chmod +x`,
   launches it on an exec channel, and handshakes; one helper serves every project
   of the host. The host registers its callback demultiplexer on the client before
   the handshake is sent; each project then registers its handler on it and sends
   `callback.bind {projectId}`, so the helper binds that project's terminal
   callback socket and answers with its `callbackSock` and `cliPath` (see
   ARCHITECTURE.md → "Terminal Callback Socket"), and a request that overtakes the
   bind reply is not lost. A protocol-version mismatch re-provisions and
   relaunches once, else hard-fails.
4. The project's terminals go through its view of the host's ONE mux bridge
   (`HostMuxBridge`, `RemoteMuxTerminalManager`): the first project to open
   it on a cold host launches the daemon (concurrent projects share that launch),
   every request names its project, and later projects reuse the open channel;
   a bridge drop reattaches once for the host and re-initializes every project's
   panes on the new epoch (ARCHITECTURE.md → "Remote mux bridge per host").
5. Read surfaces call helper RPC methods (`gitStatus`, `gitDiff`,
   `listWorktrees`, `readFile`, `stat`, `watch`). Beads are read by fetching
   `.beads/issues.jsonl` via `readFile` and parsing client-side (no dependency
   on `br` being installed remotely).
6. On a dropped link the transport transitions to `disconnected`/`reconnecting`;
   the daemon and its panes keep running on the host, and the next connect
   reattaches them, the daemon replaying each pane's screen and scrollback.
   With the shared connection, a dropped SSH connection disconnects every
   project that depends on it (each through its own transport and machine); a
   drop of the connection that carries the host's helper (or the helper ending)
   disconnects the host and with it every project on it, with detail `host
   connection lost` (`failed` for one that was `reconnecting`). There is no
   automatic host reconnect: each project's next connect brings the host back,
   and their reconnects share one handshake and one helper launch. A channel that drops on its own while
   its connection stays up is reopened by its manager on any pooled connection
   with room, possibly a new one; that raises a fresh `attached` epoch and
   nothing else. Failure handling, budget and ordering rules: ARCHITECTURE.md →
   "Shared SSH Connection per Host".
7. All connection transitions flow through a `ConnectionMachine` (main) with
   guarded transitions. For remote, the host's machine owns the link state and a
   project's machine holds its projection (`projectStatus`: its phase, the host's
   status and its own transport) plus the channel reconnect overlay; the project's
   machine is the single source of its status, forwarded to the renderer via one
   `evt:status`. Switching among connected projects of a host connects nothing,
   launches nothing and starts or stops no watch. Disconnecting a project releases
   only its own socket, watches, channels, mux terminals and share of the host's
   mux bridge; the other projects' panes stay live, and the last one disconnects
   the host. A user controls the
   connection from the status bar (Reconnect while it is down / confirm-then-disconnect); a
   user-initiated disconnect retires the project's terminal renderers and IPC
   terminal caches and clears panels — reconnect rebuilds a fresh provider and
   re-acquires the terminals on a new terminal epoch. See ARCHITECTURE.md → "Connection State Machine (invariant)".

#### Details

Concrete example: with `remotePath=/srv/repo`, `getChangeset('', undefined)`
calls `rpc.gitStatus('/srv/repo', undefined)`; helper porcelain codes are mapped
by `mapGitStatus` (`??`→untracked, `R`→renamed, `U`/`AA`/`DD`→conflicted, …) and
assembled into the shared `Changeset` shape.

Under Cockpit mux the host's daemon outlives the app; a socket file left by a host
crash or reboot is recognised as stale only when no daemon process of the user's mux
home runs AND the socket refuses a connection AND the home was last started from this
machine (`host-name`, so a `$HOME` shared with another machine is never taken over: the
connect fails naming that machine), then removed and the daemon started (a WARN names
the host). A live or still-starting daemon is never replaced or started twice. See ARCHITECTURE.md → "Cockpit-mux backend (macOS/Linux)".

#### References

<!-- AI NOTE: source: electron/main/providers/remote/index.ts:128 -->
<!-- AI NOTE: source: electron/main/providers/remote/transport.ts:123 -->
<!-- AI NOTE: source: electron/main/providers/remote/helper.ts:170 -->
<!-- AI NOTE: source: electron/main/providers/remote/hostMux.ts:56 ; electron/main/providers/remote/muxTerminal.ts:290 -->

### UC-3 Switch Projects Without Losing Background Sessions

#### Summary

Switching the active project only moves `activeId`; every other live session stays
fully active (terminal, watch, and helper RPC keep running), so its Changes and
Workgraph data stay current and a return is instant — no warm/hot distinction.

#### Walkthrough

1. The user picks another project in the tab strip (click or `Cmd/Ctrl+1..9`);
   `projects:activate` runs.
2. `SessionManager.activate` only sets/persists `activeId`; it does **not** pause
   any other session (`suspend()`/`resume()` are removed). Every live session's
   mux terminals, watch subscription, and helper RPC stay live.
3. Because each live session's home location keeps its watch (held in
   `LocationManager`) and events arrive tagged with project and location,
   `panelDataSync` keeps each location's `byLocation` slice current in the
   background; the newly active project's slice is already warm, so its Changes
   and Workgraph panels render immediately with no fetch-on-switch spinner and
   never another project's data.
4. The renderer rebinds its active-slice selectors to the new `activeId` and
   restores its saved per-project layout via `api.fromJSON`. Restoring the layout
   rebuilds the Dockview panel tree, but live xterm instances are not destroyed:
   they live in a module-level terminal registry (see Terminal & Run) keyed by
   `(projectId, kind, key)`, and `XtermView` only reparents the cached container
   into the rebuilt panel. The previously active project's terminal keeps running
   in the background with scrollback intact.

#### References

<!-- AI NOTE: source: electron/main/providers/sessionManager.ts:675 -->
<!-- AI NOTE: source: electron/main/providers/local/index.ts:91 ; electron/main/providers/remote/index.ts:356 -->

### UC-4 Open a File from a Terminal Pane (`cockpit open`)

#### Summary

A user, or an agent, in a cockpit terminal pane wants a file shown in the Content panel of
that pane's own project without leaving the terminal. The pane's environment carries the
project's callback socket and the `cockpit` CLI; `"$COCKPIT_CLI" open <path>` sends one framed
request, main (local project) or the project's own remote helper (remote project) decides it,
and the renderer opens the tab without taking the keyboard.

#### Key Design Rationale

The variables must reach exactly the panes of their own project. The Cockpit mux daemon is
shared by every project on a host, so nothing is put in its own environment: each pane gets
them as `NAME=value` operands of the command that creates it, at the three creation sites
(a new terminal, a split, a new window), together with the pane's own key
(`COCKPIT_CALLBACK_MUX_KEY`). The pane identity is not a secret; the socket's filesystem permissions
are the access control. See [the design breakout](design/terminal-callback-socket.md).

#### Walkthrough

1. Opening a local session binds the project's socket first (`SessionManager.open` waits for
   the broker), so the first terminal already has `COCKPIT_CALLBACK_SOCK`; a remote project's
   helper binds its socket during the handshake and returns the path.
2. In a pane of project A (root `/work/a`, active), the user types
   `"$COCKPIT_CLI" open docs/plan.md`.
3. The CLI sends `{v:1, id:1, op:'open', pane:{kind:'mux', id:'t1'}, args:{path:'/work/a/docs/plan.md',
canonicalPath:'/work/a/docs/plan.md'}}` on `COCKPIT_CALLBACK_SOCK`.
4. The listener — main's, or the helper's, which forwards a `callback` event to main — hands it
   to `CallbackBroker.handle('A', …)`. The broker checks the envelope, the allowlist, the rate
   limit, A's connection status and the argument bounds, and replies `dispatched`; the CLI exits
   0 and prints nothing.
5. The broker classifies the canonical path against A's worktree roots to
   `{kind:'file', path:'docs/plan.md', worktreePath:'/work/a'}` and emits it; main sends
   `evt:callback-open` to the main window only.
6. The renderer records the tab with `select('A', selection)` and, because A is the active
   project, shows the Content panel without activating any group: the tab is labelled
   `plan.md` with the full path on hover, and the next keystroke still goes to the shell. For a
   non-active project it only records the tab.

#### Details

Failure modes are all visible and bounded: a disconnected, never-activated or stale-socket
project makes the CLI exit 3 within 5 s with a reason; an over-rate, malformed or unsupported
request is refused with exit 4; no reply in time is exit 1 ("no confirmation", not "the tab did
not open"). A request whose path cannot be classified after `dispatched` is logged and opens
nothing. A pane created inside a pane by `cockpit-mux pane split` or `cockpit-mux window new`
lacks the variables (the daemon creates it without the app), so the CLI run there exits 3
(`COCKPIT_CALLBACK_SOCK` is not set).

#### References

<!-- AI NOTE: source: electron/main/callback/broker.ts:108 ; remote-helper/cockpit_cli.go:106 ; src/renderer/workspace/callbackOpen.ts:126 -->

- [docs/design/agent-pane-controls.md](design/agent-pane-controls.md) — which harness
  commands become in-app controls, how to wire one, and how to explore each harness's SDK or
  protocol (Claude, Codex, Pi, Antigravity) for the next capability.
- [docs/design/agent-harness-inventory.md](design/agent-harness-inventory.md) — the complete
  inventory of the Claude SDK, Codex app-server, Pi RPC and Antigravity ACP surfaces, the cockpit's state for each, a
  cross-harness comparison and the ranked gaps.
- [docs/design/terminal-callback-socket.md](design/terminal-callback-socket.md) — implementation design.
- [docs/ARCHITECTURE.md](ARCHITECTURE.md) — "Terminal Callback Socket".

### UC-5 Work with Terminal and Agent Tabs Side by Side in One Strip

#### Summary

A user wants to start an agent session next to the terminals of the active project, see when it
needs them, and move context between the agent and a terminal without copy and paste mistakes. The
terminal panel shows one strip of terminal and agent tabs; the `+` control starts either kind in the
launching tab's directory (a terminal at once, an agent through the New agent dialog); consent is asked once per directory; the agent's
attention state shows on its tab and in the status bar; hand-offs type a command at a prompt or
quote terminal output into a composer, never executing or sending anything (FR-16, NFR-8).

#### Key Design Rationale

The strip orders identities and never owns terminal or agent state, so the Cockpit mux topology
keeps its own protocol and a topology sync cannot remove an agent tab. Consent is enforced in
main because only main can resolve a directory's real path and gate every harness spawn. Attention
comes from main because a background agent tab has no mounted view. See
[the design breakout](design/unified-tabs.md).

#### Walkthrough

1. Project A (local, root `<root-a>`) shows one terminal tab, `a`, whose shell has run `cd sub`.
2. The user presses Cmd/Ctrl+Shift+T. The launching directory is the active tab's: a terminal tab
   reports no live directory (the mux topology carries none), so it is the project's default, the
   active worktree's directory, `<root-a>`. A pending Claude tab opens next to `a` and main reports
   no approval for `(claude, <root-a>)`.
3. The tab shows "Start this session?", the directory and Start/Cancel; no host or process exists.
   Start records the resolved path in the app settings, `agent:start` re-checks it in main and
   starts the host there; the pending tab is replaced in place and the composer takes focus.
4. The agent asks to run `npm test` (one line). The approval card's "Type in terminal tab" picks `a`;
   the daemon reports no input broadcast for its pane, `npm test` is pasted at the prompt with no
   newline, and `a` is selected and focused. The approval stays pending.
5. The user switches to the Changes panel. The status bar reads `1 needs you (1 in this project)`;
   Cmd/Ctrl+Shift+J selects the Claude tab and focuses its approval card without changing any other
   dock group. The same need is a row of the attention inbox (Cmd/Ctrl+Shift+A), which lists every
   project's needs.
6. The user selects a failing test's output in `a`, presses Cmd/Ctrl+Shift+K and chooses the Claude
   tab: the composer receives a fenced quote headed `Terminal output from "a"`, unsent.

#### Details

The order of the tabs is saved per project (`agent-cockpit:tabs:<projectId>`) and survives a
project switch and an app restart. Closing the Claude tab while its approval is pending asks first;
closing it when idle ends the session at once. A multi-line command, a pane with input broadcast
on or a pane whose broadcast state cannot be read or is not yet listed refuses the hand-off with a message and the terminal
untouched.

#### References

<!-- AI NOTE: source: src/renderer/workspace/useUnifiedStrip.ts:549 ; src/renderer/agent/pendingAgent.ts:44 ; electron/main/agent/consent.ts:52 ; src/renderer/workspace/terminalInput.ts:93 ; src/renderer/workspace/attentionJump.ts:49 -->

- [docs/design/unified-tabs.md](design/unified-tabs.md) — implementation design.
- [docs/requirements/unified-tabs.md](requirements/unified-tabs.md) — U1 to U13.
- [docs/ARCHITECTURE.md](ARCHITECTURE.md) — "Unified Terminal and Agent Tabs".

## Data and State Design

### Summary

Persistent app-local state lives in a single SQLite database under
`userData/`; transient renderer state lives in zustand stores keyed by the
active project. No repository data is ever written.

### Details

App-local SQLite schema (ordered migrations in
[electron/main/store/migrations.ts](../electron/main/store/migrations.ts),
tracked in `migrations(version)`):

- `settings(key, value, updated_at)` — key/value app settings.
- `layouts(scope, json, updated_at)` — `scope` is `global` or
  `project:<id>`; per-project Dockview layout overrides the global default.
- `agent_cockpit_projects(id, label, kind, connection_json, created_at,
last_active_at, sort_order, run_command)` — the cockpit project registry;
  `kind` is `local`|`remote`, `connection_json` stores the full
  `ConnectionSpec`, `sort_order` is the user-controlled tab order (migration
  `0010`), and `run_command` is the Run panel command (nullable, migration
  `0011`).
- `agent_cockpit_active_project(singleton, id)` — single-row pointer (CHECK
  `singleton = 0`) to the active project id.
- `agent_cockpit_notes(id, project_id, target_kind, target_id, body, created_at,
updated_at, line, anchor_text, resolved_at)` — local review notes; `target_kind` is one of
  `project|worktree|file|hunk|block|bead`. `line` (nullable, 1-based) and
  `anchor_text` (nullable, migration `0012`) make a note a **line-anchored
  comment**: `target_kind='file'`, `target_id=<repo-relative path>`, `line=<file
line>`, and `anchor_text` is a snapshot of that line's text. The Content panel
  renders these inline (see "Content panel line notes") and flags a note as
  _outdated_ when the live line text drifts from the snapshot. A NULL `line`
  keeps the prior project/file-level note. Markdown export emits `path:line`.
  `resolved_at` (nullable, migration `0013`) is when the note was resolved; NULL
  is open, so every existing row stays open. Resolving leaves `body` and
  `updated_at` alone, and the Markdown export keeps a resolved note with
  "(resolved)" after its heading. An older build ignores the column (it selects
  every column and maps only the ones it knows, and inserts without it).

- `agent_cockpit_hosts(id, identity_key, label, created_at)` — first-class hosts
  (migration `0014`). One row per host identity
  (`identity_key` is the SSH pool key: resolved user, host, port and identity file;
  UNIQUE) with a stable UUID `id` and the user's name (`label`, nullable: NULL is the
  default name, the alias or host name as typed). Everything else about a host
  (its projects, address, state, short code, hue) is derived on read; see "Hosts
  (persisted data)".

- `agent_cockpit_host_addresses(host_id, user_name, host_name, port, identity_path,
  updated_at)` — the typed address of a host added in the Hosts dialog without a
  project (migration `0019`; create-only, no foreign key). A host with a
  row is listed even when no project uses it. Remove host deletes the row (and clears
  the host's `label`) only when no project, window record, panel pin or note location
  uses the host, checked in the same transaction; the `agent_cockpit_hosts` row is
  kept. A build before 0019 never reads this table; an H5-era build reads it and no
  longer lists the host; a cleared label shows as the default name in any build.
  Window records whose project was removed count as a use until they are forgotten in the
  orphan list, so such a host stays listed (its Remove reason still reads "they cannot be
  cleared yet").

- `agent_cockpit_recent_folders(host_id, directory, used_at)` (migration `0020`) and
  `agent_cockpit_terminal_folders(project_id, host_id, pane_key, directory, created_at)`
  (migration `0021`) — the folders the app remembers: the folders last used to start
  something on a host, and the folder each terminal on its project folder's host was
  created in. Both are create-only with no foreign key; see "Folders (persisted data)".

- The host and project model adds four create-only tables (migrations `0015` to
  `0018`). The agent window registry (`agent/windowRegistry.ts`) reads and writes
  `agent_cockpit_windows`; Remove host (`store/hosts.ts`, `hostUsesOn`) reads the
  windows, panel pins and note locations to count what names a host; the other readers and
  writers are listed under "Projects and windows (persisted data)".
  - `agent_cockpit_windows(id, project_id, kind, host_id, conn_json, directory,
location_root, backend_ref, harness, title, sort_hint, created_at, closed_at)` —
    the app's record of a window (`kind` `agent` or `terminal`); `host_id` is `local`
    or a hosts id, `conn_json` the remote address it was created under.
  - `agent_cockpit_project_meta(project_id, panel_mode, pin_host_id, pin_root,
active_window_id, homeless, label, sort_order, adopted_at)` — a project's panel
    location and active window; `label`/`sort_order` only for a project with no row
    in `agent_cockpit_projects` (`homeless = 1`).
  - `agent_cockpit_note_locations(note_id, location_key)` — a note's location; no row
    means its project's home.
  - `agent_cockpit_model_meta(key, value, updated_at)` — the model's flags (backup
    path, compatibility shadow); replaces `config.json` for every new flag.

The earlier v1 tables (`projects`, `review_state`, `notes`, `review_passes`,
`since_seen`) remain in the migration history but the cockpit reads/writes the
`agent_cockpit_*` tables; migrations never mutate a repository or beads
database.

```mermaid
erDiagram
  AGENT_COCKPIT_PROJECTS ||--o{ AGENT_COCKPIT_NOTES : owns
  AGENT_COCKPIT_PROJECTS ||--o| AGENT_COCKPIT_ACTIVE_PROJECT : selected
  AGENT_COCKPIT_PROJECTS {
    text id PK
    text kind
    text connection_json
    text run_command
  }
  AGENT_COCKPIT_NOTES {
    text id PK
    text project_id FK
    text target_kind
    text target_id
  }
  AGENT_COCKPIT_ACTIVE_PROJECT {
    int singleton PK
    text id FK
  }
  AGENT_COCKPIT_HOSTS {
    text id PK
    text identity_key UK
    text label
  }
  AGENT_COCKPIT_WINDOWS {
    text id PK
    text project_id
    text kind
    text host_id
  }
  AGENT_COCKPIT_PROJECT_META {
    text project_id PK
    text panel_mode
    int homeless
  }
  AGENT_COCKPIT_NOTE_LOCATIONS {
    int note_id PK
    text location_key
  }
  AGENT_COCKPIT_MODEL_META {
    text key PK
    text value
  }
  LAYOUTS {
    text scope PK
    text json
  }
  SETTINGS {
    text key PK
    text value
  }
```

Renderer zustand stores (selector-consumed so background-project changes do not
re-render the active view, the mechanism behind FR-3/NFR-5):

- `projectsStore` — project list + active id.
- `sessionStore` — the presence store: one connection status per presence (a project's
  session on one host), keyed by terminal scope id; a project id reads the project's
  status on its own folder's host (ARCHITECTURE.md "One Status per Presence").
- per-surface stores: `changesStore` and `beadsStore` hold one
  `byLocation[locationKey]` slice per shown location (baseline/changeset/
  selection for Changes; graph/selection/view for Workgraph; the worktree
  selection is `worktreeStore`'s), with active-slice selectors reading the key
  the navigation value gives the active project, so a backgrounded location's
  data stays current and a switch never shows another location's data;
  per-project UI memory goes through `memoryProjectOf`; `notesStore`
  (per-target notes). A single `panelDataSync` orchestrator loads/refreshes/clears
  slices off per-session connection status + location-routed watch events
  (see ARCHITECTURE "Panels by Location").
  External IPC/watch results are written into stores via `set` from outside React,
  keeping panels declarative.

Unified terminal and agent tabs (FR-16) add renderer state and three persisted values, none in
SQLite and none needing a migration:

- `workspaceTabsStore` — per project, the saved tab order (`term:<backend>:<epoch>:<id>` and
  `agent:<agentId>` keys) and the active key, persisted in `localStorage` under
  `agent-cockpit:tabs:<projectId>`, separate from the layout key so a layout save or Reset
  cannot clobber it; pending agent keys are never persisted.
- `terminalTabLabelsStore` — app-side names for mux terminal tabs and agent tabs, in
  `localStorage` under `agent-cockpit:tab-labels:<projectId>`.
- `muxTopologyStore` and `terminalsStore` — per-project terminal lists, moved out of
  component state so every project's tabs are readable without a mounted panel.
- `harnessStore` (agent tab identity, including pending tabs), `attentionStore` (the
  per-host status feed), `inboxStore` (main's attention-inbox snapshot), `draftStore` (composer drafts keyed `(projectId, agentId)`),
  `harnessTabsStore` (which terminal tab runs which session) and `terminalEpochStore` (the
  per-project re-acquire signal) — renderer memory only.
- App settings in `userData/config.json` gain `agentConsent` (`{claude, codex}` lists of
  resolved real paths, written only by main's consent module, default empty) and
  `agentNotify` (default off). An older settings file loads unchanged.
- `agentIdleMinutes` (default 0) in the same file: how long a helper keeps an unattended, quiet agent
  session before ending it (0 the helper's own 30 minutes, -1 never, else minutes up to 7 days). It is
  sent as `idleMinutes` in the launch spec of a session started afterwards, and not at all at the
  default.
- The project's memory of its agent sessions: optional fields of the version-1 entries of
  `agent-pane-resume.json` in the app's user data (main only, keyed by profile, project and agent id),
  validated on read and bounded in size. A file from before them starts nothing. Detail:
  [docs/design/unified-tabs.md](design/unified-tabs.md) "Remembered sessions".
- A saved Dockview layout may hold the `attention` panel (the docked inbox). An older build shows
  its "Unknown panel" block in that place and nothing else changes. The inbox's items are main's
  memory only and are not written anywhere.

```mermaid
erDiagram
  PROJECT ||--|| TABS_SLICE : "agent-cockpit:tabs"
  TABS_SLICE ||--o{ TAB_KEY : orders
  TAB_KEY ||--o| TAB_LABEL : "agent-cockpit:tab-labels"
  TAB_KEY |o--o| AGENT_TAB : agent
  AGENT_TAB ||--o| DRAFT : composer
  AGENT_TAB ||--o| ATTENTION : feed
  CONSENT_RECORD ||--o{ AGENT_TAB : "gates start"
  TABS_SLICE {
    string_list order
    string active
  }
  TAB_KEY {
    string kind
    string backend
    string epoch
    string id
  }
  CONSENT_RECORD {
    string harness
    string realPath
  }
```

<!-- AI NOTE: source: src/renderer/workspace/workspaceTabsStore.ts:152 ; src/renderer/workspace/terminalTabLabelsStore.ts:27 ; src/shared/settings.ts:409 -->

**Terminal backend default (persisted-data rule).** Cockpit mux is the only terminal backend.
Main ([electron/main/config.ts](../electron/main/config.ts) `normalizeConfigSettings`) resolves
what the file holds; nothing is written at startup (one exception: the once-only conversion in
"Agent permission defaults (persisted data)" is a save like any other, so for a profile it converts
the "this build writes" column applies from that start on):

| Stored thing | This build reads | This build writes | An older build then reads |
| --- | --- | --- | --- |
| `terminalBackend`: `control-mode`, `session-per-tab`, `cockpit-mux`, anything else, or absent | `cockpit-mux` in force | the constant `cockpit-mux` on the next save (a mirror for older builds) | before that save, its own old value (it runs tmux as it always did); after it, `cockpit-mux` |
| an unparseable file | `cockpit-mux` in force; the file is copied to `config.json.unreadable-*.bak` before the next save replaces it | the normalized object | the rewritten file |
| `tmuxPauseMode`, `tmuxFormatSubscriptions`, `deterministicSessionNames` | ignored (off) | dropped by the next save | each defaults to `false` |
| `devEnv.mode` | `systemd-scope` or absent is the cap; any other string, the older builds' uncapped `tmux` included, is `none` | `systemd-scope` or `none` | `none` reads as `systemd-scope`: capped, with that build's own uncapped fallback |
| `localStorage` `agent-cockpit:tabs:<projectId>` | a saved `term:` id of a removed backend is dropped once the home terminal source is authoritative (loaded and connected); agent and off-home ids are untouched; the parser is unchanged | mux and off-home ids | its own backend's ids are gone from the order and come back as new tabs |
| `localStorage` `agent-cockpit:tab-labels:<projectId>` | names of ids that no longer exist are pruned against the live set (`terminalTabLabelsStore.retain`) | live ids only | a rename made on a removed backend's tab is lost |
| saved layouts, `LAYOUT_VERSION`, `agent-cockpit:global-area:v1`, `store.db`, `agent-windows.json`, `agent-pane-resume.json`, `agy-session-choices.json`, `agent-efforts.json` | unchanged (no schema change, no migration, no layout version change; a terminal window record holds only mux pane keys) | unchanged | unchanged |
| persisted log lines written under a removed backend's log context | shown under the `app` source (`sourceOfContext` in [src/shared/logs.ts](../src/shared/logs.ts) has no row for them) | the current contexts only | n/a |
| terminal sessions an older build's other backend left running, on this computer or a host | never listed, attached or killed | nothing | still attaches to them |

A fresh profile also gets the `wterm` renderer, written at once. The renderer's `DEFAULT_SETTINGS`
(`terminalBackend: 'cockpit-mux'`) is only a placeholder until main's settings arrive. An older
build left on control mode that connects to a remote host where this build's mux daemon runs in the
dev-environment scope asks before stopping it (its own backend reconcile); declining leaves the
daemon alone. How the file is shared between processes: docs/ARCHITECTURE.md "Settings
persistence".

The terminal callback socket persists nothing and needs no migration: its sockets and the
local CLI link live under `userData/callback/` (or the `/tmp/ac-cb-<uid>/` fallback; remotely
under the helper's runtime directory), are derived from the project id and recreated at each
session start, and the persisted Content-tab format is unchanged.

## Detailed Design

### Summary

Main owns the providers, session lifecycle, IPC bridge, and SQLite store; the
renderer owns the shell, workspace, panels, primitives, and provider client.
`src/shared/` holds the typed IPC contract and the `WorkspaceProvider` type.

### Walkthrough

The provider seam realizes the primary flows as follows:

- **Provider seam.** `WorkspaceProvider`
  ([src/shared/providers/types.ts](../src/shared/providers/types.ts)) declares
  lifecycle, terminal, git, fs, beads, and watch (no suspend/resume — every live
  session stays fully active). `LocalProvider` delegates to `reads.ts`
  (simple-git/fs/beads), `watch.ts` (`LocalWatchManager`: native recursive
  `fs.watch` on macOS, chokidar on Linux) and `mux.ts` (`LocalMuxLauncher`, this
  computer's Cockpit mux daemon). `RemoteProvider` delegates to a `RemoteTransport`
  (a per-project `SharedHostTransport` over the host's pooled `Ssh2Transport`
  connections, via `createRemoteTransport()`), `RemoteHelperLauncher` +
  `HelperRpcClient`, and its view of the host's mux bridge (`HostMuxView`). Both
  serve terminals through the same `RemoteMuxTerminalManager`.
- **Registry + SessionManager.** `ProviderRegistry.create` builds a provider
  from `{ projectId, spec }`; `SessionManager` holds at most one provider per
  project and a single `activeId`, owning open/activate/close, the hold of its
  home location in `LocationManager` (which owns the watches), and the
  idle-activity tracker. All live sessions stay fully
  active; the live set is bounded by explicit kill and the remote-only idle reaper.
- **IPC bridge.** [electron/main/ipc/index.ts](../electron/main/ipc/index.ts)
  registers typed handlers that route each renderer call to the provider of the project,
  terminal scope or location it names (`providerFor`, `terminalProviderFor`, `readsFor`; a request
  naming none is refused `address-required`; nothing resolves the active project ambiently)
  and to the SQLite store, validate inputs at the boundary,
  and forward provider push events (`evtTerminalData`, `evtTerminalExit`,
  `evtWatch`, `evtStatus` (deprecated: main's feed of a project's status on its own folder's
  host; no new consumer)) to the renderer. `src/shared/ipc/` is the contract
  source of truth (`Channels` + `RendererApi`), exposed as `window.api` by
  preload and wrapped as `cockpit` in `providerClient`.
- **Terminal & Run.** Cockpit mux is the only terminal backend (ARCHITECTURE.md
  "Terminal backend"). Both surfaces share one terminal seam. The live renderer
  instances are owned by a module-level registry
  ([terminalRegistry.ts](../src/renderer/terminal/terminalRegistry.ts)) keyed by
  `(projectId, kind, key)`, decoupled from React/Dockview lifecycle: `acquire`
  builds the pane renderer (`PaneRenderer`, see "Terminal renderer") in a detached
  container, opens the terminal once via `terminal:open`, and subscribes to
  `evtTerminalData`/`evtTerminalExit` filtered by **both** `projectId` and
  `terminalId` (the bare key is not unique across projects, so id-only matching
  would let two projects' `t1` streams cross). `XtermView` is a thin view that
  reparents the registry container into its host on mount and detaches (never
  disposes) on unmount, so terminals survive layout rebuilds and project switches;
  the instance is disposed only on an explicit tab close. The host keys terminal
  subscription disposers by `(projectId, terminalId)` for the same reason.
  `terminal:resize` pushes the size on fit, only from a non-zero container and never
  the same size twice in a row. Each terminal is a pane of the project's mux
  session; the unified tab strip (see "Unified terminal and agent tabs") shows one
  tab per mux window. The `RunPanel` reuses `XtermView` with `kind: 'run'` and the
  terminal key `run`, which main withholds from the project's terminal list
  (`RemoteMuxTerminalManager`, `MUX_RUN_KEY`) and never moves, plus an editable
  command bound to the project's `run_command`;
  Run writes `"<command>\n"` into the tty and Stop sends Ctrl-C (write-to-tty, so no
  separate run IPC). Each tty surface has a reset control (the terminal panel's
  pane actions for the active tab, the RunPanel header) that calls `registry.reset`
  — renderer teardown and a detach without a kill — so the view re-acquires and
  reattaches the same mux pane, recovering a wedged tty. A background reaper
  (`startReaper`/`sweepIdle`) disposes renderers that are detached from the live
  DOM (i.e. belong to a non-active project after a switch) and idle past ~30 min,
  keeping the mux pane so returning to the project reattaches it; the active
  project's tabs are never reaped.
  - **Cockpit-mux backend.** The local and remote providers route terminal opens
    through one MessagePack terminal-manager contract; the local side opens the
    daemon's Unix socket and the remote side provisions a manifest-verified binary
    then opens its SSH exec bridge. Terminal output stays as `Uint8Array` through
    provider, IPC, and the selected terminal-renderer adapter. The mux controller
    owns provider open/close, input/reply routing, output, geometry, and
    persistence; the adapter owns only the grid. `terminalRenderer=dom`/`webgl`
    uses xterm and `terminalRenderer=wterm` uses the Ghostty-backed DOM adapter.
    The renderer owns tab state, while the daemon owns
    session/window/pane topology, attached-client ownership, persisted Ghostty
    snapshots/tails, and broadcast scope. Every profile resolves to this backend
    (see "Terminal backend default" above). Scrollback depth has one source,
    `TERMINAL_SCROLLBACK` ([src/shared/terminal/scrollback.ts](../src/shared/terminal/scrollback.ts)),
    which is the daemon policy's `max_lines` and the renderers' retained history.
    Mux artifacts exist for macOS arm64 and Linux amd64 and arm64 only; on any
    other platform the terminal shows its failed state (`TerminalFailedState`) with
    the reason (no artifact for that os and architecture) instead of a blank pane, and `npm run dev` refuses to start without an artifact
    for this machine (`scripts/check-mux-artifact.mjs`, the `predev` step). WTerm 0.5 renders the direct Kitty PNG/RGB/RGBA
    subset through Ghostty's public graphics state and a pointer-transparent DOM
    canvas overlay. The live mux shadow exports only its current visible direct
    resources and placements under the attach barrier, then emits a quiet WTerm-only
    seed after the normal text seed. Its feature-gated attach carries WTerm's
    physical cell geometry so PNG placements without an explicit cell span resolve
    identically after reload. Other Kitty transports, Sixel, iTerm2, and
    graphics recovery after daemon exit/restart/replacement/handoff remain unsupported.
    Mux-created PTYs set `TERM=xterm-ghostty` and `TERMINFO` to a cache generated
    from the pinned Ghostty source, under both macOS and Linux ncurses layouts.
    Topology transport uses an epoch-and-revision daemon snapshot; the renderer's
    `muxTopologyModel` rejects older IPC snapshots within an epoch and accepts a
    recovered daemon's new epoch, keeping the rendered window list and selected
    pane converged with atomic close/create responses.
    The mux-topology delivery extends that authority with a session-owned
    window-placement relation. A `windowId` remains an opaque identity; its
    placement is an ordered relation owned by the logical session, alongside
    `activeWindowId`. This prevents lexical ID order from becoming an accidental
    tab/navigation contract. Creation appends a placement, close removes exactly
    that placement and selects a deterministic survivor, and recovery/handoff
    restore the same order before the renderer accepts keyboard navigation. The
    existing per-window split tree remains keyed by pane IDs and is deliberately
    independent of window placement. If a later feature permits one window in
    several logical sessions, the relation becomes a first-class `WindowLink` or
    `WindowPlacement` record instead of being overloaded onto `WindowRecord`.
- **Run Panel Optional.** The Run panel is gated by a global `showRunPanel`
  setting (`src/shared/settings.ts`, **default off**) surfaced as the "Show the
  Run panel" switch in Preferences (Panels), because it consumes vertical space and
  is not always wanted. The setting gates only the layout **presets**
  ([presets.ts](../src/renderer/workspace/presets.ts)), which add the Run panel only
  when it is on. The Run panel stays available in the Panels reopen menu
  regardless; its terminal is created on demand when it is opened, and turning the
  setting off never ends an existing one.
- **Run panel field, recent commands and state line.** The command field has a
  visible "Command" label; Enter or Run types the command and a newline into the
  run terminal, Stop types Ctrl-C, and the restart button respawns the run
  terminal. The last 10 distinct commands run in a project are kept newest first
  in renderer storage under `agent-cockpit:run-recent:<projectId>` (a JSON array
  of strings, removed with the project) and offered from a menu beside the field;
  choosing one fills the field without running it. The project's saved
  `run_command` is unchanged. A state line under the field says what Run and Stop
  last did and when ("Ran `npm test` at 10:42:07 · Stop (Ctrl-C) sent at
  10:43:01"), kept in memory per project. It does not say whether the command is
  running, finished or failed: Run types into a shell, and no terminal backend
  reports a command's end or exit code. Nothing is recorded, and an error toast
  says so, when the write to the run terminal is refused. The recent list is
  plaintext renderer storage and may hold a command with a credential in it:
  "Clear recent commands" empties it. Until a project
  has a saved command, a recent command or a run, a state block above the run
  terminal says what the panel is for; it sits above the terminal rather than
  over it, so the terminal and its own failure state stay visible
  ([RunPanel](../src/renderer/run/RunPanel.tsx),
  [runHistoryStore](../src/renderer/run/runHistoryStore.ts)).
- **Workgraph.** `BeadsPanel` renders the active project's beads task graph
  (`provider:getTaskGraph`) in one of **four** per-project, persisted views
  (`WorkgraphView = flat | graph | tree | columns`) chosen from an icon segmented
  control in the panel toolbar (Tree, Graph, List, Columns; one Tab stop, arrow
  keys). Every view names a bead's state in words with an icon, from
  `deriveState` via `stateWord` (Ready, In progress, Waiting on N, Blocked, N open
  children, Draft, Deferred, Done, "Other: value"), so no state rests on colour
  alone. The state filter is one row of chips with per-state counts (Ready, In
  progress, Waiting, Blocked, Done) plus a "More" menu for the rest; the saved
  per-project filter (`wg-filter`) is unchanged.
  The **flat** view is a status-grouped list ordered **blocked → in_progress →
  ready → closed** (attention-needing work first); the "blocked" group is
  **derived** — a non-terminal issue with open `blocks` predecessors
  (`hasOpenBlockers`) groups as blocked regardless of its stored status, so a
  dep-blocked `open` task no longer hides in `ready`. Within any group, ordering is
  the status order, then priority ascending, then **natural (numeric-aware) id
  order** (`compareBeadId`, Intl `{ numeric: true }`) so a `.9` sequence suffix
  sorts before `.10` instead of lexically. The **graph** view (`GraphView`) anchors
  on the selected issue (or a sensible default via `resolveAnchorId`), lays out a
  few hops around it with `focusedSubgraph`, and draws SVG `blocks` edges plus
  status-toned node cards; clicking a node re-anchors by selecting it. A `blocks`
  arrow is drawn from the blocker to the bead that waits and labelled "blocks";
  hierarchy arrows run child to parent; a legend above the graph says so (the
  stored edge direction is unchanged, see ARCHITECTURE "Workgraph Relationship &
  State Model"). The **tree**
  view (`TreeView`) renders the parent-child hierarchy (`parent`/`parent-child`
  deps): roots (no parent) at top level, children nested and collapsible
  (cycle-guarded) — **including inside the single-node focus view** — each row
  reusing the flat row's status color + priority + open-blocker badge and the FR3
  sibling ordering.

  The **columns** view (`ColumnsView`) is a side-by-side layout for working two (or
  more) epics in parallel: one independently-scrollable column per pinned epic,
  each rendering that epic's subtree via `TreeView` in single-root mode (`rootId`).
  The pinned set is the per-project **focus set** `focusEpicIds` (pin order),
  persisted via the `wg-focus-set` focusMemory key and reconciled on each graph
  load to ids that still exist **and** are epics. Epics are pinned/unpinned with a
  ★/☆ toggle (`PinButton`) on epic rows (List, Tree) and epic graph nodes, or
  unpinned from a column header's ×; `pinEpic`/`unpinEpic`/`clearFocusSet` own the
  set. The comfortable column count is the global setting
  `workgraphColumnsSoftCap` (default 2, clamped [1,6]); the layout is N-capable and
  **warn-and-allow** — beyond the cap the column is still shown with a non-blocking
  density notice, and raising the setting suppresses it at the higher count. An
  empty focus set shows a pin-epics prompt.

  All four views share `selectedId`/`select()` with `TaskDetail` (clicking a
  node/row in any view — or any column — selects it). The view flag persists per
  project in `localStorage`. The views are read-only navigation; beads mutation
  lives only in `TaskDetail` (comments / add-child / lifecycle). `TaskDetail` reads
  as a document with a 680px reading width (type, id and parent link; title; state
  and facts; Description, Depends on, Blocks, Children, Comments, Add child);
  "Close bead…" (a dialog with an optional reason) or "Reopen bead" for a closed
  bead sits in its header with a menu for Copy id and Copy as Markdown.

- **Bead lifecycle states & transitions.** What an agent picks up is driven by
  `br ready`, defined by `br` as **`open` AND unblocked AND not-deferred** — so
  **only `open` is ever ready**. `br`'s `Status` is a JSON-Schema enum of eight
  canonical values (`open`, `in_progress`, `blocked`, `deferred`, `draft`,
  `closed`, `tombstone`, `pinned`) `anyOf`'d with a bare string — i.e. the enum is
  advisory and **any free-text status validates** (`br update --status done`
  succeeds). `--status` only refuses `closed`/`tombstone`, forcing `br close` /
  `br delete`. The cockpit supports the canonical set in three buckets:
  - **Ready-eligible:** `open` (shows in the workgraph as Ready only when
    unblocked and not deferred).
  - **Active / pending (not ready, returns to ready):** `in_progress` (claimed),
    `blocked` (open with unresolved blocking deps — normally _derived_ from
    `br dep`, not hand-set), `deferred` (snoozed until a date), `draft` (captured
    but not ready to start), `pinned` (special/sticky).
  - **Terminal (done):** `closed`, `tombstone`.

  ```mermaid
  stateDiagram-v2
    [*] --> draft: create --status draft
    [*] --> open: create (default)
    draft --> open: promote (--status open)
    open --> in_progress: br update --claim
    in_progress --> open: release (--status open)
    open --> deferred: br defer
    deferred --> open: br undefer / date passes
    open --> blocked: blocking dep added
    blocked --> open: blockers close
    open --> closed: br close
    in_progress --> closed: br close
    closed --> open: br reopen
    open --> [*]: br delete (tombstone)
    closed --> [*]: br delete (tombstone)
  ```

  **Agent rules (the consistent set to use):** claim with `br update --claim`
  (→ `in_progress`); finish ONLY with `br close` (→ `closed`) — that is the one
  state that is both not-ready and truly terminal, and it is what unblocks
  dependents and feeds `br changelog`; snooze with `br defer`/`br undefer`; leave
  `blocked` to dependency edges. **Never** `br update --status <free-text>` (e.g.
  `done`/`completed`): `br` accepts it, but the bead is then neither `open` (so it
  never shows ready again — looks abandoned) nor `closed` (so it keeps blocking its
  dependents and is excluded from changelogs) — a limbo state.

  **Cockpit rendering** is derived from status in the single source
  `graphSelectors.ts` (`deriveState`), aligned to this set: `closed`/`tombstone` →
  `done` (terminal, hidden by default); stored `blocked` → red; `deferred` →
  `Deferred`; `draft` → `Draft`; `in_progress` → its state; **only `status ===
'open'`** reaches `Ready` (and only when unblocked — else `dep_blocked`/
  `child_blocked`); everything else — `pinned` and any free-text value (e.g. an
  agent's `done`/`completed`) → **`unknown` ("Other status", warn tone)**: never
  Ready, and not hidden as terminal, so the bad status is visible and gets fixed
  rather than silently treated as done (it still blocks dependents in `br`). All
  states except `done` are visible by default in the workgraph filter.

- **Sessions.** `SessionsDialog` is a management modal (opened from a Sessions
  button in the Terminal panel header, mirroring Manage Projects — not a dock
  panel) that lists the Cockpit mux sessions of every project via
  `mux-sessions:list` and pins or destroys one (`mux-sessions:pin`,
  `mux-sessions:destroy`), plus the agent panes no session of this app runs in
  (orphans), which it can only remove. It spans every project regardless of the
  active one, so sessions of removed projects stay manageable.
  ([SessionsDialog.tsx](../src/renderer/sessions/SessionsDialog.tsx))
- **Project tabs.** `ProjectTabs` is the top strip: drag-to-reorder (persisted
  via `projects:reorder` → `sort_order`), `Cmd/Ctrl+1..9` activation by tab
  position, add-local / add-remote dialogs, and a Manage Projects dialog that
  gates removal behind an inline confirm (so a stray click can't drop a
  project).
- **Watch (layered filesystem watch subsystem).** Four separated layers; see
  [`docs/ARCHITECTURE.md` → Filesystem Watch Subsystem](ARCHITECTURE.md) for
  the full layer breakdown and the single-source invariant. Implementation
  summary:
  - **Policy** (`src/shared/watch/policy.ts`): the single source of `WatchCategory`
    (`working-tree | git-state | beads`), `classifyWatchPath`, `deriveWatchSpec`,
    `isHiddenFromChanges`, and `WATCH_DEBOUNCE_MS`. No Node deps; importable by
    main and renderer.
  - **Local mechanism** (`LocalWatchManager`, `electron/main/providers/local/watch.ts`):
    up to five watchers per primary subscription, all policy-driven — (1) a
    **working-tree watcher** (`workingTreeWatcher.ts`); (2) a native Node `fs.watch`
    on `.git/` non-recursive for `HEAD`/`packed-refs` events; (3) a native Node
    `fs.watch` on `.git/refs` recursive; (4) a non-recursive `fs.watch` on `.beads/`
    (beads signals; never descended into); (5) a non-recursive `fs.watch` on
    `.git/worktrees` (a linked worktree added or removed). A worktree-rooted
    subscription (`subscribeWorktree`) has only the working-tree watcher. The working-tree watcher is platform-split: on
    **macOS** it is a single OS-level recursive `fs.watch(root,
{recursive:true})` (FSEvents) — one handle for the
    whole subtree, no upfront tree walk, no per-file FD; on **Linux** it is
    chokidar, because Linux has no recursive inotify (`fs.watch({recursive:true})`
    is emulated per-directory and cannot prune `node_modules` before adding
    watches, so chokidar's `ignored`-pruned descent adds fewer inotify watches).
    The whole-tree _coverage_ (tracked + untracked, so new files are caught) is
    required for the Changes panel; the per-FD cost on macOS was only chokidar
    v4's walk-and-watch-per-dir implementation, removed by the native path. Both
    paths apply the same `gitignore + excluded-segment` predicate (the native
    path filters in the event callback; chokidar via `ignored`). Directory-level
    `fs.watch` routes through libuv's FSEvents on macOS, detecting git's atomic
    temp+rename pattern deterministically. No per-file descent into `.git`/`.beads`,
    no FD pin on `beads.db`. Both `.git` watchers fail silently on non-git repos.
  - **Remote mechanism** (`remote/index.ts` + `rpcClient.ts`): sends the derived
    `WatchSpec` in the `watch.subscribe` RPC. The Go helper (`remote-helper/watch.go`)
    is driven by the received spec — it does not hardcode its own `excludedDirs`.
    This closes the remote auto-refresh gap: `br` flushes, commits, and branch
    switches now produce events on the remote host and auto-refresh the Changes and
    workgraph panels without a manual refresh.
  - **Ingest** (`electron/main/watch/ingest.ts`): one pipeline per watch subscription;
    normalizes paths to repo-relative POSIX, classifies with `classifyWatchPath`,
    debounces + coalesces with `WATCH_DEBOUNCE_MS`, suppresses `-wal`/`-shm` echo,
    and emits `CanonicalWatchEvent { categories, paths[{ rel, category }], at }`.
  - **Dispatch**: main forwards canonical events over `evt:watch` IPC; renderer
    hub (`src/renderer/watch/hub.ts`) routes to subscribers by `WatchCategory`
    interest. Changes store → `interest: ['working-tree', 'git-state']`; beads
    store → `interest: ['beads']`; explorer → `interest: ['working-tree']`. No
    store re-implements path filtering.
  - **Changes surface filter**: `ChangesPanel` applies `isHiddenFromChanges(rel, { showAll })`
    to changeset rows. `.git`/`.beads` are hidden by default; the `showAllChanges`
    setting (`src/shared/settings.ts`) reveals them. The changeset is complete in
    main — surfacing is a renderer display concern.
  - **Diff-target selector**: a toolbar `Select` labelled "Compare with" in `ChangesPanel`
    lets the user choose between _HEAD_ (default) and _Branch point (`<parentRef>`)_.
    The branch-point target uses `getChangeset` / `getFileDiff` with the resolved
    `mergeBase` SHA as the `baseline` param — the same baseline param already consumed
    by both the local and remote providers. The resolved `parentRef` is shown in the
    selector label so the user sees exactly what branch they are comparing against.
    The diff target, resolved `BranchPoint`, and current `baseline` are stored per
    location in `changesStore.byLocation[locationKey].{target, branchPoint, baseline}`. On every
    watch-triggered or manual refresh, `changesStore.refresh()` re-calls
    `provider.resolveBranchPoint(worktreePath, projectId)` before issuing `getChangeset`,
    keeping the branch-point live as HEAD and the parent advance. When
    `resolveBranchPoint` returns `null` (orphan branch or no remote-tracking parent),
    the store falls back to HEAD diff and surfaces a "no parent" label. `getFileDiff`
    for the per-file view receives the same `baseline` from the content selection, so
    the row list and file diff always agree. For the provider capability and Go handler
    details, see the architecture doc: [Changes View — Diff Targets](ARCHITECTURE.md).
  - Each live session owns exactly one watch subscription (main-owned, started on
    `connected`, stopped on disconnect/eviction); every live session fans out its
    `projectId`-tagged events, and the renderer `panelDataSync` routes them by
    location and category to the right `byLocation` slice.
- **Content tabs.** The Content panel renders the active project's open files as tabs (see
  ARCHITECTURE "Content Panel Tabs"): `ContentPanelHost` → `ContentTabs` (strip + per-tab
  `ContentViewer`), state in `selectionStore.ts` (per-project `{tabs, activeId}`), pure
  open/close/parse logic in `tabState.ts`. All writers (Changes, Explorer, links) keep calling
  `select(projectId, selection)`, which now means "open or activate".
- **Content viewer.** `ContentViewer` dispatches through the single (class, mode) → component
  table in `modeSwitcher.tsx` (uniform Diff/Rendered/Raw modes per content class; runtime
  generic-binary AND oversized-json/yaml reclassification — see ARCHITECTURE "Content Modes &
  Bounded Binary-Preview Reads" and "Content Panel Structural Folding (JSON/YAML)"): `DiffView`
  (`parsePatch`), `markdown.tsx`, `mermaid.tsx`/`graphviz.tsx`
  (inline diagrams), `RawFile` (highlighted Rendered / plain Raw), `FoldingView` (json/yaml
  source-mapped structural folding — see "JSON/YAML source-mapped structural folding" below),
  `ImageCompare`/`ImageView`
  (bytes via the capped `readFileBytes` primitive), and the shared `BinaryPlaceholder`. The Markdown renderer runs one whole-document
  unified pass — `remark-parse` → `remark-gfm` → `remark-rehype`
  (`allowDangerousHtml: true`) → [`rehype-raw` → `rehype-sanitize`
  (`hast-util-sanitize`'s `defaultSchema`, extended with three narrow
  deviations — see ARCHITECTURE.md "Untrusted repository content"), run only
  when the document contains bare inline HTML; a plain document skips both
  stages] → `applyTrustedAnnotations` →
  `rehype-highlight` → `rehypeHeadingIds` → a local safe-link/image transform
  → `rehype-stringify` — so reference link definitions, footnotes, and reference images resolve
  across blocks, and bare/inline HTML written directly in Markdown prose
  renders (GitHub-style sanitized; a fenced ` ```html ` block still renders
  as a plain code listing, matching GitHub). In the Content panel, relative images resolve
  beside the selected Markdown file. The renderer shows text while it loads a bounded set
  of inline image previews through the tab's local or SSH file reader. The provider checks
  the canonical image and worktree paths before reading. Unavailable images keep their alt
  text. Agent transcripts and Markdown outside a selected worktree keep their existing
  image behavior. Top-level mdast nodes and the
  Mermaid/Graphviz placeholder nodes below are recorded, by source-offset
  range, into an `annotations` map built from the **original mdast tree**
  (never as `hProperties` on the hast tree); `applyTrustedAnnotations` — a
  rehype step positioned immediately after `rehype-sanitize` — re-applies
  each entry's `data-start-line`/`data-end-line`/`data-mermaid-id`/
  `data-graphviz-id` onto the matching **sanitized** hast node by matching its
  own source-position range. `rehype-sanitize`'s schema deliberately never
  allowlists these four attribute names: source-offset ranges are not
  attacker-suppliable, so recording and re-applying them post-sanitize (rather
  than schema-permitting the names) closes the forgery path a schema-based
  allowlist cannot — see ARCHITECTURE.md "System Overview and Boundaries",
  "Untrusted repository content", for the exploit this replaced. The renderer reads `data-start-line`/`data-end-line`
  off the parsed DOM to drive `hunkMap` changed-block callouts. Mermaid
  (` ```mermaid `) and Graphviz (` ```dot `/` ```graphviz `) `code` nodes are
  swapped pre-rehype for placeholder `<div>` nodes (their `data-mermaid-id`/
  `data-graphviz-id` likewise carried via the `annotations` map, not
  `hProperties`), then substituted with `MermaidFrame` / `GraphvizFrame` React
  components at render time. Both render to SVG (mermaid in `securityLevel:
'strict'`, using the **ELK** layout engine by default — `@mermaid-js/layout-elk`,
  dynamically imported with mermaid — for cleaner, crossing-minimized routing on
  flowcharts/state diagrams, overridable per-diagram via frontmatter
  `config.layout`; graphviz via the bundled, inlined `@hpcc-js/wasm-graphviz`),
  which is DOMPurify-sanitized before insertion and shown in a shared
  zoom/pan/source `DiagramFrame` (a failed render shows the error and the
  whole source; rendering again, e.g. on a scheme change, keeps the shown
  diagram or error until the new result, so the frame never collapses to
  "Rendering…" under a reader; an agent message still streaming keeps an
  unclosed diagram fence as code, see
  [agent-pane-controls.md](design/agent-pane-controls.md) "Diagrams in the
  transcript") whose viewport height defaults to the
  diagram's own natural rendered height (measured post-render, capped at
  `AUTO_MAX_HEIGHT` = 600px so one large diagram can't dominate the panel) —
  small diagrams render compactly instead of always paying for a fixed-size
  box, matching how GitHub renders inline diagrams at their natural size. A
  drag handle still lets a diagram be resized past that cap (up to 2000px);
  once a user resizes, that height is persisted and takes over from
  auto-sizing for every diagram, across sessions, until cleared; no CDN or
  network is used (the inlined WASM loads same-origin
  under the strict `script-src 'self' 'wasm-unsafe-eval'` CSP). External anchors get `target="_blank"` +
  `rel="noopener noreferrer"` and a delegated click handler routes them
  through `window.open` (Electron's `setWindowOpenHandler` funnels that to
  `shell.openExternal`); relative links get `data-localpath` for the shared
  local-file router, while empty/`javascript:` anchors are inert. Same-document
  fragments get `data-fragment`, then the delegated Content preview click
  handler resolves them only within that preview, scrolls to the matching
  authored or collision-safe generated heading/element id, and focuses it;
  malformed or missing fragments are a safe no-op. The Content header holds the
  Diff/Rendered/Raw segmented control, a View menu and a Download button
  (`ViewerChrome.tsx`): the View menu lists "Wrap long lines" for the code
  views, "Highlight changes" for rendered Markdown (the same `wrapLines` and
  `renderedDiffHighlighting` settings as before) and local 50–200% zoom
  (10% steps plus reset to 100%), which applies Chromium layout-aware CSS
  `zoom` to the Content body alone. Download runs the row menus' download
  action (`downloadWithFeedback` in `files/rowMenu.ts`, the export path,
  never the text read) and is off for a file the diff shows as deleted. A
  file bar under the header shows the path, the host chip for a remote
  project, the change state, the baseline (HEAD, a merge-base id shortened to
  seven characters) with `+N −M`, and in Diff "Change N of M" with
  previous/next buttons. All of it derives from the diff bundle's patch
  (`changeNav.ts`'s `summarizePatch`), so it never disagrees with Diff; an
  empty patch (an unchanged or an untracked file) says nothing. The buttons
  step through `DiffView`'s hunks (each marked `data-change-index`) and
  scroll the chosen one to the top; scrolling by hand moves the count only
  once the named change leaves the screen (`followChangeIndex`), so Next on a
  last change that cannot reach the top is never undone by its own scroll.
  The bar also carries Refresh and, for a file changed on disk, the words
  "Changed on disk";
  images with non-`http(s)`/`data:image/` `src` collapse to alt-text spans.
  Fenced code is highlighted by `rehype-highlight`; its token classes are
  coloured from the colour scheme's `--syn-*` variables, and the base `.hljs`
  background/foreground track the renderer's `--color-panel`/`--color-fg` tokens. Prose typography
  is scoped under `.agent-cockpit-markdown` in `src/renderer/styles.css` so
  Tailwind Preflight does not strip differentiated headings, list markers,
  table borders, or blockquote chrome. **Find-in-file** (`FindBar` +
  `findInContent.ts`, opened by Cmd/Ctrl+F scoped to the content panel) searches
  the currently rendered content (rendered/raw/diff) using the **CSS Custom
  Highlight API** (`CSS.highlights` + `Highlight` + `Range`): `collectMatches`
  walks the content-root text nodes for case-insensitive hits and the matches are
  painted as `::highlight(find-match)` / `::highlight(find-active)` ranges WITHOUT
  mutating the DOM (so it is safe over React-rendered content). A `MutationObserver`
  re-collects when async Markdown finishes rendering; next/previous scroll the
  active match into view. Image mode has no text search. `.html`/`.htm` files render
  their **Rendered** mode (the class default; Diff and a plain-text Raw stay
  available) as an HTML preview (`HtmlPreview.tsx`) — the file's working-tree
  content shown visually inside a **sandboxed `blob:` iframe**: the file text gets a restrictive CSP `<meta>`
  injected as its first `<head>` child (`injectPreviewCsp` →
  `default-src 'none'; img-src data:; style-src 'unsafe-inline' data:; font-src
data:; script-src 'unsafe-inline'`), is wrapped in a `Blob` →
  `URL.createObjectURL` (revoked on unmount/source change), and loaded into an
  `iframe sandbox=""` (deny-all, opaque origin, **never** `allow-same-origin`).
  v1 is **static-only** — scripts do not run: `sandbox=""` denies them, and even
  a widened `allow-scripts` sandbox would be blocked by the app's global CSP
  response header (`security.ts` `onHeadersReceived` stamps `script-src 'self'
'wasm-unsafe-eval'` on the blob document, and the browser enforces the
  header∩meta intersection). Interactive scripts are a scoped v2 follow-up (see
  ARCHITECTURE "Untrusted repository content"). Binary/too-large/missing files
  degrade to a notice; find-in-file is disabled (content lives in the sandboxed
  frame).
- **Changes panel.** `ChangesPanel` renders the active project's changeset slice. Its first
  bar holds the Worktree and Compare selects with their label inside the control ("Worktree
  main", "Compare with HEAD"; `Select`'s `label`) and Refresh; the bar never wraps, the
  worktree value truncating first. The second bar holds the status filter as chips with
  counts (All, Changed, Untracked; each counts the files it would show with the text filter as
  typed) and the text filter (Escape clears it). The list is grouped under Changed, Untracked
  (and Ignored, if a provider reports one) headings with counts, each a row of the fixed-height
  virtual list. A row shows the status letter with its word as name and tooltip (an untracked
  file's outline is dashed), the path in monospace with the directory secondary and the name
  brighter (strong when selected), the `binary` and `staged` tags, and the size of the change
  (`+12 −30`, from `FileChange.linesAdded`/`linesRemoved`; nothing for an untracked or binary
  file or an older remote helper). A footer gives the file count ("N of M files" when a filter
  hides some), the added and removed totals of the rows shown, and "updated just now" from the
  changeset's `generatedAt`, re-read every 30 seconds. The pieces shared with the Explorer are in
  `changes/changeRows.tsx`.
- **Explorer.** `ExplorerPanel` lazily lists directories via `provider.listDir(dirPath,
base)` and feeds file selections to the shared content viewer. Its worktree dropdown
  uses the shared `worktreeSelectOptions` builder (`"<workspace> - <branch>"`, primary
  first) plus one Explorer-only `Root (/)` entry. Root browsing is held in
  `explorerStore.rootBrowse` (Explorer-local, never the shared `activeWorktree`, so
  Changes is unaffected): it reads with base `'/'` and opens files as absolute
  `external-file` selections (no git diff). The tree remounts (key includes the base) on
  a worktree/root switch. See ARCHITECTURE "Worktree dropdown labels" / "Explorer root
  browsing".
  A **filter field** (with Clear and Escape) narrows the tree to files whose name contains the
  text, case-insensitive (Clear puts the caret back in the field). Because folders are listed
  lazily, typing a filter walks the tree once (`explorer/treeWalk.ts`: up to six listings in
  flight, started as folders are found, the same
  `listDir(dirPath, base)` read and the same skipped names as the tree, at most 2,000 folders, a
  folder that cannot be listed left out) and shows every match under its folders, all open, with
  the matched text marked; at most 500 matches are drawn. The walk is keyed by project, base and
  Refresh: a new key drops the old result at once, so another project's files never show, and
  clearing the filter forgets it. The tree itself stays mounted (hidden) under a filter, so
  clearing shows it as it was. A filtered open is the same plain `file` selection (no baseline).
  **Change marks:** files carry their status letter and folders holding a change a dot named
  "Contains changes", from the Changes panel's changeset (same compare target, same
  `isHiddenFromChanges` surface policy), only while that changeset's worktree is the one the
  Explorer reads (never under root browsing). The footer gives "N of M files match" (and when
  the folder cap cut the walk short) or the number of changed files, and when the top level (or
  the walk) was last read: the tree is not watched, so this is how fresh it is.
- **File-row context menu + Download.** Right-clicking a Changes or Explorer
  row opens a three-item menu built by the shared
  `src/renderer/files/rowMenu.ts` substrate (`buildFileRowMenuItems`, shown with the copy
  actions and Download in separate sections by `fileRowMenu`; `Row` is
  `forwardRef`, so it is the Radix `ContextMenu` trigger directly): copy the
  fully-qualified path (base = `activeWorktree || project root`; on a remote
  project this is the remote-host absolute path), copy the project-relative
  path, and Download. Download invokes `window.api.files.saveAs` → the
  `files:save-as` handler in main (native Save-as dialog, basename prefilled,
  cancel → `null`) → `WorkspaceProvider.exportFile`, which streams the source
  bytes (local `fs.createReadStream`; remote
  `RemoteTransport.createReadStream` over SFTP) through the shared
  temp-then-rename writer (`electron/main/providers/exportWrite.ts`) — never
  through the text-only `readFile` preview path, never buffering the file, and
  never leaving a partial destination. Directories and deleted Changes rows
  disable Download (with a `title` reason); Explorer root-browse rows disable
  the relative copy; a finished copy or download (both panels) is confirmed
  with a toast, and a failed download shows a failure toast with the reason.
  See ARCHITECTURE "Bounded File Export (Download) & Row Context Menus".
- **Visual system.** `src/renderer/ui/` provides app-owned primitives (Button,
  Badge, Panel, Row, Toolbar, feedback) over Radix (Dialog, Menu, Select, Tabs,
  Tooltip); Dockview is themed via `dockview-theme.css` + token overrides.
  Every panel body shows its loading, empty, no-match, error and offline states
  through one `StateBlock` (`ui/feedback.tsx`; the shared no-project and
  offline blocks are in `workspace/panelStates.tsx`), confirms finished actions
  with toasts (`ui/Toast.tsx`), and builds dialogs and menus from the shared
  anatomy in `ui/Dialog.tsx` (`Dialog`, `ConfirmDialog`, `Field`) and
  `ui/Menu.tsx`. See [design/ui-design-language.md](design/ui-design-language.md)
  "Shared states, dialogs and menus".
- **Colour schemes.** Eight built-in schemes (the tuned Solarized Dark default, Graphite, Nord,
  Gruvbox Dark, Solarized Light, GitHub Light, High Contrast, and today's Solarized Dark as
  "classic", marked lower contrast) are chosen in Preferences, Appearance, as cards with a live
  sample, or followed from the system with "Match the system" and a light and a dark choice.
  One scheme applies to the whole app: interface, terminals, code, diagrams, the Logs window and
  the native window background. The old `theme` setting stays readable by older builds. Users can
  add schemes as JSON files in the profile's `themes` folder
  ([reference/colour-scheme-files.md](reference/colour-scheme-files.md)): read only, checked
  strictly, a bad file listed in Preferences and Logs and ignored, a chosen scheme whose file is
  missing kept in the settings and shown as the default until it loads. See
  ARCHITECTURE "Colour Schemes" and [design/ui-ux-revamp.md](design/ui-ux-revamp.md#colour-schemes).
- **Preferences.** `settings/SettingsDialog.tsx` is a two-pane dialog: categories
  (Appearance, Terminal, Agents, Panels, Hosts and limits, Keyboard, Maintenance) on the
  left, the chosen category's rows on the right, a search over every row's name,
  description and former names (hit counts per category, a no-match block with Clear
  search), and a footer with the save status and the settings file's path with Reveal.
  Rows are data in `settings/settingsCatalog.ts` (category, section, name, description,
  former names, tags, whether it has one fixed default); each page module in
  `settings/pages/` renders its rows' controls through `settings/SettingRow.tsx` (name,
  tags, changed-from-default dot and Reset, always-visible description, control on the
  right; On/Off switches; number fields that save on Enter or blur and refuse an
  out-of-range value, which is never written; the 10 to 24 px font stepper over the stored
  8 to 32 range). The tags come from where the code reads each value: "Applies on next
  connect" (devEnv limits and mode), "New sessions only" (agent idle period, permission
  defaults); the renderer has none (terminals opened afterwards use it). The terminal
  backend and the retired terminal settings have no row. The Cockpit mux
  scrollback pair has no tag: main sends it before every topology read, create and
  reattach and the daemon applies it at once, so turning persistence off asks first with
  the destructive confirm (the daemon erases its stored content). `settingsStore.set`
  applies at once and persists; a failed write (`config.ts` keeps its cache only after the
  file is written) shows the value main holds for those keys and records the reason with
  Retry, which stays until those keys save, in the footer or as a toast when Preferences is
  closed. Maintenance holds the danger zone (shut down
  Cockpit mux, forget approved directories through the consent channel, reset all
  preferences except the renderer and approvals). `settings:file` and
  `settings:reveal` give the renderer the file's path and show it in the file manager;
  the renderer has no filesystem access. Every value is global; per-host limit overrides
  wait for the host records. See [design/ui-ux-revamp.md](design/ui-ux-revamp.md)
  "Preferences redesign".

### Diagram

```mermaid
flowchart TB
  subgraph shared["src/shared"]
    Types["providers/types.ts (WorkspaceProvider)"]
    Ipc["ipc/channels.ts + api.ts"]
  end
  subgraph main["electron/main"]
    Providers["providers/{registry,sessionManager}"]
    Local["providers/local/{index,reads,watch,mux}"]
    Remote["providers/remote/{transport,helper,rpcClient,hostMux,muxTerminal,index}"]
    IpcReg["ipc/index.ts"]
    StoreM["store/{sqlite,migrations,projects,notes}"]
  end
  subgraph renderer["src/renderer"]
    Shell["shell/{AppShell,ProjectTabs,StatusRegion}"]
    Wk["workspace/{Workspace,presets,panels}"]
    Panels["beads / changes / content / notes / terminal / run"]
    UI["ui primitives"]
    PC["providerClient (stores + cockpit)"]
  end
  subgraph helper["remote-helper (Go)"]
    Proto["protocol.go"]
    Cmds["commands.go"]
    Watch["watch.go"]
  end
  Types --- Local
  Types --- Remote
  Ipc --- IpcReg
  Ipc --- PC
  Providers --- Local
  Providers --- Remote
  IpcReg --- Providers
  IpcReg --- StoreM
  Remote -. RPC .- Proto
  PC --- Panels
  Panels --- UI
  Wk --- Panels
```

### Details

Remote helper protocol: a length-prefixed (4-byte big-endian) JSON stream over
the SSH exec channel with three payload shapes — `request {id,method,params}`,
`response {id,result,error}`, and server-push `event {event,data}` (used for
`watch` and `callback`). `PROTOCOL_VERSION = 2` on both ends (pinned together
with `build.sh` and the Makefile by a test); messages are capped at 16 MiB.
Version 2 added the terminal callback socket: the handshake carries the
`projectId` and returns `callbackSock`/`cliPath`, the helper pushes `callback`
events, and main answers each with the `callback.reply` RPC. The helper is a
reader plus a single worker: the reader answers `callback.reply` itself and
queues every other request on an unbounded FIFO the worker drains in arrival
order, so a slow method never delays a pending callback reply. The Go helper is
stateless beyond active watches and its callback listener; the codec
(`HelperRpcClient`, with an event registry for `callback` and `watch`) is
decoupled from ssh2 so it is unit-testable over an in-memory stream.

Dockview presets ship two arrangements built by
[src/renderer/workspace/presets.ts](../src/renderer/workspace/presets.ts):
**Edit** (`[ Workgraph / Task / Run ] [ Terminal ] [ Changes·Explorer / Content ]`,
the default for driving the agent) and **Review**
(`[ Workgraph / Task / Run ] [ Content ] [ Changes·Explorer·Notes / Terminal ]`).
Review is the mirror of Edit — Terminal and Content swap places: Content takes
the center and the Terminal sits below the right-column review group. In
both, the left column is a three-way vertical split — Workgraph (beads) over
Task (taskDetail) over Run — built by stacking each `below` the previous. The
default 3-column widths are proportional to the live workspace width at a
`1:center:1` ratio (`sideColumnWidth` = `width / (center + 2)`), defaulting to
`1:3:1`; panels are independent so the user can re-dock freely.

Layout is serialized to `localStorage` per project **and per view** (Edit/Review)
via `layoutKey(projectId, view)`, with the last active view persisted per project
(`activeViewKey`). Switching views restores that view's own saved layout rather
than reapplying the preset, and the key carries a `LAYOUT_VERSION` (currently
`8`) so a format/structure change invalidates stale saved layouts. **Reset**
clears the current view's saved layout and reapplies the proportional
default at a chosen column ratio (`1:3:1`, `1:2:1`, `1:1:1`, or `2:3:1`). The
view presets, the panel toggles and Reset are one **Layout** menu in the shell top bar
(`ProjectTabs` + `LayoutMenu`), bridged from the workbench via `workspaceControlsStore`:
the views are a checked group with their shortcuts (Cmd/Ctrl+E, Cmd/Ctrl+R), each panel is
a check item (checked = in this view's layout; choosing it closes or reopens the panel,
the same as the tab's close button; the old Panels menu only brought an open panel forward), and "Reset this view's
layout" with the four ratios is last. The workbench publishes which panels its layout
holds (`openPanels`) on every layout change.

### Top bar and status bar

One 36px top bar (`ProjectTabs`; [the UI record](design/ui-ux-revamp.md#top-bar-project-tabs-and-status-bar))
replaces the old empty title strip and the project row. It is the window's drag area
beside the OS window controls: macOS insets its traffic lights at the bar's left end
(the bar leaves 80px; `electron/main/window.ts` centres them in the same 36px), and
Linux keeps a native frame above it. The bar holds the
project tabs, Add project (New project…: a name and a folder on any listed host; New project from
folder…: a folder on this computer in one step; Remote (SSH)…: a project on a host not listed yet), Go to
(Cmd/Ctrl+Shift+P; disabled with no project), then Layout, Attention (Cmd/Ctrl+Shift+A), Hosts
(Cmd/Ctrl+Shift+H), Manage projects, Logs, Preferences and, last, the All projects
area toggle (Cmd/Ctrl+Shift+G; see "All projects area" below); every control opts out of
the drag area. The project tabs are one tab list with one Tab stop: arrows, Home and
End move between them, Enter or Space switches, Cmd/Ctrl+1..9 still switches by
position, and dragging still reorders. Tabs that do not fit move into an "N more"
menu; the active project is always shown, and a project that needs the user is kept
in preference to a quiet one. Under 1200px wide, Layout, Attention and Hosts keep their
icon and count only.

The status bar reads "project · tab · host chip folder" for the project's shown tab on
the left, then the state of the project's own connection to that tab's host (its
**presence** there) with Reconnect while it is down, or Disconnect (after a confirm)
for a remote project's own folder's host. Once the project is on two or more hosts a
**host list** follows: every host the project uses, each with this project's state
there and its own Reconnect. A project tab's dot is every presence of that project
together, and a `! host` badge (removed tone, the host names in its tooltip and
accessible name) marks a host that is down while the project is otherwise in use, or
whose connection failed; a project that is simply not connected shows no badge. The
rules are in ARCHITECTURE.md, "One Status per Presence". On
the right a **problems indicator** counts the warnings and errors main's log stream
carried since this window opened (each level with its icon and word); clicking it
opens Logs filtered to those two levels. It counts in memory only and is hidden while
there are none. The app's name is no longer in the bar.

### First run

While main lists no projects (after the first list arrives, so a startup never
flashes it), the workbench's place is a **welcome**
([the UI record](design/ui-ux-revamp.md#first-run)): "Choose folder…" (adds a local
project and switches to it), "Add host…" (the remote project dialog: a host is listed
once a project uses it), and a **setup check** of the tools the app starts by name
(`git`, `br`, `claude`, `codex`, `pi`). Main looks each up on the PATH it runs
with (the login-shell PATH bootstrapped at startup plus the fixed fallback
directories) and reports the first regular executable file of that name; nothing is
run, installed or changed. Each row says found (with its path) or not found and what
that affects: git is needed, the rest are optional (terminals need no tool on the PATH: the
Cockpit mux binary ships with the app). "Check again" repeats the lookup.
"Hide this welcome" is remembered in renderer storage under the new key
`agent-cockpit:welcome-dismissed` (written only on hide, removed on "Show welcome" in
the empty top bar); no existing key or default changes and an older build ignores it.

A terminal's `cockpit open` shows the Content panel through a separate path that
never activates a panel (`workspaceControlsStore.revealContent` ->
[src/renderer/workspace/panelReveal.ts](../src/renderer/workspace/panelReveal.ts)),
so the keyboard stays where the user is typing; it declines when Content is tabbed
behind the Terminal, is a background tab of the group in use, or another group is
maximized (and raises a status-bar cue with a Show action, `StatusRegion` +
`openCueStore`), and re-adds a closed Content panel under Changes (else at the right
edge) with the terminal group pinned so it is never resized. The rules and the
reasons are in ARCHITECTURE.md, "Terminal Callback Socket".

The retired `agents` panel is removed from a restored layout rather than by bumping
`LAYOUT_VERSION` (which would discard every saved layout): after `fromJSON`,
`migrateRetiredPanels`
([src/renderer/workspace/layoutMigration.ts](../src/renderer/workspace/layoutMigration.ts))
removes it, adds `terminal` within that group when the layout has none, and the caller
persists the result. Both presets place the unified terminal-and-agent group where the
Terminal panel is.

### All projects area

The window body is split once (FR-20; [the UI record](design/ui-global-area.md), all 13
decisions agreed): the project area is the workbench unchanged and the **All projects
area** is a second dock beside it (`src/renderer/globalArea/`). Built: the split, the area
on the right holding the attention inbox and a Hosts panel, the sash, the toggle, the chord,
the Layout menu section, Dock retargeted and the saved value. Not built: a choice of the
Bottom or Left side, and a panel of work across projects; docking the Logs view in the area
was dropped.

- **Showing and hiding.** Hidden on a profile with no saved value. The top bar's last
  control (pressed state, its glyph shows the side) and the Layout menu's "Show the area"
  show it without moving the keyboard; Cmd/Ctrl+Shift+G shows it and moves the keyboard to
  its active panel, and pressed again hides it and gives the keyboard back (to the element
  that had it, else to the project area's active panel). Dock in the Attention popover
  shows it with the keyboard in the docked list. Closing its last panel hides it; showing it
  again restores Attention. Nothing animates.
- **Sizing.** Right side, 340px by default (a bottom height of 240px is stored, but no control offers the bottom side); at
  least 280px wide (160px tall), never leaving the project area under 720px wide (360px
  tall). The sash drags (saved once when the drag ends), takes arrows in 16px steps, Home
  and End for the limits, and Enter or a double-click for the default. A resize reaches the
  workbench and the terminals as a container resize, through their own ResizeObservers.
- **Panels.** Its own registry and ids: the area's Attention is `all-attention`, distinct
  from the project panel `attention`. Its group headers carry the words "All projects" and
  no maximise control; a project group's maximise fills the project area only. A drag
  between the two docks is refused.
- **Hosts.** A Hosts panel (`all-hosts`), offered in the Layout menu's area
  section (the default arrangement stays Attention alone), lists every host from the same
  list the Hosts dialog and the host chips read: chip, name, address, the host's own state
  in words (a failure with its reason), the projects on it and those with windows on it,
  and the dialog's own Connect, Reconnect or Disconnect (with its confirm). Adding,
  renaming, editing and removing stay in the dialog ("Manage hosts…"). Its rows never
  depend on the active project; the rows take one Tab stop with Up, Down, Home and End
  (each row's controls stay in the Tab order), and it takes no focus on its own.
- **Attention.** The docked list marks rows of the project on screen with a "here" tag and
  a stronger project name, and never reorders, filters or scrolls on a project switch;
  "This project only" stays off by default. While the docked list is on screen (the area
  shown, Attention its group's visible tab) the Attention button, which keeps the count, and
  Cmd/Ctrl+Shift+A move the keyboard into the list and, pressed again, back; otherwise they
  open the popover as before.
- **Focus.** A project switch with the keyboard in the area leaves it there, from a project
  tab click as from a chord: no terminal (any backend) or agent pane of the new project takes
  it as it mounts, opens or becomes the shown one. Activating a row is a jump and the target
  window takes the keyboard; Ctrl+` still focuses the terminal. A click on the area toggle
  leaves the keyboard where it is (hiding from inside the area gives it back). With "This
  project only" on, a switch that removes the focused row leaves the keyboard on the list.
  Not covered: a switch chosen from the top bar's "N more" menu returns the keyboard to that
  menu's button, and a terminal focus asked for just before the keyboard moved into the area
  can still land once the terminal's panel registers (see ARCHITECTURE "All Projects Area").
  The area never writes project focus memory. Only the area that holds the keyboard draws the
  accent line on its selected tab (the project area keeps it while the keyboard is in
  neither).
- **Layout menu.** "Panels" is renamed "Panels of this project"; the project Attention panel
  is listed there only while the loaded layout holds it (so it can be closed). A new
  section, "All projects area", holds "Show the area" (with the chord), one item per area
  panel (checked when in the arrangement, or in the saved one before the area was first
  shown) and "Reset the area" (default arrangement and
  sizes). With no project open the project entries are disabled and the area section is
  not; the button itself stays enabled.
- **Persisted data.** One new renderer value, `agent-cockpit:global-area:v1`: `{shown, side,
  width, height, arrangement}`. Every field is read on its own (an invalid one takes its
  default); an unreadable value gives the defaults and is replaced on the next save, never
  deleted; each save merges onto a fresh read of the stored object, keeping fields this build
  does not know. "Reset the area" saves no arrangement (the default), hidden or not. The arrangement is written only while the area
  is shown and laid out; an unknown panel id is dropped on load. No existing key is read
  differently or rewritten, `LAYOUT_VERSION` and `migrateRetiredPanels` are unchanged, a
  project layout that holds the Attention panel keeps showing it, and `config.json` gains no
  key, so an older build shows the workbench as before and ignores the value.

### Content panel line notes

The Content panel's **Raw**, **Diff**, and **Rendered** (markdown) views support
code-review-style line-anchored notes. In Raw/Diff each code line carries a
gutter affordance ([LineNoteGutter](../src/renderer/notes/LineNoteGutter.tsx));
in Rendered, `renderDoc` annotates every block-level node (paragraph, heading,
**listItem**, **tableRow**, blockquote, code) with `data-start-line`, and each
top-level block (`BlockView`) shows a hover "+" aligned to the specific
line-bearing descendant under the pointer — so a note targets an exact source
line (one list item, one table row), not just the block. Clicking it opens an
inline composer, and existing notes for the file render beneath their line/block
as a [LineNoteThread](../src/renderer/notes/LineNoteThread.tsx) (body, timestamp,
delete, and an _outdated_ badge); in Rendered each thread is labeled
`L<line>: <source snippet>` so its anchor is explicit. A note is anchored to the
file's **current line number** — the new-file line in Diff (deleted lines are not
commentable), the file line in Raw, the hovered sub-block's source line in
Rendered — so a note added in one view appears in the others. Persistence is the `agent_cockpit_notes` `line`/`anchor_text` columns
(above); `anchor.isOutdated` compares the stored snapshot to the live line
(whitespace-trimmed) to flag drift. Both views read the active project's notes
from `notesStore` (one source) and write via `addLineNote`. The project Notes
panel ([NotesPanel](../src/renderer/notes/NotesPanel.tsx)) lists the same notes
grouped under their file (project notes first under "Project", other targets
under their kind and id), each with its line reference (`L22`) and time, in line
order. Open and Resolved are filter chips with counts (Open on by default); a
text filter matches the body, the path and the line reference. Each note can be
resolved or reopened (`notes:set-resolved`) and deleted. "Copy all notes as
Markdown" copies the export and confirms with a toast. A note for the whole
project is written in the labelled field at the bottom. The body shows the
shared state blocks: loading, could not read (with Retry), no notes yet (with
"Open Content") and no match (with "Clear filters"). The grouping and filter are
the pure [noteGroups](../src/renderer/notes/noteGroups.ts).

### JSON/YAML source-mapped structural folding

**Why source-mapped folding, not an object-explorer widget.** The user's
explicit design constraint was:
"parse to understand structure but map it back to the file so content isn't
lost ... the purpose here is purely for display purposes." This ruled out
`react-json-view-lite`/`@uiw/react-json-view` and any similar library that
takes a pre-parsed JS value and renders its own key:value widget — those
cannot preserve source formatting/comments/anchors/key-order/number-precision,
and are the wrong tool for a "parse only for structure" constraint. The
chosen approach instead extracts source-RANGE boundaries only (see
ARCHITECTURE "Content Panel Structural Folding (JSON/YAML)" for the model
itself) and never builds a value graph, so a folded view is always a literal
slice of the original text.

**Why `jsonc-parser` and `yaml`'s Document layer.** `jsonc-parser` is the
same library VS Code itself uses for JSON folding/outline; its `parseTree`
produces a structure-only node tree (container nodes carry
`offset`/`length`/`children`, never a `value`) and already tolerates JSONC
(comments, trailing commas) with zero extra work. `yaml`'s Document layer
(`parseDocument`/`parseAllDocuments`) exposes each node's `range`
character-offset tuple without ever resolving aliases or building the
`.toJS()` value graph — exactly the fold-boundary primitive needed. Neither
was hand-rolled: a hand-written YAML structural scanner risks missing real
corner cases (block scalars, multiline flow collections, document markers)
that a maintained library already solves, and the lower CST/Composer/lexer
layer was deliberately left as a fallback only for if the Document layer's
ranges ever proved insufficiently granular (they did not).

**Why structured-clone safety matters.** The worker/cache delivery
(ARCHITECTURE "Worker/cache delivery") sends a `FoldModel` across a Web
Worker `postMessage` boundary, and `structuredClone` throws on a cycle. A
resolved YAML alias graph (what `.toJS()` would produce) is exactly the shape
a cycle would take — an anchor referenced back through its own aliases. The
range-only design is what avoids ever constructing that graph in the first
place, not a defensive check bolted on afterward; it is verified by a
`structuredClone` round-trip test per fixture.

**Why the threshold is a `ContentViewer`-side degrade, not a `classOf`
branch, and a separate setting from `FILE_BYTES_CAP`.** This mirrors the
EXISTING binary-detection reclassification mechanism exactly (`effectiveCls`
— see ARCHITECTURE "Generic-binary is a RUNTIME reclassification") rather
than inventing a second one, because a file's byte size, like its
binary-ness, is only knowable once a real read has happened — `classOf`
stays pure and path-only by design. It is a separate setting from
`FILE_BYTES_CAP` because the two gate different read paths for different
reasons: `FILE_BYTES_CAP` bounds a byte TRANSFER (binary preview);
`structuredFoldMaxMb` bounds a PARSE of already-read text — a materially
more expensive operation, particularly for YAML. A measured timing pass on
~10 MiB fixtures found JSON parses in roughly 220–300 ms but YAML in roughly
4.3–4.9 SECONDS (~15–20x slower at the same byte size) under the single
shared 10 MB default both formats currently use. This asymmetry means the
shared threshold under-protects YAML specifically — a YAML file well under
the limit can still take multiple seconds to fold on a slow machine even off
the main thread (worker startup + postMessage latency + the parse itself). A
lower or separate default threshold for YAML (or a loading-state UX for
folds exceeding roughly a second) is a recorded POSSIBLE follow-up, not a
commitment — it did not block either the JSON or YAML folding view leaf, and
is recorded here so a future change does not need to rediscover it. The
degrade this threshold gates is reachable via a dedicated per-read cap
override (`structuredFoldReadMaxBytes`, src/shared/settings.ts — 2x the
threshold, keyed on the pure path class so `Rendered`/degraded-`Rendered`/
`Raw` all read at the SAME cap and never flip-flop; see ARCHITECTURE 'The two
runtime reclassifications (one rule)'), landed
as a separate, deliberately narrow fix on top of the threshold rationale
above, which it preserves unchanged: the threshold's own value/bounds/default
are exactly as designed here, only the previously-unreachable read path
underneath it was corrected.

Two product decisions, resolved with the user before implementation and not
to be re-litigated:

- **All YAML documents render, stacked.** A multi-document (`---`-separated)
  YAML stream renders EVERY document, stacked vertically with a labelled
  separator between consecutive ones — not just the first document as a v1
  shortcut. Each document keeps file-global (not restarted) line numbering
  and its own anchor scope.
- **Badge + tooltip anchor/alias linkage.** A YAML anchor definition
  (`&name`) and each of its aliases (`*name`) carry a small, always-visible
  glyph badge with a Radix tooltip explaining the linkage, rather than a
  plain-text-only indicator or no indicator at all. Each badge glyph is
  deliberately chosen to carry the ONE number not already visible in the
  surrounding source — a definition's badge shows its alias COUNT, an
  alias's badge shows its definition's LINE number — so the badge's meaning
  does not depend on the tooltip actually being triggered; the tooltip
  elaborates, it is not the only source of meaning.

Explicit v1 deferrals (carried over from the parent epic's scope; a future
change must not silently widen into these): no collapse-all/expand-all
toolbar affordance; no persistence of fold state across file switches or
restarts; no click-to-jump or highlight-all-references on aliases; no
edit-in-place; no folding in Diff mode; find-in-file searches unfolded text
only.

See ARCHITECTURE "Content Panel Structural Folding (JSON/YAML)" for the fold
model, the worker/cache delivery, the view dispatch, and the runtime
reclassification rule these decisions produced.

### CSV/TSV table view (sortable/filterable, memory-capped)

**Why a table over source-mapped folding.** CSV has no nesting to fold; the
useful operations are ordering and narrowing rows, so Rendered is a real table
(`CsvView`) rather than a variant of the folding view. Diff and Raw keep the
literal text, so nothing is lost by the table being a presentation only.

**Why a worker plus an index array.** The requirement is that a large file must
not cause a slowdown. Parsing a file into cell strings costs several times its
byte size and sorting a million rows on the UI thread would visibly freeze it,
so the table is parsed once in a per-file worker, sort/filter produce only a
`Uint32Array` of row indices, and the view asks for just its viewport. Copying
rows per sort or per filter keystroke was rejected as the dominant memory cost.

**Why the budget is derived from heap headroom, not a fixed number of MB.** A
fixed threshold is wrong at both ends: too high on a memory-pressured renderer,
needlessly low on a roomy one. The cap is computed from remaining heap, then
bounded by a hard ceiling (interactivity) and a floor (small files always
work); see ARCHITECTURE "Content Panel CSV/TSV Table View" for the formula,
once-per-file evaluation, and why over-budget is a notice rather than a
reclassification. It is intentionally a constant ceiling, not a Preference: a
setting would add a persisted-settings field and migration surface for a value
users should not need to tune.

**Rejected/deferred.** Delimiter sniffing and a header-row toggle (extension
decides the delimiter; first record is the header); column resize/reorder;
editing; JSON Lines.

### Rendered-markdown diff highlighting (design breakout)

The Content panel's rendered-markdown preview highlights a changed list by
wrapping the entire `<ul>`/`<ol>` in one treatment whenever any line inside
it changed, so a single edited item reads as "the whole list changed." The
decided fix moves highlighting to per-item granularity — intraline
word-level diff for a clean edit, a struck-through ghost row for a deleted
item, and an always-visible detail marker reserved for the one case (complex
inline markup) where old/new text isn't otherwise both visible at once. See
[docs/design/ui-rendered-markdown-diff.md](design/ui-rendered-markdown-diff.md)
for the full decision, alternatives considered, mockups, and design-language
usage.

### Terminal & Workgraph Feature Batch

A batch of terminal, panel, and workgraph features layered on the existing seams
without new architecture (except the beads write surface, below).

- **Split-pane zoom.** The daemon's topology carries each window's `zoomedPaneId`;
  `TerminalPanel` renders only that pane while it is set, and the zoom action
  (the pane actions, or the zoom key below) toggles it through
  `mux-topology:zoom-pane`, so a zoom made in any client is shown from the next
  topology snapshot.
- **Byobu/screen keybindings.** A default-on `byobuKeybindings` setting (with an
  explicit false opt-out) arms a 2 s `Ctrl+a` prefix in the mux keyboard layer
  below (the key never reaches the pane) for z/n/p/a, plus `Shift+Arrow` pane nav;
  `Ctrl+a,a` sends a literal Ctrl+a. The setting is read at each key, so toggling
  needs no re-bind; the ⌘ shortcuts are untouched.
- **Cockpit mux keyboard command layer.** `muxKeyboard.ts` is a pure frontend
  reducer from key events to mux intentions (`pane.split`, `pane.move`,
  `window.new`, `window.move`, `window.close`, and zoom). `TerminalPanel` is
  the sole command dispatcher; it consumes owned events at capture phase before
  either xterm or WTerm receives input, then invokes the same daemon-backed
  operations. The terminal header displays window identity only—topology
  manipulation buttons are deliberately absent. Cmd/Ctrl+T and the window
  previous/next moves delegate to the unified tab strip. The panel reserves and
  opens a root key only on its first look at a project with no window in a
  renderer lifetime; once the user closes the last window (or its shell exits)
  the strip shows its empty start state instead of respawning. A root shell whose
  open fails, or that finishes while another project is on screen, releases the
  project's root claim and drops its dead tab so the next create works.
- **Panel fullscreen.** A `PanelFullscreenContext` (in `ui/`, so the dependency
  points inward) is provided by the Dockview panel host from the live panel API
  (`maximize`/`isMaximized`/`exitMaximized`, re-rendered on
  `onDidMaximizedGroupChange`); the shared `PanelHeader` appends a maximize/restore
  control to every panel with no per-panel change, and is a safe no-op outside a
  host.
- **Workgraph focus.** `focusId` (persisted per project via `wg-focus`) drives a
  tree focus mode (`ancestorsOf` context path + `findTreeNode` subtree, filter
  suspended, collapse ignored) and a graph focus expansion that anchors on the
  focused node with `Infinity` hops via the existing `focusedSubgraph(graph, id,
hops)`. A shared banner lives in `BeadsPanel`; the state filter persists per
  project (`wg-filter`, written synchronously in the toggle to avoid a stale
  cross-project write). Related-bead rows route through the shared
  `beadsStore.select`, and a completed (terminal-status) blocker is struck through.
- **Beads write surface.** See ARCHITECTURE → _Beads read/write split_: the `br`
  CLI seam ([runner.ts](../electron/main/beads/runner.ts)) with shared argv
  builders, five provider methods (local `spawnSync` / remote `beadsExec` RPC),
  five IPC channels, store actions that reload the graph on success and return
  `br`'s message inline on failure, and the TaskDetail comments/add-child/lifecycle
  UI.

### Terminal renderer (`PaneRenderer`)

The concrete terminal grid is pluggable behind a `PaneRenderer` interface (see
ARCHITECTURE → _Terminal renderer boundary_). The terminal registry keeps provider
open/close, input/reply routing, output, and resize state. It uses one adapter contract
(`src/renderer/terminal/paneRenderer/`) for readiness, byte write, input,
reply, fit/measure, appearance, local-scrollback fallback, and disposal; adapters own
only presentation. Its provider operations are explicitly project-addressed from the
registry through preload and main IPC; no retained pane is routed by the app's changing
active-project pointer. A disposed renderer never closes a late, reusable daemon key:
explicit close/reset owns daemon teardown, preventing an old asynchronous open from
destroying a replacement. Two adapters:

- **`XtermPaneRenderer`** (`dom`/`webgl`, default + fallback) wraps the xterm
  `Terminal`/`FitAddon`/optional `WebglAddon`, the atlas-rebuild + `refresh`
  repaint, and the `_renderService` cell metric — the original behavior, lifted
  verbatim behind the interface. Its narrow xterm core-service bridge wraps the core
  service's `triggerDataEvent` and reads its `wasUserInput` flag before `onData`, to
  route parser-generated device replies (`wasUserInput === false`) only when the mux
  subscribes; it does not guess
  from CSI/DCS bytes, which would confuse modified keyboard input with a terminal
  reply.
- **`WtermPaneRenderer`** (`wterm`) uses `@wterm/dom`'s `WTerm` driven by a
  `@wterm/ghostty` `GhosttyCore` (real upstream libghostty). DOM rendering, so the
  browser font engine aligns powerline/nerd glyphs. The crux is async WASM init:
  the container is created synchronously while `GhosttyCore.load()` + `WTerm.init()`
  boot, with writes/onData/focus buffered and flushed in order once ready. Theme is
  the `XTERM_THEMES` palette mapped onto wterm CSS variables. Cockpit owns WTerm
  sizing: it disables WTerm's zero-size detached-host observer, waits for WASM
  initialization and a measurable visible host before the daemon attach, then
  propagates refits through the existing registry so attach seeds and the DOM grid
  share one geometry. `GhosttyCore` loads from Cockpit's private packaged
  `cockpit-wasm:` endpoint rather than Electron's
  unfetchable `file:` asset URL. Switching renderers
  is a plain setting write: terminals opened afterwards use the new adapter
  (`acquire` in `terminalRegistry.ts` reads it when it creates an entry), and open
  ones keep theirs; nothing is torn down or killed. WTerm 0.5 renders
  Ghostty-provided OSC-8 metadata as native HTTP(S) anchors and its documented
  direct Kitty PNG/RGB/RGBA subset through a bounded canvas overlay. The adapter
  retains its raw-byte/reply provenance boundary; it only advertises the typed
  `direct_graphics_v1` attach capability and writes the daemon-produced quiet seed.
  It does not parse, persist, or source image protocols itself.

### Terminal callback socket

`cockpit open` is a terminal → app channel: a per-project unix socket (main locally, the project's
remote helper remotely) carrying a length-prefixed JSON envelope with a default-deny allowlist
whose only operation is `open`. One decision function (`CallbackBroker.handle`) serves both the
local listener and the remote `callback` event path; it replies `dispatched` after cheap checks and
classifies the path afterwards, and the renderer opens the tab without moving keyboard focus. The
environment reaches each mux pane as operands of the command that creates it (see UC-4), the
`cockpit` CLI is a multi-call mode of the helper's Go binary, and the whole feature is verified
live against the built app on Cockpit mux. The envelope, injection, helper, CLI, bridge, failure-handling and limitation detail is in
[docs/design/terminal-callback-socket.md](design/terminal-callback-socket.md); the structure and
invariants are in [docs/ARCHITECTURE.md](ARCHITECTURE.md) ("Terminal Callback Socket").

### Unified terminal and agent tabs

The `terminal` panel renders `TerminalWorkspace`: one strip of terminal tabs (Cockpit mux
windows, on the project folder's host or on another host) and agent tabs (native Claude, Codex, Pi or Antigravity sessions, local or remote) with one `+` control, a
per-project saved order, keep-mounted bodies, consent enforced in main once per harness and
directory, a main-published attention feed with a status-bar count, a jump chord and an optional
OS notification, two hand-offs (an agent command typed at a terminal prompt; a terminal
selection quoted into a composer) and a two-views toggle between the native view and the
harness TUI (not for Antigravity, which has none). The agent pane inside an agent tab (controls,
queue and its keys, permission modes, fork, rewind, earlier sessions, diagrams in the transcript) is in
[docs/design/agent-pane-controls.md](design/agent-pane-controls.md). The strip composition, adapters, chrome and shortcuts, close rules, launch and
consent, empty start state, attention, hand-off text rules, two-views ordering, persistence,
disconnect handling, failure handling and accepted residuals are in
[docs/design/unified-tabs.md](design/unified-tabs.md); the structure, ownership, lifecycles and
cross-process sequences are in [docs/ARCHITECTURE.md](ARCHITECTURE.md) ("Unified Terminal and
Agent Tabs") and [docs/arch/unified-tabs.md](arch/unified-tabs.md).

The strip is the terminal group's header row: it sits beside Dockview's "Terminal" tab and ends
in the shown terminal's pane actions (reset, which reattaches the session, and Sessions), which
collapse into "More pane actions" before the tabs are squeezed; splits, pane moves and zoom are
keyboard commands of the mux keyboard layer ("Terminal & Workgraph Feature Batch"). A tab's menu
(right-click, Shift+F10, the menu key) holds Rename, Move left, Move right, Move to project… (for
a window that can move) and Close tab; the All tabs list puts tabs that need the user first. Every other panel's
actions sit in its group header the same way, beside its Dockview tab, and collapse into a "More
… actions" popover when the group is narrow; no panel repeats its name in a row of its own. See
[design/ui-ux-revamp.md](design/ui-ux-revamp.md) "Panel groups" and "Window strip and terminal".

### Attention inbox

One list of every agent window that needs the user (an approval or a question), stopped or
failed to start, or finished a turn while the user was elsewhere, across all projects
(FR-18; [the UI record](design/ui-host-project-model.md#attention-inbox)). Main's `AttentionLedger` folds
the attention feed it already publishes into items and pushes a revisioned snapshot
(`evt:attention`); the renderer only shows it. Needs are not dismissable and leave when answered;
problems and finished items leave when their window is visited or dismissed; nothing is
persisted. It is shown from the top bar's Attention button (a popover; Cmd/Ctrl+Shift+A) and as
an optional dock panel (Layout > Attention, or the popover's Dock). The Attention button and each
project tab carry the needs count and an unseen dot; the status bar reads "N need you (M in this
project)". Activating a row, or the jump chord once the active project has no other need,
switches to that project and window and focuses its request card, activates no other dock panel,
and the status bar says where it went. A host that is not connected and has
remembered agent tabs is named on a coverage line with Connect. Structure, rules and IPC:
[docs/ARCHITECTURE.md](ARCHITECTURE.md) ("Attention Inbox").

### Hosts (persisted data)

Each project runs on one host: this computer, or the remote host its connection
names. The Hosts dialog (top bar Hosts button, Cmd/Ctrl+Shift+H, or the host chip in
the status bar) lists the hosts the projects use with their state, address and
projects (a host where only another project's terminal windows run is listed too),
connects or disconnects all projects of a host at once, renames a host,
edits a host's address (user, host, port) and adds a host without a project
(FR-19; [the UI record](design/ui-host-project-model.md#hosts-dialog)). The
status bar shows the host chip; project tabs and the Manage projects rows show no
host or host code (the host of a project's project folder is only a default), only the tab's tooltip
gives the full connection. Under each Manage projects row the folders the project uses are listed
by host, its project folder first, and the project folder is changed there (FR-23).

Persisted-data rules (the repository's upgrade rule applied to hosts):

- **Additive on upgrade.** `0014` holds a stable id and a name per host identity;
  `0019` holds the typed address of a host added in the dialog. Opening a profile
  changes no `agent_cockpit_projects` or `agent_cockpit_active_project` row, no
  `config.json` key (consent included), the agent resume file or any `localStorage`
  key; no project id changes; nothing is migrated or deleted.
- **Existing rows change only on an explicit confirm.** An address edit is the one
  hosts path that writes existing rows, and only after the user confirmed its preview
  (`hosts:edit` with the preview's token; a state that moved since is refused). It
  sets `user`, `host` and `port` in the `connection_json` of every project of the host
  (path, identity file, label, order and id kept), the host row's `identity_key` when
  the address resolves elsewhere, and the host's stored address, in one transaction
  that first compares each project's connection with what the preview showed. Every
  open project of the host is disconnected and its session dropped before that write.
  Consent is never written: it stays keyed by each project's typed address, so the
  edited projects ask again at the new address, and an approval for the old address
  stays stored (it matches again if the address is edited back).
- **Older build on the same profile.** Its migration runner applies only the
  versions it knows and ignores the recorded `0014` and `0019`; it never reads the
  new tables, so it lists, adds, edits and removes projects exactly as before. A
  project whose address was edited in the dialog reads in an older build exactly as
  if it had been edited in Manage projects (the same `connection_json` shape, only
  user, host and port differ); a host added without a project is invisible to it.
  When the newer build opens the profile again, a project the older one added gets
  its host derived on the next list; names and ids of known hosts are kept.
- **One source per address.** A host with projects shows its first project's address
  as typed; the stored address is used only by a host added in the dialog (and kept
  in step when that host is edited), so a listed address never comes from two places.
- **Identity, name and hue through an edit.** The host keeps its id, name and hue
  (its record's position) whether the new address resolves to the same account and
  machine (`same-host`) or elsewhere (`new-identity`: the record takes the new key;
  the host key is verified on the next connect). An unnamed host's default name and
  short code follow the new address. An address that resolves to another known host
  (`joins-host`) moves the projects to that host's record; the edited host keeps its
  old key and leaves the list. A host added in the dialog cannot become another host,
  and an edit that would split a host's projects across identities (their identity
  files differ) is refused. Nothing reconnects after an edit.
- **What an edit leaves as it was.** Main's active project is emptied when it was a
  project of the edited host (its session is closed, as a project's own Edit does),
  and the persisted active project is forgotten when it is one of them, so no
  cold-boot restore reconnects it; the user selects it again. Remote agent brokers, mux
  terminal panes keep running on the old machine: the edit only stops this
  app reaching them through these projects. A `same-host` edit does not drop the
  host's SSH pool (the identity, so the pool key, is unchanged; the projects
  disconnect and reconnect over it); only an edit to another identity starts a new
  pool and verifies the host key again. The host id survives a `new-identity` re-key,
  so anything keyed by `host_id` follows the new address: window records, panel pins
  (`agent_cockpit_project_meta.pin_host_id`) and note locations. A window record's
  `conn_json` (the address it was created under) is never rewritten.
- **Not covered.** A change in `~/.ssh/config` that changes the resolved target or
  identity file gives the projects a new host identity (default name, new hue); the
  old row stays, unlisted. An added host whose alias later resolves elsewhere keeps
  its record; a project on that alias is listed under the new identity. A window
  record's `conn_json` is written once, at insert, and never rewritten by an edit
  (`store/windows.ts`); a remembered agent tab whose typed address changed stays on the
  host it ran on.

### SSH host keys (persisted data)

Which SSH hosts the app connects to is decided by files in OpenSSH's
`known_hosts` format: the user's `~/.ssh/known_hosts` and `~/.ssh/known_hosts2`, the
system's `/etc/ssh/ssh_known_hosts` (all read only) and the app's own
`userData/ssh_known_hosts` (rules: ARCHITECTURE.md "Remote Transport Provider
Boundary").

- **First use is the user's decision.** A host no line names is shown to the user
  with its key type and SHA256 fingerprint; Cancel is the default. Only "Trust This
  Host" records the key, and the next handshake must present that key. Declining
  records nothing and the next connect asks again.
- **The app writes only its own file.** `~/.ssh/known_hosts` is read and never
  written (nor `known_hosts2` or the system file). `userData/ssh_known_hosts` is a new file, created on the first accepted
  key and absent until then; each accepted key is one appended line
  (`name type key agent-cockpit-first-use-<time>`), written as a whole-file
  replace through a temporary name (mode 0600). The app never removes or rewrites a line: a
  host whose key really changed is fixed by the user, by correcting the line in
  whichever file holds it or by recording the new key in `known_hosts` (a match
  in either file connects).
- **Older builds.** They do not read the file and keep their own behaviour
  (accepting a host they do not find); it needs no migration, and deleting it
  only makes the app ask again.
- **Refused, with no question:** a changed key, a `@revoked` key, a host recorded
  only with other key types, a host named only by a `@cert-authority` line or by a
  line that cannot be read, and a known-hosts file that cannot be read. Hosts the
  app connected to before without any record are asked about once.

### Agent permission defaults (persisted data)

`agentPermissions` in `userData/config.json` holds what a new agent session may do without asking, per
harness (rules: [design/agent-pane-controls.md](design/agent-pane-controls.md) "Permission modes"). The
shipped default is Auto on every harness (Claude `auto`, Codex Auto-review, agy Auto); before, it was Ask
(Claude `default`, Codex `on-request` + `workspace-write` with the user answering, agy `default`).

- **A value that is not stored reads as Ask.** Reading decides per field (`normalizeAgentPermissions`): a
  valid stored value is used exactly as it is; everything else (no `agentPermissions` key, no entry for a
  harness, a value of another shape such as a string or `null`, an unknown mode) is Ask, never the shipped
  Auto. A config file that cannot be read starts sessions at Ask. The shipped Auto is therefore in force only
  where it was written into the file.
- **Where Auto is written.** Three places: a brand-new profile's first file (`normalizeConfigSettings` with
  source `fresh`: no file and no `store.db`), the one-time conversion below, and the user's own choice or Reset
  in Preferences. Nothing else writes it, and nothing is written at the start of an established profile except
  that conversion.
- **The one-time conversion (owner's decision).** Once per profile, a STORED value equal to the earlier
  shipped default becomes Auto, per harness (`convertOldPermissionDefaults`): Claude `default` becomes `auto`;
  Codex `on-request` + `workspace-write` with no reviewer or the reviewer `user` gains `auto_review`; agy
  `default` becomes `auto`. Every other stored value (Plan, Accept edits, Don't ask, Bypass, Read Only, Full
  Access, a custom pair, Skip permissions) is kept exactly, and a harness with nothing stored is not converted
  (it reads as Ask and is written as Ask by the same save). A stored Ask cannot be told from one the user chose,
  which is why this is an explicit, recoverable step and not a reading rule.
  - It runs in main at startup (`electron/main/agent/permissionDefaultsMigration.ts`, called from
    `electron/main/index.ts`) after the settings were loaded and the store was opened, under the
    single-instance lock, before any IPC is registered.
  - Its done-marker is the row `agent_permissions_auto_default_v1` of `agent_cockpit_model_meta` in `store.db`,
    never a `config.json` key (an older build's settings save drops keys it does not know, and the conversion
    would run again over a choice made since). With the marker set, nothing is read or written.
  - Before the file changes, it is copied byte for byte to `config.json.pre-auto-default.bak` beside it (mode
    0600, created exclusively: an existing file of that name is never written over, the next free name
    `config.json.pre-auto-default-2.bak`, `-3`, ... is used). To undo the conversion, choose Ask in Preferences
    or copy the backup back with the app closed; the marker stays, so it is not converted again.
  - Only the `agentPermissions` key is set, through `ConfigStore.save` (on a fresh read of the file). Like
    every save it writes the whole normalized file, so for a converted profile this is also this build's
    first save: the `terminalBackend` constant is written and keys this build does not know are dropped then,
    not at the user's first preference change. The backup holds the file as it was.
  - The marker is written in one database transaction around the backup and the file write: a marker that
    cannot be written stops before anything changes, and a failed backup or write rolls the marker back. A
    failure is a WARN in the log, the app starts normally reading what the file stores, and the next start
    tries again.
  - Nothing to convert (a new profile, whose first file already records Auto; a profile that stores other
    choices or none) writes nothing to `config.json` and sets the marker. So an Ask the user chooses AFTER
    this ran stays Ask. A settings file that cannot be read is never converted (what it stored is not known),
    and the marker is set, so the file written later is not converted either.
  - **The notice.** A conversion that changed something is told once, in the window
    (`electron/main/agent/permissionDefaultsNotice.ts`, read through `agent:permission-defaults-notice`; the
    text and its buttons: [design/agent-pane-controls.md](design/agent-pane-controls.md) "Permission modes").
    Whether one is due is read from the conversion's own marker: only `outcome: "converted"` naming at least
    one harness gives a notice, with the backup's file name from the same marker and the folder of
    `config.json`. Its shown-marker is a second row of `agent_cockpit_model_meta`,
    `agent_permissions_auto_default_notice_v1` (a JSON record of when), never a `config.json` key, for the
    reason the conversion's marker is not one. The row is written BEFORE the notice is first handed to a
    window; main then holds the notice in memory until it is dismissed, so it is shown in one run of the app
    and never in a later one. Nothing is read at startup (the first read is the window's request) and nothing
    throws: a marker that cannot be read gives no notice and a WARN, and a row that cannot be written gives no
    notice either, with its content (the harnesses, the backup's file name, where to change it) in a WARN, so
    a failing write can never show it at every start. No log line of the notice carries a path. An older build
    reads neither row.
- **Sessions keep their own record.** The default is read only when a session is created. A restart, a
  restore and a reattach read the session's record in `agent-permissions.json` (unchanged, never converted); a
  session with no record falls back to Ask (Claude, agy) or Codex's strict values, never to the shipped default.
- **A conversation keeps its level across tabs** (`userData/agent-session-permissions.json`, written only by
  main; `electron/main/agent/permissionRecord.ts`). One JSON object, replaced whole (temp file, then rename;
  mode 0600) on each write, of the same value shapes as `agent-permissions.json`, keyed
  `<harness> <harness session id> <host id>` (`sessionRecordKey`; the host is `local` or the id of the host
  record the session ran through). It holds what each Claude and Codex harness session last ran with and is
  read only when that conversation is resumed under a new agent id; the rules are in
  [design/agent-pane-controls.md](design/agent-pane-controls.md) "Which mode a start uses".
  - **Created only.** The file is new with this record: no existing file, table or key changes form, and
    `agent-permissions.json` is written exactly as before (the record by agent id still leaves with its tab).
    Nothing is imported into it: a conversation gets an entry once a view of this build shows it.
  - **Absent or dropped means "no record"**, and a resume then starts at the Preferences default, as every
    resume did before the file existed. So a deleted file, a profile an older build ran in the meantime (it
    neither reads nor writes the file) and an entry that left the bounded record (`SESSION_RECORD_LIMIT`,
    10 000: the entry written longest ago leaves first, in the file's own key order) all degrade to that, never
    to a failure.
  - **Unreadable means Ask.** A file that is not a JSON object is never written over in that run and makes
    every entry read as unreadable; so does an entry this build cannot read as that harness's values (kept in
    the file as it is). A resume then starts at Ask with a notice, never at the Preferences default.
  - **Residuals.** The host id is the host record's: a conversation recorded through one host entry is not
    found when resumed through another entry that reaches the same account (the Preferences default then).
    Deleting a conversation leaves its entry, which nothing reads again. A dangerous level is not restored from
    this file unless it is the Preferences default, so the file can at most restore a level the user already
    has as the default or one that asks more.
- **Older builds on the same profile.** No older build fails on the file. What each does on its next settings
  save, and what this build then reads:

  | Older build | Its settings save | This build reads |
  |-------------|-------------------|------------------|
  | Before agent permission defaults existed (the release before the latest and older) | drops the whole `agentPermissions` key | Ask on every harness |
  | Before agy had a default | keeps Claude and Codex, drops `agy` | the stored Claude and Codex values; agy Ask |
  | Before the Codex reviewer default | keeps the Codex pair, drops `approvalsReviewer` | Codex Ask for approval |
  | The latest release | keeps all three; writes Ask for an `agy` entry that is absent or holds `auto` (it does not accept agy Auto as a default) | the stored values; agy Ask |

  Every row moves toward Ask: an older build can take the user's Auto away, and can never give a profile Auto
  it did not store. Reading the converted file, the builds that keep the key start new sessions with what it
  stores; the latest release starts Claude at `auto` with no fallback for a refusal, so where the account or
  the Claude binary lacks Auto, that build's new Claude sessions fail until Ask is picked in its Preferences
  (this build starts such a session at Ask with a notice). The conversion does not run again afterwards (its marker is in the database). One case
  converts a value the older build wrote: a profile that stored no `agy` entry, saved by the latest release
  (which writes agy Ask) BEFORE this build's first start, then has a stored agy Ask like any other and is
  converted.
- **Residuals.** The marker lives in `store.db` and the values in `config.json`: a profile whose `store.db`
  is replaced by one without the marker (a restore from a backup taken before this build) is converted once
  more, an Ask chosen since included. The same holds for a start on which the marker could not be set (the
  database locked after a successful open, for example): the conversion is tried again at the next start, and
  an Ask the user chose in between is converted then like any other stored Ask. When only the marker's commit
  failed after the file was written, the file is converted with its backup beside it and the WARN says so;
  the next start finds nothing to convert and sets the marker. A consent given for agy in a directory was given under the earlier
  consent text, which did not describe Auto; the conversion still moves agy's default to Auto for new sessions
  there. Both are accepted with the owner's decision.

### Agent effort record (persisted data)

Claude keeps an effort chosen in the pane or the New agent dialog only in the binary that took it (its flag
layer, `applyFlagSettings`); a new binary resuming the conversation brings the model back but runs the model's
own effort. So main keeps the effort each Claude and Codex agent id took, and sets it again when that agent id
is started again (a restore after its broker went, a restart, a `/cd`); the rules are in
[design/agent-pane-controls.md](design/agent-pane-controls.md) "Start options".

- **The file.** `userData/agent-efforts.json` (`electron/main/agent/effortRecord.ts`), written only by main:
  one JSON object keyed by agent id, each entry exactly `{"effort": "<level>"}`, replaced whole (temp file, then
  rename; mode 0600) on each write. Written when a session took an effort (`BrokerAgentManager.setSetting`, a
  successful reply only), deleted when a model change drops that level and when its tab closes.
- **Created only.** No existing file, table or key changes form: `agent-permissions.json`,
  `agent-session-permissions.json`, `agent-windows.json` and `agent-pane-resume.json` are written exactly as
  before (their parsers refuse an extra field, so the effort is not added to any of them). An older build
  neither reads nor writes the file: a session it starts again runs the harness's own effort, as before.
- **Absent, dropped or unreadable means "no effort"**: the session runs what the harness runs, as every start
  again did before the file existed. A file that is not a JSON object is never written over in that run (the
  value is kept in memory); an entry this build cannot read is kept in the file as it is.
- **Residuals.** Only a close through `BrokerAgentManager.close` deletes an entry, as for `agent-permissions.json`:
  an entry is left in the file when the tab memory forgets the agent another way (the restore's forget, the mux
  panes' forget, the project's removal) or when an older build closed the tab. Nothing reads it again, since agent
  ids are never reused. A Fork and a resume from the earlier-sessions list are new agent ids and
  start at the harness's own effort.

### Sent-message history (persisted data)

The messages a project's agent message boxes sent, recalled with Up/Down and `C-r`
([design/ui-pane-keybindings.md](design/ui-pane-keybindings.md) "History", "Reverse search"). Main owns
them (`electron/main/store/promptHistory.ts`, `electron/main/ipc/promptHistoryIpc.ts`); the renderer keeps
a cache per project (`src/renderer/agent/composerKeys/promptHistoryStore.ts`).

- **The table.** `agent_cockpit_prompt_history` (migration `0022`, listed in `STEP4_MIGRATIONS`):
  `project_id`, `text`, `seq`, `sent_at`, primary key `(project_id, text)`. A repeated message takes a new
  `seq` (it moves to newest, never a second row); at most 500 rows per project (`PROMPT_HISTORY_LIMIT`), the
  oldest leaving first. Not recorded: a blank message, one that starts with a space (as a shell's
  `ignorespace`, the way to keep a pasted secret out), one holding NUL, one over 32 KiB
  (`isRecordablePrompt`, `src/shared/promptHistory.ts`). Typed `!` shell commands are recorded like
  messages.
- **Created only, no foreign key.** The migration only creates; no existing table changes. `project_id` is
  an `agent_cockpit_projects` id or a name-only project's id. Its rows are deleted in code with the project
  (`removeProjectOn`, `deleteHomelessProjectOn`), never by cascade. An older build ignores the table and does
  not delete its rows when it removes a project, so the first history read of each run deletes rows whose
  project no longer exists (`pruneOrphanPromptHistoryOn`).
- **"Remember sent messages".** The `agent_cockpit_model_meta` row `composer.remember-sent-messages`,
  `on` or `off`; absent reads as on (the shipped default), any other value as off (a privacy choice fails
  toward not writing). Never in `config.json`, which an older build's save would drop. While off, nothing
  new is written; new messages are kept in main's memory until the app quits, and what is already stored
  stays until Clear history. Clear history deletes one project's rows or every row.
- **The key set** (Preferences > Keyboard, Readline or System) is the `agent_cockpit_model_meta` row
  `composer.key-set`, `readline` or `system`, served by `composer:key-set` and `composer:set-key-set`.
  Absent reads as Readline (the shipped default); any other value as System, which claims no key. Not in
  `config.json` for the same reason as the remember flag: an older build's settings save would drop it and
  Readline would come back by itself.
- **Not persisted.** The draft a recall or an accepted search match set aside is renderer memory beside the
  draft (`src/renderer/agent/draftStore.ts`), per project and agent: it survives a project switch, not a
  restart.
- **Addressing and logs.** Every `prompt-history:*` call names its project and is refused for one that does
  not exist. History text is never written to a log line, notice or error.
- **Residuals.** A project removed by an older build keeps its rows until this build next reads history.
  A message whose store call fails is recalled from this window's cache only and is not stored.

### Claude Agent SDK install and consent (persisted data)

The packaged app downloads Anthropic's Claude Agent SDK into its own profile once the user agreed (rules:
[design/agent-pane-controls.md](design/agent-pane-controls.md) "Claude Agent SDK download"). Two new things are kept,
both created only:

- **`userData/claude-sdk-consent.json`** (`electron/main/agent/claudeSdk/consent.ts`), written only by main after its
  own dialog was answered: `{"versions": {"<version>": {"choice": "accepted" | "declined", "at": "<ISO time>"}}}`.
  A write merges into a fresh read and keeps every key and version it does not know (per-write temp file, then
  rename; mode 0600). A file that is missing, not JSON or not an object, or a version with another value, is no
  answer: the user is asked again, never taken as agreeing.
- **`userData/sdk/<version>/`**: the unpacked package plus `.cockpit-sdk-install.json` (`{version, integrity,
  installedAt}`), written last before the directory is renamed into place. A directory whose marker does not name
  this build's pinned version and integrity is not an install: it is replaced by the next download, never loaded.
  `.incoming-*` and `.stale-*` entries beside it are an install's own leftovers, removed by the next install.
- **Verified at install only.** A load checks the marker and that `sdk.mjs` exists, not the files' hashes: an install
  that is marked but damaged later is loaded as it is, with no repair by itself (removing the directory makes the next
  start download it again).
- **Electron's own profile data.** The download goes through `net.fetch`, which uses Chromium's HTTP cache and cookie
  jar in the same profile, as every request of the app does; the app writes no other file for it.
- **No existing file changes form**, and nothing is written at startup. An older build neither reads nor writes
  either: it carries its own copy of the SDK in its package. A build with another pin keeps its own
  `sdk/<version>` beside this one (earlier versions are not removed) and asks again for its version.

### Projects and windows (persisted data)

The host and project model rests on a
persisted foundation: four new tables, their
store modules, a verified backup taken before the first of them is created, a
compatibility shadow and a previous-build harness. `agent_cockpit_projects` stays the one
authoritative project table (a project's "home": its host and root). The new tables are read and
written by: the agent window registry (`agent/windowRegistry.ts`, one record per agent tab), the
terminal records of windows off the home (`windows/terminalRecords.ts`), moves, deletes and
merges (`windows/moveWindow.ts`, `windows/projectLifecycle.ts`: name-only projects live in
`agent_cockpit_project_meta`), the panel mode and pin (`locations/panelLocations.ts`), note
locations (`store/noteLocations.ts`) and Remove host's use count (`store/hosts.ts`).

Persisted-data rules:

- **Create-only.** Migrations `0015` to `0021` are `CREATE TABLE/INDEX IF NOT EXISTS`
  only: no existing table is altered, no project row is copied, nothing is inserted,
  updated or deleted, and nothing is added to `config.json`. A static test pins this
  for each of these migrations. Each migration is its own transaction, so a failure
  leaves a prefix that the next start completes.
- **No foreign key to the old tables.** `foreign_keys` is ON, so a reference to
  `agent_cockpit_projects` would let an older build's project removal cascade into the
  new rows. A window record or meta row of a removed project is kept and reported as
  an orphan (`orphanWindowsOn`), never deleted by a sweep.
- **Older build on the same profile.** Its runner applies only the versions it knows
  and ignores `0015`..`0021`; it lists, adds, edits, reorders and removes projects and
  notes exactly as before and never touches the new tables (verified per older build,
  see TEST_PLAN.md "Host and project model persisted data").
- **New flags never go to `config.json`.** Every older build's settings save rewrites
  `config.json` and drops the keys it does not know (builds before the consent key drop
  `agentConsent`, builds before the idle setting drop `agentIdleMinutes`). That loss is
  a known pre-existing risk of running an older build, not something this model adds;
  the model keeps its own flags in `agent_cockpit_model_meta`.
- **Tolerant reads.** A window row with an unknown `kind` or an unparseable remote
  address is returned in `unreadable` (with the reason), never dropped or rewritten;
  an unknown harness is read as stored; `conn_json` is written once and never
  rewritten. Writes validate (agent windows need a known harness, roots must be
  absolute) and an insert never replaces an existing id.

**Keys** ([src/shared/hostProject/keys.ts](../src/shared/hostProject/keys.ts)). A
location is `hostId NUL canonicalRoot` (`locationKey`): the root is an absolute POSIX
or Windows-drive path with trailing separators removed (`/` and `C:\` stay). An
agent window's id is its agent id and a mux window keeps its mux key, so neither
re-keys; `hostId` is `local` or a hosts id. Golden strings for these and for the
existing keys a window inherits (host link key, agent pane key, mux namespace key,
callback socket hash) are pinned in `modelKeys.test.ts`.

**Store modules** (each a `*On(db)` core like `projects.ts`):
[windows.ts](../electron/main/store/windows.ts) (insert, get, list by project or host,
update title/order/root/backend reference, move, mark closed, delete on a confirmed
close, orphans), [projectMeta.ts](../electron/main/store/projectMeta.ts) (panel
location `follow`, `pinned-home` or `pinned {hostId, root}`; the default is
`pinned-home`, or `follow` when "Follow terminal cwd" is on; active window; homeless
projects and their promotion into `agent_cockpit_projects` under the same id in one
transaction; and `adoptPanelLocationOn`, which stores that default for a project
with no mode once, on the first `projects:list`, and never replaces a stored mode,
including one a newer build wrote, so a later change of "Follow terminal cwd" no
longer moves an existing project; a project added by this build is stored `follow`. A
`pinned` row may name any host where the project owns a record; the stored form
(`panel_mode`, `pin_host_id`, `pin_root`) is the one every build since the model wrote,
so nothing about a pin on another host is a new key or a changed value: a build that
has panel locations but shows them only on the project folder's host reads that row
with its own code and shows the project folder for it, holds and connects nothing on
the pin's host, and leaves the row as it is, and a build before panel locations never
reads the table. `npm run test:compat` runs the latest release's own
`getProjectMetaOn` and `shownLocationOf` on such a row and asserts exactly that. In the
other direction, a profile that already stores a pin on another host, which the
earlier build showed as the project folder, shows the pinned location from this build
on), [noteLocations.ts](../electron/main/store/noteLocations.ts) (a note
with no row is at its project's home; rows of removed notes are ignored and swept),
[modelMeta.ts](../electron/main/store/modelMeta.ts) and
[compat.ts](../electron/main/store/compat.ts). A line note taken in a Content
tab at a location away from its project's home gets a `noteLocations` row; `notes:list`
returns it with that `location`, and an older build lists it as an ordinary note of the
project.

**Terminal window records.** A mux terminal window a project runs on a host
other than its home is a row of `agent_cockpit_windows` (`kind = 'terminal'`, `backend_ref` the
daemon pane key of its first terminal pane, `conn` the address typed for the host, `directory`
the one it was created in). Main writes it the first time a topology listing of that host shows
the window; a window is one row whatever its panes do (a listing matches it by any of its pane
keys, and `backend_ref` moves to the window's current first terminal pane when the recorded pane
closed after a split). Main deletes the row only after the daemon destroyed the window on a user
close, or after a shell on that host ended by itself and a complete listing taken then shows no
window of the row (ARCHITECTURE.md "Terminal records"); a failed listing, a daemon crash or a lost
connection deletes nothing, and agent rows are never touched. Both deletions are of the same rows
in the same form, so a build that reads them sees one tab fewer and nothing else. When the user closes a tab whose host is known unable to destroy it (not connected, or a
complete listing since it connected no longer shows the window), the row is only marked
`closed_at`; a marked row is not a tab, is never recorded again or rewritten by a later listing,
and does not count as a use of its host (an agent row marked closed still does: reopening its
agent clears the mark). A listing never deletes one. The pane keys that tie a split window to its
row are kept in memory only, so a window whose recorded pane closed while the app was not
running is recorded again after the restart (ARCHITECTURE.md "Windows on Other Hosts"). No table, column,
migration or `config.json` key is added; an older build never reads these rows. Terminal scope ids
(`projectId NUL hostId`, ARCHITECTURE.md "Windows on Other Hosts") are never stored.

**Agents on a host other than the project folder's.** Nothing new is stored and no stored key
changes form. Such an agent is one ordinary `agent_cockpit_windows` row (`kind = 'agent'`, the id
the agent id, `host_id` and `conn` that host's) plus one entry of the version-2 `agent-windows.json`
under that host's id, the project a field as for every entry. Rules:

- The entry is NEVER mirrored into the older builds' `agent-pane-resume.json`: that file lists a
  project's tabs with no host and an older build starts what it lists on the project folder's host.
  The mirror holds an entry only when the section project's folder is on the entry's host.
- An older build that reads only the old file lists the agent under no project, starts nothing for
  it and keeps the row. The latest
  release, which reads the version-2 file, reads a project's tabs only under the project folder's
  host, so it lists the agent under no project too, and keeps the entry through its own rewrites.
- A revert of this build leaves the row and the entry in place, unread, until a build that reads
  them returns.
- Residual: an entry of a session started through a host record that has the same user, host
  name, port and identity file as the project folder's host record is moved under the project
  folder's record when the store settles (this build and the latest release). It is the same
  account on the same machine. A broker merely listed through a second record of one account is
  never written under it (ARCHITECTURE.md "Agents on Any Host", "Two host records, one account"),
  and an entry already under the project folder's host is never overwritten by a copy held under
  another record: the copy is dropped.
- An entry an earlier project address edit left under the project's earlier host is, while the
  Hosts list still lists that host, an agent of the project on another host: its record is
  ensured there, opening the project attaches that host, and its session is restored there under
  that host's approval. Nothing about the entry changes form.
- A tab that waits for its host has no row and no entry until its session starts.

Verified by `npm run test:compat` (TEST_PLAN.md "Agents on Any Host Scenarios", T-CH5); design:
ARCHITECTURE.md "Agents on Any Host".

**Moved windows, name-only projects and orphans.** A move rewrites one column of an existing
window record (`project_id`, `moveWindowOn`) and one field of the tab memory entry (`projectId` in
`agent-windows.json`); a moved agent entry also carries `originProjectId`, the project its broker
stores, which an older version-2 build keeps as an unknown field. The older builds'
`agent-pane-resume.json` keeps a moved tab under that origin with its current facts, so a
previous-build round trip lists it there and deletes nothing (`npm run test:compat`). A Cockpit
mux window moved into a project gets a terminal record there (`backend_ref` = its first terminal pane
key): at the target's home for callback attribution only, on another host as that project's window
there; it leaves on the window's close or next move. A project deleted with "Keep windows" writes the
same record for each of its home mux windows, all in one transaction, so they are listed as orphans;
when any cannot be written the delete is refused. The
daemon's move rewrites rows of its own catalog (`sessions`, `windows`, `panes`,
`active_logical_sessions`) in one transaction with no schema change; a window that is its whole session
moves with that session (its row keeps its id and changes `project_id`), and a new destination session
takes an id a moved pane already carries, so a move never allocates an id. A window moved INTO an
existing session can later leave that session's id above every pane id (its own root pane closed): this
build reseeds from logical ids on recovery and handoff, and a live handoff in that state sends a
manifest version (7) every older daemon refuses, so an older binary never adopts it and hands the id to
another project; the running daemon keeps serving. A name-only
project is a `homeless` row of `agent_cockpit_project_meta` (created by `projects:create`, deleted only
by `projects:delete` while it is still name-only and no window record names it, moved into
`agent_cockpit_projects` under the same id by its first window, moved in or opened by
`windows:create`, before the host moves or opens that window; a refusal then moves it back, same id,
label and order; `projects:rename` rewrites only its `label`). The New project dialog (a name and a
folder) stores nothing of its own and adds no stored form: it is `projects:create` followed by
`windows:create` for the first terminal, which places the project as above, and a dialog closed after
a refused first tab removes the project it created with `projects:delete` (`keep`, which a name-only
project ignores), so a cancelled New project leaves no row. The folders Manage projects lists are
read from what is already stored (the project's connection, `agent_cockpit_windows`,
`agent_cockpit_terminal_folders`); nothing is written to list them. Changing a project folder is
the existing `projects:update`, which keeps the row's id and kind. A project's name is the user's: the
launch-time relabel of remote projects rewrites only the label forms older builds wrote (ARCHITECTURE.md
"Moving Windows Between Projects", Projects as names), never a name the user gave (in this build and newer; an older build's relabel on a shared profile can still rewrite one). Forgetting an orphan agent window
removes its tab memory entry from both files (the new file and its origin section in the older builds'
one). The acknowledged orphans are a JSON array under
`agent_cockpit_model_meta['windows.orphans-acknowledged']`, bounded to records that still exist. No
table, column, migration or `config.json` key is added. The renderer stores nothing new for it: the
window refusals it remembers, a drag in progress and Go to live in memory, and a moved tab's user
name is written under its new tab id in the target's existing tab-label key, as a rename does.
The renderer keeps no copy of either: a window on another host's tab order, active tab and the
user's name for it are stored under its tab id `term:host:<hostId>:<recordId>` in the existing
`agent-cockpit:tabs:<projectId>` and tab-label keys, like any tab; the attachments a create
opened and the attachments' statuses live in memory only.

**Location key separator.** `locationKey` keeps NUL between the host id and the root.
NUL is the one byte a POSIX path cannot contain, so no root can forge another host's
key; the key is persisted in `agent_cockpit_note_locations.location_key` and pinned
by the goldens in `modelKeys.test.ts`, so changing the separator would need a
migration of those rows for no gain. The renderer never writes a key into the DOM or
`localStorage`: UI memory is keyed by project id, React keys use `hostId|root`.

**Compatibility shadow.** `model_meta['compat.projects-shadow']` holds, per project
id, a hash of `(label, kind, connection_json, sort_order, run_command)` and the
connection as the new build last saw them. `diffProjectsShadow` reports ids added,
removed and changed since, and each connection change with the old and new value, so
an older build's edits can be adopted or reported. It is advisory: without a shadow
every project reads as added and nothing is lost.

**Backup** ([backup.ts](../electron/main/store/backup.ts)). `getDb()` takes it when the
profile has recorded migrations but not `0015`, before `runMigrations`:

```mermaid
flowchart TD
  O[getDb opens store.db] --> Q{migrations recorded and 0015 absent?}
  Q -- no --> M[runMigrations]
  Q -- yes --> D["mkdir backups/pre-host-project-model-UTC-pid-hex (unique, never reused)"]
  D --> V["VACUUM INTO store.db.partial; row counts before = after"]
  V --> C{"copy opens read-only, integrity_check ok, same schema and row counts?"}
  C -- no --> F[StoreBackupError: nothing migrated, attempt left as is]
  C -- yes --> R["rename to store.db; copy config.json, agent-pane-resume.json, agent-permissions.json (no overwrite, sha256 checked)"]
  R --> W["write MANIFEST.json last (temp, then rename)"]
  W --> M
  M --> K["record the backup directory in model_meta"]
  F --> U["dialog: Retry (new attempt, new directory) or Quit"]
```

- **Location.** `<userData>/backups/pre-host-project-model-<YYYYMMDDTHHMMSSZ>-<pid>-<8 hex>/`
  holding `store.db`, the JSON files the profile has (an absent one is `null` in the
  manifest) and `MANIFEST.json` (format, app version, time, migrations recorded before,
  per-table row counts, sha256 and size of every file). A directory is complete only
  when it has `MANIFEST.json`.
- **Never overwritten, never deleted.** Each attempt creates its own directory; an
  incomplete one (no manifest, typically a `store.db.partial`) is logged at start,
  kept and never reused. `latestCompleteBackup` picks the complete backup whose
  manifest was written last.
- **Failure.** A failed step (`prepare`, `vacuum`, `verify`, `finalize`,
  `copy-files`, `manifest`) throws `StoreBackupError` before any migration runs; at
  start-up `openStoreWithRetry` ([openStore.ts](../electron/main/store/openStore.ts))
  shows the reason and the leftover directory with Retry and Quit, and Quit abandons
  the start. A write to the source during the copy fails the attempt.
- **Recorded after the migrations commit.** `model_meta['backup.pre-host-project-model']`
  is the directory; when a later migration failed after a backup was taken, the next
  start records the newest complete backup.
- It runs in the profile the build normally uses and never creates, replaces or
  deletes a profile.

**Not covered.** Nothing in the app reads or writes the compatibility shadow
(`store/compat.ts`); only its own tests do, and projects an older build added are not adopted
into the model beyond their panel mode (`adoptPanelLocationOn`). The agent-memory import and mirror are in
ARCHITECTURE.md "Unified Terminal and Agent Tabs", the orphan notice under "Moved
windows, name-only projects and orphans".

**Grok terminal panes and consent.** `agentConsent` holds one more list, `grok`, in `config.json`; an older build
rebuilds `agentConsent` from the harnesses it knows, so its next settings save drops the list and grok directories
are approved again after upgrading. A grok pane's stored spec (in the mux daemon, not the profile) is
`{v:1, harness:'grok', sessionId, cwd, exe}`, at most 4096 bytes: the only spec with an executable path, taken as
main found it and re-validated on every read (absolute, at most 1024 characters, no control character, no "=").
Claude, Codex and Pi specs keep their bytes. An older build reads a grok spec as no harness pane (no Resume, nothing
started) and, for a pane on this computer, still counts the session it names as held. No table, migration or other key changes.
A pane of the older Cursor agent (a host whose only grok is that agent, run as `<exe> --resume <id>` for a new id) stores exactly
that form, with `exe` the `agent` path found: no field is added and none changes meaning, and whether the executable
is the older agent is never stored (nothing resumes a grok pane in place; a reader that ever does must classify the
executable again, never rebuild an argv from the spec). This build and every build that knows grok read it as a grok
pane, which offers no Resume in place and holds its session; an older build reads it as any grok spec above.

**Grok agent tabs.** A native grok session stores what every agent tab stores, with `grok` as the harness name, and
adds one file. No table, migration or `config.json` key is added, and no stored form changes.

| Data | Form | An older build that does not know grok |
|---|---|---|
| Window record (`agent_cockpit_windows`) | an ordinary agent row, harness `grok` | keeps the row; hands its renderer a window with no known harness and starts nothing for it |
| Entry in `agent-windows.json` (version 2) | an ordinary entry under its host, harness `grok` | lists it under no project; keeps the entry when it rewrites the file |
| Mirror in `agent-pane-resume.json` (a tab on the project folder's host) | an ordinary entry, harness `grok` | removes the entry from that file on its next write. The record and the version-2 entry stay, so this build still has the tab and mirrors it again |
| Permission record (`agent-permissions.json`, by agent id) | `{ "grokLevel": "ask" }` | leaves the file as it is |
| Session level record (`agent-session-permissions.json`) | a key with harness `grok`, value `{ "grokLevel": "ask" }` | neither reads nor writes the file |
| Model pick (`grok-session-choices.json`, by grok session id; the form of `agy-session-choices.json`) | `{ model, at }` | neither reads nor writes the file |
| `agentPermissions` in `config.json` | no grok entry: grok has one level, set by the process environment at start | nothing to drop |

A record that is missing, cannot be read or holds another harness's values starts grok at Ask, which is also its only
level, so no older build's write can loosen a grok session. A live grok broker is skipped by an older build's
harness filter and ends by the helper's idle rule; an older helper refuses a grok launch by name, which this build
reports as "This host's helper is older than this app and cannot run Grok. Reconnect the project to update it." Each row above but the session level record is run by
`npm run test:compat` (the fixture holds a grok tab; six older builds, their own store code). The builds between the
terminal-only grok and this one were never released: they know `grok` as a harness id and list such a tab, and by
their code their restore refuses the start and marks the tab halted (not run), which this build shows with Restart.

**Harness panes on a remote host.** A Claude, Codex or Pi pane started there carries the same optional `exe` (the
path found on that host, the same rules and size limit); one on this computer as the project folder's host keeps its
bytes. Readers take `exe` for grok only, so for the others it is inert, and Resume in place resolves the path again.
No released build reads a remote host's daemon, so an older build neither shows such a pane as a harness window nor
counts its session as held (the same for a grok pane there). The `PATH` such a pane starts with is never stored. Its
approval is an ordinary `agentConsent` entry under `remote:user@host:port:`, the form agent sessions there already use.

### Folders (persisted data)

Two tables hold the folders the app remembers
([store/folders.ts](../electron/main/store/folders.ts)); how they are used is in
ARCHITECTURE.md "Windows on Other Hosts" ("A terminal's folder", "Choosing a folder").

| Table | Row | Written | Removed | Bound |
| --- | --- | --- | --- | --- |
| `agent_cockpit_recent_folders` (0020) | `(host_id, directory)` with `used_at`: a folder a terminal or an agent session was started in on that host | by main, after a terminal create or an agent start succeeded (an upsert that moves `used_at`) | when the host has more than 20: the oldest use leaves, in the same transaction | 20 per host |
| `agent_cockpit_terminal_folders` (0021) | `(project_id, host_id, pane_key)` with `directory`: the folder a terminal pane on its project folder's host was created in | by main at the create and at a split (the new pane takes its source's) | when the daemon destroyed the window on a user close, and when the window moves to another project (its folder is written again under the project it arrives in) | 500 per project and host, the oldest leaving first |

Persisted-data rules:

- **Create-only, no foreign key, nothing in `config.json`.** Both migrations are
  `CREATE TABLE IF NOT EXISTS` only and are listed with the model's create-only
  migrations, so the same static test pins them. `host_id` is `local` or an
  `agent_cockpit_hosts` id by value; `project_id` is a project id by value. An older
  build applies only the versions it knows, never reads either table and works as
  before; this build reading a profile an older build used meanwhile finds the rows it
  left.
- **Per profile, across projects.** Recent folders are one list per host for every
  project of the profile, so a folder used in one project is a quick pick in another
  on the same host.
- **No backup of its own.** The verified store backup is taken before the first of the
  model's migrations only; a profile that already has them gets no further backup
  before `0020` and `0021`, because a create-only table rewrites nothing. A profile
  that has not yet been migrated to the model gets that backup before all of them.
- **Why a terminal's folder is not a window record.** A terminal on the project
  folder's host has no row in `agent_cockpit_windows`: the daemon already lists the
  window, and recording every such terminal would change what an older build lists as
  orphan windows. The folder is therefore kept beside the records, keyed by the pane
  key the app gave the pane. A terminal on another host keeps its folder in its window
  record.
- **Validated writes, tolerant reads.** A write needs a host id, an absolute POSIX
  path of at most 4096 characters with no control character, and for a terminal a
  project id and a pane key; a trailing slash is dropped so one folder is one row.
  A read skips a row this build cannot use and never changes it. A failed write is a
  WARN and never fails the create or the start it belongs to.
- **Read for ownership, never written for it.** Main also reads the distinct
  `(project, host, directory)` of the terminal-folder rows (`listTerminalFolderPlacesOn`)
  to decide which locations a project owns: a stored folder on the project folder's own
  host is a location main serves reads for, accepts a panel pin on and holds a watch
  for, exactly as a window record's location is. A row whose host is not its project's
  folder's host counts for nothing. The read changes no row, and an older build that
  never reads the table serves fewer locations, never different ones. A stored folder
  can be any directory the terminal was started in, so owning a location never means
  watching it: a location too broad to watch is held read-only (docs/ARCHITECTURE.md
  "Panels by Location", "A location too broad to watch is held read-only"). That
  verdict is computed on every hold and stored nowhere.
- **What is not cleaned.** Rows of a project that was removed stay (bounded by the
  cap; no listed project owns them), as do recent folders of a host that was removed. A
  terminal started before this table existed, or by an older build, has no row and
  reads as the project's own folder.
- **What a row holds.** A directory path and ids. No command, environment value,
  address or credential is stored.

Known residuals:

- **A split after an app restart.** The directory a split starts in comes from the
  running app's memory of its source terminal, which a restart empties: the split then
  starts in the project's own folder, while its stored folder is still copied from the
  source's row. The hint and tooltip of that split can therefore name a folder its
  shell did not start in.
- **Rows of a pane whose shell exited.** A row leaves only on a user close of the
  window or a move. A pane that ends because its shell exited leaves its row behind
  (bounded by the 500 cap). Should a later pane of that project and host be given the
  same `t<digits>` key, it reads the old pane's folder until its own create writes
  the row again; a pane created by a path that stores no folder would keep the old one.
- **A stored folder that was deleted.** Cmd/Ctrl+T on a tab whose stored folder no
  longer exists is refused `directory-missing` with the reason; it does not fall back
  to the project's own folder.

Tests: `electron/main/store/folders.test.ts`, the "a terminal's folder on the project
folder's host" block of `electron/main/windows/terminalRecords.test.ts`,
`electron/main/store/step4Migration.test.ts` (an older build's profile, migrated) and
the previous-build harness.

### Folder listing and check on a host

The create dialogs list and check folders through `folders:list` and `folders:check`
(what they answer and their rules: ARCHITECTURE.md "Windows on Other Hosts", "Choosing a
folder"). They persist nothing: no table, no settings key, no file on the host. The
choices behind the rules:

- **One reader per host kind, behind one interface.** `HostFolderReads` (`list`,
  `check`) has two implementations in
  [hostFolders.ts](../electron/main/windows/hostFolders.ts): this computer by `fs`, another
  host by the helper's `folderList` and `folderCheck`. `listFolders` and `checkFolder`
  hold the refusal order and the words once, so a host kind cannot differ in what is
  refused. The project's session is not used: the read needs only the host, and going
  through a session would tie a folder on a host to a project being connected at that
  host.
- **A new helper call, not the Explorer's `listDir`.** `listDir` answers files with
  their kinds and takes a project root; widening it would have exposed file names of
  any typed path. The folder methods can answer folder names and nothing else, and the
  bounds live in the helper, so a huge folder never crosses the link whole.
- **Why the name narrows on the host.** With a cap of 500 names a listing of a larger
  folder is partial, and a client-side filter over a partial listing would hide a
  folder that exists. The typed name is therefore sent with the path and applied
  before the cap; the renderer keeps a whole listing for every name typed in that
  folder and asks again, narrowed, only when the listing was cut short. Past the cap
  the names answered are the first 500 the directory yields, sorted, not the first 500
  in alphabetical order (reading everything to sort would defeat the bound).
- **Time.** Main allows 5 s for a read from the request to the answer. The helper stops
  its own walk at 4 s and answers what it has, marked `time`; a filesystem call that
  does not return (a dead network mount) is answered from another goroutine 250 ms
  later, with what was read so far or `timed out`. The helper runs one request at a
  time, so a listing holds its worker for at most that long (later requests wait behind
  it, as for any slow helper method); the goroutine of a call that never returns stays
  until the helper ends.
- **A link.** A link is `stat`ed once to learn whether it leads to a folder and is then
  a name like any other; nothing below it is read until the user's own path goes through
  it. Recursion never happens: one call reads one folder.
- **The check's answer.** Exists and is a folder, can be read, and git with a branch.
  It does not answer the folder's real path: nothing needed it, and the start resolves
  the real path itself (`consentedRoot`, or the create's own `cd`).
- **Failure handling.** A read that cannot be made (host not connected, older helper,
  no answer in time, any other failure) is told apart from a folder that cannot be used
  (missing, cannot be read). Only the second blocks Start; after the first the path is
  typed and main checks it at the create. A failure other than those named is logged as
  a WARN with the host's name and the error.
- **Compatibility.** The two helper methods and the `folders:list` channel are
  additions. An older helper answers `unknown method` and the dialog says the host runs
  an older helper; an older app never sends them. Nothing stored changes meaning, so a
  downgrade has nothing to undo.

Tests: `electron/main/windows/folderList.test.ts`, `folderCheck.test.ts`,
`hostFolders.test.ts` (one suite over this computer and the real helper),
`windowsWiring.test.ts`, `remote-helper/folders_test.go`,
`src/renderer/folders/HostFolderControl.test.tsx` and
`src/renderer/agent/DirectoryTree.test.tsx`.

### Cross-host model: presences and the project folder

A project is present on each host it has windows on, and every **presence** (its live session on
one host) has the same capabilities: terminals, agents, panel locations, one status. The stored
connection is the project's **project folder**, a default for creation and the anchor older
builds read, not a type. The structure (model diagram, the one rule that replaces every home
check, the create flow) is in ARCHITECTURE.md "Windows on Other Hosts"; agents in "Agents on Any
Host"; status in "One Status per Presence"; panels in "Panels by Location"; wording, New project
and hand-offs in "Projects as Names in the UI". This section keeps why it is built this way and
what is left.

**Why.** The host and project model first kept the stored connection as the project's home and
added other hosts as a narrower mechanism (an attachment only terminal and mux calls could reach).
Every feature written for the home was then re-implemented for attachments or refused there: a
first terminal on another host needed a separate dialog and a renderer-driven create through a
hidden body, agents were refused off the home, panels never followed a tab on another host,
status had two feeds and two stores, hand-offs refused another host, moves refused agents across
hosts, and a name-only project took its first window's host as its home for good. The split was
made in one place, main resolving an agent's host, client and consent from the project id alone,
so the fix is there and not in the surfaces.

**Alternatives weighed.**

| Option | What it is | Why not, or why |
| --- | --- | --- |
| Surface only | Keep home and attachments; new dialogs, chips and status lines over them | Agents stay refused and panels keep showing the wrong directory, the two largest gaps; every later feature is still written twice |
| **Peer presences (built)** | Every presence has the same capabilities; the stored connection is a default; one create path, one status store, one strip rule | Removes the split where it is made with no stored key changing; the cost is that agent addressing and panel liveness are re-derived per presence, the two riskiest areas, each gated by its own suites |
| Linked projects | Keep "a project is one host and one directory"; a group shows several projects' tabs in one strip | A third concept beside project and window; existing windows on other hosts would move to new project ids on their daemons; layouts, tab order and attention are per project id; an older build shows the member projects as ordinary ones |
| Pure groups | Remove the stored connection; every project is name-only | `agent_cockpit_projects` requires a connection per row, and emptying or removing rows is a rewrite older builds would see. It is the end state of the built option once no older build opens the profile |

**Decisions, as built.**

| Decision | As built | Why |
| --- | --- | --- |
| Wording | "Project folder" (a host and a folder) for the stored connection; no "home", "other host" or "default place" in the UI. Changing it is the existing connection edit, which ends the project's sessions on every host, and the dialog says so; the Run panel and `cockpit open` move with it | No new mechanism; held by a static wording test |
| Follow across hosts | Projects set to follow start following tabs on other hosts and terminal tabs' stored folders, with no notice. A stored pin whose host differs from the project folder's (one can exist only where it came about some other way, for example the project folder was moved to another host after the pin was stored) showed the project folder before and shows the pinned location now, and opening the project connects that host in the background | It is what "follow" says; other pinned projects are untouched |
| Agents elsewhere are tabs | An agent on a host other than the project folder's is a tab of its own, never a split beside a terminal pane | A tab with its own body needs no daemon work; a split is deferred |
| A terminal's folder | The folder of every terminal is stored (a create-only table keyed by pane key on the project folder's host; the window record elsewhere); terminals on the project folder's host are not recorded as windows | The hint, the status bar and the panels need the folder; recording every terminal would change what an older build lists as orphans. Full recording is deferred |
| Folder completion and Browse | Built for any folder on a listed, connected host, with fixed bounds (500 names, 5 s, dot names on request, links marked) | See "Folder listing and check on a host" |
| Recent folders | One list per host for the whole profile, across projects; no extra store backup before the new table | A create-only table rewrites nothing |
| `cockpit open` elsewhere | Not offered on a host other than the project folder's | Callback socket ownership per host is undecided |
| A tab that waits | A tab created for a host that is down is accepted, lives in memory only and is lost at quit; the folder is checked and any approval asked when its host connects | One behaviour for every host state; a stored record with no backend reference would show in an older build as a tab that never opens |
| A missing folder | An error that keeps Start disabled; there is no "Create folder" | Nothing writes on a host to create a folder today, and this would be the first write |
| Completion keys | Tab completes the highlighted folder only while the list is open; Esc closes it and Tab then moves focus | The shell habit where it helps, with the standard way out |
| Quick picks | This tab's folder, the project's folders on that host, recent folders on that host; other projects' folders appear only as recents | Short lists |
| Chords | ⇧⌘T opens the New agent dialog, ⌥1 to ⌥4 choose the harness, ↵ starts the one used last; the per-harness chords and ⇧⌘O are retired | One way to start an agent, as short as a chord for the usual harness |
| One launcher | The New agent dialog took over from "New session with options…", keeping its earlier-session list with archive and delete | Two launchers would differ in host, model and approval |
| Dialog defaults | Approval is the per-harness default Preferences stores (see "Agent permission defaults (persisted data)"); model and effort are the harness's own ("Default"), a specific one offered only where that harness reported its list on that host in this run. The harness used last is a renderer value (`agent-cockpit:agent-dialog:v1`); nothing else is stored | A model or effort preference would need a stored key older builds drop |

**Persisted data.** No existing table, file or key changes form and nothing is copied or
rewritten. The rows and entries this adds and how older builds treat them are in "Projects and
windows (persisted data)" (an agent window whose host is not the project folder's, its
version-2 memory entry never mirrored into the older builds' file, a pin on another host) and
"Folders (persisted data)" (recent folders, a terminal's folder). Approvals for another host use
the existing `remote:user@host:port:` consent prefix built from that host's stored address. A
revert is running the previous build: it shows what it always could, the rows it cannot serve
stay and return with this build, and there is no migration to undo and no flag to clear.

**Security.**

- No ambient resolution is added. A create names project, host and folder; a call on an
  existing agent names project and agent id and main reads the host from its own window record;
  a start naming a host main does not list, or one that differs from the record's, is refused
  with nothing changed.
- Consent is checked on the presence's host for the resolved real path before anything spawns,
  for every start, restart, resume, fork and `/cd`; a presence that is not connected refuses. The
  dialog's folder check and approval text are a convenience; `consentedRoot` at start is the gate,
  so a folder that changed or vanished after the check is refused there.
- No dialog connects a host that is not listed: adding a host stays in the Hosts dialog, and an
  unknown host key is still asked only by main's own dialog. Folder reads never connect.
- A folder listing exposes folder names of an account the user already reaches on that host, and
  nothing else (no files, sizes, dates or contents); main checks the path's shape first and treats
  the helper's answer as untrusted.
- Start options go through main: an approval, model or effort that harness does not offer on that
  host is refused before anything spawns; the approval becomes the new session's permission
  record, and model and effort apply to that session only, never to a harness's configuration.
- The single-writer lookup, the session-hold gates and the mux daemon's project boundary were
  already per host and are unchanged.

**Known residuals.**

- **Panels and a waiting tab (open design question).** A terminal tab that waits for a host that
  is down leaves Changes, Explorer and Workgraph on the project folder's location, since it has
  no folder main serves yet. Whether the panels should show that host's not-connected block
  instead is undecided (seen again in live run 7, TEST_PLAN.md "Cross-Host Scenarios").
- **A never-conversed agent whose broker ended.** On reconnect, the agent tab of a session that
  never had a turn and whose broker ended meanwhile leaves the strip with no message: there is no
  conversation to resume, and nothing tells the user why the tab went (seen in the live run,
  TEST_PLAN.md "Cross-Host Scenarios" T-CH11).
- **A revived agent loses the effort chosen at start.** When a remembered Claude session is started
  again (its broker ended while its host was down, or at the app's relaunch), it keeps the model
  chosen at start but shows the effort as high, not the effort chosen at start (seen in live run 7
  after a revival on reconnect and after an app restart; TEST_PLAN.md "Cross-Host Scenarios",
  T-CH3, T-CH4, T-CH14).
- **Another host named as this computer.** The inbox labels an agent on another host "local"
  (seen in live run 7), and the read-error log lines of a panel at a location on another host
  carry the scope "This computer" (seen in the live run 6 log only; run 7's log was not kept).
- **A picked model that is the host's Default (open verification).** When the model picked in
  the New agent dialog is the one the host's Default stands for, the pane shows the Default entry;
  whether the start applied that model explicitly or left the harness on its own default is not
  verified (live run 7, TEST_PLAN.md "Cross-Host Scenarios" T-CH14). This is not known to be a
  defect.
- **Project-folder-only surfaces.** The Run panel runs only at the project folder, and the UI does
  not yet say where it runs (the requirement that it say so is open). The inbox coverage note, the harness status line, the ended
  agent body's Resume and the two-views notice read the project folder's presence only; a
  hand-off's new agent (a terminal selection quoted into a new session) starts in the project
  folder whichever host the terminal is on.
- **Project folder edits.** The edit of a project folder on a host over SSH keeps its typed
  address form (no completion or Browse), and no edit changes a project between this computer
  and a host over SSH (main refuses the kind change). A new project's first tab is always a
  terminal, and its folder check is a listing (no git branch).
- **A watch walk in the helper.** A panel location too broad to watch is held read-only in main
  ("Panels by Location"); the remote helper's own `watch.subscribe` still has no walk cap.
- **Startup reconnect of recorded hosts** runs for the project restored as active and on
  `projects:activate`, in the background; a project that is not shown keeps whatever presences
  it has until it is shown.
- Verification gaps per scenario: TEST_PLAN.md "Cross-Host Scenarios".

### Agent panes in the Cockpit mux topology

On the Cockpit mux backend of a local project an agent session can also have a daemon pane of kind
`agent` (no pty; key `agent:<agentId>`, host reference `<profileHash>/<agentId>`), in its own window or in
a terminal window's split. The daemon stores and recovers its placement (a crash restores window, layout
position, key and host reference; the first agent pane raises the catalog schema so an older daemon refuses
the home). Main's `MuxAgentPanes` places a started session (`agent:start`'s optional `place`, else a new
window that does not take the user's active window), reconciles on every connect (each live session of
this profile with no pane gets one in a new last window; idempotent), publishes `evt:agent-panes` with each
pane `live` or `ended`, closes app-first (session, then pane; an undestroyable pane is marked closed and
retried), keeps only resume facts for ended panes, and decides every destroy of an agent pane on a fresh
listing. The renderer places an agent's one body in the split only when that report lists it, offers
"Resume session" for an ended pane only when the app saw a turn (otherwise "Start a new session here"), and
rebases a mux terminal tab's saved key across a daemon restart that keeps its window id. The mux daemon is
resident across app quit and project disconnect; after an explicit shutdown that stopped it, a latch keeps
every on-demand open of every project of that daemon from starting it again until the next connect, and a
shutdown that stopped nothing leaves every project working. Daemon and main detail:
[docs/design/mux-agent-panes.md](design/mux-agent-panes.md); renderer detail:
[docs/design/unified-tabs.md](design/unified-tabs.md) ("Agent panes in the mux topology"); requirements MP1
to MP13: [docs/requirements/mux-agent-panes.md](requirements/mux-agent-panes.md).

## Observability and Recovery

Connection state (`disconnected`/`connecting`/`connected`/`reconnecting`/
`failed`), helper upload/launch progress, and per-project session status surface
in the rail and `StatusRegion` via `evtStatus`. Typed errors carry phase context
(`RemoteTransportError.phase`: auth/connect/timeout/identity/hostkey/unexpected;
`HelperLaunchError.phase`: manifest/detect/select/upload/launch/handshake) so
failures render inline rather than blanking the shell. Secrets and full key paths
are never logged. A remote session that ages out (idle reaper) sets a distinct
`ConnectionStatus.detail` cue so it is not mistaken for a network drop.

### App log: entries, persistence and crash capture

The central main-process logger ([electron/main/logger.ts](../electron/main/logger.ts))
holds a 5000-entry in-memory ring buffer, mirrors every entry to `console.*`, and
exposes a `subscribe()`/`getBuffer()` seam that the IPC layer forwards to the
Logs window (`evt:log`). Every entry has a time, a level (`error`, `warn`, `info`,
`debug`), a stable source (`connection`, `terminal`, `helper`, `agent`, `watch`,
`settings`, `renderer`, `app`) and a message, plus an optional event name, scope
(project id and label, remote host, the host's id and name, window with its kind and name,
session) and named fields; the shape is
[src/shared/logs.ts](../src/shared/logs.ts). A call that names only a free-form
context still works: its source is derived from that context. Entries the renderer
writes (`logDiagnostic`) go to main over `logs:append` and join the same stream
(source `renderer`, bounded, redacted and rate-limited per window; see
[ARCHITECTURE.md](ARCHITECTURE.md#logs-pipeline)). That buffer alone dies with the process,
and on a Dock/Finder launch (launchd's minimal environment) `console.*` output
goes to the macOS unified log and is effectively unrecoverable — so a
main-process crash historically left **no** usable trace. Three additions close
that gap without changing the logger core:

- **On-disk persistence.** `initLogFileSink()`
  ([electron/main/logFileSink.ts](../electron/main/logFileSink.ts)) registers as a
  logger subscriber and appends every entry as one JSON line to a rotating file
  under `app.getPath('logs')` (falling back to `userData/logs`). On init it flushes
  the current `getBuffer()` snapshot first so pre-init entries are captured, then
  streams live entries. It rotates at ~5 MB keeping the last 3 backups, and is
  best-effort throughout: any filesystem error is swallowed so a failing disk can
  never throw into a `logger.*` call. It introduces no new log source — it writes
  `LogEntry.message` verbatim, so the "never log raw terminal pane output" rule is
  preserved upstream. Wired once in `whenReady`, right after `bootstrapPath()`.
  The structured fields are **additive JSON keys** (`source`, `event`, `scope`,
  `fields`, and the `debug` level): every key an older build reads (`ts`, `level`,
  `message`, `context`) keeps its meaning, so an older build still reads a newer
  file, and this build reads an older file by deriving the source from `context`
  and reading an unknown level as `info` (`parseLogLine`). "Load earlier entries"
  in the Logs window reads the files back, newest first, up to 20,000 entries and
  16 MiB per file ([electron/main/logFiles.ts](../electron/main/logFiles.ts)).
- **Native crash capture.** `crashReporter.start({ uploadToServer: false,
compress: true })` runs at main module load (before `app.whenReady`) so a native
  fault — e.g. a V8/cppgc fatal abort (`EXC_BREAKPOINT` / `brk 0`) that no JS
  handler can catch — is written as a minidump under `app.getPath('crashDumps')`.
  Dumps stay local (never uploaded); the resolved dump directory is logged once at
  startup so the next crash is findable.
- **Process-death and power breadcrumbs.** `uncaughtException`,
  `unhandledRejection`, `app` `child-process-gone` (GPU/utility/pty/network-service
  deaths), both `webContents` `render-process-gone` handlers, and `powerMonitor`
  suspend/resume all route through `logger.*` (in addition to `console.*` for dev),
  so they land in the persisted file instead of the invisible unified log. The
  suspend/resume markers exist to correlate a future crash timeline against the
  sleep/wake mux reattach path. `uncaughtException` still cannot catch a
  native `brk 0` — that is what `crashReporter` covers.

## Implementation Phases

History: the foundation was delivered in nine sequenced phases, each with a
runnable checkpoint; later additions are listed after them:

1. **Foundations** — scaffold cleanup, Tailwind + tokens, UI primitives,
   Dockview theme, app shell + project rail, SQLite project model. Checkpoint:
   styled empty shell boots.
2. **Provider seam + Local** — `WorkspaceProvider` interface, `SessionManager`,
   `LocalProvider` (git/fs/beads reads + watch), renderer provider client.
3. **Terminal surface** — xterm.js panel, PTY host, IPC streaming, resize (the PTY host was later
   replaced by the Cockpit mux daemon, entry 16).
   Checkpoint (after phases 2–3): working local terminal + project.
4. **Review surfaces re-home** — beads workgraph, changes list, content viewer
   modes, notes/since-seen on the provider seam.
5. **Layout** — presets, flip, per-project persistence/restore, responsiveness.
   Checkpoint (after phases 4–5): full local cockpit.
6. **Remote helper** — Go static binary, JSON-RPC protocol codec, commands,
   watch push, build/package + dist manifest.
7. **RemoteProvider** — ssh2 transport, SFTP helper upload/launch, RPC client,
   terminal attach/reattach, reconnect/backoff scaffolding.
8. **Observability/recovery** — connection/session states, error surfaces, safe
   restart/re-upload. Checkpoint (after phases 6–8): remote cockpit.
9. **Validation** — see [docs/TEST_PLAN.md](TEST_PLAN.md).
10. **Workbench increments** (post-foundation) — top project tab strip with
    drag order + `Cmd/Ctrl+number` switching and persisted `sort_order`; a
    Sessions dialog; namespaced terminal and run sessions; and a per-project Run
    panel (saved `run_command`) as the third left-column split. Each is a small
    self-contained increment on the established seam.
11. **Alternative terminal backends** (later removed, entry 16) — two further terminal
    backends selectable by a setting, each with its own IPC slice and renderer state.
12. **Layered watch subsystem** — single-source watch policy (`src/shared/watch/policy.ts`),
    refactored `LocalWatchManager` (policy-driven), the remote provider sending
    `WatchSpec` over `watch.subscribe` RPC, Go helper updated to consume received spec
    instead of hardcoding exclusions, main-side ingest pipeline
    (`electron/main/watch/ingest.ts`), renderer dispatch hub (`src/renderer/watch/hub.ts`),
    `showAllChanges` setting, and Changes surface filter. Closes the remote
    auto-refresh gap (FR-8 transport parity).
13. **Terminal callback socket** (additive) — delivered in sequenced increments, each with a
    runnable checkpoint: the shared wire codec, the identity model, socket paths and the
    `CallbackBroker` with its local listener and the startup environment scrub; environment
    injection on every terminal-creation path (mux operands); the remote helper's listener,
    reader/worker split, `callback`/`callback.reply` and the multi-call `cockpit` CLI with its
    local and remote links; the renderer event and the no-focus reveal; and an integrated
    acceptance suite against the built app (mux panes, a split, a new window, a relaunch with
    the daemon alive). The per-increment checks are in
    [docs/test/terminal-callback-socket.md](test/terminal-callback-socket.md).
14. **Unified terminal and agent tabs** — delivered in sequenced increments: the per-project
    terminal stores and the `TerminalTabsSource` adapters; the tab model, strip composition and
    `TerminalWorkspace` with keep-mounted bodies (retiring the Agents panel with a layout
    migration); main-side consent with in-tab disclosure; the main-published attention feed,
    status-bar count, jump chord and OS notification; drafts and the two hand-offs; launch
    directories and tooltip context; the two-views toggle with harness terminal windows; and an
    integrated live run of the built app against stubs. Scenarios, evidence
    and gaps are in [docs/test/unified-tabs.md](test/unified-tabs.md).
15. **Attention inbox**
    ([docs/design/ui-host-project-model.md](design/ui-host-project-model.md))
    — main's attention ledger and `attention:*` IPC; the renderer's inbox store, top-bar button and
    popover, dock panel, project-tab marks, status-bar count and jump announcement; the jump chord
    continued across projects; Cmd/Ctrl+Shift+A. Tests T21 to T24 and T27 (unit and component).
16. **Cockpit mux the only terminal backend** — the alternative backends, their IPC slices,
    renderer state, settings rows, backend switch and the `node-pty` dependency removed; every
    profile resolves to Cockpit mux with no migration (see "Terminal backend default"); an
    isolated run is marked by `AC_ISOLATED_RUN` with a private mux home
    ([electron/main/isolatedRun.ts](../electron/main/isolatedRun.ts)); Windows special cases
    removed.

## Directory Structure

```
electron/main/
  providers/
    types.ts              # main-side provider type re-exports
    registry.ts           # ProviderRegistry.create({projectId, spec})
    sessionManager.ts     # background-live sessions, single activeId, per-session watch + local callback socket + activity tracker, local soft-disconnect
    sessionReaper.ts      # remote-only idle aging-out (first periodic main timer)
    local/                # index, reads (simple-git/fs/beads), watch (native recursive on macOS, chokidar on Linux), mux (LocalMuxLauncher: this computer's daemon), muxHarnessWindows (the daemon's harness windows, read for the earlier-session gate)
    remote/               # transport (Ssh2Transport — only ssh2 importer), transportTypes/transportFactory (RemoteTransport seam), hostLink + sharedTransport (shared SSH connections per host), hostConnection (one per host: link state, helper, dev-env ensure, callback demux and bind, mux bridge), hostMux (the host's one mux bridge and each project's view of it), projectStatus (a project's status as a projection of its host's), helper (SFTP launch), rpcClient (helper RPC client with event registry; frame codec in src/shared/wire), mux (RemoteMuxLauncher: provision and start the host's daemon), muxTerminal (RemoteMuxTerminalManager, local and remote; mux env operands), index (RemoteProvider: host use, own channels, bind-derived callback environment)
  agent/                  # native agent sessions: manager (host attach + attention publish), ipc, consent (per-directory approval, realpath, settings:set strip), notify (OS notification), attentionLedger + attentionIpc (the attention inbox), host launcher/process
  ipc/harnessTerminal.ts  # consent-gated harness terminal windows (guardHarnessSpec, resumeHarnessGuarded)
  callback/               # terminal callback socket (terminal -> app): CallbackBroker, per-project listener, socket paths, path classification, startup env scrub, injection support (local/remote environment sources, safe resolver), remoteBridge (helper `callback` events -> the broker's decision function -> `callback.reply`), cliLink (the local `cockpit` CLI link under userData), rendererForward (classified opens -> `evt:callback-open`, main window only)
  ipc/index.ts            # typed provider IPC bridge + event forwarding (every call names its project, scope or location)
  watch/
    ingest.ts             # per-project ingest pipeline: normalize → classify → debounce → CanonicalWatchEvent
  store/                  # sqlite, migrations, projects, notes, folders (recent folders per host, a terminal's folder)
  windows/                # windows:create (createWindow: checks and attaches; createTerminal: main creates the terminal and answers with it), terminalRecords (records off the home, a terminal's folder), folderList (folders:list), folderCheck (folders:check), hostFolders (the folder reads of a host: this computer by fs, another host by its helper), moves and project lifecycle
remote-helper/            # Go static helper: protocol, commands, folders (folderList, folderCheck: bounded folder names and the folder check), watch, main (reader/worker), callback_* (callback wire/protocol/path/listener/service), cockpit_cli + cockpit_link (the multi-call `cockpit` CLI), agent_* (agent brokers: spec, broker, ring, the Codex and agy (`agent_acp.go`, ACP) protocol proxies, list/collect), build
src/renderer/
  shell/                  # AppShell, ProjectTabs (the one top bar and the project tab list; projectTabsFit), LayoutMenu, StatusRegion (+ problemsStore), Welcome (+ welcomeStore: first run and setup check), addProject
  ui/                     # owned primitives over Radix
  workspace/              # Dockview host, presets, panels, theme; panelFocus (keyboard-focus seam), panelReveal (show a panel without focus), callbackOpen (`evt:callback-open` handler), layoutMigration; unified tabs: TerminalWorkspace, UnifiedTabStrip, useUnifiedStrip, workspaceTabsStore, terminalTabsSource, terminalTabLabelsStore, tabShortcuts, attentionJump, handoff, terminalInput, HandoffChoosers, twoViews, harnessTabsStore
  agent/                  # native agent pane, harnessStore (agent tabs incl. pending), pendingAgent, ConsentDisclosure, attentionStore, attentionNotifier, inboxStore (main's inbox snapshots), draftStore, AgentLauncher (the New agent dialog)
  folders/                # HostFolderControl (the shared Host and Folder controls, useFolderCheck), folderPath (completion path arithmetic)
  attention/              # the attention inbox: AttentionButton (top bar + popover), InboxList, AttentionPanel (dock panel), inboxOpenStore, useInboxShortcut, attentionVisibility (visible agent tab -> main), requestFocus, jumpCueStore, inboxNames
  terminal/               # the Cockpit mux terminal: TerminalPanel, XtermView, terminalRegistry, terminalsStore, muxTopologyStore, muxKeyboard, terminalEpochStore; paneRenderer/ (PaneRenderer, xterm and wterm adapters, osc52, oscLinkHandler)
  run/                    # RunPanel (per-project run command; its own mux tty, key `run`)
  sessions/               # SessionsDialog (mux sessions of every project, orphan agent panes)
  beads/ changes/ content/ notes/ explorer/   # read-only feature panels
  watch/
    hub.ts                # renderer dispatch hub: routes CanonicalWatchEvent by WatchCategory interest
  providerClient/         # cockpit proxy + zustand stores
src/shared/
  providers/types.ts      # WorkspaceProvider (the seam)
  ipc/                    # channels + api (typed IPC contract)
  terminal/scrollback.ts  # TERMINAL_SCROLLBACK, the daemon policy's max_lines
  agent/                  # attention.ts (AgentAttention, attentionOf, isBusy), inbox.ts (InboxItem, InboxSnapshot, sections and ages), host protocol, terminalCommand (validated harness terminal spec)
  wire/frame.ts           # length-prefixed JSON framing shared by the helper RPC stream and the callback socket
  callback/               # callback socket protocol: envelope, limits, validation, pane identity, wire fixtures for the Go mirror; env.ts (injected variables, mux operands)
  watch/
    policy.ts             # SINGLE SOURCE: WatchCategory, classifyWatchPath, deriveWatchSpec, isHiddenFromChanges, WATCH_DEBOUNCE_MS
```

## Linked Documents

- [Native agent launch profiles](design/agent-launch-profiles.md) — selection, home provisioning, and sign-in.

- [docs/REQUIREMENTS.md](REQUIREMENTS.md) — objective, scope, FR/NFR,
  acceptance criteria.
- [docs/ARCHITECTURE.md](ARCHITECTURE.md) — cross-cutting boundaries, runtime
  topology, ownership.
- [docs/TEST_PLAN.md](TEST_PLAN.md) — test strategy, scope, and known runner
  constraint.
- [docs/design/ui-rendered-markdown-diff.md](design/ui-rendered-markdown-diff.md) —
  rendered-view per-item diff-highlighting design breakout.
- [docs/design/ui-design-language.md](design/ui-design-language.md) — UI
  design-language record (color roles, component patterns).
- [docs/design/terminal-callback-socket.md](design/terminal-callback-socket.md) — terminal
  callback socket and `cockpit open` implementation design breakout.
- [docs/design/unified-tabs.md](design/unified-tabs.md) — unified terminal and agent tabs
  implementation design breakout.
- [docs/design/agent-pane-controls.md](design/agent-pane-controls.md) — agent pane controls and
  harness capability rules design breakout.
- [docs/design/agent-harness-inventory.md](design/agent-harness-inventory.md) — per-harness
  feature, command and protocol inventory design breakout.
- [docs/design/mux-agent-panes.md](design/mux-agent-panes.md) — agent panes in the Cockpit mux
  topology (daemon, main, and the mux daemon's explicit-shutdown latch) design breakout.
- [docs/design/ui-subagents-area.md](design/ui-subagents-area.md) — subagents area in the agent
  pane (UI design and what is built) design breakout.
- [docs/design/ui-mixed-windows-and-vendor-panes.md](design/ui-mixed-windows-and-vendor-panes.md) —
  vendor terminal UI sessions created like native ones (the New agent dialog's "Open in terminal", on
  any host), resuming them, the native Grok pane and honest approvals; its mixed-window model is
  deferred: a proposed UI design, not built.
- [docs/design/ui-pane-keybindings.md](design/ui-pane-keybindings.md) — command-line keys in the
  agent pane's message box: a proposed UI design, not built.
- [docs/design/ui-host-project-model.md](design/ui-host-project-model.md) — hosts, projects as
  groups of windows and the attention inbox: a UI design breakout, implemented except the parts
  its Summary lists as not built (the first-run screen after the upgrade and the other items it names).
- [docs/design/ui-ux-revamp.md](design/ui-ux-revamp.md) — UX and styling revamp of every
  screen, Preferences and Logs redesigns, and colour schemes: a UI design breakout,
  implemented (its Phased Packages list what each package left out).
- [docs/design/ui-global-area.md](design/ui-global-area.md) — decided: the project area and the All projects area in the window body (the area with its Attention and Hosts panels built).
- [docs/beads-authoring-rules.md](beads-authoring-rules.md) — guidance for agents that create,
  claim, defer or close `br` issues so their state renders correctly in the workgraph.
- [docs/diagram-authoring-rules.md](diagram-authoring-rules.md) — guidance for agents that emit
  Mermaid diagrams the app renders.
- [docs/reference/README.md](reference/README.md) — durable research records,
  including the Ghostty-WASM custom WebGL renderer viability assessment.
