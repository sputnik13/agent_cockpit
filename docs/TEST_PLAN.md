<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=test_plan -->

# Test Plan

## Strategy

Unit-first for transport-agnostic logic (the provider contract, patch/hunk
mapping, the helper protocol codec, the session state machine), integration
tests for the `LocalProvider` against a temp git repo, Go tests for the remote
helper, and jsdom render tests for renderer panels and primitives. Live remote
integration (real ssh2 against a loopback host, helper upload, tmux
attach/reattach) is deferred; the remote codec and result-mapping logic are
covered by unit tests that exercise `RemoteProvider`/`HelperRpcClient` over an
in-memory stream instead. Renderer tests use a fake `WorkspaceProvider` so
panels never touch a real transport.

## Unit Scope

- `parsePatch` round-trips unified diffs (hunk count, line classification, line
  numbers); `hunkMap` / changed-block mapping returns the expected new-line set
  for a fixture patch.
- `HelperRpcClient` JSON-RPC framing/codec: request/response correlation by id,
  server-push `watch` event dispatch, and handshake/protocol-version handling
  over an in-memory `PassThrough` pair (no live SSH or built binary).
- `SessionManager` state transitions: open, activate (only `activeId` moves — no
  suspend of other live sessions), close, closeAll, and active-id persistence;
  per-session watch lifecycle (one sub per live session; stopped on
  disconnect/failed AND eviction; `watchSubCount` exposed as a test seam);
  failed-connect eviction (no dead provider cached → reconnect retries);
  disconnect keeps the project selected; reconnect evicts + rebuilds a fresh
  provider; status forwarding is wired before connect (the first `connected`
  transition is delivered, not
  dropped); eviction listeners fire so IPC caches are disposed.
- `ConnectionMachine`: every legal transition succeeds and every illegal one is
  rejected (no-op + warn, never thrown); concurrent `connecting`/`reconnecting`
  requests coalesce to the in-flight transition; `shortCircuitConnected` for
  local; subscribers receive the full sequence including `connecting`/
  `reconnecting`.
- `RemoteProvider` result mapping: `mapGitStatus` porcelain/name-status codes,
  `assembleChangeset`, and `parseBeadsJsonl` against fixture inputs.
- Renderer beads graph selectors/layout and content-mode selection.
- Persisted-profile continuity: `electron/main/config.test.ts` loads a populated
  prior profile and asserts the saved terminal backend, renderer, font size,
  config bytes, and profile marker remain unchanged; the Electron-ABI
  `electron/main/store/projects.test.ts` migration fixture verifies existing
  local/remote project IDs, connection data, and ordering survive later schema
  migrations. `scripts/test-dev-supervisor.mjs` protects normal development's
  historical profile identity and absence of a `userData` override while
  keeping packaged identity and explicit isolated launches distinct.
- macOS dev-launcher lifecycle: `scripts/test-dev-supervisor.mjs` verifies the
  generated launcher is a background-only Dock agent, normal dev keeps the
  historical profile and persistent resources, isolated dev cleans only its
  unique resources, and a simulated Electron-main exit reaps the Vite process
  group and supervisor.
- tmux control-mode shared protocol
  ([src/shared/tmux/parser.test.ts](../src/shared/tmux/parser.test.ts),
  [codec.test.ts](../src/shared/tmux/codec.test.ts),
  [layout.test.ts](../src/shared/tmux/layout.test.ts)): framing,
  `%begin`/`%end`/`%error` reply correlation, `%output` octal decode (including
  raw-byte preservation through the `Uint8Array` path), notification typing,
  and window-layout-string → tree parsing for single/h-split/v-split/nested
  layouts. Pure; no tmux required.
- Local PTY process ownership: production daemon launch omits the owner pipe and
  survives Electron quit; `COCKPIT_MUX_EPHEMERAL=1` opts isolated tests/dev into
  owner-pipe EOF shutdown. Owned-pane tests prove natural shell exit cleans
  same-session helpers before `cmd.Wait()` reaps the leader, pinning its SID
  during enumeration. Handoff transfers the original leader identity; the
  adopter seeds member identities before ACK, then begins lifecycle mutation
  only after ACK. After leader exit, adopted cleanup is fail-closed and signals
  only recorded identities that still match. A direct launcher test verifies
  `stopLocalMuxOwners()` leaves a production daemon serving `session.list` but
  releases an ephemeral daemon. The packaged Playwright topology test covers
  app quit/relaunch; the dedicated SIGKILL test verifies owner-pipe cleanup.
  The adopted-pane race for a helper created after the last sample is
  documented in [the process-lifecycle record](operations/process-lifecycle.md).
- Mux lifecycle serialization: race natural pane exit against `Operations.Close()`;
  attachment `Finalize()` and `Close()` must not overlap or run on an already
  closed attachment. Multi-pane logical-session shutdown finalizes every pane
  before reaping the shared catalog rows, so foreign-key dependencies remain
  valid through final keyframe writes.
- Real local tmux integration uses a per-test `-L ac-test-*` socket and kills
  only that server during teardown. It must never connect to the developer's
  default `agent-cockpit` socket.
- Renderer control-mode reducer/UI
  ([src/renderer/tmux/tmuxStore.test.ts](../src/renderer/tmux/tmuxStore.test.ts),
  [controlTerminal.test.tsx](../src/renderer/tmux/controlTerminal.test.tsx),
  [extractScreenTitle.test.ts](../src/renderer/tmux/extractScreenTitle.test.ts)):
  notification sequences reduce into the correct per-project windows/panes/
  layout state, pane output writes to the bound xterm, input emits the right
  `tmuxControl:input` hex command, and SCREEN-style title sequences extract
  cleanly across chunk boundaries.
- Renderer live-refresh orchestration (`panelDataSync`): a per-session
  `connected` status loads the Changes + Workgraph slices of the location that
  project shows; a watch event refreshes the slice of the location it was
  watched at (an event without a location concerns the project's home; a copy
  sent for another project holding the same location is dropped)
  (`.beads/*` → reload the graph; `.git/HEAD`/`refs` → reload worktrees; other
  working-tree paths → refresh the changeset only) and is a no-op for a location
  no panel holds; `disconnected`/`failed` clears the slice (`clearForDisconnect`)
  and a removed project evicts it (`evict`). Load/refresh always target the
  event's location key, never `activeId`.
- Renderer per-location store slices (`changesStore`/`beadsStore` `byLocation`):
  load/refresh/clear/evict isolate per location; the active selector returns only
  the slice of the key the navigation value gives the active project (no
  cross-location bleed at any frame); per-slice selection/view memory is retained.
- **Watch policy** (`src/shared/watch/policy.ts`): `classifyWatchPath`
  category mapping — working-tree / git-state / beads / excluded (null);
  `-wal`/`-shm`/`.lock` → excluded; `isHiddenFromChanges` with and without
  `showAll`; `deriveWatchSpec` shape includes expected interest paths and
  `DIRECTORY_GRANULARITY` entries.
- **Ingest pipeline** (`electron/main/watch/ingest.ts`): debounce/coalesce
  with the single `WATCH_DEBOUNCE_MS`; path normalization to repo-relative
  POSIX; category aggregation across batched events; WAL echo suppression
  (`.beads/beads.db-wal` and `.beads/beads.db-shm` paths produce no output).
- **Renderer dispatch hub** (`src/renderer/watch/hub.ts`): events routed only
  to matching-interest subscribers; subscribers with no matching category
  receive nothing; unsubscribe correctly stops delivery; the `projectId` tag is
  carried on the event so `panelDataSync` can route by `(projectId, category)`.
- **Session idle reaper** (`electron/main/providers/sessionReaper.ts`):
  `sweepIdleSessions` (injected clock + fake `SessionManager`) selects only
  stale, non-active, settled **remote** sessions; never reaps the active session,
  a local session, or a `connecting`/`reconnecting` one; re-checks
  `activeProjectId()` immediately before `close()`; respects the
  `sessionIdleTimeoutMin = 0` off switch; isolates a per-session `close()` error
  and continues; reads status from `statusOf` (the machine), never a renderer
  enum. `normalizeSettings` clamps `sessionIdleTimeoutMin` (default 20, `0` =
  disabled, negatives/non-numbers → default, upper bound).
- **Reserved-window reconcile** (`reconcile` in
  `src/renderer/tmux/controlSession.ts`): clean session → no-op; missing reserved
  → create; duplicates → kill extras keep the lowest-id of each class; survivor
  `run-N` renamed to `run-1`; empty `list-windows` → `{bail:true}` (no create, no
  init); all-hidden → create first terminal; single-flight acquire shares one
  ensure promise and a bail does not consume the init guard. Pure, no I/O.
- **Remote transport conformance** (`Ssh2Transport`, ssh2 stubbed via the
  `createClient()` seam): `connect` builds the expected config for privateKey and
  agent fallback and errors when neither is available; the `hostVerifier` rejects
  a mismatched key with `phase:'hostkey'`; `exec` captures stdout/stderr
  separately, returns `code` (`null` on signal), never rejects on non-zero,
  rejects when not connected; `openPty`/`openShell`/`execStream` deliver raw bytes
  (a `>0x7E` powerline fixture arrives unmodified). The whole suite runs twice:
  against `Ssh2Transport` and against `SharedHostTransport` over a host pool of
  `Ssh2Transport`s (what the factory returns). `Ssh2Transport` also maps a
  `keepalive` option to ssh2 (none without it), destroys the connection on an
  `error` after `ready` without throwing, and rejects a refused channel open with
  `ChannelOpenRefusedError`; the shared transport retries that open on a second
  connection, keeps the budget at 8 afterwards and sends later opens to the
  second connection, not back to the refused one. ESLint
  `no-restricted-imports` bans `ssh2` outside the impl.
- **Shared SSH connection per host**
  ([hostLink.test.ts](../electron/main/providers/remote/hostLink.test.ts), fake
  physical connections, no network): two projects connecting at once share one
  handshake and each opens its own helper stream; a failed handshake fails every
  waiter and is not cached; every pooled connection carries the pool keepalive;
  five long-lived channels at budget 2 open three connections and none fails; a
  server limit of 3 sessions makes the fourth open be refused, marks only that
  connection full (the budget stays 8, later opens go to the new connection) and
  succeeds on a new connection without touching the project's status; a refusal
  on a second connection lowers the limit to the floor (budget 2) and it resets
  once the link has no connection; a refusal that is not about capacity fails the
  open with no retry and teaches nothing; repeated refusals give up after three
  opens; an open the server never answers retires the connection after 20 s
  (its projects disconnect, its socket is destroyed, the next connect handshakes
  again); a Reconnect onto a lingering connection that died silently probes it
  and connects anew without killing it; a third project whose probe goes
  unanswered gets a new connection while the two projects on the probed one stay
  connected; a connection that answered within 5 s is reused without a
  probe; a disconnect abandons an exec that never returns so the connection still
  lingers out; a disconnect during an overflow handshake leaves no slot or
  dependency on the new connection; overflow connections go to the target
  resolved when the link was made, even after `~/.ssh/config` changes; one
  project's disconnect closes
  only its channels while the other's helper, terminal and execs keep working; a
  connection closes only after its last user plus the linger and a reconnect in
  the linger reuses it; a disconnect during the shared handshake cancels only that
  project; a drop disconnects exactly the projects that depend on the connection
  and EOFs their channels elsewhere; a dropped project cannot obtain a channel on
  a connection another project re-established, and a channel that opens after its
  project disconnected is closed; aliases of one account share a key and other
  identities or host-key policies do not.
- **Reattach over the shared pool**
  ([sharedTransport.reattach.test.ts](../electron/main/providers/remote/sharedTransport.reattach.test.ts),
  real `RemoteProvider` wiring over a pool of fakes): a control channel reopened on
  a new pooled connection after a refusal raises epoch 2 and nothing else (no
  transport state event, machine `reconnecting -> connected` only through the
  manager hooks, the other project on the host sees nothing); the same for a mux
  bridge reopened on a new connection; a drop of the shared connection is reported
  once per project, and a dropped project's control manager never reattaches on
  the connection another project re-established while that project's own manager
  does, with a fresh epoch.
- **The host owns the connection**
  ([hostConnection.test.ts](../electron/main/providers/remote/hostConnection.test.ts),
  real `RemoteProvider`s and `SessionManager` on the shared pool of fakes and a fake
  helper with real RPC framing; [projectStatus.test.ts](../electron/main/providers/remote/projectStatus.test.ts)):
  three projects on one host make one handshake, one helper launch and one
  dev-environment `ensure()` and each bind its own socket; a project is
  `connecting` during its bind and `connected` only after it; a changed dev
  environment is ensured again without a new helper; two `~/.ssh/config` aliases
  of one account share the host but keep their own consent prefix; switching among
  connected projects connects nothing, launches nothing and starts or stops no
  watch; disconnecting one project unsubscribes only its watch and unbinds only its
  socket while the others keep answering; a project that starts connecting while
  the last other project leaves keeps the host; releasing the last project ends the
  helper; a dropped host connection disconnects each of its projects once with
  `host connection lost` while another host is untouched; the helper ending alone
  is a host loss; a project that was `reconnecting` ends `failed`; a drop during a
  bind fails that connect and another project's reconnect does not revive it; a
  declined backend switch fails host and project and ends the helper. The
  projection and the walk along legal edges are tested alone (no new edge).
- **The host owns the mux bridge**
  ([hostMux.test.ts](../electron/main/providers/remote/hostMux.test.ts), real
  `RemoteProvider`s and `HostConnection`s on the shared pool of fakes, a fake helper
  and a fake daemon with real mux framing whose bridge rides an exec stream of the
  host's transport): three projects on one host open one bridge channel with one
  launch while another host has its own; every request names its own project;
  projects opening together on a cold host launch once; the daemon start goes
  through the host's dev-environment wrap; a project that is not connected never
  reaches a bridge another project keeps up; one project's disconnect (or the loss
  of only its own link) keeps the bridge and the other projects live and the last
  one closes it; a reply or a `session.stolen` event for a project that left is
  dropped while the others still get theirs; a channel drop reattaches once for the
  host and hands one new epoch to every project, each machine seeing `reconnecting
  -> connected` and the host link not moving; a bridge that cannot reattach fails
  every project on it (`mux channel lost`) after one backoff cycle while the host
  stays connected; a stolen pane does not stop the bridge for the others; a host
  loss closes the bridge with nothing reattached and a reconnect opens a new one;
  a latched project does not keep a reconnected one off the bridge
  ([muxResident.test.ts](../electron/main/providers/remote/muxResident.test.ts) keeps
  the per-project shutdown latch contract over a connected host). A project that
  loses its own link detaches only its own mux panes (the fake daemon models panes per
  project) while the other project's stay attached and polled, and on reconnect a
  reattach-only open finds its pane again without a new shell. A Settings shutdown
  that latches every project while the bridge's reattach is in flight ends with every
  project `connected`, whether the daemon refuses or stops; a project latched after
  the cycle started still hears it exhaust (`failed`), and one latched before the drop
  hears nothing. A view is a bridge user only from its first open (one that never
  opened neither keeps the bridge up nor holds it) and never opens again once closed.
  Restore passes of one helper asking together share one `agent-list`, a later pass
  lists again, a replaced helper is a new scope, and the wiring main uses
  (`sharedRestoreSessions` over a real `BrokerAgentManager.listed` with its listing
  argument) keeps each project's own sessions without asking the project's client
  ([sharedListing.test.ts](../electron/main/agent/sharedListing.test.ts)).
- **Control-mode scrollback single-source** (`src/shared/tmux`):
  `capturePane(id, { startLine: TERMINAL_SCROLLBACK })` emits `-S -N` and an
  omitted `startLine` preserves the no-`-S` form; the local opener sets `-g
history-limit` to `TERMINAL_SCROLLBACK` before `new-session`.
- **Changes surface filter**: `isHiddenFromChanges` hides `.git/**` and
  `.beads/**` when `showAll = false`; reveals them when `showAll = true`;
  non-hidden working-tree paths pass through in both modes.
- Rendered Markdown (single-pass unified pipeline + `rehype-sanitize` +
  DOMPurify): a corpus fixture exercises headings, nested/ordered/task lists,
  tables, blockquote, hr, strikethrough, inline/fenced/indented code,
  autolinks, reference links, footnotes, and images. Assertions cover
  construct presence, cross-block reference-link resolution, top-level
  `data-start-line`/`data-end-line` annotation, changed-block callout matching
  against `changedLineSet`, `rehype-highlight` token emission, sanitization
  (no `script` survives; no `javascript:` href; no inline event handlers),
  and the safe-link/image transform (`target`/`rel`/`data-external` on
  absolute anchors, `data-localpath` on relative links, `data-inert` on
  empty/unsafe anchors, and `data-fragment` plus scoped scroll/focus navigation
  for matching authored and generated in-document fragment targets; blocked image src
  collapses to alt-text span).
- **Bare/inline HTML in Markdown prose** (GitHub-style sanitation,
  `docs/ARCHITECTURE.md` "Untrusted repository content"): positive cases
  (`<details>`, `<sub>`/`<sup>`/`<kbd>`, hand-authored tables) render;
  negative cases (`script`/event-handler attributes/`iframe`/`style`/`class`/
  disallowed protocols) are stripped; the two deliberate protocol widenings
  (`href` gains `file:`, `img[src]` gains `data:image/*`) are scoped exactly
  — a non-image tag or a non-image `data:` MIME type is rejected; a
  ` ```html ` fence still renders as a plain code listing, matching GitHub;
  `rehype-sanitize` runs before `rehype-highlight`/the safe-link/image
  transform. SECURITY: a forged `data-start-line`/`data-mermaid-id` on
  attacker-authored bare HTML resolves to the true re-derived value (or is
  absent), never the forged one — the schema never allowlists these four
  attributes by name (ARCHITECTURE.md "Untrusted repository content"); both
  tests fail with the four names put back in the schema. ROBUSTNESS: a
  document with thousands of unclosed inline-HTML tags (a `rehype-raw`
  stack-overflow trigger) degrades to a visible "could not render" state, not
  a silently-blank panel. A GFM footnote id and its referencing href stay
  consistent (`clobberPrefix` override). A `<pre>`/`<code>` code-block pair
  never both carry the anchor (only `<pre>` never does).

- **Terminal & Workgraph feature batch**: the `tmuxStore` reducer records
  `isZoomed`/`visibleLayout` from a zoomed `%layout-change` and clears them on an
  unzoomed one; `normalizeSettings` defaults/coerces `byobuKeybindings`;
  `withNativeArch` returns the `arch -arm64` prefix only when translated **and** the
  probe succeeds (identity otherwise; memoized); `focusedSubgraph(Infinity)`,
  `ancestorsOf` (root-first, cycle-safe), and `findTreeNode` for tree focus; the
  beads `runner` argv builders (P0 not dropped; shell-looking title stays an inert
  literal) + `parseComments`/`parseCreatedId`/`beadsErrorMessage`; the `beadsStore`
  write actions (success reloads the graph, failure returns `br`'s message stripped
  of IPC noise); `PanelHeader` renders the maximize control only inside a host and
  toggles via context; `TaskDetail` strikes a completed blocked-by item and a
  related-bead click re-points the shared selection.
- **Control-mode renderer (`PaneRenderer`)**: `createPaneRenderer` selects the
  xterm adapter for `dom`/`webgl` and the wterm adapter for `wterm` (both adapters
  mocked); the `XtermPaneRenderer` reproduces the prior behavior (its
  `repaintFromBuffer` clears the atlas + refreshes; `write` forwards a `Uint8Array`
  verbatim); the `WtermPaneRenderer` forwards `write(Uint8Array)` verbatim, buffers
  writes/onData/focus until `init()` resolves and flushes them in order, and maps
  `XTERM_THEMES` onto wterm CSS variables; `normalizeSettings` accepts the `wterm`
  `terminalRenderer` value (default `dom`). DOM glyph fidelity (powerline) is a
  runtime check.
- **Cockpit-mux renderer/controller boundary:** terminal-registry tests prove a
  Cockpit-mux terminal configured for `dom` instantiates `XtermPaneRenderer` and
  receives the same daemon-owned scrollback hydration as WTerm. The packaged Playwright topology suite
  runs the broad persistence/navigation path on that xterm adapter, then switches
  to `wterm` for the retained-DOM-grid path. This keeps mux protocol/lifecycle
  regressions independently testable from WTerm rendering behavior.
- **Cockpit-mux backend:** focused Go tests cover the standalone daemon,
  persistence/recovery, PTY handoff, protocol framing, and platform artifacts;
  focused TypeScript tests cover manifest selection/checksums, local and remote
  launchers/reattach, raw-byte terminal transport, copy-mode/broadcast/session
  controls, and silent preservation of the saved backend for existing installs.
  The remote daemon start script (`ensureDaemonCommand`) runs in real `sh`, `bash` and
  `zsh` in a private `$HOME` with stubbed `pgrep` and `uname` and a stub binary whose
  `ls` really connects (`mux.test.ts` "ensureDaemonCommand (real shell: …)"): a stale
  socket is removed before the one start, when the home's `host-name` is absent or
  this machine's; another machine's home is never touched and fails naming it; a
  failed `rm` prints no marker; a live daemon, a socket that still answers (with a
  decoy on stdout), a failing or hung `pgrep` are never touched and a hung one is
  bounded; a starting daemon is waited for and never started twice; an exiting one is
  replaced once it is gone; the build check (`42`) is unchanged; per-host checks never
  overlap and the cleanup logs a WARN naming the host. `hostBackend.test.ts` expands
  `MUX_DAEMON_PGREP`'s regex in the three shells for a `$HOME` full of ERE
  metacharacters and trailing slashes, and finds a real process with real `pgrep`
  (each mutation-verified).
  A staged macOS package was
  verified after code signing by rechecking each embedded mux artifact checksum
  and the outer-app signature. A Playwright-driven, isolated Electron run verifies
  the manifest-selected local mux daemon, the private packaged `cockpit-wasm:`
  asset endpoint, DOM WTerm initialization, and a real command input/output round
  trip. Remaining remote-host and broader Electron scenarios remain tracked as an
  open validation gate, rather than being counted as passed by focused tests.
  The protocol path additionally splits a single producer read into ordered 1 MiB
  chunks and caps an individual `pane.output` response at 8 MiB, leaving framing
  headroom below the 16 MiB wire limit; its deterministic stream test covers both
  bounds and sequence continuity.
- Bounded file export (Download): `writeStreamToDest` temp-then-rename
  semantics (success renames into place; any failure unlinks the temp and
  leaves the destination untouched) in `exportWrite.test.ts`; `localExportFile`
  byte-identity for text, binary, and over-preview-cap files plus
  linked-worktree base resolution in `local.test.ts`;
  `Ssh2Transport.stat`/`createReadStream` over a stubbed SFTP surface
  (whole-file read, `{start, end}` ranged read, error propagation on the
  returned `Readable`, per-call SFTP channel release) in
  `transport.conformance.test.ts`, exercised through the `RemoteTransport`
  interface via `createRemoteTransport()` in `remote.test.ts`; the shared
  row-menu substrate (path resolution including the remote and root-browse
  shapes, disabled states, clipboard/download actions, transient feedback) in
  `rowMenu.test.tsx`, with panel wiring in `changes.test.tsx` /
  `explorer.test.tsx`.
- **JSON/YAML structural folding** (`src/renderer/content/folding/`,
  `foldingRows.ts`): the fold model — source-slice region boundaries, sort
  order, single-line-container exclusion, JSONC tolerance (comments, trailing
  commas), total error recovery (malformed input never throws), multi-document
  offsets and per-document anchor scope, block-scalar header/end ranges,
  backward anchor-token scanning, `offsetToLine`/naive-split agreement, a
  `structuredClone` round-trip per fixture, and the grep-pinned guardrail that
  the model code never calls a full-value parse/resolve API
  (`.toJS()`/`JSON.parse`/`yaml.parse`/etc.) in `foldModel.test.ts`,
  `jsonFold.test.ts`, `yamlFold.test.ts`; the row projection — the
  hide/suffix rule, overlap defense, document grouping, and the
  `lastTouchedLine` regressions against real `yamlFoldModel` output (a
  document-boundary `---` marker preserved, a block scalar's fold row
  correctly anchored) in `foldingRows.test.ts`; the worker client — cache
  hit/miss/eviction and all worker-failure fallback paths (construction
  failure, `postMessage` throw, `onerror`, an error reply) in
  `foldClient.test.ts`; the hook — null-input short-circuit and the
  stale-result guard in `useFoldModel.test.tsx`; settings normalization —
  `structuredFoldMaxMb` clamping/defaulting, and the `structuredFoldReadMaxBytes`
  read-cap-override formula — in the settings
  test suite; and `ContentViewer`'s dispatch + degrade — `folding-view`
  dispatch for json/yaml, the over-threshold and at-threshold boundary, an
  unknown/pending size never degrading, confirmed-binary taking precedence
  over the size degrade, neither reclassification ever writing the persisted
  `contentMode` setting, the raised `maxBytes` forwarded to `readFile` for
  json/yaml paths only (never for markdown/text), and — across a
  FoldingView→RawFile remount — every `readFile` call for the same selection
  requesting the IDENTICAL `maxBytes` (the regression guard for keying the
  cap on the pure path class, never `effectiveCls`), in
  `content.test.tsx`/`modeSwitcher.test.ts`.
- **FoldingView component** (`foldingView.test.tsx`, jsdom): collapse/expand
  via click and keyboard (Enter/Space) with `aria-expanded` tracking state;
  the folded placeholder chip's item count and prefix/suffix text; original
  (never renumbered) line numbers and gutter alignment across the Wrap
  toggle; the degrade notice for an unavailable/errored fold model; grouped
  multi-document rendering (labelled regions and separators) versus the flat
  single-document path; and anchor/alias badge rendering with tooltip text.
- **Content viewer header and file bar** (`changeNav.ts`, `ViewerChrome.tsx`,
  `modeSwitcher.tsx`): the pure parts (`changeNav.test.ts`) — change state from
  git's header lines (added, deleted, renamed, modified, binary, nothing for an
  empty patch), line counts and one change per hunk, the baseline label, and
  which change the count names after a scroll (kept while on screen, then the
  first in view, then the last above); `modeForKey` in `modeSwitcher.test.ts`;
  and `ContentViewer` (`content.test.tsx`) — the bar's path, state, baseline
  and counts, a shortened merge-base id and a remote host chip, previous/next
  stepping and scrolling the hunk into view with the ends disabled, no
  navigation outside Diff and nothing said for an unchanged file, the mode
  switch as one Tab stop moved by arrows and End (and remembered), Download
  through the export bridge and off for a deleted file, "Changed on disk" in
  words, and the View menu's Wrap, Highlight changes and zoom items keeping
  their settings keys. Rendered in Chromium from a harness build of the real
  component (dark and light, 900 and 520px wide): the mode switch is never
  clipped and the bar truncates the directory and comparison first.
- **Content tabs** (`tabState.ts`, `selectionStore.ts`, `ContentTabs.tsx`): the pure logic
  (`tabState.test.ts`) — identity is the fully-qualified path regardless of opener or `kind`,
  same relative path in two worktrees is two tabs, re-open reuses and activates with the latest
  opener's selection, closing the active tab activates the right neighbour then the left, and
  defensive parsing of persisted tabs; persistence (`tabPersistence.test.ts`, fake
  `localStorage`, fresh module instance as a restart) — tabs and the active tab restore, a
  restored file re-opens into its existing tab, projects stay independent, the entry is removed
  when the last tab closes, corrupt storage degrades to no tabs; and the panel host
  (`contentPanelHost.test.tsx`) — one tab per file with filename label and full-path `title`,
  reuse on re-open, switching back does not reload a mounted tab, close and the empty state,
  and per-project tab isolation. End to end, `npm run verify:content-tabs`
  (`scripts/screenshots/verify-content-tabs.mjs`, isolated profile) opens files from Changes,
  checks reuse, filename label and full-path title, closing, and restoration after a full app
  restart.
- **CSV/TSV table view** (`src/renderer/content/tabular/`, `CsvView.tsx`):
  the pure engine (`tabularCore.test.ts`) — RFC-4180 parsing (quoted
  delimiters/newlines/doubled quotes, CRLF/lone CR, BOM, ragged rows, blank
  lines, lenient unterminated quotes), numeric vs natural-order text sorting,
  empty cells last in both directions, stable ties with original row numbers,
  case-insensitive filter then sort, restoring source order, header-only and
  empty files; the memory budget (`tabularCap.test.ts`) — fallback without heap
  stats, hard ceiling, proportional shrink with headroom, floor under pressure
  or used > limit, `performance.memory` parsing; the component
  (`csvView.test.tsx`, jsdom, inline engine) — header/rows/counts, the cap
  passed as the read's `maxBytes`, tab delimiter, three-state header sort,
  debounced filter with "N of M rows" and the empty-result message, windowed
  rendering of a 5,000-row file, the over-budget notice that parses nothing and
  does NOT report `too-large` upward, `text`/`binary`/`missing` reporting,
  `gitRef` passthrough, and an error state for a failed read; and
  `ContentViewer` integration (`content.test.tsx`) — Raw keeps the default read
  cap, Rendered mounts the table with a finite budget, no Wrap item, `.tsv`
  delimiter, and an over-budget file leaving Diff/Raw available. The worker
  path itself (bundling, protocol, termination) cannot run under vitest and was
  verified in the real built app with an isolated profile: table and worker
  start, virtualized DOM, sort/filter correctness, a 200,000-row sort verified
  against the true maximum with no long frame gaps, and a 40 MiB file hitting
  the notice with no worker spawned.

- **Terminal callback socket** (`src/shared/callback/`, `electron/main/callback/`,
  `electron/main/providers/**`, `remote-helper/callback_*`): the wire codec round trip and
  caps, with shared fixture files replayed by the Go mirror; identity (`TMUX_PANE` / the mux
  key, the project derived from the receiving socket); envelope and argument validation; the
  broker's decision order (allowlist, rate limit, status gate, `dispatched` before
  classification); socket-path derivation and `lstat` checks; listener lifecycle, takeover and
  inode-checked unlink; path classification; the startup environment scrub; and the injection
  contracts (the `update-environment` element indices, mux operands, the shared-session gate,
  explicit project addressing, ordering before `attached`). Scenario matrix and evidence:
  [docs/test/terminal-callback-socket.md](test/terminal-callback-socket.md).
- **Unified terminal and agent tabs** (FR-16, NFR-8; `src/renderer/workspace/`, `src/renderer/agent/`,
  `src/shared/agent/`, `electron/main/agent/`, `electron/main/ipc/`): strip composition and
  pruning only against authoritative lists (`workspaceTabsStore.test.ts`,
  `useUnifiedStrip.test.tsx`), the three backend adapters (`terminalTabsSource.test.ts`), the strip
  and workspace in jsdom (`unifiedTabStrip.test.tsx`, `unifiedTabStripLive.test.tsx`,
  `terminalWorkspace.test.tsx`), consent in main with the settings-patch strip (`consent.test.ts`,
  `ipc.test.ts`, `settingsConsent.test.ts`, `harnessTerminal.test.ts`) and in the renderer
  (`pendingAgent.test.ts`, `AgentLauncher.test.tsx`, `settingsConsent.test.tsx`), attention folding,
  publication and notification (`attention.test.ts`, `brokerManager.test.ts`, `notify.test.ts`,
  `attentionStore.test.ts`, `attentionNotifier.test.ts`, `attentionUi.test.tsx`), drafts
  (`draftStore.test.tsx`), the hand-off text rules and pane-state refusals (`handoff.test.ts`,
  `terminalInput.test.ts`, `handoffChoosers.test.tsx`, `handoffWorkspace.test.tsx`,
  `askAgentAffordance.test.tsx`, `paneXtermAsk.test.tsx`, `terminalPaneState.test.ts`), the
  two-views ordering and rollback (`twoViews.test.ts`), hidden-host sizing (`hiddenHost.test.tsx`,
  `hostVisibility.test.ts`, `terminal.test.tsx`), the shortcuts (`tabShortcuts.test.ts`), the
  layout migration (`layout.test.ts`, `workspace.test.tsx`) and the local soft disconnect
  (`sessionManager.test.ts`, `panelDataSync.test.ts`), and the project's memory of its agent sessions with
  their restart on connect and the helper's idle period (`restore.test.ts`, `resumeFacts.test.ts`,
  `brokerManager.test.ts` and `host/broker/client.test.ts` against the real helper build, `ipc.test.ts`,
  `muxPanes.test.ts`, `settings.test.ts`, `remote-helper/agent_broker_test.go`). Scenario matrix (UT1 to UT19) and evidence:
  [docs/test/unified-tabs.md](test/unified-tabs.md).
- **Attention inbox** (FR-18; scenarios T21 to T24 and T27): the ledger's
  needs, events, visibility, expected ends, disconnect and removal rules and coverage
  (`attentionLedger.test.ts`, T21 to T23 in main), its IPC with id validation
  (`attentionIpc.test.ts`), the `waiting` reason (`attention.test.ts`), a failed restart reported
  and a consent refusal not (`restore.test.ts`), a close and a Pi level change announced before
  the stop (`ipc.test.ts`); in the renderer the button, project-tab marks, sections, dismiss rules,
  filter, empty, loading and error states, coverage with Connect, the jump by row and by chord
  across projects, the popover placement, the Cmd/Ctrl+Shift+A chord and the visible-tab report
  (`inbox.test.tsx`, with a real Dockview asserting a jump activates no dock panel), the request
  card taking focus after a jump (`terminalWorkspace.test.tsx`) and the status-bar count
  (`attentionUi.test.tsx`). The key rules were mutation-checked (reverted, seen failing,
  restored).
- **Remove host** (FR-19): in `store/hosts.test.ts`, `removeHostOn` deletes only the host's
  address row and clears its name (the record stays; Add of the same address gets the same id
  back; the projects table is unchanged), and refuses, writing nothing, a host a project uses, one
  with an unreadable remote project connection, one a window record, panel pin or note location
  names, one listed only through its projects, an unknown id and a changed address; `hostUsesOn`
  counts each (window records of a removed project apart, a homeless project's as live; a
  removed project's record still refuses) and ignores a note location whose note is gone; a build before `0019` still opens the
  profile after a removal. In `hostsService.test.ts` the service refuses a host with a project,
  window, pin, note, or a live connection before the store is asked, refuses this computer, an
  unknown host and an address other than the listed one, and a project landing between its check
  and the write is refused by the store. Over the real store (`hostsService.integration.test.ts`)
  consent is unchanged, other hosts' projects stay connected, and a re-add brings back the id and
  hue; a project added inside the removal is seen by the transaction. `hostsIpc.test.ts` routes the
  confirmed address as sent and checks the id. In `hosts.test.tsx` Remove is disabled with its
  reason for each use (a removed project's window records say they cannot be cleared yet),
  absent for this computer and for a host listed only through its projects, the confirm focuses
  Keep host, is inert before
  `CONFIRM_ARM_MS`, ignores repeats, a second Enter keeps the host, Escape keeps it and the dialog,
  an armed click removes with the shown address and focus goes to Add host, and a refusal is
  shown in the row.
  `remoteAddDialog.test.tsx` pins the Edit dialog's title ("Edit the connection of <project>").
  Each rule was mutation-checked (14 mutations, each seen failing, then restored).
- **All projects area** (FR-20; [the UI record](design/ui-global-area.md)). In
  `globalArea.test.tsx` (a real Dockview for the area): the saved value's round trip under its one
  key, the defaults for a missing, unparseable or non-object value (kept until a save replaces it),
  field-by-field reading, the fresh-read merge, and a save keeping fields this build does not know;
  the size limits with a measured window body (a 1024px body holds the area at 301px, a 0 by 0
  report changes nothing, the bottom side leaves 360px) and the sash's keys, drag (one save at the
  end, never past the limit) and Enter; hidden on first launch with no dock built and nothing
  written; the landmark at 340px holding Attention with no maximise control; hiding keeps the same
  list mounted; the toggle and the Layout menu showing it without moving the keyboard, and a click
  on the toggle from inside the area giving the keyboard back; Cmd/Ctrl+Shift+G showing it with the
  keyboard in, hiding it and giving the keyboard back (or to the project's active panel when that
  element is gone), and not acting in a text input, on key repeat or under a modal dialog; closing
  the last panel hiding it and a pointer show re-adding Attention without moving the keyboard;
  Reset keeping it shown, and saving no arrangement while hidden or before the first show; the
  Layout menu's check marks before the first show; Dock in the popover; the Attention button and
  Cmd/Ctrl+Shift+A moving the keyboard into the docked list and back with no popover, and the
  popover again when hidden; the "here" tags moving on a switch with no reorder, rebuild or scroll;
  where hiding gives the keyboard back not changed by a move inside the area or by a project tab
  click; unknown panel ids left out and a bad arrangement defaulted; the arrangement saved on a
  layout change of a laid-out dock, never while hidden or 0 by 0; and a drag from the other dock
  refused on the real instance's own emitters. In `globalAreaWorkspace.test.tsx`, beside the real
  `CockpitWorkspace` on a real Dockview with its terminal panel replaced by a stand-in: the
  workbench's own switch-time restore skipped while the keyboard is in the area and run as before
  otherwise; a jump leaves the area open and the target takes the keyboard; Ctrl+` from the area;
  the area writes no project focus memory; showing, hiding and resetting change no project layout
  and write only the one key; a saved layout holding the project Attention panel is restored
  unrewritten beside the area's own; maximising a project group leaves the area. **The real
  terminal and agent panels on a switch:** `tmux/controlAreaFocus.test.tsx` (control mode: the
  real `ControlTerminalPanel`, `PaneXterm`, pane registry and xterm; the switch, mount and
  becoming-active focus), `terminal/terminalAreaFocus.test.tsx` (Cockpit mux and session-per-tab:
  the real `TerminalPanel` and `XtermView`; the restored-selection focus, a terminal finishing its
  open, a late selection reply), `terminal/terminalOpenFocus.test.tsx` (the registry's late-open
  re-focus), `agent/agentPanes.test.tsx` "the keyboard in the All projects area" and
  `agent/pendingAgentBodyFocus.test.tsx`: each leaves the keyboard in the area, still takes it with
  the keyboard elsewhere, and Ctrl+` still moves it; `tmux/paneRenderer/wtermAdapter.test.ts`: a
  focus asked for before wterm booted is not taken from the area. `globalArea.test.tsx` also covers
  "This project only" on: a switch that removes the focused row leaves the keyboard on the list (and
  after the keyboard left for the page, a later removal does not take it). `topBar.test.tsx` covers
  the Layout menu's sections and a project tab click from the area. 49 key rules were mutation-checked (each
  reverted, a test seen failing, restored), plus one sanity mutation of the late-open re-focus.
- **Showing a panel already on screen**: Dockview's own
  `panel.api.setActive()` on the tab its group already shows renders it again, taking its element out
  of the page and appending it back, which in Chromium resets every scroll position inside it with no
  scroll event. `workspace/activatePanel.test.tsx` (the real Dockview in jsdom): Dockview's own
  `setActive()` does detach the shown tab (pinned, so an upgrade that stops doing it shows); the shown
  tab of another group is activated without leaving the page, the active-panel change still emitted;
  the panel already active is a no-op; a hidden tab is still shown; a maximized other group is left.
  `globalArea/globalAreaWorkspace.test.tsx` "showing a panel that is already on screen keeps it in the
  page", beside the real `CockpitWorkspace`: Ctrl+` from another panel (focus in the terminal, the
  terminal the remembered panel, its contents never detached), the Panels menu on a shown panel, and
  the Attention button on the shown docked list. jsdom keeps no scroll position, so these assert the
  cause (the detach); the scroll itself is checked in the built app (E2E Scope, "Agent transcript
  scroll"). 6 rules mutation-checked: the helper always calling `setActive()` (4 tests fail), its
  maximize exit, and each of the Ctrl+`, Panels menu and Attention-button call sites reverted to
  `setActive()` (1 test each).
- **All projects area: Hosts panel** ([the UI record](design/ui-global-area.md)). In
  `globalArea/globalHostsPanel.test.tsx` (a real area Dockview, the real `initHostsSync` over a
  stubbed bridge, the real Hosts dialog): the Layout menu offers Hosts unchecked and opens and
  closes it in the area without moving the keyboard; its arrangement is saved under the one area
  key only (unknown fields kept), restored after a restart, and Reset gives Attention alone; one
  row per host with chip, name, address, the state in words (a failure with its reason), the
  projects on it and the projects with windows on it; a scope's status, the active project and a
  switch change no row and no scope id is shown; a host reconnecting updates its row while another
  project is active, with the keyboard left where it was; the list from the store at once, the
  loading, "No hosts yet" (opening the dialog), read-error-with-Retry and failed-re-read states;
  Connect by host id with a failed project named, Reconnect for a failed host, Disconnect's confirm
  with Keep connected focused; "Manage hosts…" opening the dialog and no add or edit control in the
  panel; a labelled list and a polite announcement region; the keyboard landing on the current
  row, the rows as one Tab stop, Up, Down, Home and End, keys inside a row's controls left alone, a
  focused row that leaves the list giving the keyboard to the panel, and a row the keyboard left
  for the page not taking it back when it leaves; an action clicked with the keyboard elsewhere
  not pulling it into the row when it settles, and a focus move dropped when the action goes away
  in the same render; and the panel never taking the keyboard on a show, an update or a switch. In
  `globalAreaWorkspace.test.tsx`, beside the real workbench: a switch with the keyboard on a host
  row leaves it on that row, the list unchanged, and no project focus memory names the panel.
  `hosts/hosts.test.tsx` still covers the dialog over the shared action (`HostConnectAction.tsx`).
  28 key rules were mutation-checked (each applied, a test seen failing, restored). The narrow
  layout (the action wrapping under the name at 280px) is not testable in jsdom.
- **Host address edit and Add host** (FR-19): in `store/hosts.test.ts`, `0019` is
  create-only and leaves the projects and hosts tables (rows and SQL) as they were, the build
  before it still opens the profile, Add host stores an address or brings back a remembered
  record, a confirmed edit changes only user, host and port of each project and re-keys the
  record with the same id, and a project that changed since the preview rolls back the whole
  write; in `hostsService.test.ts`, an added host is listed with no project and nothing to
  connect, duplicates and invalid addresses are refused, the preview's projects, disconnects and
  outcomes, refusal of this computer, an unchanged address and a split, **confirm required** (no
  token, another preview's token or a stale one disconnects and writes nothing), **disconnect
  before change** (each open project disconnects then is evicted, all before the one write), a
  failed disconnect, a project reconnecting during the edit, a change during the disconnect, name,
  code and hue through each outcome; over real providers (`hostsService.integration.test.ts`): at
  the write the old host's machine is `disconnected` and the projects have no session, each
  project's `disconnected` edge came first, the next activation uses the new address, and
  **consent key unchanged** (the edit writes no consent, the old approval does not apply at the
  new address and applies again after editing back); the IPC routes and id checks
  (`hostsIpc.test.ts`); and in the renderer (`hosts.test.tsx`) the Add host form (required fields,
  port check, refusal, Escape keeps the dialog, focus), the empty state's Add host, a host with no
  project, and Edit address (prefilled form, preview of projects and disconnects, nothing applied
  before the confirm, Back, a refused preview or edit; the confirm is never reached by Enter: two
  Enters in a row land on Back, a held Enter or Space repeats nothing, an immediate activation is
  inert, a deliberate click once armed applies). The token covers which projects disconnect (one
  opened after the preview refuses the edit; one that connects during it is never disconnected), a
  refusal after a session was closed still announces the projects, and the address rules refuse
  `:`, `/`, brackets, format characters and non-ASCII look-alikes for new input only.
  `sessionManager.test.ts` pins that a connect failing after its session was closed and reopened,
  and a soft-disconnected session reconnecting after it was replaced, leave the successor in place,
  and that an activate whose session was closed while it connected is refused.
  `hostsService.integration.test.ts` composes the real SessionManager, HostsService, store and
  `activeOrRestore` (the `projects:get-active` logic): after an edit neither a failed cold-boot restore
  nor one still connecting reconnects the project; a host added without a project and edited to
  another identity lists its new address (also pinned at the store, `store/hosts.test.ts`); an
  armed preview left with Back and reviewed again is inert again (`hosts.test.tsx`).
  The key rules were mutation-checked
  (write moved before the disconnects; token checks removed; the session eviction removed; the
  store's compare removed; the renderer applying on review): each made the named tests fail.
- **Hosts** (FR-19; scenario T26): the additive
  `agent_cockpit_hosts` migration (only one new, create-only step; an existing profile's projects
  table byte-identical after the upgrade; a profile used by the new build, opened by the migration
  list of the build before it, keeps its projects and the host row survives; ensure is idempotent;
  rename and clear) in `store/hosts.test.ts`; the derivation (two projects on one host give one
  host; an alias and the name it resolves to are one host; another user or key file is another
  host; local projects give this computer; ids, short codes and hues stay put when another host
  loses its projects; state and its start time only from the host machine's transitions; Connect
  collects each project's failure; Disconnect touches only open projects; this computer and an
  unknown id are refused; names are normalized and capped) in `hostsService.test.ts`; the IPC with
  id validation and the change event in `hostsIpc.test.ts`; and over real `RemoteProvider`s, a real
  `SessionManager`, `HostConnectionManager` and pool with a fake wire (`hostsService.integration.test.ts`):
  a listed host is exactly one host connection, Connect connects every project of the host with one
  helper and leaves no project active, Disconnect takes the host down, and T26 (an approval recorded
  under one alias does not approve the other alias, another host or another harness; a rename
  changes neither settings nor the consent key). In the renderer (`hosts.test.tsx`): the chip's
  states, code, hue and accessible name, its fallback before the list arrives, the dialog's
  loading, empty and error states with Retry, Connect with its announcement, kept focus and a
  per-project failure, Reconnect after a failure, the Disconnect confirmation and its focus, rename
  by Enter and Escape with focus returned and a refused name shown, a stale list answer ignored,
  and the Cmd/Ctrl+Shift+H chord. The key rules were mutation-checked.
- **Host and project model persisted data** (scenarios T14 and T15; DESIGN.md
  "Projects and windows (persisted data)"). Fixtures are synthetic profiles written by
  `electron/main/store/testing/step4Fixture.ts` at three schema vintages (`0009`, `0013`, `0014`)
  and three settings variants (control mode, session-per-tab with "Follow terminal cwd" on, Cockpit
  mux): local projects with real directories including one named `a b#c` and one that is not a
  repository, six remote projects (two on one host, an SSH alias, another identity file, another
  user and port), duplicate and gapped orders, run commands, an active project, notes of every
  target kind (line-anchored, resolved, one of a removed project), host rows (one with no
  projects), `config.json` with consent, the idle setting and an unknown key, the agent resume
  file with every entry shape (tab, placed, closed, halted, a pre-tab entry, a Pi entry, a project
  that no longer exists, another profile's section), the permission file and a `localStorage`
  export. `step4Migration.test.ts`: the static create-only test (no `ALTER`, `UPDATE`, `DELETE`,
  `DROP`, `INSERT` or foreign key in `0015`..`0018`); **T14** per vintage and variant through the
  real `getDb()`: every old table byte-identical to the same fixture migrated by the older list,
  every project, order, run command, note, host, consent entry, agent entry and key present, the
  backup equal to the pre-migration state, the default panel location per variant, and a second
  start a byte-identical no-op; **the 2.2 table** per vintage with the older migration list as the
  older build (list, rename, reorder, run command, connection edit, add, remove, notes edit and
  delete), then the new build's next start (window records and meta of a removed project kept and
  reported as orphans; the shadow reports each change); a failure injected into each of `0015`
  to `0018` leaves a prefix that the next start completes and records a complete backup; a failed
  backup (at `prepare` and at `copy-files`) migrates nothing and keeps its leftover; a fresh
  profile takes no backup. `backup.test.ts`: the manifest and copies, a unique directory per
  attempt with earlier backups untouched, a copy that differs fails verification and is kept, a
  write during the copy fails, a failure at each step leaves no manifest, the latest complete
  backup is the one finished last. `openStore.test.ts`: Retry repeats, Quit rethrows, other
  errors are not asked about, the dialog's text and buttons. `windows.test.ts`,
  `projectMeta.test.ts`, `noteLocations.test.ts`, `compat.test.ts`: the store APIs, validation,
  tolerance of rows a newer build wrote (unknown kind, unparseable address, unknown harness) and
  removal of a project by the store code every older build runs keeping its windows.
  `modelKeys.test.ts`: golden strings for the location key, the host link key, the agent pane
  key, the callback socket hash and path, the control session name, the model-meta keys and the
  backup names. Mutation-checked: a migration that alters an old table, a foreign key from
  windows to projects (with and without cascade), dropping the backup's verification or its
  source-changed check, a fixed backup directory, no backup required, migrating before the
  backup, a different location separator or callback hash length, throwing on an unknown window
  kind, an insert that replaces a record, orphans that include homeless projects, a shadow that
  ignores connection changes, the latest backup by name or including incomplete ones, no backup
  recorded after a later migration failed, notes that ignore their location row, the default
  panel location, and a retry loop that asks on every error; each fails a test.
- **Windows on other hosts, main side** (FR-22; ARCHITECTURE.md
  "Windows on Other Hosts"). `shared/hostProject/scope.test.ts` (a home scope id is
  the project id; another host's is `projectId NUL hostId`; ids that cannot round-trip are refused;
  a scope is described for a message without a raw NUL),
  `providers/sessionManager.scopes.test.ts` (an attachment is built with the real project id and
  the host's spec under its scope id; it is never in `listOpen`, never active, `activate` and
  `navigate` refuse it; attaching at the home is the project's own session; an existing attachment
  keeps its spec; a host with no address and a failed connect cache nothing; the home going down
  leaves the attachment connected and the reverse; an attachment holds no home location and starts
  no callback socket; `closeAttachments` closes only attachments; a panel location held through an
  attachment ends on its edge, not the home's; `navigate` is active at once and does not reconnect a
  connected session), `providers/sessionReaper.test.ts` "attachments to other hosts" (an attachment
  of the active project is never aged out, another project's is), `windows/createWindow.test.ts`
  (T18 second tmux host refused under control mode and session-per-tab before anything connects;
  agent window off the home refused; T19 unknown project or host; a host that does not connect and
  a missing directory; T26 consent on the resolved path; the request shape),
  `windows/terminalRecords.test.ts` (recorded once by the first terminal pane key with the typed
  address and the created directory; a listing never removes, including empty, partial, another
  daemon epoch and a detached attachment; nothing for a home scope or an agent-only window; a
  confirmed close deletes only that window's record on the scope's own host; a window stays one
  record through a split and the close of its original pane, across a restart, and is deleted by a
  close by any pane seen in it; `forget` marks closed only while the host cannot destroy the window,
  never an agent record, and a marked record is never recorded again; a failed write never throws;
  the listing off the home with scope ids, closed records left out), `hosts/hostsService.test.ts`
  "windows on hosts other than their home" (T13 risk: removing the home project leaves the host and
  the other project's window; Connect attaches and Disconnect lets go, reported by project; an
  address edit disconnects and closes the attachments too, counted in the preview, and one opened
  after the preview refuses the edit), `providers/attachmentCallback.test.ts` and
  `providers/registry.test.ts` (an attachment, remote or local, is built with no callback handler
  or environment; a home session keeps both), and `ipc/scopeWiring.test.ts` over the real
  `registerIpc` and a real `SessionManager` of fake providers (a terminal by scope id runs on the
  attachment and its data carries the scope id; tmux control refuses a scope id; a harness terminal
  is refused off the home; an attachment's status goes on `evt:scope-status` only and its eviction
  leaves the home's terminals live; `nav:set` answers before the connect and is active at once, and
  under Cockpit mux only attaches each recorded host off the home once; every `projects:*` call
  refuses a scope id; removing a project or changing its connection closes its attachments, a label
  edit does not; the Settings mux shutdown holds and latches an attachment; terminal subscriptions
  are keyed by scope on open, re-open and close; `terminal:new-window` refuses a harness off the
  home; a listing is recorded and only a confirmed destroy removes the record).
  `sessionManager.scopes.test.ts` also pins the review fixes: an attachment is built as one; `attach`
  waits for a connect in flight (and fails with it) and refuses a session that is not connected; a
  rebuilt attachment resolves the host's address again; a panel hold through an attachment ends on
  its eviction and is never taken through a cached disconnected one; at the home host an attach
  waits for a navigation's connect and refuses a home that is not connected; a close or `closeAll`
  rejects every attach waiting on a connect that never settles. The second review added:
  `terminalRecords.test.ts` (forget is `unknown` for a connected host not listed since it connected,
  a fresh recorder over the same database or after `scopeEnded`; a repeated forget tells nobody; a
  store failure throws; a closed-marked record is never rewritten; one unwritable window is skipped
  and a relative created-in directory is no hint), `windows/windowsWiring.test.ts` (production
  `scopeConnected` reads the real status; eviction forgets listings; `windows:forget-terminal`
  answers each typed refusal), `store/hosts.test.ts` (a closed terminal record is no host use, a
  closed agent record still is; a host with only a forgotten terminal can be removed),
  `hostsService.test.ts` (an attachment opening during the disconnect rounds refuses the edit; a
  window-only host refuses an edit with its reason; a joins-host edit closes the old host's
  attachments) and `scopeWiring.test.ts` (`nav:set` skips closed-marked records). Each rule was
  mutation-checked (each mutation fails a test).
- **Windows on other hosts, renderer** (FR-22; ARCHITECTURE.md "Windows on Other Hosts").
  `renderer/windows/scopeStatusStore.test.ts` (a push wins over a one-shot read answering after it;
  a home scope id is never recorded; an attachment's drop retires and clears only its own scope and
  its next connect re-acquires it, the home untouched), `renderer/windows/terminalWindows.test.ts`
  (scope helpers; off-home tab ids name the record and hold no NUL; the record's daemon window; a
  failed read keeps the slice; only attachments get a body; records are read on activation and on
  `evt:windows-changed` and evicted with the project; a failed activation read is retried on the
  next change and a successful one is not repeated; a removed project takes its attachments' scope
  status, terminal list, topology and epoch with it; creating through the attachment's registered
  body, and its refusals), `renderer/terminal/scopedTerminalPanel.test.tsx` (the real mux panel
  beside the home one: list, topology, slices and mux actions under the scope id; a close destroys
  on that host only; a first window is a root create in the scope; a key typed in one body acts
  only there, in both listener orders, and a key outside every body is the home's; a hidden body
  takes no focus (restored selection, Ctrl+\` event, a late open) and a shown one does; a topology
  failure is recorded only while the attachment itself is connected; an attachment lists only while
  its project is active, including after a list that answers late, and never moves the home
  activation's `projectId`; ⌘W in the attachment's body closes its own window and never asks the
  home closer, though both daemons number a window `@1`; a close of a window the daemon lists but
  the body has not rendered answers `MuxPanelCatchingUpError`; the body polls its daemon only while
  the attachment is connected, the home's polling unaffected; no scope id in the DOM), `renderer/workspace/offHomeStrip.test.tsx` (a
  one-host project carries no host; records are tabs with the host and their attachment's state,
  struck through until connected; home tabs go offline with the project; a slot is kept while
  unread and under another backend and dropped only once read; a saved off-home active tab wins;
  with an off-home tab shown a home launch and a home create use the home's directory; selecting an
  off-home tab never selects a home window; a home create in a multi-host project activates the new HOME tab, and a
  create naming its key never matches a record with that id; close ends a live window through its
  body (after a fresh read when the panel's copy lags; refused while the body is not registered),
  forgets one the host no longer lists or that is offline, refuses when the fresh read fails, and a
  typed refusal keeps the tab and the active tab; connecting and reconnecting refuse with the reason
  and forget or destroy nothing; disconnected and failed only forget; a body catching up is waited
  for (bounded, and only that failure is waited on); rename and pruning; the chip and strike-through
  drawn), `renderer/workspace/offHomeWorkspace.test.tsx` (the offline card and its Reconnect; the
  home body hidden and keyboard-inactive; the record's window selected once; "here" on that host
  and its refusals; closing offline asks then forgets; ⇧⌘O defaults; New window routing: a home
  terminal in main's directory, another host's attachment, a refusal kept in the dialog, an agent
  needing approval as a pending tab; hand-offs offer only home terminal tabs and "type in a new
  terminal" waits for the new home tab; a hidden attachment body is hidden, none mounts under tmux,
  no scope id or NUL in any attribute; closing it while connecting or reconnecting shows the reason
  and no dialog, while failed asks first, while connected ends it at once; the ⌘W harness closer
  matches home tabs only; with it shown a hand-off's new terminal and new agent start in the home's
  directory; a home create awaited while an off-home tab is shown still
  focuses the new home tab; an off-home create finishing after a switch away writes nothing into the
  project now shown), `renderer/workspace/terminalInput.test.ts` (a window on another host is
  refused before anything is read or typed), and
  `renderer/windows/navigateAndShortcuts.test.ts` (`navigate` shows the project before `nav:set`
  answers, restores only on a refusal unless the user moved on, falls back to `activate`; the
  request the dialog builds; the ⇧⌘O chord). The existing terminal suites (`terminal`, `workspace`,
  `tmux`, `panelDataSync`) pass unmodified. Mutation-checked: 54 of 59 rule mutations fail a test.
  The five that pass are equivalent or result-equivalent: the home source not owning off-home ids
  (a saved id is dropped only when every source owning it is authoritative and the records' source
  decides it); a home create's `before` set leaving out off-home tabs (a superset only stops an
  off-home tab from matching, which the focus guard already does); that focus guard itself (the
  create's own answer focuses the shown terminal, so the guard matters only when the new tab shows
  later than the answer, from an agent tab); and the attachment list's pre-check that its project is
  active (the check after the list answers gives the same result; the pre-check only saves the
  request); and `terminalsStore.remove` leaving an attachment's key out of the saved names and
  order (nothing is ever saved under a scope id: clearing an absent name writes nothing, and the
  order is changed only when it holds the id).
- **Moving windows between projects, main side and daemon** (FR-23; ARCHITECTURE.md
  "Moving Windows Between Projects"). Daemon (`cockpit-mux/daemon/window_move_test.go`,
  `window_move_review_test.go` and `window_move_handoff_test.go`, `go test -tags libghostty ./daemon -run
  'TestWindowMove|TestUnknownOperationIsStillRefusedAsUnknown'`): identity, liveness and boundary kept
  across the move; the refusals (legacy primary, root pane, same or invalid target, a window of another
  namespace, a private pane named in `private_keys`, a window whose session has only exited panes, a
  target whose sessions have all exited, a diagnostic recovery record); one transaction whose order
  matters, with each project checked in the catalog; a move into a project with no session never
  allocates an id: a whole session is re-projected under its own id, a part takes a moved pane's id, and
  a session created afterwards by another project never collides, across a live handoff and across a
  restart; a handoff reseeds the next id from logical ids, in the terminal and the agent branch; the
  handoff manifest version for each state (no move, a move into a new session, a join whose target root
  pane remains: 5; a join that leaves a logical id above every pane id, with or without an agent pane: 7);
  an older adopter (newest accepted version lowered to 6) refuses that manifest while the running daemon
  keeps serving and gives the next create a new id, and this build adopts and reseeds it; a whole-session
  move keeps the window's layout, active pane and zoom; a private pane anywhere in the window refuses;
  ids are chosen by number (`session-9` before `session-10`); the root window moved last empties a project
  (the order a merge uses); the source keeps its active window, zoom and placement, and an emptied
  source selects its remaining session; only the source's owners of the moved keys are forgotten; a
  catalog committed with no interaction write (a fault right after the commit) recovers in order, into
  an existing or a new session; recovery under the target after a daemon death; the legacy record is
  left alone; agent panes and their host reference collision; an older daemon's "unknown mux operation";
  no schema change; the source attachment ends without a steal (`TestWindowMoveEndsTheSourceAttachment`,
  a real server). The three legacy-recovery tests stay green. Main: `agent/agentWindowMove.test.ts`
  (the entry and record move; the older builds' file keeps the tab under its origin with its current
  facts and an older build restores it there; a later fact and a close reach the origin section; the
  first origin is kept and dropped on a move back; an older build's fact comes in through the origin
  section; refusals: the target homed on another host, a full target, a newer file; an orphan held in
  `unhomed` moves; a failed save puts the source back in its order; forgetting an orphan clears its tab
  memory, unhomed or moved from a project now gone, and refuses while the project exists),
  `windows/moveWindow.test.ts` (an agent move writes only record, tab memory and view; the refusals
  change nothing; a refused or unremembered tab-memory move puts the record back and makes a located
  target name-only again; a target that stays located after a failed demote is announced, on both paths; a name-only target is located before the daemon move and made name-only
  again when the daemon refuses, a failed locate refuses before the daemon; a mux window is found by
  pane key, never by the hint, over the union of its window's keys; the Run panel's tty refused by key
  and by window; tmux backends, a scope not connected, another host; the daemon's refusals typed,
  including exited and target-exited and the legacy message naming the first session's tabs; an older
  daemon as `mux-update-required`; an agent split moves with its window),
  `providers/remote/muxTerminal.move.test.ts` (the request names the Run key private; moved panes leave
  without an exit and their key is never created again, attached or detached; moved back, it attaches;
  polling resumes after a refused move; the typed older-daemon refusal), `windows/terminalRecords.test.ts`
  "a window moved into a project" (an agent record sharing a backend reference names no owner),
  `agent/muxPanes.test.ts` (a moved-away pane is destroyed, never reported, even when its destroy fails,
  its memory is never forgotten, and the session is never stopped), `callback/broker.test.ts` (a moved
  mux pane's open goes to its record's project, only while connected; a tmux pane is never redirected),
  `windows/projectLifecycle.test.ts` (create; delete needs a disposition; move, close and keep; a window
  that remains keeps the project and the reply counts what moved and closed; a first-tab refusal is
  retried after the other tabs and reported when no pass makes progress; an agent the project no longer
  lists is skipped; unreadable windows refuse; a name-only project with records refuses; a name-only
  target is accepted; merge; the orphan notice, its typed refusal of bad input, and forget, whose tab
  memory failure is its own reason `memory-failed`),
  `windows/moveWiringCore.test.ts` (the wiring's pure parts: a callback owner only on the home host and
  only for a terminal record; a delete never lists the Run window or a Run record, and under tmux lists
  only agents; a close refuses a host not connected; an orphan's tab memory is forgotten before its
  record and a failure keeps the record), `windows/moveIpc.test.ts` (moves, deletes and merges run one
  at a time, and the queue continues after a refusal and after a run that throws), `store/projectMeta.test.ts` (a promotion just
  made is undone under the same id, label and order; a project with a window is never demoted),
  `agent/brokerMoveView.test.ts`, and `store/step4Migration.test.ts` with `npm run test:compat` (a tab
  moved before each of four older builds by three vintages: listed under its origin there, the
  target's here, nothing deleted). Mutation-checked: 44 daemon rules and 87 main rules, each failing a
  test (among them the id choice and the handoff reseed in both branches, the version-7 selection, its
  strict bound and its adoption by this build, each new refusal, a private pane past the first, the
  whole-session topology state, the numeric id order, the source placement and the remaining-session
  selection, the owner check by project, the catalog's project checks, the target made active, the
  window index; the promote order and the demote, the announcement of a failed demote on both paths, the
  unremembered tab, the Run refusals, the moved-key and polling rules, the delete passes, the name-only
  delete, the serial queue and a throwing run in it, the same-host owner guard, the close check, the
  orphan input check, memory forget and its typed failure). One mutation survives as equivalent:
  chaining the IPC queue with `then` instead of `then(run, run)`, since its tail never rejects (the
  throwing-run test kills it together with dropping the tail's `catch`).
- **Moving windows between projects, renderer** (FR-23; ARCHITECTURE.md "Moving Windows Between
  Projects", "Renderer side"). `src/renderer/windows/windowMove.test.tsx`: a tmux tab is never offered;
  an agent, a home mux and an off-home tab each name their window (a pending agent, an unlisted window
  and a host that is not connected are disabled with the reason); the targets (another host refused
  with the reason, a name-only project always taking it); the follow-up of every refusal reason
  (`exited` Refresh tabs, `target-exited` Choose another project, `run-window` none) and the renderer's
  sentence for a blank message; Refresh tabs reading and committing the scope; the window refusals
  (including `run-window` and `exited`) remembered per tab until the topology or status object is
  replaced, a target's (`other-host`, `target-exited`) never; a drop's follow-up for an older daemon
  (Open Hosts for a window on another host, Reconnect to update at the home);
  a failed call as a `failed` refusal; the apply after a move showing the window in exactly one strip in
  every render (the target's topology answering late), the tab's name following it and a moved agent's
  tab leaving the source. `src/renderer/windows/moveWorkspace.test.tsx` (the real `TerminalWorkspace`):
  the item after Move right; the dialog with nothing chosen, another host disabled with its action
  (switches there and opens a terminal once that workspace is up), a name-only target; the move with
  both scopes read again and the success toast; a new project created first; each of main's fourteen
  refusal reasons with its sentence and follow-up; Refresh tabs closing the dialog and reading the scope;
  Choose another project keeping the dialog with the refused project disabled with the reason and the
  choice cleared; a first-tab, `run-window` and `exited` refusal then disabling the item with main's
  reason; a drag onto a project (success toast; another host refused without asking main; a refusal and
  a disconnected host told with Reconnect; `target-exited` offering Choose another project, which opens
  the dialog; `exited` offering Refresh tabs; its own project a no-op);
  New project… created once (a retry after a refusal creates nothing more and targets the same
  project; a failed create keeps the name); the neighbour shown after a dialog move and after a drop
  (taking the keyboard), and after a drop that resolves while the keyboard is in the All projects area
  (shown, no focus request, the keyboard left there); a drop of a tab no longer in the strip said; the
  drag ended by an unmount and by a page drop; a held new tab opened only once the workspace is
  connected, and dropped with a toast after 10 s. `src/renderer/workspace/unifiedTabStrip.test.tsx`: a
  tmux tab starts no window drag, a mux tab does, and the drag ends when that tab leaves the strip.
  `src/renderer/shell/manageProjectAgents.test.tsx`: Manage projects rows (Edit, Merge into…, Delete…;
  no host chip, code, host or user), the name-only section, the orphans footer, New project from Add
  project; New project (empty name, main's refusal); Delete (HT12: the windows counted, nothing chosen,
  the safe button focused; close, move with its target, keep; `windows-remain` listing each window that
  stayed and keeping the dialog, with how many moved or closed before it stopped and how many remain
  (and the lists read again), for a delete and a merge; remaining terminal windows told apart by position and name; close not
  confirmable while counting or after a failed count; a counting failure with Retry; a name-only delete); Merge (target in
  the button, consequence, main's refusal); a window dropped on a project tab handed to its workspace,
  never a reorder. `src/renderer/windows/orphans.test.tsx`: the notice (Dismiss and Review… acknowledge
  what was listed; an `invalid` acknowledgement told in a toast and the notice back; the open list asking
  once), the list's empty and error states, an agent orphan moved naming its former project, a refusal in
  the row, forget only after its confirm (`memory-failed` and `not-found` each said in the row). `src/renderer/goto/goTo.test.tsx`: the chord
  (not in a text field), the rows (a shown strip's tabs, another project's saved tabs, pending skipped,
  needs-you, offline), the named Windows and Projects groups, a jump to a gone tab (the shown strip: at
  once; another project's: after 10 s) told in a toast and a delivered one never, every-word filtering, no match, ↑/↓ wrapping, Enter, Escape, a window jump held
  until the other project's strip lists it and never giving the keyboard back to where it was, a project
  jump after the focus return (the docked list keeps it). Mutation-checked: 31 rules, then 20 more for
  main's final contract (the new refusals and their follow-ups, `memory-failed`, the acknowledge
  result, the partial-delete counts), then 22 of 24 for the review fixes, each failing a test
  (the mutation scripts were not committed). Two
  survive as equivalent: dropping `mayTakeFocusAutomatically()` after a move (the All projects area is
  never inside the workspace or the Move dialog, so `focusIsFree` already refuses it) and deleting a
  delivered held select without clearing its timer (the timer checks it is still the held one).
- **Explicit addressing** (NFR-9; scenario T20; ARCHITECTURE.md "Explicit addressing at the IPC
  boundary"). `electron/main/ipc/addressing.test.ts` drives the real `registerIpc` with a live
  ACTIVE project whose provider records every call: every provider read, beads write, Download,
  terminal, mux topology listing and tmux control call (open, close, command, input, resize,
  capture-pane) that names no project, scope or location is refused `address-required` and main
  never reads the active project; a sweep over every registered channel with an empty request
  never reaches the active provider; a named project is served by that project; a tmux command
  with `onScreen: true` runs against the active project and is the only call that does; a named
  project wins over the marker. `electron/main/ipc/addressing.static.test.ts` lints a sample
  through the repo's real ESLint config (`activeProvider` is an error in any file but
  `electron/main/ipc/index.ts`) and checks the source: `activeProvider()` has one caller
  (`onScreenControl`), `sessionManager.getActive()` is read only inside it, the resolvers take a
  required id, no provider, Download, terminal, mux topology or tmux control contract entry has an
  optional project, the renderer API's only optional projects are the two consent calls, and
  only the preload sends the marker and only the single-shot user-action files call
  `commandOnScreen`. `controlManagerWiring.test.ts` refuses a control-mode open that names no
  project with a project active. Renderer: the content, Explorer, row-menu, settings and
  control-terminal suites assert each read and terminal call carries its project. Thirteen
  mutations (an ambient fallback in `readsFor`, in a terminal handler and in `requireAddress`; an
  optional resolver id; a second active-project read; the marker accepted without `onScreen`, or
  overriding a named project; the lint rule disabled or widened to all of `ipc/`; an optional
  project in the API or the contract; a new `commandOnScreen` caller; a second marker sender)
  each fail a test.
- **Panels by location** (ARCHITECTURE.md "Panels by
  Location"; FR-21). Main: `projectMeta.test.ts` (adoption stores the default once, keeps a stored
  and a newer build's mode, writes only the meta table), `locations/panelLocations.test.ts` (listing
  adopts and adds the home; a project this build adds follows; a store failure lists defaults; a pin
  equal to the home is `pinned-home`, a pin the project does not own is refused, a pin on another
  host than the home's is refused `host-mismatch` even when owned and a stored one shows the home;
  malformed settings),
  `locations/service.test.ts` (a pin is owned; a removed project's pin is not),
  `providers/sessionManager.test.ts` "panel location hold" (a rooted watch held only on the home's
  host while connected; replace and null; one watch for two projects; released with the home on a
  plain disconnect, `close`, `reconnect` and `closeAll`) and "a panel hold on another project's
  home" (A holds B's home before B connects, and across B's reconnect: B's primary is its FULL
  source with git state and beads), `locations/locationManager.test.ts` "a full source takes over a
  rooted primary" (both orders, an in-flight rooted subscribe, the home leaving and returning,
  hand-off preferring a full source, a failed takeover retried), `locations/sftpBorrow.test.ts` (a
  project lends its SFTP only for its own host key and only while connected; the first lender in
  `listOpen()` order, never a preference for the caller; none connected refuses
  `location-read-unsupported`; the lender resolved again per read; a stream destroyed mid-read
  leaves no partial file), `ipc/locationAddressing.test.ts` (`watch:hold-panel-location` resolves
  the project's own location; a note naming another project's location writes nothing;
  `files:save-as` by location resolves the location again after the dialog, refusing when the
  lender went and using another lender when one is left; `notes:list` by location over a real
  in-memory db lists only the notes taken there, attaches each away note's location, and lists
  nothing for a location with none of the project's notes; the Markdown export names an away
  note's directory), and T14 in `step4Migration.test.ts` extended to adoption on
  every vintage and variant (old tables row for row, the variant's default, idempotent, files
  unchanged). Renderer: `workspace/navigationStore.test.ts` (the shown location per setting; A to B
  to A commits only pairs of a project with its own location; no set when nothing changed; home
  reads through a connected project first; UI memory per project), `workspace/panelDataSync.test.ts`
  "panel data by location" (a shared home stays loaded; following holds, keeps resident and re-reads;
  no follow to another host; a pin is held again on every edge into `connected`; eviction; watch
  routing and the cross-project copy; a connect edge re-reads a location another project kept live),
  `worktree/worktreeStore.test.ts` (away from a home the root is the default and survives a failed
  list; `selectionBase` is null for the default selection, so a linked worktree location whose git
  list starts with the main worktree sends no base and neither does a home that is a linked worktree;
  only a chosen worktree that is neither the default nor the root is a base, kept across a reload),
  `workspace/panelDataSync.selectionBase.test.ts` (the real projects, session, navigation, worktree,
  beads and changes stores over a faked bridge: a home whose root git spells differently and a home
  that is a linked worktree read and write beads at the project root and reload on an untagged
  `.beads` event; a home no connected project is at, shown by a connected project, is read and told
  its selection by location while its own project's reads would fail `session gone`),
  `locations/refusal.test.ts` (each of main's typed location refusals, as thrown and as Electron
  passes them, is a refusal; a failed read at a served location is not),
  `locations/LocationChip.test.tsx` (name, mode and fill, the pinned tooltip, the menu's settings,
  one announcer that ignores a project switch, the announcer outside every panel and still in the
  document when the owning chip's panel is detached, "Pin to" without another host's window),
  `workspace/panelsByLocation.render.test.tsx` (A to B to A through the real Changes, Workgraph and
  Explorer panels: no committed frame shows one project's data beside the other's id; reading the
  project from `projectsStore.activeId` instead is not caught, as both stores update in one batch in
  jsdom), `content/locationUnavailable.test.tsx` (a tab at a location main refuses, by
  `location refused` or `host not connected`, names the directory with no spinner, "Close tab"
  closes the host-named tab, "Open in the project directory" replaces it with the home's; a failed
  diff at a location that is not a git repository leaves the tab and Raw reads the file there; a
  failed diff or file read at the home ends in an error; a tab's stale mark comes only from its own
  location's watch; a location tab's id never collides with the home's same-path tab), `notes/noteGroups.test.ts` (the same path
  at the home and away is two groups, the away one labelled), `notes/notesAtLocation.test.ts` (a tab
  shows only its location's line notes), the navigation store reading an unloaded project's stored
  active tab once per project list, and the existing
  Changes, Explorer, Workgraph, Content, terminal-workspace and link suites re-keyed by location.
  Mutation-checked, each failing a test: no panel release in `releaseHome`; holding on another host;
  adoption without `WHERE panel_mode IS NULL`; no `pinned-home` normalization; no ownership check
  on a pin; following to another host; `pinned-home` following; a home read ignoring connected
  projects; watch events for a location that is neither live nor resident; dropping a project's own
  repeated batch; no copy dedupe; no away-root default; no re-hold on the connect edge; a hidden
  window's location not kept resident; an announcement on a project switch; every chip announcing;
  line notes without the location filter. Added in the review round: no takeover of a rooted
  primary on hold, an owner that does not prefer a full source, the rooted source not marked, no
  takeover on hand-off; `selectionBase` against `worktrees[0]`; no host-key check and no ready check
  on the SFTP lender, a cached lender, no re-resolve after the save dialog, the first provider used
  even when it refuses; no
  `.catch` on the diff read, no unavailable state, no RawFile error state, a location tab id from
  the worktree only; the announcer inside the panel, "Pin to" unfiltered, no `host-mismatch` on a
  pin, a stored other-host pin shown; no location filter on `notes:list`, no location attached, the
  export without locations, note groups ignoring the location; no stored-tab cache, a cache never
  invalidated; no forced re-read on the connect edge. Added in the second review round: the default
  selection made a base (string compare with the root), every `setWorktree` recorded as chosen, a
  reload that forgets the choice; a home with no connected project read (and told its selection)
  through that project while a connected project shows it; the unavailable state on any failed
  diff, a refusal never recorded, a refusal recognised by `kind` only (Electron drops it); a stale
  mark ignoring the event's location, an away tab taking location-less events; the Workgraph and the
  Explorer reading a fixed location (render level).
- **Top bar and problems indicator** (UX revamp "Top bar and Layout menu"), in `src/renderer/shell/topBar.test.tsx`:
  the bar is the drag region and every control is no-drag, the macOS traffic-light padding and the
  chrome detection, Hosts with its chord and dialog, the attention button's name and chord, the
  Layout button's name and its disabled state with no workbench or no project, the Layout menu's
  order, checkmarks and handlers (`layoutMenuEntries`), the project tab list as one Tab stop with
  Arrow/Home/End/Enter/Space and the Cmd/Ctrl+1..9 chord, the overflow keeping the active tab and
  tabs that need the user and listing the rest under "N more" with their chords
  (`fitProjectTabs`), a tab showing no host chip, host code, host or user (the connection only in
  its tooltip, the dot its own connection state), and "Show welcome" in the empty bar once
  dismissed; `src/renderer/shell/manageProjectAgents.test.tsx`: every Manage projects row looks
  the same (no host chip, code, host or user; Edit only with a connection to edit; Merge into… and
  Delete…);
  `src/renderer/shell/projectTabs.test.ts`: a new remote project's taken name becomes `name (2)`;
  `src/renderer/shell/problems.test.tsx`: counting only warnings and errors from the log stream,
  hidden at zero, the count in words and the button opening Logs filtered to warnings and errors;
  `src/renderer/workspace/callbackOpenWorkspace.test.tsx` ("Layout menu bridge"): the open panels
  published on a layout change, `closePanel`/`openPanel`, and the reset on unmount.
- **First run** (UX revamp "First run"): the PATH walk (order, a directory or non-executable file
  skipped, absent or empty PATH, the fixed tool list and the Windows `;` split) in
  `electron/main/setupCheck.test.ts`; in `src/renderer/shell/welcome.test.tsx` the welcome shown
  only once the project list has loaded with no projects and no dismissal, dismissal persisted
  under its key (restoring it is in `topBar.test.tsx`), the check's loading, result and error
  states with Check again and Retry, the
  tool tones (git needed, tmux needed or optional by terminal backend, the rest optional), Choose
  folder and Add host, and focus on the first action. Both packages' key rules were
  mutation-checked (reverted, seen failing, restored).
- **Agent panes in the Cockpit mux topology** (FR-17): the daemon's pane kind, host reference, schema
  gate, liveness, broadcast and refusals (`cockpit-mux/daemon/agent_pane_test.go`,
  `cockpit-mux/persistence/agent_pane_test.go`; crash recovery and handoff in
  `cockpit-mux/daemon/agent_pane_recovery_test.go`, which needs the `libghostty` tag); main's bind,
  reconcile, app-first close, report and destroy checks (`electron/main/agent/muxPanes.test.ts`) and
  resume facts store (`resumeFacts.test.ts`); the daemon's residency and explicit-shutdown latch
  (`electron/main/providers/local/muxResident.test.ts`, `electron/main/providers/remote/muxResident.test.ts`,
  `muxConnection.test.ts`); the strip, pane tree,
  ended body and hand-offs (`useUnifiedStrip.test.tsx`, `muxAgentPanes.test.tsx`,
  `AgentPaneLeaf.test.tsx`, `terminalInput.test.ts`, `terminalTabsSource.test.ts`). Scenario matrix
  (MAP1 to MAP19) and evidence: [docs/test/mux-agent-panes.md](test/mux-agent-panes.md).
- **Legacy mux recovery record**: a compatible record never blocks a new session or agent pane, is
  never overwritten or reaped by one, still attaches read-only, and is cleared only by its explicit
  destroy; `window.destroy` of the primary session reaps it
  (`cockpit-mux/daemon/legacy_recovery_test.go`); a diagnostic record still refuses every create, is
  listed to the project with its diagnostic and is cleared by an explicit destroy
  (`TestPersistentOperationsRejectsDiagnosticRecoveryRecords` in
  `cockpit-mux/daemon/recovery_lifecycle_test.go`), both needing the `libghostty` tag; main's
  recovery-refusal message (`electron/main/providers/remote/muxTerminal.test.ts`).
- **Subagents area in the agent pane**: the pure selector (owner by parent chain, needs-you through
  nested requests, interrupted in an ended session, sections, the Finished fold) in
  `src/shared/agent/subagents.test.ts`; the pane in jsdom (one marker per run and no subagent row in
  an activity card, the header button's count and marks, never opening by itself, focus on opening,
  Escape and the chord, selection kept across close and reopen, the detail's steps and result, the
  request card's origin line, batched announcements, state dropped with the tab) in
  `src/renderer/agent/subagentsArea.test.tsx`; the chord in `tabShortcuts.test.ts`; a Claude
  background subagent staying running until its task ends, live and from stored history
  (`electron/main/agent/host/claude/adapter.test.ts`, `history.test.ts`); a view attaching again to a running
  Claude binary truing up its replayed background subagents with the binary's set of live tasks (kept running and
  stoppable when listed, interrupted when absent or with no known task id, a row added for an unseen subagent task,
  interrupted after the wait when no set comes, Interrupt sparing an agent the view did not see start, a fork's
  view and a view of a binary it started unchanged; each rule mutation-verified) in the same two files; a Codex subagent following
  its thread (`electron/main/agent/host/codex/adapter.test.ts`). Design and what is not verified:
  [docs/design/ui-subagents-area.md](design/ui-subagents-area.md) "Verification".
- **Preferences**: the row catalog (every stored setting placed in exactly one row, the tags
  each setting gets from where the code reads it, changed-from-default and Reset including one
  nested limit, what Reset all keeps, search over names, descriptions and former names with
  per-category counts) in `src/renderer/settings/settingsCatalog.test.ts`; the store (a save
  applies at once and is then confirmed, a failed save shows the value main holds, also after
  two overlapping failed saves of one key, and Retry sends it again, a failure staying until its
  keys save while other keys save, a toast instead of the footer when the dialog is closed, a
  refused permission default, opening at a category) in `settingsStore.test.ts`; the dialog in jsdom (arrow, Home
  and End through the categories with one Tab stop, focus in the search field on open and back
  to the opener on close, search counts, former names, no-match and Clear search, Escape
  clearing the search before closing, tags (the renderer's only under tmux control mode), a row
  component for every catalog row, the confirm before Cockpit mux persistence is turned off,
  Reset, a refused number with the old value kept
  and Escape restoring it without closing the dialog, saving on blur, the font stepper from an
  out-of-range stored size, the footer's failure with Retry and its file path with Reveal, the
  backend confirm listing what ends and switching only after confirming, the danger zone with
  Forget all off when nothing is approved and Reset all naming a scrollback change) in
  `settingsDialog.test.tsx` and `settingsConsent.test.tsx`; a populated settings file from the
  build before the redesign loading unchanged and what the new dialog writes keeping the old
  file's keys, and a failed write leaving the settings in force (`electron/main/config.test.ts`).
- **Logs**: the entry shape and reading a log line, old (source from its context) and new, and a
  new line keeping the keys an older reader looks for, in `src/shared/logs.test.ts`; the logger's
  structured entries, the 5000 cap and a written line read back in
  `electron/main/logger.test.ts`; renderer entries (bounds; only the kept part of a message and a
  bounded number of field keys looked at; redaction of secret-looking text in the message,
  context and scope and of secret-named fields, each case and each prose text that must stay
  as it is in a table, including long and unterminated quoted values, whole Cookie and
  Authorization headers in their three forms, an Authorization first word kept only when it is a
  known scheme, a scheme word kept before a pair's or flag's credential, `pass` names, long
  letters-only Bearer values, JWT, GitLab and PEM private-key shapes, and `pass`/`auth` field
  names; adversarial inputs (including each of those shapes) finishing far under the time a quadratic pattern
  takes; the limiter consulted before anything past the payload's shape is read; a clock
  stepping back; the source always `renderer`; the per-window rate limit and the one
  dropped-count warning) in `electron/main/rendererLog.test.ts`; the export cap and safe name in
  `electron/main/logsExport.test.ts`; the Logs IPC through the real `registerIpc`
  (Export writing through temp-then-rename with a bounded name, an export over the cap refused
  before the save dialog opens, a failed write keeping an
  existing file intact, the limiter per sending window and forgotten when it is destroyed,
  settings sent to every window) in `electron/main/ipc/logsIpc.test.ts`; "Load earlier" over
  real rotated files (old and new lines, the time-and-count boundary, the limit, rotations newest
  first, a missing file, an unreadable file, the per-file byte bound and a cut file ending the
  history, the 20,000 clamp, a tail read dropping its cut first line) in
  `electron/main/logFiles.test.ts`; the filtered open (pending for a starting window, pushed to an
  open one, a plain open changing nothing) in `electron/main/logsWindow.test.ts`; the view's store
  (cap, seed and held pushes without duplicates, batching, the earlier-entries boundary, cap and
  failure, Clear view with Undo, `logDiagnostic` sending to main) in
  `src/renderer/providerClient/logsStore.test.ts`; the view's model (home directory as `~` only
  where a path starts, collapse, filters, level counts, the Show in Logs line) in
  `src/renderer/diagnostics/logModel.test.ts`; and the view in jsdom (columns, the Host column
  only with host data, project names from the project list, collapse, level chips with Debug off,
  search and `/`, Source, Time and Project filters, the empty, unreadable and no-match states with
  Search the whole log file, Clear view and Undo, Follow and its pill, arrows, Enter and Escape,
  the details and Filter to this source, Copy and Export with `~` and the toggle, a filtered open
  and Show everything, and the keys working from wherever focus is after opening, after the Copy
  and More menus, Clear view and Clear search, from the page body after a control that removes
  itself (Show cleared entries, a toast's Undo, the new-entries pill, Load earlier, Search the
  whole log file), never from inside a menu or the search field, and a key combination neither
  taken nor prevented while a plain key and exact Cmd/Ctrl+C are) in
  `src/renderer/diagnostics/logViewerBody.test.tsx`.
  A renderer read failure logged once per distinct reason is in `beadsStore.test.ts`,
  `changes.test.tsx` (never for a folder that is not a repository; offering Show in Logs filtered
  to its project) and `explorer.test.tsx`. Not verified: the window drawn in a real build (scheme,
  font, narrow rows), and a host chip from a real remote project.
- **Logs, part 2** (UX revamp "Logs, part 2"): the added scope keys read own-only, bounded, with an
  unknown window kind dropped, the host filter and the go-to request normalized, in
  `src/shared/logs.test.ts` and `electron/main/rendererLog.test.ts`; main's project scope with the
  listed host, `local` for a local project and none for an unlisted remote, in
  `electron/main/logScope.test.ts`, and a hosts listing teaching that index in
  `electron/main/hosts/hostsIpc.test.ts`; host keys (id, then the project's host, then the SSH
  name), the host filter, per-host problem counts and the filter line in
  `src/renderer/diagnostics/logModel.test.ts`; the view in jsdom (the host strip with state and
  counts filtering and unfiltering, the host cell, details naming host and window, Go to window
  and Open Hosts asking main, a docked view taking no Show in Logs filter and keeping its keys
  inside the panel) in `logViewerBody.test.tsx`; Go to window in the main window (activating the
  project, waiting for the strip, picking the tab by kind, saying when the window or project is
  gone) in `src/renderer/diagnostics/logsGoTo.test.ts`; Show in Logs from the Hosts dialog in
  `src/renderer/hosts/hosts.test.tsx` and from the offline card (host for a remote project with a
  known host, else the project) in `src/renderer/workspace/panelStates.test.tsx`. Not verified:
  Go to window and the host strip in a running app, a remote host's entries, and the docked panel
  (built, not registered).
- **User scheme files** (UX revamp "User-made scheme files"), parser in `src/shared/userSchemes.test.ts`: a good
  file, `basedOn`, a full record and a byte order mark; refusals for unknown keys, `__proto__`,
  `constructor` and `prototype` (with `Object.prototype` untouched), colour forms (`url()`,
  `rgb()`, `var()`, names, injection), list lengths, built-in and malformed ids, labels with
  control or bidi characters, kind, base, version and contrast ratio, non-object JSON, a
  million-bracket nesting bomb refused in under a second, the size cap and non-UTF-8 bytes,
  never throwing; contrast notes; the registry (only safe records, copied, capped, prototype keys
  never resolving) and the settings keeping a user id and the legacy mirror. Loader in
  `electron/main/userSchemes.test.ts` over real temp folders: a missing folder not created, name
  order with hidden and non-JSON files skipped, a link file or folder, a non-file and an oversize
  file refused, the 24-file cap, duplicate ids, no file changed (size and time), each problem
  logged once across reloads, Open folder creating only the empty folder. IPC in
  `electron/main/userSchemesIpc.test.ts` (a reload broadcasting only on change, Open folder's
  failure reaching the caller). Apply and terminals in `src/renderer/settings/appearance.test.ts`
  (default until the file loads, the file, the default again when it goes; a terminal theme from
  the record). Preferences in `settingsDialog.test.tsx` (a loaded file as a card, refused files
  in one alert, a chosen scheme whose file is not loaded named with the default in force, Open
  folder's failure shown). Not verified: a real profile folder on macOS or Linux, "Open folder"
  in a real file manager, and the first paint of a window with a user scheme.
- **Workgraph and task detail** (UX revamp "Workgraph and task detail"): in
  `src/renderer/beads/workgraphUx.test.tsx`: the state word for every state (Waiting on N counting
  only open blockers, N open children, "Other: value" for a free-text status that stays `unknown`),
  per-state counts and the chips/More split covering every state once, the dashed warn badge with
  its tooltip, the second badge never repeating the state word, List rows never showing a raw
  stored status; the view switch's order, single Tab stop, arrow/Home keys moving choice and focus,
  and wrapping; `blocks` arrows drawn from blocker to the waiting bead (hierarchy child to parent)
  with the "blocks" label and the legend; Task detail's 680px document with the parent link,
  Depends on and Blocks rows with state words, Close bead… sending the optional reason, br's
  refusal kept in the dialog, Reopen bead for a closed bead and its failure toast, and the Copy as
  Markdown text. The state chips and More menu (counts, toggles, the menu staying open) are in
  `beads.test.tsx`. The arrow direction, the Other word, the second-badge rule, the single Tab stop,
  the close reason and the raw-status check were each mutation-checked. Not verified: the panel in
  the running app (it was drawn in plain Chromium from the source with a stubbed bridge, dark and
  light), and copying to the real clipboard.
- **Changes and Explorer** (UX revamp "Changes and Explorer"): the size of a change, its totals, the marks
  of files and the folders above them, the path split and the "updated" wording in
  `src/renderer/changes/changeRows.test.ts`; the Changes panel in jsdom (selects labelled inside
  the control, rows grouped under Changed and Untracked headings in order, the chip counts
  following the text filter, the name brighter than its directory and strong when selected, the
  staged tag and sizes, the footer totals following the filter, Escape clearing the filter, the
  row menu's sections, and the virtual list with its heading rows) in
  `src/renderer/changes/changes.test.tsx`; the walk (every folder below the base, skipped names not
  entered, the folder cap, a failed folder left out, cancellation, more than one and at most six
  listings in flight, finishing only once every listing has settled) in
  `src/renderer/explorer/treeWalk.test.ts`; the Explorer in jsdom (a filter finding files in
  folders never opened with the match marked and every walk read addressed to the Explorer's
  base, a filtered open carrying no baseline, no match with Clear filter and Escape, both Clear
  actions leaving the caret in the field, change marks only from a changeset of the same worktree,
  and another project's filter never showing the first project's files even before its own walk
  lists anything, also when both projects read their root with no worktree) in
  `src/renderer/explorer/explorer.test.tsx`; `Select`'s inside label in `src/renderer/ui/ui.test.tsx`.
  The line counts: local in `electron/main/providers/local/local.test.ts`, the helper's
  `--numstat` (a replaced line, a staged rename keyed by its new path, an untracked and a binary
  file without a size, the keys omitted, a repository with no commit) in `remote-helper/commands_test.go`, and their mapping (absent from
  an older helper) in `electron/main/providers/remote/remote-rpc.test.ts`. Each of these was
  checked by reverting the code and seeing the test fail. Both panels were drawn in plain Chromium
  from the source with a stubbed bridge at 380 and 280px wide (not the running app). Not verified:
  the panels in the running app, the walk's cost on a large remote tree, and the helper's sizes
  against a real remote host.
- **Run and Notes** (UX revamp "Run and Notes"): the recent-commands list (newest first, no duplicates,
  capped, saved per project under its own key, anything malformed read as empty, read into the
  store once, cleared and evicted with its key) and the Run/Stop activity in
  `src/renderer/run/runHistoryStore.test.ts`; the panel in jsdom (labelled field, the first-use
  state until something is run, the state line naming the command and time and never running,
  finished or an exit code, Stop added to it, a recent command filling the field without running
  it and taking focus, nothing recorded without a run window) in `src/renderer/run/runPanel.test.tsx`;
  a removed project's recent commands forgotten in `panelDataSync.test.ts`. Notes grouping (project
  first, groups by path, notes by line), the Open/Resolved and text filter, counts, line references
  and times in `src/renderer/notes/noteGroups.test.ts`; the panel in jsdom (groups and line
  references, only open notes at first, resolved marked in words with Reopen, Resolve through the
  bridge and reload, the text filter and no-match with Clear filters, no notes with Open Content,
  the read failure with Retry, Copy as Markdown with its toast, a project note from its labelled
  field) in `src/renderer/notes/notesPanel.test.tsx`; the resolved column (an old row read as
  open before and after migration `0013`, resolve and reopen keeping body and updated time, rows
  an older build inserts and reads, the export marking resolved notes) in
  `electron/main/store/notes.test.ts`. Not verified: either panel in the running app, the menu's
  focus return in a real window, and the migration against a real profile database.
- **Panel group headers and the terminal strip** (UX revamp "One header row per panel group" and "Terminal strip"): the header
  actions' portal into a slot, the inline row without one, hiding a kept-mounted body's actions,
  and the "More … actions" popover (a labelled dialog the button names with `aria-haspopup` and
  `aria-controls`; live controls; Escape and a click outside closing it, focus back on the button)
  in `src/renderer/ui/headerActions.test.tsx`; over a real Dockview with the real `PanelHost`, the
  active panel's actions in its group header with the same handler, the swap on a tab change,
  focus in the header kept by the focus seam, focus entering the header activating its group, the
  collapse when the group is narrow (not when wide), focus leaving the popover closing it, and
  moving a panel into another group (a sibling left behind, the old group disposed, the Terminal's
  strip, a collapsed header with the old or the new group's popover open: the moved panel's
  actions stay in its new header) in `src/renderer/workspace/groupHeaderActions.test.tsx`; the
  strip rendered into the header slot with tab keys still handled there in
  `src/renderer/workspace/terminalWorkspace.test.tsx`; the tab menu (right-click and Shift+F10,
  Rename, Move, Close, a pending tab's disabled Rename with its reason), the All tabs order with
  needs first, and the pane actions collapsing into "More pane actions" before a tab is hidden in
  `src/renderer/workspace/unifiedTabStrip.test.tsx`; control mode's pane actions in the strip
  slot, Split right and Split down sending the chords' commands, Zoom in the strip sending
  `resize-pane -Z` on the active pane with no client-size push, the refresh menu running the
  normal and the hard refresh, and the active-pane line and label only in a split in
  `src/renderer/tmux/controlTerminal.test.tsx`. Sixteen of these were checked by reverting the
  code and seeing the test fail. jsdom has no layout, so the collapse tests stub element widths.
  Checked once in the built app (isolated profile and tmux socket, control mode, not a repeatable
  script): the actions in the headers, one header height, the strip and pane actions in the
  terminal header, a split's line and label, the refresh menu, the tab menu from Shift+F10, and no
  header clipped in a 760px window. Not verified: every group width, a drag and drop between
  groups in the running app (the tests move panels through Dockview's API), the popover's position
  near a window edge, the session-per-tab and mux strips with live terminals, and remote projects.
- **Colour schemes**: the records equal the reviewed
  [schemes.json](../design/mockups/ux-revamp/schemes.json), the picker order, the scheme in force
  with and without "Match the system", and the initial-scheme argument in
  `src/shared/schemes.test.ts`; contrast of every record in `src/renderer/styles.contrast.test.ts`
  (text at 4.5:1: primary, strong and secondary text and accent text on bg, panel, panel-2 and
  elev; on-accent on accent; added, removed, warn and info and the four host hues as text on bg,
  panel and panel-2; each status word on its own badge wash over panel-2; the seven code colours
  on the code surfaces (bg, panel, panel-2) and on added and removed diff lines at
  `DIFF_LINE_WASH_PERCENT`; terminal text and selected text; interface parts at 3:1: control
  border, focus ring and accent on bg, panel, panel-2 and elev, ANSI 0 to 15 on the terminal
  background except the two near it by definition; High Contrast's text at 7:1; Classic kept as
  today's values and not the default) and the stylesheet's defaults equal to the default record
  with no per-scheme CSS blocks; the saved keys (an older file's `theme` taking the scheme of the
  same name, a known `colorScheme` winning, `theme` rewritten as the scheme's kind, the three
  match keys) in `src/shared/settings.test.ts` and a scheme written for an older build to read in
  `electron/main/config.test.ts`; the apply step (every variable, `data-theme`, `color-scheme`,
  a system switch with and without "Match the system", the initial scheme before the settings)
  in `src/renderer/settings/appearance.test.ts`; the picker (one radio group in order, Classic's
  "Lower contrast", samples in their own scheme, a pick saving and applying, a pick with "Match
  the system" on setting the slot for what the system shows, the changed mark and Reset following
  that slot, turning it off keeping the scheme on screen) in `settingsDialog.test.tsx` and its rows in `settingsCatalog.test.ts`; window
  colours, the title-bar overlay only where one exists, and repainting after a save and a system
  switch in `electron/main/windowScheme.test.ts`; Shiki tokens as scheme variables in
  `highlighter.test.ts` and `themeForApp.test.ts`; Mermaid variables in `diagramTheme.test.ts`
  and a Mermaid render again on a scheme change (not on an unrelated setting) in
  `mermaid.test.tsx`; which Graphviz text keeps black (filled node and cluster) and which takes
  the text colour (title, edge label, plain cluster label, unfilled node), matched against real
  Graphviz output, in `graphvizColours.test.ts`; a control-mode pane re-applying appearance on a
  change between two dark schemes and on a system switch under "Match the system", and not on a
  remount in an unchanged scheme, in `controlTerminal.test.tsx`;
  terminal themes, selected text and High Contrast's minimum contrast ratio in
  `xtermAdapter.test.ts` and `wtermAdapter.test.ts`; the terminal palette's stylesheet defaults
  in `styles.contrast.test.ts`; the mux copy overlay's ANSI colours as
  variables in `MuxCopyOverlay.test.tsx`. The built renderer was drawn in plain Chromium with a
  stubbed `window.api` (the picker in four schemes, with Match the system on, keyboard focus and
  an arrow-key pick, and the shell in two). Not verified: a run of the built app (startup without
  a flash, a live system switch, the Logs window), the Windows title-bar overlay, Graphviz and
  Mermaid output in each scheme beyond one Graphviz probe (computed text fills in Chromium), and the contrast of hover and selected
  row washes.
- **Agent pane polish** (FR-24, like the agent-pane control entries that follow; [ui-ux-revamp.md](design/ui-ux-revamp.md) "Native agent pane"), in `src/renderer/agent/agentPanes.test.tsx`: the
  transcript's content, a request card and the composer spanning the whole pane with no maximum
  width or centring; every picker (model, effort, Claude's, Codex's and Pi's permissions) driven
  as a menu, with its accessible name, the checked choice, the choices offered, the dangerous ones
  last after a separator in the danger tone with their description, the heading and the
  session-only notes (the Preferences sentence only on the permission pickers), and the same
  `setModel`/`setSetting` calls as before (a dangerous pick still marked as the user's own, with no
  confirm row), nothing sent when the choice already in force is picked again (the model, Claude's
  permissions, Pi's tools), the dangerous choice's "Unsafe" description, and a picker opened from the
  keyboard (Enter or ArrowDown) landing on its first, safe choice with Escape giving focus back to the
  trigger; the approval card's "Approval needed" and where line on this computer, on a remote host
  and in the request's own directory, "Deny and say why…" offered only to a harness that takes a reason and the reason
  field shown only after it; the jump pill offered whenever the reader is away from the end,
  counting main-thread entries that arrived since (not a message growing in place, not a subagent's
  steps) and starting afresh the next time; the key hint as a line outside the bar, and the message
  box as the container the limits narrow by. The menu's note entry in
  `src/renderer/ui/anatomy.test.tsx`; the Codex adapter's approval `cwd` in
  `electron/main/agent/host/codex/adapter.test.ts`. Mutation-checked: removing the reading-width
  class, the new-entry or the main-thread filter of the count, the danger grouping, the reason
  field's gate, the same-choice guard (setting or model), the Unsafe description, the picker's focus
  return, the request's own directory on the card, or the adapter's `cwd` each fails its test. Not
  verified: the pane in the running app (layout at real widths, the menu's focus return in a real
  window, a live Codex approval's `cwd`).
- **Queue keys in the message box and Cmd/Ctrl+W** ([agent-pane-controls.md](design/agent-pane-controls.md)
  "Queue keys in the message box"; [ARCHITECTURE.md](ARCHITECTURE.md) "Application Menu"): in
  `src/renderer/agent/agentPanes.test.tsx` ("keys in the message box"), `imageAttach.test.tsx` and
  `mcpAndMentions.test.tsx`: Enter and primary+Enter in an empty box send the queue now once (`sendAllQueuedNow`),
  never a message of their own, with a note only when the session sent fewer than wait when the call is made (the
  typed message counted on the primary+Enter path until its echo arrives; a drain between the keypress and the
  reply shows no note), a later send-all clearing the earlier note; primary+Enter with text while a row's Edit or
  Send now is in flight queues it and says which ("being changed" or "being sent now"); a second key while it is in flight or while a row's take-back is in flight (also once that
  row left the list) sends nothing and the rows are busy meanwhile; a refusal is shown and the queue stays; nothing
  without steer, without a running turn, with nothing queued, with only images in the box, with Shift, Alt, the
  other primary key or during IME composition; plain Enter with text queues as before; primary+Enter with text sends
  it (with its images) and then sends the queue now, once, only when the reply says it was queued, never when no
  turn runs, never for a Codex `/review`, never past an open `/` or `@` list, a plain send without steer, and a
  refused send puts the text and images back; Up in an empty box takes the newest back (once while in flight, then
  left to the box), never with text, a modifier, Shift, Alt, during composition, with nothing queued or from a
  session that reports no queue, and a refusal leaves it queued; the keys named on the queue line, the newest
  Edit, the hint line and the Send button only where they apply. In
  `src/renderer/workspace/terminalWorkspace.test.tsx` ("primary+W in an agent tab"): it closes the active idle
  agent tab through the strip close, asks first while a turn runs, and does nothing with Shift, Alt, both primary
  keys, a held key, another letter, during composition, in a hidden agent body or the terminal body, leaves a key
  an inner handler already took, and stops the one it takes. In `electron/main/menu.test.ts` (macOS and
  Windows/Linux templates): no `role: 'close'`, the one Cmd/Ctrl+W item never closes the main window and closes a
  secondary one, Quit and the Reload removal unchanged; `isMainWindowPredicate` (what `index.ts` passes the menu)
  is true only for the current main window, read on every call (macOS `activate` makes a new one), and a Cmd/Ctrl+W
  click with it and the main window focused closes nothing. Mutation-checked: 46 of 47 queue-key rules fail a test
  (the one survivor is `holdQueued`'s own busy check, equivalent because every caller checks first or its button is
  disabled), 12 of 13 agent-tab Cmd/Ctrl+W rules (the survivor, the active tab being an agent, is equivalent: the
  body's id check already excludes a terminal tab) and 5 of 5 menu rules (a predicate that is always false fails).
  The one line in `index.ts` that wires the predicate is not under test. Not verified: any of it in the running app (the renderer-before-menu key order on macOS
  is Electron's, relied on by the mux's existing Cmd+W), a real steer of several joined messages (the host side
  is `queue-send-all-now`, built separately), Linux and Windows.
- **Auto modes as Preferences defaults** ([agent-pane-controls.md](design/agent-pane-controls.md)
  "Permission modes"): the opt-in Codex reviewer default in `src/shared/agent/permissions.test.ts` (a config
  with no reviewer starts Codex with `user` and never carries the key; a stored `auto_review` round-trips
  through `normalizeAgentPermissions`, `normalizeSettings` and `parseAgentPermissions` into the start values;
  an explicit `user` is stored as absent; an invalid stored reviewer, the legacy alias included, falls back
  to `user` keeping the other values while a patch naming it is refused; `newlyDangerous` names `auto_review`
  as new and not when kept or left); Preferences in `src/renderer/settings/agentPermissionDefaults.test.tsx`
  and `settingsConsent.test.tsx` (all four Codex presets and all five Claude modes offered, Auto-review saved
  with its reviewer only after the confirm, a stored Auto-review shown as Auto-review by matching all three
  values, leaving it writes no reviewer, a reviewer on non-preset values shown as Custom naming it); main's
  gates in `electron/main/agent/ipc.test.ts` (`agent:set-permission-defaults` refuses a new Auto-review
  without the confirm and an invalid reviewer) and `consent.test.ts` (`settings:set` refuses it); and the
  launch in `electron/main/agent/brokerManager.test.ts` (a new Codex session under an Auto-review default
  sends `approvalsReviewer: "auto_review"` on `thread/start`, shows the Auto-review preset and records all
  three values, while a session started under the earlier default reattaches with its own record, `user`;
  under an Auto-review default a two-key record resumes with `user` on a reattach, a restart of a view without
  permission settings and a revive, a three-key non-default record revives with its own values, and a picker
  resume, a new agent id, takes the default); `settings:set` refusing an Auto-review default and an invalid
  reviewer in `electron/main/ipc/settingsConsent.test.ts`.
  Mutation-checked: filling a record's missing reviewer from the Preferences default in `restorePermissions`
  (the reattach, restart and two-key revive tests fail), reviving with the Preferences default instead of the
  record (both revive tests fail), a new start ignoring the default (the picker-resume test fails),
  the strict key check refusing the reviewer, the normalizer dropping it or keeping an
  invalid one, the strict parse accepting an invalid one, `newlyDangerous` ignoring it,
  `startPermissionsFor` dropping it, Preferences offering only the `user` presets, matching on two values,
  dropping the reviewer on save, or not marking Auto-review dangerous each fails a test. The previous
  build's handling of the key (dropped on read and on its next save, nothing else lost) was checked by
  running that commit's own `normalizeSettings`, `parseAgentPermissions` and `ConfigStore.save` on a
  scratch config. Not verified: a real Codex turn under `auto_review` (the launch runs against the fake
  app-server), and the Preferences dialog in the running app.
- **Codex thread actions: compact and goal** ([agent-pane-controls.md](design/agent-pane-controls.md)
  "Thread actions: compact and goal"): the Codex adapter with the fake app-server
  (`electron/main/agent/host/codex/adapter.test.ts`, "CodexAdapter compact" and "CodexAdapter goal": `/compact`
  listed and `thread/compact/start` sent, the compaction's turn and `contextCompaction` notice shown with no
  `turn/start` of ours, refused while a turn runs or starts, withdrawn with a notice when codex refuses the method
  as unknown, any other refusal kept as codex said it; the goal read at start listing `/goal` only when it is
  answered, putting back the goal of a resumed thread and of a view reattached over a broker, set and clear sent
  with `origin: user`, `thread/goal/updated`/`cleared` followed and an unchanged report not republished, a
  subagent thread's goal ignored, `/goal` not offered and nothing said at start for an unknown method (both
  method-not-found and 0.178's "unknown variant"), `features.goals` off and an ephemeral thread, a later such
  refusal withdrawing it with a notice and another refusal kept as said; a resume read from codex first and sent as
  `status: active`, `origin: user`, no objective from each of paused, blocked, `usageLimited` and `budgetLimited`,
  refused with no set for an active, complete or unknown status and for a goal the view still shows paused but codex
  runs, no goal and a codex that ignored the status each said, a goals-off refusal withdrawing `/goal` and
  `goalResume`, two resumes in flight together sharing one read and one set (and a refused one shared) with the next
  one reading again); the host session (`host/session.test.ts`: compact refused while a turn runs or without the
  capability, the goal reply's note and refusal, a resume refused without `goalResume`; `host/sessionRewind.test.ts`:
  a resume refused during a rewind apply, and an apply refused while a goal set, clear or resume is unanswered but
  not while a read is, and run once it settles or failed; `host/goalResume.test.ts`: the manager's frame through JSON and
  `parseCommand` to the adapter and back as the reply's note, refused without `goalResume`, an unknown action
  `invalid command`); `parseCommand` for both ops (a resume rebuilt without an objective); the shared rule
  (`src/shared/agent/goal.test.ts`: `RESUMABLE_GOAL_STATUSES` and each refusal); the fold (`goal` replaced whole, `null` default for an older view); the
  IPC handlers (`ipc.test.ts`: action and objective validation, refusal as rejection); the pane
  (`threadCommands.test.ts`, `threadActions.test.tsx`: `/compact` and `/goal` intercepted only where the session
  reports the capability and sent as text otherwise, a busy or argument-carrying `/compact` refused with the text
  kept, the reply sentence shown, the goal row's status word, objective, tokens and one-click Clear, Clear absent
  without the capability, no row for an older view; Resume shown for each resumable status and absent for active,
  complete and an unknown status, absent without `goalResume` or without `goal`, both buttons disabled while either
  runs (Resume while a Clear runs, Clear while a Resume runs), a refused resume shown; a typed `/goal resume` resumed, refused with the text kept when the view's goal
  cannot be resumed, refused instead of set without `goalResume`, and `/goal resume <text>` still a set).
  Mutation-checked, each failing its test: the adapter's running-turn guard, `origin: user`, the start-time goal
  read, the "unknown variant" match, the subagent filter, the feature-off match, the pane's capability gate, its busy
  refusal, the Clear gate, the fold's `goal` case, and the session's running-turn refusal; for the resume, dropping
  `blocked` from or adding `complete` to the resumable statuses, deciding from the view's goal instead of codex's,
  dropping `origin: user`, the adapter's status refusal, its "did not resume" check, the `goalResume` capability,
  the host's `goalResume` gate, the rewind refusal for a resume, `parseCommand`'s and the IPC handler's `resume`, the
  row's status gate, the pane's `goalResume` and `goal` gates, the older-host `/goal resume` refusal, the pane's typed
  pre-check, the shared disable on each button, the adapter's single-flight and its release on settle, and the host's
  apply refusal during a goal change, its read exemption and its release when the change settles. Probed against `codex-cli` 0.178.0 without a model turn (throwaway
  `CODEX_HOME`, model provider on a closed local port): the goal methods' answers and errors, that an active
  goal starts a turn, and a resume from each status. Not verified: a compaction run (it calls the model), codex's
  answer to a compact during a running turn, whether a goal out of budget or at the usage limit stops again at once
  after a resume, and the pane in the running app.
- **Pi thinking level, `/` list, compact now and Send now** ([agent-pane-controls.md](design/agent-pane-controls.md)
  "Pi thinking, commands, compact and Send now"; inventory gaps 17, 19, 20, 21): the Pi adapter over the in-memory
  transport (`electron/main/agent/host/pi/adapter.test.ts`: the allowlist is exactly `PI_COMMANDS` and refuses
  `cycle_*`, `get_available_thinking_levels`, `follow_up`, the four settings setters and the session-changing
  commands before writing; the thinking levels computed from the model's `reasoning` and `thinkingLevelMap` as Pi
  does, no picker for a model without reasoning, a level not offered refused before anything is sent, the level
  read back from `get_state` with a notice when Pi runs another, `thinking_level_changed` and a model change
  recomputing the picker, nothing of the model object leaking; the `/` list as the pane's `/rename` and `/compact`
  then Pi's commands by name, first description line and kind, no source path, pane-handled and bundled names
  left out, a refused listing keeping the pane's own, a listed command sent as a `prompt`; `compact` with and
  without `customInstructions` as a turn of its own, returning at `compaction_start` before Pi answers, Pi's
  refusal after the start told only by a single "Compaction failed" notice, an Interrupt's "Compaction cancelled"
  answer no refusal, an answer before any start thrown, no start within 10 s thrown (fake timers), refused while a
  run goes, an automatic compaction inside a run leaving the run alone, a view attaching during a compaction shown
  running, Interrupt aborting it; `steer` sent with its echo suppressed, Pi's refusal thrown and no echo then
  expected, refused during a compaction; the echo matched by order: a prompt template's and a skill's expanded
  echo not shown, a handled extension command and a refused prompt or steer expecting none, the same text sent
  later from elsewhere shown); the manager and the real helper with a stand-in Pi (`piManager.test.ts` "thinking
  level, the / list, compact and Send now": each command reaching Pi, the clamp to off on a model without reasoning
  removing the picker, the tool level and record untouched, Pi's compact refusal as a notice with an ok reply, the
  instructions reaching Pi, a queued message steered and one Pi refuses put back in the queue, each message once
  in the transcript as typed with no expanded echo; the reply-timeout path: with main's reply timeout at 400 ms a
  compaction whose answer comes after 1.5 s still replies ok, a message sent now during it is refused, absent from
  the transcript, then sent and shown once; main refusing instructions for a session without
  `compactInstructions`); the host session (`host/session.test.ts`: instructions only to a harness that takes
  them; a steered message shown only once the harness took it, a refused one shown once when drained); `parseCommand`
  (`instructions` trimmed, bounded, typed); the IPC handler (`ipc.test.ts`); the pane (`threadCommands.test.ts`,
  `piControls.test.tsx`: the Thinking picker, `/thinking` set, shown, same and refused with the text kept, sent as
  text without the capability, `/compact <instructions>` only with `compactInstructions`, the busy refusal, Pi's
  `/` list in the command menu, Send now present only with `steer`). Mutation-checked, each failing its test (18):
  `steer` off the allowlist, instructions dropped by the adapter, the protocol, the IPC handler or the parser's
  capability gate, the host's instructions gate, compact not its own turn, a compaction inside a run ending it,
  the reasoning check, the `thinking_level_changed` case, the `get_state` read-back, pane-named and bundled
  commands listed, steer allowed during a compaction, the steer echo, the doubled failure prefix, the pane's
  `/thinking` branch and its capability gate; and after review (8 more): compact waiting for Pi's answer instead
  of `compaction_start`, the host publishing a steered message before `steer`, the echo matched by text instead of
  order, a handled prompt, a refused prompt or a refused steer still expecting an echo, main's instructions gate
  removed, and no start timeout. Probed against Pi 1.10.0 with no model call (`HOME`,
  `PI_CODING_AGENT_DIR`, `PI_CODING_AGENT_SESSION_DIR` under `tmp/`, `PI_OFFLINE=1`, a provider on a closed
  local port): `set_thinking_level` succeeds for any value and clamps silently (`max` on a model without a level
  map stays `high`, an unknown value becomes `off`), `thinking_level_changed` only on a change, no
  `settings.json` written; `get_commands` lists prompt templates and skills from the agent directory and the
  bundled `mcp` and `llama` extension commands (`sourceInfo.source: builtin`); `compact` on an empty session
  answers "Nothing to compact (session too small)" after `compaction_start` and a `compaction_end` whose
  `errorMessage` already says "Compaction failed: "; `steer` outside a run answers `queued` and Pi holds it
  (`pendingMessageCount` 1) until `clear_queue`. Not verified: a compaction or steer during a real run (each
  needs a model call), an extension command run through the `/` list, and the pane in the running app.
- **Queued messages sent together, and Send all now** ([agent-pane-controls.md](design/agent-pane-controls.md)
  "Queued messages"): the host session (`electron/main/agent/host/sessionQueueBatch.test.ts`, `session.test.ts`): one
  queued message alone as before; two and N messages as ONE adapter `send` with the texts joined by one line break in
  queue order, one user row with one rewind point (a second point for that row dropped), the queue emptied by one
  `queue` event published after the row; a `/` or `!` message (after spaces) never joined, so text, command, text go
  as three turns in order and two commands one per turn; images concatenated in order, split where the next message
  would pass four images or 5 MiB, and a message whose images the model in use cannot take dropped with its text in
  the error while the others go together; a cancel before the turn end taking a message out of the batch, and Cancel,
  Edit or Send now on any message of a sent batch refused "already sent"; Send now of one of several steering only it
  with the rest batched at the turn end; a message queued during a rewind apply going with the others after it; the
  limit and ids unchanged. Send all now: one `steer` of the plain messages before the first command, the reply's
  `sent` counting them, no rewind point, the rest queued; refused with the queue untouched for an empty queue, a
  command next, a harness that cannot steer, a rewind, a goal change or a compaction on its way (and working again
  once it was answered), a session not ready, a first message whose images the model cannot take; a refused steer
  putting every message back where it was, not shown, still cancellable; a cancel during the steer refused as sent.
  The real adapters under the host session: Claude (one SDK user message, images then the joined text, its uuid the
  row's point; Send all now one `priority: 'next'` message without a uuid; the command after it sent alone,
  `claude/adapter.test.ts`), Codex (one `turn/start` whose turn id is the row's point, one `turn/steer` on the running
  turn, a queued `/review` its own `review/start`, `codex/adapter.test.ts`), Pi (one `prompt`, one echo matched by
  order, one `steer`, a template sent alone, `pi/adapter.test.ts`; through the manager and the real helper with a
  stand-in Pi, `piManager.test.ts`), agy (one `session/prompt`; Send all now one second `session/prompt` into the running turn,
  `agy/adapter.test.ts`); `parseCommand` and the IPC handler (`hostProtocol.test.ts`, `ipc.test.ts`: the count, an
  older host's `invalid command` refused). A steer on its way (`sessionQueueBatch.test.ts` "a steer on its way holds
  everything else"): the turn ending while Send all now waits and the steer then refused sends the messages as the next
  turn; one queued meanwhile stays behind them (joined after them); a steer taken after the turn ended is shown, then
  what was queued meanwhile goes; a refused per-message Send now goes back between its neighbours; a rewind, a
  compaction, a shell command and a second Send now or Send all now refused meanwhile. A send the adapter refuses
  (`sessionQueueBatch.test.ts` "a send refused before it reaches the harness"): the batch back at the front, unmarked
  and cancellable, the error saying so, the session idle, no point awaited for the refused row, the batch joined with
  the next message sent; Send all now with no turn running counting only messages handed the harness and refused when
  it handed none. Mutation-checked, each failing its test (40 of 43): the separator, one
  message per turn, a command joined after text or text after a command, `!` or leading spaces not read as a command,
  the image count and byte limits, the queue published per message or before the row, a refused steer not restoring
  the queue, no refusal for a command next, each guard (compaction, goal change, rewind, ready, steer, empty queue,
  the head's images), the compaction flag never cleared, an image-refused message ending the batch, one row per
  message of a batch, a wrong `sent`, the op dropped by `parseCommand` and the count dropped by IPC; and after review
  (16 more): the drain not held during a steer, no drain once a steer settles, a refused steer restored behind what
  was queued meanwhile or (per-message Send now) at the front, the steer never counted, each refusal during a steer
  (rewind, compaction, shell, a second Send now, a second Send all now), a send during a steer without the queued note,
  a refused send losing its batch or still awaiting its point, `sent` counting dropped messages, and idle Send all now
  not refused when it handed nothing. Three survive as equivalent: forgetting a restored message's "sent" mark after a
  refused steer or a refused send (a message back in the queue is found there before the mark is read, and the mark is
  overwritten when it leaves again) and letting the steer batch take a command (the command check before it refuses a
  command at the head, and one later always ends a non-empty batch). Known limits (agent-pane-controls.md "Queued
  messages"): a refused send's row stays in the transcript; a steer's messages are shown nowhere while it is on its
  way; Pi holds a steer that arrives after its run; the per-message Send now has fewer checks. Not verified: a real
  model turn of any harness taking a joined message or a steered batch, a real Codex refusing a late `turn/steer`, and
  the pane in the running app.
- **Shell escape** ([agent-pane-controls.md](design/agent-pane-controls.md) "Shell escape"; inventory ranks 15
  and 27): the one command check and the output cleaner (`src/shared/agent/shell.test.ts`: one trimmed line, LF,
  CR, U+0085, U+2028, U+2029, C0 but tab, DEL, C1, bidi, zero-width, an inner BOM and default-ignorable code
  points (variation selector, soft hyphen, Hangul filler, combining grapheme joiner) refused, the 4096 limit;
  `!` in context and `!!` kept out; escapes (CSI, OSC with BEL or ST, DCS, C1 CSI), CR, controls and Cf removed,
  a chunk cut inside an escape leaving no escape, the bounded prefix with its note and output past the prefix never
  read, the "[N characters of an unterminated terminal escape removed]" mark for a long or multi-line unterminated
  OSC, APC or DCS and none for a short chunk-cut title or a terminated escape; a no-break, em, medium mathematical
  or ideographic space refused); the hand-off's `checkCommandForTyping` refusing the same default-ignorable code
  points and space characters (`handoff.test.ts`); `parseCommand`
  (`hostProtocol.test.ts`: rebuilt from `command` and a boolean `excludeFromContext` only, the same refusals); the
  host session (`host/session.test.ts`: a turn from the moment it is asked, a message sent meanwhile queued and
  sent after the turn ends, refused without the capability, with the capability's refusal, `!!` where the harness
  cannot, while a turn runs, before the session is ready, a refused start no turn, a `send` of `!rm -rf x` still
  text; an idle Interrupt forwarded only to an adapter with `interruptsWhenIdle`); the Codex adapter over
  the fake app-server (`codex/adapter.test.ts` "CodexAdapter shell command": `thread/shellCommand` with the
  thread and the hour, no `turn/start`, the turn codex reports, the `userShell` item titled with the text this view
  sent (also for `cd src && ls`, whose `commandActions` says `ls`) with its directory and no-sandbox note, a
  `userShell` item this view did not send titled with codex's own `/bin/zsh -lc` command, its deltas and output
  made plain text, a model's own command output left as sent, refused while a turn runs or starts and for `!!`,
  Interrupt through the command's turn, Send now into the command's turn refused (and taken again in a later
  turn), an unknown method withdrawing it with a notice, another refusal kept and a second command then sent (not
  left starting), the start watchdog ending a taken command with no turn as failed after
  `SHELL_START_TIMEOUT_MS` with "it may still run" and a turn in time stopping it, a late start still the command
  (titled as sent, the `shell-late` notice, Send now refused into it), an Interrupt latched before the wait ran out
  sent to the late turn at once, another `!command` refused during `SHELL_LATE_MS` and taken after it, a message's
  turn after the wait taking Send now until the late command joins it (titled as sent, then Send now refused), a
  refused command leaving no ask behind (the next message takes Send now) and no latched Interrupt (another client's
  turn is not interrupted), a sent `!` a plain turn); the Pi
  adapter over the in-memory transport (`pi/adapter.test.ts` "the user's own !command (bash)": `bash` with the
  command alone or with `excludeFromContext`, a turn of its own with one running row, output by the command's id
  only and made plain, exit 0 completed, a non-zero exit a failed row but not a failed turn, Pi's cut noted
  without its file path, refused at the read-only level (capability refusal too) and while a run, a compaction or
  another command goes, Interrupt as `abort_bash` alone ending the row interrupted, Pi's refusal failing the turn,
  `abort_bash` after the hour (fake timers), a lost view ending the row, Send now refused while the command runs,
  an idle Interrupt sending `clear_queue`, `abort` and `abort_bash`, `stopSession` sending `abort_bash` with and
  without a command this view knows, an answer after the view stopped changing nothing, the streamed output capped
  at 256 KiB, Pi's final output cleaned, a sent `!` a prompt; the PT4 and compaction Interrupt tests now ending
  with `abort_bash`; the allowlist tests naming `bash` and `abort_bash`); the IPC handler (`ipc.test.ts` "agent:shell": no or a non-`true` confirm,
  each bad command and a non-boolean `excludeFromContext` refused, consent required for the session's harness, an
  unattached session and a gone project refused, a confirmed one in an approved directory passed trimmed, a host
  refusal rejected); the pane (`shellEscape.test.tsx`: Enter asks and runs nothing, the confirm naming the command,
  this computer or the host, the directory, no sandbox and whether the model reads the output, Cancel focused, a
  second Enter not running it, Run running exactly the confirmed command with `confirmed: true`, clearing the
  box and giving it focus back, Cancel, Escape (in the confirm or in the message box) and an edit withdrawing it, Run disabled while a turn started meanwhile, a refused run
  putting the text back, refusals before any confirm (the harness's own, `!!` on Codex, an empty command, a busy
  session, two lines, images attached), the confirm withdrawn when the session stops being live and not shown
  again when it comes back, the command box's dots for a run of spaces and arrow for a tab with their spoken labels,
  the character count and "More of the command is below" for a box that scrolls, the marks hidden from a screen
  reader with visually hidden text read instead ("5 spaces", "1 tab", "2 unusual spaces"), a no-break space refused
  before any confirm and drawn as an open box by the confirm itself, the user's command row open and a model's
  closed, a source scan finding exactly one `shell` member reached in the renderer (dot, optional chain, bracket or
  destructuring; capability reads excluded; a name built at runtime is out of its reach), Claude and a view
  without the capability sending `!ls` as text, the key line naming `!` only where it can run). Mutation-checked in
  two rounds. The first: 34 single mutations, 32 failing their tests (the two that survive are explained below):
  main's confirm, consent,
  command check and live-project check; the host's busy, capability-refusal and `!!` refusals and its own-turn
  marking; `parseCommand`'s check; the line-break, control-character and Cf rules; Pi's read-only refusal and
  capability, its run-going refusal, `abort_bash` on Interrupt, output matched by id, `bash` on the allowlist and
  the hour limit; Codex's busy and `!!` refusals, withdrawal on an unknown method, delta cleaning and its
  `userShell`-only scope; the pane's confirm (Enter running at once), the edit withdrawal, the busy and capability
  refusals, Cancel's focus, Escape in the message box, the focus back after Run, Claude staying text. Surviving:
  Run's busy guard is two checks (the button's `disabled` and `runShell`'s own); removing one survives because the
  other still guards, removing both fails the test. Pi's `compacting` refusal is equivalent (a compaction always
  holds a turn, which refuses first). The second, after review (36 single mutations, 35 failing their tests): Pi's
  Send now refusal, `abort_bash` alone during the command, `abort_bash` after the turn abort, `interruptsWhenIdle`,
  `stopSession`'s unconditional `abort_bash` (made conditional, and removed), the stopped guard in the command's
  answer, the 256 KiB cap, the final-output cleaning; the host's idle forward (both directions) and its not-ready
  refusal; Codex's Send now refusal, the command's turn learned at turn start, a refusal clearing `starting`, the
  watchdog armed and leaving the session not starting, the row titled with the sent text, the sent text only for
  this view's turn; the shared and hand-off default-ignorable refusals, the unterminated mark (removed, and on a
  terminated escape or a short tail), the bounded prefix; the pane's images refusal, the not-live withdrawal, the
  open-by-default row; the confirm's whitespace drawing, character count and "more below"; main's confirm, command
  check, consent and live-project checks again. Surviving and equivalent: clearing the watchdog's timer at turn
  start (the timer's own check of a running turn, and `turn/completed` clearing the wait, already stop it). The
  third, after re-review (56 single mutations, 55 failing their tests): all of the second round again, plus the
  watchdog keeping the ask as expired, keeping a latched Interrupt and its "it may still run" text, a late turn
  setting the command's turn, a message's turn after the wait not being it, a late start honouring a latched
  Interrupt, the late notice, the retry refusal and the end of the late window, the refusal path clearing the ask
  (M16) and a latched Interrupt (M10), a late command joining a message's turn titled as sent and refusing Send now;
  the space-character refusals (shared and hand-off), the confirm's drawing of space runs and of other space
  characters, the marks hidden from a screen reader, singular and plural; the source scan with a bracket access and
  with a second, destructured caller. Surviving and equivalent: the same timer clearing at turn start (the late
  window's own check of the command's turn stops it too).
  Probed with no model call: codex 0.178.0 (throwaway
  `CODEX_HOME`, provider on a closed local port) and Pi 1.10.0 (throwaway home, `PI_OFFLINE=1`), each with a
  harmless `echo`/`sleep`: the shapes above, codex putting a command into a running turn, Pi running `bash` at the
  read-only tool level, and (this round) codex's `commandActions` dropping a `cd` (`cd src && ls` has the action
  `ls`). Pi 1.10.0's source was read for `abort_bash` (aborts every running command, succeeds when none runs),
  `get_state` (no running-`bash` field) and the session file (written only once a user or assistant message is
  held). Not verified: the pane in the running app, a remote host, a command during or beside a real model turn,
  what the model does with the output on its next message, and a real codex that takes a command and starts no
  turn (the watchdog was driven only by the fake).
- **MCP sign-in and input, `@` file mentions** ([agent-pane-controls.md](design/agent-pane-controls.md) "MCP
  sign-in and input", "File mentions"; inventory ranks 10 and 11): the shared parsing and checks
  (`electron/main/agent/host/elicitation.test.ts`: the flat schemas accepted and everything else refused, a
  `__proto__` field refused, choices with a duplicate value refused and a duplicate label told apart, answers checked
  for required fields, lengths, formats, bounds and choices; `checkExternalUrl` taking `https:`, loopback `http:`
  only with `loopback`, no credentials, up to exactly 8 KiB, a non-ASCII host given in punycode and flagged; the card
  whose `link` is the checked address and whose `detail` is only the server's text, a fake "Opens:" line included;
  server text cleaned of every `\p{Cf}` character, lone surrogates and the blank letters, clipped without splitting a
  character; an address cut to its origin; `src/shared/agent/mention.test.ts`: the paths a mention may name, dot
  segments only from the allowlist, no colon, `mentionAt` at a word start, not in an address and not for
  `@server:resource`); the Claude adapter with the fake SDK (`claude/adapter.test.ts` "MCP sign-in and input
  (elicitations)", "@ file mentions": a form answered with checked content and an invalid answer refused with the
  card kept, an unknown mode declined only, the URL card's `link` with the full address and a server text faking
  the address line kept apart, the page opened on the click and `accept` only once the open resolved, Decline opening
  nothing, cancel with a notice when the open failed, loopback `http:` declined for a remote session,
  `elicitation_complete` told once and only for an id the session showed, `sign-in` refused); the Codex adapter with
  the fake app-server (`codex/adapter.test.ts` "CodexAdapter MCP sign-in and input": the same consent paths for
  `mcpServer/elicitation/request`, both `openai/form` modes declined only even with a schema the card could show,
  sign-in sent only on the click for a server listed `notLoggedIn`, a second click refused and opening nothing, a
  completion for another login ignored, success clearing "needs sign-in" and failure keeping it, codex's refusal of
  the login shown with the address cut to its origin, refused for a session on another host, for a server that needs
  none and for a non-`https` page, sign-in listed unsupported only for a remote session); the helper
  (`remote-helper/agent_files_test.go`: matches inside the directory only, a link never listed or followed, `.git`
  and `node_modules` skipped, dot-names neither listed nor entered (`.env`, `.aws/credentials`, `.ssh/id_rsa`,
  `src/.npmrc`) except the allowlist (`.github/workflows/ci.yml`, `.gitignore`), names with a colon or a blank letter
  skipped, a walk past its deadline reported `truncated`, bounded results, bad arguments refused); the broker client
  over the real helper, local and through a remote command (`broker/client.test.ts`: a link out of the directory
  never listed, a quoted query one word, `truncated` passed on, a helper that predates `agent-files` told as such,
  a path that could leave the directory or names a dot-file dropped); the host session (`host/session.test.ts`:
  `files` and `sign-in` refused without the capability, `truncated` in the reply); `parseCommand`; the IPC handlers
  (`ipc.test.ts`: paths re-checked, nothing of a search (query or path) in a log line or on the console); the pane
  (`src/renderer/agent/mcpAndMentions.test.tsx`: the question card's title, detail and optional field; the
  open-in-browser card drawing the host and the full address in their own block before, and outside, the server's
  text, which holds a fake "Opens:" line and 30 lines of padding; the punycode warning; Sign in only for a signed-out
  server and only with the capability; the mention list searched, chosen with Enter and inserted as `@path`; a cut
  short search said as such, with matches and without; one search at a time with only the latest word searched next
  and an older word's answer not shown; a failed search said in the list; Escape; an older view with no list and no
  search).
  Mutation-checked (53 mutations, each applied alone unless named as a pair, each failing at least one test, then
  restored): helper: the link skip and the regular-file check as a pair (each alone is covered by the other), the
  VCS/`node_modules` skip, the dot-name skip, the emptied allowlist, the colon, the blank letters, the time budget;
  main: the dot-segment rule, the colon in a path, the `@server:x` exclusion, the path checks in the IPC handler and
  the broker client, `truncated` dropped by the client, a search query logged by the IPC handler; URLs: any `http:`
  accepted, loopback allowed for a remote session (Codex, Claude), the 8 KiB limit, the punycode flag, the address
  put back into `detail`, `link` dropped (Codex, Claude), the link block drawn after the server's text, the punycode
  warning; consent paths (Codex and Claude each): Decline opening, `accept` sent before the open, `accept` sent when
  the open failed; Codex: the form-mode gate, `withoutUrlDetails` in the sign-in catch, the remote exclusion, the
  signed-out check, the login-id match, the sign-in address check, the second-click refusal, the remote-only
  unsupported line; Claude: an unknown mode read as a form, `elicitation_complete` for unknown ids, the sign-in
  refusal; forms and text: the required check, the `__proto__` refusal, `\p{Cf}` cleaning, the blank letters, the
  surrogate-safe clip; the host session's sign-in and files gates; the pane's sign-in and mention gates, single-flight
  search, `truncated` shown; and the stale-answer guard together with the render-time key check (each alone is
  covered by the other). Not pinned by a test: that the parsed address is printable ASCII (the WHATWG parser always
  yields it; the check is a second guard). Probed without a model turn: codex 0.178.0 `fuzzyFileSearch` against a
  scratch repository with links out of it (a throwaway `CODEX_HOME`; it follows a linked directory and lists `.git`
  internals, which is why it is not used); the elicitation and OAuth shapes from `generate-ts` and the Claude SDK
  0.3.335 types; Claude's `@path` expansion from the SDK's `clientComposed` documentation. Not verified: a real
  OAuth login, a real server's elicitation, a page opened in a real browser, Claude expanding a mention in a real
  turn (and whether that read follows the session's permission rules), and the pane in the running app.
- **Rewind** ([agent-pane-controls.md](design/agent-pane-controls.md) "Rewind"): main's flow
  (`electron/main/agent/rewind.test.ts`: for both harnesses consent, holders, the dry run, main's confirm, consent and
  holders again, then the apply with what the dry run showed, in that order; a declined confirm sends no apply; a dry
  run that finds nothing or is refused asks nothing; a file outside the consented root refused before the dialog,
  lexically, on this machine through a link, and at a dangling link; another project's broker, a remembered tab under
  another agent id or with none, a starting resume or an unreadable tab memory refusing before the dry run; a turn
  starting, a tab taking the session, the directory resolving elsewhere or another session or directory in the pane
  while the dialog is open refusing the apply; one rewind per pane at a time; an apply with no answer reported as an
  unknown outcome; a result that claims no restored count when Claude left files; main's own view refusing anything
  not attached, idle, free of waiting and queued messages, or a point not on a user row; the dialog text: files listed
  then counted, line counts, that created files are deleted, what stays and that it cannot be undone, plain one-line
  message text); the holder check over the real tab memory in a temporary directory (`rewindFacts.test.ts`: for both
  harnesses the pane's own tab, which the memory lists twice, does not refuse, and another project's tab of the same
  session does); the IPC handler (`ipc.test.ts` "agent:rewind": a bad point and an unconsented directory refused
  before anything is sent, main's native dialog with Cancel the default and the dismiss, only its own button
  applying); who else holds the session and the apply's reply (`rewindHold.test.ts`: the apply's own timeout, no
  answer or a closed connection mapped to an unknown outcome, a host refusal kept); the host session
  (`host/sessionRewind.test.ts`: a point lands on the row of the message whose token it carries, also when it arrives
  after the next message was sent, never one folded into a running turn, a stray, repeated or unawaited point
  dropped; the op only while idle with nothing waiting or queued; messages held, compact and goal refused during an
  apply; the fold's `reverted` and `rewind-point`); `parseCommand` (`hostProtocol.test.ts`); the Claude helpers
  (`claude/rewind.test.ts`: `sameFiles` with line counts, the probe's on/off/neither, the notice's wording); the Claude
  adapter with a fake binary (`claude/adapter.test.ts` "rewind": checkpointing on at start, Rewind offered only once a
  dry run for a random id says checkpoints are kept and not on an answer that says neither, each sent message named
  by its own uuid and Send now by none, an apply dry-running again and refusing a changed file set before restoring
  anything, refusing while a turn runs or when one starts during the dry run, refusing an empty apply); the Claude
  history's stored uuid as the point (`claude/history.test.ts`); the Codex adapter with a fake app-server
  (`codex/adapter.test.ts` "rewind": history points only on a message that starts its turn and never on the oldest
  row whose earlier item was not read, a preview sending nothing, an apply refused when the turn count changed, the
  revert sent and the rows removed, a live point only for a new turn, a codex without the method withdrawing Rewind;
  and under the real host session, a turn whose start and end arrive with its `turn/start` answer while the next
  message is queued keeping its point on its own row; `codex/history.test.ts` for both reads); the helper's fixed
  environment against the SDK (`brokerArgv.test.ts`, `go test ./...` `TestClaudeArgvAndEnvEqualTheSDKFixture`); the
  pane (`src/renderer/agent/rewind.test.tsx`: the button only with the capability and a point, its tooltip per
  harness, held while a turn runs or a rewind is asked, the outcome or the refusal under the composer).
  Mutation-checked, each failing its test: main's confirm skipped, main's dry run skipped, main's checks after the
  dialog removed, main's root check removed, the dialog defaulting to the rewind button, the Claude apply without its
  own dry run, the Codex apply without the turn-count check, the host's idle check, the host not holding messages
  during an apply, the fold placing a point by position instead of `at`; and, after review: remembered tabs counted
  instead of told apart by agent id, a point stamped on the last message sent, the consent result after the dialog
  ignored, the session/harness/root check after the dialog removed, main's pending-request check removed, each of the
  Claude adapter's two turn checks and its empty-apply refusal removed, `sameFiles` ignoring line counts, the probe's
  "neither" taken as on, the per-pane single flight removed, a dangling link let through, an unanswered apply mapped
  as a refusal (in the manager and in main), the apply keeping the usual timeout, compact or goal let through during
  an apply, and a restored count claimed when Claude left files (in main's result and in the notice). Equivalent,
  not counted: the rewind dialog's `response === 1` against `response !== 0` (a two-button dialog answers only 0
  or 1).
  Second review: Codex not answering `thread/revert` (`codex/adapter.test.ts` "no answer from codex": a silent codex
  that did revert, reported unknown to main while the read after it finds it ran and the rows go; one that had not,
  unknown, no other rewind sent until `thread/reverted`, which then removes the rows once; a gone app-server unknown at
  once with no read; a failed read unknown with every turn forgotten; and "TurnOrder after a revert codex did not
  answer" for each outcome); a `/review` row as a point of its review's turn; the IPC wiring's refusals
  (`ipc.test.ts` "refusals through the wiring": a remembered tab under another agent id, a holder the manager counts,
  a starting resume, a file of a local project behind a link out of the root, each before any dialog or apply); a
  second view of the same session counted by the manager over the real helper (`brokerManager.test.ts`); an apply
  without a confirmed outcome refused by the manager (`rewindHold.test.ts`); a shell command refused during an apply
  (`host/sessionRewind.test.ts`); the files named in Claude's notices (restored, some left, the rewind throwing) and
  in main's unanswered message, the first 12 then a count (`claude/rewind.test.ts`, `claude/adapter.test.ts`,
  `rewind.test.ts`); the dialog's caveat that only Claude's own file tools are tracked. Mutation-checked, each failing
  its test: an unanswered revert read as a refusal, the RPC's timeout or exit rejecting as a plain error, a request
  after exit waiting, the reconcile taking any older turn or an empty thread as reverted or a kept thread as reverted,
  an unknown outcome keeping its turns or letting older reads back in, the read skipped, no wait after an unanswered
  revert, a rewind not refused during it, a late `thread/reverted` ignored or applied twice, a review row without a
  point, the IPC's remembered tabs, other holders or starting resume not asked, a local project checked as remote, the
  manager not counting views or sending an apply without `expect` as a dry run, a shell command let through during
  an apply, Claude's notices naming no files or the thrown apply writing none, the list not capped, the dialog's
  shell-command caveat dropped, and main's unanswered message naming no files. Not tested: the 15 s limit of the read
  after an unanswered revert (its value only keeps the host's answer inside main's 120 s).
  Terminal tabs as holders (`rewind.test.ts`, `ipc.test.ts` "refusals through the wiring"): for both harnesses a
  cockpit-mux terminal tab on the session refuses before the dry run, an unreadable daemon refuses, another harness's
  or another session's window does not; one that opens the session while the dialog is up refuses the apply; the
  dialog carries the terminal-tab caveats that apply. Mutation-checked, each failing its test: the terminal tabs not
  read, read without the harness, a read failure let through (in `runRewind` and in the wiring), the check after the
  dialog removed, the caveats left out of the dialog, and the wiring passing no terminal tabs or no caveats.
- **Antigravity ACP client and adapter** ([agent-pane-controls.md](design/agent-pane-controls.md)
  "Antigravity (agy) levels"): `acp/client.test.ts` (the allowlist table-driven over every refused method, nonce
  ids, `jsonrpc` on every line, an answer only to a request agy asked of this view and only once, timeouts, a view
  end failing every waiting request, bounded names; the broker transport: a gap does not end the view, exit does);
  `agy/policy.test.ts` (mode strictness with an unknown mode loosest, the watched kinds per level, the plan-file
  exclusion over every recorded path case, the fail-closed single-writer decision, versions and session ids);
  `agy/mapper.test.ts`; `agy/adapter.test.ts` over the in-memory proxy `agy/fakeAcpProxy.ts` and placeholder
  fixtures (`agy/fixtures/*.jsonl`, the probed wire shapes): the start sequence (`initialize` without `fs`/`terminal`, new or
  load or attach, `session/set_mode` before the start resolves, also when agy reports Auto, a refused mode falling
  back to Ask), the picker without Auto, Skip permissions from the launch flag only, the version, sign-in and
  session-gone refusals, turns from the proxy's prompt frames (own prompt not echoed, another view's shown, a frame
  the state already reflects not counted), approvals and questions and their settling (including a view that
  attached after the request), the looser and stricter mode rule and a late older answer, the un-asked-action
  indicator with its one exclusion, the history cap, at most two reloads per attach after a gap holding the turn, the
  typed `/goal` refusal (agy's other commands are sent as typed), and nothing agy sends reaching the log. `agy/adapterRules.test.ts` (the review fix):
  a failed re-assert, a failed gap load and another view's failed load end the session (cancel, then the helper
  stops agy; a helper-busy refusal only notifies), a failed start stops the broker except one holding another
  session or an invalid session id, the turn held and `send` refused until a re-assert settles (after a load, an
  attach and a gap), nothing sent after a looser mode (the host's drain on turn end included), a from-0 replay judged
  at the level then in force with no false or missed flag, a reflected "load started" with the state's
  `loadInFlight` false or true, the picker offering only reported modes, two quick picks in either answer order,
  another session's updates dropped, a failed-after-in-progress call, a denied-then-completed call and `delete`/`move`
  counted, the typed-command refusal failing closed before the list and with a leading slash, the gap notice saying
  whether it reloads, the `pending` filter and "request answered", Deny as cancelled with no "once" option and no
  "always" option offered, hidden characters shown; `acp/client.test.ts` pins `isOwn` to this view's nonce prefix.
  The second review's round (same file, "round 2" blocks): a mode report in the same chunk as a set's answer judged
  against the mode just confirmed, at the start, after a gap and for a pick (the client settles a request as its
  answer line is handled, `onSettled`, pinned in `acp/client.test.ts` with the typed timeout); a refused pick judged
  by the report agy made while it was in flight (looser ends, stricter adopted) and an unanswered pick ending the
  session; the replay level reset on every state line and Ask when no mode was replayed; nothing answered or set
  after the trip; a gap holding the turn until its state line, the gap load waiting for it and for the prompt it
  names; a set in flight holding the turn; a gap during a load's replay keeping the rest as history, and a load's
  answer closing a replay whose session-ready a gap swallowed; the set-back notice on attach and from a gap's state
  line, with the reported mode as plain text; blank letters and lone surrogates shown; a repeated option id refused;
  a start waiting on another window's load failing at its "load failed" frame.
  Mutation-checked, each failing its test (96 mutations; three equivalent, each kept as defence: the data directory's
  own normality check is implied by the per-path check; the state line's session-id check is implied by the
  invalid-session refusal; the refusal of an approval after the session ended is implied by the cards being
  answered cancelled at the end): the mode set before start, the looser end, the stricter adoption, the initial set after another view's
  ready, the client allowlist, the asked-only answer, the asked-call exclusion, the lexical plan exclusion and its
  existence, the fail-closed listing, the history cap, `resolved` on prompt end, Auto withheld, detection off in a
  replay, the seen-from-start rule, the stale set answer, Skip from the flag only, one load per attach, the gap
  load holding the turn, sign-in stopping agy, the version floor, bounded log names, the own-prompt echo, the
  interrupt answers and the typed-command refusal; and the review's twelve (offered modes, the other-session
  guard, unknown option kinds, Deny's option, the ending flag, `isOwn`, send during a replay, "always" options, other
  session updates, the broker stop on a looser mode, the re-assert after a load, the plan exclusion over every path)
  and the review fix's own rules listed above. Not verified: anything against a real agy, or a model turn; what Plan and Accept edits mean to a real agy, and
  whether a variable moves agy's data directory.
- **Antigravity integration** ([agent-pane-controls.md](design/agent-pane-controls.md) "Antigravity (agy) levels"): `agyManager.test.ts` runs
  the session manager over the REAL helper broker and its ACP proxy with a stand-in `agy` (a node script on a
  test-only PATH that answers `initialize`, `session/new`, `session/load` with a replay or -32002, `session/set_mode`,
  `session/prompt` and `session/cancel`, raises one permission request, can ignore SIGTERM, report its own mode
  switch and fail a load with another error; no real agy, model or account): a new
  session at the Preferences level (`agy acp`, the record written), Skip permissions from Preferences (the flag, the
  mode set to `default`), a plain mode change without a restart, the Skip permissions restart (refused while a turn
  runs and without consent, agy gone before the record is written, the same agent and session ids, back out to a
  mode, Auto refused from a mode and from Skip), every start that is not new reading the record (no record, an
  unknown value, another harness's entry and an unreadable record: Ask, never the Preferences Skip, with the notice
  where the record could not be read; a restart whose holder check cannot list is refused), a resume through
  `agent:start` under a new agent id (Ask and Ask recorded under a Preferences default of Skip permissions and of
  Plan, a later reattach still Ask), a level change through a helper whose stop answers early (the record still
  written only once agy is gone), Skip shown from the listing on a reattach whatever the record says (and the
  record never written from it), a record saying Skip on a process without the flag (Ask with a notice, agy's own
  switch judged against Ask), one writer (a resume attaches to the holder, two simultaneous resumes make one
  process, another project's broker is refused for a start and a restart, a holder in another directory refuses a
  resume and a restore, no listing refuses a resume while a new session starts), restore (the recorded level, the
  same session loaded, no prompt; Ask with no record; -32002 halts the tab and it is not tried again; another
  project's tab running the session; consent withdrawn), the halt's typed signal (a load failing with another error
  whose text names the session-gone code, and -32002 while the helper cannot be listed, halt nothing), a stop that
  reached SIGKILL told once on the tab from the helper's stop record, a helper older than agy, a reattach during a
  running turn and its interrupt, an approval answered from a reattached view, a close that cancels the open prompt
  before agy is stopped, and the remote stand-in (found only through the login profile; start, turn, approval,
  detach, reattach, reap, restore). `client.test.ts` (ACP) pins that only the JSON-RPC keys are written;
  `hostEnv.test.ts` that the host drops the same ten `ANTIGRAVITY_*` names as the Go helper.
  `agyBrokerArgv.test.ts` reads `fixtures/agy-broker-argv.json` (the file the Go side reads) and pins what
  `launchIdentity` sends for each case and each refused id. `harnessExhaustive.test.ts` (agy at every site),
  `permissionRecord.test.ts` (`{ agyLevel }` read only as an agy level), `ipc.test.ts` (consent for `agent:start`,
  every agy level through `setAgyLevel` with the consent check, Skip, Auto and unknown values behind the confirm),
  `harnessTerminal.test.ts`, `windows.test.ts` and `twoViews.test.ts` (no terminal view: refused before consent, on
  resume, in the window store, for a new or a resumed spec, and by the switch before anything ends),
  `AgentLauncher.test.tsx` (Antigravity listed, a new session only, no terminal path, the agy consent text),
  `agyHeader.test.ts` (the badge: none at Ask, unsafe at Skip permissions, un-asked, or an unknown label),
  `agentPermissionDefaults.test.tsx`, `permissions.test.ts`, `consent.test.ts`, `settingsConsent.test.ts` and
  `config.test.ts` (the Preferences default: Ask when absent, Auto never stored, Skip only with the confirm). Of 63
  mutations of these rules after its review, one at a time, 62 failed a test; one survived because a second check
  catches the same case (the first offered-mode check when leaving Skip permissions; the view's own choices, which
  never include Auto, also refuse it). A one-off check ran
  the previous commit's own code on files this build wrote (an older build reading the newer files). Not verified: a real agy, a real remote host, a
  model turn.
- **Antigravity controls: `/` list, model and thinking pickers, context meter, plan** ([agent-pane-controls.md](design/agent-pane-controls.md) "Antigravity (agy) levels"):
  `agy/adapterControls.test.ts` over the fake agy (the `/` list from `available_commands_update` with its hints, read
  again on each update, a command named like an Object member (`constructor`, `__proto__`, ...) given no hint; a typed
  command sent as typed and `/goal` refused at any line start, in any case, after any white space; the model and thinking
  pickers through `session/set_config_option`, an unknown value refused and shown, a model change resetting thinking,
  a single-level model offering no thinking pick, an older helper leaving no picker with one notice; a mode inside a
  `config_option_update`, a config answer, a live session-ready frame's config (its modes saying otherwise) or the
  state's config read as a mode report, a reflected one being the level a reflected call ran at and a replayed one
  not a report; a config answer and a later level answer in one chunk judged in stream order (at Accept edits a model
  pick then Ask: no false stop; at Ask a thinking pick then Accept edits: the stale Ask never adopted); the choice set
  again after the view's own load, a gap's load, another view's load and the start of a view that waited on another
  view's load (never after another view's new session, never on an older helper), holding the turn, a refused model
  leaving thinking alone and showing agy's default with a notice; the meter from `usage_update` and the
  prompt answer's `usage`; `update_steps` into the `plan`, an unreadable step leaving none, the plan drawn again after
  a reset), `agy/choices.test.ts` (the app's choices file: 0600, a left-over temp file replaced by a fresh one, an
  unreadable file (not JSON, a list, a scalar) never overwritten, unknown entries kept, bounded in memory and in the
  file), `host/session.test.ts` (a message the adapter never sends is refused before it is queued, so it never holds
  back the queue), `acp/client.test.ts` (`session/set_config_option` only for `model` and `thought_level`
  with exact keys and a string value), `agy/adapterRules.test.ts`, `agyManager.test.ts` (a pick through the real
  helper, set again after a restart in a new stand-in agy process), `limitItems.test.ts` and
  `harnessYamlReference.test.ts` (agy: context shown, no cost), and `src/renderer/agent/agyControls.test.tsx` (the
  hint and the refused mark in the `/` list, the pane refusing `/goal` with the text kept, a send the session refuses
  putting its text back, the pickers, the meter without cost, the plan's skipped and failed words and counts) and
  `commandMatch.test.ts` (`refusedCommand`). Of 56 mutations of these rules (49 in TypeScript, 7 in the helper), one
  at a time, 55 failed a test; the one that survived is equivalent: dropping the filter of the state line's
  `configIds` to the two known ids changes nothing, since only those two ids are ever looked up. Not verified: a real agy (the shape and order of its
  `config_option_update`, whether `turnUsage` is per model call or per turn, whether a load in the same process
  keeps the choice, the hints against a real command list).
- **Antigravity composer: Send now, images, `@` mentions** ([agent-pane-controls.md](design/agent-pane-controls.md) "Antigravity (agy) levels"): `agy/adapterComposer.test.ts`
  over the fake agy, alone and under the host session (Send now: a second `session/prompt` taken once its "prompt
  started" frame came, the turn ending only when the last open prompt ended with the last one's `usage`, refused with
  no turn, while a level set is in flight, while a user's model pick is in flight (a plain message waiting in the
  host's queue until agy answered it), during a ring gap (awaiting the state line, then the re-assert of the mode),
  during a load's replay, during the recorded model set again after another view's load, before the view's own
  message reached agy and for `/goal`; a prompt the helper refuses rejecting the steer with no error shown and the
  turn going on, the message back in the queue and sent as the next turn, and ending the turn when the first prompt
  ended while it waited; a first prompt cancelled or failed while a steer stays open giving the turn its outcome; a steer still waiting refused when the view ends or the adapter ends the session; the
  steered row shown once and the run staying running; `STEER_BUSY` for a second Send now; Send all now leaving a
  command for its own turn. Images: no capability and refused by the adapter and the host unless `initialize`
  announces `promptCapabilities.image`; `image` blocks of data and type only before the text, in a message and a
  Send now; another view's images shown as placeholders from a frame without data. Mentions: the search through the
  helper's `agent-files` checked as main checks it; a file a search offered sent as a `resource_link` after the
  text, once, with a percent-encoded `file://` URI, at most 20 per message; at most 2000 offered files remembered,
  the oldest forgotten first; a typed path no search offered, a directory and a refused path text only), `agy/adapter.test.ts` (the capabilities), the helper's `agent_agy_contract_test.go` (a prompt with
  images and resource links forwarded to agy as sent, its "prompt started" frame without an image's data, a naming
  field over 1024 bytes and a non-object block dropped; a second prompt during a turn forwarded and the turn open
  until both ended), and `src/renderer/agent/agyComposer.test.tsx` (Send now, attach and the `@` list on an agy pane
  that reports them, none on one that does not, a pasted image refused with why). Of 32 mutations of these rules (26
  in the adapter, 3 in the helper, 3 in the pane's gates), one at a time, 31 failed a test; the one that survived is
  equivalent: dropping the refusal of waiting steers when the view ends changes nothing, since the client rejects
  the open prompt's request on the same end. Not verified: a real agy (whether an Interrupt ends both open prompts, how it weighs a steered message, whether it
  reads a typed `@path` itself, what a steered `/command` does, an image with a real model).
- **Antigravity sessions and account: earlier sessions, plan limits, Fork** ([agent-pane-controls.md](design/agent-pane-controls.md) "Antigravity (agy) levels"): the helper's
  `agent_agy_oneshot_test.go` over a stub `agy` (a re-run of the test binary on a test-only PATH): `agent-threads agy`
  sends only `initialize` and `session/list` with the directory as `cwd`, follows the cursor at most 5 pages and stops
  on a repeated one, keeps only the directory's sessions with agy's id form and plain titles, refuses `archived`; the
  one-shot refuses another protocol, an agy under 1.5.30 and one without `sessionCapabilities.list` or `.fork`,
  answers agy's own requests "method not found", sends nothing outside `acpOneShot`, ends within its time limit, and
  says when agy is not on the PATH; `agent-fork agy` sends only `session/fork` with `sessionId`, `cwd` and
  `mcpServers`, refuses an answer that is the source id or not agy's form, tells agy's refusal by its code only, and
  checks its arguments; `agent-usage agy` prints only the figures (no stderr, account or `conversation_id`), reads the
  shapes it may have, keeps a group with no readable window, runs in a temporary directory, says nothing of agy's on
  a failure, ends within its time limit and refuses an output over 1 MiB. `agent_agy_oneshot_bounds_test.go` over
  shell stand-ins: a stuck `agy acp` (answered, ignores its closed input and SIGTERM) and its child are killed after
  the end and SIGTERM waits; one that never answers is killed with its child at once at the limit; a flooding agy that
  never reads its input cannot hold a call past the limit; an answer given right before agy ends wins (30 runs); an
  `agy usage` that hangs is killed with its process group; one whose child (another process group) holds its output
  ends soon after with its figures (WaitDelay). `clientAgy.test.ts` (the old-helper refusals, a dropped channel NOT read as an
  old helper for the limits, the login shell for the three commands, the fork's id checks before and after asking,
  the usage bounds, a group with no window kept); `sessionActions.test.ts` (agy listed only
  for an approved directory, in the resolved one, titles cleaned, no actions); `agy/adapterLimits.test.ts` over the
  fake proxy (read through main's reader at the start and after a turn, once per minute with one trailing read,
  shared by the views of one host, none without a reader, a read no longer wanted clearing what was shown, the group
  of the model in use and none when uncertain, a pick or another view's model change moving the figures, an older
  helper not asked again, another failure only a debug line and asked again, unchanged figures not sent again, never
  a `/usage` prompt; Fork offered only when `sessionCapabilities.fork` is announced, neither null nor false) and the
  `groupOf` (null for a family that names no group, a group listing other models, two listing groups; the only group
  only when it lists no models; a window-less family group chosen over another group's figures),
  `limitsOfGroup`, `AgyUsageReader` (per host, bound, failures shared) and `agyLimitsWanted` units; `fork.test.ts` (agy forked,
  `conversationMark`, which names the view's session too); `agyManager.test.ts` over the real helper with a stand-in agy that knows `session/list`,
  `session/fork` and `usage --json` (the list through the helper's own process; no `agy usage` run while the
  host's `harness.yaml` names no agy limit, also with an agy section without one and a Claude limit; once it names
  one, the limits end to end in ONE manager: two projects' views on one host, built through main's client factory (a
  new `BrokerClient` per call), sharing ONE run within the 60 s bound, while a third project's view on another host
  of the same manager runs a read of its own; a harness config that cannot be read failing the read (the figures
  shown stay, nothing runs), never read as "not wanted"; a fork at Ask whatever the source's
  level, loading agy's fork by id, remembered as conversed at once, and a restart loading it again, also while the
  source runs a turn; a source at Skip permissions forked at Ask without the flag; the refusals before agy is asked;
  a turn meanwhile refusing (one manager per broker, the turn driven from inside the helper fork; 20 of 20 runs
  pass); a fork agy cannot load leaving no tab; an older helper starting nothing, 20 of 20 runs); `AgentLauncher.test.tsx` (agy's list for an approved directory with the notes and no actions,
  none for an unapproved one, an older helper's refusal shown); `forkAndStop.test.tsx` (Fork on an agy pane);
  `agyControls.test.tsx` and the `harness.yaml` tests (an `agy` section draws the limits, another harness's does not).
  Of 92 mutations of these rules (29 in the helper, 63 in main, the adapter, the pane and the config), one at a time,
  every one now fails a test; six first survived and got a test of their own (the 1 MiB output cap; another view's
  model change republishing the limits; an agy fork's first view started as a fork of the source, caught by the fork
  being remembered as conversed at once; an agy fork forked again on restart, caught by a restart while the source
  runs a turn; the fork's separate session-id re-check, now part of `conversationMark` and pinned there; and the
  manager's per-host key of the limits read replaced by one constant key, caught once one manager holds views on two
  hosts). Three
  mutations of the first round no longer apply (the rules were changed by the review: window-less groups are kept,
  the fork re-check is the mark alone, an agy fork starts at Ask). Not verified: a real agy (the real shape of `agy usage --json`, whether it
  leaves a conversation, `session/list` and `session/fork` in a separate process beside a running broker), and the app
  itself.
- **Effort in use** ([agent-pane-controls.md](design/agent-pane-controls.md) "Effort in use"): the
  order of truth and its labels (`levelShown.test.ts`: chosen, configured, reported, model default, a
  reattached view preferring what runs and naming an unlisted level it runs rather than the
  configuration, `(applied: …)`, the `(not reported)` guess); Claude's configured level from the
  reported settings layers (`claude/configured.test.ts`: precedence without the flag layer,
  `modelSettings` by canonical name, fast mode and its per-session opt-in); the Claude adapter with a
  fake binary whose applied effort follows the flag layer (no Default row or label, the configured level
  applied once per model and only when not already run or chosen, a pick made while the first
  `getSettings` is outstanding never overridden by the configured level, a stale `getSettings` answer
  ignored, a refused pick taken back, a model with no configured level taking back the level sent for
  the previous model but never a chosen one, a cap shown as applied, a reattach adopting the flag layer
  and applying nothing, a missing or failing `getSettings` giving a labelled guess); the Codex adapter
  (no Default, Standard first, the configured `model_reasoning_effort`/`service_tier = "fast"` selected
  and sent once on `turn/start` when a brand-new thread runs another, a resumed thread and a view
  reattached over a broker (`fresh: false`) keeping the recorded level with nothing sent, a null report
  as the model default, Standard sent only to leave another tier); the picker (`agentPanes.test.tsx`:
  the level in use checked and named, re-picking it sends nothing). Mutation-checked, each failing at
  least one named test: Claude — dropping the configured `applyFlagSettings`, the reattach guard in
  `applyConfigured`, recording the pick only after the send, the stale-read guard, the refused-pick
  rollback, the carried-over level take-back, and clearing `configEffortSent` on a pick; the dated
  model spelling in `canonicalModel`; Codex — the `!this.keepsRecorded` guard on the configured
  effort, the `keepsRecorded` guard on the configured tier, counting a resume as keeping, counting a
  reattach as keeping, the picker's keeps-recorded order for effort and for the tier, the configured
  send on a new thread, and the accepted-turn adoption; `effortShown`'s reattach order and its
  unlisted-level rule. The re-added Default row and the picker's same-choice guard are covered by the
  tests named above but were not re-mutated in the latest pass. Not verified: a real session (no turn
  was run; Claude's behaviour was probed with no turn against a temporary `CLAUDE_CONFIG_DIR`, Codex's
  `config/read`/`model/list` against a temporary `CODEX_HOME`), `serviceTier: "default"` on a live
  `turn/start`, that a live resumed Codex thread runs its recorded level, Claude fast mode's applied
  value (the binary does not report one), a remote host's binary without `getSettings`.
- **Settings file shared between processes, single instance, terminal backend switch**
  (docs/ARCHITECTURE.md "Settings persistence", "Single instance per profile", "Terminal backend
  switch"). [config.test.ts](../electron/main/config.test.ts): two `ConfigStore`s over one temp file
  stand for two app processes on one profile; a stale one saving an unrelated key keeps the other's
  `cockpit-mux`, interleaved saves of different keys keep every key, another writer's change is
  adopted and reported as `external` except the backend in force, an unparseable file is left as it
  is on load and copied to `config.json.unreadable-*.bak` before the next save writes, a file that
  turns unparseable under a running app changes nothing, a deleted file is rewritten from the settings
  in force; the backend rule through the real load path (explicit control mode, session per tab and
  Cockpit mux kept; a fresh profile gets Cockpit mux; an established profile whose file names none
  stays on control mode; the Windows override). [singleInstance.test.ts](../electron/main/singleInstance.test.ts):
  the losing launch logs and quits and wires nothing; the second-instance handler restores and
  focuses, and is safe with no, a destroyed or a throwing window; `abandonStartup` logs, releases the
  lock and quits, even when the release throws (the `.catch` on `whenReady` in `index.ts` that calls it is
  not unit-tested).
  [terminalBackendChange.test.ts](../electron/main/providers/terminalBackendChange.test.ts),
  [controlManagerWiring.test.ts](../electron/main/ipc/controlManagerWiring.test.ts) ("tmux control mode
  under the Cockpit mux backend"): the switch closes every control manager and ends each remote control
  session, refuses `tmux:control-open` under Cockpit mux and builds no manager, refuses an open whose
  callback-bind wait a switch landed in, and a project whose wiring throws on close neither fails the
  save nor stops the others nor stays cached.
  [controlBackendSwitch.test.ts](../electron/main/providers/remote/controlBackendSwitch.test.ts) over a fake
  transport: no channel opens under Cockpit mux, a reattach scheduled before the switch never runs the
  opener and the project is `connected` again, a switch that lands while a reattach is opening its channel
leaves the project `connected`, `closeTmuxControl` cancels a pending reattach and sends only
  `kill-session -t '=<session>'` (never `kill-server`). [envLauncher.test.ts](../electron/main/providers/remote/envLauncher.test.ts):
  a connect under Cockpit mux that cannot end a running tmux server warns and kills nothing.
  [backendSwitch.test.ts](../src/renderer/terminal/backendSwitch.test.ts): a renderer change re-acquires a
  control session only under control mode.
  [backendSwitchRoundTrip.test.ts](../src/renderer/terminal/backendSwitchRoundTrip.test.ts), the real
  control session and backend switch over a fake bridge: control mode, then Cockpit mux or session per
  tab, then control mode again, and the fresh manager's first attach (epoch 1 again) re-runs the window
  sync, and the fresh client gets a size equal to the last one sent before the switch. Mutation-checked: merging into the cached copy instead of
  the fresh read, dropping the backup, the mtime re-read or the backend pin, the manager's `canAttach`,
  the provider's close or status restore (also when the reattach is mid-open), the IPC open guard and its
  re-check after the wait, the switch hook and its per-project isolation, evicting before closing, the
  leftover WARN, the renderer guard, the renderer's epoch and size reset on a backend switch, and the lock
  release on a failed startup each fail their tests. Not verified: anything against a real remote host or a real
  profile; the lock was checked once against the built app with two throwaway profiles (a second launch on
  one profile quit with its log line while a launch on the other ran), but focusing an existing window was
  not, since that worktree's native modules were built for Node and the first instance opened no window.
- **Diagrams in the agent transcript** (docs/design/agent-pane-controls.md "Diagrams in the transcript"):
  [transcriptDiagrams.test.tsx](../src/renderer/agent/transcriptDiagrams.test.tsx) (mermaid and Graphviz
  mocked): `fenceClosed` per fence form (closed, longer, tildes, indented; unclosed, partial, shorter,
  other character); with `streaming` an unclosed mermaid or Graphviz fence is a code block and never
  reaches the renderer, a closed one is a diagram mid-stream, and without `streaming` an unclosed fence is
  a diagram as before; in `Transcript`, a completed message draws its fence in place, a message streaming
  as deltas shows code until the closing delta, renders once and keeps it when completed, a message
  completed with its fence open is then rendered, and several diagrams across messages each get their
  own source and id. [DiagramFrame.test.tsx](../src/renderer/content/DiagramFrame.test.tsx): rendering
  again keeps the drawn SVG or the error on screen until the new result; a failed render shows its error
  and source with no Source toggle; Source has `aria-expanded`; the pan viewport is `select-none`.
  Mutation-checked (12, one at a time, each failed a test): `Transcript` not passing `streaming`, the
  diagram gate ignoring it, `RenderedMarkdown` not passing it or not re-rendering when it changes,
  `fenceClosed`'s character and length checks, a re-render resetting to "Rendering…" (and resetting
  only an error), the error's source, hiding the toggle on error, `aria-expanded`, `select-none`.

## Integration Scope

- **Previous-build round trip** (`npm run test:compat`, `scripts/compat/previous-build.mjs`;
  T15 without launching Electron). It builds the three fixture vintages from the migration lists
  of older commits (`scripts/fixtures/make-profile.mjs`), migrates each with this build, then for
  each older build (by default the build before the host and project model, the build before hosts, a build whose
  resume file predates tab memory and Pi, and one from before the resume file; any commit can be
  named) exports that commit's `electron/main` and `src/shared` with
  `git archive` under `tmp/compat/work` (no worktree, no change to the repository; removed after
  a passing build unless `COMPAT_KEEP_TREES=1`) and runs its own
  store, notes, settings and resume-file code under vitest against each migrated profile: it lists
  every project, renames, edits a connection, sets a run command, reorders, removes a project,
  edits and deletes notes, opens and forgets agent entries and saves settings; the new tables must
  stay untouched and its open must add no schema. This build then starts again on each profile
  and the 2.2 table is asserted row by row. Anything the older build lost from `config.json` or
  the resume file is printed as **KNOWN PRE-EXISTING RISK**, never as a pass: builds before the
  consent key drop `agentConsent`, builds before Pi drop its consent entries, builds before the
  idle setting drop `agentIdleMinutes`, and every build drops an unknown key; builds before the
  tab and Pi fields strip `conversed`, `tab`, `placed`, `title`, `halted` and `tries` and drop Pi
  entries; every build prunes entries of projects it does not list. Each older build also updates
  two agent tabs this build opened before it ran: the first turn of a Claude tab (`noteTurn`: the
  builds before the host and project model and before hosts) and the thread id of a Codex tab (`record`: those two and
  the build before tab memory; the build before the resume file makes neither). The reopen asserts
  that each default build made exactly its updates and that a tab it updated keeps the update and
  resumes. The
  script first loads `better-sqlite3` under the running Node and, when the binary was built for
  another ABI (the repository rebuilds it for Electron), exits 2 with the command to fix it; it
  never rebuilds the module in place. Summary: `tmp/compat/work/summary.json`.
- **Beads write surface** ([beadsWrite.test.ts](../electron/main/providers/local/beadsWrite.test.ts),
  gated on `br`): `br init` a temp repo, then drive `LocalProvider` through
  create-child → comment → list-comments → close → reopen, asserting the graph
  read-back reflects each mutation and that an invalid op rejects with `br`'s
  message. The remote path reuses the same argv builders over the helper
  `beadsExec` RPC (`remote-helper/commands_test.go::TestBeadsExec`).
- `LocalProvider` against a temp git repo: `listWorktrees`, `getChangeset`,
  `getFileDiff`, `readFile`/`stat`, beads read against a fixture `.beads`, and
  debounced chokidar watch events. node-pty terminal is exercised where the
  native binding loads (skipped under an incompatible ABI runtime).
- App-local SQLite stores (`projects`, `notes`) against a real database,
  including project reorder (`sort_order`) and the Run-panel command
  (`run_command`) round-trip (set / read / clear).
- Remote live integration (ssh2 against loopback/container: helper
  upload+launch, RPC round-trips, tmux attach → write → reattach with
  scrollback, simulated disconnect/reconnect) is specified here but deferred;
  it is the resilience gate when enabled.
- **Go helper watch integration** (`remote-helper/watch_test.go`): helper
  consumes pushed `WatchSpec`; emits events for paths matching spec signal
  paths (`.beads/issues.jsonl`, `.git/HEAD`, `.git/refs/**`); prunes
  `node_modules` + gitignored trees; regression: `.beads/issues.jsonl` and
  `.git/HEAD`/`.git/refs/**` now produce events (the remote auto-refresh bug).
- **Watch transport parity**: local and remote yield the same canonical
  `categories` for the same logical change (write `.beads/issues.jsonl` →
  both transports produce `WatchCategory: 'beads'` in the ingest output).
- Host tmux control-mode (`-CC`) integration
  ([electron/main/providers/local/tmuxControl.test.ts](../electron/main/providers/local/tmuxControl.test.ts)):
  spawns `tmux -CC` on the cockpit socket and asserts that window/pane
  create/split/kill/resize commands produce the expected notifications and
  pane ids, that `send-keys -H` round-trips input, that `capture-pane` seeds
  scrollback, and that the control client can detach/reattach and rebuild
  state. Gated when `tmux` is absent. The remote control-mode transport is
  covered by [providers/remote/tmuxControl.test.ts](../electron/main/providers/remote/tmuxControl.test.ts)
  using a fake channel (no live SSH): reconnect/backoff and notification
  resync.

- **Terminal callback socket, real processes:** a real isolated tmux (`-L` private socket,
  private `-f` config) proves the variables reach the first pane, later windows, splits and
  `respawn-pane`, that the server's global environment stays clean, and that a variable-less
  attach strips only callback variables; a live local mux daemon on a private home proves the
  operands; the Go helper's tests run in-process over pipes with the test acting as main; and
  the real Go helper, the real `cockpit` CLI and the real broker run together (one from a real
  tmux pane). Remote control-mode injection and the SFTP upload are covered with fakes (a fake
  control channel, a fake SFTP server); a live remote host is a verification gap (below).
- **Antigravity helper and ACP proxy**
  ([remote-helper/agent_agy_test.go](../remote-helper/agent_agy_test.go), `go test -run Agy`):
  the test binary runs as a fake `agy acp` (env knobs select signed-out, ignoring SIGTERM or
  cancel, another session id) under a real broker. Covered: the spec's refusals and the argv
  against the shared fixture; the environment without loader and `ANTIGRAVITY_*` variables; the
  `_cockpit/*` ring frames and the state line on attach and after a live ring gap; `initialize`
  caching and id rewriting; agy's requests replayed during a prompt and declined outside one,
  over the waiting limit or over the frame limit, and the `request_answered` frame and the state
  line's `pending`; the load guard, the `load_failed` frame, one session per broker and the `cwd`
  binding; lines read with exact keys (agy's case-variant, duplicate and mistyped keys replaced by
  an error frame, among them three forged shapes found in review); no broker frame from agy
  (a top-level `type` or other non-JSON-RPC key, a line with neither method nor id, a null-id
  answer that is not exactly one of result and error; a well-formed null-id answer rebuilt); ids
  matched by value; top-level params rebuilt from the checked fields (the resolved directory, the
  bound session, no MCP servers, no `_meta`, the allowed modes and client capabilities), with the
  prompt content and a view's answer to agy passed as sent but only with exact keys at every
  depth; the 64-key and 256-byte client-name bounds; at most 256 views waiting for one
  `initialize`; a request raised outside a prompt answered only by its view; nothing forwarded
  after agy exited; the mode and config-option updates kept in the state (escaped names too), the
  tracked mode and the config's mode kept as one both ways, a config answer folded and a refused one
  not, and the forwarded config ids named in the state line (`configIds`); `session/set_config_option`
  forwarded only for `model` and `thought_level` with exactly the checked keys and a bounded string
  value (`mode`, a case variant, an unknown id, an extra or duplicate key, a non-string,
  empty, control-character or over-long value, another session and `_meta` refused);
  the method allowlist; forged `_cockpit/*` frames from agy dropped; an open prompt keeping a
  detached broker up to its bound (never shorter than the idle period) and its prompts ended when
  agy exits; an oversized answer or request settled by the id at the line's end, its kind read
  from the keys at its start; cancel before
  every stop, no client line after a stop began, and a SIGKILL stop record in `agent-list`, pruned
  by `agent-collect` with unreadable records and leftover temporary files, never read through a
  symlink; and the real `agent-start`, `agent-session`,
  `agent-list`, `agent-collect` and `agent-stop` commands with a fake `agy` on the login `PATH`.
  Each rule was mutation-checked (99 mutations, one at a time, each failed a test).

## E2E Scope

- App boots to a styled shell (no white flash); add a local project; terminal
  accepts input; edit a file via the terminal; the changes list + content
  viewer update; switching to an already-connected project shows its current data
  immediately (no spinner) and never another project's data. The automated E2E
  harness is not yet wired; this flow is currently a manual smoke.
- **Agent transcript scroll** (`npm run build && node scripts/screenshots/verify-agent-scroll.mjs`):
  the built app on an isolated profile, tmux socket and mux home, with main's agent IPC replaced by
  fakes answering a long transcript that keeps rendering after the rows mount (no harness runs). A
  transcript following its end stays there across project switches and tab switches; a reader who
  scrolled up keeps their place across a tab switch and across Ctrl+`; Ctrl+` from another panel
  leaves a following transcript at its end with the composer focused (before the fix it went to its first row, `scrollTop` 26617 to 0 with no scroll event, and a reader's
  9096 to 0); with the Terminal panel dragged into the Changes group as a hidden Dockview tab, a
  following transcript is at its end once that tab is clicked or Ctrl+` shows it. Recorded run
  (2026-12-22): 18/18 pass; with `activatePanel` reverted to `setActive()` the three Ctrl+` cases fail
  (15/18); with both of the transcript's size observers' re-pins removed the two hidden-tab cases
  fail (either observer alone re-pins). Not run with a real harness, a remote project, or the
  user's own layouts.
- **Agent transcript diagrams** (`npm run build && node scripts/screenshots/verify-agent-diagrams.mjs`):
  the same isolated built app and faked agent IPC, with a transcript of Mermaid and Graphviz messages
  (history) and a message pushed as 4-character deltas that streams a Mermaid fence; screenshots in
  `tmp/verify-agent-diagrams-shots/`. A complete fence is an SVG in place (no code block); several
  diagrams in one message and across messages each draw their own labels under distinct ids; an invalid
  Mermaid or Graphviz diagram shows the error and its source and leaves no element in the page; a wide
  diagram stays inside the reading width in all three width modes; Source (`aria-expanded`), zoom and
  reset work, a drag pans without selecting text and the message text stays selectable; a streaming fence
  shows no error or "Rendering…" while open, is code until it closes and then an SVG; a following
  transcript is at its end through the late render (read again two frames later, as painted); a reader
  who scrolled up is not moved when a scheme change renders the diagrams above again or a diagram
  message arrives below; node and text colours follow a dark and a light scheme; a reattach (snapshot read
  again) keeps every diagram with no re-render, and a project switch remount draws them all again at the
  end. Recorded run (2026-12-22): 22/22 pass (5 consecutive runs). On main before the fix the streaming
  fence showed 33 error or "Rendering…" states, the Graphviz error showed no source, a pan selected text,
  Source had no `aria-expanded`, and a scheme change moved a scrolled-up reader 732 px to the end. Mutation
  checks in the built app, one at a time: `Transcript` not passing `streaming` fails both streaming cases
  (29 error states); `DiagramFrame` resetting to "Rendering…" on every render fails the reader case
  (moved to the end) and, through it, the new-message case; resetting an error (but not a drawn
  diagram) still moved the reader 211 px. Not run with a real harness's output, on a remote project, or
  in the user's app.
- **Content-mode matrix** (`npm run verify:content-modes` /
  [scripts/screenshots/verify-content-modes.mjs](../scripts/screenshots/verify-content-modes.mjs)):
  builds and drives the real app via Playwright against rendered evidence for
  the full (class × mode) matrix — see ARCHITECTURE "Content Modes & Bounded
  Binary-Preview Reads"'s Regression Check for the harness's general shape.
  This harness is the one that extends to the JSON/YAML structural-folding
  surface (Content-body zoom-in/out/reset geometry plus in-preview fragment
  scroll/focus, folding-view dispatch, collapse/expand against the real DOM,
  multi-document stacking, anchor/alias badges, gutter alignment, and — since
  the per-read cap override landed — the real threshold-degrade contract: a
  file sized inside the raised read-cap band degrades to the plain
  highlighted view with no fold toggles and its real content visible, while a
  file sized genuinely above that cap still shows the too-large placeholder
  with no fold toggles offered); the script itself is the source of truth for
  its exact fixtures and assertions.
- **Cockpit mux interaction-regression gate** (`tests/e2e/mux-topology.spec.ts`):
  this is a serialized, packaged Electron Playwright suite run with an isolated
  user-data directory and hidden renderer. It is the acceptance gate for the
  mux terminal surface, not a smoke test. Each scenario must pass with the
  real daemon through the xterm control adapter before the mux topology package
  closes. WTerm renderer validation remains a separate renderer gate and must
  not mask mux model defects:
  - **MUX-E2E-01 Navigation and creation:** a focused pane accepts the
    advertised keyboard operations for horizontal/vertical split, new/close
    window, left/right/up/down pane traversal, previous/next window, and zoom;
    the packaged keyboard contract is exercised under both xterm and WTerm and
    moves
    focus to the selected destination.
  - **MUX-E2E-02 Input ownership:** input is delivered exactly once to the
    active pane, never a stale or hidden pane; explicit Broadcast is the sole
    exception and its window/session scope is visible in the UI.
  - **MUX-E2E-03 Layout and close:** horizontal and vertical split trees plus
    ratio changes survive selection; closing a pane/window normalizes active
    identity and cannot reuse a disposed pane's renderer or contents. The
    xterm path creates three windows and closes them in succession through the
    visible controls, verifying the daemon snapshot and visible terminal never
    resurrect a closed window. MUX-E2E-05 separately verifies the same xterm
    topology through reload and clean relaunch.
  - **MUX-E2E-04 Screen continuity:** first attach starts at the live tail and
    follows output. Visiting a different pane/window and returning preserves
    each terminal's live visible screen and deliberate scrollback position;
    no blank or stale screen is acceptable.
  - **MUX-E2E-05 Persistence:** renderer reload and clean app relaunch restore
    topology, active window/pane, zoom, split ratio, daemon scrollback, and
    visible live tail without duplicate panes or historical output replay.
- **Process-leak acceptance** (`npm run test:e2e:mux`): the Node supervisor
  gives each Playwright run its own process group, profile root, and tmux socket;
  after normal completion or runner failure it terminates remaining children,
  removes only that run's temporary root, kills only its tmux server, and asserts
  no app/mux process still references the run root. The deliberate
  `npm run test:e2e:mux:verify-cleanup` mode waits until the packaged app is
  live, sends SIGKILL to Playwright's whole process group, and passes only if
  the supervisor reaps the process group, scoped app/mux, and unique tmux
  server. `npm run test:e2e:mux:guardian` separately SIGKILLs the public
  supervisor while a packaged app, mux daemon, Playwright run, and isolated
  tmux server are live, then verifies all are gone. The isolated launcher has
  an equivalent cleanup regression at
  `node scripts/test-isolated-run-guardian.mjs`. The supervisor self-test
  separately exercises runner cleanup with a helper child without requiring a
  packaged app.
  - **MUX-E2E-06 Isolation and recovery:** topology, input, replies, geometry,
    close, and history remain scoped to their project even when same-key panes
    finish asynchronously in the background; a missing/failed terminal operation
    leaves an inspectable recovery state instead of a blank region. The packaged
    suite creates two live projects with the same key and verifies each daemon's
    independent output. Remote adapter tests normalize the same topology events,
    while live remote-host integration remains a separate transport gate.
  - **MUX-E2E-07 Session-owned window placement:** window IDs are identities,
    not order. Create windows whose IDs do not sort in creation order, select
    them in a different order, then validate that tabs and previous/next
    navigation use the logical session's durable placement relation. Closing the
    first, middle, or last placement removes only that entry and preserves the
    relative order, active-window fallback, each surviving window's selected
    pane, and every marker through reload, clean relaunch, daemon recovery, and
    handoff.

  Historical regressions covered by this gate include initial-scroll following,
  duplicate keystrokes after a split, left/up traversal failure, shortcuts
  swallowed by a terminal, window-return blanking, closed-pane content being
  shown in a new window, one-direction-only splits, and ambiguous mux action
  labels. Direct Kitty PNG/RGB/RGBA graphics has a separate packaged-WTerm
  acceptance path: it verifies the PTY/mux reply route plus deterministic overlay
  dimensions and pixels. Its live-daemon lifecycle scenario reloads and reconnects
  a graphics-bearing WTerm pane (including a PNG without an explicit grid span),
  asserts text then quiet graphics-seed ordering and retained pixels, and proves
  xterm receives no graphics seed. A newly launched
  daemon must deliberately omit graphics. No other interaction exception is allowed.

- **Terminal callback acceptance** (`npm run test:e2e:callback`;
  [tests/e2e/callback-open.spec.ts](../tests/e2e/callback-open.spec.ts) and
  [tests/e2e/callback-acceptance.spec.ts](../tests/e2e/callback-acceptance.spec.ts) with
  [tests/e2e/support/callbackRun.ts](../tests/e2e/support/callbackRun.ts)): serialized Playwright
  specs against the BUILT app. Each run owns an Electron profile, tmux socket and `TMUX_TMPDIR`, mux
  home and git projects under one short directory (the profile of the runs that exercise the `/tmp`
  socket fallback is a separate directory under the OS temp dir), is launched with the OUTER app's
  callback variables in its environment, and its teardown FAILS on any leftover process, socket, pane
  shell or directory.
  They type a real `"$COCKPIT_CLI" open …` into control-mode, session-per-tab and Cockpit mux panes
  (including a split and a new window) and assert that the tab opens in the pane's own project only
  and that the terminal keeps the keyboard; that panes made by the in-pane `cockpit-mux` commands lack
  the variables; the worktree, symlink, external-file, stale-socket and missing-socket cases; a
  relaunch with the tmux server and the mux daemon alive; and `deterministicSessionNames` (no
  injection, exit 3, two installs sharing one tmux session). Detail and the mutation checks:
  [docs/test/terminal-callback-socket.md](test/terminal-callback-socket.md).
- **Unified tabs live runs** (not a committed suite): the built app with a throwaway profile, a
  private tmux socket and mux home per run, on control-mode, session-per-tab and the mux, driven
  against a stub shell, a fake agent session host for both harnesses and a stub harness binary. The
  observed results per scenario, and the clauses not run, are in
  [docs/test/unified-tabs.md](test/unified-tabs.md).

### Cockpit mux state-space acceptance plan

The interaction-regression gate is generated from a bounded topology state
space, not from an unbounded hand-written list of terminal examples. The
generator must cover every valid combination of the following dimensions, with
the listed reductions only where states are observationally equivalent.

| Dimension                       | Values / equivalence classes                                                                                                         | Why it changes behavior                                                                                                                                                                                                |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Logical-session cardinality `S` | exactly one interactive logical session per project                                                                                  | Cockpit's project→interactive-session mapping is 1:1. The private Run TTY is transport-isolated and must never become a terminal window/session.                                                                       |
| Window cardinality `W`          | one, two, three windows in the selected logical session                                                                              | Covers root, adjacent, and non-adjacent window traversal plus successive destruction.                                                                                                                                  |
| Window placement `Q`            | creation order; non-creation active order; close first/middle/last; recovered order                                                  | Separates a window's opaque identity from its session-local position and catches lexical-ID sorting or placement resurrection.                                                                                         |
| Per-window pane tree `P`        | root; horizontal pair; vertical pair; horizontal-then-vertical; vertical-then-horizontal; three-leaf same-axis tree                  | These are the minimum non-isomorphic shapes for directional navigation, nesting, and resize ownership. Trees are capped at three leaves for exhaustive transition coverage; deeper trees use the same recursive rules. |
| Active leaf `A`                 | first, last, branch-adjacent, and every leaf with a valid directional neighbor                                                       | The active leaf determines which creation source, direction, and close survivor is legal.                                                                                                                              |
| Transition `O`                  | split right, split below, new window, left/right/up/down, previous/next window, close pane, close window, zoom/restore, resize ratio | These are the user-visible topology mutations and navigation operations.                                                                                                                                               |
| Trigger `G`                     | advertised keyboard shortcut                                                                                                         | The renderer-agnostic frontend command layer must produce the same daemon topology, visible selection, and input focus under xterm and WTerm.                                                                          |
| Lifecycle boundary `R`          | steady state; immediately after mutation; delayed/out-of-order inspection; renderer reload; clean app relaunch; final-empty reload   | This catches stale snapshot, terminal-registry, and persistence failures that a steady-state assertion cannot.                                                                                                         |

For a bounded topology `t = (S, W, Q, P, A)`, the required scenario family is:

```text
Scenario(t) = ValidTransitions(t, O) × {keyboard} × {xterm, WTerm} × R
```

`ValidTransitions` contains each directional edge that actually exists in `P`,
each valid source leaf for creation, and each legal non-final/final deletion.
Invalid combinations (for example `ArrowUp` from a horizontal-only tree or
closing a window that is no longer in the selected session) are not silently
omitted: they are negative cases that must leave topology and visible content
unchanged with an inspectable error. Pairwise coverage is required across all
remaining dimensions. In addition, the following higher-order paths are
mandatory because pairwise generation cannot expose their historical races:

1. Create three windows in a known placement order, select them in
   non-creation order, and close them in first/middle/last placement order.
   Verify that neither a closed window nor its panes return, that every survivor
   retains its relative order and saved active pane, and that no lexical ordering
   of window IDs replaces the stored placement after recovery.
2. Create both split directions in one window, traverse every directional edge,
   create a sibling window from each active-leaf class, then return through each
   window edge.
3. Start a create/split, a topology inspection, and a close in deliberately
   overlapping order; only the daemon-authoritative post-mutation topology may
   remain visible.
4. Exercise every topology shape through reload and clean relaunch, including
   the empty result after the final pane/window closes. The empty state is
   not remembered, and no shell is started by itself on the cockpit mux: after a
   reload or relaunch the expected result there is the empty start state, not
   a fresh terminal.
5. Repeat the preceding paths with a second live project using a same-named
   terminal key. Project boundaries, rather than multiple interactive sessions
   within one project, are the isolation boundary.

#### Bidirectional navigation and daemon-owned focus

For every valid pane-layout edge `(source, direction, target)`, run both
directions through both triggers: `source --direction--> target` and
`target --opposite(direction)--> source`. Each leg must assert the
daemon-reported `activePaneId`, the focused DOM textarea, and new marker output
typed with `page.keyboard` without clicking the destination first. This makes
left/up traversal as required as right/down traversal and proves focus moves
with navigation rather than only the daemon selection changing.

For every logical session with `W >= 2`, seed a distinct active pane and marker
in each window. For each adjacent pair in both directions, require:

```text
Window A / Pane A2 → Window B / Pane B2 → Window A / Pane A2
```

The return leg must restore `A2`'s marker and real input focus, not merely any
pane in Window A. Cover previous/next keyboard traversal, visible window tabs,
and the three-window wraparound in both directions. Repeat this matrix for two
live projects: focus state and markers from Project A must remain intact while
Project B is selected, and vice versa.

The mux daemon is the focus and placement authority: `activeWindowId` and the
ordered window-placement relation are per project's interactive logical session,
while `activePaneId` is per window. The renderer may restore browser focus only
from that snapshot. Reload, clean relaunch, daemon recovery, and handoff must
reproduce the same `(project, ordered windows, active window, active pane per
window)` map before the next keyboard event is accepted. A private Run TTY must
not replace that selection.

#### Marker oracle for every created terminal panel

Every root session, split pane, and new window must receive a unique,
deterministic marker after it becomes focused. The Playwright fixture derives:

```text
mux:<project-id>:<logical-session-id>:<window-id>:<pane-id>:<creation-generation>
```

It must type a composed `printf`/`echo` command through the real terminal input
and wait for the exact marker in that pane's rendered xterm DOM. The marker is
the visible identity oracle; daemon IDs alone are insufficient.

After every `O × G × R` transition, assert all of the following:

1. The daemon snapshot contains exactly the expected session/window/pane IDs
   and no retired identity.
2. The visible window wrapper contains exactly the expected pane keys; hidden
   wrappers do not steal focus or present active input.
3. The expected pane's textarea is focused after keyboard navigation; use
   `page.keyboard` to type a new marker without clicking it first, then require
   that marker only in the selected pane.
4. Every surviving pane still renders its own original marker and must not
   render any retired pane's marker. A recreated pane gets a new generation,
   never a reused marker.
5. Reload/relaunch preserves every survivor's marker, selected identity, and
   deliberate viewport state. After a final-empty reload the empty start state shows
   (no shell is started by itself on the cockpit mux); the result contains no failed-to-start
   placeholder.

The implementation should expose the state-space generator's seed, selected
dimension tuple, and marker map in Playwright failure output. A failing tuple
is then reproducible as a compact scenario definition rather than a fragile
recording of clicks.

## Test Data

- A fixture git repo with mixed change types and a Markdown file containing a
  Mermaid block; a fixture `.beads` graph (SQLite and/or `issues.jsonl`); a
  throwaway SSH target (loopback/container) for the deferred remote suite.

## Mocking

- A fake `WorkspaceProvider` backs renderer/panel/primitive tests.
- The helper RPC codec is tested over an in-memory duplex stream rather than a
  mocked SSH server; when the live remote suite is enabled it uses real ssh2
  against loopback (no mocked SSH) and real node-pty in local integration.

## Coverage Goals

- The provider contract surface, `SessionManager`, and the helper protocol
  codec are unit-covered.
- `LocalProvider` integration against a temp git repo passes wherever the
  native ABI matches.
- One green remote reconnect integration test is the resilience gate once the
  deferred live remote suite is enabled.

### Known Constraint: better-sqlite3 ABI

`better-sqlite3` is a native module compiled for Electron's ABI in this repo
(via electron-rebuild). It cannot load under the plain-Node vitest runner, so
DB-touching suites (`store/projects.test.ts`, `store/notes.test.ts`) guard with
a `dbUsable()` check and `describe.skip` when the binding fails to load. They
run only where the ABI matches — a CI Node build of the binding or an
Electron-context test runner. node-pty has the same constraint in
`LocalProvider` integration and is skipped when its native binding is
unavailable. Go helper tests (`protocol_test.go`, `commands_test.go`,
`watch_test.go`) run under `go test` independently of the Node/Electron runner.

### Known Verification Gaps: Terminal Callback Socket

These parts of the terminal callback socket are NOT verified; the full list is in
[docs/test/terminal-callback-socket.md](test/terminal-callback-socket.md).

- **No live remote host has been run (scenario 18: not executed).** The ssh hop, provisioning of the helper build, a reconnect
  or half-open ssh drop during a request, remote tmux and mux panes receiving the variables, and
  remote `set-environment` over a real control channel are covered only with fakes and in-process
  tests. The live-remote acceptance scenario remains open.
- **The first pane of a brand-new remote control-mode session** lacks the variables (the accepted
  default); its behavior on a real host is unrecorded.
- **Linux:** the helper's `SO_PEERCRED` check is compiled for linux/amd64 and linux/arm64 and has
  Linux-only tests, but they have not run on a Linux kernel; everything was exercised on macOS.
- **A packaged, notarized app:** a real `electron-builder` package, its notarization and the packaged
  app launching the CLI from `Contents/Resources` have not been run (the signer was run on a
  synthetic bundle only). An Intel Mac has no local CLI.
- **The old-tmux floor:** the oldest supported tmux is not recorded and a genuinely old tmux has not
  been run; the indexed-`update-environment` failure diagnostic is exercised with a fake runner and
  an emulating wrapper.
- **Leftover fallback sockets are not swept after a crash** (requirement 5 of the callback
  requirements): the app does not remove a crashed profile's socket file (a restarted app replaces its
  own project's file; others stay), and only the live harness cleans up its own run's files.
- **Old remote helper builds are not pruned** (about 4 MB per os/arch per source change), by design.

### Known Verification Gaps: Shared SSH Connection per Host

- **No real host has been used.** The channel budget (8), the assumed server limit
  (OpenSSH `MaxSessions` 10), the refusal mapping (ssh2's "Channel open failure"
  with a reason code), the keepalive values (15 s x 3) and the 10 s linger are
  constants verified only against fakes and the stubbed ssh2 client. The live check
  with several projects on one host (connection count, a forced link drop, a large
  paste and a large download while typing) is not executed.
- **Which reason code OpenSSH sends when `MaxSessions` is reached** is not
  measured; the pool treats reasons 1 (administratively prohibited), 2 (connect
  failed, what OpenSSH's `session.c` sends for a session channel it cannot
  create) and 4 (resource shortage) as capacity refusals and fails every other
  refusal. If a server sends another code, a full connection fails opens instead
  of overflowing.
- **Liveness timeouts are unmeasured.** The 20 s channel-open timeout, the 5 s
  probe timeout and the 5 s freshness window are constants checked only against
  fakes. A slow but live server (a loaded host answering a channel open in more
  than 20 s) would have its connection retired and its projects disconnected. A
  probe that times out on a busy but live link costs one extra connection for the
  project connecting, never a disconnect.
- **A graceful server close that closes channels before the connection** is
  expected to leave a project's machine `failed` after the reattach backoff
  rather than `disconnected`; not tested.
- **The host mux bridge has not met a real daemon or host.** The shared bridge,
  per-project demultiplexing, the steal-then-reattach path and the one reattach
  cycle per host are verified against a fake daemon with real framing only; the
  real daemon's handling of several projects' requests on one client connection
  (`session.attach` ownership per connection, the detach of every session of a
  closed connection) was read in `cockpit-mux/daemon/server.go`, not run. The
  restore listing's wiring is tested through `sharedRestoreSessions`, the function
  `agent/index.ts` calls; the module-level construction in `agent/index.ts` itself
  (its `remoteProvider` scope lookup) is not.

### Known Verification Gaps: Unified Tabs

These parts of the unified terminal and agent tabs are NOT verified; each gap, its risk and what
was verified instead are in [docs/test/unified-tabs.md](test/unified-tabs.md) ("Verification
gaps").

- **No real harness has been run.** Every agent scenario used a fake session host or a stub harness;
  pressing Start with a real Claude or Codex, a harness's own configuration on first run, and a real
  turn's close confirmation are unexecuted (UT5, UT6). Risk: a real harness may write its own config
  or resume differently from the stub.
- **The OS notification** was exercised only through a mock seam, and the jump chord only on macOS
  (UT7). Risk: a platform notification or chord may behave differently.
- **Mouse selection on session-per-tab on macOS** cannot reach "Ask an agent": with tmux mouse
  reporting on, xterm makes no selection (UT9). Risk: a mouse-only user there has no path; the chord
  works on an existing selection.
- **Two views with a real harness, a real daemon restart and a remote project** are unexecuted (UT10).
- **Hidden-body edge cases:** a control-channel reattach while an agent tab shows (remote-only path),
  a group where the terminal is not the first tab, and a real size-changing resize on session-per-tab
  and the mux (UT13). Risk: a hidden body could push a size or refresh in a path not observed.
- **Remote disconnect** clearing and restoring agent tabs, and re-acquiring remote terminals, are
  unexecuted (UT17).
- **A hand-off into an unmounted composer** is unit-tested only (UT18).
- **Sessions in a symlinked directory:** a session now runs in the resolved real path, and resuming a
  session created under a symlinked path was not verified live.
- **No Linux or Windows run.**

### Known Verification Gaps: Attention Inbox

- **No run in the built app.** The inbox was verified by unit and component tests and by
  screenshots of the built renderer in plain Chromium with a stubbed bridge; the app with real
  sessions, a real window-focus change and a real project switch from a row was not run. Risk: an
  ordering between the held tab select, the project switch and the request card's mount not seen
  in jsdom.
- **No real harness and no remote host.** A real approval, question, finished turn, crash and
  failed restart were not produced; the transitions come from the feed's documented states. A
  remote project's coverage line and Connect were not exercised against a host.
- **Window focus** is read from Electron's `BrowserWindow`; it was not exercised outside tests.

### Known Verification Gaps: Hosts

- **No run in the built app and no real host.** The dialog and chips were verified by component
  tests in jsdom; Connect and Disconnect ran over real providers with a fake SSH wire only. Risk: a
  real connect's timing (a slow helper upload, a host-key prompt) shows states the tests did not.
- **An older build on the new profile** was verified by running the older migration list against
  a database the new one migrated, not by launching an older app build.
- **Editing a host's address and Add host** ran over real providers with a fake wire and in jsdom
  only; "Test connection" is not built.
- **An `~/.ssh/config` change** that resolves an alias to another account or machine makes a new
  host on the next list; the old row stays and keeps its name. Not tested beyond the derivation.

### Known Verification Gaps: Host and Project Model Persisted Data

- **No real profile and no launched app.** T14 and T15 ran on synthetic fixtures; the Retry and
  Quit dialog was exercised through its function, not in a running app. The verification on a
  copy of a user's profile (`verify-copy`) is not built.
- **Older builds ran as their store code under vitest**, not as launched apps: their renderer
  and `localStorage` handling were not exercised (`localStorage` is checked only as a JSON export).
- **The store suites skip** when `better-sqlite3` is built for Electron's ABI (see "Known
  Constraint: better-sqlite3 ABI"); `npm run test:compat` refuses to run instead.
- **Golden strings for renderer-side keys** (layout, tab order, tab names, focus) are not pinned.

### Known Verification Gaps: Panels by Location

- **No launched app for location tabs and no remote host.** Following, pinning, the chip and the
  announcer ran in jsdom and main unit tests only; the borrowed SFTP for remote binary preview and
  Download by location is tested against fakes of the provider and the SFTP stream, never a host.
  `npm run verify:content-modes` (84/84 local on 2026-12-22, remote skipped) covers home tabs only.
- **The announcer's audibility.** jsdom shows the live region stays in the document when its
  owning chip's panel is detached; that a screen reader reads it in a hidden-tab layout is not
  verified.
- **Render-level A to B to A covers Changes, Workgraph and Explorer**
  (`panelsByLocation.render.test.tsx`); Task Detail reads the same navigation value
  (`useActiveProjectId`) and is held by the navigation store's tests and review. Reading the project
  from `projectsStore.activeId` instead is not caught by any test (in jsdom both stores update in
  one batch).
- **A held non-home location has no git-state or beads watch**; a commit or `br` write there is
  seen only when the location is read again.

### Known Verification Gaps: Moving Windows Between Projects

- **No live daemon from the app's main process, no real host, no launched app.** The daemon's
  `window.move` ran in its own Go tests (a real catalog, a real server with two connections, a live
  handoff, a daemon death, a restart); main's side ran over fakes of the daemon (`muxTerminal.move.test.ts`) and
  of the providers (`moveWindow.test.ts`, `projectLifecycle.test.ts`). The live local-mux suites
  (`providers/local/mux*.test.ts`) need `cockpit-mux/dist`, which was not built (the libghostty
  provisioning needs another Zig), so no move crossed a real socket from main. The wiring's decisions
  are extracted and tested (`moveWiringCore.test.ts`, the IPC queue in `moveIpc.test.ts`); the glue in
  `windows/moveWiring.ts` that passes the real stores and providers to them has no test of its own.
- **An older daemon refusing a version-7 handoff is simulated, not run.** The older adopter is stood in
  for by lowering the newest version this binary adopts (`newestAcceptedHandoffVersion`) around the
  receiver's checks (`validate`, `VerifyHandoffManifest`); no older binary was built, and the app-side
  consequence (an older build's connect failing on "mux handoff rejected") was read from the launchers,
  not run. The NACK path itself is the existing cmd test
  (`TestVerifyHandoffChildNacksIncompatibleEngineBeforeOldDaemonReleasesDescriptors`).
- **`TestPersistentOperationsRecoversCommittedTailAfterDaemonSIGKILL` is flaky** ("daemon-death writer
  exited without SIGKILL"), also at the base commit before this work; not caused by it.
- **Renderer verified in jsdom only**: the tab menu, the dialogs, Go to and the drag ran
  against fakes of main's bridge; no run in the built app, so the HTML5 drag between the strip and a
  project tab (jsdom has no real drag events), the focus after a jump in Chromium, and the journey
  "Reorganise my projects" end to end are not verified. The delete dialog's window count is the
  renderer's (agent records, the home mux topology when loaded, recorded windows on other hosts);
  main counts what it acts on.

### Known Verification Gaps: Windows on Other Hosts

- **No real host and no real provider.** The attachments, records and routing ran over fake
  providers (`FakeProvider`) and fakes of the hosts store; a main integration test over
  real providers with the fake wire for a three-host project is not written. T28 (a real host,
  several projects, a forced link drop) is still not executed and stays the user's to run.
- **Renderer verified in jsdom only.** The strip tabs, bodies, New window dialog, host chips and
  offline card ran against fakes of main's bridge; no Playwright run was made, so the journeys "One
  piece of work across two hosts" and "A host goes down while I work" are not verified end to end.
  Not built: the dialog's directory tree and recent directories, the project tab's `! host` badge
  and aggregate status, panels following a window on another host, and the host model's first-run
  screen after the upgrade (the welcome for a profile with no projects is built; its gaps are under
  "Top Bar and First Run"). The
  attention jump and Logs "Go to" still switch with the blocking `projects:activate`.

### Known Verification Gaps: Top Bar and First Run

- **No run in the built Electron app.** The bar, menu, problems indicator and welcome were
  verified in jsdom and by screenshots of the built renderer in plain Chromium with a stubbed
  bridge. Not seen: the real traffic lights against the bar on macOS, the Window Controls Overlay
  padding on Windows, the native frame on Linux, dragging the window by the bar, and macOS full
  screen (the 80 px reserve stays).
- **The setup check in a packaged app** launched from the Dock (the bootstrapped PATH) was not run;
  the PATH walk is tested over temporary directories.

### Known Verification Gaps: All Projects Area

- **Built app, isolated profile.** Run with Playwright on temporary profiles and tmux sockets.
  First run, no terminal: hidden on first launch with no second dock, shown at 340px holding
  Attention, the project area narrowing and widening in one step on show and hide (no animation),
  the chord moving the keyboard in, the value restored after a restart. Second run, two local
  projects each with a working terminal, on **control mode** and on **session-per-tab**: with the
  keyboard in the area, Cmd+2 and a click on a project tab switch project and the keyboard stays
  in the area (with the guard disabled the same run fails both checks); with the keyboard in the
  project a switch lands it in the new project's terminal; Ctrl+` from the area reaches the
  terminal; a project tab still drags to reorder with the keyboard in the area. Re-run on both
  backends with the final build after the second review (all 14 checks passed on each), and the
  counter-check re-run on both with the guard forced to allow focus (only the Cmd+2 and tab-click
  checks failed, on each). Output and screenshots are kept untracked under the worktree's `tmp/`
  (`live-evidence/<backend>-guarded.log`, `live-evidence/<backend>-guard-disabled.log`,
  `global-area-shots/switch-<backend>[-guard-disabled].png`).
- **Known focus gaps, not fixed.** The focus registry's one pending slot (`panelFocus.ts`) can
  fire a terminal's focus override from the area when a terminal target was pending as the
  keyboard moved in (tight timing; no test, not seen live). A switch chosen from the "N more"
  overflow menu returns the keyboard to the menu's button, not to the area.
- **Cockpit mux not run live.** Its artifacts could not be built in the worktree (the pinned
  terminal library needs Zig 0.16; the host has 0.17), so the mux backend's switch focus is
  verified only by `terminalAreaFocus.test.tsx`.
- **Not run:** an agent tab on screen during a live switch (no harness was started), "one size
  report per terminal for a show or hide" counted against a live terminal, the Bottom and Left
  sides (stored, not offered), Windows and Linux chrome, a real drag across the two
  docks with a pointer, a real approval answered from the docked list, a remote project, and an
  older build on a profile holding the value.
- **Hosts panel not run in the built app.** It is covered by component tests only: no live host
  was connected, reconnected or disconnected from the panel, and its narrow layout at 280px was
  not looked at.

### Known Verification Gaps: Mux Agent Panes

These parts of agent panes in the Cockpit mux topology are verified only below the built app, or not at
all; detail in [docs/test/mux-agent-panes.md](test/mux-agent-panes.md) ("Verification gaps").

- **Remote** mux hosts: agent panes are not placed there (out of scope) and nothing remote was run.
- **A session that refuses to stop**, and **another profile's pane beside a live session of that
  profile**, are covered only by main-process tests against a fake broker (MAP16 live run partial).
- **An older daemon binary** was not run against a home holding an agent pane; the schema gate is tested
  with a catalog handle capped at the previous schema (MAP13).
- **The explicit-shutdown latch** (MAP19) is tested over a fake daemon, for the remote provider with a stand-in
  launcher and no SSH host; no built-app run followed it, and no remote host was used.

### Known Verification Gaps: Subagents Area

These parts of the Subagents area are NOT verified; detail in
[docs/design/ui-subagents-area.md](design/ui-subagents-area.md) ("Verification").

- **No run in the built app.** The rail and sheet layout, the width thresholds and the sheet's
  minimum height depend on container queries and layout, which jsdom does not apply. Risk: a
  misplaced or mis-sized area at some pane width.
- **No real background subagent.** The Claude mapping follows the SDK's message types and the stored
  form of a task's end notice, and the Codex mapping follows the app-server's generated types; no
  live run was made, since it costs harness quota. Risk: a background subagent that never leaves
  running, or one resumed from history shown interrupted, if a real report differs from the types.
- **No real reattach true-up.** That a Claude CLI sends its set of live tasks right after a repeated
  `initialize`, that a subagent's task id is its launch result's `agentId`, and the `agentId: <id>` line of a
  stored launch notice come from the SDK's types and documentation only. Risk: a CLI that sends no set shows
  running subagents interrupted after 3 seconds, as before the true-up; one whose task id differs shows the
  subagent twice (the replayed row interrupted, an added row running).
- **Reduced motion** is unexercised, and Copy result ran only against a stand-in clipboard.

### Known Verification Gaps: Rewind

- **No real model turn.** Claude's checkpoints and rewind were probed with a local fake Messages API (Claude Code
  2.1.335) and Codex's revert with interrupted turns on a closed local port (codex 0.178); no file edit made by a
  real model was restored, and no completed Codex turn was reverted.
- **Not in the running app.** The pane, main's dialog and the transcript afterwards are tested in jsdom and with a
  mocked dialog only.
- **Remote.** A remote Claude session's files are checked lexically only (no link check on the host), and no rewind
  ran over a real helper on another host.
- **A Codex fork's turn ids** were not probed: whether `thread/revert` on a fork accepts the turn ids its own
  `thread/items/list` reports is assumed.
- **Background work.** A Claude background agent or workflow, or a turn a Codex goal starts itself, can run during a
  rewind (the session's own turn state is idle); no test covers it, and the dialog does not say what runs.
- **Claude's file history.** Where its backups live is read from the binary, not probed; how long they are kept was
  not checked. A user's own `fileCheckpointingEnabled: false` not applying was probed with the forced variable and no
  model call only.

### Known Verification Gaps: Antigravity Helper

The helper's `agy` harness and its ACP proxy are tested only against a fake agy (the test binary
speaking the recorded wire shapes); see "Integration Scope".

- **No real agy.** No `agy acp` process ran under the helper, so the proxy's rules hold for the
  shapes agy 1.6.1 was recorded sending, not for a later version. Risk: a request kind or answer
  shape the proxy does not know is refused, or a turn end it does not see.
- **An oversized line whose id is neither first nor last.** A line over the 16 MiB frame limit is
  settled (an answer ends its request, a request of agy's is declined) only when its id is in the
  line's first 64 KiB or is its last member, as agy writes every recorded line. Risk: a turn shown
  running after it ended, until the stop or the open-prompt bound.
- **`config_option_update` is read in the ACP schema's shape** (`configOptions`, the whole list);
  the probes recorded that agy sends one on a mode change, not its payload. The helper also takes the whole
  list from a `session/set_config_option` answer and keeps the config's mode equal to the mode it
  tracks. Risk: the state line's `configOptions` stays at the last value it read, so a view attaching
  later shows an older model or thinking level until agy reports again.
- **A real agy line with a top-level key outside JSON-RPC's** would be refused (an error frame in
  its place); none of agy 1.6.1's recorded lines has one, but a later version could add one. Risk:
  a turn's updates or its end not seen.
- **Prompt content and a view's answers are checked only for exact keys**, not for which content
  blocks or option ids they hold: a compromised view can still hand agy any `resource_link` URI or
  content `_meta`. The adapter is the only check.
- **No remote host.** The helper ran only on the local machine; the login-shell lookup of `agy`
  ran with a fake `agy` script on a test `PATH`. A long hold (the 24-hour open-prompt bound) ran
  only with shortened test bounds.
- **No real agy in the app.** Main starts agy through the helper (`BrokerAgentManager`), and the shared argv
  fixture (`src/shared/agent/fixtures/agy-broker-argv.json`) is checked by both sides (`agyBrokerArgv.test.ts`, the
  Go tests); every app-side run used a stand-in `agy` (`agyManager.test.ts`), never the installed one.

### Quality Gates

- `npm run typecheck` (project references for main + renderer).
- `npm run lint` (ESLint flat config + TS + React + hooks).
- `npm run test` (vitest; remote-helper excluded — covered by `go test`).
- `go test ./...` in `remote-helper/`.
- `npm run build` produces a runnable Electron artifact.
- `npm run test:e2e:callback` (builds, then drives the built app: the terminal
  callback acceptance suite).
- `npm run test:compat` (an older build's store code on a profile this build
  migrated; needs `better-sqlite3` built for the running Node).

## Acceptance Tests

These map 1:1 to the Requirements acceptance criteria:

- Add a local and a remote project, switch between them, each shows its own
  terminal/beads/changeset (FR-1, FR-2, FR-6, FR-7).
- Kill the SSH link mid-agent-run and reconnect to the same tmux session with
  the agent running and scrollback preserved (FR-4, FR-5, NFR-4).
- Edit a file via the terminal; the active project's changes list + content
  viewer update and an inactive project's views do not (FR-3, FR-8, NFR-5).
- On a remote project: a `br` flush, a commit, and a branch switch each
  auto-refresh the Changes panel and the workgraph panel without a manual
  refresh (FR-8 remote transport parity — the remote auto-refresh regression).
- The Changes list hides `.beads` entries by default; enabling "show all
  changes" reveals them and toggling updates live (FR-8 surface policy).
- The remote helper uploads and launches automatically on first connect with no
  host-side install beyond tmux (NFR-3).
- Set a project run command, press Run, and see it execute in the Run-panel tty
  (`agent-cockpit-run-<projectId>`); Stop interrupts it; the command persists
  across restart (FR-11). Currently a manual smoke pending the E2E harness.
- Renderer surfaces are styled through shared roles/components, not per-element
  inline styles.
- From a pane on each local backend, `"$COCKPIT_CLI" open ./README.md` opens or
  activates the file's tab in the pane's own project with the terminal keeping the
  keyboard, and two projects never cross; with the project disconnected, never
  activated, or a stale or missing socket, the CLI exits non-zero within 5 s and the
  UI does not change; after an app restart a re-activated project's pane still works
  (FR-15, NFR-7; `npm run test:e2e:callback`; the remote variant is a known gap).
- In an unapproved directory, a `+` Claude or Codex tab shows the consent disclosure with no host
  or process started until Start; the next launch there is immediate; Settings revokes it; terminal,
  Claude and Codex tabs dragged into an interleaved order keep it across a project switch and an app
  restart (FR-16, NFR-8; UT2, UT4, UT5 — live on stubs; the real-harness Start is a known gap).
- A pending agent approval in a background tab shows its mark and the status-bar count, and the jump
  chord selects it without changing any other dock group; "Type in terminal tab" leaves the command
  at the prompt unexecuted and a multi-line command is refused (FR-16, NFR-8; UT7, UT8, UT18 — live on
  stubs; the OS notification is a known gap).
- With approvals pending in two projects the Attention button counts both and each project tab its
  own; answering one removes its row and a need offers no Dismiss; a turn finishing in a background
  window adds one Finished row that a visit clears, and none for the window on screen; a disconnected
  project with agent windows is named with Connect; activating a row of the other project switches
  to it and focuses the request card without activating another dock panel (FR-18; T21 to T24, T27 —
  unit and component tests; a built-app run is a known gap).
- On the Cockpit mux, a window holding an agent pane beside a terminal pane survives a daemon SIGKILL
  and relaunch with the same layout, keys and agent tab names and order, and reconciling again adds no
  pane (FR-17; MAP3, MAP4, MAP8, MAP10, MAP15 — live on an isolated profile); quitting the app leaves
  the daemon running, after an explicit shutdown that stopped it no daemon starts again until the project
  reconnects, and a shutdown that stopped nothing blocks nothing (FR-17; MAP19 — tests over a fake daemon
  only).
- With two projects on one host and one on another, the Hosts dialog lists two remote hosts with
  their projects; Connect connects both projects of the first over one connection without changing
  the active project; Disconnect asks first and leaves both disconnected; a rename shows on every
  chip and never changes agent consent; an older build's migrations keep working on the profile
  (FR-19; T26 — unit, component and fake-wire integration tests; a built-app run is a known gap).

- On a profile with no saved area value the window looks as before with the area hidden; the
  toggle shows it at 340px holding Attention and the project area narrows once; with the keyboard
  in the docked list a project switch (chord or tab click) keeps it there, with a terminal or
  agent pane on screen in either project, while the rows keep their order and the "here" tags
  move; activating a row switches to its project and the target takes the keyboard;
  Cmd/Ctrl+Shift+G hides it and gives the keyboard back; a project layout holding the Attention
  panel still shows it; after a restart the area is as it was left and no project layout or
  settings key changed (FR-20 — component tests with real Dockview instances and the real
  terminal and agent panels on every backend; built-app runs on isolated profiles: the switch
  with working terminals on control mode and session-per-tab, not on Cockpit mux and not with an
  agent tab).

- With "Follow the active window" chosen, showing an agent tab in another directory moves Changes,
  Explorer and Workgraph there together and a terminal tab brings them back; a pin keeps them across
  window and project switches; A to B to A never renders one location's data in the other's panels
  (FR-21; T10, T11 — renderer tests over the real stores; no built-app run).
- Under Cockpit mux a terminal window on a second host opens as its own tab with the host chip, its
  host going down shows the offline card for that tab only while the home's tabs keep working, and
  under tmux the same request is refused with the reason before anything connects (FR-22; T8 in
  part, T18 — main tests over fake providers and renderer tests; no real second host, no built-app
  run).
- An agent tab moved by its menu or by a drag onto another project's tab appears in that project with
  its session running and nothing written on the host; a mux terminal window moves within its
  daemon; a tmux tab offers no move; deleting a project asks what to do with its windows and does it
  (FR-23; T16 to T18 — main tests over fakes and the real store, the daemon's Go tests, renderer
  tests in jsdom; no built-app run, no real drag).
- In an agent tab a model, effort or permission pick changes the running session and writes nothing
  to the harness's configuration; messages queued during a turn can be edited or cancelled and go as
  one message at its end, a `/` or `!` message alone (FR-24 — the agent-pane control entries under
  Unit Scope: `agentPanes.test.tsx` and the per-harness adapter tests, `sessionQueueBatch.test.ts`;
  harness behaviour probed without quota as recorded in agent-pane-controls.md; no built-app run
  against a real harness).
- With project A active, every read, Download, terminal and tmux request that names no project is
  refused by main and never reaches A; a tmux command marked on-screen runs against A (NFR-9; T20 —
  main tests over the real IPC registration and a static check).

### Host and Project Model Scenarios

The host and project model is tested by these scenarios; the bullets above cite them by number.
"Unit" means main or renderer tests over fakes; no scenario was run against a real remote host or
in a launched app unless the row says so.

| # | Scenario | State |
| --- | --- | --- |
| T1 | Several projects on one host connect: one SSH handshake, one authentication, one helper launch and one dev-environment ensure for the host | pass (fake pooled connections, stubbed ssh2; `hostConnection.test.ts`) |
| T2 | More long-lived channels than the budget: a second connection opens, no open fails | pass (fakes) |
| T3 | The server refuses a channel open: the connection is capped, the open is retried on a new connection | pass (fakes) |
| T4 | One project disconnects: only its channels close; the other project's terminal, watch and helper keep working | pass (fakes) |
| T5 | A channel-level drop: a control channel or mux bridge reopened on a new pooled connection raises a fresh epoch; a shared drop is reported per project | pass (fakes) |
| T6 | The transport conformance suite passes against the shared transport | pass |
| T7 | Switching between projects on connected hosts issues no connect, disconnect, watch start or watch stop | not executed as a scenario (`nav:set` answering before any connect is unit-tested) |
| T8 | Host down with a project spanning hosts: its windows show offline, the others accept input | partial (renderer offline card and main attachment tests; no three-host integration test) |
| T9 | Host reconnects: mux windows reattach, remembered agent sessions restore, tabs keep their slots | not executed as a scenario (restore and reattach are unit-tested per project) |
| T10 | A to B to A across locations never renders the other location's Changes, Workgraph or Explorer data | pass (renderer, real stores) |
| T11 | A pinned project: selecting windows elsewhere does not change panel data; unpin follows at once | pass (renderer unit) |
| T12 | Two projects on one location: one watch; closing one keeps it; closing both stops it | pass (main unit) |
| T13 | An external worktree selected: one extra watch per location; switching away removes it | pass (main unit) |
| T14 | Migration of a fixture profile keeps every project, order, note, consent entry and agent tab; old tables and files byte-identical | pass (synthetic fixtures) |
| T15 | Older builds open the migrated fixture and list their projects and agent tabs as before | pass (`npm run test:compat`, store code of four older builds) |
| T16 | Move an agent window to another project: the tab moves, the session keeps running, nothing is written on the host | pass (main and renderer unit) |
| T17 | Move a mux terminal window: re-homed in the daemon; refused on an older daemon | pass (daemon Go tests; main over a fake daemon) |
| T18 | A tmux terminal window offers no move; a second tmux host in one project is refused | pass (main and renderer unit) |
| T19 | A call naming a window or location of another host, or an unknown one, is refused in main | pass (main unit) |
| T20 | No read resolves through the ambient active project | pass (static check and main tests; see "Explicit addressing") |
| T21 | The inbox lists needs across projects with correct counts; answering clears a row; a need cannot be dismissed | pass (unit and component) |
| T22 | A turn finishing in a background window records one event; visiting clears it; the visible focused window records none | pass (main unit) |
| T23 | A host that is not connected is named in the inbox as not covered | pass (renderer) |
| T24 | A jump from the inbox selects the project and window and focuses the request without activating another dock panel | pass (renderer, real Dockview) |
| T25 | A backend switch on a host asks once, names every affected project, and declining kills nothing | not executed as a scenario (the per-host confirm is tested for one project) |
| T26 | An approval recorded under one host address is not an approval under another address, host or harness | pass (main integration over real providers, fake wire) |
| T27 | Each new chord works from a terminal, an agent body and a panel, and not in a text input or with a dialog open | pass (renderer) |
| T28 | Live check on a real remote host with several projects: connection count, a forced link drop, a large paste, a large download while typing | not executed (manual, isolated run; left to the user) |

## Linked Documents

- [docs/REQUIREMENTS.md](REQUIREMENTS.md) — acceptance criteria the tests map
  to.
- [docs/DESIGN.md](DESIGN.md) — the components under test.
- [docs/ARCHITECTURE.md](ARCHITECTURE.md) — boundaries the security checks
  enforce.
- [docs/test/terminal-callback-socket.md](test/terminal-callback-socket.md) — terminal
  callback socket scenarios, evidence and verification gaps.
- [docs/test/unified-tabs.md](test/unified-tabs.md) — unified terminal and agent tabs scenarios
  (UT1 to UT19), evidence and verification gaps.
- [docs/test/mux-agent-panes.md](test/mux-agent-panes.md) — agent panes in the Cockpit mux topology
  scenarios (MAP1 to MAP19), evidence and verification gaps.
