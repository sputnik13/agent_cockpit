# agent_cockpit — Critical Learnings

Repo-specific lessons agents must apply without rediscovering. Keep entries
short, actionable, and rooted in concrete code paths. Add an entry only when a
non-obvious bug class was found that future changes could re-introduce.

## Normal development preserves the historical development profile

**Invariant:** `npm run dev` is the normal development launch and must use the
historical persistent Electron `userData` profile derived from the package name
`agent-cockpit`, plus the default persistent mux resources. This
intentionally differs from the packaged app's `Agent Cockpit` profile because
existing development projects are stored under the historical name. Do not
pass a temporary `--user-data-dir` or redirect profile/session storage in the
default dev command. Do not migrate, replace, or delete either profile without
explicit authorization.

Development and test launches that need isolation must use an explicit
isolated command or option, with a temporary profile and mux home owned only by
that invocation. Such a launcher marks the run with `AC_ISOLATED_RUN=1` beside a
non-empty `COCKPIT_MUX_HOME` (`electron/main/isolatedRun.ts`: the marker without a mux
home is not isolated; any run that STARTS with the pair is, packaged or not; nothing else
marks a run isolated, no other variable and no command-line switch). Main reads the
marker once (`readIsolatedRun`) and removes `AC_ISOLATED_RUN` from its own environment,
so its daemon, panes and agent hosts do not inherit it; `COCKPIT_MUX_HOME` stays. An
isolated run stops on quit only the agent hosts it started (`createIsolatedQuitGate`),
and keeps its logs under its own profile (`applyRunLogsDir`, also for any
`--user-data-dir` run). `scripts/run-dev.mjs` drops the marker for `npm run dev` and a
persisted isolated run. Process cleanup
must be scoped to processes and temporary resources created by that isolated run;
never remove or replace an existing user profile, `store.db`, settings file, or
persistent session data during normal development startup or shutdown.
**Regression check:** `npm run test:dev:supervisor` (a normal and a persisted
launch carry no marker even when the caller's environment has one),
`node scripts/test-isolated-run-guardian.mjs` (the guardian reaps the run's own daemon and
leaves a process outside the run alone) and `isolatedRun.test.ts`.

## GUI launches need an explicit PATH bootstrap (br and the harnesses by bare name)

**Invariant:** main spawns `br` (`beads/runner.ts::runBr`) and the harness CLIs (`claude`, `codex`, `pi`, `agy`
under `agent/host/`, and the local helper's broker runs `claude` from the same PATH; the app ships no Claude CLI)
by bare name; a Dock/Finder/Spotlight
launch has launchd's minimal `PATH` (no Homebrew, no `~/.local/bin`), so they fail ENOENT while a
terminal launch works. `bootstrapPath()` (`electron/main/pathBootstrap.ts`) MUST stay the first step in
`app.whenReady`, before any spawn: login-shell `PATH` (`$SHELL -ilc`, marker-delimited), plus
`staticPathDirs()`, deduped in order; `runBr` ENOENT appends the effective PATH via
`resolveBin('br')`. Do not move it after IPC/session wiring or spawn tools at module top level.
**Regression check:** a packaged app launched from the Dock on a host with `br` only in
Homebrew/`~/.local/bin` loads task-detail comments. Design: docs/ARCHITECTURE.md
"Configuration and Environment Contracts".

## Dev-environment memory cap (systemd-scope): one scope, the mux daemon as its payload

**Invariant:** the remote dev-env `systemd-scope` cap (`SystemdScopeLauncher` /
`systemdScopeWrap` in `electron/main/providers/remote/envLauncher.ts`) starts the
host's Cockpit mux daemon (`EnvLauncher.wrapDaemonStart`, used by
`RemoteMuxLauncher.ensureDaemon`) inside `systemd-run --user --scope
--unit=cockpit-devenv … -p MemoryMax=NM -p OOMPolicy=continue`. The daemon spawns its
panes itself, so every pane is in the scope's cgroup; no bus denial is needed (the user
bus stays in every pane's environment). **`OOMPolicy=continue` is required:** the
default scope OOMPolicy marks the scope `failed` on a cgroup OOM and tears down the
WHOLE daemon (every pane on the host dies); `continue` lets the kernel OOM-kill only the
offending process(es) (`MemoryOOMGroup` defaults to no) and keeps the daemon and the
other panes alive. One scope, one `MemoryMax`, one payload: never start a second scope
or a second payload.

**Where OUR daemon runs decides, never "a daemon runs":** `MUX_DAEMON_PGREP` finding a
daemon only says one of this user and home runs somewhere. After preflight the scope
probe (`scopeStateCommand`/`parseScopeState`) compares each daemon pid's
`/proc/<pid>/cgroup` with the unit's `ControlGroup`: `inside` (the unit or below it),
`outside`, `none` or `unknown`. Only `inside` pushes the current limits
(`systemctl --user set-property --runtime cockpit-devenv.scope MemoryMax=… TasksMax=…`,
best-effort, WARN on failure, nothing restarted) and logs "capped". A daemon `outside`
the unit (started before the cap, or while the unit was held) is an uncapped leftover:
WARNed on EVERY host connect (each `ensure()`) until it is restarted, never killed, and nothing is pushed onto
a unit it is not in (that unit may be foreign). `unknown` WARNs and pushes nothing.

**A scope held by something else is never stopped, and a daemon start never fails on
it:** every daemon start after a passed preflight decides when it runs
(`scopedDaemonStart`: `sh -c` that `exec`s the daemon plainly when the unit is already
active, else through `systemd-run --unit`), because `systemd-run --unit` fails on an
active unit and the host would get no terminals. So a held unit (an older build may have
left its own payload there) means an uncapped daemon with a WARN naming the unit (counted
in the status bar's problems), on this host connect and every later one. Do not add a kill, a
confirm-then-stop, or a connect failure here, and do not read `daemon=1` as "the scope is
ours". A connect never probes or stops a terminal backend. `devEnv.mode` is
`systemd-scope` (the cap) or `none`; any other stored string, an older build's value
included, reads as `none` (`normalizeSettings`).

**Granularity:** the cap is **per-host** (one mux daemon per host serves every
project), so the default cap (32 GB, or 50% of host RAM if smaller; `TasksMax` 4096)
is a shared ceiling across all projects on the host, not per-project.

**Regression check:** `envLauncher.test.ts` (each rule mutation-verified); live on a
lingering-enabled Linux host, after a fresh connect `cat /proc/<pane_pid>/cgroup` for a
mux pane MUST contain `cockpit-devenv.scope`; a memory bomb in a pane must OOM-kill only
that process (`memory.events` `oom_kill>0`, `oom_group_kill=0`) with the scope staying
`active` and other panes alive. The cap only binds a FRESHLY started daemon: to re-cap a
running one, stop that host's mux daemon and reconnect.

## Settings writes merge into a fresh read; one process per profile; the terminal backend is a constant

**Invariant:** `ConfigStore.save` (`electron/main/config.ts`) sets ONLY the patch's keys on a FRESH read of
`config.json` (shallow, then normalized; atomic per-write temp + rename), never the process's cached copy; `loadSettings` re-reads the file
when its inode/size/mtime changed. An unparseable file is copied to `config.json.unreadable-*.bak`
before a save replaces it. `claimSingleInstance` (`electron/main/singleInstance.ts`) takes Electron's per-userData
lock at module load; a later launch on the profile focuses the first and quits, starting nothing; a lock holder whose
startup throws releases the lock and quits (`abandonStartup`). Cockpit mux is the only terminal backend:
`terminalBackend` is a constant legacy mirror (`LEGACY_MIRROR_KEYS` in `src/shared/settings.ts`, like `theme`): the
shared `normalizeSettings` resolves every stored value (any value, or none) to `cockpit-mux`, so a patch cannot set
it and every save writes that constant (for older builds); nothing is written at startup of an established profile (only a brand-new profile gets its first file; the one exception is the once-only, backed-up conversion of the agent permission defaults, see "The shipped permission default is Auto only where it was WRITTEN"). The settings of the
removed backends are not in the settings type: normalizing drops them, so they have no effect and the next save
drops them from the file. There is no backend switch anywhere: `settings:set` only saves and broadcasts.

**Why:** a second app process on the same profile (another worktree's `npm run dev`) held stale settings and
wrote them all back on an unrelated save. An older build on the same profile still reads its own stored backend
until this build's first save, and then reads `cockpit-mux`.

**Do NOT** write the whole cached object back, make the lock conditional for the normal dev profile, write the
file at startup (beyond that one conversion), or add a backend row or switch back. Older builds take no lock and still write whole objects:
they remain a hazard on a shared profile.

**Regression check:** `config.test.ts` (two ConfigStores over one file, every stored backend, the retired keys,
`devEnv.mode`), `src/shared/settings.test.ts` (the backend constant), `singleInstance.test.ts`,
`settingsConsent.test.ts` (a backend patch only saves), `settingsCatalog.test.ts` (no backend row). Design: docs/ARCHITECTURE.md "Settings persistence",
"Single instance per profile"; persisted-data rule: docs/DESIGN.md "Terminal backend default".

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

## Every IPC call names its project, scope or location; there is no ambient form

**Invariant:** every provider read (git, files, diff bundles, worktrees, beads), beads write,
Download, terminal call and mux call names what it acts on: a project id, a terminal scope id, or a
location `{hostId, root}` (`ReadAddress` in `src/shared/ipc/channels.ts`; the `projectId`
parameters in `src/shared/ipc/api.ts` are required). Main resolves that to exactly one live object
(`providerFor`, `terminalProviderFor`, `readsFor` in `electron/main/ipc/index.ts`,
all taking a required id) or refuses: no address is `AddressRequiredError` (`kind:
'address-required'`, `electron/main/ipc/addressing.ts`), a gone session `SessionGoneError`. No
channel resolves through the active project: `ipc/index.ts` never reads it, a request marked
`onScreen` is refused like any other that names nothing, and ESLint bans the name `activeProvider`
in every file. Main reads which project is active only where it means navigation
(`providers/activeRestore.ts`, `providers/sessionReaper.ts`). The agent consent
calls' optional project means "this computer", not the active project.

**Why:** a project-scoped sequence spans several IPC round trips; resolved ambiently, a later call
runs against whichever project became active on MAIN meanwhile (main's `activeId`, not the
renderer's), so a write hits another project's terminals and a read paints another project's bytes
into this pane (pane and window ids are only unique per server, so a misrouted call SUCCEEDS on the
wrong pane). A read that paints its result somewhere is as dangerous as a write. The one ambient
form that once existed (a single-shot command on the terminal on screen) went with the backend that
needed it.

**Do NOT** add an optional project back to any of these calls, add an ambient form, or "fix"
a misroute by detecting it after the fact (a destructive command that ran on the wrong session
cannot be undone). A new IPC channel takes an explicit address from the start.

**Regression check:** `npx vitest run electron/main/ipc/addressing.test.ts
electron/main/ipc/addressing.static.test.ts` (every unaddressed channel, an `onScreen` request
included, refused with the active project never read; only the listed channel families are served;
the lint rule through the real config, in every file; no file under `electron/` holds the banned
name; no optional project in the contract; every `tests/e2e` and `scripts` caller passes its
project; only the listed main modules read the active project; each rule mutation-verified). In the
app: with 2+ projects across local and remote, each with 2+ tabs, switch rapidly (and create a
window just before switching): the restored tab and its content are always that project's own.
Design: docs/ARCHITECTURE.md "Explicit addressing at the IPC boundary".

## Connection state has ONE authoritative owner (main); sessions are background-live

**Invariant:** connection state is owned by the main-process `ConnectionMachine`
(`electron/main/providers/connectionMachine.ts`, guarded transitions), the single source of
`ConnectionStatus`, forwarded on `evt:status` (deprecated: main's feed of a project's status on its own
folder's host; no new consumer; an attachment's status goes on `evt:scope-status`; the renderer mirrors both in
one presence store, see "One Status per Presence"). The status
indicator, terminals and Changes/Explorer/Workgraph panels are pure derivations of it, keyed
on each project's OWN status, never `activeId`: `projectsStore.activate()` awaits the reconnect
before moving `activeId`, so an `activeId`-gated effect never sees a backgrounded project's
disconnect. The renderer terminal teardown (retire the project's mux terminals, clear its terminal
list, mux topology and load error, agent panes, agent tabs and attention) runs from `panelDataSync`'s
per-project status-diff subscription; the terminal panel only ACQUIRES and must never add a teardown
branch. Every live session stays fully active (`suspend()`/`resume()` and
`setPaused` are removed; `SessionManager.activate()` only sets `activeId`); per-session data stay
resident until the session ends; liveness is lazy (first activation). Panel stores hold
`byLocation[locationKey]` slices driven by `panelDataSync` off per-session status and
location-routed watch events; a panel never shows another location's data, even for a frame.
**Do NOT** add a second connection truth (a renderer terminal status, a provider status read
around the machine, panels keyed on `activeId` alone) or bring back suspend/resume.

**Remote: the HOST owns the link; a project's status is a projection.** One `HostConnection` per host
identity (`providers/remote/hostConnection.ts`) owns the host machine, its helper and its one dev-env
`ensure()`; a project's machine holds `projectStatus(phase, host status, own transport)` plus the
mux `reconnecting` overlay, walked ONLY by `applyProjectStatus` (`projectStatus.ts`). Keep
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
`disconnected`, evict the
IPC `termDisposers` cache (`SessionManager.onEviction`): `acquire()`
binds a sink only on create and main wires a terminal's data and exit only for a fresh subscription,
so an asymmetric teardown leaves a blank terminal after reconnect. (3) The watch hold is released on
the status → disconnected/failed edge AND on eviction (a plain `disconnect()` fires no eviction); the
renderer clears the slice (`clearForDisconnect`) on disconnect and `evict`s it on removal. (4) A session
that dropped after connecting (a remote's host loss or user disconnect, a local one left
`failed`/`disconnected`) STAYS cached and `open()` returns a cached session as it is, so
`activate`/`navigate` (a selection) go through `connect()`, which rebuilds a `disconnected`/`failed` one
once, as Reconnect does, and leaves a connecting or `reconnecting` one alone. A selection is an explicit
connect: a failed remote latched by the Settings mux shutdown gets a fresh unlatched provider. A
`projects:activate` (notification click, Logs go-to) on an unreachable host waits for that connect and on
failure does not switch (`attentionNotifier` clears its held selection). Never route a selection through
bare `open()` again (the selected project stayed down until Reconnect).

**Regression check:** `npx vitest run
electron/main/providers/remote/hostConnection.test.ts electron/main/providers/remote/projectStatus.test.ts
electron/main/providers/remote/callback.test.ts` (mutation-verified) and
`src/renderer/workspace/panelDataSync.test.ts`. Live: remote disconnect then reconnect re-acquires the
terminal with live output and reloads panels; with A active, a change in backgrounded B shows on
switching to B with no spinner; a backgrounded B that disconnected and is reselected acquires fresh
terminals. Design: docs/ARCHITECTURE.md "Connection State Machine".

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

**Invariant:** `createWorkingTreeWatcher` (`providers/local/workingTreeWatcher.ts`): **macOS**
uses ONE `fs.watch(root, {recursive:true})` (no tree walk, no per-directory FD); **Linux** uses chokidar
(recursive `fs.watch` there is emulated per directory, cannot prune `node_modules` first, and is
experimental). Both apply the same gitignore + excluded-segment predicate (native in the callback,
chokidar via `ignored`); the dedicated `.git`/`.git/refs`/`.beads`/`.git/worktrees` `fs.watch`es stay
the only git-state/beads signal source. Do NOT unify to either mechanism everywhere (Linux EMFILE, or
the macOS large-repo walk and FD pressure). Rationale: docs/DESIGN.md "Watch".

**Regression check:** on macOS, a repo with a large untracked/gitignored tree keeps a flat FD count
after the watch starts, and Changes still updates on an edit, a new untracked file and a branch
switch (`local.test.ts` integration tests run the native path).

## Terminal scrollback has a single source (`TERMINAL_SCROLLBACK`)

**Invariant:** `TERMINAL_SCROLLBACK` (`src/shared/terminal/scrollback.ts`) IS `max_lines` of
`cockpit-mux/daemon/scrollback-policy.json` (imported, currently 10000): the daemon's retained history and
the renderer's xterm `scrollback` are one number. Do not write the number in a second place or give the
renderer its own default; change the policy file. **Regression check:** `xtermAdapter.test.ts` and
`wtermAdapter.test.ts` (`src/renderer/terminal/paneRenderer/`) construct their terminal with `TERMINAL_SCROLLBACK`.

## Remote `ssh2` is encapsulated behind `RemoteTransport`

**Invariant:** `ssh2`/`@types/ssh2` are imported by exactly one file, `Ssh2Transport`
(`electron/main/providers/remote/transport.ts`), enforced by ESLint `no-restricted-imports` (it does
not catch an inline `import('ssh2')`). The one other importer is test support that no app code may
import: `ssh2TestServer.ts` (ssh2's SERVER half in the test process, for the wire tests), named in the
same ESLint entry. Everything else depends on `RemoteTransport`
(`transportTypes.ts`) and gets its transport from `createRemoteTransport()` (`transportFactory.ts`),
never `new Ssh2Transport()`; no raw client leaks. Keep: a `DuplexChannel` carries raw bytes, never
decoded in the transport, and the transport has NO PTY channel (a terminal is a mux pane on the
host, reached over a `DuplexChannel`; `transport.conformance.test.ts` "the transport has no PTY
channel"); host-key verification
(`hostVerifier`, any verdict but a match = `RemoteTransportError` `phase: 'hostkey'`; `hostKeyPolicy` is
in the `connect` contract; see "SSH host keys" below) checks the RESOLVED host; `sshConfigResolve.ts` resolves only
`HostName`/`Port`/`User`/`IdentityFile` of a `~/.ssh/config` alias (spec wins, then config, then
default; imports only `node:fs`/`os`/`path`). Do not grow it into ProxyJump/`Match`/`Include` (that is
the native-ssh transport). Connection status stays owned by `ConnectionMachine`. Design:
docs/ARCHITECTURE.md "Remote Transport Provider Boundary".

## SSH host keys: only a recorded key connects; main's own dialog is the only writer of the pin file

**Invariant:** `Ssh2Transport`'s verifier (`buildHostVerifier` → `verifyHostKey`,
`electron/main/providers/remote/knownHosts.ts`, which imports no `ssh2`) answers `verify(true)` ONLY when the
presented key is a plain key recorded for the host in `~/.ssh/known_hosts`, `~/.ssh/known_hosts2` or the system's
`/etc/ssh/ssh_known_hosts` (read, NEVER written; so a system `@revoked` applies) or in the app's
`userData/ssh_known_hosts`. Hashed names (`|1|salt|hash`), wildcard and negated patterns, `[host]:port` and
`@revoked` are evaluated; a changed key, a revoked key, a host recorded with other key types only and anything
that cannot be verified (a `@cert-authority` line, a line for the host or a file that cannot be read) are refused
with `phase: 'hostkey'`, never treated as an unknown host. A host NO line names is the one case the user is asked
about: the verifier still refuses, `connect` ends that handshake, `HostKeyTrust.offer` shows main's native dialog
(type and SHA256 fingerprint; Cancel is the default and the dismiss answer) and appends the key to the app's file
only on a yes, and `connect` then runs ONE more handshake, checked like any other.

**Why:** hashed entries (the Debian and Ubuntu client default), patterns, `@revoked` and unknown hosts all read as
"unknown" and were accepted silently (`tofu ?? true`), so any on-path attacker got the helper upload, terminal
input and forwarded credentials. The real ssh2 reports a refused key as "Host denied (verification failed)", which
the old error-text match never recognized: the phase comes from the verdict the verifier recorded (`hostKeyStop`).

**Do NOT** accept an unknown host in the verifier; ask the user inside the verifier (ssh2's `readyTimeout` would run
against them); skip the second handshake after a yes (the key shown was not yet proven: ssh2 calls the verifier
before it checks the server's signature); add a second writer of the pin file, an IPC channel to it or a renderer
copy of trust; write `~/.ssh/known_hosts`; record a host name that is a pattern, a list, a hash or a marker
(`PINNABLE_HOST`); change the form of `keyOf` in `hostLink.ts` (`[user, host, port, identity, known_hosts, tofu]`
is the stored host identity key, which is why the field is still named `tofu`); or drop `serverHostKeyOrder` (ssh2
asks for ed25519 first, so a host recorded with only its ECDSA or RSA key would be refused; ssh2's `prepend` does
not move a default algorithm, hence `remove` then `append`).

**Regression check:** `npx vitest run electron/main/providers/remote/knownHosts.test.ts
electron/main/providers/remote/transport.hostkey.test.ts electron/main/providers/remote/transport.conformance.test.ts`
(fixtures written by the real `ssh-keygen`; each rule mutation-verified). Design and residuals:
docs/ARCHITECTURE.md "Remote Transport Provider Boundary"; persisted-data rule: docs/DESIGN.md "SSH host keys
(persisted data)".

## Shared SSH connection per host: a pooled drop disconnects, never revives across projects

**Invariant:** `createRemoteTransport()` returns a per-project `SharedHostTransport` over the host's
`HostLink` (`electron/main/providers/remote/hostLink.ts`, `sharedTransport.ts`); the physical connections
are `Ssh2Transport`s. These rules keep each project's status honest:

- **Loss reports `disconnected` BEFORE closing the project's other channels** (`connectionLost`). Closing
  first lets a channel owner (the mux bridge) move the machine to `reconnecting`, which has no edge to `disconnected`:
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

- **Reporting a loss never depends on a channel operation.** ssh2 leaves a dead connection's
  channels `open` on the outgoing side, so `end()`, `write()`, `close()` and `destroy()` on one still
  build a packet through the torn-down protocol: with zlib negotiated (offered to every server) that
  throws SYNCHRONOUSLY (`Invalid Zlib instance`), and an SFTP request made then is never answered.
  Channel owners close their channels exactly when told of the loss, so one throw in
  `MuxClient.close` once ended the report: host and projects stayed `connected` on a dead link,
  main logged an uncaught exception and Reconnect did nothing. Four layers, each needed on its own:
  `Ssh2Transport` guards every stream channel it hands out (`guardChannelOps`: `eof`, `close`,
  `_write`; a dropped write still completes; Node destroys an already-ended channel by itself later,
  which only this guard catches); `HostLink.lose` tells each consumer, and
  `SharedHostTransport.setState`/`closeOwned` run each handler and teardown, in its own `try`;
  `HostConnection.dropResources` isolates the bridge close and the helper channel close so
  `toDisconnected` always runs; a provisioning session refuses every request once its connection is
  gone (`live`, also for a request made from another request's failure callback) and is marked
  closed as the connection closes (`markSftpGone`: ssh2's own transfer otherwise closes its handle
  on the dead session and the upload never returns), and a byte stream is failed on its
  connection's `close`. Do not drop the guard because the layers above catch, or the reverse, and
  do not move these listeners off the connection's `close` (ssh2 emits it BEFORE it fails the
  channels' waiting requests).

Do not make a pooled drop reconnect transparently (`reconnecting` then `connected`) without relaunching
the helper first: `connected` must keep meaning helper-RPC-ready. **Regression check:**
`npx vitest run electron/main/providers/remote/hostLink.test.ts
electron/main/providers/remote/sharedTransport.reattach.test.ts electron/main/providers/remote/transport.conformance.test.ts
electron/main/providers/remote/connectionLoss.wire.test.ts electron/main/providers/remote/muxClient.test.ts
electron/main/providers/remote/hostConnection.test.ts`
(each rule mutation-verified; the wire test runs the real transport against an ssh2 server in the test
process, with and without zlib, the connection ended three ways). Design: docs/ARCHITECTURE.md "Shared SSH Connection per Host".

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
stole from, so a shared bridge that stopped there would freeze every project on the host. The gates' read of every
project's harness windows is NOT a bridge request (see "The holder read of another host's mux daemon"). **Regression check:**
`npx vitest run electron/main/providers/remote/hostMux.test.ts
electron/main/providers/remote/muxResident.test.ts` (each rule mutation-verified). Design:
docs/ARCHITECTURE.md "Remote mux bridge per host".

## The holder read of another host's mux daemon: a one-off channel that only ever finds a running daemon

**Invariant:** the archive, delete and rewind gates of a session on another host read that host's harness windows
(`HostConnection.harnessWindows` → `providers/remote/muxHolders.ts`, the local reader `muxHarnessPanes` over it) on the
host's own transport: a `sh` probe, then one `cockpit-mux … bridge` channel, closed after the read. It names no
project, does not use or open `HostMuxBridge`, and NEVER provisions, starts, upgrades or restarts a daemon: only the
stable link `~/.agent-cockpit/cockpit-mux` is run, and only as `bridge` (which dials the socket and nothing else).
"Nothing held" is concluded only from the command having run there: no mux home (a directory is called absent only
below a searchable one), or the binary's own `connect mux socket: … no such file or directory | connection refused`
line with exit 1 (a refused one retried three times), and, for either, only when the mux home's `host-name` is absent
or equals `uname -n` (the launcher's stale-socket rule, see "Remote mux daemon start": a `$HOME` shared between
machines refuses a connect from here while the other machine's daemon holds sessions). The probe is one line
(`;`-joined, so a csh-family login shell passes it to `sh`) and its paths come from `MUX_REMOTE_HOME`. Everything
else rejects: another machine's name, a `host-name` or `uname` that cannot be read, host or project not connected, a
connection that changed meanwhile, a channel or transport failure, a timeout, any other exit, a mux home with no
binary, an unreadable answer, a pane with no id, spec support not proven.

**Why:** a connected remote session does not imply an open bridge (an agent tab alone mounts no terminal body), so a
read through the bridge refused ordinary archives, deletes and rewinds; and listing sessions must not change what
runs on a host.

**Do NOT** route this read through the bridge or `RemoteMuxLauncher.launch`, read an exit code or an exec failure
alone as "no daemon", match the dial line loosely, fall back to this computer's daemon for a remote session
(`hostWindows` in `agent/index.ts` throws), or drop this computer's read for a remote session (the gates take both).
**Regression check:** `npx vitest run electron/main/providers/remote/muxHolders.test.ts
electron/main/providers/remote/hostMux.test.ts electron/main/agent/ipc.test.ts
electron/main/ipc/agentHoldWiring.test.ts` (each rule mutation-verified) and, with a real daemon binary,
`COCKPIT_MUX_HOLDERS_LIVE=<cockpit-mux/dist file> npx vitest run electron/main/providers/remote/muxHolders.test.ts`.
Design: docs/ARCHITECTURE.md "Holder read of another host's mux daemon".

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

## A panel's window-level chord must not require the key to be inside its component root

**Invariant:** the keyboard is often NOT inside the panel component that seems to have it: a click on
a part that takes no focus (the offline card, the empty strip's text) focuses the panel host's root
(`panels.tsx`, `tabIndex={-1}`, an ANCESTOR of the component), and closing the last tab or a dialog
whose return target is gone leaves it on `document.body`. The create chords (primary+T,
primary+Shift+T) once required `root.contains(e.target)` and did nothing in all three cases. They go
through `windowOwnsCreateChord` (`src/renderer/workspace/createChordTarget.ts`): the window owns the
key unless a text field does (anywhere, inside the workspace too; only this workspace's agent
composer and its own terminals keep the chords), or an open dialog or menu, the All projects area or
a hidden body. The workspace stays mounted while its panel is a background tab or behind a maximized
group, so the chord first brings the Terminal panel on screen (`showPanel` → `revealPanel` in
`activatePanel.ts`; a panel already on screen is left as it is, never `setActive()`). Do not scope
them to the workspace's root again; a panel-only chord scopes to its panel host
(`closest('[data-panel-id]')`, as Content's primary+W does), never its component root.
**Regression check:** `terminalWorkspace.test.tsx` "create chords wherever the window has the
keyboard (T-CH12)", `activatePanel.test.tsx` "revealPanel" and `callbackOpenWorkspace.test.tsx`
"primary+T from outside a Terminal panel that is not on screen" (each rule mutation-verified).

## All projects area: a second dock that never feeds the project's focus or layout

**Invariant:** the All projects area (`src/renderer/globalArea/`) is a SECOND Dockview beside the
project workbench, and a project switch leaves the keyboard in it. Every focus move a project's
terminal or agent pane makes ON ITS OWN checks `mayTakeFocusAutomatically()` (`areaFocus.ts`) when
it fires: `CockpitWorkspace`'s switch-time `restoreFocusedPanel` (it calls `isFocusInGlobalArea()`
directly, the same test negated); the Cockpit mux panel's restored-selection focus (next frame and at
75 ms), its newly-opened-terminal and after-selection focus (`TerminalPanel`); `XtermView`'s mount and
focus-on-visible; the registry's late-open re-focus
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

**Regression check:** `npx vitest run src/renderer/globalArea
src/renderer/shell/topBar.test.tsx
src/renderer/terminal/terminalAreaFocus.test.tsx src/renderer/terminal/terminalOpenFocus.test.tsx
src/renderer/agent/agentPanes.test.tsx src/renderer/agent/pendingAgentBodyFocus.test.tsx
src/renderer/terminal/paneRenderer/wtermAdapter.test.ts` (the
terminal and agent tests run the real panels; each rule mutation-verified). Design: docs/ARCHITECTURE.md
"All Projects Area"; docs/design/ui-global-area.md.

## Terminal callback variables reach a pane as operands of its own start, read when the pane is created

**Invariant:** `COCKPIT_CALLBACK_SOCK`/`COCKPIT_CALLBACK_VERSION`/`COCKPIT_CLI` and the per-pane
`COCKPIT_CALLBACK_MUX_KEY` reach a pane only as `NAME=value` operands of its `env` trampoline
(`RemoteMuxTerminalManager.shellArgs`, `callbackMuxOperands`), at every creation site (session,
split, window) and a harness respawn, local and remote: never a typed `NAME=value`, never the
daemon's own environment, never a remote command line. They are argv, so a value is never quoted
and any character but NUL and a line break is safe. The values are read from the project's source
when the pane is CREATED, not when the provider is built; no setting gates it (a mux session is
namespaced by the raw project id, so two projects never share a pane).

**Why:** a mux pane's environment is fixed when it is created, so a pane keeps the values it was
started with and nothing strips them later; the daemon is shared by every project of the profile
and outlives the app, so a value in ITS environment would reach every project's panes. The startup
scrub (`callback/startupScrub.ts`, the FIRST import of main's entry) removes an outer app's
inherited `COCKPIT_CALLBACK_*`/`COCKPIT_CLI` and keeps `COCKPIT_MUX_HOME/BIN/EPHEMERAL`; the local
daemon is spawned with `withoutCallbackEnv()` on top of that. A local session's listener bind is
awaited BEFORE any terminal is created (`SessionManager.open`, and `callbackReady` of the ADDRESSED
project in the terminal open, mux split and mux new window handlers and in `windows:create`'s
`terminalCreator` (`electron/main/windows/createTerminal.ts`, where main creates the terminal itself),
which resolve the provider without `open()`; a remote session never waits): a terminal created first
starts without the variables for the life of its pane.

**Regression check:** `npx vitest run electron/main/providers/local/injectionGate.test.ts
electron/main/providers/local/mux.injection.test.ts electron/main/providers/remote/injection.test.ts
electron/main/providers/remote/callback.test.ts electron/main/callback/muxInjectionEndToEnd.test.ts
electron/main/callback/injectedValues.test.ts electron/main/callback/envScrub.test.ts
electron/main/providers/local/muxDaemonEnv.test.ts electron/main/ipc/terminalCreationWiring.test.ts
electron/main/windows/createTerminal.test.ts electron/main/providers/remote/muxTerminal.createWindow.test.ts`
(the exact operand list, read per pane; a real pane's environment on a real daemon; awkward values
arrive exactly; a remote terminal asks the project transport for no channel; the daemon's spawn
environment; each creation handler waits for its own project's bind) and
`npm run test:e2e:callback`. Design: docs/ARCHITECTURE.md "Environment injection (invariant)".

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
`npx vitest run electron/main/callback electron/main/providers/remote`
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
opens relative to its deepest containing worktree (and any existing file outside the project, worktrees and
session directory opens as an external file: there is no containment rule for clicked links). Link resolution stays at the project
folder whatever location the panels show, on the project folder's host or on another
(`revealAtHome`): a link clicked in a file shown at a tab's location on another host is
resolved on the project folder's host, not there. Full design + regression check:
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
`activeProjectIdOf`) AND the key from it for everything they LOAD or ADDRESS: never
`projectsStore.activeId` beside the key. (The one other reader is `selectActiveProject`, which
ChangesPanel's and ExplorerPanel's row context menus pass to `fileRowMenu` for Download and its
project-scoped actions; it feeds no load or address, and is `projectsStore.activeId` underneath; ExplorerPanel also passes it to `tabIdFor`, so
the row's active-tab highlight is the one place a key is built from it, which can differ from the navigation project
for a moment.)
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
read the file. A pin is accepted on any host where the project owns a record and refused
`project-mismatch` where it owns none (see the next entry). Remote byte-exact reads by location
borrow the SFTP of the first connected remote session on that host in `lenderOrder` (home
sessions in `listOpen()` order, then presences on other hosts), resolved again per read and
again after the save dialog.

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

## A panel location on another host: shown whatever is connected, live only through the presence that reaches it

**Invariant:** `shownLocationOf` (`src/shared/hostProject/panelLocation.ts`) has no host condition:
following shows the active tab's location on whichever host it runs (an agent window's or a recorded
terminal window's `windowLocationOf`; for a terminal on the project folder's host, the same rule over
the folder it was started in, `startedInByWindow`), and a pin shows where it points. What is
connected never changes WHICH location is shown; it decides only whether it is read. A location is
reached through ONE presence of the project (`reachScopeOf`, `navigationStore.ts`): its own (keyed by
the project id) on its folder's host, `projectId NUL hostId` on another. `panelDataSync` loads,
keeps resident and asks main to hold a location only while THAT presence is `connected`
(`shownReachable`), and acts on each presence's own edges: a presence on another host never runs
`loadProject`/`clearProject` (those are the project's own presence's), and the project folder's host
going down leaves a location on another host loaded and held. While the reaching presence is down the
three panels show its block (`useShownOffline`, `panelStates.tsx`: on another host that host's name,
main's reason and `reconnectPresence`), never the project folder's data and never what was last read.

**Keep fixed:**
- **No release while the same location's presence is only on its way.** `syncLocations` sends
  `holdPanelLocation(id, null)` only when the panels MOVE off the held location. Main ends a hold
  itself on the reaching session's own edges; a release sent on `connecting`/`reconnecting` drops a
  hold main still has (the mux `reconnecting` overlay never passes `disconnected`), and one sent on a
  connect edge races the hold sent with it.
- **Ownership is main's.** A pin (`setProjectPanelLocation`) and a hold are accepted only where
  `ownedLocationsOf` names the project: its folder, a window record's location, the stored folder of
  one of its terminals on its folder's own host (`listTerminalFolderPlacesOn`; a row on another host
  counts for nothing), or an earlier pin. Another project's record there never makes it this
  project's (`project-mismatch`).
- **`nav:set` connects a pin's host** (`pinnedElsewhereOf`), beside the hosts of recorded windows and
  never replacing a recorded window's folder: without it a pin with no tab on that host is never
  readable. The cold-start restore and `projects:activate` run the same attach (see "Agents by presence").
- **`navigationStore` imports `windows/terminalWindowsState.ts`, never `terminalWindowsStore.ts`:**
  the latter reaches the terminal registry, which reaches the navigation value again, so with that
  chain loaded first the store is undefined at the top-level `subscribe` and the app does not start.
- **Persisted form unchanged.** A pin on another host is the same `panel_mode`/`pin_host_id`/
  `pin_root` row; the latest release reads it and shows the project folder, connects and holds
  nothing there. Do not add a column, a flag or a second place for it.
- **A panel location too broad to watch is held READ-ONLY.** A followed terminal's folder, an
  agent's directory or a pin can be any directory, so `SessionManager.holdPanelLocation` asks
  `isTooBroadWatchRoot` (`src/shared/paths/directoryFloor.ts`) on EVERY hold: `/`; the home directory
  of the app's own host; on any other host (its home cannot be known) a directory of fewer than
  three segments; a directory that contains a project folder on that host (every held home, and the
  project store's folders through `projectRootsOn`). Such a location keeps its hold, its reads and
  its selection, but its source (`unwatchedSource`) refuses the primary subscribe, so the provider
  is never asked: locally that watch is a recursive walk of the tree, remotely the helper's
  `watch.subscribe` walks it on its one worker with no cap (the helper has no floor of its own).
  The hold answers `unwatched`, which the chip shows as "not live" (`panelWatchStore.ts`, written
  only by `panelDataSync` for the hold still in force). A session's OWN folder is never asked. A
  new route into a panel hold needs nothing (the floor is in the one funnel); a new WATCH of a
  directory that is not a project's own folder must ask the floor itself.

**Do NOT** put a host condition back into `shownLocationOf`, gate a location's load or hold on the
project's own status, read the panels' offline state from `isDisconnected(activeId)`, tear a project
down on another host's edge, or fall back to the project folder's data when a host is down. Do not
start a panel location's watch around the floor, drop the hold of a too-broad location (its
selection and a full source's events still reach the project through it), apply the floor to a
session's own folder, or release the holder when the same location is held again through another
source (a changed verdict; `moved` in `holdPanelLocation`).

**Regression check:** `npx vitest run src/renderer/workspace/navigationStore.test.ts
src/renderer/workspace/panelDataSync.test.ts src/renderer/workspace/panelDataSync.selectionBase.test.ts
src/renderer/workspace/panelsByTab.crossHost.render.test.tsx src/renderer/workspace/panelStates.test.tsx
src/renderer/locations/LocationChip.test.tsx electron/main/locations
electron/main/ipc/panelPresenceWiring.test.ts electron/main/windows/terminalRecords.test.ts
electron/main/store/folders.test.ts src/shared/paths/directoryFloor.test.ts
electron/main/providers/sessionManager.test.ts` and `npm run test:compat` (the latest release's own code on a
stored pin on another host); each rule above is mutation-verified. Not run: a launched app, a real
remote host. Design: docs/ARCHITECTURE.md "Panels by Location"; persisted-data rule: docs/DESIGN.md
"Projects and windows (persisted data)", "Folders (persisted data)".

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
error is thrown. `provider.readFile`, `readFileBytes` and `exportFile` also refuse a non-regular path
(device, FIFO, socket, directory) from a stat before opening it (`notRegular`, reason `not-regular`; the
Go helper stats, opens `O_NONBLOCK` and re-checks): such a path reports size 0, passes the caps, and its
read never ends, so a clicked link to `/dev/zero` must be a message, never a hang (`nonRegularReads.test.ts`,
Go `TestReadFileRefusesNonRegularFiles`). The one byte-exact path is `WorkspaceProvider.exportFile`:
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
rebuilds `better-sqlite3` without a cpu-features compile error; `electron out/main/index.js`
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

## Unified tabs: one strip, two tab types, the strip owns order only

**Invariant:** the `terminal` panel renders `TerminalWorkspace`: ONE strip of terminal tabs
(Cockpit mux windows, at the home or on another host) and agent tabs (native harness sessions, local or remote). There is no Agents dock panel and no
second strip; a saved layout's `agents` panel is removed by `migrateRetiredPanels` (never by a
`LAYOUT_VERSION` bump, which would discard every layout). A `TabKey` is
`term:<backend>:<epoch>:<id>` or `agent:<id>`; `workspaceTabsStore` holds only the saved order and
active key per project (`agent-cockpit:tabs:<projectId>`, separate from the layout key).
`composeStrip` keeps saved order, appends new keys, and drops a saved key only when every source
owning its namespace is authoritative (loaded AND connected); a tab with a window record
(`WindowRegistry`: every agent tab, every terminal window off the home) keeps its slot whatever a
listing says, and leaves only when its record does. Terminal state stays in the terminal
stores (`terminalsStore`, `muxTopologyStore`), read through the one home `TerminalTabsSource`
(`terminalTabsSource(projectId)`, the mux adapter) that reads stores, never a mounted component. It owns
every `term:` id but the off-home ones, so a saved `term:control:*` or `term:session:*` id of an older
build's backend keeps its slot until the mux list is authoritative and is then dropped; the stored
`terminalBackend` setting is never read by the renderer.

**Why:** a strip that held terminal state, or pruned against a loading/disconnected list, deleted
agent tabs on a backend sync or forgot the order on reconnect. Window ids repeat across mux daemons
and epochs, so every per-tab cache is scoped by project.

**Regression check:** `workspaceTabsStore.test.ts`, `useUnifiedStrip.test.tsx` (the T-P5 saved-id case
mutation-verified), `terminalTabsSource.test.ts`; live: a window killed
from outside removes only that terminal tab. Design: docs/design/unified-tabs.md "Tab model and strip
composition"; docs/ARCHITECTURE.md "Unified Terminal and Agent Tabs".

## Unified tabs: bodies stay mounted; a hidden host never sizes

**Invariant:** every opened tab body stays mounted and inactive ones get `display:none`. A hidden
host measures 0x0, so every size-producing path treats a zero box as no observation: a mux terminal
fits only with a non-zero container (`terminalRegistry` `fitTerminal`) and skips a resize equal to the
last size sent (`lastGeometry`).

**Why:** unmounting on a switch loses component-held state (the mux's never-reuse-a-key bookkeeping,
an agent pane's slot); pushing from a hidden host shrinks the pane to 0x0 and SIGWINCHes its app.

**Regression check:** `terminal.test.tsx` ("a hidden host never sizes", mutation-verified); live: switching
terminal ↔ agent tab sends no same-size push, and a window resize while an agent tab shows sends nothing
until the terminal is shown. Design: docs/design/unified-tabs.md "Panel and bodies".

## Agent consent is enforced in main (`agentConsent`, `consentedRoot`)

**Invariant:** the approval to start a harness in a directory is `agentConsent: {claude, codex, pi, agy, grok}` of
REAL paths in `userData/config.json` (a remote directory resolved on its own host and stored under
`remote:user@host:port:`, so it never matches a local path or another host's; the scope is that of the host the
SESSION runs on, which for an agent on another host than the project folder's is that presence's, see "Agents by
presence"), written ONLY by `electron/main/agent/consent.ts` (the
`agent:consent-*` IPC). `settings:set` strips the key from every renderer patch (`withoutConsent`).
`agent:start`, `agent:restart`, `agent:reload` (a typed `/restart`), `agent:change-directory` (`/cd`, a restart in the new directory), every harness
terminal window (`guardHarnessSpec`) and Resume of a recovered harness window call `consentedRoot`: `realpath` once, check, and start the harness in the
RESOLVED path; refusal is `agent-consent-required` before anything spawns. Nothing is written to a
harness's own config or trust list.

**Why:** a renderer check alone (or a check on the unresolved path) lets a renderer bug, a settings
patch, or a symlink swapped after the check start a harness in an unapproved directory.

**Regression check:** `consent.test.ts`, `ipc.test.ts`, `settingsConsent.test.ts`,
`harnessTerminal.test.ts`. Do not add a renderer path that writes `agentConsent` or a spawn path that
skips `consentedRoot`. Design: docs/design/unified-tabs.md "Launch and consent".

## One create path: main creates the terminal; a start's options are checked in main before consent

**Invariant:** a terminal tab is created by MAIN on every host: the renderer asks `windows:create
{projectId, hostId, kind: 'terminal', directory}` and main creates the window through that scope's provider
(`terminalCreator`, `electron/main/windows/createTerminal.ts` → `RemoteMuxTerminalManager.createWindow`, which
attaches no view and remembers the pane as detached), keeps its folder and answers with the pane key (and,
off the home, the window record). `createWindow` is single-flight per manager (`windowCreates`: each create
reads the topology after the one before it settled) and first waits for every terminal `open` that has not yet
found its pane or made its session (`openCreates`), so two creates at once on a project with no terminal make
one mux session with two windows, never two sessions (the second session's terminal gets no tab). The renderer only adopts what the answer names
(`src/renderer/windows/createTerminal.ts`: the key joins the scope's terminal list and `issuedKeys`, one
topology read) and touches nothing once the project is no longer shown. `connectOnly: true` is the attach
with no window (the offline card's Reconnect). The folder of a terminal on the project folder's host is kept
by pane key in `agent_cockpit_terminal_folders`, never as a window record (that would change what an older
build lists as orphans); recent folders (`agent_cockpit_recent_folders`) are written only by main after a
create or an agent start succeeded. `agent:start` checks a named `hostId` (the project folder's host, or one the project has a
connected presence on: see "Agents by presence"), then the approval (`checkStartApproval`: only one the harness offers, none for Pi, only Ask for
an agy resume, a dangerous one that is not the Preferences default only with `approvalConfirmed === true`; a Claude
or Codex resume naming none takes the session's own recorded level in main, see "A Claude or Codex resume starts at
the session's own recorded level"),
then the model and effort (only ones a session of that harness reported on that host in this run), all
BEFORE `consentedRoot` and before anything spawns; model and effort are applied after the launch with the
pane's own commands and reported back as `unapplied` when the session did not take them; a resume that only
joined the session already running answers `attached` and names every option it carried. `folders:check`
and `folders:list` never connect and answer for any listed host that is already connected (see "Folder listing
and check" below).

**Why:** a create that goes through a mounted renderer body cannot run from an agent tab, the empty strip
or a host whose body was never shown, and the tab then waits on a listing; an approval, model or effort
taken from the renderer unchecked lets a renderer bug start a session looser than the user chose.

**Do NOT** let two creates read the topology at once or drop the wait for an opening terminal, or
route ⌘T, `+` or a create dialog through a mounted body again (the terminal source's `create`
stays only for a hand-off's new terminal of an agent on the project folder's host, a harness terminal window and
a project with no folder, all at the home; main keeps the folder there too, in its terminal-open and new-window
handlers; a hand-off's new terminal for an agent on another host goes through `windows:create` on that host),
refuse a harness window that has no source window (main creates it: `windows:create` with `harnessTerminal`,
`guardHarnessSpec` run BEFORE anything is created, `createWindow` sending the harness argv and `resume_spec`; a
harness window needs a source window only for `terminal:new-window`, and a remote provider refuses either without
the executable main resolved on its host),
write a window record for a home terminal, name a tab after its directory (the folder hint,
`workspace/tabHints.ts`, shows it only where it tells two tabs on one host apart), let the dialog remember a
default or store a model or approval choice (the dialog remembers only the harness used last,
`agent-cockpit:agent-dialog:v1` in `localStorage`; the one stored choice is the effort a Claude or Codex session
itself took, kept by main in `agent-efforts.json` by agent id and set again by main on a start of the same agent id:
see "A Claude effort lives only in the binary that took it"), or bring back a chord per harness.

**Regression check:** `npx vitest run electron/main/windows electron/main/store/folders.test.ts
electron/main/providers/remote/muxTerminal.createWindow.test.ts electron/main/agent/ipc.test.ts
src/shared/agent/startOptions.test.ts src/renderer/windows/createTerminal.test.ts
src/renderer/windows/NewTerminalDialog.test.tsx src/renderer/folders src/renderer/workspace/tabHints.test.ts
src/renderer/agent/AgentLauncher.test.tsx src/renderer/workspace/terminalWorkspace.test.tsx
src/renderer/workspace/offHomeWorkspace.test.tsx src/renderer/terminal/muxPanelActions.test.tsx`, the "a start with the dialog's options" block of
`electron/main/agent/brokerManager.test.ts` and "a start that names permissions" in
`electron/main/agent/piManager.test.ts` (each rule mutation-verified). Not closed: a view that starts opening
the project's first terminal after a create finished its wait still makes its own session. Design: docs/design/unified-tabs.md
"Creating a tab", "Choosing a folder", "Tab names and the folder hint"; docs/design/agent-pane-controls.md
"Start options"; persisted-data rule: docs/DESIGN.md "Folders (persisted data)".

## Hand-offs type one safe line through the paste path, and fail closed

**Invariant:** "Type in terminal tab" sends text only when `checkCommandForTyping`
(`src/renderer/workspace/handoff.ts`) accepts it: ONE line (one trailing break dropped; LF, CR,
U+2028/2029, U+0085 refuse), no C0/C1/DEL, no Unicode Cf (bidi, zero-width, tag, BOM), at most 4096
chars; re-checked at send time. Delivery is `PaneRenderer.paste` (the terminal's own conditional
bracketed paste) — NEVER a newline, never our own markers. `terminalInput.ts` refuses a mux pane
with input broadcast, an agent pane, and ANY state it cannot read (fail closed: broadcast must be
positively `false`; a listing that fails, a project main names in `mux-sessions:list`'s `unreadProjectIds`, or
a pane absent from the inventory refuses). Main never passes a failed per-project listing off as an empty one
to the hand-off (`muxSessions.inventory()`; the display `list()` drops the signal). The inventory holds project
folder presences only: `mux-sessions:list` adds another host's rows only for the literal `presences: true` (the
Sessions dialog's `list()`), because pane ids repeat across daemons and the hand-off keys by project.

**The host rule:** a command is typed only into a terminal on the host of the agent it comes from (a path in it
is a path on that host). `handoffHostImpl` in `TerminalWorkspace.tsx` lists only that host's usable terminal tabs
(`terminalTabs(source)`), reads the source's host BEFORE any await and compares the chosen tab's host with it
again at the moment of sending, and opens `'new'` on the agent's host (`windows:create` there when it is not the
project folder's). The rule compares HOSTS: never "is it the home". A named agent that nothing places on a host
(no strip tab, no window record) lists nothing and types nothing; do not fall back to the project folder's host
for it. A tab on another host is typed through ITS presence: `typeAtPrompt`'s `away` (`{scopeId, paneKey}` from
main's window record) finds the window in that scope's topology, takes broadcast only from the `list()` row with
that `scopeId` AND the pane's key (a row with another scope id, or none, is another daemon's pane with the same
key), and pastes through the renderer registered under that scope; a host-backend tab with no record is refused
before anything is read. Do not key that read by project, read `inventory()` for it, or drop the send-time
comparison because the chooser already filtered.

**Why:** a newline, a control byte or a hidden format character turns "type at the prompt" into
"execute" or a disguised command; typing into a broadcast pane sends it everywhere; a command of one host typed
on another runs against that host's files.

**Regression check:** `handoff.test.ts`, `terminalInput.test.ts`, `handoffWorkspace.test.tsx`,
`offHomeWorkspace.test.tsx` "the hand-off's host rule", `handoffChoosers.test.tsx`,
`scopeWiring.test.ts` "mux-sessions:list" (the fail-closed rules and each host rule mutation-verified); live: the
command sits at the prompt unexecuted and the approval stays pending. Design: docs/design/unified-tabs.md
"Hand-offs"; docs/ARCHITECTURE.md "Projects as Names in the UI".

## The UI says "project folder", never "home"; New project is two existing calls and leaves nothing behind

**Invariant:** in user-visible text a project's stored connection is its **project folder** and a host is named
by its name; "home", "homed", "off-home", "other host", "another host" and "default place" never appear
(`src/renderer/wording.static.test.ts` parses every non-test renderer source; add an exemption to `ALLOWED` only
for a sentence that does not mean the project's connection). Code identifiers, stored keys and channel names keep
`home`/`homeless`/`pinned-home`. The New project dialog (`shell/ProjectFolderDialog.tsx`) sends no address and
adds no main call: `projects:create {label}`, then `windows:create {projectId, hostId, kind: 'terminal',
directory}`, which makes main place the name-only project from ITS record of the host. The project a refused
attempt left is reused by the retry (never a second `projects:create`) and deleted when the dialog closes
(`projects:delete` with `keep`); with `project` given (Choose folder…) the dialog creates and deletes nothing. Its
folder check has no project to name, so `useFolderCheck(…, null, …)` asks `folders:list` (never `folders:check`
with a made-up id); a host that cannot be asked defers to the create. Changing a project folder is the existing
`projects:update` and nothing else (main keeps the connection's kind and closes the project's sessions).

**Do NOT** send a connection or address from the dialog, call `projects:add` for a host over SSH from it, create a
second project on retry, leave the created project on cancel, or delete a project the dialog did not create.

**Regression check:** `npx vitest run src/renderer/shell/projectFolderDialog.test.tsx
src/renderer/shell/projectFolders.test.tsx src/renderer/shell/manageProjectAgents.test.tsx
src/renderer/wording.static.test.ts` (each rule mutation-verified). Design: docs/ARCHITECTURE.md "Projects as
Names in the UI"; docs/design/ui-host-project-model.md.

## Local soft-disconnect and the renderer terminal epoch

**Invariant:** a local provider's `disconnect()` frees terminals and watch but never leaves
`connected`, so `SessionManager.disconnect` records a local session in `softDisconnected`, pushes
`disconnected`, and `statusOf` returns it (every reader agrees with the push); the next `open()`
reconnects and clears it only after `connect()` succeeded; `closeAll`/eviction clear it. Remote
sessions are excluded (their machine reports the drop; a `reconnecting` remote must not be revived
with `connect()`). In the renderer, `panelDataSync` on the disconnect edge retires the project's
mux terminals (`terminalEpochStore.retire`) and clears agent tabs and attention,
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
`resumeFacts.ts`, read under the host named: the project's home host, or `on(hostId)` for an agent on another) plus one window record per tab (`agent_cockpit_windows`,
`WindowRegistry`). The older builds' `agent-pane-resume.json` is imported once and mirrored for home-host entries
only; an entry missing from it never deletes a record or memory (older builds drop fields on any write). A broker ends itself when unattached and quiet for its
idle period (30 min default; Preferences `agentIdleMinutes` → launch-spec `idleMinutes`, sent only when non-default,
applies to brokers started afterwards). On a presence's own `connected` edge (the project's on its home host, or its attachment's on another), `SessionRestorer`
(`electron/main/agent/restore.ts`) runs ONE pass per connection of that presence **in the background**: `agent:list`,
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
  A grok start refused only for now (`isHeldForNow`: a terminal tab holds the session, or the terminal tabs could not
  be read) writes nothing either and is asked again at the next connect.
- **Entries leave only by a close** (or when nothing can resume them): `MuxAgentPanes.reconcile` must not prune a
  `tab` entry that has neither pane nor session; that is exactly the case being restored; the window record
  leaves with its entry, never on its own.
- **Restoring is single-flight per agent id.** From the `restore()` call (synchronously) until its start settles, a
  session is `restoring` (`SessionRestorer.restoring`): main shows it link `connecting` + additive `restoring: true`
  (snapshot and status; never `not-running`, so no Restart), its mux pane `live` (never `ended`, so no Resume), and
  refuses Restart, Close and a resume of the same harness session. Every settle (started, failed, not needed, pass
  failed, disconnect) must end the mark and `recheck` the session, or its tab stays "Restoring…" for good.

**Regression check:** `npx vitest run electron/main/agent` (`restore.test.ts`, the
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

**Keep the harness matrix current:** a change that adds, removes or changes a harness capability the cockpit
offers (an adapter capability flag in `capabilities()` or `HarnessCapabilities`, a start option, a pane control or a
typed command the pane runs or lists, a version floor `CLAUDE_MIN_VERSION`/`CODEX_MIN_VERSION`/`PI_MIN_VERSION`/
`AGY_MIN_VERSION`/`GROK_MIN_VERSION`, or a protocol allowlist: `PI_COMMANDS`, `ACP_CLIENT_REQUESTS` with the helper's `acpAgyTable.forwarded` and
`acpAgyTable.configIDs` (agy's row of the per-harness tables, `ACP_TABLES.agy`; a harness with no row is refused everything), grok's row (`GROK_TABLE` with the helper's `acpGrokTable`), Claude's `SETTINGS_COMMANDS` and `NEVER_OFFERED`) MUST update, in the same change, its cell in "At a
glance" of [docs/design/agent-harness-inventory.md](docs/design/agent-harness-inventory.md), its per-harness section
row, its cross-harness comparison row and the gaps list; move the matrix's as-of date when rows are re-verified. The
same rule is in that document's "Keeping this current". **Regression check:** `npx vitest run
electron/main/agent/harnessInventory.static.test.ts` (fails on a malformed or unpinned matrix table, a missing or
renamed column, a missing, duplicate or unlisted row, a cell outside the closed vocabulary, a broken anchor, and a
floor missing from either table or differing from its constant; each rule mutation-verified; it cannot see a cell that
is no longer true of the code, so review that).

## Agent transcript: scroll anchoring is off while it follows the end

**Invariant:** `AgentPane`'s transcript carries `[overflow-anchor:none]` while `atEnd` (following), and only then.
A project switch remounts the rows and Markdown/code/Mermaid render late; with anchoring on, Chromium moves
`scrollTop` itself as rows above the anchor grow, and that scroll event reads as the reader leaving the end
(`onScroll`: not near, not our pin), so following stopped short and the user had to scroll down on every switch. A
reader who scrolled up keeps anchoring, so late rows above do not move what they read. Do not drop the class or
"fix" a recurrence with another `pinnedRef`-style guard (the earlier one missed this). jsdom has no layout or
anchoring: `agentPanes.test.tsx` pins only the class switch; the real check is
`node scripts/screenshots/verify-agent-scroll.mjs` (built app, faked agent IPC; it fails with the class removed).

## Per-keystroke state renders the agent pane, never its transcript: every prop to `Transcript` stays stable

**Invariant:** `AgentPane` holds the composer's draft and caret, so it renders on every key (twice). `Transcript` and
its rows (`Message`, `UserTurn`, `ActivityGroup`, `ActivityRow` in `src/renderer/agent/Transcript.tsx`) are `memo`,
and the pane passes them only stable props: `links`/`rewind` memoized, their callbacks `useStableCallback`,
`onEarlier` a `useCallback`; the activity rows compare their items and the items under them by identity
(`sameSubtree`), because `items` and `nested` are rebuilt on every transcript render. One fresh object or inline
callback passed to `Transcript` (or a row) re-renders the whole transcript per key: about 25 ms (production) to 40 ms
(development React) a key at 150 rows. Do not unmemoize them, pass an inline
object or closure, or move per-key state into anything the rows read. **Regression check:**
`src/renderer/agent/transcriptRenders.test.tsx` (zero row renders and parses while typing; a streaming update
renders only the changed rows, two levels down too) and `src/renderer/agent/rewind.test.tsx` (a held rewind is
offered again when the turn ends); each rule mutation-verified. Design: docs/ARCHITECTURE.md "Unified Terminal and
Agent Tabs" ("Agent pane rendering").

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
harness) must first look in `agent-list` (`liveHolder`) for a `live && !exited` broker of the same harness and
session id on the HOST, for Claude and Codex WHATEVER ITS ROOT (a `/cd` moves a session's broker, and a failed `/cd`
restart leaves the broker's root behind its binary; Pi, with no `/cd`, still matches its root), whichever project's tab it is (a moved or imported window keeps its origin project;
`owner` says whose tab it is), and attach to the OLDEST one instead of launching. A failed list launches as before,
except for agy (`agyStartDecision`: any root, fail closed, a holder in another directory refuses; see the agy
entries). Do not drop the lookup, key it by project or by root, limit it to one harness, drop the `exited` filter, or
pick the newest. Regression check: the "a Codex resume of a thread a live session already runs" and "a Claude resume
of a session a live session already runs" blocks and the `/cd` block in `brokerManager.test.ts` (mutation-verified).
Design: docs/design/unified-tabs.md "Launch and consent".

## `/cd`: consent before anything moves; a sent move with no answer is UNKNOWN; a confirmed move is owed its restart

**Invariant:** `agent:change-directory` (`electron/main/agent/ipc.ts`) resolves the path (`cdTarget`), checks consent
on the session's host (`checkConsent`) and runs `checkCdPath` on the REAL path (`realCdPath`) before it asks for an
approval; `BrokerAgentManager.changeDirectory` checks consent again in its lock (`consentedRoot`) and uses the
RESOLVED root for everything after, restarting with the session's OWN permissions (`restorePermissions`), never the
Preferences default; only a session reporting `capabilities.changeDirectory` (never Pi or agy) gets past main. The
host's `parseCommand` takes the `cd` path only as sent (absolute, untrimmed). Claude moves first (`cd` op →
`HostSession.changeDirectory` → `set_cwd`); the host's `move` latch then refuses every command but `stop` and `cd` (a
`cd` to the same directory gets the first answer). The latch is per attached VIEW: it does not survive a detach and
attach, so the new view takes messages and its `@` mention search, history read and Rewind use the broker's old
directory until the same `/cd` finishes (main's `relocations` still hold). A `cd` reply of `NO_ANSWER`/`CONNECTION_CLOSED` (own 60 s timeout, `CD_REPLY_TIMEOUT_MS`) is an unknown
outcome (`cdUnanswered`), never a refusal: asking again is safe (the binary answers `changed: false` where it is). A
confirmed move is recorded in `relocations` (this run only) until the next start of the agent id: the stop is tried again
(`CD_STOP_ATTEMPTS`, then `cdNotRestarted`), `listed()` reports the moved root (so the restore pass and the mux report
never write the old one back), a restart starts there, and no `/cd` is "already there". A Claude move-back that is not
confirmed is `ChangeDirectoryStranded`: the host stops the session. Codex is checked idle again right before the stop
(`beforeKill`). Do not report an unanswered move as a refusal, clear the latch on anything but a refusal, or let a
stale broker root reach the tab memory while a move is owed. **Regression check:** the `/cd` block of
`brokerManager.test.ts`, `host/sessionChangeDirectory.test.ts`, the "/cd" block of `host/claude/adapter.test.ts`
and `ipc.test.ts` "agent:change-directory", `hostProtocol.test.ts`, the "no /cd" blocks of `piManager.test.ts` and
`agyManager.test.ts` (each rule mutation-verified). Design: docs/design/agent-pane-controls.md "Change directory".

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
`npx vitest run electron/main/agent/fork.test.ts electron/main/agent/host/claude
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

**Regression check:** `npx vitest run electron/main/agent/piManager.test.ts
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
review (`review/start` takes no permissions). **Regression check:** `npx vitest run
electron/main/agent/host/codex` (each rule above mutation-verified, including each of the three permission
comparisons). Design: docs/design/agent-pane-controls.md "Codex review, turn diff and reasoning summary".

## Rewind: main dry-runs, confirms itself and re-checks; the adapter dry-runs again; points go by a per-send token

**Invariant:** `agent:rewind` (`runRewind`, `electron/main/agent/rewind.ts`) names only the pane and a point, one
rewind per pane at a time. Main checks its own view (attached, idle, nothing pending or queued, the point on a user
row), consent and holders, then the host op `rewind` `preview`, then its own native dialog (`confirmRewindDialog`,
Cancel the default and the dismiss), then all checks again, then `apply` with the preview as `expect`. Holders: any
project's live broker, another view, a starting resume, a remembered tab of the session under ANOTHER agent id, and a
cockpit-mux terminal tab started on it (`terminalsOn`, any project: this computer's daemon, and for a remote session
the host's too; either unreadable refuses); the dialog carries the delete dialog's terminal-tab caveats
(`terminalCaveatsOn`), since self-reached sessions are not seen.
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
the variable without the owner's decision. **Regression check:** `npx vitest run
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
recovered, until its tab closes) and, for a session on a remote host, of the daemon running on THAT host as well
(`agentHostTerminalSessions`; see "The holder read of another host's mux daemon"), and a resume starting
(`resumeStarting`). Per project is wrong: Claude's SDK lists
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
`confirmed` flag. The dialog names what main cannot see (`TERMINAL_STANDING_CAVEAT` always, `MUX_STOPPED_CAVEAT`
when `terminalCaveats` finds the daemon stopped with a store left behind, `HOST_MUX_STOPPED_CAVEAT` for the same on a
remote session's host, or when that cannot be asked; the gate asks only mux daemons and starts no daemon). Codex acts only on a thread `thread/list` returns for the directory; Pi's list is read only for a
directory `consentedRoot` accepts. Do not let the gate start a daemon or read its `state.db`, skip the upgrade
marker, or hand off without it.

**Regression check:** `npx vitest run electron/main/agent/sessionActions.test.ts
electron/main/agent/sessionHold.test.ts electron/main/agent/ipc.test.ts electron/main/ipc/agentHoldWiring.test.ts
electron/main/agent/terminalHolds.test.ts electron/main/providers/local/muxHarnessWindows.test.ts
src/renderer/agent/AgentLauncher.test.tsx
electron/main/agent/host/codex electron/main/agent/host/claude/history.test.ts` and
`cd remote-helper && go test -run 'Pi|Thread' ./...` (terminal-window rules over the real reader and a Unix-socket
fake daemon, `providers/local/fakeMuxSocketDaemon.ts`; each rule mutation-verified; a remote session's host read has
its own entry). Design (every caveat, the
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
`npx vitest run electron/main/agent/host/elicitation.test.ts electron/main/agent/host/claude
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
-tags libghostty ./daemon -run TestWindowMove` in `cockpit-mux`, `npx vitest run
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

## A mux daemon with no pane cannot be handed off: both launchers restart it through its own shutdown

**Invariant:** a daemon of another build that holds no session answers `mux.upgrade` with "mux handoff requires at
least one live pane" (`cockpit-mux/daemon/handoff_prepare.go`). On EXACTLY that text (`MUX_IDLE_HANDOFF_REFUSAL` in
`electron/main/providers/remote/muxClient.ts`; the protocol carries an error as text only) the launcher sends that
daemon `mux.shutdown`, waits until nothing answers on its socket and starts the new build's daemon through its
ordinary start, inside the same launch: local `liveUpgradeLocalMux` (`idle-stopped`) + `LocalMuxLauncher.ensureDaemon`
(`electron/main/providers/local/mux.ts`), remote `RemoteMuxLauncher.restartIdleDaemon`. The daemon's own shutdown
guard ("mux shutdown refused while live sessions exist") refuses while a session holds a pane: a refusal is
thrown and the daemon keeps serving (the guard and the stop are not atomic; a pane created in the few milliseconds
between them, by a second client of another build, is lost). Every other rejection (an exited or recovered pane, a manifest version, a
timeout) is thrown as it is with nothing else sent.

**Why:** the local launcher once threw every rejection, so after an app update an idle daemon refused every terminal
create on this computer ("The terminal could not be opened on This computer: mux handoff requires at least one live
pane") until it was stopped by hand, and a restart of the app did not help (the daemon is resident).

**Do NOT** signal a daemon, match the text loosely or change it on one side only, treat a refused shutdown or a
socket that still answers as stopped (a second daemon beside a live one orphans it), read a shutdown answer lost with
the channel as a refusal without checking the socket, start the new daemon outside `ensureDaemon`'s start block
(`withoutCallbackEnv`, the owner lease, the per-home single flight `ownerStarts`), or leave a socket file the stopped
daemon left in place (the start waits for the file). In tests, wait for a real daemon's exit before removing its
home: it stops by connecting to its own socket path, so one whose socket file was removed never ends.
**Regression check:** `npx vitest run electron/main/providers/local/muxIdleRestart.test.ts
electron/main/providers/remote/mux.test.ts` (each rule mutation-verified; the text pinned against the Go source) and,
with two real builds, `COCKPIT_MUX_IDLE_LIVE_OLD=… COCKPIT_MUX_IDLE_LIVE_NEW=… npx vitest run
electron/main/providers/local/muxIdleRestart.live.test.ts`. Design: docs/ARCHITECTURE.md "Cockpit-mux backend
(macOS/Linux)".

## Host/project model tables: create-only, no foreign key to old tables, no flag in `config.json`

**Invariant:** the host and project model migrations and every later one (`0015`..`0021`, listed in
`STEP4_MIGRATIONS`, `electron/main/store/migrations.ts`) only
`CREATE TABLE/INDEX IF NOT EXISTS`; they never alter, copy into or delete from an existing table,
and no new table has a foreign key to `agent_cockpit_projects` or `agent_cockpit_notes`. New flags
go to `agent_cockpit_model_meta`, never `config.json`. `getDb()` takes the verified backup
(`store/backup.ts`) BEFORE `runMigrations` when `0015` is not recorded; each attempt gets its own
directory and a failed one is kept, never reused or deleted.

**Why:** an older build opens the same profile. `foreign_keys` is ON, so an FK (with or without
cascade) makes its project removal fail or delete window records; every older build's settings save
drops `config.json` keys it does not know; `VACUUM INTO` refuses an existing target.

**Regression check:** `npx vitest run electron/main/store` (static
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
read or project action reaches an attachment; an agent call reaches one only through the agent wiring's own
presence lookup (`requirePresence` in `electron/main/agent/index.ts`, see "Agents by presence"), never through
`providerFor`. `listOpen()` is home sessions only; `activate`/`navigate` refuse a scope. An attachment holds no home
location and serves NO terminal callback, local or remote (`callbackHooksFor`: no socket bound or injected, no
request handled as the home project); its status goes on `evt:scope-status`, never `evt:status` (the
renderer keeps it in the one presence store under its scope id; `panelDataSync` and the inbox act on project ids
only: see "One Status per Presence"). The home's teardown never ends an
attachment's panel hold or terminals, and the reverse. Its spec is resolved again from its host and directory
whenever its provider is rebuilt (never a cached address), a project edit closes it (with the home) only when the
stored connection changed, with a final `disconnected` on `evt:scope-status`, its idle clock is its project's (a
touch of the project, including on leaving focus, touches it), a host address edit disconnects and closes it
(counted in the preview's `disconnects`; one that opens during the disconnect rounds refuses the edit), and
`attach` returns only once it is `connected` (a connect in flight is waited for, never evicted; an attachment's
wait ends when the session is closed or evicted, so a connect that never settles holds nothing). A host listed
only for other projects' windows refuses an address edit (its address lives in their records). The Settings mux
shutdown holds and latches attachments like home sessions. A harness terminal on a remote host (a remote project
folder or an attachment) answers to the same gate (`guardHarnessSpec`) with everything taken from THAT host: a daemon
that can respawn a pane, the approval recorded in its `remote:user@host:port:` scope, the executable found there by the
helper's `agent-which` (never a bare name, never this computer's path), the `PATH` it answers as one trampoline operand
(absolute entries only, set by main, never stored; without it a `#!/usr/bin/env node` harness fails), Pi's level and grok's holder reads and list.
`harnessHostFor`/`grokOpenDeps` (`agent/index.ts`) take them from exactly that provider; a remote backend given no
host checks is refused, a remote provider refuses a spec with no `exe`, and an older helper fails closed. A window on
this computer keeps its bare-name spec. A mux terminal record of an attachment is ONE record per window (matched by any of its pane
keys, `backend_ref` follows the window), added on a listing, DELETED only after the daemon destroyed the window
on a user close, or when a terminal of it on an attachment reports an exit with `signal === null` (a shell exit, or the daemon answering that the
pane is not found; never a 'daemon-crash' signal or a lost connection) and a complete listing taken then, with the attachment still connected, shows no window of it
(`TerminalRecorder.exited`; its pane keys are never recorded again, so a late listing brings nothing back; a pane that
exited with nothing attached reports no exit and its record stays). A tab whose window a loaded, connected topology no
longer lists never shows the attachment's body (which would be another window): after one fresh listing and record read
it says the terminal ended and offers Close (`windows/endedWindow.ts`); `windows:forget-terminal` only marks it `closed_at`, only when the host is KNOWN unable to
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

**Regression check:** `npx vitest run src/shared/hostProject/scope.test.ts
electron/main/providers/sessionManager.scopes.test.ts electron/main/ipc/scopeWiring.test.ts
electron/main/ipc/projectEditAttachments.test.ts
electron/main/windows electron/main/providers/sessionReaper.test.ts electron/main/hosts
electron/main/providers/attachmentCallback.test.ts electron/main/providers/registry.test.ts
electron/main/store/hosts.test.ts
src/renderer/windows src/renderer/terminal/scopedTerminalPanel.test.tsx
src/renderer/workspace/offHomeStrip.test.tsx src/renderer/workspace/offHomeWorkspace.test.tsx` (each rule
mutation-verified). Design: docs/ARCHITECTURE.md "Windows on Other Hosts".

## One Status per Presence: one renderer store for both feeds; only project ids are projects

**Invariant:** the renderer's connection status is ONE map, `usePresenceStore.statuses`
(`src/renderer/providerClient/sessionStore.ts`; `useSessionStore` is the same object), keyed by terminal scope id:
a project id for the project's session on its own folder's host (fed by `evt:status`), `projectId NUL hostId` for
its session on another host (fed by `evt:scope-status` through `windows/scopeStatusStore.ts`, which refuses a
plain project id and runs that scope's own teardown). Main is unchanged: no new state, transition or feed. The
status bar, its host list, the project tab's dot and `! host` badge, a tab's strike-through and the offline card
are pure derivations (`src/renderer/presence/presence.ts`, which reads no store) of an explicit project and host.

**Keep fixed:**
- **Anything that means "a project" goes by `homeStatusEntries(statuses)` or `isHomeScopeId`, never every entry.**
  The map holds scope ids too: `panelDataSync` running `loadProject`/`clearProject` for all of it would load agents
  and an epoch for a scope id and run a project teardown for an attachment's drop. It does read every presence's
  edges, but only for the panel locations that presence reaches (see "A panel location on another host").
  A reader by key (`statuses[projectId]`) is fine.
- **Both feeds write through `withPresenceStatus`** (one entry; the same status again returns the same map), with
  `setState`, so a test's plain store works. Do not give `scopeStatusStore` a store of its own again: the strip,
  the card and the status bar would read two truths.
- **A status is read by the project and host named**, never the active project's: `useProjectPresences(projectId)`,
  `usePresenceStatus(projectId, hostId)`; the status bar's tab, host and folder are one value the project's own
  workspace published (`presence/activeTabPlaceStore.ts`), read by that project id.
- **Reconnect is `reconnectPresence`** (`windows:create` with `connectOnly`) on every surface and host; do not add
  a second reconnect path or a renderer-written status.
- **A terminal on a host that is down waits** (`windows/waitingTabsStore.ts`, memory only, tab id
  `term:host:<hostId>:wait-<n>`): it opens when ITS presence connects, never the project folder's or another
  host's, and a refused create ends the tab with the reason. Never persist one or refuse with "reconnect first".

**Regression check:** `npx vitest run src/renderer/presence src/renderer/shell/presenceSurfaces.test.tsx
src/renderer/windows/scopeStatusStore.test.ts src/renderer/providerClient/sessionStore.test.ts
src/renderer/workspace/panelDataSync.test.ts src/renderer/workspace/offHomeStrip.test.tsx
src/renderer/workspace/offHomeWorkspace.test.tsx src/renderer/sessions electron/main/ipc/scopeWiring.test.ts`
(each rule mutation-verified). Design: docs/ARCHITECTURE.md "One Status per Presence";
docs/design/unified-tabs.md "A tab that waits for its host".

## Folder listing and check: by host and path, never connecting, folder names only

**Invariant:** `folders:list {hostId, path, prefix?}` and `folders:check {projectId, hostId, path}`
(`electron/main/windows/folderList.ts`, `folderCheck.ts`) serve the create dialogs' completion, Browse and
check on ANY listed host. Main checks the shape first (absolute POSIX path, no NUL or control character,
at most 4096 characters; the typed name one name), then that the host is listed, then reads: this
computer by `fs`, another host by the helper's `folderList`/`folderCheck` (`remote-helper/folders.go`),
both behind `HostFolderReads` (`windows/hostFolders.ts`) and run through one parity suite. A remote host
is read only through `HostConnectionManager.peek` + `isUp()` (`folderReadsOn`, `windows/index.ts`);
otherwise the answer is `not-connected` and nothing was sent. A listing holds `{name, link}` only, at
most 500 (`FOLDER_LIST_CAP`) within 5 s (`FOLDER_TIME_LIMIT_MS`; the helper's walk stops at 4 s), says
when it was cut short, lists a dot folder only when the typed name starts with a dot, and never enters
a link. The check answers usable, missing or unreadable and git with a branch, nothing else.

**Do NOT** resolve these through a project's session or the active project; swap `peek` for `hostFor`
(it creates and connects, and asks a host key); widen the helper methods to files, sizes or the
Explorer's `listDir`; trust the helper's answer (`parseFolderListing` checks every name and applies the
dot rule and the cap again); filter a cut-short listing in the renderer instead of asking again
narrowed (a folder past the cap would be hidden); open with plain `os.Open` in the helper
(`O_DIRECTORY`: a named pipe at the typed path would block the helper's one worker); or treat
`not-connected`, `unsupported` (an older helper's `unknown method`), `timeout` or `failed` as "the
folder is bad": they defer the check to the create, only `missing` and `unreadable` block Start.

**Regression check:** `npx vitest run electron/main/windows/folderList.test.ts
electron/main/windows/folderCheck.test.ts electron/main/windows/hostFolders.test.ts
electron/main/windows/windowsWiring.test.ts src/renderer/folders src/renderer/agent/DirectoryTree.test.tsx`
and `cd remote-helper && go test -run Folder ./...` (each rule mutation-verified). Design:
docs/ARCHITECTURE.md "Windows on Other Hosts" ("Choosing a folder"); docs/DESIGN.md "Folder listing and
check on a host".

## Agents by presence: the host comes from main's record; each presence tears down and restores only its own

**Invariant:** an agent session runs on ONE host: the project folder's, or another the project has a presence on
(an attachment, see "Terminal scopes"). Main decides which, never the renderer and never the project alone:
`agent/ipc.ts` `paneRef` pins the host of every call that names an agent from main's own window record
(`deps.agentHost` → `agentAwayHost`; a request naming a different host is refused `agent-host-not-available`
with nothing asked of any helper), and a call with no session yet (`agent:consent-check`, `agent:consent-record`,
`agent:start`, `agent:start-choices`, the session list) may name a `hostId`, accepted only when it is the home or
a host a LIVE presence of the project reaches (`deps.namedHost`). The wiring (`electron/main/agent/index.ts`)
takes everything of a call from that presence: the helper client (`client(projectId, hostId)`), the consent scope
(`consentScopeOf`: this computer's, or `remote:` + that host's typed address), the directory check, the listing
and the session-hold gates; `requirePresence` refuses a host with no live presence and never falls back to this
computer. State is per presence: the manager's sessions, the restorer (`presenceKey`), the shared listing scope,
the attention ledger and the notifier each detach, forget and restore only the agents of the presence whose
status edge fired or that was evicted (`agentPresenceEnded(projectId, hostId?)`; which presence ended is what the
caller says and an agent's host is main's record, never compared with the stored home, because `projects:update`
stores a new address BEFORE it closes the sessions); the home's edge leaves an agent on another host
attached, and the reverse. `nav:set` attaches the hosts the project's agent windows are recorded on, so their
restore runs on that presence's own `connected` edge. Exactly three routes run that attach
(`attachRecordedHosts`, `electron/main/providers/recordedHosts.ts`: open terminal records, a pin on another host,
agent windows): a user switch (`nav:set`), `projects:activate` once it succeeded, and the startup restore of the
persisted active project (`activeOrRestore`), for which the renderer sends no `nav:set`. `projects:reconnect`
(Reconnect of the shown project's own connection) attaches nothing: a presence on another host has its own
Reconnect. The attach is started in the background and never awaited (a host that is down is a WARN and that
presence's status, with Reconnect), only for the project being shown, and not again on a read of a project that is
already active. A new route that switches to a project calls the same function; never derive the hosts a second
time (`ipc/coldStartAttach.test.ts`, `providers/activeRestore.test.ts`, `providers/recordedHosts.test.ts`).

**Keep fixed:**
- **A listed broker is a presence's only by main's record** (`BrokerAgentManager.ownerOf`). Two host records can
  reach ONE account (a machine under a name and an address, `ssh localhost` beside this computer, records
  differing only in `known_hosts` or trust): both helpers then list the same brokers, and the helper keeps one
  attached client per broker, so a second presence attaching one drops the first view ("could not be attached
  again") and its restore pass would adopt the session under a second host. So: a record on THAT host names the
  owner; a record on ANOTHER host (`WindowRegistry.elsewhere`, after the tab memory reconciled) means not this
  presence's (not listed, not attached by `watchProject`, not adopted by the pass); no record at all counts by its
  origin label only on that project's own folder's host. A resume through the other record is refused
  (`HELD_OTHER_HOST`) and `revive` answers `elsewhere`: never a second view or writer. `settle` never overwrites
  an entry already under the project's own host with a copy held under another record.
- **Never mirror an entry on another host into `agent-pane-resume.json`** (`agentWindowFacts` writes the mirror
  only when the section project's home host is the entry's host). An older build starts what that file lists on
  the project folder's host: a different machine, an unapproved directory.
- **No stored key changes form.** The entry is the version-2 one under that host's id; the record an ordinary
  row with that host's id and address. A scope id is never stored.
- **An agent on another host is a tab only:** no mux agent pane, no terminal callback variables
  (`MuxAgentPanes.awayFacts`). A terminal window showing an agent as a split, moved to a project whose folder is
  on another host, has the split taken out first; one that cannot be taken out refuses the move.
- **Renderer:** a tab's presence is main's record, else the host it was opened for (`agent/agentPresence.ts`).
  Listing, forgetting, the status feed and its first read are per presence (`agentPresenceSync.ts`,
  `attentionStore.watchAttention(projectId, hostId)`): a status is applied only while the session's OWN presence
  is connected, and `panelDataSync`'s home teardown skips agents on another host. A new agent tab for a host that
  is down waits (`pendingAgent.ts` phase `waiting`): it asks main for no approval and no start, and resolves only
  on ITS presence's connect (folder check, then approval in the tab, then the start, each naming the host).
- **A presence's listing that is not awaited must not reject** (`restoreHarnessTabs`, `watchAttention` catch
  and return): an unhandled rejection there fails unrelated tests and, in the app, logs for every drop.

**Why:** every agent dependency once resolved from the project id alone, so a session on another host would have
been checked against this computer's approvals, started through the home's helper and torn down with the home.

**Do NOT** take an agent's host from the renderer, resolve a helper or consent scope from the project alone for a
call that names an agent, fall back to the home when a named host has no presence, key the restorer or the
listing by project only, run the home's teardown over every agent of the project, mirror another host's entry,
give an agent on another host a mux pane or callback variables, let `ownerOf` fall back to a broker's origin
label when its agent id is recorded on another host (or on a presence that is not the origin project's home), or
compare a presence's teardown with the project's stored home.

**Regression check:** `npx vitest run electron/main/agent/agentsOnAnyHost.test.ts
electron/main/agent/presenceWiring.test.ts electron/main/agent/agentWindowFacts.presence.test.ts
electron/main/agent/ipc.test.ts electron/main/agent/restore.test.ts electron/main/agent/sharedListing.test.ts
electron/main/agent/muxPanes.test.ts electron/main/agent/attentionLedger.test.ts
electron/main/ipc/scopeWiring.test.ts electron/main/windows src/renderer/agent/agentsOnAnotherHost.test.ts
src/renderer/workspace/panelDataSync.test.ts src/renderer/agent/AgentLauncher.test.tsx
electron/main/agent/agentWindowFacts.test.ts` (two real helpers over pipes with a stand-in codex, and a third
client over the SAME broker state for the one-account rule; the rules above are mutation-verified except two:
keying the manager's sessions by host as well as agent id survives its mutation, since agent ids are unique
across hosts, and "no stored key changes form" is held by the compatibility run, not by a mutation) and `npm run test:compat` (an agent on another host
across six older builds: record and entry kept, nothing started, the old file unchanged). Design:
docs/ARCHITECTURE.md "Agents on Any Host"; persisted-data rule: docs/DESIGN.md "Projects and windows (persisted
data)".

## agy: `session/set_config_option` sets only model and thinking; a mode inside `configOptions` is a mode report

**Invariant:** agy changes its permission mode through `session/set_config_option` with `configId: mode` and sends
no `current_mode_update` for it (probed on 1.6.1; 1.6.4 sends one, and the rule stands). The mode, Auto included, is
set only by `session/set_mode`. So the cockpit sends that method ONLY for `model` and `thought_level`, checked
twice: the adapter's client (`acp/client.ts` `checkConfigParams`: exactly `sessionId`, `configId`, `value`, a string)
and the helper proxy (`remote-helper/agent_acp.go` `acpAgyTable.configIDs`, read through `acpTableFor(harness)`, params rebuilt, `mode` and every other id refused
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
`session/set_model`, drop the config-mode read, or adopt a config answer after its `await`. **Regression check:** `npx vitest run
electron/main/agent/host/agy electron/main/agent/host/acp` and `cd remote-helper && go test -run Agy ./...` (each rule
mutation-verified). Design: docs/design/agent-pane-controls.md "Antigravity (agy) levels".

## The shipped permission default is Auto only where it was WRITTEN; a value that is not stored reads Ask

**Invariant:** `DEFAULT_AGENT_PERMISSIONS` (`src/shared/agent/permissions.ts`: Claude `auto`, Codex Auto-review, agy
Auto; Pi never asks and has none) is a value that gets written into `config.json`, never what a missing one reads
as. It is written in three places only: a brand-new profile's first file (`normalizeConfigSettings` source `fresh`),
the user's choice or Reset in Preferences, and the one-time conversion below. `normalizeAgentPermissions` keeps each
valid stored field exactly and reads everything else (no key, no entry for a harness, another shape, an unknown
value) as `ASK_PERMISSIONS`; so does an unreadable `config.json`, a manager with no Preferences reader, and
Preferences with no value. Every other "value when nothing is known" is Ask too (`ASK_PERMISSIONS` /
`AGY_FALLBACK_LEVEL`): a session with no permission record (`restorePermissions`, `agyPermissions`), an agy resume or
fork, a Codex start naming no values, the tone baseline (`permissionTone`). A stored Codex value's absent reviewer is
`user`, never filled from the default. A harness that cannot run the default starts at Ask WITH a notice (Claude
`applyStartMode`, Codex's `auto_review` retry, agy `assertMode`: not listed, refused, or an older helper; the
refused level is not set again in that view). Codex Auto-review stays a dangerous value: the Preferences confirm
compares with what is in force (`newlyDangerous(next, current)`), so one already in force needs no confirm and going
back to it (Reset and Reset all included) does; `settings:set` refuses every dangerous default (`dangerousDefaults`).
agy Auto's tone is the one constant `AGY_AUTO_TONE`; at Auto nothing is watched for un-asked actions (`watchedKinds`).

**The one-time conversion (owner's decision):** `migrateAgentPermissionDefaults`
(`electron/main/agent/permissionDefaultsMigration.ts`), called in `electron/main/index.ts` after `loadSettings()` and
the store open and before `registerIpc`, turns a STORED earlier default into Auto, per harness
(`convertOldPermissionDefaults`: Claude `default`; Codex `on-request` + `workspace-write` with no reviewer or `user`;
agy `default`). Any other stored value stays exactly; a harness with nothing stored is not converted. Its
done-marker is the `agent_cockpit_model_meta` row `agent_permissions_auto_default_v1` (`store.db`), set also when
there was nothing to convert or the file could not be read, so an Ask chosen later stays Ask. Before the file
changes it is copied to `config.json.pre-auto-default.bak` (0600, exclusive create, a numbered name when one exists);
only `agentPermissions` is written, through `ConfigStore.save`; marker, backup and write sit in one database
transaction, so a failure leaves the marker unset, logs a WARN and is tried again at the next start. This is the one
write to an established profile's `config.json` at startup.

**The conversion is told once:** a conversion that changed something gives ONE notice in the window
(`electron/main/agent/permissionDefaultsNotice.ts`, banner `src/renderer/settings/PermissionDefaultsNotice.tsx` under
the top bar: which harness went from what to Auto, the backup's file name and folder, where to change it). Whether
one is due is read from the conversion's own marker (`convertedOf`: only `outcome: 'converted'` naming a harness; a
fresh profile, nothing converted and an unreadable file give none). Its shown-marker is the `agent_cockpit_model_meta`
row `agent_permissions_auto_default_notice_v1`, written BEFORE the notice is first handed out and then held in memory
until dismissed, so it shows in one run of the app and never again; a marker that cannot be read or written gives no
notice (content in a WARN, no path), and nothing here runs at startup or throws. Do not put that marker in
`config.json`, write it after the hand-out or on Dismiss only (a failing write would show the notice at every
start), or log the backup's absolute path from the notice.

**Why:** an older build's settings save drops `agentPermissions` (builds before the defaults existed drop the whole
key; one before agy had a default drops `agy`; the latest release rewrites agy Auto as Ask). Read as "the shipped
default", that erase silently turned a stored Ask into Auto. Read as Ask, an older build can only take Auto away. A
stored Ask cannot be told from one the user chose, which is why the change of default is an explicit, backed-up,
once-only step and not a reading rule; and its marker is in the database because an older build would drop a
`config.json` flag and the conversion would run again over a choice made since.

**Do NOT** read an absent or unreadable value as `DEFAULT_AGENT_PERMISSIONS`, use it as a fallback anywhere, put the
marker in `config.json`, run the conversion without the marker check or the backup, convert a value that is not the
earlier default or a harness that stores none, rewrite a session record, send agy's mode through
`session/set_config_option`, or offer agy Auto to a session that does not list it. **Regression check:** `npx vitest
run src/shared/agent/permissions.test.ts electron/main/config.test.ts
electron/main/agent/permissionDefaultsMigration.test.ts electron/main/agent/permissionDefaultsNotice.test.ts
electron/main/store electron/main/agent/consent.test.ts
electron/main/agent/ipc.test.ts electron/main/agent/agyManager.test.ts electron/main/agent/brokerManager.test.ts
electron/main/agent/host/agy electron/main/agent/host/claude/adapter.test.ts src/renderer/settings`,
`npm run test:compat` (older builds' own settings save on a profile that stores Ask and other choices: this build
reads the stored value or Ask, never Auto) and `cd remote-helper && go test -run Agy ./...` (each rule
mutation-verified, among them every `normalizeConfigSettings` call site of `ConfigStore` read as `fresh`: the
first read, the re-read of a changed file, and a save). Design: docs/design/agent-pane-controls.md "Permission modes", "Antigravity (agy) levels";
persisted-data rule, the per-build table and the residuals: docs/DESIGN.md "Agent permission defaults (persisted
data)".

## A Claude or Codex resume starts at the session's own recorded level; a dangerous one is never restored silently

**Invariant:** a Claude or Codex start with `resume` that names no approval (the earlier-sessions picker left at "As
this session had it", the ended pane's Resume, which never sends one) takes its level in MAIN
(`BrokerAgentManager.resumePermissions`) from the record by harness session, `userData/agent-session-permissions.json`
(`sessionRecordKey`: harness, harness session id, host id; mirrored by `keepRecord` on every `settings` and `session`
event; bounded by `SESSION_RECORD_LIMIT`, the entry written longest ago leaves first). The record by agent id
(`agent-permissions.json`) cannot serve: it leaves with its tab, and a resume gets a new agent id. No record for the
session is the Preferences default, as before; an unreadable record is Ask with a notice, never the default. A
recorded DANGEROUS level is restored only when it equals the Preferences default as a whole
(`resumePermissionsOf`); otherwise each dangerous value becomes Ask's, the others stay (never looser than the
record), and the pane says so (`resumeWithheldText`): the ended pane has no approval control to confirm with. A level
the dialog names wins and goes through `checkStartApproval` as before (on such a resume the dialog sends the
Preferences default by id too, so "the default" is a choice and not "none"). agy resumes stay Ask, Pi has no level,
and a resume that attaches to the live holder changes nothing. The renderer never sends the session's level.

**Do NOT** read the level from the renderer, key this record by agent id or project, delete an entry when a tab
closes, restore a dangerous value that is not the Preferences default, fall back to the Preferences default on an
unreadable record, or change the form of `agent-permissions.json`. An older build neither reads nor writes the new
file. **Regression check:** `npx vitest run src/shared/agent/startOptions.test.ts
electron/main/agent/permissionRecord.test.ts electron/main/agent/ipc.test.ts
src/renderer/agent/AgentLauncher.test.tsx src/renderer/agent/AgentPaneLeaf.test.tsx` and the "a resume of an earlier
conversation starts at the session's own recorded level" block of `electron/main/agent/brokerManager.test.ts` (real
helper, stand-in codex; each rule mutation-verified). Design:
docs/design/agent-pane-controls.md "Which mode a start uses"; persisted-data rule: docs/DESIGN.md "Agent permission
defaults (persisted data)".

## A Claude effort lives only in the binary that took it; main sets it again when the agent id starts again

**Invariant:** Claude holds an effort chosen in the pane or the New agent dialog only in the running binary's flag
layer (`applyFlagSettings`). A new binary under the same agent id (a restore after its broker went, a restart, a
`/cd`) resumes the conversation's MODEL by itself but runs the model's own effort, so the pane showed the right
model at the wrong effort. `BrokerAgentManager.setSetting` records an effort a Claude or Codex session took, by agent
id, in `userData/agent-efforts.json` (`effortRecord.ts`, a file of its own: the other agent records' parsers refuse
an extra field), only on a successful reply; deleted on close and by a model change whose new model's list (in the
view, published before the reply) no longer offers it (`keepEffortFor`, the rule both adapters' `setModel` apply to
their own choice); `reapplyEffort` (called from `revive`, `restart` and `changeDirectory`, never
awaited by them) sends it with the pane's own command once the new view lists it, reading the value again at send
time, and one the view does not list is not set (warn notice `effort-not-restored`; the picker keeps naming what
runs). Do not add the effort to `agent-permissions.json`, `agent-session-permissions.json` or the tab memory, await
it inside the restore's single-flight window, or send a level the view does not list. Pi (its own session) and agy
(`agy-session-choices.json`) are not in it. **Regression check:** `electron/main/agent/effortRecord.test.ts` and the
"the effort it was started with or last took is set again" block and the `/cd` effort case of
`brokerManager.test.ts` (real helper, stand-in claude and codex; each rule mutation-verified) and `npm run
test:compat` (older builds leave the file byte for byte). Design: docs/design/agent-pane-controls.md "Start options";
persisted-data rule: docs/DESIGN.md "Agent effort record
(persisted data)".

## A restart-on-change (agy Skip permissions, Pi tools, a typed `/restart`) needs nothing under way; `starting` is not idle

**Invariant:** `restartBlocker` (`src/shared/agent/restartGate.ts`) is the one rule for when a setting change that
restarts the harness on the same session may run: main's `assertRestartable` (`setAgyLevel`, `setToolAccess`, before
consent AND as `beforeKill` right before the stop) and the pane's disabled choices (`settingMenuEntries`, reason from
`restartBlockedText`), and the typed `/restart` (`BrokerAgentManager.reload` via `agent:reload`: `assertReloadable`
before consent and as `beforeKill`; the pane's `parseRestartCommand`, words from `restartCommandBlockedText`). It
refuses a restore, no attached view, an ended session, any pending request or `waiting`, a `starting` view, any other
non-idle state, background work the view shows (a grok background row, a running Claude background subagent: a new
binary does not run it on), and a queue. Do NOT "fix" a refusal by counting `starting` as idle (as
`attentionOf` does): the agy adapter publishes its Permissions picker when its initial `set_mode` settles, before its
start ends, so the picker shows while the view is `starting` on every start, restart, reattach and restore, and a
restart there cuts that start; a mode or model pick in flight reads `running` for the same reason. The usual cause of
the refusal is agy asking for an approval (`waiting`): the pane disables Skip with "answer or stop the pending request
first". **During every such relaunch** (`relaunchAt`, also `/cd`) the session is in `relaunching` from the stop until
the start settles: `viewEnded` must not read the old view's end as the harness ending (it showed "no longer running"
and could write `halted`) and `attach` must not open a view on the stopped broker; do not drop either guard. The pane's
`/restart` replaces a session-listed `restart` in the `/` list and is never sent as text. **While any of these holds the
agent (`starting`) nothing may change under it:** a user setting or model change is refused (`SETTING_WHILE_RESTARTING`;
main's own go through `applySetting`/`applyModel`), one already sent is answered first (`changesSettled`), the
permissions are read after the stop (never before the awaits), Close is refused (`CLOSE_WHILE_RESTARTING`) and holds the
agent itself, a presence end or a window move marks the relaunch `abandoned` (no view back), and an isolated quit waits
for `holds`. **Regression check:**
`restartGate.test.ts`, the "/restart" block of `brokerManager.test.ts` and the "a typed /restart" blocks of
`piManager.test.ts`, `agyManager.test.ts` and `grokManager.test.ts`, `restartCommand.test.tsx`, the "refused while anything would be cut" block of
`agyManager.test.ts` (real helper, fake agy), `piManager.test.ts` "changing the tool level" (both checks: before
consent, and a turn started inside `authorize` refused by `beforeKill`), and the Permissions picker block of
`agyControls.test.tsx` (each rule mutation-verified, the agy and Pi `beforeKill` included). Design: docs/design/agent-pane-controls.md
"Antigravity (agy) levels", "Restart in place".

## The Claude Agent SDK is downloaded into the app's profile, never shipped, loaded only from there

**Invariant:** the package holds no file of `@anthropic-ai/claude-agent-sdk` (a devDependency; `electron.vite.config.ts`
keeps it external, `electron-builder.yml` excludes it and its `-<platform>` packages). The packaged app loads only
`<userData>/sdk/<version>/sdk.mjs` by its file URL (`loadClaudeSdk`, `electron/main/agent/claudeSdk/loader.ts`):
never `node_modules`, a global prefix or `NODE_PATH`, never a system npm or Node; the app writes only `<userData>/sdk`
and `claude-sdk-consent.json` (`net.fetch` also uses Chromium's HTTP cache and cookie jar in the same profile). Which
source loads is `loadsSdkFromProfile(app.isPackaged, env)`, read at each use, never at module load.
`ClaudeSdkInstaller` (`claudeSdk/installer.ts`) installs it: **never without the yes of main's own dialog**
(`confirmSdkDownloadDialog`, Cancel the default; no "confirmed" from the renderer), remembered per version in
`claude-sdk-consent.json` (unreadable = not asked); a start after a decline is refused unasked, only Install asks
again; **a `background` caller (`revive`, a view attaching) never asks or downloads** (restore writes nothing, the
view waits in `connecting`). The bytes must equal the pinned integrity (`claudeSdk/pin.json`) AND the registry's
version document must publish it (`download.ts`); a redirect the fetch hands back is followed only within the
registry's origin (Electron's `net.fetch` may reject one instead: that fails closed); size caps and timeouts; the
length-equals-`Content-Length` check is skipped under a `Content-Encoding` (fetch decodes and keeps the encoded
length, which would refuse every gzip-encoded answer). Files are verified at install only (a load checks the marker
and `sdk.mjs`), so a marked install damaged later is not repaired by itself. `tar.ts` accepts only regular files and directories under `package/` (links, devices, absolute, `..`,
duplicates by case, too many or too large entries refuse the whole archive), checks everything before writing, writes
`0644` with `wx`; nothing of the package is run (no npm, no install scripts) and only its one tarball is fetched.
Unpacked into `.incoming-<uuid>`, marker written last, renamed into place; a directory without the marker is never
loaded; one flight for concurrent first uses. Every Claude launch funnels through `prepareLaunch`'s `ensure`.

**Do NOT** add a value `import` of the SDK outside `loader.ts`, move it back to `dependencies`, drop the vite
`include` (the SDK would be bundled into `out/main`), fetch a URL taken from the registry's answer, run npm or any
package script, let a restore or a view download, or load a directory without its marker. **Regression check:**
`npx vitest run electron/main/agent/claudeSdk electron/main/agent/brokerManager.claudeSdk.test.ts
electron/main/ipc/claudeSdkWiring.test.ts electron/main/callback/packaging.test.ts src/renderer/agent/claudeSdkPane.test.tsx`
and the SDK blocks of `ipc.test.ts`, `restore.test.ts`, `AgentLauncher.test.tsx`, `host/claude/adapter.test.ts` (fake
registry on 127.0.0.1, stand-in tarballs; `claudeSdkWiring.test.ts` runs the real `registerIpc` and agent module with
a stand-in `app`). Mutation-verified, each rule but one: the body-equals-`Content-Length` check survives its removal
(Node's fetch already fails a body cut short); see docs/TEST_PLAN.md "Claude Agent SDK download". Not run: a real
registry, Electron's `net.fetch` (so a redirect under it, and a proxy), a packaged app. Design: docs/design/agent-pane-controls.md "Claude Agent
SDK download"; docs/BUILD.md "Claude Agent SDK"; persisted data: docs/DESIGN.md "Claude Agent SDK install and consent
(persisted data)".

## Grok: a native pane and a terminal pane, one writer across both; Ask is the process's; main decides the terminal argv

**Invariant (native):** grok is a native harness (`NATIVE_HARNESS_IDS` is `HARNESS_IDS`): `grok agent
stdio` under the helper's broker behind the ACP proxy with grok's own row (`acpGrokTable` in
`remote-helper/agent_acp_grok.go`, `GROK_TABLE` in `host/acp/protocol.ts`; a new `_x.ai/` method needs both, under its
exact wire name and param keys). **Ask is set by the process:** the helper starts every grok with
`GROK_AUTO_PERMISSION_MODE=false` (after removing the user's own value and `GROK_CONFIG*`), so the only level is
`{grokLevel: 'ask'}`; `DEFAULT_AGENT_PERMISSIONS`/`ASK_PERMISSIONS` hold no grok entry, Preferences has no grok row,
`agent:start` refuses a grok start naming an approval, and a missing, unreadable or foreign record is Ask. grok's
`plan`/`ask` are conversation modes (`grokMode`, a plain `session/set_mode`), never levels. Approval cards answer only
`allow_once`/`reject_once` options and `allow-edits-session` by exact id (adapter and helper both). A session id is
never sent as `resume`: the launch names `sessionId` (`launchIdentity`).

**One writer, decided in main, in both directions, across every project on the host** (grok refuses a second process
only by its own `held_by_other_process`, and `grok -r <unknown id>` silently starts a new session):
- Native side, `BrokerAgentManager.grokDecision` on every start with a session id, restart
  (`refuseGrokHeldElsewhere`) and restore (`revive` answers `elsewhere`): the host's brokers (`grokStartDecision`: this
  project's live one in the same directory is attached to, any other refuses), then the grok terminal panes of every
  project (`deps.grokTerminals`), then, for an id the renderer named (`picked`), grok's own list for the directory
  (`threads('grok', root)`; an id not returned, a child session id included, refuses). Any source that cannot be read
  refuses, naming why (`GROK_TERMINALS_UNREADABLE` + the cause: a daemon that keeps no specs never passes by trying
  again); a new session asks nothing. grok starts are serialized (`oneStart`). `deps.grokTerminals`
  (`agent/index.ts`) has three sources, each needed: the terminal opens starting now (`grokTerminalStarting`), this
  computer's daemon (`terminalHeldSessions`) and, for a presence on another computer, that host's
  (`harnessWindowSessions`); without the dep the manager fails OPEN.
- At a restore, a terminal tab on the session or terminal tabs that cannot be read are refusals FOR NOW
  (`isHeldForNow`, `restore.ts`): nothing started, nothing written (no `halted`, no `tries`), the tab keeps the
  reason, the next connect asks again. Written as `halted` the tab would never start again by itself.
- Terminal side, `checkGrokResume` (`electron/main/ipc/harnessTerminal.ts`), in this order, each failing closed: no
  other open of the id under way (`releaseHarnessSpec` after the pane create, success or not), no terminal pane of any
  project (`GROK_HELD`), no broker, remembered agent tab of any project or native start under way
  (`GROK_HELD_NATIVE`), and grok's list for the approved directory returning it.
- There is no switch between the two views (`harnessSwitchesViews('grok')` is false; `harnessHasTerminalView('grok')`
  stays true), and one `agentConsent.grok` list whose text is always the terminal UI's (`GROK_CONSENT_TEXT`).
- A load grok refuses as held fails the start naming the holder, and the adapter stops the broker it launched (never
  `KeepBrokerError` there): left running it would be listed as the session's holder until its idle period.

**Terminal pane:** it starts only through `guardHarnessSpec`: a request names the directory and maybe `resume`; main
picks a new id and the executable (`agent/grokExe.ts`, nothing run); the argv is exactly `[exe, '-s'|'-r', uuid]`; the
stored spec (with `exe`) is at most 4096 bytes. No resume in place, no hand-off into a grok pane
(`MuxTopologyPane.vendor`), no broadcast into one. An executable with "=" would be read by `env` as a variable.

**The older Cursor agent (owner, 2026-12-30):** only when no `grok` is found anywhere, `agent` is looked for in the
same places (main `findGrokExe`, helper `findGrokInstall`, one rule) and classified by its REAL path, never run:
under `<home>/.grok/` it is grok; `…/cursor-agent/versions/<digit…>/cursor-agent` is the older, date-versioned Cursor
agent (`legacyCursorAgent`); anything else is ignored; `cursor-agent` is never looked up. It has no `agent stdio` and
takes an unknown word as a PAID prompt, so it runs only as a terminal tab, argv exactly `[exe, '--resume', uuid]`
(main's new id only: a request naming an earlier session is refused, `GROK_NO_EARLIER_SESSION`, since no list can
confirm it and a wrong id or folder silently opens an empty chat), and every native run is refused
by the helper (`findGrok` → `errCursorAgentTerminalOnly`: broker, `agent-start`, the one-shot `agent-threads grok`).
`agent-which grok` answers it as `legacyCursorAgent` with `path: ""`, so an app that reads only `path` sees "not
found"; the dialog shows `terminalOnly` (Start unavailable, no list, no native options). The stored spec keeps the
grok form; the legacy mark is never stored.

**A turn grok starts by itself** is read by the helper from a turn's own update with no client prompt open
(`grokTurnUpdates`). `tool_call_update` is NOT in that set: after a load of a session that had a background command
grok sends that command's completed update with no turn and no `turn_completed` behind it, and read as a start it
left the pane busy for good. A view's Interrupt also ends the helper's self-turn state (`grokCancelSentLocked`).
Interrupt is always `session/cancel` with `_meta.cancelSubagents: false`; Close tab and every stop main asks for run
Stop all first. A restart for a setting change or a typed `/restart` is refused while a background row runs
(`restartBlocker`'s `background`: grok's rows, and Claude's running background subagents). The helper's stop records (`background-bound`, or a kill) are read on a restart
and a restore of that agent id and told once per run (`noteKilledStop`, `shownStops`).

**The un-asked-action rule stays; its exemptions are exact.** Besides `search_tool`/`spawn_subagent` (by name, kind
and namespace) only grok's read of its own output is exempt: `get_command_or_subagent_output` carries no `x.ai/tool`,
so `isOwnReadFrame` (`host/grok/policy.ts`) checks EVERY frame of the call (title, kind `other`, no classification,
input `task_ids`/`timeout_ms` only). A child session's update marked `_meta.isReplay` is history whenever it arrives
(`childHistory`): grok replays a child's history on its own, after the load's answer on some hosts, so never bound it
by the load window; judged as live it stopped every restore. After an Interrupt the steps of a subagent still running are said again (`AgyMapper.running`).

**Do NOT** store a grok default or level other than Ask, send `_meta.autoMode`/`yoloMode` or a `GROK_*` variable from
main, answer an "always" option, let the renderer name a terminal id or executable, add an argv flag, write grok's
config or trust files, return `[]` for a list or holder read that failed, drop either side of the one-writer check or
key it by project, drop a source of `grokTerminals` or answer `starting: () => false` in `grokOpenDeps`, run grok's
argv or any grok subcommand against the older Cursor agent, run an `agent` to tell what it is, take an `agent` while a
`grok` is found, look up `cursor-agent`, read `~/.cursor`, put the older agent's path in `agent-which`'s `path`, write
`halted` for a refusal `isHeldForNow` names, add a view switch for grok, put `tool_call_update` back in `grokTurnUpdates`, exempt a tool by its
title alone or bound a child's replay by the load window, or add a grok terminal Resume without the existence and holder checks.
**Regression check:** `npx vitest run grok electron/main/agent/cursorAgentLegacy.test.ts electron/main/agent/harnessExhaustive.test.ts
electron/main/agent/presenceWiring.test.ts electron/main/windows/createWindow.test.ts electron/main/ipc/terminalCreationWiring electron/main/agent/ipc.test.ts
src/shared/agent/restartGate.test.ts src/shared/agent/permissions.test.ts electron/main/agent/permissionRecord.test.ts
src/renderer/agent/AgentLauncher.test.tsx src/renderer/workspace`, `cd remote-helper && go test -run 'Grok|CursorAgent|ClassifyAgent|AgentWhich' ./...`
and `npm run test:compat` (a fake grok over the real helper, `grokManager.test.ts`; each rule mutation-verified; no
real grok was run, and no turn with one has been run in the app). Design: docs/design/unified-tabs.md "Creating a
tab"; docs/design/agent-pane-controls.md "Grok levels and controls"; persisted data: docs/DESIGN.md "Projects and
windows (persisted data)".

## Known upstream noise

Radix Select (`@radix-ui/react-select` 2.2.6, latest as of writing) logs
`Warning: Each child in a list should have a unique "key" prop. Check the
render method of Select.` for every Select rendered in the Preferences dialog.
The cause is inside the hidden form-support `BubbleSelect` in the Radix bundle:
it passes a literal 2-element JSX children array (`[option-or-null,
Array.from(nativeOptionsSet)]`) without keys on either element. This is not
fixable at our layer; our `src/renderer/ui/Select.tsx` already de-dupes and
keys its visible options. Treat it as upstream noise until Radix patches it.
