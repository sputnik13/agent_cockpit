# agent_cockpit — Critical Learnings

Repo-specific lessons agents must apply without rediscovering. Keep entries
short, actionable, and rooted in concrete code paths. Add an entry only when a
non-obvious bug class was found that future changes could re-introduce.

## Normal development preserves the historical development profile

**Invariant:** `npm run dev` is the normal development launch and must use the
historical persistent Electron `userData` profile derived from the package name
`agent-cockpit`, plus the default persistent tmux/mux resources. This
intentionally differs from the packaged app's `Agent Cockpit` profile because
existing development projects are stored under the historical name. Do not
pass a temporary `--user-data-dir` or redirect profile/session storage in the
default dev command. Do not migrate, replace, or delete either profile without
explicit authorization.

Development and test launches that need isolation must use an explicit
isolated command or option, with a temporary profile, tmux socket, and mux home
owned only by that invocation. Process cleanup must be scoped to processes and
temporary resources created by that isolated run; never remove or replace an
existing user profile, `store.db`, settings file, or persistent session data
during normal development startup or shutdown.

## GUI launches need an explicit PATH bootstrap (tmux/br by bare name)

**Invariant:** main spawns `tmux` (`providers/local/terminal.ts`, `tmuxControl.ts`, `tmuxServer.ts`,
`electron/main/sessions.ts`) and `br` (`beads/runner.ts::runBr`) by bare name; a Dock/Finder/Spotlight
launch has launchd's minimal `PATH` (no Homebrew, no `~/.local/bin`), so both fail ENOENT while a
terminal launch works. `bootstrapPath()` (`electron/main/pathBootstrap.ts`) MUST stay the first step in
`app.whenReady`, before any spawn: login-shell `PATH` (`$SHELL -ilc`, marker-delimited), plus
`staticPathDirs()`, deduped in order; no-op on win32; `runBr` ENOENT appends the effective PATH via
`resolveBin('br')`. Do not move it after IPC/session wiring or spawn tools at module top level.
**Regression check:** a packaged app launched from the Dock on a host with tmux/br only in
Homebrew/`~/.local/bin` opens a terminal and loads task-detail comments. Design: docs/ARCHITECTURE.md
"Configuration and Environment Contracts".

## Dev-environment memory cap (systemd-scope) two-knob invariant

**Invariant:** The remote dev-env `systemd-scope` cap (`SystemdScopeLauncher` /
`systemdScopeWrap` in `electron/main/providers/remote/envLauncher.ts`) starts the
shared cockpit tmux server inside `systemd-run --user --scope … -p MemoryMax=NM`
with BOTH of these, or the cap silently fails to do its job:

- **`env -u DBUS_SESSION_BUS_ADDRESS -u XDG_RUNTIME_DIR`** on the tmux server. A
  systemd-built tmux (e.g. 3.6a on Arch) moves every new pane into its OWN scope
  `tmux-spawn-<uuid>.scope`, which is a sibling of the cap and **uncapped** — so the
  cap ends up holding only the idle server (`Tasks: 1`) and the actual dev work
  escapes. Denying the SERVER the systemd user bus disables that pane-scope spawning,
  so panes inherit the server's cgroup (the cap). The `-CC new-session` opener client
  may keep its bus — only the server gates scope creation. (`-L` sockets live in
  `/tmp/tmux-<uid>`, not `XDG_RUNTIME_DIR`, so unsetting it doesn't move the socket.)
- **`-p OOMPolicy=continue`**. Default scope OOMPolicy makes systemd mark the scope
  `failed` on a cgroup OOM and tear down the WHOLE server (every session/pane on the
  host dies). `continue` lets the kernel OOM-kill only the offending process(es)
  (`MemoryOOMGroup` defaults to no → per-process) and keeps the server + other panes
  alive.

**One scope, active backend as payload:** the cap covers whichever
backend `terminalBackend` selects — the tmux server (above) for `control-mode`/`session-per-tab`,
or the cockpit-mux daemon for `cockpit-mux` (`EnvLauncher.wrapDaemonStart`, used by
`RemoteMuxLauncher.ensureDaemon`) — in the SAME `cockpit-devenv` scope with ONE `MemoryMax`.
Never run both payloads / two scopes; under mux do NOT start a tmux server. The daemon wrap keeps
`OOMPolicy=continue` but deliberately omits the `env -u …` bus denial (the daemon spawns panes
itself; denying the bus only strips pane env). **A backend change kills the other backend** on
that host (`hostBackend.ts` probe/plan/kill; ends every project's panes), gated by the
`confirmBackendSwitch` dialog: declined ⇒ `backend-switch-declined`, connect fails, nothing killed.
Same-backend uncapped leftovers are logged, never killed. Do not drop the confirm or make the
kill silent.

**Changed limits reach a running scope:** `ensure()` runs `systemctl --user set-property --runtime cockpit-devenv.scope MemoryMax=… TasksMax=…` when the scope is already active (best-effort, WARN on failure, nothing restarted). A server running OUTSIDE the scope stays uncapped until restarted.

**Granularity:** the cap is **per-host** (the `-L agent-cockpit` socket is one server
per host, one session per project), so the default cap (32 GB, or 50% of host RAM if smaller; `TasksMax` 4096) is a shared ceiling across all projects
on the host, not per-project. True per-project caps need a per-project socket (deferred).

**Regression check:** on a lingering-enabled Linux host, after a fresh connect,
`cat /proc/<pane_pid>/cgroup` for a control-mode pane MUST contain
`cockpit-devenv.scope` (not `tmux-spawn-*`); a memory bomb in a pane must OOM-kill only
that process (`memory.events` `oom_kill>0`, `oom_group_kill=0`) with the scope staying
`active` and other panes alive. The cap only binds a FRESHLY-created server —
`tmux -L agent-cockpit kill-server` to re-cap a running one.

## Settings writes merge into a fresh read; one process per profile; a backend switch closes remote tmux control

**Invariant:** `ConfigStore.save` (`electron/main/config.ts`) sets ONLY the patch's keys on a FRESH read of
`config.json` (shallow, then normalized; atomic per-write temp + rename), never the process's cached copy; `loadSettings` re-reads the file
when its inode/size/mtime changed. The terminal backend in force changes only through the app's switch or a restart
(another writer's backend is logged, not applied). An unparseable file is copied to `config.json.unreadable-*.bak`
before a save replaces it. `claimSingleInstance` (`electron/main/singleInstance.ts`) takes Electron's per-userData
lock at module load; a later launch on the profile focuses the first and quits, starting nothing; a lock holder whose
startup throws releases the lock and quits (`abandonStartup`). A `settings:set`
that leaves tmux control mode runs `applyTerminalBackendChange` before replying: every control manager and its
forwarder is closed and evicted (per project, a throw logged, never failing the save), and on a switch to Cockpit mux
each live remote project's own control session is `kill-session`ed. The renderer's switch resets EVERY project's
control-session lifecycle including its channel epoch (`teardownAllControlSessions`): main's next manager counts
attaches from 1 again, so a kept epoch reads its first attach as "caught up" and the session never initializes.
Under Cockpit mux, `tmux:control-open` refuses (before AND after the callback-bind wait) and the remote manager's
`canAttach` stops any open or scheduled reattach before the opener (`start-server` + `new-session -A`) runs.

**Why:** a second app process on the same profile (another worktree's `npm run dev`) held the pre-switch settings and
wrote them all back on an unrelated save, so the backend "kept switching back to tmux"; and a remote control manager
left open under Cockpit mux reattached after a link drop and recreated the tmux server and session on the host.

**Do NOT** write the whole cached object back, make the lock conditional for the normal dev profile, kill a whole
host's backend outside the per-host `confirmBackendSwitch` (session-level kill of the project's own control session
only), or let `switchTerminalRenderer` acquire a control session under another backend. Older builds take no lock and
still write whole objects: they remain a hazard on a shared profile.

**Regression check:** `config.test.ts` (two ConfigStores over one file), `singleInstance.test.ts`,
`controlBackendSwitch.test.ts`, `controlManagerWiring.test.ts` "tmux control mode under the Cockpit mux backend",
`terminalBackendChange.test.ts`, `envLauncher.test.ts` "tmux left running under Cockpit mux",
`backendSwitch.test.ts`, `backendSwitchRoundTrip.test.ts` (control mode -> other -> control mode re-initializes)
(each mutation-verified). Design: docs/ARCHITECTURE.md "Settings persistence", "Single
instance per profile", "Terminal backend switch"; persisted-data rule: docs/DESIGN.md "Terminal backend default".

## beads_rust status model (ready vs not-ready; close, never free-text)

**Invariant:** `br ready` (what agents pick up) is **`open` AND unblocked AND
not-deferred** — *only* `open` is ever ready. `br`'s `Status` is the eight-value
enum `open | in_progress | blocked | deferred | draft | closed | tombstone |
pinned` `anyOf`'d with a bare string, so **any free-text status validates**
(`br update --status done` succeeds). `--status` refuses only `closed`/`tombstone`.

**Rules:** claim with `br update --claim` (→ `in_progress`); **finish ONLY with
`br close`** (→ `closed`) — the one state that is both never-ready and truly
terminal, and the only one that unblocks dependents and feeds `br changelog`;
snooze with `br defer`/`undefer`; leave `blocked` to dependency edges (it is
derived). **NEVER** `br update --status <free-text>` (`done`/`completed`/…): the
bead is then neither `open` (never shows ready — looks abandoned) nor `closed` (so
it keeps blocking dependents and is dropped from changelogs) — a limbo state.

**Cockpit rendering (aligned to the set):** `deriveState` in
`src/renderer/beads/graphSelectors.ts` maps `closed`/`tombstone` → `done`
(terminal); stored `blocked` → red; `deferred` → Deferred; `draft` → Draft;
`in_progress` → its state; **only `status === 'open'` → Ready** (when unblocked).
Everything else — `pinned` and any free-text value (`done`/`completed`/…) →
`unknown` ("Other status", warn): never Ready, never hidden, so the bad status is
visible and gets corrected (it still blocks dependents in `br`). Do NOT reintroduce
the old `unknown → ready` fallback. Full model + transitions:
[docs/DESIGN.md](docs/DESIGN.md) "Bead lifecycle states & transitions".

## beads_rust dependency direction (workgraph)

**Invariant:** A normalized `BeadsDep { from = issue_id, to = depends_on_id }`
means *`from` depends on `to`* (beads_rust stores `br dep add <issue>
<depends-on>` as `(issue_id, depends_on_id)`). So for a `blocks` edge **`to`
blocks `from`** — `from` is the blocked/dependent node. `parent-child` edges are
`{from = child, to = parent}` (structural hierarchy only).

**Why this matters:** the renderer once read this inverted (treating `from` as
the blocker of `to`), which marked the *wrong* side blocked. Verify against
`br blocked`: it reports the `from` (issue_id) as blocked by its `to`
(depends_on_id). The single source for all derivation is
`src/renderer/beads/graphSelectors.ts` (`hasOpenBlockers`, `edgesFor`,
`deriveState`, `childrenOf`); `graphLayout.ts` and every view consume it. Do not
reintroduce a per-view direction guess.

**State model:** `deriveState` is the one place mapping `(status, edges)` to a
render state. Three distinct kinds of "blocked": `blocked` = stored
`status === 'blocked'` (red, urgent, top), `dep_blocked` = open `blocks` dep
(yellow, informational), `child_blocked` = epic with open children (yellow,
app-derived — beads_rust does NOT auto-block epics). Only the explicit flag is
red. `isTerminal` = closed/tombstone/deleted.

**Regression check:** the open epic with a `blocks` dependency to open work must
render yellow `dep_blocked` (not red), matching `br blocked`; an issue whose
stored status is `blocked` renders red and sorts to the top of the List.

## Workgraph refresh keeps the view MOUNTED (cold-load spinner only)

**Invariant:** A workgraph refresh — a bead action from Task Detail
(`beadsClose`/`beadsReopen`/`beadsCreate` → `load()`), or a `.beads` watch event
routed through `panelDataSync` → `load()` — must update the data **in place**
without unmounting the rendered view. `BeadsPanel`'s `renderBody` shows the
full-panel `<Spinner/>` **only on a cold load** (`loading && graph == null`); when
a graph is already present it keeps rendering the current view (Tree/Graph/Flat/
Columns) through the `loading:true → false` flip.

**Why:** `beadsStore.load()` sets `loading: true` at the **start of every**
(re)load. `TreeView`'s per-row collapse is local `useState(false)` keyed by
`issue.id`; a plain re-render with a replaced `graph` object **preserves** it
(stable keys → React reconciles, never remounts). But swapping the whole body to a
spinner **unmounts** the view, so the remount after `loading:false` **re-expands
every collapsed node** (and drops scroll/selection) — and flashes a reload on
every action. Showing the spinner only when there is no graph yet keeps the
mounted instances alive across a refresh. Do NOT restore the unconditional
`if (loading)` spinner. (Persisting collapse across project/view switches — which
*do* legitimately remount — is a separate, not-yet-done concern.)

**Regression check:** in Tree view, collapse a parent, then act on a bead (or let
a `.beads` watch reload fire): the parent stays collapsed and no spinner flashes;
the initial cold load still shows the spinner. Covered by the deferred-read test
in `beads.test.tsx` ("preserves tree collapse across a reload").

## tmux control mode (`-CC`) byte handling

**Invariant:** the whole `-CC` pipeline, node-pty or SSH channel to the renderer xterm, carries RAW
BYTES; no layer UTF-8-decodes it. tmux's `%output` escapes only bytes `< 0x20` and backslash, so every
non-ASCII glyph's UTF-8 bytes arrive verbatim; a UTF-8 decode followed by `charCodeAt(i) & 0xff`
truncates them and garbles every rich TUI. Keep: local node-pty `encoding: null`
(`providers/local/tmuxControl.ts`); remote channels deliver `Uint8Array` (`RemoteTransport` contract);
only the parser's `Uint8Array` path (`latin1Decode`, 1:1) is used for production data;
`codec.ts::decodeOutput` assumes that latin1 mapping; `controlPaneRegistry.ts` writes `Uint8Array` to
`term.write` (any `TextDecoder` must be stateful `{stream:true}` AND per pane). The **capture-pane
seed** re-encodes the parser's latin1-mapped reply string to bytes (`charCodeAt(i) & 0xff`) before
`term.write`, or C1 bytes break xterm's VT parser (`xterm.js: Parsing error: [object Object]`). Any new
transport feeds `parser.feed(Uint8Array)`. **Regression check:** run `vim`/`htop`/`claude` in a
control-mode pane: no garbled glyphs, and no "Parsing error" on a fresh terminal's seed.

## Control-mode input is chunked by SIZE only, all `send-keys -H` (never split escape sequences)

**Invariant:** tmux/PTY silently drop an over-long control-command line (`MAX_CANON` ≈ 4096), so the
manager's `input()` (local and remote, the one seam for keys, paste and the mouse-wheel sequence) sends
`buildSendKeysCommands(paneId, input)` (`src/shared/tmux/commands.ts`): every byte as `send-keys -H`,
chunked only for size (`chunkBytesForSendKeys`, `MAX_SEND_KEYS_CHUNK_BYTES = 256` in `codec.ts`, never
splitting a UTF-8 codepoint), awaited in order. The renderer (`tmuxStore.sendInput`) hex-encodes once
and makes one `input()` call; never move chunking back to the renderer. **Do NOT split by byte class**
(`-l` printable, `-H` controls): over SSH the gap between commands exceeds the app's escape timeout, so
mouse reports, arrow keys and paste markers arrive as a lone ESC plus text (a real remote-only
regression). **Do NOT add bracketed-paste markers**: xterm.js wraps a paste only when the app enabled
DECSET 2004; adding our own double-wraps or leaks `200~`. A large atomic paste would use
`paste-buffer`. **Regression check:** a multi-KB paste arrives whole on local and remote; no literal
`00~`/`200~` in `zsh`/`vim`; a keystroke is one `send-keys`. Design (with the iTerm2 precedents):
docs/ARCHITECTURE.md "tmux control-mode wire rules (invariant)".

## Every IPC call names its project, scope or location; one on-screen tmux form is the only ambient read

**Invariant:** every provider read (git, files, diff bundles, worktrees, beads), beads write,
Download, terminal call, mux topology listing and tmux control call (`open`, `close`, `command`,
`input`, `resize`, `capture-pane`) names what it acts on: a project id, a terminal scope id, or a
location `{hostId, root}` (`ReadAddress` in `src/shared/ipc/channels.ts`; the `projectId`
parameters in `src/shared/ipc/api.ts` are required). Main resolves that to exactly one live object
(`providerFor`, `terminalProviderFor`, `readsFor`, `activeControl` in `electron/main/ipc/index.ts`,
all taking a required id) or refuses: no address is `AddressRequiredError` (`kind:
'address-required'`, `electron/main/ipc/addressing.ts`), a gone session `SessionGoneError`. The
ONLY ambient read is `tmuxControl.commandOnScreen(args)` (`{ args, onScreen: true }`, served by
`onScreenControl()` → `activeProvider()`), for a single-shot user action on the terminal on screen:
the `+` button, ⌘T, a split, pane/window navigation, a pane click, a separator drag, zoom, Kill pane and the panel's other pane and window commands (`ON_SCREEN` is passed only
by `ControlTerminalPanel` for the `+` button and ⌘T; the effect-driven last-tab respawn and the Run
panel's reset name their project). A request that names a project wins over the marker. Nothing
reachable from `acquireControlSession`/`ensureWindows`/`syncFromTmux`/`restoreActiveWindow`/
`hardRecoverTab`/the pane registry's `acquire()` may use `commandOnScreen` or `ON_SCREEN`. ESLint bans the name `activeProvider` outside `ipc/index.ts`. The agent consent
calls' optional project means "this computer", not the active project.

**Why:** a project-scoped sequence (`acquireControlSession`/`ensureWindows`/`syncFromTmux`/
`restoreActiveWindow`/`hardRecoverTab`, the pane registry's `acquire()` capture-pane seed, a backend
switch listing terminals) spans several IPC round trips; resolved ambiently, a later call runs
against whichever project became active on MAIN meanwhile (main's `activeId`, not the renderer's
`tmuxStore.activeProjectId`), so `kill-window`/`rename-window` hit another project's session and a
capture-pane paints another project's bytes into this pane (pane/window ids are only unique per tmux
server, so across servers a misrouted call SUCCEEDS on the wrong pane). A read that paints its result
somewhere is as dangerous as a write. This was the cause of "switching projects doesn't restore the
last-active tab"; `open` and then `capturePane`/`input`/`resize`/`close` each had to be fixed after
`command` alone was.

**Do NOT** add an optional project back to any of these calls, add a second ambient form, or "fix"
a misroute by detecting it after the fact (`TmuxCommandReply.projectId` is a diagnostic echo; a
destructive command that ran on the wrong session cannot be undone). `isActiveProject()` is a cheap
early bail, not load-bearing. A new IPC channel takes an explicit address from the start; a new
single-shot on-screen action uses `commandOnScreen` and is added to the static test's list.

**Regression check:** `env -u TMUX -u TMUX_PANE npx vitest run electron/main/ipc/addressing.test.ts
electron/main/ipc/addressing.static.test.ts electron/main/ipc/controlManagerWiring.test.ts` (every
unaddressed channel refused with the active project never read; the lint rule through the real
config; one `activeProvider()` caller; no optional project in the contract; only the listed files
call `commandOnScreen`; `commandAt` and `tmuxStore` are its only users in those modules; every
`tests/e2e` and `scripts` caller passes its project; only the listed main modules read the active
project) and the "no project-scoped sequence uses the on-screen seam" block of `controlSession.test.ts` and the "explicit projectId addressing" blocks
of `controlSession.test.ts` and `controlPaneRegistry.test.ts` (each mutation-verified). In the app:
with 2+ projects across local and remote, each with 2+ tabs, switch rapidly (and create a window
just before switching): the restored tab and its content are always that project's own. Design:
docs/ARCHITECTURE.md "Explicit addressing at the IPC boundary".

**Known residual (rendering, not addressing):** `ControlTerminalPanel.tsx` pairs `useProjectsStore`'s
`activeId` with `selectActiveView`'s `tmuxStore.activeProjectId` layout; see "ControlTerminalPanel's
project-switch corrections run in `useLayoutEffect`" below.

## tmux control-mode NOTIFICATIONS are broadcast to every client on the server, not just the session they concern

**Not the same as explicit addressing (above): that is the COMMAND direction, this the
NOTIFICATION direction.** tmux broadcasts session-scoped structural notifications to every `-CC`
client on the server, and all local projects share one server (`-L agent-cockpit`; same-host remote
projects one per-host socket). Main tags a notification with the channel it ARRIVED on, not whose
session it reports, so `reduce()` in `src/renderer/tmux/tmuxStore.ts` must reject foreign ones:
`%unlinked-window-add` is a no-op in its own `case` (never merged with `window-add`);
`%session-window-changed` is rejected when the known `sessionId` differs; `%window-pane-changed`
(no session id on the wire) is rejected unless its window is already in state. A re-init with no
fresh attach must re-learn `sessionId`: `restoreActiveWindow` queries `'#{session_id} #{window_id}'`
and folds a synthetic `session-changed` that never clobbers `sessionName`. A notification is not safe
because it "only reads"; probe any newly modelled type against a real tmux (node-pty + throwaway `-L`
socket) first. This, not addressing, was the root cause of "wrong tab after switching projects".
**Regression check:** `tmuxStore.test.ts` "cross-session broadcast rejection" and the
`restoreActiveWindow` sessionId re-learn tests in `controlSession.test.ts` (each guard
mutation-verified); live with two LOCAL projects: create a window in one, switch away and back, the
other's last-active tab is unchanged. Full list of probed notifications: docs/ARCHITECTURE.md "tmux
control-mode notifications are server-wide (invariant)".

## ControlTerminalPanel's project-switch corrections run in `useLayoutEffect`, not `useEffect`

**Invariant:** `ControlTerminalPanel.tsx` pairs `useProjectsStore`'s `activeId` with the layout of
`selectActiveView` (keyed on `tmuxStore.activeProjectId`), and its `selectedWindow`/`activePaneId`
state is not per project. The two correcting effects (the acquire effect's `setActiveProject` and the
window/pane selection mirror) MUST be `useLayoutEffect`, or the mismatched frame (new project, old tab
bar) is painted: a flicker on every switch. Do NOT replace them with a cross-store
`useProjectsStore.subscribe` (subscriber order across stores is no contract), and do not convert the
file's OTHER effects for consistency (they do not gate the same render). **Regression check:** jsdom
cannot see this (`act()` flushes both kinds); live only: switch rapidly between projects with
different tab layouts, no flash of the wrong tab bar.

## Connection state has ONE authoritative owner (main); sessions are background-live

**Invariant:** connection state is owned by the main-process `ConnectionMachine`
(`electron/main/providers/connectionMachine.ts`, guarded transitions), the single source of
`ConnectionStatus`, forwarded on `evt:status` (deprecated: kept until `sessionStore` is keyed by host
and scope; no new consumer; an attachment's status goes on `evt:scope-status`). The status
indicator, control session and Changes/Explorer/Workgraph panels are pure derivations of it, keyed
on each project's OWN status, never `activeId`: `projectsStore.activate()` awaits the reconnect
before moving `activeId`, so an `activeId`-gated effect never sees a backgrounded project's
disconnect. The renderer control-session teardown (`teardownControlSession`: dispose
`controlPaneRegistry` entries, reset lifecycle, clear the `tmuxStore` slice) runs from
`panelDataSync`'s per-project status-diff subscription; `ControlTerminalPanel` only ACQUIRES and must
never re-add a teardown branch. Every live session stays fully active (`suspend()`/`resume()` and
`setPaused` are removed; `SessionManager.activate()` only sets `activeId`); per-session data stay
resident until the session ends; liveness is lazy (first activation). Panel stores hold
`byLocation[locationKey]` slices driven by `panelDataSync` off per-session status and
location-routed watch events; a panel never shows another location's data, even for a frame.
**Do NOT** add a second connection truth (a renderer `ControlSessionStatus`, a provider status read
around the machine, panels keyed on `activeId` alone) or bring back suspend/resume.

**Remote: the HOST owns the link; a project's status is a projection.** One `HostConnection` per host
identity (`providers/remote/hostConnection.ts`) owns the host machine, its helper and its one dev-env
`ensure()`; a project's machine holds `projectStatus(phase, host status, own transport)` plus the
control/mux `reconnecting` overlay, walked ONLY by `applyProjectStatus` (`projectStatus.ts`). Keep
fixed: `acquire()` the host (status subscribed) BEFORE `ensure()`; the project's own transport never
moves its machine; a host `disconnected` reaches EVERY project (`host connection lost`; a
`reconnecting` one ends `failed`, no `reconnecting -> disconnected` edge); a project's disconnect
releases only its own socket, watches, channels and host use, and only the LAST release disconnects
the host, whose `disconnected` edge goes out BEFORE it awaits its transport; consent keys stay
`user@host:port` of the project's spec. **Remote `connected` = helper-RPC-ready**: the host's
`toConnected()` fires after `RemoteHelperLauncher.launch()` and the dev-env ensure, a project's only
after that plus its own transport and callback bind (socket-up is `connecting`), so a read at
`connected` never fails "helper unavailable". `connecting→disconnected` is legal (clean drop
mid-provision), `connecting→failed` is the thrown-error edge. Local short-circuits to `connected` and
never leaves it alone; `SessionManager` reports a plain local disconnect (see "Local
soft-disconnect").

**Ordering/teardown traps, keep fixed:** (1) `SessionManager.open()` wires status BEFORE `connect()`
(else the first `connecting → connected` is lost and the UI sticks on `disconnected`). (2) On
`disconnected`, dispose the project's `controlPaneRegistry` entries (`disposeProject`) AND evict the
IPC `tmuxControl`/`tmuxDisposers`/`termDisposers` caches (`SessionManager.onEviction`): `acquire()`
binds a sink only on create and `activeControl()` wires notifications only for a fresh subscription,
so an asymmetric teardown leaves a blank terminal after reconnect. (3) The watch hold is released on
the status → disconnected/failed edge AND on eviction (a plain `disconnect()` fires no eviction); the
renderer clears the slice (`clearForDisconnect`) on disconnect and `evict`s it on removal.

**Regression check:** `env -u TMUX -u TMUX_PANE npx vitest run
electron/main/providers/remote/hostConnection.test.ts electron/main/providers/remote/projectStatus.test.ts
electron/main/providers/remote/callback.test.ts` (mutation-verified) and
`src/renderer/workspace/panelDataSync.test.ts`. Live: remote disconnect then reconnect re-acquires the
terminal with live output and reloads panels; with A active, a change in backgrounded B shows on
switching to B with no spinner; a backgrounded B that disconnected and is reselected acquires a fresh
control session. Design: docs/ARCHITECTURE.md "Connection State Machine".

## Control-mode reconnect is epoch-driven, NOT status-driven

**Invariant:** a remote `-CC` channel reattaches on its own (`RemoteTmuxControlManager.scheduleReattach`,
`providers/remote/tmuxControl.ts`) while the machine stays `connected`, so re-init MUST NOT be
inferred from status. Every control manager (local + remote) bumps a monotonic `epoch` per successful
attach and emits `{ type: 'attached', epoch }` on `onNotification` → `evt:tmux`; `controlSession.ts`
re-inits on `channelEpoch !== initializedEpoch` per project: authoritative `syncFromTmux` (prunes
windows missing from `list-windows`), reserved-window reconcile, `restoreActiveWindow` (tmux's
session-active window, not `tabWindows[0]`), then `subscribeReinit` (hard refresh of the tab on
screen; other tabs only queued, see below). Single-flight with a pending re-drain; the epoch is marked
initialized ONLY after a non-empty window list (an empty read retries 200 ms × 15,
`REINIT_RETRY_DELAY_MS`/`REINIT_RETRY_MAX`). `resetControlSession(projectId)` is per project and keeps
the subscription and that project's `channelEpoch`. The `onReconnecting`/`onReattached`/
`onReattachExhausted` hooks drive the status dot only. Do not bring back the boolean `initialized`
guard or a status-inferred re-init. **Regression check:** force a remote `-CC` flap (kill the
transport, sleep/wake): window list and panes are correct with no user action and the focused tab is
the one last worked in; a background tab desynced before the flap is correct when switched to.
Design: docs/ARCHITECTURE.md "Control-channel reattach & re-init".

## Control-mode background-tab refresh is lazy, queue-on-focus

**Invariant:** a background tab made stale by a reattach, a settled host resize or a font change is
never refreshed off screen: it is queued (`queueRefreshForOtherVisibleTabs` → `pendingWindowRefresh`,
a `Map<projectId, Set<windowId>>`, idempotent) and run once, with the same three tiers, when
`ControlTerminalPanel`'s `[activeId, currentWindow]` effect gets `takePendingWindowRefresh` true. The
eager refresh of every tab on reattach raced tmux's catch-up stream and was reverted. **Do NOT:**
bring the eager refresh back; fold font queuing into the `activeId`-keyed size effect (its own effect
is keyed on `[fontFamily, fontSize]`); flatten the map to composite keys (per-project O(1) cleanup in
`resetControlSession`); drop the resize baseline skip (the observer's first report and a re-show at
the same size, `lastVisibleSize`) or `skippedFirstFontEffect` (a panel remount would queue every tab);
remove `hardRecoverTab`'s `hardRecoverInFlight` guard or `nudgeClientSize`'s explicit `windowId`
(the store's active window lags a just-sent `select-window`). `filterVisibleTabs` is the one
definition of a visible tab. **Regression check:** `controlSession.test.ts` "window refresh queue",
`controlPaneRegistry.test.ts` (in-flight guard), `controlTerminal.test.tsx` (reattach, font-change,
and remount-queues-nothing); live: after a reattach, a window resize or a font change the background
tab does not flash until focused, then shows correct. Design: docs/ARCHITECTURE.md "Background tabs
refresh lazily, on focus".

## Filesystem watch: single-source "what to watch"; one watch per location

**Invariant:** "What to watch" has exactly **one** definition, `src/shared/watch/policy.ts`
(`deriveWatchSpec`, `classifyWatchPath`, `isHiddenFromChanges`). No layer may add a private watch or
exclusion set: `LocalWatchManager` (`providers/local/watch.ts`) takes exclusions, signal paths and
`DIRECTORY_GRANULARITY` from the `WatchSpec`; the Go helper (`remote-helper/watch.go`) receives the
spec over `watch.subscribe` and hardcodes no `excludedDirs`; `electron/main/watch/ingest.ts` is the
one classification call; the renderer hub (`src/renderer/watch/hub.ts`) routes by `WatchCategory`
and stores never re-filter paths. Hiding `.git`/`.beads` from Changes is a DISPLAY concern
(`isHiddenFromChanges`); both stay watched.

**Ownership:** main-owned, one primary watch per live LOCATION `(hostId, root)` in `LocationManager`
(`electron/main/locations/locationManager.ts`), for a SET of holders: a session holds its home on the
edge into `connected` and releases it on disconnected/failed, eviction and `closeAll`; a project's
panels hold a shown non-home location (`panel:<projectId>`). Two projects at one root share one
watch. Plus, lazily, at most ONE extra watch per location rooted at the SELECTED worktree, only when
it is external to the root; the renderer (`panelDataSync` following `worktreeStore`) is the sole
driver via `watch:set-active-worktree`. Its events carry `worktreePath` so `diffCache` and
`FoldingView` match only that worktree. Do NOT reintroduce a renderer `watch.subscribe` keyed on
`activeId` (that channel was removed) or an eager per-known-worktree fanout; the last release ends
primary AND extra watch together. Design: docs/ARCHITECTURE.md "Filesystem Watch Subsystem", "Watch
ownership by location (host and root)", "Active-external-worktree watch".

**After changing `remote-helper/*.go`:** dist binaries are not checked in; `remote-helper/build.sh`
runs via `predev`/`prebuild` (hash short-circuit), and the provisioner re-uploads on reconnect when
the hash mismatches; restart the app or the remote runs the stale helper. Go is a build dependency.

**Regression check:** on a remote project, `br sync --flush-only` refreshes the Workgraph, and a
commit or branch switch refreshes Changes, with no manual refresh.

## Working-tree watch mechanism is platform-split (native recursive vs chokidar)

**Invariant:** `createWorkingTreeWatcher` (`providers/local/workingTreeWatcher.ts`): **macOS/Windows**
use ONE `fs.watch(root, {recursive:true})` (no tree walk, no per-directory FD); **Linux** uses chokidar
(recursive `fs.watch` there is emulated per directory, cannot prune `node_modules` first, and is
experimental). Both apply the same gitignore + excluded-segment predicate (native in the callback,
chokidar via `ignored`); the dedicated `.git`/`.git/refs`/`.beads`/`.git/worktrees` `fs.watch`es stay
the only git-state/beads signal source. Do NOT unify to either mechanism everywhere (Linux EMFILE, or
the macOS large-repo walk and FD pressure). Rationale: docs/DESIGN.md "Watch".

**Regression check:** on macOS, a repo with a large untracked/gitignored tree keeps a flat FD count
after the watch starts, and Changes still updates on an edit, a new untracked file and a branch
switch (`local.test.ts` integration tests run the native path).

## Control-mode scrollback has a single source (`TERMINAL_SCROLLBACK`)

**Invariant:** `TERMINAL_SCROLLBACK` (`src/shared/tmux/scrollback.ts`, = `max_lines` of
`cockpit-mux/daemon/scrollback-policy.json`, currently 10000) feeds all three layers: tmux
`history-limit` (via `TMUX_SERVER_OPTIONS`), the `capture-pane` seed depth, and the xterm `scrollback`.
`history-limit` must be set BEFORE the first `new-session`, and `set -g` needs a running server, so
every opener starts with `start-server ; set -g exit-empty off ; set -g history-limit N`. The REMOTE
opener chains it with `&&`: dropping `start-server` makes `set -g` fail and the `-CC new-session` never
run (the channel drops ms after "open ok" with no `%exit`). The LOCAL opener runs it as a separate
invocation (`startTmuxServer`), so do not collapse it into one `&&` command. Design: docs/ARCHITECTURE.md
"tmux control-mode wire rules (invariant)".

## Reserved control-mode windows reconcile to exactly one of each

**Invariant:** the pure `reconcile()` in `src/renderer/tmux/controlSession.ts` keeps one `persistent`
and one `run-N` window on every attach: the lowest numeric window id of each class, extras
`kill-window`ed, the Run survivor renamed `run-1` (RunPanel binds that name), real windows never touched
(`isHiddenWindow`/`RUN_RE`). An empty `list-windows` is an attach race, never grounds to create
reserved windows: the ensure bails WITHOUT consuming the per-project init guard.
`acquireControlSession(projectId)` is single-flight; `initialized` is set only on a non-bail success.
Violations accumulate duplicate windows.

## Control-mode window titles are stable & cockpit-owned (`automatic-rename off`)

**Invariant:** a tab's title is the tmux window name, authored only by the cockpit or the user.
`automatic-rename off` is pinned in `TMUX_SERVER_OPTIONS` (`src/shared/tmux/terminalConfig.ts`), used by
both openers (`tmuxServerOptionArgs`, `tmuxServerOptionShell`); tmux's default renames idle windows on
every server refresh (a `new-window` triggers one). Every real tab comes from `createTerminalWindow()`
(`new-window -P -F "#{window_id}"` then `rename-window -t <id> '#{b:pane_current_path}'`); never revert a
site to a bare `new-window`. The label (control adapter in `terminalTabsSource.ts`) is
`name && name !== id ? name : String(i + 1)`; `displayName` (the SCREEN-title scrape) is hover-only and
must not become the label again (`extractScreenTitle` still strips it). A user rename escapes `#` → `##`.
**Regression check:** running commands or opening a tab relabels no tab; new tabs take the directory
basename; a double-click rename persists. `terminalConfig.test.ts` pins the option in both openers.

## Control-mode tab refresh is three-tier (repaint + resize round-trip + per-pane row nudge; gated re-seed)

**Invariant:** `refreshActiveTab(hard)` (`ControlTerminalPanel.tsx`) runs all three tiers on a click and
a shift-click: (1) `recover()`/`recoverTab()` repaint from xterm's own buffer (refit, atlas rebuild,
`term.refresh`), and `recover()` MUST stay non-destructive (no dispose, re-seed or remount: a re-seed
under a live alt-screen TUI runs away scrolling); (2) `nudgeClientSize` shrinks the client one row and
restores it (tmux re-emits `%output` and SIGWINCHes only on a real size change), with shrink base and
restore read from the active window's `visibleLayout ?? layout` root ONCE at click time and never
recomputed (`clientCells` only as the no-layout fallback; recomputing oscillated `window_layout`), and
`clientCells`/`clientCellsFromLayout` themselves stay pane-summing for their real resize callers; (3)
`nudgePaneRows` gives every leaf with `h >= 2` its own `resize-pane -y h-1`, `run-shell -d 0.05`,
`resize-pane -y h` as THREE separate `command()` calls (never `;`-sequenced: one `%begin`/`%end` block
per sub-command desyncs the reply FIFO), because tmux passes a same-axis ±1 client change to only the
first child of a split. Tier 3 skips a zoomed window (`resize-pane -y` unzooms it) and a single-pane
one, is single-flight per `(project, window)` (`paneNudgeInFlight`), and MUST be called immediately
after `nudgeClientSize` at every call site (rAF order + FIFO make it run at the restored size). The
synchronous shrink targets the project active at click time; the deferred restore is guarded on
`activeProjectId`. Shift-click adds `hardRecoverTab`'s re-seed ONLY for panes positively on the normal
screen (`mayReseed(alt) === (alt === false)`: unknown, failed and alternate repaint only). A new split
takes visual AND keyboard focus (`split-window … -P -F '#{pane_id}'` → pending active pane).
Known residual (not a tier-2 regression): `recover()`'s `invalidateCellSize()` lets a later `fit()` fire
`onCellSizeReady` → `pushClientSize`, which can overwrite tier 2's restore by a row. Design:
docs/DESIGN.md "In-place tab refresh (three tiers)".

**Regression check:** a mis-wrapped alt-screen TUI reflows on click with no runaway scroll
(`trigger=manual-refresh` logged); a desynced shell re-seeds on shift-click (`trigger=hard-refresh`),
a TUI does not; a project switch mid-refresh resizes nothing else; on a stacked split a non-first pane
refreshes too and `#{window_layout}` is byte-identical before and after; `controlSession.test.ts`'s
`nudgeClientSize` suite pins the click-time capture, the project guard and the fallback.

## Remote `ssh2` is encapsulated behind `RemoteTransport`

**Invariant:** `ssh2`/`@types/ssh2` are imported by exactly one file, `Ssh2Transport`
(`electron/main/providers/remote/transport.ts`), enforced by ESLint `no-restricted-imports` (it does
not catch an inline `import('ssh2')`). Everything else depends on `RemoteTransport`
(`transportTypes.ts`) and gets its transport from `createRemoteTransport()` (`transportFactory.ts`),
never `new Ssh2Transport()`; no raw client leaks. Keep: `PtyChannel`/`DuplexChannel` `onData` is
`(b: Uint8Array) => void` (raw bytes, never decoded in the transport); host-key verification against
`known_hosts` (`hostVerifier`, mismatch = `RemoteTransportError` `phase: 'hostkey'`; `hostKeyPolicy` is
in the `connect` contract) checks the RESOLVED host; `sshConfigResolve.ts` resolves only
`HostName`/`Port`/`User`/`IdentityFile` of a `~/.ssh/config` alias (spec wins, then config, then
default; imports only `node:fs`/`os`/`path`). Do not grow it into ProxyJump/`Match`/`Include` (that is
the native-ssh transport). Connection status stays owned by `ConnectionMachine`. Design:
docs/ARCHITECTURE.md "Remote Transport Provider Boundary".

## Shared SSH connection per host: a pooled drop disconnects, never revives across projects

**Invariant:** `createRemoteTransport()` returns a per-project `SharedHostTransport` over the host's
`HostLink` (`electron/main/providers/remote/hostLink.ts`, `sharedTransport.ts`); the physical connections
are `Ssh2Transport`s. These rules keep each project's status honest:

- **Loss reports `disconnected` BEFORE closing the project's other channels** (`connectionLost`). Closing
  first lets a control manager move the machine to `reconnecting`, which has no edge to `disconnected`:
  the project strands there. ssh2 emits the client's `close` before its channels' closes only when the
  socket dies abruptly; on a graceful close the channels may close first (the sticky dependency below
  still finds the project, but its machine then ends `failed` (`host connection lost`), since it was already `reconnecting`).
- **A project depends on every connection that carried one of its long-lived channels since it
  connected (sticky until release), plus its home.** Channel closes and the connection close arrive in no
  guaranteed order, so dropping the dependency on channel close hides the project from the loss.
- **Every channel open requires the project's OWN transport to be `connected`, and a channel that opens
  after it disconnected is closed.** Otherwise a dropped project's pending reattach gets a channel on a
  connection another project re-established, with its helper dead and its status `disconnected`.
- **A connection that does not answer is retired, and a reused one must prove it is alive.** A channel
  open is bounded (`CHANNEL_OPEN_TIMEOUT_MS`); on timeout the connection is never offered again, its
  projects are told and its socket is destroyed. A connect that reuses a connection probes it first unless
  it answered in the last `LIVENESS_FRESH_MS`. Without this a Reconnect lands on a silently dead link.
  **A failed probe only skips that connection for that one connect** (it opens a new one): never retire
  or `lose()` on a probe, or one project's connect during a 5 s stall disconnects every project on a
  busy, healthy link.
- **One refusal teaches only its own connection.** A capacity refusal (reason 1, 2 or 4; OpenSSH sends
  2 at `MaxSessions`) caps that
  connection at its current count; the link-wide limit drops only when a second connection is refused,
  never below `LEARNED_SESSION_LIMIT_FLOOR`, and resets when the link has no connection. A link-wide
  "lower on any refusal" left the budget at 1 until restart.

Do not make a pooled drop reconnect transparently (`reconnecting` then `connected`) without relaunching
the helper first: `connected` must keep meaning helper-RPC-ready. **Regression check:**
`env -u TMUX -u TMUX_PANE npx vitest run electron/main/providers/remote/hostLink.test.ts
electron/main/providers/remote/sharedTransport.reattach.test.ts electron/main/providers/remote/transport.conformance.test.ts`
(each rule mutation-verified). Design: docs/ARCHITECTURE.md "Shared SSH Connection per Host".

## One remote mux bridge per host: a project uses only what it opened, and leaving never closes it for others

**Invariant:** a remote project reaches the mux daemon only through its `HostMuxView` of its host's one
`HostMuxBridge` (`electron/main/providers/remote/hostMux.ts`); every request names the view's project. A view
is a user of the bridge only from its OWN first `open()` (project connected, not latched): never short-circuit
`open()` to "the bridge is already open", or a disconnected project, or one latched after an explicit shutdown,
rides another project's channel; and never join at view creation, or a polled disconnected project keeps the
bridge up. Closing a view (disconnect, own-link loss, eviction; `releaseProject` detaches its mux terminals
first) rejects its pending requests and drops later replies and events for it, and a closed view never opens
again; only the LAST user closes the bridge. The bridge is held only while EVERY user is held. A reconnect
cycle's START goes only to attached, unlatched views, but its END (`onReattached`/`onReattachExhausted`) goes
to every view its start went to, latched since or not: a Settings shutdown latches every view while a reattach
is in flight, and filtering the end by the latch strands every project `reconnecting` on a working bridge. It
reattaches after a `session.stolen` (`reattachAfterSteal`): the daemon closes the whole client connection it
stole from, so a shared bridge that stopped there would freeze every project on the host. **Regression check:**
`env -u TMUX -u TMUX_PANE npx vitest run electron/main/providers/remote/hostMux.test.ts
electron/main/providers/remote/muxResident.test.ts` (each rule mutation-verified). Design:
docs/ARCHITECTURE.md "Remote mux bridge per host".

## Panel focus: visual focus and keyboard focus are separate, routed via one seam

**Invariant:** which Dockview panel is active (`panel.api.setActive()`) and which DOM element has
the keyboard are separate. The keyboard moves only through `src/renderer/workspace/panelFocus.ts`
(`focusPanel`, `focusPanelForce`; one pending target for a panel not mounted yet, a suppression
flag during layout/preset application, force for explicit restore and Ctrl+`). `PanelHost` gives
each panel a focusable root whose default handler moves focus only when it is not already inside;
panels override with `usePanelFocusOverride` (terminal: the agent tab's composer, else the active
pane via `FOCUS_TERMINAL_EVENT`; run: its command input). `focusMemory.ts` is persistence only.

**Keep fixed:**
- **Library focus-restore.** `ui/Menu.tsx` prevents Radix's `onCloseAutoFocus` by default
  (`returnFocus` false); only a menu whose action does not move focus opts in. Otherwise Radix
  puts focus back on the trigger after the action moved it into a panel.
- **Re-emitted activation.** `onDidActivePanelChange` moves focus only on a genuine panel-id change
  (`lastActivePanelId`): Dockview re-emits for the same panel, and re-running `focusPanel` re-fires
  the terminal override against a lagging pane.
- `choosePreset` (Cmd/Ctrl+E/R) must `focusPanelForce` after `loadLayout`, which suppresses focus.
- **A programmatic reveal never activates** (`cockpit open` showing Content): use
  `workspace/panelReveal.ts` (`group.model.openPanel(panel, { skipSetGroupActive: true })`), never
  `setActive()` + `withFocusSuppressed` (that still fires the activation handler, which writes focus
  memory). It declines where a hidden tab would drop DOM focus, pins the terminal group around an
  `addPanel` (Dockview equalizes the splitview, resizing the terminal), and keys on the loaded
  layout (`loadedRef`), never `activeId`. Details: docs/ARCHITECTURE.md "Panel Focus" and
  "Terminal Callback Socket"; pinned against the real Dockview by `panelReveal.test.tsx` and
  `callbackOpenWorkspace.test.tsx`.

**Split focus (fixed; keep both parts):** a new control-mode split takes keyboard focus through
`ControlTerminalPanel`'s `pendingActivePaneRef` (the split reply's pane id wins once it is in the
layout) AND `PaneXterm`'s two guards: the mount-time focus re-checks `active` when its frame FIRES,
and the `[active]` effect skips its mount run. A split remounts the pre-existing pane; without the
guards it re-focused itself and intermittently stole focus from the new pane (the Dockview re-emit
guard alone did not fix it). Confirmed live by the user when the guards landed, not re-confirmed
since the unified strip and All projects area changes. If it regresses, trace who calls
`renderer.focus()` for which pane before changing logic. Regression check: `controlTerminal.test.tsx`
"post-split focus".

## All projects area: a second dock that never feeds the project's focus or layout

**Invariant:** the All projects area (`src/renderer/globalArea/`) is a SECOND Dockview beside the
project workbench, and a project switch leaves the keyboard in it. Every focus move a project's
terminal or agent pane makes ON ITS OWN checks `mayTakeFocusAutomatically()` (`areaFocus.ts`) when
it fires: `CockpitWorkspace`'s switch-time `restoreFocusedPanel` (it calls `isFocusInGlobalArea()`
directly, the same test negated); control mode's focus-on-(re)open
and switch effect (`ControlTerminalPanel`, two frames later) and `PaneXterm`'s mount and
becoming-active focus; the Cockpit mux panel's restored-selection focus (next frame and at 75 ms),
its newly-opened-terminal and after-selection focus (`TerminalPanel`); `XtermView`'s mount and
focus-on-visible (mux and session-per-tab); the registry's late-open re-focus
(`terminalRegistry`); the wterm renderer's focus asked for before it booted (`wtermAdapter`);
`AgentPane`'s mount and becoming-active focus and `PendingAgentBody`'s Start. When "This project
only" is on in the docked list and a switch removes the focused row, `InboxList` moves the keyboard
to the list itself rather than letting it fall to the page.
Explicit moves (a click in a pane, Ctrl+`, a jump's own select, a panel focus override) never ask.
A new automatic focus move must ask too, or it pulls the keyboard out of the docked list on every
switch. The area's `onDidActivePanelChange` never calls `writeFocus` (its activations would become
a project's remembered panel). Area panels use their own ids (`GlobalPanelIds`, `all-attention`):
the focus registry is keyed window-wide by panel id and the project's Attention panel stays
registered. Dockview 4.13 refuses a drag from the other instance by itself (its root target refuses
it; a group target hands it to `onUnhandledDragOverEvent`, which nothing accepts);
`refuseForeignDrops` is defence in depth, so never accept an unhandled drag-over without checking
its `viewId`. The area's dock is built only once first shown, and its arrangement is saved only
while shown and non-zero (a hidden dock measures 0 by 0). Its one saved value is
`agent-cockpit:global-area:v1` (localStorage, merged onto a fresh read of the stored object,
keeping fields this build does not know); never a `config.json` key, a project layout rewrite or a
`LAYOUT_VERSION` bump.

**Regression check:** `env -u TMUX -u TMUX_PANE npx vitest run src/renderer/globalArea
src/renderer/shell/topBar.test.tsx src/renderer/tmux/controlAreaFocus.test.tsx
src/renderer/terminal/terminalAreaFocus.test.tsx src/renderer/terminal/terminalOpenFocus.test.tsx
src/renderer/agent/agentPanes.test.tsx src/renderer/agent/pendingAgentBodyFocus.test.tsx
src/renderer/tmux/paneRenderer/wtermAdapter.test.ts` (the
terminal and agent tests run the real panels; each rule mutation-verified). Design: docs/ARCHITECTURE.md
"All Projects Area"; docs/design/ui-global-area.md.

## Terminal callback variables reach a pane through the tmux SESSION, never the client; the server start stays variable-free

**Invariant:** `COCKPIT_CALLBACK_SOCK`/`COCKPIT_CALLBACK_VERSION`/`COCKPIT_CLI` (and the mux-only
`COCKPIT_CALLBACK_MUX_KEY`) reach a pane by the backend's own mechanism, never a typed
`NAME=value` and never the node-pty `env`: local tmux (control-mode AND session-per-tab) through
ONE indexed `update-environment[100..102]` element per name, LAST in the `start-server ; set …`
chain and **local-only** (`localOnly` in `TMUX_SERVER_OPTIONS`; `tmuxServerOptionShell` filters it
out so a remote variable-less attach never strips) — never a plain `set -g`, never `-ga` (a
space-separated value is one literal name that matches nothing); remote control-mode through
`set-environment -t '=<session>'` after the data handler is wired and BEFORE `attached` is emitted,
on every attach and reattach; the mux as `NAME=value` operands at all three creation sites.

**Why:** a tmux pane inherits the SESSION environment = the global environment copied from the
process that STARTED the server + the `update-environment` copies from the attaching client. So
`startTmuxServer` (`providers/local/tmuxServer.ts`) spawns `start-server` variable-free, and
`exit-empty` is `off` in EVERY opener (an ephemeral run ends with an explicit `kill-server`: a
server that exited when its last session went would be restarted by the next client, which carries
one project's values, and stamp them into every project's panes). The startup scrub
(`callback/startupScrub.ts`, the FIRST import of main's entry) removes an outer app's inherited
`COCKPIT_CALLBACK_*`/`COCKPIT_CLI` and keeps `COCKPIT_MUX_HOME/BIN/EPHEMERAL`. A local session's
listener bind is awaited BEFORE any terminal or control-mode attach (`SessionManager.open`,
`callbackReady`): a terminal created first starts without the variables for the life of its tmux
session, and a variable-less `-A` attach makes the server-wide entries strip the values the session
already held. The `deterministicSessionNames` gate is captured with the object that names the
session, never re-read later.

**Regression check:** `npm run test:e2e:callback` (real panes on every local backend: the server's
`show-environment -g` has no callback variable, each project's pane has its own socket, B's pane
created after A started the server opens into B only, and with the setting on a pane has none).
Design: docs/ARCHITECTURE.md "Environment injection (invariant)".

## Callback transport ordering traps: helper reader, CLI dispatch, bridge registration, helper upload

**Invariant:** four orderings that look incidental and are not.

- `callback.reply` is answered INLINE by the helper's reader goroutine and never queued; every
  other request goes through the worker's unbounded FIFO in arrival order. A reply routed through
  the queue, or a reader that executes methods, lets a slow `beadsExec`/diff/status hold a pending
  `cockpit open` until its timeout.
- The `cockpit` CLI (a multi-call mode of the helper binary) dispatches in `main()` BEFORE
  `bootstrapPath()` and before anything that could start the RPC server or read stdin.
- The host connection registers its callback DEMULTIPLEXER in the launcher's `onClient` hook BEFORE
  the handshake is sent, and a project registers its handler on it BEFORE sending its
  `callback.bind`: a listener serves from the moment it is bound, so a request from a surviving pane
  can reach main ahead of the bind reply. An event is routed only by the `projectId` the helper
  stamps on it; one for a project not bound on that helper is refused `not-connected`, never routed
  elsewhere. `callback.unbind` retires only its own project's listener.
- The uploaded helper's name is keyed on the build's SOURCE HASH
  (`helper-<version>-<sourceHash12>-<os>-<arch>`) and every write goes to `<name>.incoming-<uuid>`
  then renames into place; the per-os/arch `cockpit` link retargets to the newest helper. Another
  app build must never be able to swap the bytes under a link or fail with "text file busy".

**Regression check:** `cd remote-helper && go test ./...` (a held slow method does not delay
`callback.reply`; dispatch before `bootstrapPath` as a real process) and
`env -u TMUX -u TMUX_PANE npx vitest run electron/main/callback electron/main/providers/remote`
(`onClient` before the handshake, handler before the bind; hash-keyed atomic upload). Design: docs/design/terminal-callback-socket.md "Remote
helper".

## Content-panel code views: line-number gutters stay aligned; wrap is a toggle

**Invariant:** In the Content panel's code views — the diff (`DiffView.tsx`) and
raw file (`RawFile.tsx`) — each line is a flex row of fixed-width line-number
gutter(s) + the code. The gutters MUST keep a straight vertical column
regardless of code length, in BOTH the no-wrap (scroll) and wrap modes.

**Why this is fragile:** the row is `display:flex` and the code is pre-formatted
(`white-space: pre`/`pre-wrap`), so its min-content width is the whole line. With
the gutters at default `flex-shrink:1`, a long line's large min-content makes flex
distribute negative free space by **shrinking the gutters** (the code can't shrink
below its min-content) — so long-line rows got a narrower gutter than short-line
rows and the numbers stopped lining up. The fix is two parts, keep both:

- **Gutters are `flexShrink:0`** (DiffView's two inline gutter spans;
  `LineNoteGutter` already uses `shrink-0`) so they never get squeezed.
- **No-wrap rows set `minWidth: 'max-content'`** so the row sizes to its content
  (extending the row + its add/del background) and the outer `overflow:auto`
  container scrolls horizontally — instead of the row staying viewport-width and
  forcing the shrink.

**Wrap mode** is a persisted global toggle (`AppSettings.wrapLines`, default off =
scroll) flipped by "Wrap long lines" in the Content header's View menu (listed
only for the code views) and threaded as the `wrap` prop into both views.
When on: the row uses `white-space: pre-wrap` and DROPS `minWidth:max-content`, and
the code span gets `flex:1 1 auto; minWidth:0; overflowWrap:anywhere` so it wraps
within the panel (breaking long unbroken tokens). Gutters stay `flexShrink:0` and
keep the **default `align-items: stretch`** so the gutter (and its right border)
spans the full wrapped-row height while the number renders at the **top** (first
visual row) — do NOT switch to `align-items: flex-start` (that shrinks the gutter
to one line, leaving a short border on wrapped rows).

**Regression check:** open a diff/raw file whose hunk mixes short lines with a line
that overflows the panel. With Wrap off, line numbers form one column and the long
line scrolls horizontally. Toggle Wrap on: the long line soft-wraps within the
panel, line numbers stay in the same column anchored at each line's first visual
row, and the choice persists across files and restarts.

## Worktree awareness: one selection owner + worktree-parametrized reads

**Invariant (shared selection):** Per-location `(worktrees, activeWorktree)` (keyed by
`locationKey`; two projects at one directory share it) has
exactly **one** authoritative owner — `worktreeStore`
(`src/renderer/worktree/worktreeStore.ts`, `useWorktreeStore`/`useActiveWorktree`).
The Changes panel and the Explorer are **pure consumers**; neither owns the other's
worktree state. `changesStore` holds no `worktrees`/`activeWorktree`; its
`refresh()` reads the active worktree from `worktreeStore`. Orchestration is
centralized in `panelDataSync` (load/clear/evict off per-session status; a
`worktreeStore.subscribe` seam fires `changesStore.refresh` on an `activeWorktree`
transition — the initial connect is a `null→path` transition, so `loadProject` does
NOT also refresh, avoiding a double refresh). A worktree **switch** is detected via
`changeset.worktree !== activeWorktree` (the provider stamps `changeset.worktree`
with the exact path passed in), which clears stale files before reload; a
same-worktree watch refresh keeps last-good (no flicker). Do NOT reintroduce a
per-panel worktree, route cross-store orchestration through a component/store action,
or add a second worktree "truth".

**Invariant (reads):** The file-read surface is uniformly worktree-parametrized,
base = `worktreePath || projectRoot`, across BOTH transports. `FileReadOptions`
carries `worktreePath?`; `listDir(dirPath, worktreePath?)` takes it positionally
(`src/shared/providers/types.ts`), threaded through `api`, the IPC handlers, and the
**preload bridge**. It is **additive/optional** — an absent worktree behaves exactly
as before, so a version-skewed helper/renderer degrades to root-relative reads rather
than erroring. Local (`localReadFile`/`localListDir`) resolves against
`worktreePath || rootPath`, and `getDiffBundle` reads **both** content sides from the
worktree `cwd`. Remote forwards `worktreePath`; the Go helper
(`remote-helper/commands.go`) resolves relative targets against it (falling back to
`remotePath`), and ref reads run in `cwd: base` so a linked worktree on another branch
reads that branch's HEAD. The renderer read call-sites MUST pass the selection's
`worktreePath`: `ContentViewer` (rendered), `RawFile`, `ImageCompare`, and
`ExplorerPanel` (`listDir` + the file-open selection). Do NOT re-anchor any read to the fixed project root.

**Known gap:** a plain in-project link (`openLinkTarget`, not `confine`) still opens
relative to the project root (`worktreePath: ''`); only an agent-output link (`confine`)
opens relative to its deepest containing worktree. Full design + regression check:
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) "Worktree-Aware Reads & Shared Selection".

**Regression check:** add a linked worktree on a branch that adds a file absent from
the primary worktree, select it in Changes → the Explorer must list that worktree and
follow the shared selection, and opening the branch-only file must show its content
(no "File not found") with diff-highlight content matching the worktree — on BOTH
local and remote. The primary worktree (or none) must read from the project root
exactly as before. Covered by the linked-worktree case in `local.test.ts`, the
`remote-helper` `*WorktreePath` Go tests, and `worktreeStore.test.ts`.

## Panels by location: one navigation value, location-keyed stores, panel hold torn down with the home

**Invariant:** Changes, Explorer and Workgraph show the location
`navigationStore` (`src/renderer/workspace/navigationStore.ts`) derives for the active
project, set in ONE `set` together with the active project; Changes, Explorer,
Workgraph, Task Detail and the location chip read the project (`useActiveProjectId`,
`activeProjectIdOf`) AND the key from it, never `projectsStore.activeId` beside it.
The panel stores are keyed by location only (`byLocation`); per-project UI memory goes
through `memoryProjectOf`. No store holds both a per-project and a per-location map.
A shown location that is not the home is held in main by `panel:<projectId>`
(`SessionManager.holdPanelLocation`) through the session that reaches its host, only while that
session is connected: the home session on the home's host, the project's attachment on another
(`releasePanelThrough`). A hold through the home is released in `releaseHome` with the home;
one through an attachment on that attachment's own edges (disconnected/failed, eviction) and never by
the home's, so every existing teardown edge covers it; the renderer sends it again on every edge into
`connected`. Adoption
(`adoptPanelLocationOn`) writes only a NULL `panel_mode`.

The panel hold's watch source is ROOTED (working tree only). In `LocationManager` a FULL
source (a session's own: git state and beads too) that holds a location replaces a rooted
primary there, and a hand-off prefers a full source: otherwise project A's panel holding
project B's home (before B connects, or across B's reconnect) leaves B's home with no
git-state or beads watch. `selectionBase` (where Workgraph reads and `br` writes go) is
null for the DEFAULT selection (at a home git's first worktree; away, the location's root)
and is the selection only when the user CHOSE (`setWorktree`, recorded as `chosen`) a
worktree that is neither the default nor the location's root. Never compare the default
with the root by string: git prints the real path (a symlink component, a case
difference) and, at a home that is itself a linked worktree, lists the MAIN worktree
first, so the Workgraph read and wrote elsewhere and the home's untagged `.beads` events
stopped reloading it. A home that no connected project is at but a connected project's
panels show is read and told its selection BY LOCATION (`readTargetOf`,
`projectSelection`): through its own project main refuses `SessionGoneError`. A Content
tab at a location shows "This file's directory is not available" only for main's typed
refusal (`isLocationRefusal`: `location refused`/`invalid location`/`host not connected`,
matched on the message, which is all Electron passes on); any other failed read (a
directory that is not a git repository) shows that view's own error and Raw/Rendered still
read the file. A pin on another host than the home's is refused (`host-mismatch`), like
follow. Remote byte-exact reads by location
borrow the SFTP of the first connected remote project on that host in `listOpen()` order,
resolved again per read and again after the save dialog.

**Do NOT** pair `projectsStore.activeId` with a navigation key, add a second
selection map per project, release the panel hold on a separate path, or let adoption
overwrite a stored (or newer build's) mode; do not let a rooted primary stand for a full
source, make the default selection a base (or compare it with the root by string), read a
home through a project with no session while a connected project shows it, key the
unavailable state on any failed read, or cache an SFTP lender. **Regression check:**
`navigationStore.test.ts`, `panelDataSync.test.ts` "panel data by location",
`panelDataSync.selectionBase.test.ts` (real stores), `sessionManager.test.ts` "panel
location hold" and "a panel hold on another project's home", `locationManager.test.ts` "a
full source takes over a rooted primary", `worktreeStore.test.ts`, `sftpBorrow.test.ts`,
`locationAddressing.test.ts`, `locationUnavailable.test.tsx`, `refusal.test.ts`,
`projectMeta.test.ts`, `panelLocations.test.ts` (each rule mutation-verified), and
`panelsByLocation.render.test.tsx` (A to B to A for Changes, Workgraph and Explorer: a
panel reading another location's data fails it). Reading the project from
`projectsStore.activeId` instead of `useActiveProjectId` is NOT caught by any test (in
jsdom both stores update in one batch); review holds that rule. Design:
docs/ARCHITECTURE.md "Panels by Location".

## A plain file-open selection must never carry a `baseline` — it forces a git-ref read that falsely reports untracked files as missing

**Invariant:** a `ContentSelection` with `kind: 'file'` (Explorer open, an in-project link via
`src/renderer/links/openLinkTarget.ts`) leaves `baseline` unset; only a `kind: 'change'` selection
(Changes, whose diff target the user picks) carries one. A `baseline` becomes `RawFile`'s `gitRef`
(`ContentViewer.tsx`), and a ref read of a file that exists only in the working tree fails (`getFile`
in `electron/main/git/files.ts` turns the git error into `content: null`), so Raw shows "File not found
at ref." for a file on disk. Diff mode needs no baseline: `getDiffBundle`
(`electron/main/providers/local/locationReads.ts`) defaults its ref to `HEAD`. Do not hardcode
`baseline: 'HEAD'` on a plain open again. Rationale: docs/ARCHITECTURE.md "Content Panel Tabs".

**Regression check:** open an untracked Markdown file (from the Explorer, or a link in a tracked file)
and switch to Raw: it shows the file's content, never "File not found at ref.". `explorer.test.tsx`
asserts the selection carries no `baseline` key at all.

## Download/export bytes go over SFTP/fs streams — `provider.readFile` is text-only by construction

**Invariant:** `provider.readFile` is the TEXT PREVIEW/DIFF channel, not a
byte mover: local `getFile` (`electron/main/git/files.ts`) returns
`content: null` for binary (`looksBinary`) and over-`maxBytes` files, and the
remote Go helper's `readFile` RPC returns a JSON string hard-capped at 2 MiB
(`maxReadFileBytes`, `remote-helper/commands.go`). A future "just read the
file" download/save/export path built on it silently produces empty or corrupt
output for exactly the files users most want to move (binary, large) — no
error is thrown. The one byte-exact path is `WorkspaceProvider.exportFile`:
local `fs.createReadStream` (`electron/main/providers/local/export.ts`),
remote `RemoteTransport.createReadStream`/`stat` over ssh2's SFTP client —
implemented ONLY in `Ssh2Transport` (single-ssh2-import boundary preserved;
fresh SFTP channel per call, released once on `'close'`/`'error'`) — both
funneled through the temp-then-rename writer
(`electron/main/providers/exportWrite.ts`: no partial destination ever, no
whole-file buffering). Main-only dialog + write via `files:save-as`; no file
bytes cross IPC; no fs/dialog in preload. `createReadStream`'s `{start, end}`
range params are a deliberately shaped primitive for a FUTURE streaming
proposal: do NOT strip them as YAGNI and do NOT build a range consumer. Full
design: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) "Bounded File Export
(Download) & Row Context Menus".

**Regression check:** on a remote project, download a binary file AND a
file > 2 MiB; both must be byte-identical to the source (`shasum`) — proving
neither went through `readFile`/the helper RPC. An aborted/failed download
must leave no partial destination file.

## Binary preview is its own capped byte channel; binary-ness is confirmed at runtime from ONE read

**Invariant:** the in-app binary preview path is `WorkspaceProvider.readFileBytes`
(`src/shared/providers/fileBytesCap.ts` owns the single 10 MiB `FILE_BYTES_CAP`;
local `electron/main/providers/local/readFileBytes.ts`, remote
`readFileBytesOverTransport` over SFTP — never the 2 MiB text helper RPC):
stat-first, over-cap REFUSED with metadata (never truncated — a half-read PNG
doesn't render), whole-file base64 over IPC, no range. An optional `ref` reads the
bytes at a git ref (the image diff's baseline pane) under the same cap: locally
`binaryCatFile`, remotely the helper's byte-faithful `readFileBytes` RPC (never
SFTP, which cannot read a git object, and never the text `readFile` RPC); a path
absent at the ref is `reason: 'missing'`, not an error. `provider.readFile`
returns `content: null` for binary by construction (see the Download entry), so a
future "just read the file" preview (audio, PDF, …) silently renders a BLANK pane
— it must consume `readFileBytes`. Consumers branch on `reason === null`, never
`bytesBase64` truthiness (a 0-byte file yields `''`). The Download entry's "no
bytes over IPC" is scoped to the EXPORT path; this read channel is the one
deliberate, capped exception.

**Renderer classification:** `classOf` (`src/renderer/content/modeSwitcher.tsx`)
is pure/path-only and NEVER returns `'generic-binary'`; reclassification happens
only in `ContentViewer` (`effectiveCls`/`effectiveMode`) from RawFile's existing
`readFile` result via `onBinaryConfirmed` — the read RawFile was already making.
Do NOT add a stat/read to detect binary earlier, and do NOT add a fallback
provider read just to enrich a placeholder (e.g. a size): the removed size
fallback fired real byte reads on remote purely for a placeholder and, ungated
by view, an unconsumed read for every changed image — four review passes; size
is omitted when RawFile never mounted (`ContentViewer.tsx`'s `rawFileSize` doc
comment records the history). Remote `readFile` performs real binary
detection too: the Go helper sniffs for a NUL
byte (mirroring `looksBinary`'s bound) and reports it alongside the file's
true size; `RemoteProvider.readFile`'s `toFileReadResult` nulls `content`
when binary — the same null-content contract `getFile` uses locally — so
`RawFile`'s `isBinary` branch is actually reached on remote instead of always
taking the `content !== null` text path first.

**Regression check:** `npm run verify:content-modes`
(`scripts/screenshots/verify-content-modes.mjs`) — real-UI assertions across
the (class × mode) matrix, incl. real image pixels on the working-tree pane AND
the baseline pane of a modified image, an added image's baseline pane reading
"Not present in the working tree." (never "(unavailable)" or the retired
"Baseline preview unavailable"), the generic-binary placeholders naming Download, and Raw NOT
offered once binary-ness is confirmed. It scopes to the Dockview group (`.dv-groupview`:
the Content actions render in the group header) and runs in the Review layout. Recorded
run (2026-12-22): 84/84 local PASS; remote
pass explicitly SKIPPED (opt-in `AC_VERIFY_REMOTE_*` env vars; not exercised
against a live host — do not assert remote parity from this harness).

## Inline-HTML sanitizer schema must never allowlist this app's own trusted attributes by name

**Invariant:** `src/renderer/content/markdown.tsx` renders bare inline HTML in Markdown through
`rehype-raw` + `rehype-sanitize` (`hast-util-sanitize`'s `defaultSchema`). The app's own attributes,
`data-start-line`/`data-end-line` (note anchors, changed-line highlighting) and
`data-mermaid-id`/`data-graphviz-id` (diagram placeholders), MUST NEVER be in `inlineHtmlSchema`'s
allowed attributes in any form (dash-case or the camelCase hast property form). The schema is
name-based and cannot tell the app's elements from attacker HTML with the same attribute: an earlier
version allowlisted them, and a forged `data-start-line` survived with its value and a forged
`data-mermaid-id` (ids are sequential, `m0`, `m1`, …) hijacked the diagram render loop. They are
recorded from the original mdast tree by source-offset range and re-applied after sanitize by
`applyTrustedAnnotations`; an offset range is not attacker-suppliable. A new app-owned attribute
extends `applyTrustedAnnotations`/`TrustedAnnotation`, never the schema.

`clobberPrefix: ''` is deliberate: `remark-rehype` already prefixes GFM footnote ids and hrefs with
`user-content-`, and sanitize's default prefix would prefix the `id` a second time but not the `href`,
breaking every footnote. Accepted trade-off: sanitize no longer prefixes other attacker-set
`id`/`name`/aria-* values (a residual DOM-clobbering surface, not exhaustively audited). Do not restore
the default without solving the footnote mismatch. Rationale: docs/ARCHITECTURE.md "System Overview and
Boundaries", "Untrusted repository content".

**Regression check:** `markdown.test.tsx`'s two `SECURITY:` tests in "GitHub-style inline HTML" (a
forged `data-start-line` resolves to the TRUE re-derived line, not merely "not the forged value"; a
forged `data-mermaid-id` does not hijack the render loop; both fail with the names put back in the
schema) and the GFM-footnote test with bare inline HTML (matching id/href, no double
`user-content-`; fails with the default `clobberPrefix`).

## Native modules on Electron 42: `cpu-features` is stripped post-install

**Invariant:** `postinstall` runs `scripts/strip-cpu-features.mjs`, deleting `node_modules/cpu-features`
(an optional `ssh2` dependency that uses the pre-V8-13.6 two-argument `v8::External::New`, in its own
`binding.cc` and via `nan`, so it fails to compile on Electron 42 and aborts `electron-builder`'s native
rebuild; `ssh2` falls back to pure-JS/OpenSSL crypto in a try/catch). Do NOT remove it until
cpu-features or `nan` supports V8 13.6, and do NOT use `.npmrc omit=optional` (it drops `fsevents`).
`postinstall` then runs `scripts/sign-dev-electron.mjs` (best-effort macOS dev re-sign; docs/BUILD.md).
Playwright drives Electron 42 from 1.61.1 (`_electron.launch` + `firstWindow`); a regression shows as a
`firstWindow` hang. Dockview tabs are `.dv-tab` with no ARIA role: target them by text.

**Regression check:** after `npm install`, `node_modules/cpu-features` is absent; `npm run package:dir`
rebuilds `better-sqlite3` + `node-pty` without a cpu-features compile error; `electron out/main/index.js`
launches without a native-load crash.

## `package:*` scripts rewrite (clobber) the source `package.json`

**Invariant:** `package`, `package:mac`, `package:linux` and `package:dir` pass
`-c.extraMetadata.version="$(node scripts/release-version.mjs)"`; with the app directory at the repo
root electron-builder writes the effective, minified `package.json` back over the SOURCE file (release
version injected, `scripts` and `devDependencies` stripped, no trailing newline). After any `package*`
run, `git checkout -- package.json`; never `git add -A`/`commit -a` after a package build, and delete
any stray asar-extract output (a root `index.js`). **Regression check:** `npm run package:dir` then
`git status --short` shows `M package.json`; `git checkout -- package.json` restores it.

## Folding view: resolve exclusive-end offsets with `lastTouchedLine`, never `offsetToLine`

**Invariant:** in `src/renderer/content/foldingRows.ts` / `FoldingView.tsx`, an EXCLUSIVE end offset
(`region.end`, `region.headerEnd`, `row.suffixStart`) resolves to a line through
`lastTouchedLine(starts, exclusiveEnd, minOffset)` (the line holding `exclusiveEnd - 1`), never
`offsetToLine(starts, exclusiveEnd)`, at all three sites (`visibleFoldRows`'s header/end resolution,
`FoldedRowContent`'s `suffixLine`, `FoldingView`'s `expandableAt`). Token lines are indexed by ORIGINAL
source line (`tokenLines[row.line]`), never by visible-row position. A YAML region's end often lands
exactly on the next line's start (the `yaml` package's ranges run through the trailing newline);
jsonc-parser offsets never do, so no JSON test catches a regression. Rationale: docs/ARCHITECTURE.md
"View dispatch and the ContentViewer branch".

**Regression check:** the three dedicated tests in `foldingRows.test.ts`
against real `yamlFoldModel` output (document-boundary `---` preservation,
block-scalar fold-row anchoring, `lastTouchedLine` itself) must stay green;
in the app, collapse the last region of document N in a multi-document YAML
file — document N+1's `---` marker line must remain visible with its own
line number.

## Zoom (`resize-pane -Z`) must not trigger client-size pushes or clobber `visibleLayout`

**Invariant:** four rules keep a zoom to exactly ONE pane SIGWINCH (plain-tmux parity),
in `controlSession.ts` / `ControlTerminalPanel.tsx` / `PaneXterm.tsx`:

1. `syncFromTmux` queries `#{window_id} #{window_layout} #{window_visible_layout}
   #{window_flags}` and folds the REAL `visibleLayout`/`flags`. While zoomed, tmux returns
   the SAVED (unzoomed) layout for `#{window_layout}`; folding it as `visibleLayout` with
   `flags: null` flipped the view zoomed -> unzoomed -> zoomed on every zoom (both panes
   remount each flip).
2. Every client size goes through `sendClientSize`, which skips a size equal to the last one
   sent for that project in the same channel epoch (`lastSentSize`, cleared by
   `resetControlSession`). A same-size `refresh-client -C` on a ZOOMED window is NOT a tmux
   no-op: it unzooms, resizes, re-zooms, so the TUI sees full -> split -> full and redraws its
   whole history at the wrong geometry. `nudgeClientSize` passes `force` (its shrink/restore is
   a deliberate real round-trip) but still records the size; do not route it through the dedupe.
3. `PaneXterm`'s appearance effect applies appearance only when the entry's `appearanceKey`
   (theme|font|size) differs. A zoom flips the PaneTree root and remounts every pane;
   `applyAppearance` drops the shared cell-size cache, whose repopulation fires `cellSizeReady`
   -> `pushClientSize`, a push storm (~4 per zoom). Cold start (empty cache) and real
   font/theme changes still push.
4. `resize-pane -Z` is non-structural: `afterStructural({ push: false })` re-syncs but does not
   `pushClientSize` (host pixels are unchanged).

**Do NOT** remove the dedupe and rely on only some of these: with the dedupe alone the view
strands unzoomed (rule 1 exposes it); with rule 1 alone the redraws remain. Do not "fix" the
-h split rounding case (summed floored pane cols differ from the zoomed fit) by pushing on
zoom; rule 4 sidesteps it and the host ResizeObserver covers real pixel changes.

**Regression check:** `controlSession.test.ts` "zoom-safe sync and client-size dedupe" and
`controlTerminal.test.tsx` "zoom is non-structural and remount-safe" (each mutation-verified).
Live: stream a large redraw in a pane (SIGWINCH-redraw TUI), zoom it; the pane sees one
SIGWINCH and the renderer never commits an unzoomed frame. Design: docs/ARCHITECTURE.md "tmux
control-mode wire rules (invariant)".

## Unified tabs: one strip, two tab types, the strip owns order only

**Invariant:** the `terminal` panel renders `TerminalWorkspace`: ONE strip of terminal tabs
(any backend) and agent tabs (native harness sessions, local or remote). There is no Agents dock panel and no
second strip; a saved layout's `agents` panel is removed by `migrateRetiredPanels` (never by a
`LAYOUT_VERSION` bump, which would discard every layout). A `TabKey` is
`term:<backend>:<epoch>:<id>` or `agent:<id>`; `workspaceTabsStore` holds only the saved order and
active key per project (`agent-cockpit:tabs:<projectId>`, separate from the layout key).
`composeStrip` keeps saved order, appends new keys, and drops a saved key only when every source
owning its namespace is authoritative (loaded AND connected); a tab with a window record
(`WindowRegistry`: every agent tab, every terminal window off the home) keeps its slot whatever a
listing says, and leaves only when its record does. Terminal state stays in the backend
stores (`tmuxStore`, `terminalsStore`, `muxTopologyStore`), read through one `TerminalTabsSource`
per backend that reads stores, never a mounted component.

**Why:** a strip that held terminal state, or pruned against a loading/disconnected list, deleted
agent tabs on a backend sync or forgot the order on reconnect. Control-mode ids repeat across tmux
servers, so every per-tab cache is scoped by project.

**Regression check:** `workspaceTabsStore.test.ts`, `useUnifiedStrip.test.tsx`; live: a window killed
from outside removes only that terminal tab. Design: docs/design/unified-tabs.md "Tab model and strip
composition"; docs/ARCHITECTURE.md "Unified Terminal and Agent Tabs".

## Unified tabs: bodies stay mounted; a hidden host never sizes

**Invariant:** every opened tab body stays mounted and inactive ones get `display:none`. A hidden
host measures 0x0, so every size-producing path treats a zero box as no observation. Only
control-mode calls `isHostVisible` (`src/renderer/terminal/hostVisibility.ts`): it skips
`pushClientSize` and background-tab refresh queueing for a hidden host; session-per-tab and mux
terminals fit only with a non-zero container (`terminalRegistry` `fitTerminal`) and skip a resize
equal to the last size sent (`lastGeometry`).

**Why:** unmounting on a switch loses component-held state (control-mode selection and reattach
listener, the mux's never-reuse-a-key bookkeeping, an agent pane's slot); pushing from a hidden host
shrinks tmux to 0x0 and SIGWINCHes every app.

**Regression check:** `hiddenHost.test.tsx`, `hostVisibility.test.ts`, `terminal.test.tsx`; live: switching
terminal ↔ agent tab sends no same-size push, and a window resize while an agent tab shows sends nothing
until the terminal is shown. Design: docs/design/unified-tabs.md "Panel and bodies".

## Agent consent is enforced in main (`agentConsent`, `consentedRoot`)

**Invariant:** the approval to start a harness in a directory is `agentConsent: {claude, codex, pi, agy}` of
REAL paths in `userData/config.json` (a remote directory resolved on its own host and stored under
`remote:user@host:port:`, so it never matches a local path or another host's), written ONLY by `electron/main/agent/consent.ts` (the
`agent:consent-*` IPC). `settings:set` strips the key from every renderer patch (`withoutConsent`).
`agent:start`, `agent:restart`, every harness terminal window (`guardHarnessSpec`) and Resume of a
recovered harness window call `consentedRoot`: `realpath` once, check, and start the harness in the
RESOLVED path; refusal is `agent-consent-required` before anything spawns. Nothing is written to a
harness's own config or trust list.

**Why:** a renderer check alone (or a check on the unresolved path) lets a renderer bug, a settings
patch, or a symlink swapped after the check start a harness in an unapproved directory.

**Regression check:** `consent.test.ts`, `ipc.test.ts`, `settingsConsent.test.ts`,
`harnessTerminal.test.ts`. Do not add a renderer path that writes `agentConsent` or a spawn path that
skips `consentedRoot`. Design: docs/design/unified-tabs.md "Launch and consent".

## tmux format escaping: `escapeFormat` (`#` → `##`) at every `-c` and user rename

**Invariant:** tmux format-expands a `-c` start directory and a `rename-window` name. Every `-c`
(control-mode `new-window`/`split-window`, session-per-tab `new-session` local and remote, the local
and remote control-mode openers) passes through `escapeFormat` (`src/shared/tmux/commands.ts`), and
every user-supplied control-mode rename is escaped the same way (`escapeFormat` in
`ControlTerminalPanel`, and the control adapter's store-level rename in `terminalTabsSource.ts`). The creation-time
`rename-window '#{b:pane_current_path}'` is a deliberate format and stays unescaped; a pty's own `cwd`
is passed raw.

**Why:** a directory or name containing `#` (`#S`, `#(cmd)`) is otherwise expanded by tmux: wrong
directory, wrong name, or a command run by the format.

**Regression check:** `openerArgv.test.ts`, `tmuxCommand.test.ts` (`-c '/…/C##/##S/##(touch x)/…'`).
When adding a tmux site that takes a path or name, escape it from the start.

## Hand-offs type one safe line through the paste path, and fail closed

**Invariant:** "Type in terminal tab" sends text only when `checkCommandForTyping`
(`src/renderer/workspace/handoff.ts`) accepts it: ONE line (one trailing break dropped; LF, CR,
U+2028/2029, U+0085 refuse), no C0/C1/DEL, no Unicode Cf (bidi, zero-width, tag, BOM), at most 4096
chars; re-checked at send time. Delivery is `PaneRenderer.paste` (the terminal's own conditional
bracketed paste) — NEVER a newline, never our own markers. `terminalInput.ts` refuses a tmux pane in
a mode (copy-mode), a window with synchronize-panes, a mux pane with input broadcast, and ANY state it
cannot read (fail closed; remote session-per-tab therefore always refuses).

**Why:** a newline, a control byte or a hidden format character turns "type at the prompt" into
"execute" or a disguised command; typing into copy-mode or a synchronized/broadcast pane sends it
somewhere else or everywhere.

**Regression check:** `handoff.test.ts`, `terminalInput.test.ts`, `handoffWorkspace.test.tsx`; live: the
command sits at the prompt unexecuted and the approval stays pending. Design: docs/design/unified-tabs.md
"Hand-offs".

## Local soft-disconnect and the renderer terminal epoch

**Invariant:** a local provider's `disconnect()` frees terminals and watch but never leaves
`connected`, so `SessionManager.disconnect` records a local session in `softDisconnected`, pushes
`disconnected`, and `statusOf` returns it (every reader agrees with the push); the next `open()`
reconnects and clears it only after `connect()` succeeded; `closeAll`/eviction clear it. Remote
sessions are excluded (their machine reports the drop; a `reconnecting` remote must not be revived
with `connect()`). In the renderer, `panelDataSync` on the disconnect edge retires the project's
session-per-tab and mux terminals (`terminalEpochStore.retire`) and clears agent tabs and attention,
keeping saved order and drafts; on the next `connected` edge it bumps the project's terminal epoch so
mounted views acquire FRESH entries.

**Why:** without the reported edge the renderer kept panes main had freed; without the epoch bump a
mounted view re-used a disposed registry entry (blank terminal after reconnect).

**Regression check:** `sessionManager.test.ts`, `panelDataSync.test.ts`, `terminal.test.tsx` (retire and
re-acquire). Design: docs/ARCHITECTURE.md "Connection State Machine"; docs/design/unified-tabs.md
"Disconnect and reconnect".

## A project's agent tabs are the app's memory; the helper only holds sessions

**Invariant:** which agent tabs a project has is main's memory, never the helper's list: the version-2
`userData/agent-windows.json` (keyed by host id and agent id, the project a field; `agentWindowFacts.ts` over
`resumeFacts.ts`, read under the project's home host) plus one window record per tab (`agent_cockpit_windows`,
`WindowRegistry`). The older builds' `agent-pane-resume.json` is imported once and mirrored for home-host entries
only; an entry missing from it never deletes a record or memory (older builds drop fields on any write). A broker ends itself when unattached and quiet for its
idle period (30 min default; Preferences `agentIdleMinutes` → launch-spec `idleMinutes`, sent only when non-default,
applies to brokers started afterwards). On a project's own `connected` edge, `SessionRestorer`
(`electron/main/agent/restore.ts`) runs ONE pass per connection **in the background**: `agent:list`,
`agent:status-watch` and `agent:panes-reconcile` start it and never await it, so the tabs appear at once. Each
remembered session whose broker is gone is started again under its **own agent id** (`BrokerAgentManager.revive`, with
`consentedRoot`), resuming the harness session.

**Keep fixed:**
- **Same agent id.** The saved strip order, tab name, permission record and mux pane are keyed by it; a new id would
  orphan all four.
- **Nothing about tabs in the helper.** No tab/panel/order field in broker `meta.json`, the helper protocol or Go.
  `idleMinutes` is the only field this feature adds to the launch spec.
- **"The harness ended" comes only from the helper's answer** (a listing with `exited`), never from
  `view.state === 'ended'`: a lost helper channel ends the view too, and would mark every session of a dropped
  connection `halted` (never started again by itself). One narrow exception: agy's -32002 to a view's own
  `session/load` (it no longer has the conversation) halts the tab, signalled ONLY by the adapter's typed
  `sessionGone()` (never an error's text: a turn error can carry any text) and only when the helper answered the
  listing as the view ended (`viewEnded`'s `known`).
- **"Seen up" is told on the up transition, before the status dedupe** (`noteUp`): `starting → idle` publishes the
  same attention, so a hook behind the dedupe never resets `tries` and a working session is refused after three
  idle ends.
- **Consent refusal writes nothing** (no `halted`, no consent); a failed start writes `halted` and is not retried.
- **Entries leave only by a close** (or when nothing can resume them): `MuxAgentPanes.reconcile` must not prune a
  `tab` entry that has neither pane nor session; that is exactly the case being restored; the window record
  leaves with its entry, never on its own.
- **Restoring is single-flight per agent id.** From the `restore()` call (synchronously) until its start settles, a
  session is `restoring` (`SessionRestorer.restoring`): main shows it link `connecting` + additive `restoring: true`
  (snapshot and status; never `not-running`, so no Restart), its mux pane `live` (never `ended`, so no Resume), and
  refuses Restart, Close and a resume of the same harness session. Every settle (started, failed, not needed, pass
  failed, disconnect) must end the mark and `recheck` the session, or its tab stays "Restoring…" for good.

**Regression check:** `env -u TMUX -u TMUX_PANE npx vitest run electron/main/agent` (`restore.test.ts`, the
"remembered session whose broker is gone" block of `brokerManager.test.ts` over the real helper, `ipc.test.ts`,
`muxPanes.test.ts`, `resumeFacts.test.ts`), the restoring cases in `agentPanes.test.tsx`, `unifiedTabStrip.test.tsx`,
`useUnifiedStrip.test.tsx`, `attentionStore.test.ts`, and `cd remote-helper && go test ./...`; each rule above is
mutation-verified. Live: let a remote project's idle agent session be reaped (or `agent-stop` it behind the app),
reconnect the project: its tab is back in place, resumed, with no message sent. Design:
docs/design/unified-tabs.md "Remembered sessions".

## Agent pane: settings are controls, not slash commands

**Invariant:** in the native agent pane (`src/renderer/agent/`), a harness command that sets a
preference or needs a terminal dialog (`/model`, `/effort`, `/fast`, `/mcp`, ...) is not offered as a
`/` command; what it sets gets a native control (picker, toggle, panel row), the same for every
harness that supports it, applied to the running session only and never written to the
harness's own config. Never hide a command without providing the control. Before adding or hiding
anything, or exploring what an SDK can do, read
[docs/design/agent-pane-controls.md](docs/design/agent-pane-controls.md): the rules, the inventory,
the wiring checklist, the old-host compatibility rules, and the no-quota SDK probe method.

## Agent transcript: scroll anchoring is off while it follows the end

**Invariant:** `AgentPane`'s transcript carries `[overflow-anchor:none]` while `atEnd` (following), and only then.
A project switch remounts the rows and Markdown/code/Mermaid render late; with anchoring on, Chromium moves
`scrollTop` itself as rows above the anchor grow, and that scroll event reads as the reader leaving the end
(`onScroll`: not near, not our pin), so following stopped short and the user had to scroll down on every switch. A
reader who scrolled up keeps anchoring, so late rows above do not move what they read. Do not drop the class or
"fix" a recurrence with another `pinnedRef`-style guard (the earlier one missed this). jsdom has no layout or
anchoring: `agentPanes.test.tsx` pins only the class switch; the real check is
`node scripts/screenshots/verify-agent-scroll.mjs` (built app, faked agent IPC; it fails with the class removed).

## Never `panel.api.setActive()` a Dockview panel that may already be on screen; use `activatePanel`

**Invariant:** Dockview 4.13's `setActive()` on the tab its group already shows renders it again: the content
container removes the panel's element and appends it back in one task, which resets every scroll position inside it
with no scroll event and no size change (Ctrl+` put a following agent transcript on its first row and lost a reader's
place). Activation sites that may hit a shown panel (Ctrl+`, the project-switch restore,
the Panels menu, the All projects area's `openPanel`) call `activatePanel` (`src/renderer/workspace/activatePanel.ts`):
the group only for the shown tab (same `onDidActivePanelChange`, maximized other group left first), `setActive()` for
a hidden one. The preset builders still call `setActive()` (the panels were just added). Do not add a new
`setActive()` site for a panel that can be on screen, and do not "fix" a recurrence inside a panel with another
re-pin: nothing inside can observe this detach. **Regression check:** `activatePanel.test.tsx`,
`globalAreaWorkspace.test.tsx` "showing a panel that is already on screen" (the helper and the Ctrl+`, Panels menu and Attention sites
mutation-verified; the restore site is not) and
`node scripts/screenshots/verify-agent-scroll.mjs` (the Ctrl+` cases fail with the helper reverted).

## A resume reattaches to the live broker holding the harness session (single writer, every harness)

**Invariant:** one process writes a harness session. Codex refuses a second `thread/resume` (`-32600 "thread
<id> already has an active writer"`); Claude refuses nothing, so a second process interleaves writes into one
transcript. A broker keeps running after its view detaches, so `BrokerAgentManager.start` with a `resume` (any
harness) must first look in `agent-list` (`liveHolder`) for a `live && !exited` broker of the same harness, root and
session id on the HOST, whichever project's tab it is (a moved or imported window keeps its origin project; `owner`
says whose tab it is), and attach to the OLDEST one instead of launching. A failed list launches as before, except
for agy (`agyStartDecision`: any root, fail closed; see the agy entries). Do not drop the lookup, key it by project,
limit it to one harness, drop the `exited` filter, or pick the newest. Regression check: the "a Codex resume
of a thread a live session already runs" and "a Claude resume of a session a live session already runs" blocks in
`brokerManager.test.ts` (mutation-verified). Design: docs/design/unified-tabs.md "Launch and consent".

## Fork is a new tab from the source's own record; declaring per-task stop changes Claude's Interrupt

**Invariant:** a Fork (`agent:fork` → `BrokerAgentManager.fork`, `electron/main/agent/fork.ts`) is a NEW agent id,
broker and pane; the source's agent id, session and tab never change. Main takes harness, directory and session
from the source (the renderer sends only a title), re-checks `consentedRoot` for the source's harness and refuses
a root that now resolves elsewhere, forks only an attached, idle session with a conversation (checked again after
the awaits), and writes the source's permissions as the new record (an agy fork: Ask, always, as an agy resume
under a new agent id). Claude forks by the spec field `forkFrom`,
which `BrokerClient.start` must pass on (it rebuilds the spec from a fixed list; once it dropped `forkFrom` and every
"fork" was a plain new session); the helper builds `--resume=<src> --fork-session --session-id=<new>`, never with
`resume`. Codex forks by `thread/fork`; an answer naming the source thread is refused. `agent:fork` answers only once
the fork RUNS; one that ends first is stopped and leaves no tab (`ForkFailed` → `panes.close`), and until it has run
every view starts it as the fork again (`ForkState`), never as a fresh session (a Codex reattach after a failed
`thread/fork` started an empty thread under the "(fork)" tab); the intent goes only after the close completed. A fork
counts as conversed (what restart and restore resume) from its OWN first turn's START, or once a view opened on its
own session id shows a conversation (`talked`), never because its view shows the source's history (Claude writes the
new transcript only with that turn). Gating on the turn's END lost work: a view gone mid-turn left it unconversed,
so a restart re-forked the source and a restore forgot the tab. Until then a restart forks again from the source,
only while that source is idle. The Claude adapter declares `perTaskStopAffordance` (Stop this subagent →
`stopTask`); that makes the binary's Interrupt SPARE running background agents and workflows, so `interrupt()` must
`stopTask` every `local_agent`/`local_workflow` of the last `background_tasks_changed` (not ambient) that the pane
does not show running with its own Stop. One exception: in a view attached again to a running binary it skips a
`local_agent` it did not see start (`seenStarted`; see "A Claude view attaching again trues up its replayed background
subagents" below), which may still run behind a row that reads ended. Do not drop that loop or that skip, widen the
loop to shell tasks, or stop a shown one. The
first client to initialize a binary decides: a binary started by an older app keeps the old Interrupt, and an older
app attached to a binary this app started spares background agents on Interrupt. **Regression check:**
`env -u TMUX -u TMUX_PANE npx vitest run electron/main/agent/fork.test.ts electron/main/agent/host/claude
electron/main/agent/host/codex electron/main/agent/host/broker/client.test.ts electron/main/agent/brokerManager.test.ts
electron/main/agent/ipc.test.ts -t "fork|subagent|Interrupt"` and `src/renderer/agent/forkAndStop.test.tsx` (each
rule mutation-verified). Design: docs/design/agent-pane-controls.md "Fork and stopping one subagent";
docs/design/ui-subagents-area.md "Stopping one subagent".

## A Claude view attaching again trues up its replayed background subagents; it never assumes the binary is gone

**Invariant:** a view attaching to a Claude binary the helper still runs (`broker.fresh === false`) starts at the log
tail and rebuilds the conversation from the stored history. With `resume` set, that replay goes through the adapter's
OWN mapper (`historyEvents(..., { mapper })`) and `endReplay(true)` leaves a running background subagent with no stored
end running; the first `background_tasks_changed` (the snapshot the CLI sends behind a repeated `initialize`) then runs
`ClaudeMapper.trueUp`, once: a row stays running and stoppable only if its task is listed as a non-ambient
`local_agent` (an id the set gives a shell or a workflow ends it); an absent task or an unknown task id becomes
interrupted; a listed agent whose row a stored result completed (moved to the background mid-run) runs again; a listed
`local_agent` with no row gets one keyed by its task id. No set within `TRUE_UP_WAIT_MS` (an older CLI) is
`trueUp(null)`: interrupted, never left waiting. A replay that throws part way restarts the view's mapper (no rows or
task ids it never showed). Task ids come from `task_started` and from a subagent's tool result: the structured
`agentId` live, else a line STARTING `agentId: <id>` in the stored result's text (undocumented; newest row wins);
`task_progress`/`task_notification` fall back to the task id when the tool use is unknown. In such a view Interrupt never `stopTask`s a `local_agent` it does not show
running unless it saw it start (`seenStarted`). A fresh view and a fork's view (its source's tasks) keep the old
interrupted-on-replay pass. Do not replay a reattach through a throwaway mapper, interrupt every replayed running
subagent, or drop the wait. **Regression check:** the "a view attaching again trues up" block of `adapter.test.ts` and
of `history.test.ts` (each rule mutation-verified). Design: docs/design/ui-subagents-area.md "A view that attaches
again to a running binary".

## Pi has no approval step: main decides only whether, where and with which tools it starts

**Invariant:** Pi (`pi --mode rpc` under the helper's broker) asks before nothing and has no sandbox, so the
cockpit's only levers are consent (`consentedRoot`, as for every harness) and the tool level. Every Pi start
(new, restart, restore, level change, terminal view, a reattach) takes the level from the session's permission
record through `BrokerAgentManager.piPermissions`: no entry is full (`tools-configured`), an entry or record file
that cannot be read is read-only with a notice, and the renderer never names a level (`guardHarnessSpec` refuses
one). A level change stops Pi and waits until the helper lists it gone BEFORE the record is written. A read-only
session in which a tool outside `read`/`grep`/`find`/`ls` appears is stopped (`PiAdapter.watch`). The adapter sends
only `PI_COMMANDS` (`prompt`, `steer`, `abort`, `clear_queue`, `get_state`, `set_session_name`,
`get_available_models`, `set_model`, `set_thinking_level`, `get_commands`, `compact`, `extension_ui_response`,
`get_session_stats`, `bash`, `abort_bash`), checked in `PiRpc.send`; never `new_session`, `switch_session`, `fork`, `clone`, `cycle_*` or a settings
setter (`set_auto_compaction`, `set_auto_retry`, `set_steering_mode`, `set_follow_up_mode`). `bash` runs a command
with no sandbox WHATEVER the tool level (probed: also with `--tools read,grep,find,ls`), so it is sent only by
`PiAdapter.shell` for the user's own typed `!command`: confirmed per command in the pane (`ShellConfirm`), main's
`agent:shell` requiring `confirmed: true`, `checkShellCommand` (one line, no control or invisible character) and
`consentedRoot`, and refused at the read-only level (the adapter, the host via `capabilities.shell.refusal`, the
pane) and while a run or a compaction goes; never from a model, the transcript or a queued message (the `send` op
is text). `abort_bash` goes on every Interrupt (the host forwards an idle one: `interruptsWhenIdle`) and every
Close tab (`stopSession`); the hour limit holds only while the view that started the command is attached, so a lost
view's command runs until it ends or one of those reaches Pi. Send now (`steer`) is refused while it runs. `get_session_stats` (a
read) feeds the usage meter; Pi's cost is drawn only when the host's `harness.yaml` has a `pi` section naming `cost`
(`usageShownFor`), never by default (docs/reference/harness-yaml.md). `set_model` and
`set_thinking_level` are session only (over RPC Pi writes no settings for them; it records the change in the session
file); a typed `/model` or `/thinking` runs through the picker, never as text. Pi accepts ANY level and clamps it
silently, so the adapter offers and accepts only the levels computed from the model object, and shows the level
`get_state` reports after a pick. `compact` runs only while no run goes (Pi's `compact` aborts a running one first)
and is a turn of its own until `compaction_end`; Pi answers it only after the summary (a model call, past main's
15 s reply timeout), so the command returns at `compaction_start` and only `compaction_end` tells the outcome.
`steer` (Send now) is refused during it, because Pi holds a steer sent outside a run until some later run. Pi
echoes an accepted prompt or steer with templates and skills expanded, so the echo is matched by ORDER, never by
text, and a handled or refused one expects none. Every start
names the session with `--session-id <uuid>`, never `--session`. Starts of one Pi session id are serialized in main
(`oneStart`) on top of the live-holder lookup, because Pi refuses nothing.

**Regression check:** `env -u TMUX -u TMUX_PANE npx vitest run electron/main/agent/piManager.test.ts
electron/main/agent/host/pi src/renderer/agent/piModel.test.tsx src/renderer/agent/piControls.test.tsx src/renderer/agent/piStatus.test.tsx src/shared/agent/limitItems.test.ts
src/renderer/agent/shellEscape.test.tsx src/shared/agent/shell.test.ts electron/main/agent/ipc.test.ts` and `cd remote-helper && go test -run 'Pi' ./...`
(each rule mutation-verified). Design: docs/design/agent-pane-controls.md "Pi tool access", "Pi model", "Pi thinking, commands, compact and
Send now", "Shell escape"; the full Pi
surface and what each excluded command would need: docs/design/agent-harness-inventory.md "Pi vs the cockpit
invariants".

## A Codex review is one run with an inner turn; its branch and commit are checked by us

**Invariant:** a typed `/review` is a message to the host queue and a `review/start` in the Codex adapter (`send` →
`startReview`), never a host op. Codex (probed, 0.178) runs the review as an INNER turn (`turn/started` with
`rootTurnId` = the review's turn) while items and `turn/completed` name the review's turn: the adapter keeps ONE run
under the review's turn id (`innerTurn`, no second `started`; only a `turn/started` whose `rootTurnId` is the running
or starting review counts) and `turn/interrupt`s the INNER id (`activeInner`; codex refuses the outer one). BEFORE the
inner turn starts codex refuses EVERY interrupt ("no active turn to interrupt"), so a Stop then stays latched
(`interruptTurn` returns early) and the inner `turn/started` sends it; an approval of the inner turn is declined on
Stop. Steering into a running review is refused. Codex accepts ANY branch text (`-x` probed), so
`parseReviewCommand` refuses a branch that starts with `-` or is no ref name and a commit that is not hex, before
anything is sent; a Permissions change still waiting that is stricter in policy, sandbox OR reviewer refuses the
review (`review/start` takes no permissions). **Regression check:** `env -u TMUX -u TMUX_PANE npx vitest run
electron/main/agent/host/codex` (each rule above mutation-verified, including each of the three permission
comparisons). Design: docs/design/agent-pane-controls.md "Codex review, turn diff and reasoning summary".

## Rewind: main dry-runs, confirms itself and re-checks; the adapter dry-runs again; points go by a per-send token

**Invariant:** `agent:rewind` (`runRewind`, `electron/main/agent/rewind.ts`) names only the pane and a point, one
rewind per pane at a time. Main checks its own view (attached, idle, nothing pending or queued, the point on a user
row), consent and holders, then the host op `rewind` `preview`, then its own native dialog (`confirmRewindDialog`,
Cancel the default and the dismiss), then all checks again, then `apply` with the preview as `expect`. Holders: any
project's live broker, another view, a starting resume, a remembered tab of the session under ANOTHER agent id, and a
cockpit-mux terminal tab started on it (`terminalSessions`, any project; unreadable refuses); the dialog carries the
delete dialog's terminal-tab caveats (`caveatLines`), since session-per-tab and self-reached sessions are not seen.
`agentWindowFacts.heldSessions()` lists a home-host tab twice (the store and its legacy mirror), so tabs are told
apart by agent id, never counted (an entry with no agent id counts as another tab; unreadable refuses). Claude files
must lie inside the consented root (this machine: through real paths; something at a path with no real path, such as
a dangling link, refuses). The adapter's apply dry-runs again and refuses a different outcome before changing anything
(Claude `rewindFiles` has no "apply what I previewed"; Codex has no dry run, so its preview is the session's own
`TurnOrder`). The host refuses the op unless idle with nothing waiting or queued (codex's `thread/revert` interrupts a
running turn, probed) and, during an apply, holds the queue and refuses compact and goal. The apply has its own
120 s reply timeout; a sent apply with no answer (timeout or closed connection) is `REWIND_UNANSWERED`, reported as
an unknown outcome, never as a refusal; so is a Codex `thread/revert` codex never answered (`CodexNoAnswer`: its 60 s
request limit or a gone app-server, never "Codex did not rewind"), after which the adapter reads the thread's newest
turn, reconciles `TurnOrder.afterUnanswered` and sends no other rewind until `thread/reverted` or a new view. A LIVE
point reaches its row only through the token the host hands `send` (`at`, the sequence of that message's `user`
event): the adapter reports `rewind-point` with that `at`, and the host publishes it only for an `at` still awaited,
once. Never stamp "the last message sent": a Codex point arrives with the `turn/start` answer, after the next queued
message may already have been sent. History rows carry their point on the `user` event itself (Claude's stored uuid,
the Codex turn id of a row that starts its turn). Claude's point is the `uuid` on its `SDKUserMessage` (also the
transcript uuid and checkpoint key; Send now gets none). Checkpointing is on at every Claude start, with no opt-out in
the app (`enableFileCheckpointing`, and `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING` in the helper's `claudeFixedEnv`,
pinned by `claude-broker-argv.json`): a user-level `fileCheckpointingEnabled: false` does NOT apply to an SDK session
(only an administrator's does), and backups are written on remote hosts too. Checkpoints cover only edits made by
Claude's file tools, never a shell command's change: the dialog must keep saying so. Do not add an opt-out or drop
the variable without the owner's decision. **Regression check:** `env -u TMUX -u TMUX_PANE npx vitest run
electron/main/agent/rewind.test.ts electron/main/agent/rewindFacts.test.ts electron/main/agent/rewindHold.test.ts
electron/main/agent/ipc.test.ts electron/main/agent/host/sessionRewind.test.ts electron/main/agent/host/claude
electron/main/agent/host/codex src/shared/agent/hostProtocol.test.ts src/renderer/agent/rewind.test.tsx` and
`cd remote-helper && go test ./...` (each rule above mutation-verified). Design: docs/design/agent-pane-controls.md
"Rewind".

## Archive and delete of an earlier session: held means held by ANY project; main confirms a delete itself

**Invariant:** `agent:session-action` (`runSessionAction`, `electron/main/agent/sessionActions.ts`) refuses any
action on a session held anywhere in the profile, never only by the acting project. Holders: every broker the
helper lists (`brokerSessions`), every remembered agent not closed of every project on every host
(`agentWindowFacts.heldSessions`, wired as `agentHeldSessions`), every harness window of the local cockpit-mux daemon
of every project (`muxHarnessSessions`, wired as `agentTerminalSessions`: the window's `resume_spec`, live or
recovered, until its tab closes), and a resume starting (`resumeStarting`). Per project is wrong: Claude's SDK lists
and deletes, with `{dir}`, the sessions of every git worktree of the directory's repository (probed).

**Fail closed:** everything is refused when the helper cannot list, `heldSessions` throws, or the daemon answers but
cannot be read (a reply error, a 5 s timeout, a missing or non-list `sessions`/`windows`/`panes`, a session without
its project, a spec naming no harness and session, a socket error other than ENOENT/ECONNREFUSED). The daemon must
prove it keeps specs (an empty `pane.respawn` refused "command is required"; "unknown mux operation" is
`MuxSpecUnsupportedError`). Before handing off from a daemon it cannot prove, the app's live upgrade
(`liveUpgradeLocalMux`) writes `spec-unproven-panes.json` (no marker written: no handoff), and the gate refuses
(`MuxPreSpecWindowsError`) while a recorded pane remains; a reused pane id may over-refuse, never miss. A memory entry the
store cannot read still counts when it names a harness and a session. The list says why (`actionsUnavailable`). A delete happens only after main's own native dialog (`confirmDeleteDialog`: Cancel the
default and the dismiss, only "Delete permanently" deletes), then holders are checked again; the renderer has no
`confirmed` flag. The dialog names what main cannot see (`TERMINAL_STANDING_CAVEAT` always, `terminalCaveats` per
condition). Codex acts only on a thread `thread/list` returns for the directory; Pi's list is read only for a
directory `consentedRoot` accepts. Do not let the gate start a daemon or read its `state.db`, skip the upgrade
marker, or hand off without it.

**Regression check:** `env -u TMUX -u TMUX_PANE npx vitest run electron/main/agent/sessionActions.test.ts
electron/main/agent/sessionHold.test.ts electron/main/agent/ipc.test.ts electron/main/ipc/agentHoldWiring.test.ts
electron/main/agent/terminalHolds.test.ts electron/main/providers/local/muxHarnessWindows.test.ts
src/renderer/agent/AgentLauncher.test.tsx electron/main/providers/local/callbackInjection.test.ts
electron/main/providers/local/openerArgv.test.ts electron/main/providers/local/terminalPaneState.test.ts
electron/main/agent/host/codex electron/main/agent/host/claude/history.test.ts` and
`cd remote-helper && go test -run 'Pi|Thread' ./...` (terminal-window rules over the real reader and a Unix-socket
fake daemon, `providers/local/fakeMuxSocketDaemon.ts`; each rule mutation-verified). Design (every caveat, the
residuals and why each source counts): docs/design/agent-pane-controls.md "Earlier sessions: archive, delete and
Pi's list".

## MCP input: the user sees the checked address apart from the server's text; `@` search is the helper's, never codex's

**Invariant:** an MCP URL elicitation's address is checked by `checkExternalUrl` (`https:`, or loopback `http:` only
for a session on this computer; no credentials; printable ASCII, punycode flagged) and travels as the approval's own
`link` field, which `PendingCards` draws apart from and ABOVE the server's text (`detail` is only the server's
words). Never put the address, or an "Opens:" line, back inside `detail`: a server can write a fake one and push the
real one out of view. It opens only by main's `shell.openExternal`, on the user's click; the server hears `accept`
only after the page opened. The address is never in a log line, notice, error or file (an origin at most,
`withoutUrlDetails`). Every server string goes through `cleanServerText` (`\p{Cf}`, blank letters, surrogate-safe
clip). An `@` mention is searched by the helper's `agent-files` (`remote-helper/agent_files.go`: never lists or
follows a link, no dot-names except `filesDotAllowed`, no colon, VCS and `node_modules` skipped, bounded) and main
re-checks every path (`checkMentionFiles`, `MENTION_DOT_ALLOWED`). Do not switch to codex's `fuzzyFileSearch`
(probed on 0.178: follows a linked directory out of the root, lists `.git` internals). Claude's CLI EXPANDS a sent
`@path` (reads the file) unless `client_composed`, so what the list offers is what the harness reads. Claude's
`mcpAction` must refuse `sign-in` (an unknown action once fell through to Disable). **Regression check:**
`env -u TMUX -u TMUX_PANE npx vitest run electron/main/agent/host/elicitation.test.ts electron/main/agent/host/claude
electron/main/agent/host/codex electron/main/agent/host/broker/client.test.ts src/renderer/agent/mcpAndMentions.test.tsx`
and `cd remote-helper && go test -run AgentFiles ./...` (the rules mutation-checked are listed in docs/TEST_PLAN.md
"MCP sign-in and input"). Design: docs/design/agent-pane-controls.md "MCP sign-in and input", "File mentions".

## A window move re-stamps the attach owner, never re-creates a moved key, and leaves the old file at the origin

**Invariant:** the daemon's `window.move` clears the moved panes' attach owner (`clientID`/`clientKind` in
`Operations`, and the server's owner table entries the SOURCE project stamped: `forgetMovedOwners`), or the target's
first attach is a steal that closes the source project's whole connection (each local project has its own). The old
project's `RemoteMuxTerminalManager` keeps a moved key in `movedAway` and refuses to create it again (a remount there
would start a second shell under the same key in another project); its own inventory, read first, attaches it when it
moves back. An agent window move writes only the record and the tab memory: the older builds'
`agent-pane-resume.json` keeps the tab under its ORIGIN (`originProjectId`, the project its broker stores; an older
build attaches only to a broker of the section's project), and facts an older build learns come in through that
section. Do not mirror a moved entry under its current project, write anything on the host, or move a window's host.
**A move never allocates a session id.** A target with no session gets one whose id a pane or catalog row already
carries (a whole session keeps its own id and changes project; a split-off window takes its lowest pane's runtime id).
An allocated `session-<next>` that no pane carries is handed out again by the next `session.create` after a live
handoff into a binary that reseeds from pane ids: two projects then share a logical id and the catalog row is
re-stamped to the other project. A JOIN can still leave a logical id above every pane id (the target's root pane
closes later), so `PrepareHandoff` then sends manifest version 7, which every older binary rejects (fail closed: the
running daemon keeps serving; an older app build cannot connect to that mux meanwhile). Do not drop that version
selection or let an older version number carry that state. The Run panel's tty (key `run`) is never moved, listed for a delete or recorded (`private_keys`; a
`movedIn` record of `run` would redirect every other project's Run `cockpit open`). **Regression check:** `go test
-tags libghostty ./daemon -run TestWindowMove` in `cockpit-mux`, `env -u TMUX -u TMUX_PANE npx vitest run
electron/main/agent/agentWindowMove.test.ts electron/main/providers/remote/muxTerminal.move.test.ts
electron/main/windows` and `npm run test:compat` (each rule mutation-verified). Design: docs/ARCHITECTURE.md "Moving
Windows Between Projects".

## Mux legacy recovery record: every destroy path reaps it; a compatible one never blocks

**Invariant:** the daemon's pre-catalog `keyframes` record is mirrored by logical `session-1` and is
outside the catalog cascade, so every explicit destroy of that pane (`session.destroy` AND
`window.destroy`, how a tab closes) reaps it in `destroyManagedSessionLocked`. A compatible leftover
loads as read-only `recovered-session` and must NOT refuse creates (it once refused every terminal on
the host with "mux session already exists"); the daemon reserves `session-1` while it is loaded so
nothing new mirrors into or reaps it. A diagnostic record (forced boundary, other engine, bad catalog)
still refuses every create (`ErrRecoveryConflict`), is listed with its diagnostic, and main maps the
refusal to `MuxRecoveryConflictError`; it is cleared only by an explicit destroy of
`recovered-session`, never automatically. A new destroy path must call `destroyManagedSessionLocked`.
**Regression check:** `go test -tags libghostty ./daemon -run 'TestCompatibleLegacy|TestWindowDestroyOfPrimary|TestPersistentOperationsRejectsDiagnosticRecoveryRecords'`
in `cockpit-mux` (each rule mutation-verified). Design: docs/ARCHITECTURE.md "Legacy single-pane
recovery record".

## Remote mux daemon start: a socket file is not a running daemon

**Invariant:** `ensureDaemonCommand` (`providers/remote/mux.ts`) removes the mux socket only when `MUX_DAEMON_PGREP`
positively finds no daemon (a failed or timed-out `pgrep` is unknown), a connect to it is refused (stderr only:
zsh MULTIOS), and the home's `host-name` is absent or this machine's `uname -n` (a `$HOME` shared over NFS). It
never starts a daemon while one is alive; with no socket it also starts when `pgrep` is unknown (the old fallback).
A host reboot leaves the socket. The daemon guards itself too (`cockpit-mux/daemon/socket_guard.go`): under a `flock` on
`<socket>.lock`, taken before any side effect on the home, it removes an existing socket only when a connect is refused
(3 tries); a connect that answers exits 3 (`ErrDaemonRunning`), any other outcome exits 4 (`ErrSocketStateUnknown`), and
neither removes nor writes anything. Do not move the guard after `recordDaemonSourceHash`/the store open, or drop the
lock or the re-probe in `StartGuard.Listen`. The shell's own stale-socket `rm` runs outside that lock, so two app
processes (dev and packaged) racing right after a host reboot can still orphan a daemon (narrow; documented, not
closed). **Regression check:** `mux.test.ts` "ensureDaemonCommand (real shell)",
`go test ./daemon -run 'Listen|StartGuard|ConcurrentStarts|SocketGuard'` and `go test ./cmd/cockpit-mux -run
SecondDaemonStart` in `cockpit-mux` (each mutation-verified). Design: docs/ARCHITECTURE.md "Cockpit-mux backend
(macOS/Linux)".

## Host/project model tables: create-only, no foreign key to old tables, no flag in `config.json`

**Invariant:** the host and project model migrations (`0015`..`0019`, `electron/main/store/migrations.ts`) only
`CREATE TABLE/INDEX IF NOT EXISTS`; they never alter, copy into or delete from an existing table,
and no new table has a foreign key to `agent_cockpit_projects` or `agent_cockpit_notes`. New flags
go to `agent_cockpit_model_meta`, never `config.json`. `getDb()` takes the verified backup
(`store/backup.ts`) BEFORE `runMigrations` when `0015` is not recorded; each attempt gets its own
directory and a failed one is kept, never reused or deleted.

**Why:** an older build opens the same profile. `foreign_keys` is ON, so an FK (with or without
cascade) makes its project removal fail or delete window records; every older build's settings save
drops `config.json` keys it does not know; `VACUUM INTO` refuses an existing target.

**Regression check:** `env -u TMUX -u TMUX_PANE npx vitest run electron/main/store` (static
create-only test, `step4Migration.test.ts` per older-build vintage, backup suite) and `npm run test:compat` (older builds' own
store code on a migrated profile; each rule mutation-verified). Design: docs/DESIGN.md "Projects and
windows (persisted data)".

## A native listener on a controlled input must never set React state on `input`

**Invariant:** the agent composer's textarea is controlled (`value={draft}`). A native `input` listener added to it
that sets state (`useFileMentions` once did, for the caret) runs BEFORE React's root `onChange` dispatch; a real
browser flushes that state in a microtask between the two, which re-renders the box with the OLD draft, so React sees no
change and `onChange` never fires: typed keys and pastes were dropped on every pane with `fileMentions` (then Claude
and Codex; agy has it too), while Pi and terminals worked. jsdom runs no microtask between listeners, so ordinary tests pass.
Read the caret from the `[draft]` effect (already done) and from `select`/`keyup`/`click`/`focus`, never `input`.
**Regression check:** the "not undone by a state flush" test in `mcpAndMentions.test.tsx` (an `act` listener stands in
for the microtask; fails with `'input'` back in the list); live: type and paste fast in a Claude pane.

## Pi lists only the models whose key the APP's environment has (not your shell's)

**Invariant:** the Pi model picker shows `get_available_models`, and Pi hides a provider whose `models.json` `apiKey`
does not resolve. A key written `$NAME` resolves from the environment of the process that starts Pi: the cockpit's own
(local) or the remote account's non-interactive ssh environment (the helper's `piEnv` keeps it as it is). A variable
exported only in `~/.zshrc` is therefore missing there although a terminal `pi` has it, so "the CLI shows both models
and the pane shows one" is an environment difference, not a picker bug. The cockpit never reads or writes Pi's files.
**Check first:** `env -i HOME="$HOME" PATH="$PATH" pi --list-models`; fix in the user's setup (literal `apiKey`, or the
export in `~/.zshenv`, per host). Details: docs/design/agent-pane-controls.md "Pi model".

## Terminal scopes: a scope id reaches only terminal and mux calls, never a project lookup

**Invariant:** a project's attachment to a host other than its home is a `SessionManager` session keyed
`projectId NUL hostId` (`src/shared/hostProject/scope.ts`; the home scope id IS the project id), built with
the REAL project id and `attachment: true`. Only the terminal and mux channels resolve one
(`terminalProviderFor`); `providerFor` and every `projects:*` call refuse it (`ScopeNotAProjectError`), so no
read, tmux control call, agent call or project action reaches an attachment and none ever needs a tmux control
session. `listOpen()` is home sessions only; `activate`/`navigate` refuse a scope. An attachment holds no home
location and serves NO terminal callback, local or remote (`callbackHooksFor`: no socket bound or injected, no
request handled as the home project); its status goes on `evt:scope-status`, never `evt:status` (the
renderer's session store, `panelDataSync` and the inbox key by project id). The home's teardown never ends an
attachment's panel hold or terminals, and the reverse. Its spec is resolved again from its host and directory
whenever its provider is rebuilt (never a cached address), a host address edit disconnects and closes it
(counted in the preview's `disconnects`; one that opens during the disconnect rounds refuses the edit), and
`attach` returns only once it is `connected` (a connect in flight is waited for, never evicted; an attachment's
wait ends when the session is closed or evicted, so a connect that never settles holds nothing). A host listed
only for other projects' windows refuses an address edit (its address lives in their records). The Settings mux
shutdown holds and latches attachments like home sessions. A
terminal window off the home is made only under Cockpit mux (`second-tmux-host`); a harness terminal off the
home is refused. A mux terminal record of an attachment is ONE record per window (matched by any of its pane
keys, `backend_ref` follows the window), added on a listing, DELETED only after the daemon destroyed the window
on a user close; `windows:forget-terminal` only marks it `closed_at`, only when the host is KNOWN unable to
destroy the window (the attachment not connected, or a complete listing since it connected no longer shows it;
not yet listed is `unknown`, refused), and a closed-marked record is never recorded again, rewritten, made a tab,
attached by `nav:set` or counted as a host use (`hostUsesOn`). Pane keys seen together are memory only (see
ARCHITECTURE.md for what a restart loses). Never persist a scope id, use it as a
`localStorage` key or put it raw in a message (`describeScopeId`: no NUL); `scopeProjectId` is the only way
back to the project.

**Renderer:** an attachment's body (`ScopedTerminalPanel`) keys every terminal/mux call, store slice and
mux tab-action registration by the scope id and takes `projectOfScope` for everything that means a project
(projects store, strip registries, failure reports). Its teardown runs on ITS OWN `evt:scope-status` edges
(`windows/scopeStatusStore.ts`), never through `panelDataSync`. A strip tab of a window off the home is
`term:host:<hostId>:<recordId>` (the record id: never a scope id, which holds a NUL, in a key or the DOM),
dropped only once main's records were read under Cockpit mux. A key belongs to the body it was typed in
(`data-terminal-scope-body`), and a hidden body takes no automatic focus (`active`).

**Regression check:** `env -u TMUX -u TMUX_PANE npx vitest run src/shared/hostProject/scope.test.ts
electron/main/providers/sessionManager.scopes.test.ts electron/main/ipc/scopeWiring.test.ts
electron/main/windows electron/main/providers/sessionReaper.test.ts electron/main/hosts
electron/main/providers/attachmentCallback.test.ts electron/main/providers/registry.test.ts
electron/main/store/hosts.test.ts
src/renderer/windows src/renderer/terminal/scopedTerminalPanel.test.tsx
src/renderer/workspace/offHomeStrip.test.tsx src/renderer/workspace/offHomeWorkspace.test.tsx` (each rule
mutation-verified). Design: docs/ARCHITECTURE.md "Windows on Other Hosts".

## agy: `session/set_config_option` sets only model and thinking; a mode inside `configOptions` is a mode report

**Invariant:** agy changes its permission mode through `session/set_config_option` with `configId: mode` and sends
no `current_mode_update` for it (probed). So the cockpit sends that method ONLY for `model` and `thought_level`, checked
twice: the adapter's client (`acp/client.ts` `checkConfigParams`: exactly `sessionId`, `configId`, `value`, a string)
and the helper proxy (`remote-helper/agent_acp.go` `acpConfigIDs`, params rebuilt, `mode` and every other id refused
with -32014). The mode inside any `configOptions` (a `config_option_update`, a config answer, the state line's config)
is a MODE REPORT under the unrequested-mode rule (`adoptConfig`): a looser one ends the session, a stricter one is
adopted, a reflected or replayed one only sets the replay mode. A config ANSWER is adopted in `onSettled` (stream
order, like `setMode`), never after the `await`: a level answer in the same chunk would otherwise move the applied
mode first, so the pick's stale mode reads as looser (a false stop) or stricter (adopted, then the real report stops
the session). The helper keeps its tracked mode and the config's
mode as one (`takeConfigLocked`/`setConfigModeLocked`), and names the forwarded ids in the state line (`configIds`);
the adapter counts the state's config mode only when `configIds` is present, since an older helper's config goes stale.
The model and thinking chosen live in app memory (`userData/agy-session-choices.json`, by agy session id), never in
agy's config, and are set again after every load. Do not add `mode` (or any id) to either allowlist, switch to
`session/set_model`, drop the config-mode read, or adopt a config answer after its `await`. **Regression check:** `env -u TMUX -u TMUX_PANE npx vitest run
electron/main/agent/host/agy electron/main/agent/host/acp` and `cd remote-helper && go test -run Agy ./...` (each rule
mutation-verified). Design: docs/design/agent-pane-controls.md "Antigravity (agy) levels".

## Known upstream noise

Radix Select (`@radix-ui/react-select` 2.2.6, latest as of writing) logs
`Warning: Each child in a list should have a unique "key" prop. Check the
render method of Select.` for every Select rendered in the Preferences dialog.
The cause is inside the hidden form-support `BubbleSelect` in the Radix bundle:
it passes a literal 2-element JSX children array (`[option-or-null,
Array.from(nativeOptionsSet)]`) without keys on either element. This is not
fixable at our layer; our `src/renderer/ui/Select.tsx` already de-dupes and
keys its visible options. Treat it as upstream noise until Radix patches it.

## Known issue: control-mode tight-split ghost `%`

Accepted as a known issue (not fixed for now).

In the control-mode terminal panel, dragging a split separator small enough
that one pane is roughly the width of the prompt produces zsh's `%`
missing-newline marker on the next prompt. Root cause is independent
rounding by three layers — React flex (pixel weights), xterm.js FitAddon
(`floor((pane_px − ~22px chrome) / cellW)`), and tmux (cells divided by
layout ratios with its own rounding). At normal pane sizes these agree
within ±1 cell (invisible); at tight pane sizes ±1 cell is the prompt's
worth of width, and the wrap exposes the `%`.

Every compensating push strategy explored either drifts the same way
under `floor()`, self-loops when triggered by tmux's layout-change ack
(tmux normalizes pane sizes slightly differently each iteration so `===`
dedupe doesn't catch it), or fires before xterm refits and pushes stale
`term.cols`. Per-pane `resize-pane -x N -y M` after each fit would
side-step it but adds cascade risk + IPC chatter on every drag. The
current state (`pushClientSize` on host RO / cold-start / font / structural
commands, with `clientCells` summing live `term.cols` + tmux separators)
is the best stable compromise.

Mitigation: resizing the panel/window forces a clean `pushClientSize`
through the host ResizeObserver and clears the ghost.
