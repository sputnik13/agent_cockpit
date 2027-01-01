<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=test_plan -->

# Test Plan

## Strategy

Unit-first for transport-agnostic logic (the provider contract, patch/hunk
mapping, the helper protocol codec, the session state machine), integration
tests for the `LocalProvider` against a temp git repo, Go tests for the remote
helper, and jsdom render tests for renderer panels and primitives. Live remote
integration (real ssh2 against a loopback host, helper upload, mux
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
  prior profile and asserts Cockpit mux is in force while the saved renderer, font
  size, config bytes, and profile marker remain unchanged (nothing written at load); the Electron-ABI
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
- Real local mux integration uses a private `COCKPIT_MUX_HOME` per test and stops
  only the daemon it started; it never connects to the developer's default mux home.
  The live-daemon cases of `mux.test.ts` and `mux.injection.test.ts` skip, saying so,
  when `cockpit-mux/dist` holds no artifact manifest.
- No test, script or app run starts, queries or stops a process of the removed
  terminal multiplexer: the leftover
  gate ([src/shared/leftoverGate.static.test.ts](../src/shared/leftoverGate.static.test.ts))
  fails on any occurrence of the removed multiplexer's names, or of its two backend
  values, in `electron`, `src`, `scripts`, `tests`, `remote-helper`, `cockpit-mux`,
  `bin` and the root config files, outside the approved files, each with its
  approved line count. Comments count. The approved files are environment scrubs
  (the agent host's `scrubHostEnv` in `electron/main/agent/hostEnv.ts`, the compat
  harness, the agy test tooling's refuse-list and the screenshot driver drop, blank
  or refuse the removed multiplexer's two pane variables, so nothing they start believes it runs
  inside the terminal the app or the script was started from) and the persisted
  values of older builds that the compatibility and normalizer tests feed.
- **Agent harness feature matrix** ([agent-harness-inventory.md](design/agent-harness-inventory.md) "At a glance",
  "Keeping this current"): [electron/main/agent/harnessInventory.static.test.ts](../electron/main/agent/harnessInventory.static.test.ts)
  reads the document and fails when, under "### Matrix", a `|` block is not a well-formed table (a stray row after a
  blank line, no delimiter row); a matrix table's columns are not exactly Capability, Claude, Codex, Pi, agy, Notes; the
  tables and their capability names, in order, differ from the pinned list (9 tables, 71 rows: a deleted or split table,
  an added, dropped, renamed or moved row); a row has no capability name, a duplicate name or a missing cell; a cell is
  not a status and a mark of the closed sets, or those sets differ from the section's own vocabulary tables; a
  `decided-against` row links no rationale; a link to an anchor of the document in the section resolves to no heading;
  the "Version floors" or the "Version basis" table does not name all four of `CLAUDE_MIN_VERSION`,
  `CODEX_MIN_VERSION`, `PI_MIN_VERSION`, `AGY_MIN_VERSION`; or a row naming one states another value than the code.
  Each rule also runs against a broken copy of the document in the test itself. Mutation-verified: each of 38
  mutations (21 of the document, among them a renamed header, a dropped column, a blank line splitting a table, a stray
  row, a junk short row, a duplicate name, a deleted table and a deleted Version basis row; 4 of the constants; 13 of
  the test's checks), one at a time, failed it. Not checked: whether a cell is still true of the code, the marks, the
  per-harness rows, the comparison and the gaps list (the document's rule and its review).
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
  disabled, negatives/non-numbers → default, upper bound). Over a real
  `SessionManager`, an attachment of a project navigated to again, or active
  until a minute ago, survives a sweep a minute later, and both still age out
  once idle past the threshold after leaving.
- **Remote transport conformance** (`Ssh2Transport`, ssh2 stubbed via the
  `createClient()` seam): `connect` builds the expected config for privateKey and
  agent fallback and errors when neither is available; the `hostVerifier` rejects
  a mismatched key with `phase:'hostkey'`, an unknown host connects only after
  the user's yes recorded its key, and is refused without a question under
  `tofu: false`; `exec` captures stdout/stderr
  separately, returns `code` (`null` on signal), never rejects on non-zero,
  rejects when not connected; `execStream` delivers raw bytes (a `>0x7E`
  powerline fixture arrives unmodified); the transport has no PTY or shell channel
  (`openPty`, `openShell` absent, pinned on both transports). The whole suite runs twice:
  against `Ssh2Transport` and against `SharedHostTransport` over a host pool of
  `Ssh2Transport`s (what the factory returns). `Ssh2Transport` also maps a
  `keepalive` option to ssh2 (none without it), destroys the connection on an
  `error` after `ready` without throwing, and rejects a refused channel open with
  `ChannelOpenRefusedError`; the shared transport retries that open on a second
  connection, keeps the budget at 8 afterwards and sends later opens to the
  second connection, not back to the refused one. ESLint
  `no-restricted-imports` bans `ssh2` outside the impl.
- **SSH host keys**
  ([knownHosts.test.ts](../electron/main/providers/remote/knownHosts.test.ts),
  [transport.hostkey.test.ts](../electron/main/providers/remote/transport.hostkey.test.ts);
  key and hashed-name fixtures written by the real `ssh-keygen`, ssh2 stubbed at
  `createClient()`, a temporary pin file, an injected answer): a hashed entry
  with a different key is refused and with the same key connects; wildcard and
  negated patterns are evaluated (a negation takes the host out of the line); the
  `[host]:port` form names its port only, and a key recorded under the plain
  name verifies another port while another key there is a new host, not a change;
  a `@revoked` key is refused even when a plain line records it, also for an
  unknown host and under the plain name; a `@cert-authority` line, a line for the
  host that cannot be read, an unreadable revocation and a known-hosts file that
  cannot be read each refuse and are never taken for an unknown host; a host
  recorded with other key types only is refused; the client asks first for the
  recorded key types (an RSA key under all three signature algorithms). First
  use: the question carries the SHA256 fingerprint `ssh-keygen -lf` prints; a yes
  appends one line to the app's file, leaves the user's `known_hosts` byte for
  byte and no temporary file, and the second handshake is checked against it (a
  host that presents another key after the yes is refused); once recorded there
  is no question and a different key is refused; a no, a failed dialog and any
  answer that is not `true` record nothing, refuse with `phase: 'hostkey'` and
  run no second handshake; concurrent offers of one key ask once; a host name
  that is a pattern, a list, a hash or a marker is never asked about or
  recorded; a failed write refuses and leaves no partial file; the state stays
  `connecting` during the question and a disconnect then cancels the connect.
  The refusal comes from the verifier's verdict, not ssh2's error text ("Host
  denied (verification failed)"). The native dialog (electron mocked): Cancel is
  button 0, the default and the dismiss answer, and only button 1 records. A pin
  and each refusal write a log line; a pin and a refusal other than the user's no
  show a notice, a refusal's once a minute per host and reason. Each rule is
  mutation-verified (49 mutations, each failing a test).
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
  real `RemoteProvider` wiring over a pool of fakes): a mux bridge reopened on a
  new pooled connection raises a fresh epoch and nothing else (the other project on
  the host sees nothing); a drop of the shared connection is reported once per
  project, and a dropped project's bridge never reattaches on the connection
  another project re-established while the reconnected project's own bridge does,
  with a fresh epoch.
- **Connection loss on the wire**
  ([connectionLoss.wire.test.ts](../electron/main/providers/remote/connectionLoss.wire.test.ts):
  the real `Ssh2Transport`, pool, host connection and two `RemoteProvider`s against
  an ssh2 server in the test process
  ([ssh2TestServer.ts](../electron/main/providers/remote/ssh2TestServer.ts), on
  127.0.0.1 with keys made for the run; no sshd and no remote host), with zlib
  negotiated and without, the connection ended three ways (an SSH disconnect
  message, the socket ended with no message, the socket reset); the test replaces
  the runner's uncaught-exception and unhandled-rejection listeners and fails on
  either): with the helper RPC, both projects' callback binds, the shared mux
  bridge, an agent channel, a project's own channel and a byte read open, the host
  and both projects go `connecting`, `connected`, `disconnected` and nothing else,
  nothing is thrown or raised, a late `write`/`end`/`close`/`kill`/`destroy` by a
  channel's owner does not throw, a request on the dead bridge rejects, and each
  project's reconnect makes a new connection and a new helper and is `connected`
  with helper RPC and the mux answering; the same loss report holds with the
  transport's channel guard turned off (channels that throw as ssh2 makes them); a
  project's channel on a second connection of the pool gets EOF and that connection
  closes; on the bare transport, a channel ended before the connection died raises
  nothing when Node destroys it later, a provisioning `mkdir` in flight rejects, a
  helper upload in flight rejects and does not hang, a provisioning request made
  after the loss is refused at once, a download with a read in flight fails and
  leaves no file, an open byte stream with no read in flight fails with the
  connection, an exec in flight resolves with no exit code, and an ended
  provisioning session or byte stream leaves no listener on its connection. Unit
  level, over fakes: `MuxClient.close()` with an `end()` that throws
  ([muxClient.test.ts](../electron/main/providers/remote/muxClient.test.ts)); a
  consumer that throws on its loss keeps no other consumer from being told
  ([hostLink.test.ts](../electron/main/providers/remote/hostLink.test.ts)); a state
  handler or a channel teardown that throws
  ([transport.conformance.test.ts](../electron/main/providers/remote/transport.conformance.test.ts));
  the bridge close and the helper channel close both throwing
  ([hostConnection.test.ts](../electron/main/providers/remote/hostConnection.test.ts)).
  Each rule is mutation-verified.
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
  bind fails that connect and another project's reconnect does not revive it;
  selecting a project the host loss took down (`activate`, `navigate`) rebuilds and
  connects that project only (one new handshake and helper; the other project on the
  host stays down), a rebuild that fails is one attempt per selection with no retry
  of its own, through `activate` and through `navigate` alike (exactly one handshake,
  none after a settle delay), and a selected project `reconnecting` on its mux bridge
  is left to that reconnect (each rule mutation-verified: `activate` or `navigate`
  back to bare `open()`, `navigate` retrying a failed connect once, at once or later,
  and `connect()` evicting in any state each fail a test); the
  launcher is given only the transport, the scope unit and the host (no backend, no
  server to start, no confirm). The projection and the walk along legal edges are tested alone (no new edge).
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
- **Terminal scrollback single-source** (`src/shared/terminal/scrollback.ts`):
  `TERMINAL_SCROLLBACK` is the daemon policy's `max_lines`
  (`cockpit-mux/daemon/scrollback-policy.json`), and both pane renderers are built
  with it (`xtermAdapter.test.ts` `scrollback`, `wtermAdapter.test.ts`
  `scrollbackLimit`).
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

- **Terminal & Workgraph feature batch**: `normalizeSettings` defaults/coerces
  `byobuKeybindings`; `muxKeyboard.test.ts` maps the Byobu prefix and the zoom key
  to mux actions; `focusedSubgraph(Infinity)`,
  `ancestorsOf` (root-first, cycle-safe), and `findTreeNode` for tree focus; the
  beads `runner` argv builders (P0 not dropped; shell-looking title stays an inert
  literal) + `parseComments`/`parseCreatedId`/`beadsErrorMessage`; the `beadsStore`
  write actions (success reloads the graph, failure returns `br`'s message stripped
  of IPC noise); `PanelHeader` renders the maximize control only inside a host and
  toggles via context; `TaskDetail` strikes a completed blocked-by item and a
  related-bead click re-points the shared selection.
- **Pane renderer (`PaneRenderer`, `src/renderer/terminal/paneRenderer/`)**: `createPaneRenderer` selects the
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
  launchers/reattach, raw-byte terminal transport, broadcast/session
  controls, and any stored backend value reading as Cockpit mux.
  The remote daemon start script (`ensureDaemonCommand`) runs in real `sh`, `bash` and
  `zsh` in a private `$HOME` with stubbed `pgrep` and `uname` and a stub binary whose
  `ls` really connects (`mux.test.ts` "ensureDaemonCommand (real shell: …)"): a stale
  socket is removed before the one start, when the home's `host-name` is absent or
  this machine's; another machine's home is never touched and fails naming it; a
  failed `rm` prints no marker; a live daemon, a socket that still answers (with a
  decoy on stdout), a failing or hung `pgrep` are never touched and a hung one is
  bounded; a starting daemon is waited for and never started twice; an exiting one is
  replaced once it is gone; the build check (`42`) is unchanged; per-host checks never
  overlap and the cleanup logs a WARN naming the host. `muxDaemonMatch.test.ts` expands
  `MUX_DAEMON_PGREP`'s regex in the three shells for a `$HOME` full of ERE
  metacharacters and trailing slashes, and finds a real process with real `pgrep`
  (each mutation-verified).
  A local daemon of another build that holds no pane (`muxIdleRestart.test.ts`: the old
  and the new daemon are fakes on real Unix sockets at a throwaway mux home, `spawn`
  replaced, nothing signalled): on exactly the daemon's idle answer to `mux.upgrade` it
  gets `mux.shutdown` on that connection, and the same launch starts the new build's
  daemon and attaches, so a create over the returned channel succeeds; the start has
  the ordinary arguments and the environment without callback variables; two launches
  at once stop and start it once; an ephemeral run's lease moves to the new daemon; a
  socket file the stopped daemon left is removed before the start; a shutdown answer
  lost with the channel counts only once nothing answers on the socket; a pending
  pre-spec marker is settled against the new daemon. Every other rejection (an exited
  pane, a manifest version, a text that only contains the idle one, a handoff never
  answered) stays an error with no shutdown sent, the old daemon serving and nothing
  started; a daemon with a pane is handed off as before; a refused shutdown (a pane
  appeared) is the error and leaves the daemon serving; a daemon that accepted and
  still answers, or whose socket cannot be told stopped, is an error with nothing
  started. The recognized text is pinned against `handoff_prepare.go`, the unwrapped
  return in `main.go` and the shutdown guard's text. Fifteen rule mutations (the fourteen
  of the implementation plus the marker settled against the new daemon, not cleared), each
  killed. `muxIdleRestart.live.test.ts` (opt-in: `COCKPIT_MUX_IDLE_LIVE_OLD` and
  `COCKPIT_MUX_IDLE_LIVE_NEW` name two real builds) starts a real idle daemon on a
  throwaway home and opens a terminal through `LocalProvider`: executed on macOS arm64
  with two builds of different source hash, it fails with the idle text without the
  restart and passes with it (the old daemon exits 0 by itself, the new build's
  terminal prints). Not run: a launched app, Linux, a remote host's idle restart
  against a real host.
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
- **One rule, one source, shared by both sides.** The local mux socket path:
  [muxSocketPath.test.ts](../electron/main/providers/local/muxSocketPath.test.ts) and
  `cockpit-mux/daemon/home_fixture_test.go` replay one fixture
  (`cockpit-mux/daemon/testdata/socket_path.json`), including a home that fits the limit in
  UTF-16 units but not in bytes, since the app starts the daemon with `--home` only and dials
  the path it derives itself. The local daemon's environment
  ([muxDaemonEnv.test.ts](../electron/main/providers/local/muxDaemonEnv.test.ts), spawn
  replaced): no callback variable, the mux overrides and everything else kept. Shell quoting
  ([shellQuoteSites.test.ts](../electron/main/providers/remote/shellQuoteSites.test.ts)):
  every remote call site (the broker's remote command, the directory probe, the scope wrap,
  the mux daemon start, the mux bridge) quotes with the one POSIX single-quote rule, against an
  oracle written without the code under test, over adversarial inputs. A session title
  ([sessionTitle.test.ts](../src/shared/agent/sessionTitle.test.ts) over the fixture
  `remote-helper/agent_rename_test.go` replays too) and the one agent tab rename the pane's
  `/rename` and the strip both call
  ([renameAgentTab.test.ts](../src/renderer/agent/renameAgentTab.test.ts): the tab and the
  session get the same cleaned title; a session that refuses, or is not open in this window,
  leaves the tab renamed and says so; a refused name renames nothing). The worktree of a
  directory ([worktreeForCwd.test.ts](../src/renderer/worktree/worktreeForCwd.test.ts): longest
  match on a path-segment boundary). The Go helper's tests share one polling wait
  (`remote-helper/poll_test.go`).
- **Terminal creation waits for the callback socket**
  ([terminalCreationWiring.test.ts](../electron/main/ipc/terminalCreationWiring.test.ts), the
  real `registerIpc` with recorders): a local terminal open, mux split and mux new window run
  only after the ADDRESSED project's bind settled (another project still binding holds nothing
  back; a remote session is never held back); a failed or guard-refused open is logged and
  still rejects; a mux topology read failure is logged once until a read succeeds, and not at
  all while the project is not connected.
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
- **Content tab copy items and Cmd/Ctrl+W** ([ARCHITECTURE.md](ARCHITECTURE.md) "Content Panel
  Tabs"): in `contentPanelHost.test.tsx` ("content tab context menu (copy path)", "primary+W in the
  Content panel"): Copy path and Copy relative path of a project file (under the project folder),
  a Changes tab under a selected worktree, a tab at a location on another host (under that
  location's root; with a worktree selected there, under the worktree, as the tab's id resolves), a remote project's file (its host's path), an external file (its own path, no
  relative item) and a relative path with no root (only the relative item); Cmd+W (macOS) and
  Ctrl+W (elsewhere) with the keyboard on the active tab, on the panel root and on the panel's
  header actions closes the active tab and prevents the key, the keyboard moving to the tab now in
  front (then a second press closes it) or, after the last, to the panel through the focus seam;
  the other platform's modifier, a held key, Shift, Alt and IME composition do not close; a key from another panel
  (a terminal stand-in), from a `textarea` or behind an open dialog is not taken; with no tab open
  the key is not taken, from the panel or its header. Mutation-checked: 18 of 18 rules (tab paths
  under worktree, location and project folder; the worktree before the location's root; no
  relative path for an external file; the no-root guard; the items in the menu; the panel and
  header containment; the text-field and dialog exclusions; the held key; IME composition; the
  platform modifier; `preventDefault`; the refocus to the
  next tab, to the panel, and not when the keyboard survived; no key taken with no tab). Live run 7
  ("Cross-Host Scenarios"), in the launched app on this computer with input sent by Playwright: a
  right-click on a Content tab offered Copy path and Copy relative path and each copied its path, a
  right-click on a link in rendered Markdown offered Copy path and copied the resolved path, and
  Meta+W in Content closed the active Content tab, then the next, leaving the terminal tabs, while
  Meta+W in a terminal closed that terminal tab. Not verified: that a key typed on a real keyboard
  reaches the renderer before the native application menu as Playwright's did (the
  renderer-before-menu key order is Electron's).
- **Link right-click menu** ([ARCHITECTURE.md](ARCHITECTURE.md) "Link routing"): in
  `src/renderer/links/openLinkTarget.test.ts` ("linkPathFor"), `src/renderer/links/linkMenu.test.tsx`
  and `src/renderer/agent/agentPanes.test.tsx` ("a right-click on a link offers Copy path"):
  Copy path asks `resolvePath` exactly what a click asks (same target, base and project) and copies
  its absolute path, opens and reveals nothing and tells no `onOutcome`; a remote project's path is
  the host's; an untrusted (agent) link is cleaned first (suffix, percent-encoding, normalized
  path); a missing path is still copied; a provider that cannot answer gives an error toast and
  copies nothing; a web link offers Copy link address (as written) and resolves nothing; a link
  whose scheme a click refuses offers Copy link address only; a fragment, a local link with no link
  context and text that is not a link open no menu and leave the event alone; a handled
  right-click prevents the platform menu and does not reach an enclosing handler; a left click
  still opens the file; closing the menu puts the keyboard back on the link; in an agent message
  the path is the session directory's. Mutation-checked: 9 of 9 rules (`preventDefault`,
  `stopPropagation`, the cleaned target, the base, the absolute rather than relative path, the
  web item, no menu without a link context, the refused scheme's item, the focus return). Not
  verified: a right-click on a terminal (OSC 8) link, which has no menu (xterm's own right-click
  is left alone).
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
  caps, with shared fixture files replayed by the Go mirror; identity (the mux key, the project
  derived from the receiving socket; a pane of any other kind reads as no pane); envelope and argument validation; the
  broker's decision order (allowlist, rate limit, status gate, `dispatched` before
  classification); socket-path derivation and `lstat` checks; listener lifecycle, takeover and
  inode-checked unlink; path classification; the startup environment scrub; and the injection
  contracts (mux operands at the three creation sites, explicit project addressing, the
  listener bind awaited before any terminal attach, `muxInjectionEndToEnd.test.ts`). Scenario matrix and evidence:
  [docs/test/terminal-callback-socket.md](test/terminal-callback-socket.md).
- **Unified terminal and agent tabs** (FR-16, NFR-8; `src/renderer/workspace/`, `src/renderer/agent/`,
  `src/shared/agent/`, `electron/main/agent/`, `electron/main/ipc/`): strip composition and
  pruning only against authoritative lists (`workspaceTabsStore.test.ts`,
  `useUnifiedStrip.test.tsx`), the mux tab source (`terminalTabsSource.test.ts`), the strip
  and workspace in jsdom (`unifiedTabStrip.test.tsx`, `terminalWorkspace.test.tsx`), consent in main with the settings-patch strip (`consent.test.ts`,
  `ipc.test.ts`, `settingsConsent.test.ts`, `harnessTerminal.test.ts`) and in the renderer
  (`pendingAgent.test.ts`, `AgentLauncher.test.tsx`, `settingsConsent.test.tsx`), attention folding,
  publication and notification (`attention.test.ts`, `brokerManager.test.ts`, `notify.test.ts`,
  `attentionStore.test.ts`, `attentionNotifier.test.ts`, `attentionUi.test.tsx`), drafts
  (`draftStore.test.tsx`), the hand-off text rules and pane-state refusals (`handoff.test.ts`,
  `terminalInput.test.ts`, `handoffChoosers.test.tsx`, `handoffWorkspace.test.tsx`,
  `askAgentAffordance.test.tsx`), the two-views ordering and rollback (`twoViews.test.ts`),
  hidden-host sizing (`terminal.test.tsx`), the shortcuts (`tabShortcuts.test.ts`), the
  layout migration (`layout.test.ts`, `workspace.test.tsx`) and the local soft disconnect
  (`sessionManager.test.ts`, `panelDataSync.test.ts`), and the project's memory of its agent sessions with
  their restart on connect and the helper's idle period (`restore.test.ts`, `resumeFacts.test.ts`,
  `brokerManager.test.ts` and `host/broker/client.test.ts` against the real helper build, `ipc.test.ts`,
  `muxPanes.test.ts`, `settings.test.ts`, `remote-helper/agent_broker_test.go`). Scenario matrix (UT1 to UT19) and evidence:
  [docs/test/unified-tabs.md](test/unified-tabs.md).
- **Attention inbox** (FR-18; scenarios T21 to T24 and T27): the ledger's
  needs, events, visibility, expected ends, disconnect and removal rules and coverage
  (`attentionLedger.test.ts`, T21 to T23 in main; per-presence coverage in `inboxCoverage.test.ts`), its IPC with id validation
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
  `remoteAddDialog.test.tsx` pins the Edit dialog's title ("Edit the project folder of <project>"), its
  Folder field and the sentence saying what a change disconnects.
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
  terminal and agent panels on a switch:** `terminal/terminalAreaFocus.test.tsx` (the real
  `TerminalPanel` and `XtermView`; the restored-selection focus, a terminal finishing its
  open, a late selection reply), `terminal/terminalOpenFocus.test.tsx` (the registry's late-open
  re-focus), `terminal/muxGeometryFocus.test.tsx` (a topology read that only resizes the selected
  pane takes no focus from another panel; one that selects another pane still focuses it), `agent/agentPanes.test.tsx` "the keyboard in the All projects area" and
  `agent/pendingAgentBodyFocus.test.tsx`: each leaves the keyboard in the area, still takes it with
  the keyboard elsewhere, and Ctrl+` still moves it; `terminal/paneRenderer/wtermAdapter.test.ts`: a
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
  and three settings variants (the two terminal backend values older builds stored, one with
  "Follow terminal cwd" on, and Cockpit mux): local projects with real directories including one named `a b#c` and one that is not a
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
  key, the callback socket hash and path, the mux namespace key (the project id), the model-meta keys and the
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
  (a terminal on another host attaches it and answers the scope; one at the home answers the
  project's own scope; an agent window on another host attaches it and is checked against that presence's approval on the resolved path; T19 unknown project or host; a host that does not connect and
  a missing directory; T26 consent on the resolved path; the request shape),
  `windows/terminalRecords.test.ts` (recorded once by the first terminal pane key with the typed
  address and the created directory; a listing never removes, including empty, partial, another
  daemon epoch and a detached attachment; nothing for a home scope or an agent-only window; a
  confirmed close deletes only that window's record on the scope's own host; a window stays one
  record through a split and the close of its original pane, across a restart, and is deleted by a
  close by any pane seen in it; `forget` marks closed only while the host cannot destroy the window,
  never an agent record, and a marked record is never recorded again; a failed write never throws;
  the listing off the home with scope ids, closed records left out; an exit on its own removes the
  record only when the listing shows no window of it, keeps a split with a live pane, leaves closed
  and agent records, a home scope and another host's same pane key, is harmless beside a user close,
  and a late listing does not record it again; `ipc/scopeWiring.test.ts` "a terminal that exits":
  the record and `evt:windows-changed` on an attachment, nothing on a daemon crash, at home, on a
  failed listing or a connection that is down before or after it; `renderer/workspace/offHomeStrip.test.tsx`
  the tab leaves on `windows-changed`; `renderer/workspace/offHomeWorkspace.test.tsx` "a tab whose
  window its host no longer lists": no other window shown, the ended card and Close, and no card while
  not loaded, not connected, at home or when a fresh read finds the window), `hosts/hostsService.test.ts`
  "windows on hosts other than their home" (T13 risk: removing the home project leaves the host and
  the other project's window; Connect attaches and Disconnect lets go, reported by project; an
  address edit disconnects and closes the attachments too, counted in the preview, and one opened
  after the preview refuses the edit), `providers/attachmentCallback.test.ts` and
  `providers/registry.test.ts` (an attachment, remote or local, is built with no callback handler
  or environment; a home session keeps both), and `ipc/scopeWiring.test.ts` over the real
  `registerIpc` and a real `SessionManager` of fake providers (a terminal by scope id runs on the
  attachment and its data carries the scope id; every non-terminal call refuses a scope id; a harness terminal
  there answers to that host's approval; an attachment's status goes on `evt:scope-status` only and its eviction
  leaves the home's terminals live; `nav:set` answers before the connect and is active at once, and
  attaches each recorded host off the home once; every `projects:*` call
  refuses a scope id; removing a project or changing its connection closes its attachments, a label
  edit does not; `ipc/projectEditAttachments.test.ts`: a save whose connection equals the stored one
  closes nothing and sends no status, a patch the store refuses closes nothing, a changed connection
  sends the home and the attachment a final `disconnected` each, and the attachment's, fed to the
  renderer's real feed (`scopeStatusStore.ts`), retires its terminals and lists; the Settings mux shutdown holds and latches an attachment; terminal subscriptions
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
- **Recorded hosts are attached on a user switch, `projects:activate` and the startup restore**
  (FR-22; ARCHITECTURE.md "Windows on Other Hosts"). `ipc/coldStartAttach.test.ts` over the real `registerIpc` and a real
  `SessionManager` of fake providers: a project restored as active by `projects:get-active` (no
  `nav:set` sent) gets the hosts of its open terminal records and agent windows attached, their
  status on `evt:scope-status`, and another project's records connect nothing; a host that does
  not answer leaves the restore answered, logs one WARN naming the host and is attached by a
  later attach; a slow host does not delay the answer; records that cannot be read are a WARN and
  the project is still restored; a project with no record on another host builds no other
  provider; a failed restore attaches nothing; overlapping restores start one attach; `nav:set`
  attaches once and the read of the active project that follows attaches nothing again;
  `projects:activate` attaches once without waiting and never fails for unreadable records, and
  one that failed attaches nothing; `nav:set` with unreadable records is still refused, and its
  WARN for a host that does not answer is logged under its own route.
  `providers/activeRestore.test.ts` (the restore alone: once per restore, nothing for a live
  project, none after a failed restore, a throwing attach reported) and
  `providers/recordedHosts.test.ts` (the derivation: order and seed directory, closed records,
  the project folder's host, a project with no folder; the attach returns at once and reports a
  rejected host). Each rule was mutation-checked (20 mutations, each fails a test). Not run: a
  launched app, a real remote host.
- **Windows on other hosts, renderer** (FR-22; ARCHITECTURE.md "Windows on Other Hosts").
  `renderer/windows/scopeStatusStore.test.ts` (a push wins over a one-shot read answering after it;
  a home scope id is never written; an attachment's drop retires and clears only its own scope and
  its next connect re-acquires it, the home untouched; its status is an entry of the one presence
  store, see "One Status per Presence"), `renderer/windows/terminalWindows.test.ts`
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
  and its refusals; closing offline asks then forgets; "New terminal in another folder…" starting
  from that window's host and folder, a home terminal in the folder main resolved, a missing folder
  keeping Open disabled and main's refusal kept in the dialog; New agent from it opening the dialog on
  the project's own folder; hand-offs offer only home terminal tabs and "type in a new
  terminal" waits for the new home tab; a hidden attachment body is hidden, no scope id or NUL in
  any attribute; closing it while connecting or reconnecting shows the reason
  and no dialog, while failed asks first, while connected ends it at once; the ⌘W harness closer
  matches home tabs only; with it shown a hand-off with no agent behind it starts its new terminal and
  new agent in the project folder; a home create awaited while an off-home tab is shown still
  focuses the new home tab; an off-home create finishing after a switch away writes nothing into the
  project now shown), `renderer/workspace/terminalInput.test.ts` (a window on another host with no
  record is refused before anything is read or typed; with one it is typed through its own presence,
  see "Projects as names in the UI"), and
  `renderer/windows/navigateAndShortcuts.test.ts` (`navigate` shows the project before `nav:set`
  answers, restores only on a refusal unless the user moved on, falls back to `activate`). The existing terminal suites (`terminal`, `workspace`,
  `panelDataSync`) passed unmodified when these landed. Mutation-checked: 54 of 59 rule mutations fail a test.
  The five that pass are equivalent or result-equivalent: the home source not owning off-home ids
  (a saved id is dropped only when every source owning it is authoritative and the records' source
  decides it); a home create's `before` set leaving out off-home tabs (a superset only stops an
  off-home tab from matching, which the focus guard already does); that focus guard itself (the
  create's own answer focuses the shown terminal, so the guard matters only when the new tab shows
  later than the answer, from an agent tab); and the attachment list's pre-check that its project is
  active (the check after the list answers gives the same result; the pre-check only saves the
  request); and `terminalsStore.remove` leaving an attachment's key out of the saved names and
  order (nothing is ever saved under a scope id: clearing an absent name writes nothing, and the
  order is changed only when it holds the id). The counts above are of that work as it landed; the
  create path it tested (the renderer creating through a mounted body, the New window dialog and
  its ⇧⌘O chord) was replaced, see the next entry.
- **One create path** (FR-16, FR-22; ARCHITECTURE.md "Windows on Other Hosts"; scenarios under
  "One Create Path Scenarios"). Main: `windows/createTerminal.test.ts` (a local session's callback
  bind is awaited before the pane exists and never for a remote one; the folder is kept; the recent
  folder goes to the window's host; off the home the answer is the window's own record and never
  another window's; a failed listing leaves the window and answers without a record; a failed
  recent-folder write never fails the create; a refused create records nothing),
  `windows/createWindow.test.ts` (a terminal request creates and answers, `connectOnly` makes no
  window and is refused for an agent, a host's refusal is `failed`),
  `providers/remote/muxTerminal.createWindow.test.ts` (the real manager over a fake daemon:
  `window.new` into the interactive session with the directory and key, the callback operands read
  at that moment, `session.create` when there is no terminal, never the Run session or an agent
  pane's, a duplicate, Run or agent key refused, a later `open` attaching with no second create
  even when the inventory it reads is stale, a split starting in the window's own directory; two
  creates at once on a project with no terminal making one `session.create` and one `window.new`,
  a failed create not stopping the one queued behind it, a create waiting for a view that is
  opening the project's first terminal and joining its session, an open that fails releasing the
  create, the Run panel's session never joined while it is being opened),
  `windows/folderCheck.test.ts` (the refusal order: shape before any lookup, unknown project,
  unknown host, another host never read, not connected never connecting, missing, unreadable; the
  real path answered; git best effort; the deepest worktree's branch), `store/folders.test.ts`
  (both migrations create-only with no foreign key; recent folders ordered, deduplicated across a
  trailing slash, capped at 20 per host, validated, an unusable row skipped; terminal folders by
  project, host and pane key, deleted, capped at 500, validated),
  `windows/terminalRecords.test.ts` "a terminal's folder on the project folder's host" (kept by
  pane key with no window record; a split takes its source's; it leaves on a user close; it follows
  a move only onto the target project's own folder's host; a store failure is a WARN),
  `windows/windowsWiring.test.ts` "the folder channels" and "the folder check wiring" (only a
  connected session answers a check), `agent/ipc.test.ts` "agent:start with the
  dialog's options" and "agent:start-choices" (another host refused before consent; an approval the
  harness does not offer, any for Pi, anything but Ask for an agy resume; a dangerous approval
  needing `approvalConfirmed === true` exactly; the default writing nothing; a model or effort not
  reported; the accepted approval passed on as the permission record; the resolved folder becoming
  a recent folder), `agent/brokerManager.test.ts` "a start with the dialog's options" (the real
  helper with a stand-in codex: the chosen approval is the session's record, an unreported model
  is refused before anything starts, a reported model is applied to the started session) and "a
  resume that joins the running session says so" (`attached`, with every named option told back),
  "the effort it was started with or last took is set again" in its remembered-session block and its `/cd`
  effort case (the real helper with a stand-in codex and a stand-in claude whose binary runs `high` unless its
  own flag layer names another: the effort a session took is set again on a restore, across an app restart
  through `agent-efforts.json`, on a restart of an ended session and on a `/cd`; one the new view does not list is
  not set and the pane says so; nothing is sent before a late model list arrives; a pick made while it waits is
  what is sent; a level dropped by a model change while it waits is neither sent nor told; a refused set is not
  recorded; a model change to a model without the level drops the record, Claude to a model with no levels and
  Codex away and back without a pick, while one that offers it keeps it; a close forgets it), `agent/effortRecord.test.ts` (only `{effort}` is read, an
  unreadable entry is kept as it is, an unreadable file is never written over),
  `agent/piManager.test.ts` "a start that names permissions" (a Pi start past the handler's check
  still starts at full access and writes no record),
  `src/shared/agent/startOptions.test.ts`, `src/shared/folders.test.ts`. Renderer:
  `windows/createTerminal.test.ts` (main is asked; the answered key is adopted and marked as the
  app's own; the tab is named from one topology read; nothing is touched once the project is no
  longer shown; a failed read leaves the tab to the next listing), `workspace/terminalWorkspace.test.tsx`
  and `workspace/offHomeWorkspace.test.tsx` (the `+` button and primary+T create at once in the
  active tab's folder, on the home and on another host; never behind a dialog; the new tab takes
  focus only when it is the shown one; an off-home tab whose host is not live is refused; Reconnect
  sends `connectOnly`; the old per-harness and New window chords create nothing; the empty strip's
  three entries; the create chords wherever the window has the keyboard: with nothing focused and no
  tab open, from the panel host's root (after a click on the empty strip's text or the offline card),
  after a cancelled dialog and from another panel's control, and never from an input, textarea,
  contenteditable, text box or select outside the workspace, another panel's terminal, an open dialog
  or menu, the All projects area, a hidden body, a key already handled, IME composition, a held key or
  another modifier; a key the chords take brings the Terminal panel on screen first and only then
  creates; with `workspace/activatePanel.test.tsx` "revealPanel" (real Dockview: a background tab and
  a panel behind another maximized group are shown, a panel on screen is left with no activation) and
  `workspace/callbackOpenWorkspace.test.tsx` "primary+T from outside a Terminal panel that is not on
  screen" (the real workbench and workspace: both chords show a background Terminal tab; one on screen
  leaves the active group and the focus seam alone). Mutation-checked: 21 rules, each failing a test
  (in `createChordTarget.ts`: nothing focused, the panel host and other panels, the dialog, open-menu,
  in-menu, hidden-body, All projects area, text-field and input checks, the composer and terminal
  exception, its limit to this workspace, the terminal part of it; in the listener: the handled-key and
  IME checks, the reveal, the reveal before the create, no reveal for a key not taken; in
  `revealPanel`: a shown panel left alone, the maximized-group and background-tab tests; the workbench
  publishing it). Not mutation-covered: the attribute form of `contenteditable` and the
  `stopPropagation`), `workspace/unifiedTabStrip.test.tsx` (the `+` button, the chevron menu's entries,
  the folder hint drawn with its accessible text), `workspace/tabShortcuts.test.ts` (primary+Shift+T
  is the dialog; Alt+digit by the physical key; which produced characters stay a text field's), `folders/HostFolderControl.test.tsx` and
  `folders/folderPath.test.ts` (completion from the typed path's parent, Tab only while the list is
  open, Esc closing the list first, ↵ completing only after the arrows, ⌥↑, Browse, quick picks that
  only fill, the check and its stale-answer guards, nothing listed or checked on another host, a
  failed check read as refused), `windows/NewTerminalDialog.test.tsx` (defaults, a queued ↵, an
  edit dropping the queue, the refusal kept, focus handed over only after a create),
  `agent/AgentLauncher.test.tsx` "New agent dialog: agent, options and keys" (every field
  defaulted and ↵ starting exactly that; a queued ↵; a refused folder blocking Start; Esc starting
  nothing; Alt+digit choosing only an available harness; the harness used last under the versioned
  key, written merged and only after a start, an unknown stored id ignored; approval: the
  Preferences default, a dangerous one needing the confirm, the confirm withdrawn on a change, never
  carried to another harness, none for Pi, an agy resume fixed at Ask; model and effort offered only
  when reported and sent only when chosen; the `unapplied` toast; quick picks only filling),
  `workspace/tabHints.test.ts`, `workspace/useUnifiedStrip.test.tsx` (a terminal's folder from
  main's memory by its first terminal pane, the hint following the store, `launchDirectory` from the
  active terminal's folder), `windows/terminalFoldersStore.test.ts`. Mutation-checked: 102 rule
  mutations, 101 failing a test. The one that passes is equivalent: the workspace's own "the project
  is no longer shown" check after a create, which repeats the check the create function makes after
  every await (that one fails a test when removed). Not covered by a test: the launched app (no
  Electron run was made with the new create path); `tests/e2e/project-names.spec.ts` was edited for
  the empty strip's new entries and not run. The folder check and listing rules named in this
  entry were later replaced by the next entry's (a check on another host is now read, not refused).
- **Folders on any host** (FR-16, NFR-9; ARCHITECTURE.md "Windows on Other Hosts", "Choosing a
  folder"; DESIGN.md "Folder listing and check on a host"; scenarios T-CH16 and T-CH17). Helper
  (`remote-helper/folders_test.go`, `go test -run Folder ./...`): folder names only (no file, no
  link to a file, no dangling link, no pipe, no name with a control character); a dot folder only
  once a dot is typed; narrowing by the typed name; a link listed and never entered, and a named
  link listed; the cap of 500 with `entries`, exactly 500 whole, a narrowed listing whole; the time
  limit (a walk past its deadline answers what it has with `time`; a stopped walk adds nothing; the
  bound constants); missing, a file, a dangling link and an unreadable folder; a named pipe not
  waited on; a relative path, a control character, an over-long path and a typed name that is not
  one name refused; the check (usable, missing, a file, a link, unreadable, the branch, a detached
  head, only `status`, `git` and `branch` on the wire); both methods dispatched and an unknown
  method keeping its `unknown method` answer. Main: `windows/folderList.test.ts` (the refusal
  order: host id, path shape and typed name before any lookup, an unlisted host, a host that is
  not connected read by nothing; an older helper, a slow host and any other failure each told
  apart; missing and unreadable; the answer cut to the cap and to `name` and `link`),
  `windows/folderCheck.test.ts` (the same order with the project; a host other than the project
  folder's read like any other; which refusals defer to the create; git `unknown`),
  `windows/hostFolders.test.ts` (one suite over this computer's reader and the real helper: names
  only, the dot rule, narrowing, links, why a path cannot be listed, a pipe, the check, a
  detached head and git's own directory (no branch claimed); this computer's cap and time limit; the helper's cap through main; an older
  helper recognized only by `unknown method` for the method asked; a helper that says it timed
  out and one that never answers; the request carrying the path and typed name only; a helper's
  answer read as untrusted: bad names dropped, the dot rule, the typed name and the cap applied
  again, an answer that is no listing an error, a branch that is not plain text not shown),
  `windows/windowsWiring.test.ts` "the folder read wiring (never connects)" (this computer always
  read; another host only through `peek` and only when up; the connecting lookup never called)
  and "the folder channels" (`folders:list` registered and passing its request through),
  `src/shared/folders.test.ts` (the path, name and typed-name shapes; matching). Renderer:
  `folders/HostFolderControl.test.tsx` (the list asked by host id and path, never by project;
  one listing serving every name typed in a folder, also into a folder and back; a cut-short
  listing saying so and asked again narrowed; a link marked; another host listed and checked
  with its own id; a host that is not connected, an older helper and no host disabling Browse and
  deferring the check; a slow host deferring the check with Browse left on),
  `agent/DirectoryTree.test.tsx` (the tree asking by host id; links marked; `node_modules`
  hidden; the cut-short, slow and refused notes), `windows/NewTerminalDialog.test.tsx`,
  `agent/AgentLauncher.test.tsx`, `workspace/terminalWorkspace.test.tsx` and
  `workspace/offHomeWorkspace.test.tsx` (the dialogs over the new calls; a dialog opened from a
  tab on another host asks main about that host). Mutation-checked: 64 rule mutations, 61
  failing a test (the cap, the time limit, the dot rule, files and links to files, each part of
  the path and typed-name shape, the missing and unreadable answers, the pipe, the git answers,
  the dispatch; main's refusal order, the unlisted host, `peek` swapped for the connecting
  lookup, the up check, the older-helper mapping for the list and the check, the silent helper,
  the helper answer's name check, dot rule and cap; the renderer's host addressing, cache,
  cut-short re-ask, link mark and deferrals). The three that pass: each of the helper walk's two
  stop checks alone (either one ends the walk; removing both fails a test), and the helper
  check's read of one entry to prove the folder can be listed (an unreadable folder already
  fails at open on the test machine; the branch covers a folder that opens but cannot be read).
  Not covered by a test: a real remote host, a filesystem call that never returns (the helper's
  answer from its second goroutine), the launched app.
- **One status per presence** (FR-22; ARCHITECTURE.md "One Status per Presence"; scenarios under
  "One Status Scenarios"). Renderer, pure rules: `renderer/presence/presence.test.ts` (the key of a
  presence; a status read by the project and host named and never another's; a write changes one
  entry and keeps every other object, and the same status again is the same map; only project
  folder presences are project entries; a project's presences, its folder's host first, never
  another project's; when the offline card shows and when a tab is struck through, for each state
  and for a host never reported, on the project folder's host and on another; the project tab's
  dot and badge for every combination named in the architecture). Stores and feeds:
  `renderer/providerClient/sessionStore.test.ts` (the session store is the presence store; a
  project's own status event leaves its presence on another host and another project untouched; a
  repeated status changes nothing), `renderer/windows/scopeStatusStore.test.ts` (a push wins over
  the one-shot read; a plain project id is refused and runs no teardown; a write leaves every
  other presence's object as it was; a drop retires and clears only its own scope, with the
  project folder's and a third host's untouched; a removed project's presences on other hosts
  leave the store and nothing else does), `renderer/workspace/panelDataSync.test.ts` "the one
  presence store also holds presences on other hosts" (a presence on another host connecting
  loads nothing and its drop tears nothing down; the project folder's own drop tears down that
  project only and leaves the other host's status). Surfaces, over the real stores and a fake of
  main's bridge: `renderer/shell/presenceSurfaces.test.tsx` (a project on three hosts with one
  down: the host list names every host with this project's own state and offers Reconnect only on
  the one that is down; the state is never another project's on that host or the host link's; a
  row's Reconnect is one connect-only request for that host; one presence going down changes no
  other row; the status bar line reads the tab its own project published and never another
  project's; Disconnect only for a remote project's own folder's host, after a confirm; the
  project tab's badge and dot follow the project's own presences whichever project is shown; the
  offline card is the same component for both kinds of presence and reads only its own status;
  Reconnect is the same call for both), `renderer/shell/topBar.test.tsx` (a failed one-host
  project shows the badge and still no host code or name in sight),
  `renderer/workspace/offHomeStrip.test.tsx` (one host of three down strikes through only its
  tabs, and each host's own change moves only its own; another project's presence on the same
  host changes nothing; a tab that waits is in the strip with its folder, cannot be closed while
  its terminal opens and closes without a forget), `renderer/workspace/offHomeWorkspace.test.tsx`
  (the project folder's presence down shows the same card over its tab with its own reason, and
  its Reconnect is the connect-only request for that host; another host down puts no card over a
  tab on the connected project folder's host; a terminal on a host that is down is accepted as a
  waiting tab with the card and only the connect is asked; it opens when its own presence
  connects and never when another presence of the project does, once, taking the tab's slot and
  selection; a missing folder ends it with main's sentence and Close tab leaves nothing; the
  workspace publishes the shown tab's name, host and folder under its own project),
  `renderer/sessions/SessionsDialog.test.tsx` (a session on another host names its host and its
  Pin and Destroy go to that presence's scope while the project folder's row goes to the project
  id; no scope id in the DOM; an agent pane on another host is never offered as an orphan). Main:
  `ipc/scopeWiring.test.ts` "mux-sessions:list" (without the flag, and with anything but the
  literal flag, another host's rows are never listed and its provider is not asked; with it, a
  row on another host carries the real project id, its host and its scope, and the project
  folder's row is unchanged; another host's unreadable inventory never marks the project
  unread). Mutation-checked: 26 rules, each failing a test (a project tab reading the active
  project's presences; a status read ignoring the host; a record tab's strike-through or the
  workspace card read from the project folder's presence; another project's statuses taken as
  this project's hosts; a write rewriting other entries; `panelDataSync` running a project's load
  or teardown for a presence on another host, at its subscription and at its start; the other-host feed accepting a project
  id, running no teardown, or also retiring the project's own terminals; Reconnect without
  `connectOnly`; a host list row reconnecting another host; a waiting tab opening on the project
  folder's presence, a create not waiting, a refused waiting tab dropped silently, a waiting tab
  closable while opening; the listing ignoring the flag, giving a scope id as the project, or
  marking the project unread; the dialog addressing by project id or offering another host's
  agent pane; the card shown through a reconnect; a never-reported project folder presence
  struck through; the badge naming a connecting or simply disconnected host; the status bar
  showing another project's tab). Not covered: a launched app, a real second or third host, a
  real drop of one host's link (the status events are fed to the real stores by the tests), the
  host list and badge at narrow widths, and a waiting tab across a renderer reload (it is memory
  only and is lost).
- **Agents on any host** (FR-22, FR-23; ARCHITECTURE.md "Agents on Any Host"; scenarios under
  "Agents on Any Host Scenarios"). Main, over the real Go helper built from this tree and run on
  this computer over pipes with a stand-in codex, two helpers standing for two hosts:
  `agent/agentsOnAnyHost.test.ts` (nothing spawns before that host's approval and the approval is
  that host's only; a restart, a fork and a resume there are checked and run on that host, a resume
  joining only a live session of that host; a remembered agent is restored on that presence's own
  connect, once, under its own agent id, and found again on a new start from the record and the
  memory; model and effort are checked against what the harness reported on that host; a host with
  no live presence, and a host that differs from main's record, start and change nothing; and, with
  a third client over the SAME broker state standing for a second host record of one account: a
  session of one record is never listed, watched, attached or adopted through the other, in either
  direction, its one view keeps working, a resume through the other record is refused, a
  remembered session is not started again while the other record's tab runs its conversation, and
  a broker with no record is taken only by the project folder's presence). Main,
  over fakes: `agent/ipc.test.ts` (the host of every call taken from main's record; a named host
  for a call with no session checked; consent check, consent record, start, restart, fork, rewind,
  dangerous mode, shell, Pi level, agy level, `/cd` and the session-hold gates each asking the
  session's host), `agent/presenceWiring.test.ts` (the real wiring module over the real store in a
  temporary profile: the consent scope and the helper of a presence, the refusal with no live
  presence, the host from the window record, what a presence ending tears down (also after a
  connection edit stored a new home), a restore asking THAT host's approval through the production
  restorer, and the Pi tool level of a terminal read from the tabs of the host it runs on),
  `agent/agentWindowFacts.presence.test.ts` (an entry on another host is kept under that host with
  its record, never written to the older builds' file, closed on its own host only, and not placed
  for a host main does not know), `agent/restore.test.ts`, `agent/sharedListing.test.ts`,
  `agent/muxPanes.test.ts`, `agent/attentionLedger.test.ts`, `agent/notify.test.ts` (state kept per
  presence: one going down forgets, detaches and drops only its own), `ipc/scopeWiring.test.ts`
  (`nav:set` attaches the hosts the project's agent windows are recorded on; an attachment's status
  edge ends only the agents on its host; its eviction does the same and closes those agents' OS
  notifications; a Pi terminal opened, opened as a new window or resumed on a presence gets the
  level of that host), `agent/agentWindowFacts.test.ts` (the registry says when an agent's record
  is on another host; an entry already under the project folder's host is never overwritten by a
  copy that would follow it), `windows/windowsWiring.test.ts` and
  `windows/createWindow.test.ts` (an agent request on another host is checked under that host's
  approval), `windows/moveWindow.test.ts`, `windows/moveWiring.test.ts` and
  `agent/agentWindowMove.test.ts` (an agent window moves into a project whose folder is on another
  host and stays on its own host). Renderer (jsdom, the real stores and components over a fake of
  main's bridge): `agent/agentsOnAnotherHost.test.ts` (which presence a tab is on; each presence
  lists and forgets only its own tabs; a status and a first status read are taken only while the
  session's own presence is connected; the waiting agent tab), `workspace/panelDataSync.test.ts`
  (the project folder's host going down leaves an agent on another host),
  `agent/AgentLauncher.test.tsx` (the Host selector takes any listed host and the start names it; a
  host that is down makes a waiting tab and asks main nothing), `workspace/offHomeWorkspace.test.tsx`,
  `workspace/offHomeStrip.test.tsx`, `workspace/unifiedTabStrip.test.tsx` (the tab of an agent on
  another host, its strike-through when that host is down, "New ... in..." for an agent tab),
  `windows/windowMove.test.tsx`, `windows/moveWorkspace.test.tsx`, `windows/orphans.test.tsx`,
  `shell/manageProjectAgents.test.tsx`. Older builds: `store/step4Migration.test.ts` through
  `npm run test:compat` (an agent record and memory entry on another host across six older builds
  and three profile vintages). Mutation-checked: 94 rules, each failing a test (69 in main, 25 in
  the renderer; among them the one-account rules (a record on another host, the origin label only at
  the project's own folder's host, the registry's answer, the resume refusal, the restore's
  second-writer check, the kept entry in `settle`; with the owner rule put back as it was, five of
  the one-account tests fail), the restore's consent scope in the production wiring, the Pi level
  at each of the three terminal sites and in the store it is read from, the eviction teardown, a
  teardown compared with the stored home, every consent scope listed above read from the project folder's host,
  the host taken from the renderer, the two refusals, the helper and the consent scope of the
  wiring taken from the home, the live-holder lookup on another host, the restorer keyed by project
  alone, the mirror written for another host, a presence ending that also ends another presence's
  agents, the hold gates asking the home's helper, an agent split left inside a window moved to
  another home, a waiting tab opening on the project folder's connect, and a start or approval that
  does not name the host). One mutation survives: keying the manager's sessions by agent id alone
  instead of host and agent id, which no test can tell apart because agent ids are unique across
  hosts; the host in the key is defence in depth. Not covered: see "Known Verification Gaps: Agents
  on Any Host".
- **Projects as names in the UI** (FR-23, NFR-8; ARCHITECTURE.md "Projects as Names in the UI";
  scenarios under "Projects as Names in the UI Scenarios"). Renderer only, in jsdom over a fake of
  main's bridge. `shell/projectFolderDialog.test.tsx`: New project asks for a name and, with the Host
  and Folder controls, a folder on any listed host or this computer; it creates the project by name
  and then asks main for its first terminal with exactly the project id, host id, kind and trimmed
  folder, in that order, and shows the project; an empty name is the folder's, counted past a taken
  one; the folder is checked by listing it with no project named (main's project check is not asked)
  and a folder that is not there keeps Create off for the button and for ↵; no folder typed says so;
  a host that cannot be asked now defers and the create goes ahead; a first tab main refuses stays in
  the dialog and a retry asks again in the same project (created once, renamed when the name
  changed); cancelling then removes that project with `keep`, a removal that fails is said, and
  cancelling before anything was asked creates and removes nothing; a name main refuses asks for no
  tab; ↵ in the name goes to the folder and ↵ during the check creates once; with a project given
  (Choose folder…) only the folder is asked and nothing is created, renamed or deleted; the change of
  a project folder on this computer starts on the stored folder with the host stated, saves another
  folder through `projects.update` with only the connection, cannot save an unchanged, missing or
  unchecked folder, and keeps main's refusal in the dialog. `shell/projectFolders.test.tsx`: the pure
  grouping (the project folder first on its host; each tab's folder once per host with its counts;
  the same path on two hosts is two folders; records naming no host or folder skipped) and the list
  (the project folder shown before main answers; every host from agent windows, terminal windows and
  terminal folders, each read for the project; a host over SSH first for a project there; Change… on
  the project folder only; read again on that project's `evt:windows-changed` and not another's; a
  failed read said with the rest kept; an answer for a project no longer shown dropped; an older main
  with none of the reads). `shell/manageProjectAgents.test.tsx`: the folder list under each Manage
  projects row, read per project; Change… on a host over SSH opens the project edit prefilled and
  saves that project only, returning to Manage; Change… on this computer saves through the same
  edit; a cancelled change asks nothing; Choose folder… for a project with no tab; the Add project
  menu's three entries, New project… from the menu and from Manage, and "New project from folder…"
  in one step. `shell/remoteAddDialog.test.tsx`: the edit's title, Folder field and consequence.
  Hand-offs by host: `workspace/offHomeWorkspace.test.tsx` "the hand-off's host rule" over the real
  workspace and strip with the typing seam faked (only the agent's host's terminal tabs listed, with
  the note; no note when all are on that host; a tab whose host is down not offered; typing into a
  tab on the agent's host names that presence's scope and the recorded pane key; a tab on the
  project folder's host names none; a tab on another host than the agent's refused at send in both
  directions with nothing typed; a new terminal for an agent on another host asked of main on that
  host in the agent's folder and typed there, never created on the project folder's host; an unknown
  folder opens nothing; a refused create said; an agent nothing places on a host lists and types
  nothing), `workspace/terminalInput.test.ts` over the real typing seam with the topology store, the
  listing and the renderer registry faked (the active pane of the recorded window typed through the
  renderer of its scope; no record refused with nothing read; broadcast on refused; a row of another
  presence or of the project folder's presence with the same pane key never used; a failed listing
  and a gone window refused) and `workspace/handoffChoosers.test.tsx` (the chooser asks for its
  agent's tabs and note and shows the note). Wording: `wording.static.test.ts` (every string literal,
  template and JSX text of the non-test renderer sources against the banned words; the scan itself
  checked against sample strings). Mutation-checked: 38 rule mutations, each failing a test (the
  retry's project reuse, the cancel's removal, a given project never created, the unusable folder,
  the check by listing, the deferred host, the trimmed folder, the deduped name, a refused name,
  the grouping by host, the project folder first, skipped records, the per-project re-read, the
  failed-read note, the dropped late answer twice, Change… on the project folder only, the local
  and the remote edit, the two save conditions, the host filter, the send-time refusal, the
  unplaced source, the new terminal's host, the presence typed through, the offline tab, the unknown
  folder, the broadcast row's scope, unknown broadcast, broadcast on, a failed listing, a tab with
  no record, the scope's renderer, the chooser's note and its source, and two banned strings put
  back). On the first run 36 failed a test, one was not applied (the check's own anchor matched two
  places; corrected, it fails a test) and one survived: the chooser's note asked without its agent,
  after which the chooser test records the source of that call too. End to end:
  `tests/e2e/project-names.spec.ts` (`npm run test:e2e:projects`: the built app on this computer with
  its own profile, HOME and mux home and an ephemeral mux daemon): New project from Manage projects
  with a name and a folder (a folder that is not there keeps Create project disabled; the created
  project is selected with one terminal tab and no dialog left open; Manage projects then lists the
  folder as its project folder), and a New project whose folder is removed between the check and
  Create (main's refusal shown, no project tab, and after Cancel the listed and name-only project
  counts are as before); the cancel case fails with the dialog's removal taken out. Not
  covered: see "Known Verification Gaps: Projects as Names in the UI".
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
  and by window; a host not connected, a pane no window holds, another host; the daemon's refusals typed,
  including exited and target-exited and the legacy message naming the first session's tabs; an older
  daemon as `mux-update-required`; an agent split moves with its window),
  `providers/remote/muxTerminal.move.test.ts` (the request names the Run key private; moved panes leave
  without an exit and their key is never created again, attached or detached; moved back, it attaches;
  polling resumes after a refused move; the typed older-daemon refusal), `windows/terminalRecords.test.ts`
  "a window moved into a project" (an agent record sharing a backend reference names no owner),
  `agent/muxPanes.test.ts` (a moved-away pane is destroyed, never reported, even when its destroy fails,
  its memory is never forgotten, and the session is never stopped), `callback/broker.test.ts` (a moved
  mux pane's open goes to its record's project, against its root, only while connected),
  `windows/projectLifecycle.test.ts` (create; delete needs a disposition; move, close and keep; a window
  that remains keeps the project and the reply counts what moved and closed; a first-tab refusal is
  retried after the other tabs and reported when no pass makes progress; an agent the project no longer
  lists is skipped; unreadable windows refuse; a name-only project with records refuses; a name-only
  target is accepted; merge; the orphan notice, its typed refusal of bad input, and forget, whose tab
  memory failure is its own reason `memory-failed`),
  `windows/moveWiringCore.test.ts` (the wiring's pure parts: a callback owner only on the home host and
  only for a terminal record; a delete lists agents, the home's terminal windows and off-home
  records, never the Run window or a Run record; a close refuses a host not connected; an orphan's tab memory is forgotten before its
  record and a failure keeps the record; a keep records the home scope's terminal windows and throws
  with no home location), `windows/keepDelete.wiring.test.ts` (a keep through the production deps over
  the real recorder and store: a failed insert, a remote directory stored as a relative path, and a home
  location that no longer resolves each refuse with nothing removed and nothing half recorded),
  `windows/terminalRecords.test.ts` "keptAtHome" (all or nothing; a failure after a move is still only
  logged), `ipc/projectsRemotePath.test.ts` and `shell/remoteAddDialog.test.tsx` (a relative remote path
  is refused at add and edit, an edit before anything is closed), `windows/moveIpc.test.ts` (moves, deletes and merges run one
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
- **Naming projects, a first window, and a terminal moved to a project on another host** (FR-23;
  ARCHITECTURE.md "Moving Windows Between Projects", "Windows on Other Hosts"). Main:
  `windows/projectLifecycle.test.ts` "projects:rename" (a listed and a name-only project renamed to one
  trimmed line; a bad name, no project and an unknown project refused, changing nothing);
  `store/projects.test.ts` (every legacy remote label relabeled; a name the user gave never, across
  launches); `store/projectMeta.test.ts` (a homeless project renamed in place; a located one is not
  renamed there); `windows/createWindow.test.ts` "a name-only project is located by its first window"
  (a terminal places it as a home window; an agent waiting for approval keeps it located; a refused
  window makes it name-only again; an unknown host refuses before anything is placed);
  `windows/moveWindow.test.ts` (a mux terminal window moves into a project homed on another host and is
  that project's window there; one showing an agent first has the agent taken out of the window, and
  the agent arrives as a tab on its own host; a view that cannot be taken out refuses the move with
  nothing moved). Renderer:
  `shell/manageProjectAgents.test.tsx` "Rename a project" (main's rename, nothing closed; a double-click,
  F2 and Rename… open it; main's refusal shown) and "A project with a name and no tab yet: its folder"
  (Choose folder… asks main for its first terminal and the project opens; a refusal stays in the dialog
  and the project stays listed; see "Projects as names in the UI"), `windows/windowMove.test.tsx` (a
  terminal window and an agent window take any target; the moved tab is named only at the target's
  home), `windows/moveWorkspace.test.tsx` (another host's project enabled for a terminal window and
  for one that runs a harness: main decides, nothing is refused in the renderer), `workspace/terminalWorkspace.test.tsx`
  (the empty strip; it now offers New terminal, New agent… and New terminal in another folder…, see
  "One create path"). Mutation-checked: 15 rules, each failing a test (the legacy-only
  relabel, rename validation, the homeless-only rename, the locate, unlocate and approval-pending rules,
  the terminal move to another home, the agent split taken out first, the target kind in the list and the dialog,
  the moved tab id, the empty-strip button, F2 and the Manage first-window entry, now Choose folder…). End to end:
  `tests/e2e/project-names.spec.ts` (`npm run test:e2e:projects`, the built app, a remote project at a
  loopback port nothing listens on; its restart case fails with the old launch-time relabel). Not
  covered by a test: that the main wiring's rename closes no session (it calls `updateProject`, never
  `projects:update`).
- **Moving windows between projects, renderer** (FR-23; ARCHITECTURE.md "Moving Windows Between
  Projects", "Renderer side"). `src/renderer/windows/windowMove.test.tsx`: an agent, a home mux and
  an off-home tab each name their window (a pending agent, an unlisted window
  and a host that is not connected are disabled with the reason); the targets (a project of another
  host and a name-only project both take it); the follow-up of every refusal reason
  (`exited` Refresh tabs, `target-exited` Choose another project, `run-window` none) and the renderer's
  sentence for a blank message; Refresh tabs reading and committing the scope; the window refusals
  (including `run-window` and `exited`) remembered per tab until the topology or status object is
  replaced, a target's (`target-exited`) never; a drop's follow-up for an older daemon
  (Open Hosts for a window on another host, Reconnect to update at the home);
  a failed call as a `failed` refusal; the apply after a move showing the window in exactly one strip in
  every render (the target's topology answering late), the tab's name following it and a moved agent's
  tab leaving the source. `src/renderer/windows/moveWorkspace.test.tsx` (the real `TerminalWorkspace`):
  the item after Move right; the dialog with nothing chosen, a project of another host enabled (for a terminal window and for
  one that runs a harness), a name-only target; the move with
  both scopes read again and the success toast; a new project created first; each of main's twelve
  refusal reasons with its sentence and follow-up; Refresh tabs closing the dialog and reading the scope;
  Choose another project keeping the dialog with the refused project disabled with the reason and the
  choice cleared; a first-tab, `run-window` and `exited` refusal then disabling the item with main's
  reason; a drag onto a project (success toast; a project of another host asked of main like any other; a refusal and
  a disconnected host told with Reconnect; `target-exited` offering Choose another project, which opens
  the dialog; `exited` offering Refresh tabs; its own project a no-op);
  New project… created once (a retry after a refusal creates nothing more and targets the same
  project; a failed create keeps the name); the neighbour shown after a dialog move and after a drop
  (taking the keyboard), and after a drop that resolves while the keyboard is in the All projects area
  (shown, no focus request, the keyboard left there); a drop of a tab no longer in the strip said; the
  drag ended by an unmount and by a page drop; a held new tab opened only once the workspace is
  connected, and dropped with a toast after 10 s. `src/renderer/workspace/unifiedTabStrip.test.tsx`: a
  tab that can never move starts no window drag, a movable one does, and the drag ends when that tab
  leaves the strip.
  `src/renderer/shell/manageProjectAgents.test.tsx`: Manage projects rows (Merge into…, Delete…;
  no host chip, code, host or user, and no Edit of their own), the name-only section, the orphans footer,
  the Add project menu and the folder list with Change… (see "Projects as names in the UI"); Delete (HT12: the windows counted, nothing chosen,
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
  ACTIVE project whose provider records every call: every handler that can act through a provider
  (provider reads, beads writes, Download, terminal and mux topology calls) refuses a request that
  names no project, scope or location `address-required`, main never asks which project is active,
  and a request marked `onScreen` is refused like any other; a named project is served by that
  project; main registers only the listed channel families (no terminal control surface and no
  session inventory beside the mux). `electron/main/ipc/addressing.static.test.ts` lints a sample
  through the repo's real ESLint config (`activeProvider` is an error in every file, the IPC entry
  included) and checks the source: no file under `electron/` holds the name; the IPC entry never
  reads the active project; the resolvers take a required id; no channel reads an on-screen
  marker; no provider, Download, terminal or mux topology request has an optional project; the
  renderer API's only optional projects are the two consent calls; no file in main, preload,
  shared, renderer, e2e or scripts names an on-screen form (only the refusal test sends it); the
  preload bridge exposes exactly the renderer API's groups; every e2e and script call passes its
  project; and only the listed modules read the active project. Renderer: the content, Explorer,
  row-menu, settings and terminal suites assert each read and terminal call carries its project.
- **Panels by location** (ARCHITECTURE.md "Panels by
  Location"; FR-21). Main: `projectMeta.test.ts` (adoption stores the default once, keeps a stored
  and a newer build's mode, writes only the meta table), `locations/panelLocations.test.ts` (listing
  adopts and adds the home; a project this build adds follows; a store failure lists defaults; a pin
  equal to the home is `pinned-home`; a pin on another host where the project owns a record is
  accepted and stored with its host; a pin the project does not own is refused `project-mismatch`
  on the home's host and on another, also where another project owns a record, and stores nothing;
  a pin on any host is the shown location; `pinnedElsewhereOf` answers only a pin on another host
  than the home's; malformed settings),
  `locations/service.test.ts` (a pin is owned; a removed project's pin is not; the stored folder of
  a terminal on its project's home host is owned, one inside the home is the home, one whose host
  is not the home's or whose project is gone is not),
  `store/folders.test.ts` (the distinct places of the stored terminal folders, read only),
  `windows/terminalRecords.test.ts` (a listed terminal window carries its location),
  `ipc/panelPresenceWiring.test.ts` (the real `registerIpc`, a real `SessionManager` of fake
  providers and an in-memory store: a pin on another host accepted and stored, one not owned
  refused; held through the presence there, kept when the home goes down, ended by that
  presence's disconnect and close, held again after it reconnects, not held while there is no
  connected presence; a hold of a location the project does not own refused; `nav:set` connects
  the host of a pin on another host, once and with a recorded window's folder when one names that
  host, and never for a pin on the home's host or for following; "a panel location too broad to
  watch is held read-only", with a provider that records every directory it is asked to watch:
  `/`, the home directory of the app's own host, an ancestor of the project's folder and of
  another project's folder on that host are held with no watch asked and the hold answers
  `unwatched`; a project folder on one host says nothing about that path on another; an ordinary
  directory is watched as before; on a host whose home is not known a directory of fewer than
  three segments is not watched and three are; a pin on such a directory is stored and held with
  no watch; a session's own folder is watched whatever it is; a too-broad location that is a
  connected project's own folder hears that project's watch; the floor is asked again on every
  hold and a changed verdict keeps the one reference; a read-only hold ends on the same edges and
  a selected worktree outside it is still watched; the app's session manager is given the project
  store's folders),
  `src/shared/paths/directoryFloor.test.ts` "isTooBroadWatchRoot" (each rule of the floor, and
  that the segment rule applies only where the home is unknown), `locations/service.test.ts`
  "projectRootsOnHost" (the folders of the projects on one host; a project whose host does not
  resolve names none),
  `providers/sessionManager.test.ts` "panel location hold" (a rooted watch held only on the home's
  host while connected; replace and null; one watch for two projects; released with the home on a
  plain disconnect, `close`, `reconnect` and `closeAll`), "a panel location too broad to watch"
  (with no project store: the root, the home directory, an ancestor of a held home; a store that
  cannot list leaves the other rules in force) and "a panel hold on another project's
  home" (A holds B's home before B connects, and across B's reconnect: B's primary is its FULL
  source with git state and beads), `locations/locationManager.test.ts` "a full source takes over a
  rooted primary" (both orders, an in-flight rooted subscribe, the home leaving and returning,
  hand-off preferring a full source, a failed takeover retried), `locations/sftpBorrow.test.ts` (a
  project lends its SFTP only for its own host key and only while connected; the first lender in
  `lenderOrder` (home sessions in `listOpen()` order, then presences on other hosts, none twice),
  never a preference for the caller; none connected refuses
  `location-read-unsupported`; the lender resolved again per read; a stream destroyed mid-read
  leaves no partial file), `ipc/locationAddressing.test.ts` (`watch:hold-panel-location` resolves
  the project's own location; a note naming another project's location writes nothing;
  `files:save-as` by location resolves the location again after the dialog, refusing when the
  lender went and using another lender when one is left; `notes:list` by location over a real
  in-memory db lists only the notes taken there, attaches each away note's location, and lists
  nothing for a location with none of the project's notes; the Markdown export names an away
  note's directory), and T14 in `step4Migration.test.ts` extended to adoption on
  every vintage and variant (old tables row for row, the variant's default, idempotent, files
  unchanged). Renderer: `workspace/navigationStore.test.ts` (the shown location per setting, on the
  home's host and on another: an agent window, a recorded terminal window on another host with
  main's location or the same rule, a tab that waits for its host, a terminal on the home's host
  by the folder it was started in, a pin on another host; a change of the terminal records, the
  kept folders or the topology recomputes the value; the presence that reaches a location and when
  it counts as reachable; the locations a project's windows are at; A to B to A commits only pairs
  of a project with its own location; no set when nothing changed; home reads through a connected
  project first, a location on another host by location only through the presence there; UI
  memory per project; the file imports the terminal windows store before the navigation value, so
  the import cycle the state module avoids fails it), `workspace/panelDataSync.test.ts`
  "panel data by location" (a shared home stays loaded; following holds, keeps resident and re-reads;
  the home is never held and nothing on this computer is reached through another host's presence;
  a pin is held again on every edge into `connected`; eviction; watch routing and the cross-project
  copy; a connect edge re-reads a location another project kept live) and "a location on another
  host is live only through the presence there" (nothing loaded or held until that presence is
  connected; its drop clears only its location, tears nothing of the project down and sends no
  release; `connecting` and `reconnecting` send no release; the home's host going down leaves it
  loaded and held and its return reads only the home; moving off releases, moving to an unreachable
  location releases the old hold and holds nothing; a pin there with no tab and with the home's
  host down; a terminal tab on another host and on the home's host; a window closed while its
  location is not shown evicts the kept data; a presence connected before the sync starts loads
  its location and nothing of a project) and "a panel location main holds with no watch" (main's
  answer recorded for the location held, dropped when its presence goes down and when the panels
  move to the project folder; a watched location and a main that answers nothing record nothing;
  an earlier hold's late answer is not recorded), `workspace/panelStates.test.tsx` "the offline
  state of the location the panels show" (which states are down; the home's host follows the
  project's own presence whatever another host does; another host follows the presence there, with
  that host's name, main's reason and a Reconnect of that presence) and "the connecting state of a
  shown location on another host" (connecting and reconnecting, only for a presence on another
  host; the host and directory named; nothing once it is up or down),
  `worktree/worktreeStore.test.ts` (away from a home the root is the default and survives a failed
  list; `selectionBase` is null for the default selection, so a linked worktree location whose git
  list starts with the main worktree sends no base and neither does a home that is a linked worktree;
  only a chosen worktree that is neither the default nor the root is a base, kept across a reload),
  `workspace/panelDataSync.selectionBase.test.ts` (the real projects, session, navigation, worktree,
  beads and changes stores over a faked bridge: a home whose root git spells differently and a home
  that is a linked worktree read and write beads at the project root and reload on an untagged
  `.beads` event; a home no connected project is at, shown by a connected project, is read and told
  its selection by location while its own project's reads would fail `session gone`; the same for a
  home on another host, only while the showing project's presence THERE is connected and whatever
  its own host does; show, hide,
  show with a chosen external worktree tells main the selection again, so the extra watch main
  ended with the panel hold resumes),
  `locations/refusal.test.ts` (each of main's typed location refusals, as thrown and as Electron
  passes them, is a refusal; a failed read at a served location is not),
  `locations/LocationChip.test.tsx` (name, mode and fill, the pinned tooltip, the menu's settings,
  one announcer that ignores a project switch, the announcer outside every panel and still in the
  document when the owning chip's panel is detached, "Pin to" with the project's locations on every
  host, the host named for one elsewhere and the pin sent with its host, a location on another host
  named by that host and never by the project's own; a shown location main holds with no watch
  says "not live" on the chip, in its name and tooltip and in its menu, and only for the location
  shown),
  `workspace/panelsByLocation.render.test.tsx` (A to B to A through the real Changes, Workgraph and
  Explorer panels: no committed frame shows one project's data beside the other's id; reading the
  project from `projectsStore.activeId` instead is not caught, as both stores update in one batch in
  jsdom), `workspace/panelsByTab.crossHost.render.test.tsx` (one project, tab A on the home's host
  and tab B on another, through the real navigation value, `panelDataSync` and panel stores over a
  fake bridge that answers tab A's location only through the project and tab B's only by its
  location: every committed frame and every later DOM change of Changes, Explorer and Workgraph
  shows only the active tab's location's data; the hold names only tab B's location; with the other
  host down its tab shows that host's block and no data, tab A is untouched, Reconnect asks for
  that presence, and its return reads and holds again; the home's host down leaves tab B's data;
  with the other host on its way its tab says it is connecting, with no data, empty list or
  error, and the project's own presence on its way shows no such block), `content/locationUnavailable.test.tsx` (a tab at a location main refuses, by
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
  skipped, absent or empty PATH, the fixed tool list) in
  `electron/main/setupCheck.test.ts`; in `src/renderer/shell/welcome.test.tsx` the welcome shown
  only once the project list has loaded with no projects and no dismissal, dismissal persisted
  under its key (restoring it is in `topBar.test.tsx`), the check's loading, result and error
  states with Check again and Retry, the
  tool tones (git needed, the rest optional; exactly the five tools, none for terminals), Choose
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
  clearing the search before closing, tags by when a change takes effect, no terminal backend
  row whatever the profile stored, a row
  component for every catalog row, the confirm before Cockpit mux persistence is turned off,
  Reset, a refused number with the old value kept
  and Escape restoring it without closing the dialog, saving on blur, the font stepper from an
  out-of-range stored size, the footer's failure with Retry and its file path with Reveal, the
  danger zone with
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
  `src/renderer/explorer/treeWalk.test.ts`; the Explorer in jsdom (no listing, error or log line while the project's own presence is `connecting`, one listing at `connected`, also with no worktree selection, a filter finding files in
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
  `src/renderer/workspace/unifiedTabStrip.test.tsx`. These were checked by reverting the code and
  seeing the test fail. jsdom has no layout, so the collapse tests stub element widths. Checked
  once in the built app (isolated profile, not a repeatable script): the actions in the headers,
  one header height, the strip and pane actions in the terminal header, the tab menu from
  Shift+F10, and no header clipped in a 760px window; that run used a terminal backend since
  removed, so the mux strip's pane actions there were not part of it. Not verified: every group
  width, a drag and drop between groups in the running app (the tests move panels through
  Dockview's API), the popover's position near a window edge, the mux strip with live terminals,
  and remote projects.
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
  Graphviz output, in `graphvizColours.test.ts`; terminal themes, selected text and High Contrast's minimum contrast ratio in
  `xtermAdapter.test.ts` and `wtermAdapter.test.ts`; the terminal palette's stylesheet defaults
  in `styles.contrast.test.ts`. The built renderer was drawn in plain Chromium with a
  stubbed `window.api` (the picker in four schemes, with Match the system on, keyboard focus and
  an arrow-key pick, and the shell in two). Not verified: a run of the built app (startup without
  a flash, a live system switch, the Logs window), Graphviz and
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
  an inner handler already took, and stops the one it takes. In `electron/main/menu.test.ts` (the macOS and
  the other template): no `role: 'close'`, the one Cmd/Ctrl+W item never closes the main window and closes a
  secondary one, Quit and the Reload removal unchanged; `isMainWindowPredicate` (what `index.ts` passes the menu)
  is true only for the current main window, read on every call (macOS `activate` makes a new one), and a Cmd/Ctrl+W
  click with it and the main window focused closes nothing. Mutation-checked: 46 of 47 queue-key rules fail a test
  (the one survivor is `holdQueued`'s own busy check, equivalent because every caller checks first or its button is
  disabled), 12 of 13 agent-tab Cmd/Ctrl+W rules (the survivor, the active tab being an agent, is equivalent: the
  body's id check already excludes a terminal tab) and 5 of 5 menu rules (a predicate that is always false fails).
  The one line in `index.ts` that wires the predicate is not under test. Not verified: any of it in the running app (the renderer-before-menu key order on macOS
  is Electron's, relied on by the mux's existing Cmd+W), a real steer of several joined messages (the host side
  is `queue-send-all-now`, built separately), Linux.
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
- **Auto as the default of a new session** ([agent-pane-controls.md](design/agent-pane-controls.md)
  "Permission modes", "Antigravity (agy) levels"; [DESIGN.md](DESIGN.md) "Agent permission defaults (persisted
  data)"): the reading rule in `src/shared/agent/permissions.test.ts` and `electron/main/config.test.ts` (a valid
  stored value is kept exactly, at load, after an unrelated save and at the next launch, its Codex
  reviewer never filled in; an unrelated save on a file with no key, or with a harness missing, writes Ask for
  what was missing; no key, no entry for a harness, a string, `null` or an unknown value, and a settings file that
  cannot be read, are Ask on that harness; a new profile's first file records Auto and that Auto is then a stored
  value; an established profile with no file or no key reads Ask and nothing is written at its load; a file an
  older build's save erased the key or `agy` from reads Ask at the next launch and under a running app); the
  one-time conversion in `permissions.test.ts` (`convertOldPermissionDefaults`: only the earlier default, per
  harness, nothing unstored) and `electron/main/agent/permissionDefaultsMigration.test.ts` (a stored Ask becomes
  Auto with the file as it was kept beside it at 0600 and the marker set; other choices, a new profile, no key and
  a bad shape leave the file byte for byte, make no backup and set the marker; it runs once, an Ask chosen
  afterwards stays, an erase by an older build afterwards leaves Ask; the save merges into a fresh read; an
  existing backup is never written over; an unreadable file is never converted; a failed write, backup or marker
  leaves the marker unset and the file as it was, and the next start converts; a commit that fails after the
  write says in its WARN that the file was converted and names the backup; the marker as a row of the real
  database, rolled back with its transaction; where main calls it, read from `electron/main/index.ts`); the
  confirm rule in `permissions.test.ts`, `electron/main/agent/ipc.test.ts`, `consent.test.ts` and
  `electron/main/ipc/settingsConsent.test.ts` (an Auto-review in force needs no confirm and another
  default saves beside it; going back to it needs one; `settings:set` refuses every dangerous default, the
  shipped one included; a dangerous pick in a pane still needs `confirmed: true`; agy Auto needs none); the
  launch in `brokerManager.test.ts` and `agyManager.test.ts` over the real helper (a new Codex session under the
  shipped default sends `auto_review` and records it, a manager with no Preferences reader starts at Ask, a
  session with no record resumes with the strictest values, a session started under a stored Ask keeps its
  record under the shipped default; a Claude view with no mode and no record
  restarts at Ask; a new agy session is set to Auto and its record kept on a reattach; an agy session with no
  or an unreadable record, a resume and a fork are Ask); the fallbacks in `host/claude/adapter.test.ts` (a
  refused Auto at start is Ask with a notice and the start does not fail; a later report of Auto still ends the
  session; a refused pick is thrown) and `host/agy/adapter.test.ts`, `adapterRules.test.ts`, `policy.test.ts`
  over the fake agy (Auto offered only when listed, set by `session/set_mode` and never a config option, no
  start notice for raising agy's own Ask; not listed, refused and the older helper's refusal are Ask with their
  notices, and a refused level is not set again by a later re-assert; the unrequested-mode rule with Auto;
  nothing watched at Auto; the request card naming
  `BypassSandbox` and the Auto review decision); the helper in `agent_agy_contract_test.go` (`auto` forwarded
  with rebuilt params, another mode id and a key beside it refused, `mode` by config option still refused);
  Preferences in `agentPermissionDefaults.test.tsx`, `settingsConsent.test.tsx` and `settingsDialog.test.tsx`
  (a profile holding the shipped default shows Auto on every agent as saved, no value shows Ask, the Pi line,
  agy's Auto option with its description, the value in force not asked about again, Reset and Reset all from a
  stored Ask asking before Auto-review), and `agyHeader.test.ts` (Auto's tone from the one constant, the picker's
  Preferences note, the consent text).
  Older builds: the fixtures of `npm run test:compat` store permission defaults (Ask on all three; Plan, a
  read-only pair and Accept edits; a file with no `agy` entry), each older build's own settings save runs on
  them, and `step4Migration.test.ts` (reopen phase) then reads the file with this build and runs the conversion
  with its marker in that profile's database: every harness is the value the older build left or Ask, never an
  auto mode, and only a stored earlier default is converted. The builds before the defaults existed drop the
  whole key there, the one before agy's default drops `agy`, and the latest release keeps all three and writes
  Ask for an absent `agy`.
  Mutation-checked, one at a time, 73 of 73 failing a test (five survived a first run and got their test: a
  Claude restart with no record at the shipped Auto, the confirm asked again for the value in force, the
  consent text without Auto's description, a manager with no Preferences reader starting at Auto, and a save
  normalizing as a new profile, which wrote Auto for a default the file lacked). The 39 of
  the reading rule and the conversion: an erased Claude, Codex and agy default reading Auto (in the unit tests
  and, for Claude and agy, in `npm run test:compat`), a reviewer filled in, a stored value replaced, a new profile
  not recording Auto, the new profile's Auto winning over a stored value, an established profile reading Auto,
  and each of `ConfigStore`'s three reads (first read, changed file, save) normalizing as a new profile;
  the conversion taking an unstored Claude or agy value, any Codex reviewer, sandbox or policy, not an explicit
  `user`, dropping the other harnesses' values, converting to Ask; the marker not checked, no backup, a backup
  written over or readable by others or made after the write, no rollback, the marker written after the backup,
  no marker when nothing converts or the file is unreadable, a write that bypasses `ConfigStore.save`, a failed
  commit after the write told as "the file is as it was", a marker
  outside the transaction or under another key, main not calling it or calling it after `registerIpc`; the
  manager's and Preferences' missing-value fallbacks; and the refused agy level kept as the view's level. The
  other 34: each shipped value, both confirm-gate comparisons, `settings:set` letting the shipped Auto-review
  through, agy Auto as a stored default and its tone, the four `brokerManager` fallbacks, the agy offered check,
  start fallback, picker list, older-helper notice, start notice, watched kinds, mode rank and both card facts,
  the Claude start fallback, the Codex no-values start, the helper's `acpAgyTable.modes`, the three Preferences reset
  rules, the tone baseline, the strict patch's absent agy and the Pi line. Not verified: anything in
  the running app, the conversion at a real startup included (its call site is checked by reading the source,
  the function against real files and a real database); an older build reading a file this build converted,
  beyond the latest release's normalizer (Claude `auto` and the Codex reviewer kept, agy `auto` read as Ask);
  a real Claude, Codex or agy under the default (agy's real behaviour at Auto is the 1.6.4
  probe recorded in [agent-harness-inventory.md](design/agent-harness-inventory.md), not this adapter against
  it); a Claude binary or account that refuses `auto` (the fake refuses it); a Codex whose requirements forbid
  the reviewer or that refuses `auto_review` with another error text (the start then fails, closed); a remote
  host and its helper.
- **A resumed conversation's own level, and the one-time notice of the conversion**
  ([agent-pane-controls.md](design/agent-pane-controls.md) "Permission modes", "Start options";
  [DESIGN.md](DESIGN.md) "Agent permission defaults (persisted data)"). The resume rule: the pure rule in
  `src/shared/agent/startOptions.test.ts` (only Claude and Codex keep a level; a recorded level that is not
  dangerous is the start's, whatever the default; a dangerous one is kept only when it is the Preferences
  default as a whole; otherwise each dangerous value becomes Ask's, the others stay, both levels are named and
  no value is looser than the record; a record of another harness's shape is no record; a resume naming the
  Preferences default gets explicit values with no confirmation, a new session naming it still gets none; an
  agy resume takes only Ask); the record by harness session in `electron/main/agent/permissionRecord.test.ts`
  (the stored key form; harness, session and host each tell entries apart; at most `limit` entries, the one
  written longest ago leaving first across app runs; an entry written again is the newest wherever it stood and
  drops no other; a longer file is cut at the next write; the record by agent id is never bounded or reordered;
  an unreadable file makes every entry unreadable and is not written over); the manager in
  `electron/main/agent/brokerManager.test.ts`, "a resume of an earlier conversation starts at the session's own
  recorded level", over the real helper with the stand-in codex (what a session ran with is kept under its
  thread id, outlives its closed tab and is what a resume under a new agent id sends in `thread/resume`; no
  record is the Preferences default; a recorded Full Access under another default resumes at Ask, says so in
  the pane, and Ask is its record from then on; the same level as the default is restored with no notice; values
  the start names win; an entry or file that cannot be read is Ask with its notice; a new session reads nothing
  and Pi and agy keep and read nothing) and over a stub helper (a Claude resume in its recorded mode; a recorded
  bypass restored only under a bypass default, else started without the bypass flag at Ask with the notice; a
  named level wins over a recorded bypass and nothing is said; a session is recorded when the live stream names
  it with no settings event after; a failed start leaves no notice behind); `agent:start` in
  `electron/main/agent/ipc.test.ts` (a resume naming no approval hands the manager none; one naming the
  Preferences default hands its values; a dangerous other one still needs the confirm); the dialog in
  `src/renderer/agent/AgentLauncher.test.tsx` in jsdom (an earlier Claude or Codex session shows "As this
  session had it" with its note and names no approval; a new session has no such choice; choosing
  the default there is named, with no confirmation, a dangerous default included; another dangerous level still
  asks; going back to the session's own level sends none again, and a default chosen for a resume is not sent
  for a new session) and the ended pane in `AgentPaneLeaf.test.tsx` (Resume sends exactly project, harness, folder, title,
  place and the session: no approval). The notice: `electron/main/agent/permissionDefaultsNotice.test.ts` (what
  the conversion's marker says: only `converted` naming a known harness, the backup only as a plain file name;
  due with the folder; recorded as shown before it is handed out, held for that run until dismissed, never in a
  later run; a marker that cannot be written gives no notice and a WARN with the content and no path; a read
  that throws gives none; over the real conversion and the real table: one converted harness told once with the
  backup that exists beside the file and no key in `config.json`, nothing for a new profile, other choices or an
  unreadable file, a profile converted by an earlier build told at its first start with this one; the wiring
  read from the source: the two rows, the settings folder, nothing at startup), the two channels in
  `ipc.test.ts`, the banner in `src/renderer/settings/permissionDefaultsNotice.test.tsx` in jsdom (each
  converted agent by its picker's names, the backup and folder, where to change it; no backup line without one;
  Dismiss removes it and tells main; Preferences… opens the Agents page and ends it; nothing shown when main has
  none, when the read fails or when main does not take the dismiss) and its place in the shell in
  `src/renderer/shell/appShellChords.test.tsx`. Older builds: `npm run test:compat` writes the record by harness
  session with this build's own writer before each older build runs, and the reopen phase asserts the file byte
  for byte and reads both levels back; after the conversion on the file the older build's settings save left,
  the notice over the same database is due exactly when something was converted, names exactly those harnesses
  and a backup that exists, and is never due again.
  Mutation-checked, one at a time: 58 of 59 failing a test, the other one having no effect by itself (the
  order of "named level, else record" while the record is not read for a start that names a level; with that
  guard removed as well it fails three). Five survived a first run and got their test: the record not kept when
  the session is named with no settings event after, the record read for a start that names a level (its notice
  told), a rewritten entry keeping its place, a notice for a marker with another outcome, and the stored key
  changing form. The 31 of the resume rule: the record ignored, not kept, keyed without host or harness, read by
  Pi and agy, read for a new level's start; an unreadable record as the default or with no notice; a dangerous
  level always or never restored; the whole Ask preset in place of the per-value rule, and each dangerous value
  kept (reviewer, policy, Claude's bypass); the withheld notice not told or left behind by a failed start; a
  resume's named default left to the record, a new session's named default made explicit; another harness's
  shape read; the four dialog rules; the bound never applied, applied to the record by agent id, and the
  rewritten entry. The 26 of the notice: each `convertedOf` filter, the shown-marker not checked, not written,
  a failed write still showing, no hold for the run, Dismiss not ending it, a read error thrown, the folder in
  the WARN or missing from the notice, the marker under the conversion's key, another folder, both handlers,
  the banner's seven rules and its mount. The 2 of the compatibility checks: the file changed after the
  snapshot, and the key's form. Not verified: anything in the running app (the banner, the dialog choice and the
  pane notice were run only in jsdom, with no screenshot); a real Claude or Codex resumed at a recorded level
  (the launches ran against the stand-in codex and a stub helper); a remote host, where the key's host id is the
  host record's; the notice at a real startup after a real conversion (its wiring is read from the source).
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
- **Change directory (`/cd`)** ([agent-pane-controls.md](design/agent-pane-controls.md) "Change directory"): the
  path text and its parse (`src/shared/agent/changeDirectory.test.ts`, `src/renderer/agent/changeDirectory.test.tsx`);
  main's resolution and consent (`electron/main/agent/changeDirectory.test.ts`; `ipc.test.ts`
  "agent:change-directory": an unapproved directory answered with its real path and nothing moved, a link moved to its
  real path, a real path the host's `cd` would refuse refused before an approval is asked for, the manager's own
  consent check, the manager's real-path check in its lock refusing a directory that became a link to such a name
  after main's first look, a remote session resolved on its host with its `~` never guessed); the host's
  `parseCommand` (`src/shared/agent/hostProtocol.test.ts`: only an absolute path, taken as sent: one that trimming
  would change is refused); the host (`host/sessionChangeDirectory.test.ts`: the op only while idle with nothing waiting or queued and not during a rewind
  apply, a compaction or a goal change; the latch refusing every command but `stop` and `cd`, a `cd` to the same
  directory getting the first answer, one elsewhere going to the harness only once the first moved, a refused one
  leaving the earlier move owed; a stranded move stopping the session with a notice); Claude's `set_cwd`
  (`host/claude/adapter.test.ts` "/cd": offered only over a helper with `setCwd`, the path alone, trust never
  accepted, a move elsewhere or without the transcript moved back, a move back not confirmed `ChangeDirectoryStranded`,
  the directory it is in answered as done); the manager over the real helper with a stand-in `claude` and `codex`
  (`brokerManager.test.ts` "/cd": for both harnesses the restart at the RESOLVED root under the same agent id resuming
  the session, and a resume naming the old directory reaching that broker; Codex's idle check after the awaits (a turn
  started during the authorization is not cut); consent, busy, same-directory and trust refusals changing nothing;
  something waiting or queued, an unturned fork, a restore in flight and a directory gone refused before the binary is
  asked; a stop failing once tried again; a stop that keeps failing leaving the session listed, restored and remembered
  in the new directory, latched, its resume reaching the one broker, and the same `/cd` finishing it; `/cd` back to the
  old directory being a move, and Restart after the binary ended starting where it moved; a move not answered in time,
  and one whose view's connection closed, reported unknown and finished by the same `/cd`; an unanswered move not
  listed as the session's directory, and an unanswered second move leaving a confirmed first one owed; the move's own
  longer answer time; a view whose link is not attached refused; a Claude session with no conversation not moved first
  and started in the new directory without a resume; the session's own permissions carried over, never the
  Preferences default: Claude set to `default` under a bypass default restarts in `default` with no bypass allowed,
  Codex set read-only under a never-ask, full-access default resumes read-only, and a Codex view showing no
  permissions with no record resumes with the strictest values and says so (reached only by a view without the
  setting)); main refusing `/cd` for Pi and agy before consent is asked (`piManager.test.ts`, `agyManager.test.ts`
  "no /cd"). Mutation-checked, each failing its test: the relaunch on the Preferences default instead of the
  session's permissions, the strict fallback flag dropped, the host's `parseCommand` trimming the path, main's
  real-path check in the lock removed, the capability gate removed, the idle check without `link === 'attached'`, an
  unconfirmed move counted as the moved root, an unanswered second move overwriting a confirmed one, a Claude session
  with no conversation moved first, the holder lookup keyed by root again, an unanswered move or a
  closed connection reported as a refusal, the move on the default answer time, no stop retry, "already there" with a
  move owed, the listing's moved root, Restart's moved root, the relocation not ended by a start, the tab memory
  written only at the restart, the host's same-directory join, the host dropping the owed move on a refusal, the
  stranded move not stopped, the adapter ignoring the move back's answer, the relaunch or the `cd` op on the text asked
  instead of the resolved root, the idle check without waiting requests or without the queue, the fork and restore
  guards, each of the host's rewind, compaction and goal guards, the directory check before the move, Codex's
  re-check, and main's real-path check before the approval. The agy stop notice's `warn` level is pinned in
  `agyManager.test.ts`. Not covered: an app restart while a move is owed (see the design's residuals).
- **Restart in place (`/restart`)** ([agent-pane-controls.md](design/agent-pane-controls.md) "Restart in place"): the
  rule and its words (`src/shared/agent/restartGate.test.ts`: a running Claude background subagent is a `background`
  blocker, a foreground or ended one is not; `restartCommandBlockedText` for every blocker); the pane
  (`src/renderer/agent/restartCommand.test.tsx`: the parse, an argument refused, a session-listed `restart` replaced in
  the `/` list by the one pane entry while a namespaced plugin command stays; for every harness a typed `/restart` calls
  `agent.reload` and never `send`; refused while a turn runs with the text kept; main's refusal putting the text back,
  a consent refusal named; `imageAttach.test.tsx`: images refused with it, both kept); main's wiring (`ipc.test.ts`
  "agent:reload": consent checked again in main, an approval of another harness only, or one removed, refused with
  nothing restarted, a link restarted in its resolved path; T-CH10: the host pinned from main's record, a request naming another host refused before the manager is
  asked; `agentsOnAnyHost.test.ts` T-CH3: on another host, through the real IPC, that host's approval and that host's
  live session only); the manager over the real helper (`brokerManager.test.ts` "/restart", stand-in claude and
  codex: same agent id, directory and session, a new process, the mode and the Codex sandbox kept, the Codex effort set
  again, the restart notice, never an "ended" in between and never `halted`; a Claude session with no conversation
  starting a new session id; refused, with nothing asked and the same process, while a turn runs, a request waits, a
  message is queued, a Claude background subagent runs, no view is attached, a restore is in flight, and when consent
  is refused; a Codex request begun during the authorization refused right before the stop; no view opened between the
  stop and the start; a start failing after the stop leaving the tab not running, not halted, with no stale notice,
  and Restart resuming it; an unturned fork forked again from its source); Pi (`piManager.test.ts` "a typed
  /restart": refused while running before consent is asked, then the same session id at the read-only level with its
  history and no prompt sent, and a Pi with no conversation starting a new id); agy (`agyManager.test.ts`: the same
  session loaded at its level with the chosen model set again and the old process gone; the session unlisted during
  the authorization refused with nothing stopped); grok (`grokManager.test.ts`: the same session loaded at Ask with
  one holder; refused while a background row runs; a grok terminal tab on the session refused with nothing stopped).
  Mutation-checked, each failing its test: the `relaunching` guard in `viewEnded` and in `attach`, the `beforeKill`
  re-check, main's first check, the Claude background blocker, `reapplyEffort`, the refork, the notice taken back on a
  failed start, a resume for a session with no conversation, the grok and agy holder checks, the session's own
  permissions (the Preferences default instead), the `/` list dedupe, the pane's blocker, the pane sending the text,
  main's consent check, and the pane's image refusal.
  Nothing changes under a stop-and-start (`brokerManager.test.ts`, `piManager.test.ts`, `agyManager.test.ts`,
  `restartCommand.test.tsx`): a permission change already sent when `/restart` or `/cd` is asked for, and one still
  held on its way (the manager's send held until released), is the one the new process runs with; a Pi thinking
  change and an agy model change on their way when the tool level or Skip permissions is picked are answered first,
  never lost; while a restart holds the agent a setting, a model change and a close are refused, and once it ran a
  close stays closed (no broker, no view); a close under way refuses a restart; a presence that ends, or a window
  moved to another project, while the restart runs gets no view back; an isolated run's quit while it runs stops the
  broker it started; the pane's model and setting pickers are disabled while its `/restart` runs and while a pick
  that restarts the harness runs. Mutation-checked, each failing its test: the wait for changes on their way in
  `/restart`, `/cd`, Pi's tool level and agy's Skip permissions; the old read of the permissions before the awaits;
  the refusal of a setting change; the close's refusal and its hold; the abandoned attach and its marks by
  `detachProject` and `moveView`; the quit's wait; the pane's lock and the hold of a restarting pick. Not killed: main's
  own effort re-apply going through the refused path (it runs once the hold ended in every run seen; it uses
  `applySetting` so a fast view cannot be refused).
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
  existence, the fail-closed listing, the history cap, `resolved` on prompt end, Auto withheld (since replaced: Auto
  is offered when the session lists it, see "Auto as the default of a new session"), detection off in a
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
  runs, while agy asks for an approval and while the view is still starting, each before consent with words naming
  what blocks it, and right before the stop when a turn began during the consent check, nothing stopped or written,
  each rule mutation-verified; the same rule in the pane by `restartGate.test.ts` and the Permissions picker block
  of `agyControls.test.tsx`: a restarting choice disabled with those words while the modes stay offered, a blocked
  entry sending nothing, a refusal shown without Electron's wrapper; refused without consent; agy gone before the record is written, the same agent and session ids, back out to a
  mode, Auto from a mode a plain `session/set_mode` with the record following, leaving Skip for Auto a restart
  without the flag at Auto, an unknown level refused from a mode and from Skip), every start that is not new reading the record (no record, an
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
  every agy level through `setAgyLevel` with the consent check, Skip and unknown values behind the confirm, Auto not),
  `harnessTerminal.test.ts`, `windows.test.ts` and `twoViews.test.ts` (no terminal view: refused before consent, on
  resume, in the window store, for a new or a resumed spec, and by the switch before anything ends),
  `AgentLauncher.test.tsx` (Antigravity listed, a new session only, no terminal path, the agy consent text),
  `agyHeader.test.ts` (the badge: none at Ask, unsafe at Skip permissions, un-asked, or an unknown label),
  `agentPermissionDefaults.test.tsx`, `permissions.test.ts`, `consent.test.ts`, `settingsConsent.test.ts` and
  `config.test.ts` (the Preferences default: Auto when nothing is stored, a stored level kept, Skip only with the
  confirm; see "Auto as the default of a new session" above). Of 63
  mutations of these rules after its review, one at a time, 62 failed a test; one survived because a second check
  catches the same case (the first offered-mode check when leaving Skip permissions; the view's own choices
  also refuse a mode agy does not list). A one-off check ran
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
- **Settings file shared between processes, single instance, the terminal backend constant**
  (docs/ARCHITECTURE.md "Settings persistence", "Single instance per profile", "Terminal
  backend"; docs/DESIGN.md "Terminal backend default"). [config.test.ts](../electron/main/config.test.ts):
  two `ConfigStore`s over one temp file stand for two app processes on one profile; a stale one saving
  an unrelated key keeps the other's change, interleaved saves of different keys keep every key,
  another writer's change is adopted and reported as `external`, an unparseable file is left as it is
  on load and copied to `config.json.unreadable-*.bak` before the next save writes, a file that turns
  unparseable under a running app changes nothing, a deleted file is rewritten from the settings in
  force. For a stored `terminalBackend` of either retired backend value, `cockpit-mux`, `"x"`,
  `42` and none: both stores have `cockpit-mux` in force, nothing is written at startup, a save
  writes `cockpit-mux`, and no warning names an outside writer's backend. The three retired terminal
  keys read as off and are gone after the next save with every other key and the consent records
  unchanged; `devEnv.mode` resolves `systemd-scope` and absent to the cap and an older build's
  uncapped value, `none` and an unknown string to `none`. [settingsConsent.test.ts](../electron/main/ipc/settingsConsent.test.ts): a
  `settings:set` naming a backend only saves (no control session closed anywhere).
  [atomicWrite.test.ts](../electron/main/atomicWrite.test.ts) (the one profile JSON writer): the
  exact bytes with no temp left, a whole replacement, the temp removed when the rename fails, a
  distinct temp beside the target per write and for two writers at once, the temp created
  exclusively.
  [settingsCatalog.test.ts](../src/renderer/settings/settingsCatalog.test.ts) and
  [settingsDialog.test.tsx](../src/renderer/settings/settingsDialog.test.tsx): no backend or retired
  terminal row or switch, a renderer pick is a plain save, Reset all writes no unlisted key.
  [singleInstance.test.ts](../electron/main/singleInstance.test.ts): the losing launch logs and quits
  and wires nothing; the second-instance handler restores and focuses, and is safe with no, a
  destroyed or a throwing window; `abandonStartup` logs, releases the lock and quits, even when the
  release throws (the `.catch` on `whenReady` in `index.ts` that calls it is not unit-tested).
  Mutation-checked: the backend no longer forced to `cockpit-mux`, the retired keys not forced off or
  not dropped on save, the older uncapped value read as the cap, a `settings:set` that closes remote
  control sessions, Reset all writing an unlisted key, the removed multiplexer back in the setup
  check. Not verified: anything against a
  real remote host or a real profile; the lock was checked once against the built app with two
  throwaway profiles (a second launch on one profile quit with its log line while a launch on the
  other ran), but focusing an existing window was not.
- **Isolated runs and the dev artifact check** (docs/BUILD.md "Run from source").
  [isolatedRun.test.ts](../electron/main/isolatedRun.test.ts): `AC_ISOLATED_RUN=1` is an isolated run
  only with a non-empty `COCKPIT_MUX_HOME`; a mux home or `COCKPIT_MUX_EPHEMERAL` alone is not; no
  other variable is read; `readIsolatedRun` removes the marker (and only it) from the environment it
  read, also a stray one of a run that is not isolated; `applyRunLogsDir` over a fake `app` moves Electron's logs
  path under the profile for an isolated or a `--user-data-dir` run and never for a normal one (also
  when Electron has no logs path); `createIsolatedQuitGate` holds the quit once and stops the run's own
  hosts only for an isolated run that has some, lets its own second quit through, bounds a stop that
  never ends and quits after a failed one. That `index.ts` calls these three with the one isolation
  value, and stops no terminal server at quit, is checked on its source text only. `npm run
  test:dev:supervisor`: a normal and a persisted launch carry no marker even when the caller's
  environment has one; an isolated launch carries it, a private mux home and a temporary profile; no
  launch inherits the caller's `REMOTE_DEBUGGING_PORT` (a pane of the dev app carries 9222), so an isolated
  run opens no debug port unless asked. Mux shutdown outcomes (`muxConnection.test.ts`, mutation-verified):
  a daemon's live-session refusal is `refusedProjectIds`, any other failure `failedProjectIds`, both WARN
  with the daemon's error, a refusal still releases its daemon's latch, and Settings words a refusal apart
  from a failure (`settingsDialog.test.tsx`). The helper's stderr lines "starting", "callback listening" and
  "clean shutdown" log at info, every other line at WARN (`helper.test.ts`).
  `npm run test:scripts` runs [test-check-mux-artifact.mjs](../scripts/test-check-mux-artifact.mjs)
  (the `predev` check fails naming `npm run mux:build` and the platform when `cockpit-mux/dist`, its
  manifest, this platform's entry or its binary is missing, and names the platforms the manifest does
  list; the newest manifest decides; an x64 Node on macOS looks for darwin-amd64, as the x64 Electron it
  installs does, and is told that building cannot help) and
  [test-process-table.mjs](../scripts/test-process-table.mjs). Mutation-checked (each seen failing,
  then restored): the marker without a mux home; the marker not removed; the quit gate without its
  isolation test, its own-host count test, its already-stopped flag, its `preventDefault`, its bound,
  or its catch of a failed stop; the logs path without its `if (own)` branch, without the
  `setAppLogsPath` call, or without the `--user-data-dir` rule; `index.ts` handing the gate a constant,
  the logs path `false`, or not calling the gate (these three only by the source-text test); the stray
  marker reaching `npm run dev`; an isolated launch left unmarked; the binary existence check; the
  oldest manifest deciding; darwin-amd64 told to run the build; the arch read as arm64 always. Not
  verified: the check under a real x64 Node (none on the test machine; the darwin-amd64 case runs
  with the mapping's inputs given).
- **Dev-environment cap** (docs/ARCHITECTURE.md "Dev-environment launcher seam").
  [envLauncher.test.ts](../electron/main/providers/remote/envLauncher.test.ts) over a fake transport:
  the scope wrap carries `MemoryMax`, `TasksMax` and `OOMPolicy=continue` and no bus denial; the scope
  probe runs in `sh`, `bash` and `zsh` against a fake `systemctl`, a fake `pgrep` and real
  `<pid>/cgroup` files and tells a daemon inside the unit (or below it), outside it, none and unknown
  apart (a cgroup that only starts with the unit's name is outside; the older bare `daemon=1` is
  never inside); the start-time wrap, run in all three shells with a fake `systemd-run`, starts the
  daemon in the scope when the unit is free and plainly when it is active; a host that cannot run the
  scope starts the daemon uncapped with a WARN; a free scope caps; only a daemon inside the unit gets
  `set-property` (a failed one only warns) and a "capped" line; a daemon outside it (unit held or
  free) WARNs on every `ensure()` with no `set-property` and no "capped" line; a scope held with no mux
  daemon, or with one that cannot be placed, WARNs and runs no stop, kill or `set-property`; an
  unreadable probe keeps the start-time cap and pushes nothing. [hostConnection.test.ts](../electron/main/providers/remote/hostConnection.test.ts):
  an `ensure()` that throws only warns and the host connects (also on a running host), the launcher
  gets only the host label, scope unit and transport, and a `terminalBackend` change runs no new
  `ensure()`. Mutation-checked (envLauncher, 14 mutations, each seen failing): the unquoted
  `daemon=?`, `daemon=1` read as inside (held and free), the cgroup prefix without its `/`, a child
  cgroup not counted, the unit's cgroup line dropped from the probe, `set-property` on an outside or
  unknown daemon, `set-property` skipped inside, the outside line logged as INFO, the held/no-daemon
  WARN dropped, the start-time plain branch dropped, the wrap back to a bare `systemd-run`,
  `OOMPolicy=continue` dropped; hostConnection: a backend in the ensure key, a throwing `ensure()` failing the
  connect. Not verified: a real host (the operator checks against a lingering systemd host and a
  scope held by a foreign process are not run here; the cgroup comparison ran only against fake
  `/proc` files, not a real systemd `ControlGroup`).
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
- **Typing over a long agent transcript** (ARCHITECTURE "Unified Terminal and Agent Tabs", "Agent pane
  rendering"): [transcriptRenders.test.tsx](../src/renderer/agent/transcriptRenders.test.tsx) mounts a real
  `AgentPane` over the faked bridge with a 50-turn Codex session (per turn a user message, a folded run of
  four steps with one nested step, a subagent marker and a Markdown answer) and counts renders through what
  each row draws (`RenderedMarkdown`, `SentImages`, the activity kind icons, `SubagentMarker`) and parses at
  `remark-parse`. Typing 11 keys (keydown, keypress, input, caret, keyup), moving only the caret (click,
  arrow key, select), and opening the `/` and `@` lists render no transcript row, no transcript and parse
  nothing (before the fix: 1100 message and 5500 activity-row renders for the 11 keys, two whole
  transcripts a key); a streaming delta renders only the growing message; an activity update renders only
  that row and its new sibling; a row's own update shows at once with its card's item count unchanged (1
  row); a nested step's update renders itself and the row it is under (2 rows), a step two levels down
  itself and both rows above it (3 rows). [rewind.test.tsx](../src/renderer/agent/rewind.test.tsx) takes a
  held rewind from running to idle and checks it is offered again with its own tip. 13 rules
  mutation-checked, each failing a test: `Transcript` unmemoized, `links`, `rewind` or `onEarlier` fresh
  per render, `useStableCallback` not stable, `Message` or `UserTurn` unmemoized, `ActivityRow` comparing
  only its item or its props by default, `ActivityGroup` never re-rendering or not comparing each item's
  identity, `sameSubtree` not recursing, the `rewind` memo not following what holds a rewind. Timing in the built
  app (isolated profile and mux home, faked agent IPC, a 156-row transcript of 17,300 nodes and 1,196 `pre`
  blocks, 60 keys typed, CDP trace of the key events; `input` is dispatched inside `keypress`): per key
  27.7 ms before and 8.0 ms after with production React, 44.1 ms and 9.3 ms with development React
  (recorded 2026-12-27, one run each). Not run against a real harness or the user's own session.
- **Claude Agent SDK download** (`electron/main/agent/claudeSdk/*.test.ts`,
  `electron/main/agent/brokerManager.claudeSdk.test.ts`, `src/shared/agent/claudeSdk.test.ts`,
  `src/renderer/agent/claudeSdkPane.test.tsx`, `electron/main/ipc/claudeSdkWiring.test.ts`, the SDK blocks of `ipc.test.ts`, `restore.test.ts`,
  `host/claude/adapter.test.ts`, `AgentLauncher.test.tsx` and `electron/main/callback/packaging.test.ts`).
  The installer runs against a fake registry: an HTTP server on `127.0.0.1` built in the test, serving a
  version document and a stand-in tarball (written by the test's own ustar writer, with a `postinstall`
  script that must never run and a platform package in `optionalDependencies` that must never be
  fetched). Covered: an agreed download installs into `userData/sdk/<version>` and fetches only the
  version document and the tarball; an install already there asks and fetches nothing; concurrent first
  uses share one question and one download; leftovers and an unmarked directory are replaced, also by an
  attempt whose download fails; a marker for another pin is not an install; a cancel is remembered, a
  later start is refused without asking, a restore or view never asks, Install asks again; an earlier yes
  downloads on Retry without asking; an unreadable consent file is no answer; a registry publishing
  another integrity, bytes that are not the pinned ones, a download cut short, an unreachable registry, a
  redirect to another host or port (one within the origin is followed), an error status, a declared or
  streamed size over the cap, a gzip-encoded version document whose `Content-Length` is the encoded length (installs); every archive fault (a path that climbs out, also through pax, outside
  `package/`, absolute, every link and special type, a duplicate also by case, the per-file, entry and
  total caps, a damaged checksum, an archive that ends early, a package that is not the pinned one);
  the loader never loads a global, `NODE_PATH` or other-path copy, nor an unmarked directory; the pin
  equals the `devDependency` and the lock file; main's dialog has Cancel as default and dismiss; a Claude
  launch ensures the SDK first, a revive only in the background, a view waits with the SDK detail and
  opens once it is installed; a restore refused for the SDK writes nothing; the probe and a remote host's
  availability say "SDK not installed"; the pane, the pending tab and the launcher offer Install and
  retry; no SDK file is packaged (electron-builder's own matcher) and the SDK stays external to the main
  bundle; the production wiring (the real `registerIpc` and agent module, a stand-in `app`): the loader's
  source follows `app.isPackaged` and `COCKPIT_CLAUDE_SDK_FROM_PROFILE=1`, the manager has its `claudeSdk`
  dependency, and `agent:claude-sdk-install` reaches the real installer (main's dialog, a Cancel fetches
  nothing). 50 rules mutation-checked, 49 failing a test (among them skipping the length check under a
  `Content-Encoding`, and each of the seven wiring rules); the one that survives is the check that an
  unencoded body equals its declared length (Node's fetch already fails a body cut short, so the check is
  defence in depth).

## Integration Scope

- **Agent message box keys** (`src/renderer/agent/composerKeys/*.test.ts(x)`,
  `electron/main/store/promptHistory.test.ts`, `electron/main/ipc/promptHistoryIpc.test.ts`, the composer cases
  of `useAppChord.test.tsx` and `callbackOpenWorkspace.test.tsx`, `step4Migration.test.ts` and
  `transcriptRenders.test.tsx`). Covered: every text command (line, character and word moves and kills, the
  newline rules of `C-k` and `C-u`, transpose, delete on an empty box), the kill ring (a run of kills joins,
  `M-y` cycles, a kill in another box starts a new entry), recall (the top and bottom edge, the set-aside draft
  restored exactly, an edited recall kept), the search (smart case, older and newer, no match, accept, accept and
  send, cancel restoring the draft), the conflict matrix (every binding per platform and key set against the
  app's chords and the terminal keyboard scope, which it never matches; no module of the layer imports a
  terminal or multiplexer module), `composerClaims` in each window handler, the queued-message take-back
  winning Up, the history table (bounded, a repeat moves to newest, the recordable rule, deleted with the
  project and with a name-only project, orphan prune, the remember flag absent, on, off and unknown) and its
  IPC (a project named and existing, nothing stored while off, Clear one or all), the key set in the store
  (absent Readline, unknown System, kept across an older build in `npm run test:compat`), the set-aside draft
  across a remount (after Up and after an accepted match; ended by an edit, a send, a tab close and the project's
  removal; a hand-off appended to the user's own draft) and, while a match is previewed, no send of the hidden
  draft (Send off, Enter and primary+Enter in the box) and no `/` list. Mutation-checked: each
  window handler's `composerClaims`, both project deletes, the remember check, the prune, the flag read, `C-w`
  off off macOS, the queue rule, the kill ring's prepend, the search guards, the `C-k` newline rule, the
  disabled Send while previewing, the box's early return while previewing, the hidden list, the accepted match
  set aside, the store's end of a set-aside draft on other text, the draft given back after primary+Enter in the
  search, and the search field's `C-e` claim. Two survive their removal: the `Control+Alt` unclaimable guard
  (exact modifier matching already refuses it) and the previewing check inside `submit` (the Send button and the
  box's keys already stop every route to it).
  Built app on macOS with real keys: `scripts/screenshots/verify-composer-keys.mjs` (isolated profile, faked
  agent IPC; every editing key, undo after a kill, a yank and a recall, Up on a wrapped line, the search's
  focus, no send of the hidden draft while a match is previewed, an accepted match setting the draft aside, the
  set-aside draft across a project switch, F1, history kept across a relaunch).
- **Previous-build round trip** (`npm run test:compat`, `scripts/compat/previous-build.mjs`;
  T15 without launching Electron). It builds the three fixture vintages from the migration lists
  of older commits (`scripts/fixtures/make-profile.mjs`), migrates each with this build, then for
  each older build (by default the latest release, the release before it, the build before the host and
  project model, the build before hosts, a build whose resume file predates tab memory and Pi, and one
  from before the resume file; any commit can be named) exports that commit's `electron/main` and `src/shared` with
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
  debounced chokidar watch events. Local terminals are mux panes: the real
  daemon cases of `mux.test.ts` and `mux.injection.test.ts` run on a private mux
  home and skip when no artifact is built for this platform.
- App-local SQLite stores (`projects`, `notes`) against a real database,
  including project reorder (`sort_order`) and the Run-panel command
  (`run_command`) round-trip (set / read / clear).
- Remote live integration (ssh2 against loopback/container: helper
  upload+launch, RPC round-trips, mux attach → write → reattach with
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
- **Terminal callback socket, real processes:** a live local mux daemon on a private home
  ([muxInjectionEndToEnd.test.ts](../electron/main/callback/muxInjectionEndToEnd.test.ts),
  [mux.injection.test.ts](../electron/main/providers/local/mux.injection.test.ts)) proves the
  operands reach each project's panes (two projects on one daemon each get their own socket),
  that an attach made while the bind is pending waits for it, and that a project whose listener
  is not bound injects nothing; the Go helper's tests run
  in-process over pipes with the test acting as main; and the real Go helper, the real `cockpit`
  CLI and the real `CallbackBroker` run together
  ([remoteHelper.integration.test.ts](../electron/main/callback/remoteHelper.integration.test.ts),
  [localCli.integration.test.ts](../electron/main/callback/localCli.integration.test.ts)). Remote
  mux injection and the SFTP upload are covered with fakes
  ([muxTerminal.callback.test.ts](../electron/main/providers/remote/muxTerminal.callback.test.ts),
  a fake SFTP server); a live remote host is a verification gap (below).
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
  the built app on an isolated profile and mux home, with main's agent IPC replaced by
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
  gives each Playwright run its own process group and profile root;
  after normal completion or runner failure it terminates remaining children,
  removes only that run's temporary root, and asserts
  no app/mux process still references the run root. The deliberate
  `npm run test:e2e:mux:verify-cleanup` mode waits until the packaged app is
  live, sends SIGKILL to Playwright's whole process group, and passes only if
  the supervisor reaps the process group and the scoped app and mux daemon.
  `npm run test:e2e:mux:guardian` separately SIGKILLs the public
  supervisor while a packaged app, mux daemon and Playwright run are live, then
  verifies all are gone. The isolated launcher has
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
  specs against the BUILT app. Each run owns an Electron profile, mux
  home and git projects under one short directory (the profile of the runs that exercise the `/tmp`
  socket fallback is a separate directory under the OS temp dir), is launched with the OUTER app's
  callback variables in its environment, and its teardown FAILS on any leftover process, socket, pane
  shell or directory.
  They type a real `"$COCKPIT_CLI" open …` into Cockpit mux panes (including a split and a new
  window) and assert that the tab opens in the pane's own project only and that the terminal keeps
  the keyboard; that panes made by the in-pane `cockpit-mux` commands lack the variables; the
  worktree, symlink, external-file, stale-socket and missing-socket cases; a relaunch with the mux
  daemon alive; and that a profile that stored the retired `deterministicSessionNames` on still
  injects. Detail and the mutation checks:
  [docs/test/terminal-callback-socket.md](test/terminal-callback-socket.md).
- **Unified tabs live runs** (not a committed suite, recorded before the retired backends were
  removed): the built app with a throwaway profile, a private multiplexer socket and mux home per
  run, on each terminal backend of that time, driven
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
  against loopback (no mocked SSH) and a real mux daemon in local integration.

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
Electron-context test runner. Local terminal integration needs no native
module: it needs a `cockpit-mux` artifact for this platform and skips without
one. Go helper tests (`protocol_test.go`, `commands_test.go`,
`watch_test.go`) run under `go test` independently of the Node/Electron runner.

### Known Verification Gaps: Terminal Callback Socket

These parts of the terminal callback socket are NOT verified; the full list is in
[docs/test/terminal-callback-socket.md](test/terminal-callback-socket.md).

- **Live remote host (scenario 18): `open` executed once, the rest not executed.** One live run on a Linux host over ssh
  (2026-12-29) covered `cockpit open` from a mux pane and a second window. The ssh hop beyond that, a reconnect or
  half-open ssh drop during a request, two projects on one host and a mux bridge reattach are covered only with fakes
  and in-process tests; the live-remote acceptance scenario remains partly open.
- **Linux:** the helper's `SO_PEERCRED` check is compiled for linux/amd64 and linux/arm64 and has
  Linux-only tests, but they have not run on a Linux kernel; everything was exercised on macOS.
- **A packaged, notarized app:** a real `electron-builder` package, its notarization and the packaged
  app launching the CLI from `Contents/Resources` have not been run (the signer was run on a
  synthetic bundle only). An Intel Mac has no local CLI.
- **Leftover fallback sockets are not swept after a crash** (requirement 5 of the callback
  requirements): the app does not remove a crashed profile's socket file (a restarted app replaces its
  own project's file; others stay), and only the live harness cleans up its own run's files.
- **Old remote helper builds are not pruned** (about 4 MB per os/arch per source change), by design.

### Known Verification Gaps: SSH Host Keys

- **The suite's real `sshd` is a loopback one, and it skips where it cannot run.**
  [transport.sshd.test.ts](../electron/main/providers/remote/transport.sshd.test.ts)
  starts a throwaway OpenSSH `sshd` on `127.0.0.1` (an ephemeral port, a temporary
  host key, client key and `known_hosts`; a supervisor child stops exactly that
  `sshd` and removes its directory when the test worker is gone, also after
  SIGKILL) and drives the real `Ssh2Transport` and ssh2 client against it: a
  hashed entry with a different key is refused; a hashed entry with the presented
  key connects (a real handshake and authentication); a plaintext mismatch is
  refused; a wildcard pattern's key connects and another key is refused; a negated
  pattern makes the host unknown, so the user is asked; a `@revoked` key is refused
  with no question even when a plain entry records it; an unknown host is refused
  in the verifier, asked about once, recorded on yes, and a second handshake
  connects; under the no-first-use policy an unknown host is refused with no
  question. It skips, naming the reason, when `sshd` or `ssh-keygen` is missing or
  the `sshd` cannot start unprivileged. A `@cert-authority` line, a declined
  question, a plain-name entry on a non-default port and a host recorded with only
  its ECDSA or only its RSA key were checked once by hand against such an `sshd`,
  not by the suite.
- **Real remote hosts were checked by key, not by a connect with the user's own
  file.** For two real hosts, every key each one presents (fetched with
  `ssh-keyscan`) was given to the app's verifier over the user's real
  `known_hosts` (read only): each key of a type the app asks for verified as
  recorded, and a type the file does not record for that host read as recorded
  with other types only. The live connects to those hosts went through a loopback
  SSH tunnel with a `known_hosts` written for the run, because on macOS the app
  cannot reach a LAN address without the Local Network permission (docs/BUILD.md
  "macOS: SSH to a LAN host fails with `EHOSTUNREACH`"); a direct connect from the
  app with the user's own `known_hosts` was not run.
- **The native dialog and the OS notification were not seen.** Their options are
  asserted against a mocked Electron; how the dialog reads, how several
  questions for different hosts queue on one window, and whether the
  notification shows in an unsigned development build are not verified.
- **A dialog left open** holds its connect (and every project waiting on that
  host) at `connecting`; no test covers the app being quit meanwhile.

### Known Verification Gaps: Shared SSH Connection per Host

- **Live runs on real hosts, the constants unmeasured.** The live runs ("Cross-Host Scenarios":
  T-CH11, live runs 6 and 7) killed the isolated instance's sshd session on host-b, in the
  launched app, twice in T-CH11 and several times in live run 7: the loss reached the host and its
  projects (in live run 7 two projects with tabs on host-b), and Reconnect, or the reconnect a
  create or a project selection asks for, worked. The channel budget (8),
  the assumed server limit (OpenSSH `MaxSessions` 10), the refusal mapping (ssh2's "Channel open
  failure" with a reason code), the keepalive values (15 s x 3) and the 10 s linger are still
  constants verified only against fakes and the stubbed ssh2 client. The live check with several
  projects on one host (connection count, a large paste and a large download while typing) is not
  executed.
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
  rather than `disconnected`; not tested. The wire tests end the connection as a
  whole (a disconnect message, a socket end, a reset), where ssh2 reports the
  connection's close first.
- **Connection loss has met a real sshd only as a server-side session kill.** The wire tests run
  ssh2's client against ssh2's server in one process over loopback; the live runs ("Cross-Host
  Scenarios": T-CH11, live runs 6 and 7) killed a real sshd session under the launched app,
  in live run 7 once 45 ms after a message was sent to a real Claude, while the pane showed the
  turn running (where in the turn the cut fell is not shown; T-CH4). Not exercised: a real network
  drop (no FIN and no reset: the keepalive timeout path; an accepted exception at closeout), and a
  link that dies while the helper is being uploaded in the app's own connect.
- **A reconnect started while the lost connection's channels are still being
  closed** (a project's own transport reports its late `disconnected` up to 1 s
  after the loss, and only while the project owns a stream channel nobody reads, which
  production code does not open on a project's own transport) resolves `connected` and
  is then taken down again, with the host too when it was the last user, so the first
  attempt fails silently from the caller's point of view and the second succeeds; seen
  in a unit test over fakes on the unmodified source as well, not covered by a test and
  not changed.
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

- **A real harness only in the cross-host live runs.** Every agent scenario used a fake session
  host or a stub harness, except the live runs ("Cross-Host Scenarios"): in T-CH11 a real Claude
  was started once on a remote host and stayed idle (no message sent); in live run 7 real Claude
  sessions were started on host-b (at the defaults and with a model and an effort), ran three
  turns of one short prompt, and were reattached and revived after link drops and an app restart.
  A real Codex start, a harness's own configuration on first run, and a real turn's close
  confirmation are unexecuted (UT5, UT6). Risk: a real harness may write its own config
  or resume differently from the stub.
- **The OS notification** was exercised only through a mock seam, and the jump chord only on macOS
  (UT7). Risk: a platform notification or chord may behave differently.
- **Two views with a real harness, a real daemon restart and a remote project** are unexecuted (UT10).
- **Hidden-body edge cases:** a remote mux reattach while an agent tab shows, a group where the
  terminal is not the first tab, and a real size-changing resize on the mux (UT13). Risk: a hidden body could push a size or refresh in a path not observed.
- **Remote disconnect** clearing and restoring agent tabs, and re-acquiring remote terminals, are
  unexecuted (UT17).
- **A hand-off into an unmounted composer** is unit-tested only (UT18).
- **Sessions in a symlinked directory:** a session now runs in the resolved real path, and resuming a
  session created under a symlinked path was not verified live.
- **No Linux run.**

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
  real connect's timing (a slow helper upload, the first-use host-key question) shows states the tests did not.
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

- **Live runs for following and pinning, none for location tabs.** Following across real hosts
  ran in T-CH11 (12 switches; Changes and Explorer checked for mixed data, each in 6 of them;
  Workgraph by its location chip only) and in live run 6 (11 switches run once with Changes and
  once with Explorer showing, Workgraph in both, every frame sampled for 3 s, each location with
  its own changes and bead; see T-CH6); a pin to a location on host-b, from the chip and from its
  list, and unpinning ran in live run 6 (T-CH7); the announcer and Content tabs at a location ran
  in jsdom and main unit tests only; the borrowed SFTP for remote binary preview and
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

### Known Verification Gaps: Agents on Any Host

- **Real Claude in the live runs; stand-ins otherwise.** Two helper processes on this computer
  stand for two hosts and a stand-in codex for the harness in every automated test. The live run
  T-CH11 ("Cross-Host Scenarios") started a real Claude, idle (no message sent), on a real remote
  host from the New agent dialog, with its consent stored under that host's `remote:` prefix
  (recorded in the run's first part), and saw its tab reattach under the same agent id and
  session id after that host's link was dropped and reconnected. Live run 7 started real Claude
  sessions on host-b at the defaults and with a model and an effort, ran three short turns, cut
  host-b's link while a turn showed running, and saw the sessions reattach, revive after their
  broker ended while host-b was down, and come back after an app restart, each under its own
  agent id and session with nothing sent; a revived session lost the effort chosen at start
  (T-CH3, T-CH4, T-CH14; set again since by `reapplyEffort`, verified with the stand-ins only, not re-run live). Codex, Pi and agy were never started on a real remote host (neither
  test host has them; an accepted exception at closeout); with start options Pi and agy ran on
  another host only through the handler over a fake manager (the consent scope and the host of
  each call), never through the real helper there.
- **The waiting tab and the per-presence list were not run with main.** The renderer's waiting
  agent tab, the per-presence tab list and the status feed ran in jsdom over a fake of main's
  bridge; main's side ran over the real helper or fakes. The live runs drove main and the
  renderer together for the start, the drop and the reconnect, and in live run 7 for a waiting
  agent tab on host-b that started when the host connected (T-CH19); its approval in the tab and
  its end for a missing folder were not run live.
- **Project-folder-only parts.** The harness status line, the ended-agent
  body's Resume and the two-views notice read the project folder's presence. Closing the tab of an
  agent on a host that is down asks main to close it; what main then does with no presence was not
  run.
- **A terminal window showing an agent, moved to a project whose folder is on another host.** The
  agent is taken out of the window and arrives as its own tab (tested over fakes); the daemon side
  of taking a view out was not run from main against a real daemon.
- **A harness terminal on another host** is limited only by what the terminal backend there
  supports and by the approval; it was tested over fakes.
- **Same account, two host records.** That one broker state listed through two records is one
  session with one view is tested over the real helper (a third client over the same state). Not
  run: two real host records over SSH to one machine. A memory entry of a session STARTED through
  a record that has the same user, host name, port and identity as the project folder's host is
  still moved to the project folder's record when the store settles (the latest release does the
  same); the tests cover the settle rules (an entry follows, an entry already there is kept), not
  a whole app run over such a pair.
- **Entries left on an earlier host by a project address edit** are restored on that host when it
  is still listed (records ensured, the host attached on opening the project, the session started
  again under that host's approval). The parts are tested (the record repair, `nav:set` attaching
  recorded agent hosts, the restore on a presence); the sequence from an address edit to the
  restore was not run as one test.
- **A connection edit.** That a presence's teardown no longer reads the stored home is tested in
  the wiring module; `projects:update` itself was not run with agents on the old home. The
  restorer's pass of a presence whose host BECAME the project's home in the same app run keeps its
  old key (a later return of the home to the old address, with an attachment there, could reuse a
  finished pass until the app restarts); not covered.
- **Older builds ran as store code only.** `npm run test:compat` runs each older build's own store
  and tab-memory modules over the profile (the latest release's tab memory over a copy of it); no
  older app was launched, so its renderer listing an unknown tab is not verified.

### Known Verification Gaps: Projects as Names in the UI

- **No real host; the built app only for a new project on this computer.** Every other test is
  jsdom over a fake of main's bridge. The New project dialog's two requests really yield a placed
  project with a terminal in the built app on this computer; for a host over SSH that rests on
  main's own suite for a name-only project's first window. The folder list on several hosts, the
  two Change… dialogs and the whole hand-off host rule were not run in a launched app.
- **The cancel's removal can be missed.** A dialog closed with a refused first tab removes the
  project it created. An app quit, a reload or a parent unmounted while the dialog is open leaves
  that project listed under "No windows yet" with its name; nothing is lost and nothing runs for it.
- **The folder check without a project is a listing.** It answers "can be listed", shows no git
  branch, and on a host that is not connected it defers to the create. A folder removed between
  the check and the create is refused by main, whose sentence the dialog shows.
- **The folder list is as good as main's records.** A terminal on the project folder's host started
  before folders were kept has no folder on record and is not listed; a tab that waits for its host
  is memory only and is not listed. Counts are of remembered tabs, not of what runs now.
- **Typing into a pane on another host was not run against a daemon.** The scope, the pane key, the
  row taken for broadcast and the renderer used were each asserted over fakes. Input broadcast
  turned on between the read and the paste is the same residual as on the project folder's host.
- **A hand-off's new agent is unchanged.** A terminal selection quoted into a new session still
  starts that session in the project folder, whichever host the terminal is on.
- **The wording test is static.** It reads literals, templates and JSX text; a sentence assembled
  from variables, a message main sends, and a host's own output are outside it. The architecture
  and test-plan prose still say "home" where they mean the code's term.
- **The edit of a project folder on a host over SSH has no folder completion or check**, and no
  edit changes a project between this computer and a host over SSH (main refuses the kind change;
  not exercised through the dialog, which offers no such choice).

### Known Verification Gaps: Windows on Other Hosts

- **No automated run on a real host or real provider.** The attachments, records and routing ran over fake
  providers (`FakeProvider`) and fakes of the hosts store; a main integration test over
  real providers with the fake wire for a three-host project is not written. The live runs
  ("Cross-Host Scenarios": T-CH11, live runs 6 and 7) covered terminals on two real hosts in one
  project, forced link drops of host-b, Reconnect, waiting tabs and an app restart; T28 (several projects on one real host, connection count, a large paste, a
  large download while typing) is still not executed and stays the user's to run.
- **Renderer verified in jsdom, plus the live runs.** The strip tabs, bodies, create dialogs, host
  chips and offline card ran against fakes of main's bridge; the journeys "One piece of work
  across two hosts" and "A host goes down while I work" were run in the live runs (server-side
  session kills only): T-CH11 ran both except the pin step and the folder pick from the Browse
  tree, which live run 6 ran (a terminal's folder picked in the Browse tree on host-b, a pin to
  that location); in the second journey the inbox coverage line was not checked in T-CH11 and was
  absent in live run 7, where the project's own folder was on this computer (the
  project-folder-only limit under "Agents on Any Host"). Not built: folder listing on a host that is not
  connected (by design: a folder read never connects), and the host model's first-run screen
  after the upgrade (the welcome for a profile with no projects is built; its gaps are under "Top
  Bar and First Run"). The attention jump and Logs "Go to" still switch with the blocking
  `projects:activate`.

### Known Verification Gaps: Top Bar and First Run

- **No run in the built Electron app.** The bar, menu, problems indicator and welcome were
  verified in jsdom and by screenshots of the built renderer in plain Chromium with a stubbed
  bridge. Not seen: the real traffic lights against the bar on macOS, the native frame on Linux, dragging the window by the bar, and macOS full
  screen (the 80 px reserve stays).
- **The setup check in a packaged app** launched from the Dock (the bootstrapped PATH) was not run;
  the PATH walk is tested over temporary directories.

### Known Verification Gaps: All Projects Area

- **Built app, isolated profile.** Run with Playwright on temporary profiles, on the two terminal
  backends of that time (both since removed; the run has not been repeated on Cockpit mux).
  First run, no terminal: hidden on first launch with no second dock, shown at 340px holding
  Attention, the project area narrowing and widening in one step on show and hide (no animation),
  the chord moving the keyboard in, the value restored after a restart. Second run, two local
  projects each with a working terminal, on each of those backends: with the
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
  sides (stored, not offered), Linux chrome, a real drag across the two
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

### Known Verification Gaps: Claude Agent SDK Download

- **No real registry.** The installer was run only against the fake registry on `127.0.0.1`, never
  against `registry.npmjs.org`, and the pinned integrity was checked against the lock file, not against
  a download. Risk: a registry answer of another shape (a different version document, a CDN redirect
  to another origin) refuses the install.
- **No Electron `net.fetch`, no proxy.** The tests use Node's fetch; the app uses Electron's, which
  follows the system proxy settings. Neither a proxy nor a PAC file was exercised. Risk: a proxy that
  rewrites or redirects the request makes the install fail as `refused` or `offline`.
- **No packaged app run.** The dialog, the download into a real profile and the load from it ran only
  through unit tests and the dev toggle; no package was built and launched. Risk: the main bundle's
  `import()` of a file URL could resolve differently inside `app.asar`.
- **No real full disk.** `disk-full` is checked by error code only (`ENOSPC`, `EDQUOT`).
- **Redirects under Electron's `net.fetch`.** The same-origin rule was tested only where the fetch returns the
  3xx (Node's fetch). With `redirect: 'manual'` Electron's may reject a redirect instead; that fails closed
  (offline or refused) and was not run. The content is held to the pinned hash either way.
- **Verified at install only.** A load checks the marker and that `sdk.mjs` exists, not the files' hashes. Risk:
  an install marked complete but damaged later is loaded as it is and is not repaired by itself (removing
  `<userData>/sdk/<version>` makes the next start download it again).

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

### Known Verification Gaps: Native Grok

Grok's native pane is tested only with stand-ins: a scripted ACP server as `grok` on a test-only `PATH` over the
real helper (`grokManager.test.ts`, the helper's Go tests), and an in-memory proxy (`host/grok/adapter.test.ts`).

- **No real grok in the app.** No turn, approval, Interrupt or restore with an installed grok has been run through
  the cockpit. Risk: a frame shape or an answer the stand-in does not reproduce. The frames of T-GK16 were captured
  from a real grok 2.0.31 driven directly over its ACP stdio, not through the helper or the app.
- **Withdraw and Stop** were run against the stand-in only. Whether grok sends `steer_settled` for a delivered Send
  now is taken from the protocol spike's notes, not a live run; without it the message stays listed until Withdraw is
  answered `not_pending`.
- **The Ask start** is checked by the environment the stand-in records, not by a real grok asking.
- **A turn grok starts by itself after a load.** The rule that an update of an earlier tool call starts no turn
  comes from recorded frames of grok 2.0.31; a later version may send another frame there. Risk: a pane shown busy
  (an Interrupt clears it) or a self-started turn not shown.
- **One writer against a grok started by hand** outside the cockpit is only grok's own refusal, taken from recorded
  frames. A terminal tab and an agent tab on one session were never run against a real grok.
- **Not run:** a real remote host (the login-shell route ran with a stand-in), a packaged app, images and `@`
  mentions for grok, and the unreleased builds between the terminal-only grok and this one on a profile holding a
  native grok tab (read in their code only).

### Known Verification Gaps: Restart in Place

- **No real harness.** `/restart` ran only against the stand-ins over the real helper: no installed Claude, Codex,
  Pi, agy or grok was restarted, so that each one reads its config, MCP servers, plugins and an updated binary again
  at the new start is from their documented start behaviour, not a run. Codex's model comes back with the thread's
  resume, as for `/cd`, not checked against a real app-server.
- **The Claude background-subagent blocker** reads the mapper's `background` mark, which was not seen on a real
  binary. Background work the pane does not show (Claude and Codex background shell commands, Codex background
  terminals, a Pi extension's own work) is not a blocker and ends with the restart.
- **Not run:** a real remote host (the other-host case ran through the real IPC with two stand-in helpers), a
  launched app.

### Known Verification Gaps: Agent Message Box Keys

- **Off macOS not run in a built app.** The Linux and Windows defaults (`C-a`, `C-t`, `C-w` off; Alt as
  Meta) are covered by unit tests in jsdom only; whether an Alt chord opens a menu mnemonic there, and
  whether Control+Y meets a Redo accelerator, was not checked.
- **jsdom has no layout,** so "the caret is on the top or bottom row of a wrapped line" is checked only in
  the built-app run on macOS.
- **No real harness** sent a recalled message; the built-app run fakes the agent IPC.
- **Not built, not tested:** terminal pass-through, the `C-c` rule, first-use notices, the per-key table,
  Option as Meta (docs/design/ui-pane-keybindings.md "What is built").

### Quality Gates

- `npm run typecheck` (project references for main + renderer).
- `npm run lint` (ESLint flat config + TS + React + hooks).
- `npm run test` (vitest; remote-helper excluded — covered by `go test`).
- `go test ./...` in `remote-helper/`.
- `npm run build` produces a runnable Electron artifact.
- `npm run test:e2e:callback` (builds, then drives the built app: the terminal
  callback acceptance suite).
- `npm run test:e2e:projects` (builds, then drives the built app under Cockpit mux:
  renaming projects, a name-only project's first window, the empty strip's entries,
  a terminal window moved into a project homed on another host, names kept across a
  restart). Its empty-strip case was edited for the one create path and has not been run
  since.
- `npm run test:compat` (an older build's store code on a profile this build
  migrated; needs `better-sqlite3` built for the running Node).

## Acceptance Tests

These map 1:1 to the Requirements acceptance criteria:

- Add a local and a remote project, switch between them, each shows its own
  terminal/beads/changeset (FR-1, FR-2, FR-6, FR-7).
- Kill the SSH link mid-agent-run and reconnect to the same mux pane with
  the agent running and scrollback preserved (FR-4, FR-5, NFR-4).
- Edit a file via the terminal; the active project's changes list + content
  viewer update and an inactive project's views do not (FR-3, FR-8, NFR-5).
- On a remote project: a `br` flush, a commit, and a branch switch each
  auto-refresh the Changes panel and the workgraph panel without a manual
  refresh (FR-8 remote transport parity — the remote auto-refresh regression).
- The Changes list hides `.beads` entries by default; enabling "show all
  changes" reveals them and toggling updates live (FR-8 surface policy).
- The remote helper and the mux daemon upload and launch automatically on first connect with no
  host-side install (NFR-3).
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
  terminal and agent panels; built-app runs on isolated profiles: the switch with working
  terminals on the two backends since removed, not on Cockpit mux and not with an agent tab).

- With "Follow the active window" chosen, showing an agent tab in another directory moves Changes,
  Explorer and Workgraph there together and a terminal tab brings them back; a pin keeps them across
  window and project switches; A to B to A never renders one location's data in the other's panels
  (FR-21; T10, T11 — renderer tests over the real stores; no built-app run).
- A terminal window on a second host opens as its own tab with the host chip, its host going down
  shows the offline card for that tab only while the project folder's tabs keep working; an agent
  on that second host asks for that host's approval before anything starts, runs there, comes back
  in its tab after that host reconnects, and an older build keeps its record and starts nothing for
  it (FR-22; T8, T-CH3, T-CH4, T-CH5, T-CH8 — main tests over fake providers and two real helpers
  on this computer, renderer tests, `npm run test:compat`, and the live runs T-CH11 and live run 7
  on real hosts).
- In a project with tabs on two hosts, Cmd/Ctrl+T on the second host's tab opens a terminal there
  at once; the New agent dialog's defaults start a session with Enter; panels follow tabs across
  the two hosts with no mixed frame (live: all three panels sampled in live run 6); one host's
  link drop strikes through only its tabs and
  Reconnect returns to the same shells and agent session; after an app restart the project shown
  at startup reconnects the hosts its windows are on (FR-16, FR-21, FR-22; T-CH2, T-CH6, T-CH8,
  T-CH13, T-CH26 and the live runs, see "Cross-Host Scenarios". Live: Cmd/Ctrl+T on a real host
  (T-CH11 and live run 6, on builds before the merged result), the dialog opening with every field
  defaulted and a start with its Start button after the approval was changed to Ask (T-CH11),
  panels following (T-CH11, live run 6), and on the merged build in live run 7: Enter at the
  defaults starting a session at the default approval, the drop and the reconnect (asked by a
  create on that host or by selecting the project; Reconnect itself after a Disconnect), and the
  cold start reconnecting both recorded hosts by itself about 2 s after launch).
- An agent tab moved by its menu or by a drag onto another project's tab appears in that project with
  its session running and nothing written on the host; a mux terminal window moves within its
  daemon; the Run panel's terminal is never a tab and never moves; deleting a project asks what to
  do with its windows and does it (FR-23; T16, T17 — main tests over fakes and the real store, the daemon's Go tests, renderer
  tests in jsdom; no built-app run, no real drag).
- In an agent tab a model, effort or permission pick changes the running session and writes nothing
  to the harness's configuration; messages queued during a turn can be edited or cancelled and go as
  one message at its end, a `/` or `!` message alone (FR-24 — the agent-pane control entries under
  Unit Scope: `agentPanes.test.tsx` and the per-harness adapter tests, `sessionQueueBatch.test.ts`;
  harness behaviour probed without quota as recorded in agent-pane-controls.md; no built-app run
  against a real harness).
- With project A active, every read, Download, terminal and mux request that names no project is
  refused by main and never reaches A, with no on-screen exception (NFR-9; T20 — main tests over
  the real IPC registration and a static check).
- Whatever a profile stored for the terminal backend, Cockpit mux runs with no prompt and no
  setting to change it; no app, test or script run starts, queries or stops a process of the
  removed multiplexer; an isolated run stops only what it started and `npm run dev` keeps the
  historical profile; on a remote host with a free dev-environment scope the daemon and its panes
  run inside the capped scope, and a held scope is left alone with an uncapped WARN (FR-4;
  "Terminal Backend Removal Scenarios" — T-P1 to T-P7, T-R1 to T-R3, T-I1 to T-I5, T-H2, T-H8,
  T-H9 pass, among others; the scenarios left `not-executed` under the owner's closeout exception
  are listed there with their gap and risk).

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
| T5 | A channel-level drop: a mux bridge reopened on a new pooled connection raises a fresh epoch; a shared drop is reported per project | pass (fakes) |
| T6 | The transport conformance suite passes against the shared transport | pass |
| T7 | Switching between projects on connected hosts issues no connect, disconnect, watch start or watch stop | not executed as a scenario (`nav:set` answering before any connect is unit-tested) |
| T8 | Host down with a project spanning hosts: its windows show offline, the others accept input | pass (renderer offline card, strip, project tab and host list tests over the one presence store, main attachment tests, and live on real hosts in T-CH11; no automated three-host integration test; see "One Status Scenarios" T-CH8) |
| T9 | Host reconnects: mux windows reattach, remembered agent sessions restore, tabs keep their slots | partial: restore and reattach are unit-tested per project; live in T-CH11 a Reconnect after one host's link drop returned into the same shells and reattached the agent tab under the same agent id and session id; live run 7 ("Cross-Host Scenarios"), on the merged build: after host-b's link drop it connected again (asked by a create there) into the same shells with the agent tabs reattached, restored a conversed session whose broker ended while its host was down under its own agent id and session, and kept every tab's slot on that host (a revived session lost the effort chosen at start, T-CH4) |
| T10 | A to B to A across locations never renders the other location's Changes, Workgraph or Explorer data | pass (renderer, real stores) |
| T11 | A pinned project: selecting windows elsewhere does not change panel data; unpin follows at once | pass (renderer unit) |
| T12 | Two projects on one location: one watch; closing one keeps it; closing both stops it | pass (main unit) |
| T13 | An external worktree selected: one extra watch per location; switching away removes it | pass (main unit) |
| T14 | Migration of a fixture profile keeps every project, order, note, consent entry and agent tab; old tables and files byte-identical | pass (synthetic fixtures) |
| T15 | Older builds open the migrated fixture and list their projects and agent tabs as before | pass (`npm run test:compat`, store code of the six older builds in its default list) |
| T16 | Move an agent window to another project: the tab moves, the session keeps running, nothing is written on the host | pass (main and renderer unit) |
| T17 | Move a mux terminal window: re-homed in the daemon; refused on an older daemon | pass (daemon Go tests; main over a fake daemon) |
| T18 | Retired with the removed backends: it checked that their terminal windows offered no move and that a second host under them was refused. Cockpit mux is the only backend, so a terminal window can open on a second host and a mux tab can move (T16, T17, FR-22) | retired |
| T19 | A call naming a window or location of another host, or an unknown one, is refused in main | pass (main unit) |
| T20 | No read resolves through the ambient active project | pass (static check and main tests; see "Explicit addressing") |
| T21 | The inbox lists needs across projects with correct counts; answering clears a row; a need cannot be dismissed | pass (unit and component) |
| T22 | A turn finishing in a background window records one event; visiting clears it; the visible focused window records none | pass (main unit) |
| T23 | A host that is not connected is named in the inbox as not covered | pass (renderer) |
| T24 | A jump from the inbox selects the project and window and focuses the request without activating another dock panel | pass (renderer, real Dockview) |
| T25 | Retired with the backend switch: it checked that a switch on a host asked once and that declining killed nothing. There is no switch; Cockpit mux is the only backend | retired |
| T26 | An approval recorded under one host address is not an approval under another address, host or harness | pass (main integration over real providers, fake wire) |
| T27 | Each new chord works from a terminal, an agent body and a panel, and not in a text input or with a dialog open | pass (renderer) |
| T28 | Live check on a real remote host with several projects: connection count, a forced link drop, a large paste, a large download while typing | not executed as a whole (manual, isolated run; left to the user). A forced link drop of one host in a project on two real hosts passed in T-CH11 and live run 7 ("Cross-Host Scenarios"); in live run 7 two projects had tabs on host-b, both were disconnected by one loss and both connected again. The connection count, the paste and the download were not run |

### One Create Path Scenarios

One way to create a tab on every host: a terminal at once, the New agent dialog, the shared Host
and Folder controls, a stored folder for every terminal, recent folders, and tab names with the
folder hint. Folders are listed and checked on any listed host that is already connected; agents
on another host are under "Agents on Any Host Scenarios". No scenario was run in a launched app or against a
real remote host or a real harness, except where a row cites a live run ("Cross-Host
Scenarios": T-CH11, live run 6, live run 7); "jsdom" means the real components over a fake of main's bridge,
and "the real helper" means the helper binary built from this tree and run on this computer over
pipes.

| # | Scenario | State |
| --- | --- | --- |
| T-CH1 | `windows:create` for a terminal on another host answers with the recorded window; the strip shows it with no renderer wait | pass (main over fake providers and the real mux manager over a fake daemon; renderer in jsdom; no test runs main and the renderer together) |
| T-CH2 | ⌘T on a tab on another host opens a terminal in that tab's folder on that host | pass (jsdom, the real workspace; live in T-CH11, on the build before the loss-report fix: a real Meta+T on a tab on host-b opened a second terminal there in about 0.1 s with no dialog; live run 6, on a later build before the merged result: a real Meta+T and the `+` button on a tab on host-b each opened a terminal in that tab's folder on host-b with no dialog, its folder recorded). Not run on the merged build: live run 7 ran the chords on this computer only |
| T-CH9 | The existing addressing, consent, host-key, connection-state, focus and hidden-body suites pass | pass (the suites run with this change; the create tests among them were rewritten for main creating the terminal) |
| T-CH12 | ⌘T opens a terminal at once with no dialog; with no active tab it opens in the project folder; the `+` button does the same and its chevron menu holds the two other entries; ⌘T and ⇧⌘T act wherever the window has the keyboard and no text field, dialog, menu or the All projects area owns it (nothing focused, the panel host's root after a click on the empty strip's text or the offline card, after a cancelled dialog) | pass (jsdom, the real workspace). Live run 7, on the merged build, on this computer: ⌘T opened a terminal in the project folder at once and ⇧⌘T opened the New agent dialog with no tab and nothing focused, after a click on the empty strip's text and after a cancelled New terminal dialog; neither chord acted with the keyboard in a text field (the Explorer's filter); ⌘T showed a Terminal panel hidden behind a maximized panel and opened the terminal there; on host-b, down, a click on the offline card then ⌘T gave a waiting tab in 14 ms (T-CH19). Live run 6: `+` on a tab on host-b opened a terminal there and its chevron menu held the two other entries. A launched app once showed both chords doing nothing with the keyboard outside the workspace's own element (nothing focused after the last tab closed, the panel host's root, after a cancelled dialog); that rule is replaced and covered by tests |
| T-CH13 | ⇧⌘T opens the New agent dialog with every field defaulted; ⌥1 to ⌥4 choose the harness; ↵ starts exactly that; Esc starts nothing; the harness used last is remembered | pass: in jsdom, with the remembered harness read back from the stored key. Live in T-CH11: on a real host the dialog opened with every field defaulted (host, folder, harness, the approval shown as Auto) and a real Claude was started with the Start button after the approval was changed to Ask, with no message sent. Live run 6: from a tab on host-b the dialog opened at that host and folder, a new session, the harness's own model and effort and the stored approval default (Auto, no confirm needed); ⌥1 to ⌥4 chose the harness and typed nothing; Esc started nothing on either host; after an app restart the stored harness was read back and preselected. Live run 7, on the merged build: Enter at the defaults on host-b started one Claude in the tab's folder at the default approval (Auto, the session's record and the pane both Auto), idle with no message sent, its approval recorded for that folder under host-b's prefix. Limit: only Claude was ever started, and Claude is also what the dialog selects with nothing stored, so the restart showed the stored value surviving, not a choice of another harness |
| T-CH14 | The start carries host id, folder, harness, approval, an optional model, effort and resume; a start naming no model or effort uses the harness's own; main refuses a model, approval or effort the harness does not offer; Pi's level reaches the start only through the permission record | partial: pass for the project folder's host (the handler over a fake manager; the manager over the real helper with a stand-in codex); another host is under "Agents on Any Host Scenarios" (live run 7 started a real Claude with a model and an effort on host-b). Not run: a real harness with options on this computer; Pi, agy and Codex with options on a real host (an accepted exception, see "Cross-Host Scenarios"); the report of options a session did not take (`unapplied`), which live run 7 never triggered (its inconclusive first attempt is under "Agents on Any Host Scenarios"); that nothing reaches a harness's own configuration is by construction (the pane's own commands), not asserted |
| T-CH15 | Folder check: a missing folder and an unreadable one each say so and keep Start disabled; a folder removed after the check is refused by main at the start | pass, with a limit: the check and the disabled Start pass (main and jsdom). The removed-after-check SEQUENCE is tested on this computer with real temporary directories: terminal path, `folderRemovedAfterCheck.test.ts` (production `createTerminalWindows` wiring over an in-memory store: `folders:check` ok, folder removed or left as a dangling link, `windows:create` refused `directory-missing` naming the folder, no mux window created, no recent folder and no terminal-folder row written; a folder swapped for a link to another folder is created in its real path; each rule mutation-verified: guard removed, real-path resolution skipped, recent folder written before the check); agent path, the `T-CH15` block of `electron/main/agent/ipc.test.ts` (check ok and approved, then the folder removed: refused `not a directory`, not as consent; swapped for a link to an unapproved folder: refused `agent-consent-required` naming the real path; in both nothing spawns, no pane is bound, the approval record is unchanged and no recent folder is noted; mutation-verified: real-path resolve skipped, recent folder noted before consent). The dialog and tab sentence stays covered by the existing renderer tests (`projectFolderDialog.test.tsx`, `terminalWorkspace.test.tsx`, `offHomeWorkspace.test.tsx` "the folder went between the check and the create", `AgentLauncher.test.tsx` start refusals), which feed main's refusal text. Live run 7, terminal path on host-b: in the New project dialog a folder on host-b was checked there ("Folder found"), removed before Create, and main refused the first tab with "… is not a directory on host-b", which the dialog kept (T-CH22); a waiting terminal tab whose folder was removed while host-b was down ended with the same sentence, nothing created for it (T-CH19). Not run: the agent path's sequence on a real remote host, and a folder swapped for a link there |
| T-CH16 | Completion: the list narrows as typed, ↑↓ choose, ⌥↑ goes to the parent, Tab completes while the list is open and moves focus once Esc closed it; Browse picks a folder; a quick pick only fills the field; the same on another host that is connected, with links marked and a cut-short list saying so | partial: pass in jsdom, on the project folder's host and on another host (the list, Browse and the check asked of main with that host's id). Live run 7: the Browse tree on host-b, walked from `/` down to a scratch folder, filled the field, and the check there said "Folder found" with its git branch; with host-b down, Browse was off and said so, the quick picks were still offered, and opening the dialogs connected nothing. Not run on a real host: the list narrowing as typed, ↑↓, ⌥↑ and Tab, links marked, a cut-short list |
| T-CH17 | Folder listing by host: an unlisted host, a host that is not connected (no connect is made), a relative path and a path with a control character are refused; the answer holds folder names only; a listing over the cap or the time limit says it was cut short; an older helper is told apart and the dialog falls back to a typed path | partial: pass in main (the refusal order over fakes; the wiring over a fake host table, which never calls the connecting lookup), in one suite run against this computer's reader and the real helper (names only, dot rule, links, cap, pipe, check), in `go test` (the helper's own cap, time limit and path refusals) and against a helper built from the tree before these calls (one manual run: both calls answer `unknown method`, read as "older helper"). Live run 7: listings and the check on host-b over ssh through Browse (T-CH16), and with host-b down no connect was made. Not run: the cap, the time limit, the refusals and an older helper on a real host; a slow or dead network mount (an accepted exception, see "Cross-Host Scenarios"; the time limit is tested with a past deadline and a fake clock, and the helper's stuck-call answer is not covered by a test) |
| T-CH18 | Approval for a new folder: the dialog shows the approval text, Start records it through main for the real path, and a path that resolves elsewhere at the start is refused before anything spawns | pass (jsdom for the dialog; main's existing consent suites for the real path) |
| T-CH20 | A folder hint shows only where two tabs on one host would otherwise read alike and goes when one closes; a tab is named by its session title, harness label or "shell", never by its directory | pass (jsdom and the pure rule) |
| T-CH21 | A terminal opened on the project folder's host in another folder keeps that folder | pass: stored by main in the profile's database and read back for the hint, the tooltip, "here" and the location following panels show (unit; see "Panels by Tab Location Scenarios"). Live run 7, in a project whose project folder is on host-b: a terminal opened on host-b in another folder kept that folder (tab hint, tooltip, status bar, the panels following it) across that project's Disconnect and Reconnect, in the same shell, and again after the app's quit and relaunch, in the same shell |

Mutation checks and the test files are listed under "One create path" in the Unit Scope.

### Agents on Any Host Scenarios

An agent on a host other than the project folder's: started, checked for approval, attached,
restored, restarted, forked, moved and archived through the project's presence on that host, with
the host taken from main's own window record. No scenario was run in a launched app, against a
real remote host or with a real harness, except where a row cites a live run ("Cross-Host
Scenarios": T-CH11, live run 6, live run 7). "The real helper" means the helper binary built from
this tree and run on this computer over pipes, one process per stand-in host, with a stand-in
codex; "jsdom" means the real components and stores over a fake of main's bridge; the older
builds are their own store code run by `npm run test:compat`, not their apps.

| # | Scenario | State |
| --- | --- | --- |
| T-CH3 | An agent starts, restarts, resumes and forks through another host's presence; consent is asked under that host's prefix and refused when absent; nothing spawns before consent | pass, with a limit (the manager over two real helpers with a stand-in codex; the consent scope of every call in the handler over a fake manager and in the real wiring module). Live in T-CH11: a real Claude started on a real remote host, with consent under that host's prefix, and reattached after a link drop. Live run 7, on the merged build, on host-b: real Claude sessions started from the dialog at the defaults (Enter) and with a model and an effort; three real turns of one short prompt, each answered; after link drops each session reattached under the same agent id and harness session, one drop made while the pane showed a turn running (detail under T-CH4); revived sessions are under T-CH4. Limit: a revived session keeps its model but shows the effort as high, not the effort chosen at start (a defect: docs/DESIGN.md "Cross-host model: presences and the project folder", "Known residuals"). Not run: the pane's Restart, a resume from the earlier sessions list and a fork of a real harness there; Codex, Pi and agy on a real host (an accepted exception, see "Cross-Host Scenarios") |
| T-CH4 | A remembered agent on another host is restored on that presence's own `connected` edge, once, under its own agent id | pass, with a limit (the restorer and the manager over two real helpers; the next start reading the record and the memory; the attachment's status edge in the IPC wiring over fakes). Live: in T-CH11 the app restarted (across builds) with a remembered agent on host-b; that agent had never had a turn and its tab was removed on reconnect, the known residual in "Cross-Host Scenarios". Live run 7, on the merged build, on host-b: a link drop sent 45 ms after a message, while the pane showed the turn running, then host-b connected again: the same agent id and session with one holder, the reply to that message arrived, both turns in the transcript, nothing sent twice (the run's own check that the turn was still shown running after the kill did not hold, as the pane already showed host-b offline, so where in the turn the cut fell is not shown); a conversed Claude whose broker was stopped while host-b was down came back on reconnect under its own agent id, resumed in its own session with its conversation shown and nothing sent; after the app's quit and relaunch both conversed sessions came back in their saved order, under their agent ids and sessions, on brokers started again on host-b, nothing sent. Limit: each revival kept the model and showed the effort as high instead of the effort chosen at start (the defect named under T-CH3) |
| T-CH5 | Each older-build vintage opens a profile holding an agent record and memory entry on another host: both are kept, no harness is started for it, and the old resume file gains no entry for it | pass (`npm run test:compat`: six older builds over three profile vintages; the latest release's own tab memory also run over a copy of the profile, where it lists the agent under no project, keeps the entry and record through its own write and leaves the old file without it). Not run: an older build's app (only its store and tab-memory code; an accepted exception, see "Cross-Host Scenarios") |
| T-CH9 | The existing addressing, consent, host-key, connection-state, focus and hidden-body suites pass | pass (the suites run with this change). Not unchanged: the tests that asserted the removed refusals of another host (an agent start, an agent window create, a move across homes) now assert the new behaviour |
| T-CH10 | A start naming a host that differs from main's record for that agent, or an unlisted host, is refused with nothing changed | pass (the handler over a fake manager for every channel; the manager over the real helpers: nothing started on either host, no record, no entry) |
| T-CH14 | On another host: the start carries the host id; model and effort are checked against what the harness reported on that host; Pi's level reaches the start only through the permission record | partial: pass for codex (the manager over two real helpers: a model the harness reported only on the other host is refused on the project folder's host before the approval is read and accepted on the other host, where model, effort and approval reach that session only; a start naming none sends none; no codex configuration appears under either stand-in home) and for the Pi level's consent scope (the handler over a fake manager). Live in T-CH11: a real Claude there with the approval changed to Ask and model and effort at their defaults. Live run 7, Claude on host-b: the dialog listed the models and efforts Claude reported on host-b. A first attempt was inconclusive: it picked a model and effort low; the pane then showed the effort as low but the model as "Default (recommended)", with no report of an option not taken, and the step failed its own check that the picked model was shown (that session was closed). The pane's model list describes host-b's Default as the same model that was picked, so the pane probably shows the Default entry for it, but whether the start applied that model explicitly is not shown; the attempt is not counted as a pass for "the picked model is shown". The retry, with a model that is not host-b's Default and effort medium, showed both in the pane, at the default approval, with no message sent. Limit: after a revival the effort is lost (T-CH3). Not run: Pi, agy and Codex with options on a real host (an accepted exception, see "Cross-Host Scenarios"); the report of options a session did not take (`unapplied`) never appeared live |
| T-CH19 | An agent tab for a host that is down waits; on connect the folder is checked and the approval asked in the tab; a missing folder ends the tab with its reason | pass: in jsdom (the tab waits and asks main nothing, opens on its own presence's connect only, checks the folder, asks for the approval in the tab, starts naming the host, and ends with main's sentence for a missing folder or a host main will not connect). Live run 7, on the merged build, host-b down after a link drop: the New agent dialog said the tab would wait, and opening it connected nothing; Start gave a tab that waited ("Claude starts in … when its host is connected"), and when host-b connected it checked the folder and started Claude there, with no message sent (no approval was asked: that folder was already approved). Not run live: the approval asked in a waiting tab and an agent tab's end for a missing folder (jsdom only); a waiting tab is memory only and is lost on a reload |

Mutation checks and the test files are listed under "Agents on any host" in the Unit Scope.

### Projects as Names in the UI Scenarios

A project as a name with a project folder: created with a name and a folder in one dialog, its
folders listed by host in Manage projects, its project folder changed there, hand-offs kept to the
host a command comes from, and no "home" or "other host" in what the UI says. No scenario was
run against a real remote host, except where a row cites a live run ("Cross-Host Scenarios":
T-CH11, live run 6, live run 7). "jsdom" means the real components and stores over a fake of
main's bridge; "the built app" means `npm run test:e2e:projects`, the app built from this tree and
launched on this computer with its own profile, HOME and mux home (main, the renderer and a real
mux daemon together, projects on this computer only); a live run is a separate launch of the
built app against real hosts.

| # | Scenario | State |
| --- | --- | --- |
| T-CH22 | New project: a name and a folder chosen with the Host and Folder controls; the project is created by name and its first terminal asked of main for that host and folder; an empty name is the folder's; a folder that is not there keeps Create off; a refused first tab stays in the dialog, a retry uses the same project, cancelling removes it; "New project from folder…" stays one step | pass (jsdom: `projectFolderDialog.test.tsx`, `manageProjectAgents.test.tsx`; the built app: a project created with a name and a folder on this computer opens with its terminal tab, a missing folder keeps Create off, and a project whose first tab main refused is gone after Cancel). Live run 7, on the merged build, on host-b: a New project with a name and a folder on host-b, checked there; its first tab was refused because the folder was removed before Create (T-CH15), the refusal stayed in the dialog, and a retry in an existing folder reused the same project (one project, not two) and opened its first tab on host-b in that folder; the project was renamed afterwards. Live run 6: Cancel after such a refusal on host-b left no project and no project tab. Not run: the rename between attempts, "New project from folder…" (it opens the system's folder dialog) |
| T-CH23 | Manage projects lists the folders a project uses on every host, the project folder first, from the agent windows, the terminal windows on other hosts and the terminal folders main keeps; Change… edits the project folder through the existing project edit and states its consequence | pass (jsdom: `projectFolders.test.tsx`, `manageProjectAgents.test.tsx`, `remoteAddDialog.test.tsx`; the built app: a new project's folder is listed as its project folder; main's existing `projectEditAttachments.test.ts` covers main's side of Change…). Live run 7, on the merged build: Manage projects listed a project's folders on this computer, host-b and host-a, its project folder first; Change… on the project whose project folder is on host-b edited that folder through the project edit, only that project was touched, its status said the connection was edited, and it was usable after |
| T-CH24 | Hand-offs by host: only the connected terminal tabs on the agent's host are listed and the chooser says so; a tab on any other host is refused when sending; a tab on another host is typed through its own presence, broadcast read from that presence's rows only; a new terminal for an agent on another host is created by main there; an agent nothing places on a host reaches no terminal | pass (jsdom: `offHomeWorkspace.test.tsx`, `terminalInput.test.ts`, `handoffChoosers.test.tsx`; the workspace test fakes the typing seam and the seam test fakes the stores, so no one automated test runs both). Live run 7, on the merged build: the workspace's hand-off for an agent on host-b, driven with a fixed line (not an agent's output), listed only host-b's terminal tabs with the chooser saying why, refused a terminal on this computer at sending, and typed the line through host-b's presence into a real pane of host-b's daemon, where it sat at the prompt unexecuted; nothing was typed on this computer |
| T-CH25 | No user-visible renderer string says "home host", a project's "home", "off-home", "other host" or "default place" | pass (`wording.static.test.ts`). Strings built at run time from parts, and text main or a host sends, are not seen by a static scan |
| T-CH9 | The existing addressing, consent, host-key, connection-state, focus and hidden-body suites pass | pass (the suites run with this change). Not unchanged: `terminalInput.test.ts` no longer asserts that a window on another host is always refused (it asserts the host rule's typing through that presence and its refusals), and the tests of the removed New window dialog and of the name-only New project dialog were replaced |

Mutation checks and the test files are listed under "Projects as names in the UI" in the Unit Scope.

### One Status Scenarios

One connection status per presence (a project's session on one host), and every surface derived
from it: the status bar with its host list, the project tab, the strip's strike-through, one
offline card with one Reconnect on every host, a terminal tab that waits for a host that is down,
and the Sessions dialog listing every presence. No scenario was run in a launched app or against
a real remote host, except where a row cites a live run ("Cross-Host
Scenarios": T-CH11, live run 6, live run 7); "jsdom" means the real components and stores over a fake of main's bridge,
with main's status events fed to the stores by the test.

| # | Scenario | State |
| --- | --- | --- |
| T-CH8 | One host of a three-host project goes down: only its tabs strike through; the project tab shows the badge; Reconnect in the status bar and in the host list reaches that host only | pass: in jsdom per surface (strip, project tab, host list, status bar line, card), each over the real presence store; main's part is the existing attachment suites (a status of one attachment goes on its own channel and its eviction leaves the others live); live in T-CH11 ("Cross-Host Scenarios"): a link drop of one real host struck through only its tabs within milliseconds, the other host and this computer stayed live with their connection untouched, and Reconnect from the status bar and from the host list reached that host only and returned into the same shells. The project tab's `! host` badge was seen live too, naming the dropped host ("not connected (1 of 2 hosts)" in the first pass, "(1 of 3 hosts)" in the second). Live run 7, on the merged build, the same kind of drop of host-b in a project with tabs on this computer, host-a and host-b: only host-b had status events and only its tabs struck through, every tab kept; the badge read "(1 of 3 hosts)"; the host list marked only host-b; the offline card named it; Changes, Explorer and Workgraph showed host-b's block with none of the data read before; Reconnect was offered in the status bar and the host list; this computer and host-a stayed live; no uncaught exception. A second project whose project folder is on host-b, disconnected by the same loss, connected again when it was selected (in about 0.1 s, no Reconnect click), into the same shell with its tab's folder kept. Limits: the loss was a server-side session kill only (a network drop and a keepalive timeout are an accepted exception, see "Cross-Host Scenarios"), of host-b only; while host-b was down the inbox labeled the agents on it "local" (a defect: docs/DESIGN.md "Cross-host model: presences and the project folder", "Known residuals"); no automated test runs main and the renderer together |
| T-CH9 | The existing addressing, consent, host-key, connection-state, focus and hidden-body suites pass | pass (the suites run with this change; the tests that read an attachment's status through the removed renderer store now read the presence store, and "here" on a host that is down expects a waiting tab) |
| T-CH19 | A host that is down: the tab waits; on connect the folder is checked; a missing folder ends the tab with its reason | pass: the terminal part passes in jsdom (accepted and waiting with the card, opened on its own presence's connect only, ended with main's sentence for a missing folder). The dialog offering defaults and a typed path on a host that is down was built with the folder controls ("One Create Path Scenarios"). Live run 7, on the merged build, host-b down after a link drop: the New terminal dialog offered its defaults and a typed path, Browse off, and opening it connected nothing; a real ⌘T on two struck host-b tabs each gave a waiting tab at once with the offline card saying what it waits for; the create asked for host-b itself (no Reconnect click) and, when host-b connected, the tab in an existing folder opened in its place there and the tab whose folder had been removed ended with main's sentence and its own Close button, nothing created for it on the host; meanwhile the panels stayed on the project folder's location (the open design question in docs/DESIGN.md). The agent tab that waits is under "Agents on Any Host Scenarios" |
| T-CH20 | A folder hint shows only where two tabs on one host would otherwise read alike; a tab is named by its session title, harness label or "shell", never by its directory | pass (unchanged rules; a waiting tab is named "shell" and carries its folder for the hint) |

Mutation checks and the test files are listed under "One status per presence" in the Unit Scope.

### Panels by Tab Location Scenarios

Changes, Explorer and Workgraph follow the active tab's location on any host, a pin is accepted on
any host where the project owns a record, and a location on another host is read, watched and held
only through the project's presence there. No scenario was run in a launched app or against a real
remote host, except where a row cites a live run ("Cross-Host
Scenarios": T-CH11, live run 6, live run 7); "jsdom" means the real panels, navigation value, `panelDataSync` and panel stores over
a fake of main's bridge, with main's status events fed to the presence store by the test; "main"
means the real `registerIpc`, `SessionManager` and store over fake providers.

| # | Scenario | State |
| --- | --- | --- |
| T-CH6 | Following: selecting tabs A (project folder's host), B (another host), A shows each location's own data and never the other's, for Changes, Explorer and Workgraph | pass (jsdom: `panelsByTab.crossHost.render.test.tsx`, each panel; tab B a recorded terminal window whose location main resolved, tab A a terminal started in the project folder); live in T-CH11 ("Cross-Host Scenarios"): the panels followed the tab's location across 12 switches between real hosts, with the limits stated there (Changes and Explorer share a dock group, so each was sampled in 6 of the 12; Workgraph was checked by its chip only, both locations having no beads; host-b had no changes, so its data under this computer's chip could be detected in Explorer only). Live run 6, on a build before the merged result: a sequence of 11 switches between tabs on this computer, host-b (a scratch repository, another folder, the agent tab) and host-a, run once with Changes showing and once with Explorer, Workgraph showing in both, every animation frame sampled for 3 s after each switch; this computer and host-b's repository each had their own changes and their own bead, so each of the three panels could show a mix: no frame paired one location's chip with another location's data, and every switch settled on its own location's data. Live run 7: after the reconnect and after the relaunch the panels read host-b's repository again (its own change and bead). Limit: read errors of a panel at a location on host-b were logged with the scope "This computer" (seen in the run 6 log; a defect in the same residuals). Not run: an automated test with main and the renderer together |
| T-CH7 | A pin on another host is stored, held through that presence, released on its edges, and shown as the project folder by an older build | pass in parts: stored and held, kept across the project folder's host going down, released on that presence's disconnect and close, held again after its reconnect (main: `panelPresenceWiring.test.ts`); the renderer asks for the hold only through that presence and sends no release while it is only on its way (`panelDataSync.test.ts`); the latest release's own store code and `shownLocationOf` read the stored pin and show the project folder, with and without a window there, and leave the row as it is (`npm run test:compat`; the five older builds before panel locations report that they have none). Live run 6: a pin to a tab's location on host-b, made from the location chip and again from the chip's list, held while a tab on this computer was selected, the panels showing host-b's data, and unpinning returned to following. Not run: a launched older build (an accepted exception, see "Cross-Host Scenarios"); a pin across its host's drop and reconnect on a real host |
| T-CH9 | The existing addressing, consent, host-key, connection-state, focus and hidden-body suites pass | pass (the suites run with this change; the tests that asserted the old rule, no follow and no pin on another host, were rewritten for the new one) |
| T-CH21 | A terminal opened on the project folder's host in another folder keeps that folder for following panels | pass: the stored folder is the location the panels follow to, is a location main serves and accepts a pin on, and is held through the project's own presence (unit). Live run 7: the panels followed such a folder on host-b, the project folder's host there, across a Disconnect and Reconnect and after the app's relaunch ("One Create Path Scenarios") |
| (floor) | A followed or pinned location that is `/`, a home directory or a directory containing a project folder is shown and read, never watched, and says "not live" | pass in parts: main asks no provider for a watch of it and answers `unwatched` (main: `panelPresenceWiring.test.ts`, a provider that records every watch it is asked for); the renderer records the answer and the chip says "not live" (jsdom). Not run: a real recursive watch or a real helper walk (that the tree is not walked is shown only by the provider never being asked), a launched app, a real remote host |
| (connecting) | A tab on another host whose presence is on its way shows "Connecting to <host>…" in the three panels | pass (jsdom: `panelsByTab.crossHost.render.test.tsx`, each panel, `connecting` and `reconnecting`; no data, no empty list, no error). The project's own presence on its way is unchanged and not covered |

Mutation checks: 79 rule mutations in all. The first 46 (the old same-host rules restored, each ownership and refusal
rule, the lender order, the navigation inputs and their subscriptions, the reaching presence in
the sync, the hold and release rules, the offline state and the chip), each failing a test. On the
first run 41 failed one; one rule (a window closed while its location is not shown evicts its kept
data) had no test, which was added, and three mutations that changed nothing a user sees were
replaced by ones that do. A further 33 cover the floor under a panel location's watch (each rule of
`isTooBroadWatchRoot`, the hold asking it, the read-only source, the home directory and the
unknown-home mark, held homes and the project store's folders per host, the verdict asked again
and the one reference kept, the hold's answer, the production wiring, the renderer's record of the
answer and the chip) and the connecting block (each panel, another host only, both states, read
from the reaching presence), each failing a test. On their first run 33 of 34 failed one: the
survivor removed a rule that another already implied (the asking project's folder is always among
the held homes), so that rule and its two mutations were removed, and one was added. The test files are listed under "Panels by location" in the Unit
Scope.

### Cross-Host Scenarios

The cross-host model (docs/DESIGN.md "Cross-host model: presences and the project folder") is
verified by the T-CH scenarios. Most rows are detailed in the five sections above ("One Create
Path", "Agents on Any Host", "Projects as Names in the UI", "One Status", "Panels by Tab
Location"); this section holds the live runs, the startup reconnect, the index of every row and
the gaps left at closeout. "The live run" is T-CH11; live runs 6 and 7 came later (below).
T-CH11 was specified as the owner's run; it was
made instead by an agent driving Playwright against the built app as an isolated test instance
(its own temporary profile and mux home), on a project whose project folder is on this computer,
with tabs on real hosts (host-a, host-b). It is TWO runs on two builds over ONE profile:

1. **Before the loss-report fix** of docs/ARCHITECTURE.md "Shared SSH Connection per Host" ("A loss
   report never depends on a channel operation"): two terminals were created on host-b, the first
   from "New terminal in another folder…" and the second by a real Meta+T on the first's tab (in
   about 0.1 s, with no dialog); a Claude was started on host-b, which recorded the approval for
   that folder under host-b's prefix, and was never sent a message. A link drop then raised an
   uncaught `Invalid Zlib instance` in main and nothing was shown offline: the defect that fix
   closes.
2. **On the fixed build:** the SAME profile, the app restarted on the rebuilt build, so this app
   restart crosses builds. After the restart host-b stayed offline until Reconnect (the startup
   reconnect, T-CH26, was not built yet); after Reconnect both of run 1's host-b terminals came back
   in the same shells, and run 1's never-conversed agent tab was gone (see the residuals below).
   Then: the New agent dialog on host-b (it showed no approval text: the approval was recorded in
   run 1) and a real Claude start; panels following (12 switches between host-b's terminal and
   agent tabs and this computer's tab, then A, B, this computer, A in the second pass); the link
   drop and Reconnect in two passes (the first with the project on this computer and host-b, the
   second on this computer, host-a and host-b). Only host-a's terminal was opened in this run (from
   "New terminal in another folder…").

The startup-reconnect change (T-CH26) was committed after run 2 ended. Two later live runs were
made the same way (an agent driving Playwright against an isolated test instance with its own
temporary profile and mux home, against host-a and host-b), with a project whose project folder is
on this computer and a second project, created in the run, whose project folder is on host-b.
Every link loss in them was a server-side kill of the instance's sshd session on host-b; host-a
and this computer were never dropped.

- **Live run 6**, on a build before the merged result (before its last three changes: copy path
  and Cmd+W in Content, the reconnect on selecting a project a host loss disconnected, and the
  chords wherever the window has the keyboard). Rows cite it for ⌘T and `+` on a tab on host-b,
  the New agent dialog's keys and the harness remembered across an app restart, the panels
  following with all three sampled, a pin on host-b, and Cancel of a New project.
- **Live run 7**, the final acceptance on the merged result: ONE isolated session across host-a
  and host-b, with a quit and relaunch of the app in the middle on the same profile and build, and
  three real Claude turns of one short prompt each ("Reply with exactly the word ok"). It ran the
  chords (T-CH12), copy path and Cmd+W, Enter at the defaults (T-CH13), Claude's start options on
  host-b (T-CH14), the removed-folder refusal on host-b (T-CH15), Browse and the folder check on
  host-b (T-CH16, T-CH17), waiting terminal and agent tabs (T-CH19), a terminal's folder across a
  reconnect and a restart (T-CH21), New project and Manage projects on host-b (T-CH22, T-CH23), a
  hand-off into host-b's daemon (T-CH24), the drops and reconnects (T-CH3, T-CH4, T-CH8), the
  reconnect on selecting a project the loss disconnected, and the cold start (T-CH26); copy path
  and Cmd+W are under "Content tab copy items and Cmd/Ctrl+W" above. Cleanup closed every tab,
  removed the scratch folders and shut the Cockpit mux down on both hosts; a process listing kept
  after it shows no Cockpit process left on either host. Several step-script checks failed for
  reasons of the script, not the app (a project-tab text match that missed the tab's number
  prefix; tab indices shifted because this computer's tab ended with the run's own local mux
  daemon at quit; a check expecting no messages on an agent that had conversed); the recorded
  data behind each row's claim was read directly, and the rows say only what it shows.

| # | Scenario | State |
| --- | --- | --- |
| T-CH11 | Live: on a real second host, open a terminal with ⌘T and an agent from the dialog, drop that host's link, reconnect, and confirm the panels follow | pass, with limits (an agent-driven run, not the owner's). First run, before the loss-report fix: Meta+T on host-b's tab opened a second terminal there at once. Fixed build: the New agent dialog opened on host-b with every field defaulted (the approval shown as Auto), and a real Claude was started with the Start button after the approval was changed to Ask, with no message sent; the panels followed the tab's location across 12 switches, and again A, B, this computer, A in the second pass, with no violation found (the check: every animation frame for 2 s after each click, Changes and Explorer each in 6 of the 12 switches since they share a dock group, the mixed-data check on those two only; Workgraph by its location chip only, both locations having no beads; host-b had no changes, so its data under this computer's chip was detectable in Explorer only); a link drop of host-b (the test instance's sshd session killed on the server), twice: host-b's tabs struck through within milliseconds and the project tab showed `! host` naming it, with no uncaught exception (the guarded channel operations log at DEBUG), while the other hosts stayed live with their connection untouched; Reconnect from the status bar (about 0.7 s, first pass) and from the host list (about 0.7 s, second pass) returned into the SAME shells with their markers intact and the agent tab reattached under the same agent id and session id; cleanup closed every tab, after which main listed no terminal or agent record, no agent on either host and 0 remote panes, and the Cockpit mux shutdown answered stopped (a check over ssh for leftover processes was reported by the agent that ran it but is not part of the kept evidence). Limits: the only loss tested was a server-side sshd session kill (no network drop without FIN or reset, no keepalive timeout: an accepted exception, below); only host-b was dropped, host-a and the project folder's host never; a drop during a running agent turn, the restore of an agent whose broker ended while its host was down, and Enter with a start at the default approval were not part of T-CH11 and ran later in live run 7 (T-CH4, T-CH13); a Reconnect started within about 1 s of a drop can resolve and then be taken down again when the project owns a stream channel nobody reads (production opens none; see "Known Verification Gaps: Shared SSH Connection per Host") |
| T-CH26 | Startup reconnect of recorded hosts: the project restored as active when the app starts, and one made active by `projects:activate`, attaches the hosts its windows are recorded on (open terminal records, agent windows, a pin on another host; never the project folder's host), in the background; a host that fails is a WARN and leaves Reconnect available; overlapping restores start one attach | pass: in main, `electron/main/ipc/coldStartAttach.test.ts` (the real `registerIpc` over fakes), `electron/main/providers/activeRestore.test.ts` (once per restore, nothing for a project already active), `electron/main/providers/recordedHosts.test.ts` (the derivation). Live: the T-CH11 rerun on the build before this fix showed the defect (after an app restart the other host stayed offline until Reconnect). Live run 7, on the merged build: after the app was quit and launched again on the same profile, the project shown at quit was shown again with no badge, and both host-a and host-b were attached by themselves about 2 s after launch, with no click and no Reconnect offered; every terminal tab on those hosts came back unstruck in the same shell, and both conversed agents came back (T-CH4). This computer's terminal was not part of the check: the isolated run's own local mux daemon ends with the app. Not run: a recorded host that cannot be reached at startup (an accepted exception, below) |

Every T-CH row and where its detail is:

| # | Short scenario | State | Detail |
| --- | --- | --- | --- |
| T-CH1 | Main creates a terminal on another host and answers with the record | pass | One Create Path |
| T-CH2 | ⌘T on another host's tab opens a terminal there | pass (live in T-CH11 and live run 6, both on builds before the merged result) | One Create Path |
| T-CH3 | An agent starts, restarts, resumes and forks through another host's presence under that host's consent | pass, with a limit (a stand-in codex; live Claude on host-b in T-CH11 and live run 7; a revived session loses the effort chosen at start) | Agents on Any Host |
| T-CH4 | A remembered agent on another host is restored on that presence's own edge | pass, with a limit (live run 7: conversed agents restored after their broker ended while the host was down and across an app restart; the effort chosen at start is lost) | Agents on Any Host |
| T-CH5 | Older builds keep an agent record and entry on another host and start nothing | pass (store code only) | Agents on Any Host |
| T-CH6 | Panels follow A, B, A across hosts with no mixed data | pass (live in T-CH11, and in live run 6 with every frame sampled for all three panels) | Panels by Tab Location |
| T-CH7 | A pin on another host is stored, held, released; an older build shows the project folder | pass in parts (a pin on host-b live in run 6) | Panels by Tab Location |
| T-CH8 | One host down: only its tabs strike through; Reconnect reaches that host only | pass, with limits (live in T-CH11 and live run 7) | One Status |
| T-CH9 | The constraint suites pass | pass (the rewritten tests are named per section) | each section |
| T-CH10 | A start naming a host other than the record's, or an unlisted host, is refused | pass | Agents on Any Host |
| T-CH11 | Live run on real hosts (agent-driven, two builds) | pass, with limits | this section |
| T-CH12 | ⌘T at once, `+` and its chevron menu | pass (live in run 7; `+` in run 6) | One Create Path |
| T-CH13 | The New agent dialog's defaults, keys and remembered harness | pass (live: the defaults in T-CH11 and run 6, the keys and a restart in run 6, Enter at the defaults in run 7) | One Create Path |
| T-CH14 | Start options checked by main | partial (Claude with options live on host-b in run 7; Pi, agy and Codex not run on a real host) | One Create Path, Agents on Any Host |
| T-CH15 | Folder check keeps Start disabled; a folder removed after the check | pass, with a limit (the terminal path live on host-b in run 7; the agent path on a real host not run) | One Create Path |
| T-CH16 | Completion, Browse, quick picks | partial (Browse and the check live on host-b in run 7) | One Create Path |
| T-CH17 | Folder listing by host: refusals, names only, bounds | partial | One Create Path |
| T-CH18 | Approval for a new folder, real path at start | pass | One Create Path |
| T-CH19 | A tab for a host that is down waits, then checks and asks | pass (terminal and agent tabs live in run 7) | One Status, Agents on Any Host |
| T-CH20 | Tab names and the folder hint | pass | One Create Path, One Status |
| T-CH21 | A terminal's folder on the project folder's host is kept | pass (live in run 7 across a reconnect and a restart) | One Create Path, Panels by Tab Location |
| T-CH22 | New project with a name and a folder | pass (live on host-b in run 7; Cancel in run 6) | Projects as Names in the UI |
| T-CH23 | Manage projects lists folders by host; Change… | pass (live in run 7) | Projects as Names in the UI |
| T-CH24 | Hand-offs by host | pass (live in run 7) | Projects as Names in the UI |
| T-CH25 | No "home" or "other host" wording in the renderer | pass (static) | Projects as Names in the UI |
| T-CH26 | Startup reconnect of recorded hosts | pass (live in run 7) | this section |

**Known gaps and residual risk.** These rows are pass or partial. Every part not run is listed
here: first what the owner accepted at closeout as not needed, then the open verification work.

Not run, accepted exceptions (the owner's decision at closeout):

- A real network drop (no FIN or reset) or a keepalive timeout (T-CH8, T-CH11): every live loss was
  a server-side kill of the sshd session, so a loss that only the keepalive notices, and how long
  the UI then shows a dead host as live, are shown by the unit suites alone.
- A slow or dead network mount under a listed folder (T-CH16, T-CH17): the 5 s bound and the
  helper's stuck-call answer are shown only with fakes and a fake clock, so a real hung read could
  hold the helper's one worker in a way no test reproduces.
- A third host that cannot be reached (T-CH8, T-CH26): never run beside two working hosts, so a
  connect that hangs instead of failing, at startup or on a switch, is shown only over fakes.
- Older builds launched as apps (T-CH5, T-CH7): only their store and tab-memory code ran
  (`npm run test:compat`), so an older build's main or renderer acting on a row its store keeps
  is not excluded by a run.
- Codex, Pi and agy on a real host (T-CH3, T-CH14): neither test host has them installed; they
  ran over the real helper on this computer with a stand-in codex, or through a fake manager, so
  their start options and approvals on a remote host are unproven there.

Open verification work:

- T-CH1, T-CH6, T-CH8: no automated test runs main and the renderer together (their live parts
  are the live runs').
- T-CH2: Meta+T on another host's tab ran live on builds before the merged result (T-CH11, live
  run 6); on the merged build live run 7 ran the chords on this computer only.
- T-CH3, T-CH4: the pane's Restart, a resume from the earlier sessions list and a fork of a real
  harness on another host were not run; in the drop during a running turn the run's own check
  that the turn was still shown running after the kill did not hold, so where in the turn the cut
  fell is not shown.
- T-CH7: a pin across its host's drop and reconnect on a real host.
- T-CH11 and live runs 6 and 7: agent-driven Playwright runs on an isolated instance, not the
  owner's run; T-CH11's app restart crosses builds; only host-b was ever dropped, host-a and this
  computer never (a project whose project folder is on host-b was dropped with it in live run 7);
  a Reconnect started within about 1 s of a drop while the project owns a stream channel nobody
  reads was not run live (production opens none; "Known Verification Gaps: Shared SSH Connection
  per Host").
- T-CH13: the harness remembered across an app restart was shown for Claude only, which the dialog
  also selects with nothing stored.
- T-CH14: the report of options a session did not take (`unapplied`) never appeared live; the
  first live attempt, whose picked model is host-b's Default, showed that model as the Default
  entry, and whether it was applied explicitly is not shown (docs/DESIGN.md "Known residuals");
  no real harness with options ran on this computer; that nothing reaches a harness's own
  configuration is by construction, not asserted.
- T-CH15: the removed-after-check sequence on the agent path on a real remote host, and a folder
  swapped for a link on a real host.
- T-CH16, T-CH17: completion as typed and its keys, links marked, a cut-short list, the cap, the
  time limit, the refusals and an older helper against a real host (Browse and the check ran on
  host-b).
- T-CH19: the approval asked in a waiting agent tab and an agent tab's end for a missing folder
  (jsdom only; live, the folder was present and already approved).
- T-CH22: the rename between attempts, and "New project from folder…" (the system's folder
  dialog).
- T-CH24: no one automated test runs both the workspace's chooser and the typing seam (each fakes
  the other; live run 7 ran them together once).
- T-CH25: strings built at run time from parts, and text main or a host sends, are not seen by the
  static wording scan.
- Panel floor and connecting rows ("Panels by Tab Location Scenarios"): a real recursive watch or
  a real helper walk, a launched app and a real remote host were not run for the floor; the
  project's own presence on its way is not covered by the connecting row.
- The Run panel runs only at the project folder, and the UI does not yet say where it runs (no
  test; see docs/DESIGN.md "Cross-host model: presences and the project folder").
- The integrated acceptance (T-CH1 to T-CH10 and T-CH12 to T-CH25 passing in ONE run on the merged
  result) was met for the live scenarios only: live run 7 ran them on the merged build in one
  isolated session across two real hosts, with a quit and relaunch in the middle, as each row
  says. The automated suites ran per package; one full vitest run on the content of the merged
  result had 8311 passed and 2 failed under load (the Markdown corpus test and one remote-RPC
  frame test), both passing when run alone; that run is not kept as a separate artifact. No single
  run combined the automated suites with the live steps.

Known residual behaviours, not gaps in a test: the agent tab of a session that never had a turn
and whose broker ended leaves the strip on reconnect with no message (observed live in T-CH11's
second run, after the restart and Reconnect); a terminal tab that waits for a host that is down
leaves the panels on the project folder's location (an open design question; seen again in live
run 7); a revived agent session keeps its model but loses the effort chosen at start (it shows
high; seen in live run 7 after a revival on reconnect and after an app restart, so T-CH3, T-CH4
and T-CH14 pass with this limit); the inbox labels agents on another host "local" (seen in live
run 7), and read-error log lines for a location on another host carry the scope "This computer"
(seen in the live run 6 log only); picking the model a host's Default stands for shows the
Default entry, and whether it is applied explicitly is not verified (live run 7). All are in docs/DESIGN.md "Cross-host model: presences and the project folder" ("Known
residuals").

### Terminal Backend Removal Scenarios

Cockpit mux became the only terminal backend: the two alternative backends, the terminal
multiplexer they drove, their settings, the backend switch, the remote PTY channel surface and
the `node-pty` dependency were removed, with no migration (docs/ARCHITECTURE.md "Terminal
backend"; docs/DESIGN.md "Terminal backend default"). These scenarios verify that end state. A
"tripwire" is an executable with the removed multiplexer's name placed first on `PATH` that
records each call and exits 127. "Full suite" means the unit suite, typecheck and the Go suites
on the final tree (435 test files and 7397 tests passed, none failed; `go vet` and `go test` in
`remote-helper`, `go vet` and `go test -tags libghostty` in `cockpit-mux`). Live runs used the
packaged app on isolated profiles (temporary profile, `HOME` and mux home, `AC_ISOLATED_RUN`,
`COCKPIT_MUX_EPHEMERAL`), recorded 2026-12-25; the two remote hosts are Linux x86_64 hosts with
lingering on, reached through a loopback SSH tunnel (docs/BUILD.md "macOS: SSH to a LAN host
fails with `EHOSTUNREACH`").

| # | Scenario | State | Evidence and residuals |
| --- | --- | --- | --- |
| T-P1 | Two `ConfigStore`s over one file whose `terminalBackend` is each retired backend value, `cockpit-mux`, `"x"`, `42` or absent: mux is in force, a save writes the constant, no warning names an outside writer's backend | executed-pass | `config.test.ts` (full suite) |
| T-P2 | Unparseable `config.json` on an established profile: mux in force; the file is copied to `config.json.unreadable-*.bak` before the first save | executed-pass | `config.test.ts` |
| T-P3 | A file holding the three retired terminal keys: ignored, gone after the next save, every other key and the consent records unchanged | executed-pass | `config.test.ts`, `src/shared/settings.test.ts` |
| T-P4 | `devEnv.mode` of `systemd-scope`, absent, the older builds' uncapped value, `none` or an unknown string resolves as docs/DESIGN.md "Terminal backend default" says | executed-pass | `config.test.ts`, `src/shared/settings.test.ts` |
| T-P5 | A saved strip order holding `term:control:*`, `term:session:*`, `term:mux:*`, `term:host:*` and `agent:*` ids: once the mux source is authoritative only the first two kinds are gone; nothing is dropped while the source is loading or disconnected | executed-pass | `useUnifiedStrip.test.tsx` |
| T-P6 | `npm run test:compat` with the latest release and the release before it in its list: their store, settings and resume-file code runs on a profile this build migrated and used. The profile's `config.json` is the fixture's, so an older build reading this build's `cockpit-mux` mirror, or a file without the retired keys, is not exercised (only `config.test.ts` pins what this build writes) | executed-pass | `npm run test:compat` on the final tree |
| T-P7 | Store migrations: the static create-only test and the backup suite pass unchanged; no migration was added | executed-pass | `electron/main/store` suites (full suite); `electron/main/store/migrations.ts` unchanged by the removal |
| T-R1 | The leftover gate equals the approved list | executed-pass | `src/shared/leftoverGate.static.test.ts` (full suite) |
| T-R2 | Tripwire: zero calls across the unit suite | executed-pass | The whole unit suite on the final tree under a tripwire, with the caller's cockpit and multiplexer variables unset: the tripwire log is empty. 438 test files (434 passed, 2 skipped) and 7423 tests (7408 passed, 13 skipped); two tests failed by timeout only under the full run's load and passed when run again alone under the tripwire, also with no call: the Markdown corpus parity test in `src/renderer/content/markdown.test.tsx` (30 s limit; about 25 s when run alone) and "reassembles a large frame fed one byte at a time" in `electron/main/providers/remote/remote-rpc.test.ts` (5 s limit). Residual: a tripwire sees only a lookup through `PATH`, not a call by absolute path; the leftover gate (T-R1) keeps the name out of the code, so no code can name such a path. Risk: the corpus test runs close to its limit and can fail a loaded full run |
| T-R3 | Tripwire: zero calls across `test:e2e:mux`, `test:e2e:callback`, `test:dev:supervisor`, each `verify:*` script and one isolated session that opens a terminal, splits, opens Run, opens a harness terminal window and quits | executed-pass | Tripwire log empty after `test:e2e:mux` (29 passed), `test:e2e:callback` (20 passed), `test:dev:supervisor`, `test:e2e:mux:guardian`, `verify:content-modes` (84 of 84 local checks), `verify:content-tabs` and one isolated packaged session (terminal, split, Run, a harness terminal window started on a stub harness, quit with exit code 0). Both verify scripts exited 1 on their first attempt and passed when run again; the first failure's cause was not recorded |
| T-R4 | The unit suites named in the agent-rules regression commands pass when started from inside a pane of the removed multiplexer and from inside a cockpit terminal, with no `env -u` prefix | executed-pass | The 68 test paths of those commands in three environments (cockpit-terminal variables with fake values; those plus the removed multiplexer's two variables with fake values; inside a real throwaway pane of it): 175 files and 3483 tests passed each time. Residual: the callback values were fake, not a live socket |
| T-R5 | The setup check and the first-run screen list no row for the removed multiplexer; a machine without it shows no warning | executed-pass | `SETUP_TOOLS` in `src/shared/setupCheck.ts`; `electron/main/setupCheck.test.ts`, `welcome.test.tsx` and the setup-check mutation of `settingsDialog.test.tsx` (full suite) |
| T-R6 | Preferences shows no backend row, no switch and no session-sharing row; the dev-environment mode row offers the cap and "no cap" | executed-pass | `settingsCatalog.test.ts`, `settingsDialog.test.tsx` |
| T-M1 | Main mux suites: `providers/local/{mux,mux.injection,muxHarnessWindows,muxResident}`, `providers/remote/{mux,muxClient,muxConnection,muxResident,muxTerminal,muxTerminal.callback,muxTerminal.harness,muxTerminal.move,hostMux}` | executed-pass | Full suite |
| T-M2 | Connection and transport: `hostConnection`, `hostLink`, `sharedTransport.reattach`, `transport.conformance` without PTY cases | executed-pass | Full suite. Residual: each rule's mutation check was recorded when the rule was written and was not repeated at closeout |
| T-M3 | `electron/main/agent/**`, `windows/**`, `callback/**`, the addressing, agent-hold, scope and settings-consent IPC tests, `config.test.ts`, `singleInstance.test.ts`, `store/**` | executed-pass | Full suite |
| T-M4 | Renderer: the terminal, pane-renderer, workspace (strip, hand-off, terminal input, panel data sync, callback open, panel reveal, `activatePanel`), Run panel, All projects area and agent suites | executed-pass | Full suite |
| T-M5 | Go: `go test -tags libghostty ./...` in `cockpit-mux`; `go test ./...` and `go test -race ./...` in `remote-helper` | executed-pass | `go vet` and `go test` in both modules on the final tree. Residual: the `-race` run of `remote-helper` is not in the closeout evidence |
| T-M6 | Live, local: the Run panel runs a command in its own terminal; Ctrl+backtick focuses the terminal; a split takes the keyboard; zoom; mouse; a harness terminal window opens and resumes; a hand-off types one line and is refused under broadcast | not-executed (owner exception) | Covered in part only: `test:e2e:mux` drives splits, the keyboard contract on both renderers, zoom across reload and relaunch and the Run panel's private tty opening; the isolated session opened a harness terminal window on a stub. Not run live: a Run command executing, Ctrl+backtick, mouse input, a harness window's Resume, a hand-off and its refusal under broadcast |
| T-M7 | Live, local: quit and relaunch with the daemon alive: surviving shells reattach; `cockpit open` from a surviving pane works once its project is activated | executed-pass | `test:e2e:mux` "keeps the same live mux shell across an Electron quit and relaunch"; `test:e2e:callback` scenario 19 (docs/test/terminal-callback-socket.md) |
| T-I1 | `npm run test:dev:supervisor`: a normal launch carries neither the marker nor a mux home override nor a temporary profile; an isolated launch carries the marker, a private mux home and a temporary profile | executed-pass | `npm run test:dev:supervisor`, twice |
| T-I2 | An isolated run that started an agent host stops it on quit; a normal run does not; a run with the marker but no mux home is not isolated | executed-pass | Unit tests only: `isolatedRun.test.ts` (`readIsolatedRun`, `createIsolatedQuitGate`). Residual: no live quit of an isolated run with a real agent host was observed |
| T-I3 | The isolated-run guardian sees its owner alive under the C locale and under non-C locales, and removes the profile and build directories only after the owner is gone | executed-pass | `scripts/test-isolated-run-guardian.mjs` under `C`, `de`, `fr_FR.UTF-8` and `ja_JP.UTF-8`; `npm run test:scripts` (`test-process-table.mjs`) |
| T-I4 | After every isolated, e2e and `verify:*` run, no mux daemon of that run's home remains, and no process outside the run was signalled | executed-pass | A process snapshot after each run of T-R3 and after the remote runs: no daemon of a run's home left; the guardian regressions leave a process outside the run alone |
| T-I5 | `bin/run-isolated` and `npm run dev:isolated` never touch the historical dev profile, the packaged profile or the default mux home | executed-pass | For a live run of each, `lsof` over the run's processes: no open file under either real profile, their log directories or the default mux home; the run's main process carried `AC_ISOLATED_RUN=1`, `COCKPIT_MUX_EPHEMERAL=1` and a private `COCKPIT_MUX_HOME` |
| T-C1 | `npm run test:e2e:callback` on mux: the variables with a key of its own in the first pane, a split and a new window; project B's pane created after A started the daemon opens into B only | executed-pass | `test:e2e:callback` scenario 17 |
| T-C2 | The callback coverage ported from the removed backends: the listener bind awaited before a terminal attach and an unbound listener injecting nothing (over the mux launcher); the `cockpit open` renderer leg; linked worktree, symlinked directory and external file paths; a stale or missing socket fails `not-connected` and changes nothing | executed-pass | `electron/main/callback/muxInjectionEndToEnd.test.ts` (full suite); `tests/e2e/callback-open.spec.ts` (6 passed); scenario 17's paths and stale-socket cases |
| T-C3 | TS and Go read the same callback fixtures; a request naming a pane kind other than `mux` is treated as carrying no pane on both sides | executed-pass | `src/shared/callback/protocol.test.ts`; `remote-helper` `TestEnvelopeAcceptsAMuxPaneNoPaneAndTreatsAnotherKindAsNoPane` |
| T-C4 | A pane made by the in-pane `cockpit-mux pane split` lacks the variables (documented limitation) | executed-pass | `test:e2e:callback` scenario 17 (pane split and window new) |
| T-H1 | Read-only inventory of each remote host before rollout: OS and architecture, lingering, the dev-environment scope's state and processes, a running mux daemon | executed-pass | Both hosts: Linux x86_64, lingering on, `cockpit-devenv.scope` inactive, no mux daemon, nothing of the app installed; one host also ran the user's own sessions of the removed multiplexer, started outside the app. Nothing was changed |
| T-H2 | Connect a remote project and open a terminal: the daemon starts; on a host that passes preflight the pane's `/proc/<pid>/cgroup` contains `cockpit-devenv.scope`; on one that does not, the uncapped WARN is logged and shown | executed-pass | The daemon and the pane ran in `cockpit-devenv.scope` with `MemoryMax` 32 GiB, `TasksMax` 4096 and `OOMPolicy=continue`; a disconnect and reconnect kept the pane; `cockpit open` from the pane exited 0; two shutdowns (refused while a terminal was live, then stopped once its session was destroyed) left the scope inactive. Residual: both hosts pass preflight, so the uncapped branch for a host that cannot run the scope is covered only by `envLauncher.test.ts` |
| T-H3 | On a capped host, a memory bomb in one pane: only that process is OOM-killed (`oom_kill` above 0, `oom_group_kill` 0), the scope stays active, other panes live; a changed limit reaches the running scope | not-executed (owner exception) | Needs a live run on a capped host |
| T-H4 | Drop the link (sleep and wake, or a killed transport): the project reports the drop, reconnects, and terminals show their content with no user action | not-executed (owner exception) | Only an app-driven disconnect and reconnect ran (T-H2, T-H8), which kept the pane listed. A dropped link was later run in T-CH11 ("Cross-Host Scenarios": a server-side sshd session kill, then Reconnect by the user), which does not run this scenario: terminals coming back with no user action is still unrun. Live run 7 later dropped host-b the same way several times; its terminals came back in the same shells when the host connected again, asked for by a new tab on that host or by selecting the project whose project folder is there (each a user action), never with no user action at all |
| T-H5 | `cockpit open README.md` from a remote mux pane opens a Content tab in that project and the terminal keeps the keyboard | not-executed (owner exception) | The CLI exited 0 from a remote pane (T-H2, T-H8); the Content tab and the keyboard were not checked |
| T-H6 | A project whose home is one host opens a terminal window on the other; backgrounding the project and returning finds the window attached | executed-pass | Live run 7 ("Cross-Host Scenarios"), after this removal closed: a project whose project folder is on this computer (not on a remote host) opened terminal windows on host-b and host-a; another project was shown for several steps, and on returning every one of those windows answered in the same shell it was created in (the same shell process ids as at creation). Not run: the same with the project folder on a remote host and the window on another |
| T-H7 | After a helper source change, a reconnect uploads the helper under its new source hash and the `cockpit` link points at it | not-executed (owner exception) | Each fresh host received the helper under its source-hash name on first connect; a reconnect after a source change was not run |
| T-H8 | A held scope: with `cockpit-devenv.scope` held by an unrelated long-running process (`systemd-run --user --scope --unit=cockpit-devenv sleep 600`), connect: the daemon starts uncapped with a WARN, and the unrelated process is not stopped | executed-pass | The connect succeeded; the daemon and its pane ran outside the unit; "dev-env uncapped … `cockpit-devenv.scope` is already active and no Cockpit mux daemon …" was WARNed on the connect and on the reconnect and counted in the status bar's problems; the holder still ran after the final disconnect and was stopped by the operator |
| T-H9 | During the remote runs no process of the removed multiplexer is started by the app's account session on either host (process lists before and after) | executed-pass | Before and after T-H2 and T-H8 (the only remote runs) the process lists match: none on one host, the user's own two pre-existing sessions unchanged on the other; every pane reported no such variable in its environment |
| T-K1 | After `npm install`, `node_modules/node-pty` and `node_modules/cpu-features` are absent; `npm run native:rebuild` rebuilds only `better-sqlite3` | executed-pass | `package.json` and `package-lock.json` hold no `node-pty`, and `node_modules/node-pty` is absent after `npm ci`; `npm ci` with its scripts ran the postinstall that strips `cpu-features`; `npm run native:rebuild` built only `better-sqlite3`; after that `npm ci` neither `node_modules/node-pty` nor `node_modules/cpu-features` exists |
| T-K2 | `npm run package:dir` builds; the packaged app launches from the Dock and opens a terminal; `git checkout -- package.json` restores the source file afterwards | not-executed (owner exception) | `npm run package:dir` built (exit 0) and `git checkout -- package.json` restored the file; the packaged app opened terminals when launched by the test drivers. A launch from the Dock (launchd's minimal `PATH`) was not run |
| T-K3 | A checkout with no mux artifact: `npm run dev` stops before starting, naming the command to run | executed-pass | `scripts/test-check-mux-artifact.mjs` runs the `predev` check as a process (it exits non-zero exactly when `cockpit-mux/dist` has no artifact for this machine and names `npm run mux:build`). Residual: `npm run dev` itself was not run on a checkout with no artifact |
| T-S1 | SSH host keys: a hashed entry with another key is refused; wildcard and negated patterns evaluate; `@revoked` is refused; an unknown host is asked about and pinned; the plaintext mismatch is refused; hosts already in the user's `known_hosts` still verify | executed-pass | `transport.sshd.test.ts` against a loopback `sshd`; `knownHosts.test.ts`, `transport.hostkey.test.ts`, `transport.conformance.test.ts`; the two real hosts' presented keys verified against the user's real `known_hosts` by the app's verifier. Residual: no direct connect from the app with the user's own `known_hosts` ("Known Verification Gaps: SSH Host Keys") |
| T-S2 | The package carries the third-party notice file, no Claude CLI executable and no file of the Claude Agent SDK; the SDK is downloaded into the app's profile only after the user agrees in main's dialog and is loaded only from there; every Claude start runs the `claude` on the login PATH of its host, refused in plain words naming the host when it is missing, unreadable or older than `CLAUDE_MIN_VERSION` (the pinned SDK's `claudeCodeVersion`); a helper older than the check says to reconnect | not-executed (owner exception) | `electron/main/callback/packaging.test.ts` pins the notice as an `extraResources` entry with no pending banner, and electron-builder's own node_modules matcher (over `electron-builder.yml`) leaves out every file of the SDK and of its `claude-agent-sdk-<platform>` packages, nested copies included (docs/BUILD.md "Claude Agent SDK: not packaged; downloaded by the user into the app's profile"); the SDK is a `devDependency` kept external to the main bundle; "Claude Agent SDK download" in Unit Scope (the download, the consent and the loader); `src/shared/agent/claude.test.ts` (the floor equals the SDK's `claudeCodeVersion`); `remote-helper` `agent_claude_version_test.go` (the spec needs the floor, the version check under the broker's environment, the refusals before any other lookup of the binary, an attach to a live broker asks no version); `electron/main/agent/claudeVersion.test.ts` (a real helper and a stand-in `claude`: the floor in every start, each refusal's words with the host's name, an older helper's refusal, a resume attaching to a live broker whatever the host's CLI); `electron/main/agent/host/claude/adapter.test.ts` (the SDK is given the bare `claude`, this computer's availability from `claude --version`, "SDK not installed" before it). Residual: no real `claude` was run, no real registry was contacted, and no complete package (app build, notice resource, signing) was built or inspected ("Known Verification Gaps: Claude Agent SDK Download") |
| T-S3 | Keeping windows of a deleted project: a failed record insert refuses and deletes nothing; a project with no home location refuses; a non-absolute remote path is refused at add | executed-pass | `windows/keepDelete.wiring.test.ts`, `windows/moveWiringCore.test.ts`, `ipc/projectsRemotePath.test.ts`, `shell/remoteAddDialog.test.tsx` |
| T-S4 | An attachment of a project active a minute ago survives a reaper sweep; a rename edit closes nothing; a connection change sends a final `disconnected` that tears the renderer attachment down | executed-pass | The reaper cases over a real `SessionManager`; `ipc/projectEditAttachments.test.ts` |
| T-S5 | Show, hide, show with an external worktree selected: the selection is sent again and the extra watch resumes | executed-pass | `workspace/panelDataSync.selectionBase.test.ts` |
| T-S6 | Two agy options with equal titles get distinct labels or a refused question; the answer carries the chosen value | executed-pass | The agy question tests (a duplicate value refused, a duplicate label told apart) |
| T-S7 | A strip rename and `/rename` agree; one title cleaner gives the same result locally and on a remote host | executed-pass | `renameAgentTab.test.ts`; `sessionTitle.test.ts` over the fixture the Go helper's `agent_rename_test.go` replays. Residual: no live remote host |
| T-D1 | The docs validator passes; the Markdown corpus test passes over the rewritten docs | executed-pass | The validator; the corpus parity test in `src/renderer/content/markdown.test.tsx` (full suite, and again over these docs as finally edited) |
| T-D2 | No durable doc outside the persisted-data rows of docs/DESIGN.md "Terminal backend default" names the removed multiplexer or its backend values; every `file:line` reference resolves | executed-pass | A case-sensitive search of the durable docs, the README, `AGENTS.md` and `CLAUDE.md` matches only those rows; each `path:line` reference to a source, script, config or doc file in the durable docs, the README, `AGENTS.md` and `CLAUDE.md` (194 at the final check) names an existing file and a line inside it (existence only, and only the first line of a list, not what the line says) |

**Closeout exception.** The project owner approved closing the removal with eight scenarios
marked `not-executed (owner exception)` still unrun. One of them, T-H6, was run later in the
cross-host live run 7 and is now `executed-pass` (with the project folder on this computer only);
the seven still marked remain open verification work, not passes. The gap and risk of each:

- **T-M6:** a Run command executing, Ctrl+backtick, mouse input, a harness window's Resume, and
  a hand-off with its refusal under broadcast were not run live. Risk: a regression in local
  terminal input or focus that only a real window shows; the unit and e2e suites cover each
  piece separately.
- **T-H3:** no memory bomb ran on a capped host, and no limit change was pushed to a running
  scope. Risk: a cgroup OOM could take down more than the offending process (every pane on the
  host) if `OOMPolicy=continue` did not apply as designed; `envLauncher.test.ts` pins only the
  command line.
- **T-H4:** no sleep and wake was run, and no drop was followed by a return with no user action.
  A killed transport did run live (a server-side sshd session kill, in T-CH11 and live run 7,
  "Cross-Host Scenarios"), and the terminals came back in the same shells after Reconnect, a new
  tab on that host or a selection of the project. Risk: after a sleep and wake, or with nobody
  acting, a project could stay `reconnecting` or show blank terminals; those paths are covered
  only over fakes (`hostLink.test.ts`, `sharedTransport.reattach.test.ts`).
- **T-H5:** the Content tab and the keyboard after a remote `cockpit open` were not checked.
  Risk: the tab could fail to open, or open without the terminal keeping the keyboard; the CLI's
  exit code and the renderer leg are covered separately.
- **T-H7:** no reconnect after a helper source change was run. Risk: a host could keep running a
  stale helper; the hash-keyed atomic upload is unit-tested.
- **T-K2:** the packaged app was not launched from the Dock. Risk: with launchd's minimal `PATH`,
  `br` or a harness could go unresolved if the PATH bootstrap regressed (docs/ARCHITECTURE.md
  "Configuration and Environment Contracts").
- **T-S2:** a built package was not inspected for the notice file or for the absence of the SDK,
  and the download was never run against the real registry or in a packaged app. Risk: a package
  could ship without the notice, or a first Claude start in the packaged app could fail to install
  or load the SDK; the matcher test and the fake-registry tests cover each rule separately.

**Lint at closeout.** `npx eslint .` on the final tree reports 17 errors and 1 warning; the tree
before the removal began reports 23 errors and 1 warning. No file has more problems than before,
and four scripts the removal touched have fewer. What remains is older: `no-empty` in the
isolated-run and mux-e2e guardian and runner scripts, one `no-useless-escape` in
`scripts/test-mux-e2e-guardian.mjs`, one `no-empty-pattern` in `tests/e2e/mux-topology.spec.ts`
and one `react-hooks/exhaustive-deps` warning in `src/renderer/terminal/XtermView.tsx`.

### Remote Holder Read Scenarios

`muxHolders.test.ts` runs the probe in a real shell against a throwaway HOME with a stand-in binary, and the read
against a fake daemon; `hostMux.test.ts` drives real `RemoteProvider`s and `HostConnection`s; `ipc.test.ts` and
`agentHoldWiring.test.ts` drive the gates. No SSH.

| ID | Scenario | State |
|---|---|---|
| T-RH1 | The read names no project, returns each window's project and pane, closes its channel, and only ever runs `bridge`: nothing is provisioned, started, upgraded or stopped, and no bridge is opened | pass |
| T-RH2 | No mux home, no socket or a refused socket (three tries) holds nothing, subject to T-RH6; a stopped daemon with a store is named in the delete and rewind dialogs | pass |
| T-RH3 | A channel or transport failure, a timeout, any other exit, a project or host not connected, a connection changed under the read, an unreadable or malformed answer, and unproven spec support refuse | pass |
| T-RH4 | Archive, unarchive, delete and rewind of a session on a remote host refuse one a harness window there runs, and refuse when the host read fails; this computer's daemon still counts; a session on this computer asks no host | pass |
| T-RH5 | With a real `cockpit-mux` binary in a throwaway HOME (opt-in, `COCKPIT_MUX_HOLDERS_LIVE`): stopped reads start nothing, a running daemon's window is read | pass on this computer (macOS), 2026-12-29; not run over SSH or on Linux |
| T-RH6 | A mux home whose `host-name` names another machine refuses, for a missing and for a refused socket, as does an unreadable `host-name`, a failing `uname` or an unsearchable mux home; this machine's name or no file holds nothing; the probe passes a csh-family login shell (`tcsh`) | pass |

### Harness Terminal on a Remote Host

"Open in terminal" on a remote project folder and another connected host (the vendor CLI terminal proposal, T13,
T14, T19, T23). Stand-in harness scripts, fake daemons and the real helper over pipes; no SSH, no real harness.

| ID | Scenario | State |
|---|---|---|
| T-RT1 | The gate: the approval of the window's host (an unapproved one refused before anything is asked of it), the executable found there, a remote backend without host checks refused, a local window's spec unchanged; Resume in place resolves both again (`harnessTerminal.remote.test.ts`, `scopeWiring.test.ts`) | pass |
| T-RT2 | `agent-which`: the login-shell `PATH`, grok's install directories, empty when absent, refusals, an older helper rejects (`agent_which_test.go`, `agentWhich.test.ts`) | pass |
| T-RT3 | Host checks and grok's reads come from that host's provider and helper alone; grok availability there (`presenceWiring.test.ts`, `ipc.test.ts`) | pass |
| T-RT4 | A remote provider refuses a harness spec with no executable; support follows `pane.respawn` and only while connected (`providerBase.test.ts`) | pass |
| T-RT5 | The dialog opens on the chosen host; while that host is down "Open in terminal" hands the caller a waiting tab and asks that host nothing (disabled with its reason only for a caller that takes no waiting tab) (`AgentLauncher.test.tsx`) | pass |
| T-RT10 | "Open in terminal" on a host that is down: the waiting tab connects only that presence, then checks the folder and the approval (asked in the tab), then main creates the harness window there (`windows:create` with `harnessTerminal`) and the terminal tab takes the tab's place and selection; main's refusal is said with Try again, an approval refusal asks again, a tab closed while waiting creates nothing (`agentsOnAnotherHost.test.ts`, `pendingAgentBodyFocus.test.tsx`) | pass (jsdom); not run live |
| T-RT6 | A window on another host: linked, asks before a close from the strip and ⌘W, Resume in its own scope, no view switch (`offHomeWorkspace.test.tsx`, `scopedTerminalPanel.test.tsx`, `terminalWorkspace.test.tsx`) | pass |
| T-RT8 | The pane's `PATH`: a script harness whose interpreter is only on the login `PATH` starts with it and fails without; absolute entries only, at every creation site and Resume, never stored (`agentWhich.test.ts`, `muxTerminal.harness.test.ts`, `terminalCommand.test.ts`, `agent_which_test.go`) | pass |
| T-RT9 | `windows:create` takes the window host's support, approval, executable, Pi level and grok reads (`windowsWiring.test.ts`); a remote dialog shows the other harnesses before grok answers (`ipc.test.ts`, `AgentLauncher.test.tsx`) | pass |
| T-RT7 | Live: a real remote host and daemon with each harness (P8) | not-executed |

### Native Grok Scenarios

A scripted ACP server as `grok` on a test-only `PATH`, the real helper over pipes, fake mux daemons; no SSH, no
real grok. Each rule below fails a test when broken in the code.

| ID | Scenario | State |
|---|---|---|
| T-GK1 | `agent:start` for grok needs the approval of the resolved path on the session's host, refuses a named approval, and an agent on another host uses that presence's helper and approval list (`ipc.test.ts`, `createWindow.test.ts`) | pass |
| T-GK2 | A new session starts at Ask whatever any stored default says; a missing, unreadable or foreign record is Ask; `{ grokLevel }` is never another harness's level (`grokManager.test.ts`, `permissions.test.ts`, `permissionRecord.test.ts`) | pass |
| T-GK3 | One writer on the native side: a resume attaches to this project's live broker, two starts of one id make one process, another project's or directory's broker refuses, no listing refuses, an id grok does not list refuses, grok's own held refusal stops the broker it launched (`grokManager.test.ts`) | pass |
| T-GK4 | One writer between the views: a terminal pane refuses a native resume, restart and restore; a broker, a remembered tab and a native start under way refuse a terminal open; an unreadable source refuses both, the native refusal naming the cause; no view switch (`grokManager.test.ts`, `harnessTerminal.grok.test.ts`, `twoViews.test.ts`). The production wiring: a native start through the real manager is refused by each of the three terminal sources alone (an open starting now, this computer's daemon over a fake daemon's socket, the presence's host) and passes them with none, and a native start under way is told to a terminal open on that host and on this computer (`presenceWiring.test.ts`) | pass |
| T-GK5 | Restore: the tab starts again under its agent id at Ask, loads its session and sends nothing; a gone conversation or a refused start halts it; a lost helper channel does not; withdrawn consent starts nothing; a terminal tab on the session, or terminal tabs that cannot be read, start nothing and write neither `halted` nor a try, the tab names the reason, and the next connect starts it once the tab is gone or the read works (`grokManager.test.ts`) | pass |
| T-GK6 | Reattach with and without a running turn, a lost view channel, an approval raised before a reattach, Close tab's stop order (`grokManager.test.ts`) | pass |
| T-GK7 | A listed broker this run did not start is attached, and one whose grok is gone ends the tab without retrying; the helper's stop records are told once (`grokManager.test.ts`) | pass |
| T-GK8 | The login-shell route: grok found only through the login profile; start, turn, approval, detach, reattach, restore (`grokManager.test.ts`) | pass |
| T-GK9 | grok was sent only allowlisted methods with exact params, nothing was written under its home, and no log line or notice holds a prompt, a host name or a raw frame (`grokManager.test.ts`) | pass |
| T-GK10 | The helper: an update of an earlier tool call starts no self-started turn, and a view's cancel ends that state (`agent_grok_test.go`) | pass |
| T-GK11 | The restart gate's `background` reason for grok only (`restartGate.test.ts`); the dialog starts grok natively with the fixed approval line (`AgentLauncher.test.tsx`); every harness site lists grok (`harnessExhaustive.test.ts`, `agent_harness_exhaustive_test.go`) | pass |
| T-GK12 | Older builds on a profile holding a native grok tab: listed under no project, nothing started, the record, the entry and grok's own files kept (`npm run test:compat`) | pass |
| T-GK14 | Pane controls: a background command's Stop, Stop all and Withdraw reach grok with exact params from their own pane only; another project's pane or an unknown row or message id sends nothing; a host without the capability refuses; a Send now stays listed until `steer_settled` or `not_pending`; background rows stay running in the view after an interrupted turn (`grokManager.test.ts`, `host/grok/adapter.test.ts`, `session.test.ts`, `ipc.test.ts`, `hostProtocol.test.ts`, `backgroundControls.test.tsx`) | pass |
| T-GK15 | The one grok consent list says what holds in each view: a terminal tab's approvals cannot be seen or answered; an agent tab can still act without asking (`grok.test.ts`) | pass |
| T-GK16 | Frames captured from grok 2.0.31 (placeholder content), through the in-memory proxy: grok's read of its own output (`get_command_or_subagent_output`) in a turn it started itself and from a subagent does not stop the session, a call that differs from its shape in input, classification, kind or title does; a replay of a subagent's commands (`_meta.isReplay`) is history before or after the load's answer, interleaved for several children, and after a gap for a child seen spawn live; an unmarked one is judged; a replayed subagent reads as its replayed end says (also over the real helper, `grokManager.test.ts`); after an Interrupt a running subagent's steps stay running and the main turn's own read interrupted (`adapter.test.ts`, `policy.test.ts`) | pass |
| T-GK13 | Live: an isolated cockpit with a real grok at Ask | not-executed |

## Linked Documents

- [Native agent launch profiles test matrix](test/agent-launch-profiles.md) — FR-25, fixture and live results.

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
