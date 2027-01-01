<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=architecture -->

# Architecture

## System Overview and Boundaries

The Agent Cockpit is an Electron application: a sandboxed React renderer, a
narrow preload bridge, and a capability-bearing main process. It drives a CLI
coding agent against one active repository — local or remote over SSH — and
presents review surfaces around it — read-only except beads edits via task
detail. The organizing principle is the
**`WorkspaceProvider` seam**: the renderer addresses a named project's provider (or a
location) through typed IPC and never knows whether the project is local or remote.

The durable architectural boundaries are:

- **Renderer sandbox + narrow preload.** The renderer runs with
  `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`. It has no
  Node or filesystem access; it sees only typed payloads via `window.api`. The
  preload forwards typed IPC and carries no business logic.
- **App writes are narrow.** The app writes its app-local SQLite store under
  `userData/`, and — as the single exception — beads issue state through the `br`
  CLI (never the beads SQLite DB or working tree directly; see NFR-2). It does not
  otherwise mutate the repository or git state.
- **Agent-terminal as the primary write path.** All working-tree and git
  mutation happens through the CLI agent the user runs in the embedded terminal
  (or the Run panel); the lone app-side exception is beads issue state via `br`.
  Every terminal is a pane of **Cockpit mux**, the one terminal backend: an
  independently runnable Go daemon ([`cockpit-mux/`](../cockpit-mux/)) that owns
  the PTYs, the logical sessions, windows and panes, and their scrollback, one
  daemon per mux home on this computer and on each remote host. It is resident
  (a disconnect or an app quit closes only the client channel), so panes survive
  restarts; its sessions are namespaced by project id. `terminalBackend` is a
  constant `cockpit-mux` in [src/shared/settings.ts](../src/shared/settings.ts)
  (`TERMINAL_BACKEND`); no setting, value or switch selects another backend (see
  "Cockpit-mux backend (macOS/Linux)" and "Terminal backend" under Configuration
  and Environment Contracts). Normal development retains Electron's historical
  `agent-cockpit` `userData` profile and the default persistent mux home. The
  packaged app's `Agent Cockpit` profile remains separate by explicit user choice;
  no automatic profile migration occurs. Test and explicitly isolated development
  launches use their own profile and mux home with scoped cleanup. Every
  other surface (changes, content viewer, notes, sessions) is a read-only
  projection; beads navigation is read-only too, but **task detail** writes
  issue state via the `br` CLI (see NFR-2).
- **Untrusted repository content.** Repository Markdown/Mermaid and file bytes
  are untrusted: Markdown runs through one whole-document `unified`
  (`remark-parse` → `remark-gfm` → `remark-rehype` → `rehype-raw` →
  `rehype-sanitize` → `rehype-highlight` → `rehypeHeadingIds` → local
  safe-link/image transform → `rehype-stringify`) pass and is sanitized via
  DOMPurify; `rehype-raw` and
  `rehype-sanitize` run only when the document contains bare inline HTML (see
  below) — a plain document skips both stages entirely. Mermaid and
  Graphviz (`dot`/`graphviz` fences) compile to SVG via a bundled,
  same-origin library and that SVG output is likewise DOMPurify-sanitized
  before being inserted into the same document — no iframe, since the input
  is a narrow DSL rather than arbitrary HTML. Bare/inline HTML written
  directly in Markdown prose (not fenced — a ` ```html ` fence still renders
  as a plain code listing, matching GitHub) also renders: `remark-rehype`
  runs with `allowDangerousHtml: true`, `rehype-raw` parses the resulting raw
  nodes into real hast elements, and `rehype-sanitize` filters that tree
  against `hast-util-sanitize`'s `defaultSchema` — published as following
  GitHub's own HTML sanitization rules — before `rehype-highlight`/the
  link-hardening transform run (both are trusted, app-controlled passes that
  must see already-sanitized content). The schema is extended with three
  narrow, deliberate deviations from GitHub's own schema. Two are protocol
  widenings — `href` gains `file:`, `img[src]` gains `data:image/*` — since
  this app, unlike GitHub, has a local-repository focus; DOMPurify's own
  second-pass `ALLOWED_URI_REGEXP` is widened to match (DOMPurify's default
  protocol allowlist has no `file:` either, and does not merge with a
  provided override). The third is `clobberPrefix: ''`: `remark-rehype`
  already prefixes GFM footnote ids/hrefs with `user-content-` as its own,
  independent anti-clobbering measure and keeps each id/href pair consistent
  doing so; `hast-util-sanitize`'s own clobber protection would otherwise
  re-prefix the `id` a second time without touching the referencing `href`
  (`href` isn't in its clobber list), breaking every footnote's internal
  anchor — `clobberPrefix: ''` makes that second prefixing pass a no-op. This
  is an accepted trade-off, not a free fix: it also disables sanitize's own
  clobber-id-prefixing for any other (non-footnote) attacker-set
  `id`/`name`/aria-\* from raw inline HTML — a real, lower-confidence residual
  DOM-clobbering surface, not exhaustively audited in this codebase (an
  attacker-chosen `id` could shadow a global only where code does an
  unguarded `window[name]` lookup; none was observed). Do not remove
  `clobberPrefix: ''` to restore the default without solving the footnote
  id/href mismatch another way.
  The Content panel resolves relative image references against the viewed
  file's directory. It requests image bytes from the selected local or SSH
  worktree. Before the read, the provider resolves both paths and checks
  that the image target is inside the worktree at the time of resolution.
  Successful reads render as image data
  URLs. Unavailable paths retain their alt text.
  **The schema deliberately does NOT extend to this app's own
  `data-start-line`/`data-end-line`/`data-mermaid-id`/`data-graphviz-id`
  anchor/placeholder attributes** — an earlier version did, and that was a
  real, confirmed-exploitable vulnerability: `rehype-sanitize`'s schema is a
  blanket name-based allow/deny list with no per-instance trust concept, so
  allowlisting these names for the app's OWN elements also allowlists them
  for attacker-controlled bare HTML carrying the same name, letting a forged
  `data-start-line` survive with an attacker-chosen value or a forged
  `data-mermaid-id` hijack the render loop into showing a real diagram in
  place of attacker content (the forged line could suppress changed-line
  highlighting or attach a note thread to a decoy line; Mermaid ids are
  sequential, `m0`, `m1`, …, so a real diagram's id is predictable). The
  schema must not list these names in any form, dash-case or the camelCase
  hast property form `rehype-raw`'s parse5 round trip produces. These four attributes are instead recorded
  (from the original mdast tree, before any rehype processing) keyed by
  source-offset range, and re-applied to the sanitized hast tree by an
  `applyTrustedAnnotations` rehype step positioned immediately after
  `rehype-sanitize` — an offset range is not attacker-suppliable, so this
  closes the forgery path by construction: a range is where a node's content
  started and ended when `remark-parse` first parsed the source, and
  attacker content occupies its own, different range (probed through the
  full `rehype-raw` + `rehype-sanitize` pipeline: distinct content gives
  distinct ranges; an empty Mermaid/Graphviz placeholder `<div>` keeps its
  code fence's range because it carries that node's `position`). Do not
  re-add these four names to the schema; a new app-owned attribute this
  pipeline must carry extends `applyTrustedAnnotations` the same way
  (recorded before sanitizing from a trusted source, applied after it by
  position match).
  External anchors are routed via `setWindowOpenHandler` →
  `shell.openExternal`, and large/binary files degrade to notices.
  `rehype-highlight` provides fenced-code syntax highlighting (its classes are
  coloured from the scheme's `--syn-*` variables in `styles.css`, see "Colour
  Schemes"); `rehype-raw`/`rehype-sanitize` (above) are
  the pipeline dependencies added for bare inline HTML support.
  A repo `.html`/`.htm` file renders through the **same sandboxed-preview
  pattern** the app uses for untrusted rich content, complementing the
  DOMPurify-SVG diagram path: `HtmlPreview` builds a `blob:` document from the
  file text with a restrictive CSP `<meta>` injected as its first `<head>`
  child (`default-src 'none'`; only inline styles, `data:` images/fonts) and
  loads it into an `iframe sandbox=""` — deny-all, opaque origin, **never**
  `allow-same-origin`, so the frame cannot reach the app, its storage, or the
  parent, and cannot beacon out. It requires **no CSP change and no
  `<webview>`** (`frame-src 'self' data: blob:` already permits the blob frame;
  webview stays disabled). v1 is **static-only**: scripts never run, because
  `sandbox=""` denies them AND the app's global CSP response header
  (`security.ts` `onHeadersReceived`) intersects with the iframe `<meta>` CSP —
  the header's `script-src 'self' 'wasm-unsafe-eval'` (no `'unsafe-inline'`)
  blocks inline scripts even under a widened `allow-scripts` sandbox. An opt-in
  interactive-scripts mode is a deferred v2: it needs a **scoped** exemption
  giving `blob:` sub-frames the preview CSP instead of the app CSP in
  `onHeadersReceived` (safe because `HtmlPreview` is the only `blob:`-iframe
  surface and the frame stays opaque-origin, non-same-origin, network-blocked).

## Major Components and Responsibilities

| Component                                 | Process     | Responsibility                                                                                                                                                                                                          |
| ----------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WorkspaceProvider`                       | shared type | The transport seam: lifecycle, terminal, git, fs, beads, watch. Every live session stays fully active (no suspend/resume).                                                                                              |
| `LocalProvider`                           | main        | Local backing: simple-git/fs/beads reads, the working-tree watch, terminals as panes of this computer's mux daemon (`LocalMuxLauncher`, a Unix-socket bridge).                                                          |
| `RemoteProvider`                          | main        | SSH backing: pluggable `RemoteTransport` (ssh2 default) behind a factory, Go-helper RPC reads, terminals as panes of the host's mux daemon through the host's one mux bridge, with reattach.                           |
| `RemoteTransport` / `Ssh2Transport`       | main        | Provider transport boundary: the only seam that touches `ssh2`; `Ssh2Transport` is one physical SSH connection (host-key verified).                                                                                     |
| `SharedHostTransport` / `HostLink`        | main        | Per-project `RemoteTransport` over the shared SSH connections of its host: one pool per resolved (user, host, port, identity file, host-key policy), single-flight connect, channel budget, linger, keepalive.          |
| `sessionReaper`                           | main        | Periodic remote-only idle aging-out: the first main-process timer; ends idle remote sessions via the shared `SessionManager.close` teardown.                                                                            |
| Mux client and terminal manager           | main        | One MessagePack client (`MuxClient`) and one `RemoteMuxTerminalManager` used by both providers: terminal keys to daemon sessions and panes, attach, input, resize, close, topology, reattach on a fresh channel epoch. |
| `ProviderRegistry`                        | main        | Builds a provider from `{ projectId, spec }`.                                                                                                                                                                           |
| `SessionManager`                          | main        | At most one provider per terminal scope; one `activeId`. All live sessions stay fully active (background-live); holds and releases each session's home in `LocationManager` (which owns the watches) and owns the idle-activity tracker.                                            |
| Provider IPC bridge                       | main        | Typed handlers route every call to the project, scope or location it names (no ambient form exists); forwards push events and validates inputs.                                                |
| SQLite store                              | main        | App-local persistence (projects + order + run command, layouts, notes, since-seen, settings).                                                                                                                           |
| Mux session inventory                     | main        | `mux-sessions:{list,destroy,pin,shutdown}` for the Sessions dialog: every project's mux sessions, orphan agent panes, and the explicit daemon shutdown.                                                                |
| Remote helper                             | remote host | Go static binary serving read RPC + fs-watch over the SSH exec channel, the project's callback listener and (invoked as `cockpit`) the multi-call CLI.                                                                  |
| `CallbackBroker`                          | main        | Terminal callback socket decision point: local listener, `open` allowlist, rate limit, status gate, async path classification; also decides requests a remote helper forwards.                                          |
| `cockpit` CLI                             | pane        | Multi-call mode of the helper's Go binary: `cockpit open <path>` sends one request on `COCKPIT_CALLBACK_SOCK`; never serves RPC.                                                                                        |
| Renderer shell/workspace/panels           | renderer    | App shell, 36 px top bar (project tabs, Layout menu, Hosts, attention), first-run Welcome, Dockview workspace, xterm terminal + Run panel, read-only review panels, zustand stores. See "Top Bar and First Run".   |
| Setup check                               | main        | `setup:check`: looks up a fixed list of tools on the bootstrapped PATH and reports their paths; runs and installs nothing.                                                                                              |
| Unified terminal and agent tabs           | renderer    | `TerminalWorkspace` in the `terminal` panel: one strip of terminal and agent tabs composed from the home `TerminalTabsSource` (the mux adapter), the window records of off-home terminals, the agent tab list and the saved order (`workspaceTabsStore`); keep-mounted bodies.   |
| Agent consent, status feed, notification  | main        | `consent.ts` resolves and enforces per-directory harness approval; `AgentManager` publishes one attention status per session host; `notify.ts` raises the optional OS notification.                                     |
| Attention inbox                           | main        | `AttentionLedger` folds the attention feed of every project into needs, problems and finished items (not persisted) and pushes a revisioned snapshot; the renderer only shows it. See "Attention Inbox".                |

## Runtime Topology and Flows

### Provider Seam (central boundary)

```mermaid
flowchart LR
  Panels["Renderer panels + zustand stores"]
  Client["providerClient (cockpit) → window.api"]
  Bridge["main provider IPC bridge"]
  SM["SessionManager (provider by named project)"]
  WP{{"WorkspaceProvider"}}
  LP["LocalProvider"]
  RP["RemoteProvider"]
  Panels --> Client -. typed IPC .-> Bridge --> SM --> WP
  WP --- LP
  WP --- RP
```

Panels depend only on the `WorkspaceProvider` contract; `LocalProvider` and
`RemoteProvider` are interchangeable implementations selected per project. This
replaces v1's direct per-feature IPC services as the organizing principle. Both
extend one base, `ProviderBase`
([electron/main/providers/providerBase.ts](../electron/main/providers/providerBase.ts)),
which holds what they share: the connection status, the read methods (each goes to
the project's location reads), the mux terminal pass-throughs and the explicit mux
shutdown latch with its channel and terminal manager. A subclass supplies its read
surface, how it builds its mux terminal manager and how a shutdown with no channel
reaches a running daemon; lifecycle, opening a terminal, harness windows, terminal
data and exit subscriptions, the daemon key and the watches stay per provider. One
contract test runs over both (`providerBase.test.ts`).

### Three-Tier Remote Topology

```mermaid
flowchart LR
  subgraph Client["Client machine"]
    R["Sandboxed renderer"]
    M["Main: RemoteProvider"]
  end
  subgraph SSH["SSH connection (shared per host)"]
    Shell["mux bridge channel (exec stream)"]
    Exec["exec channel (JSON-RPC)"]
  end
  subgraph Host["Remote host (POSIX)"]
    T["cockpit-mux daemon (panes, scrollback)"]
    H["Go static helper (RPC, watch, agent brokers)"]
    Repo[("Remote repo")]
  end
  R -. typed IPC .-> M
  M --> Shell --> T --> Repo
  M --> Exec --> H --> Repo
```

Terminals run on the host as panes of its cockpit-mux daemon, so they survive
disconnect/restart; native agent sessions run under the helper's broker. The helper serves read/diff/watch on a separate exec channel so RPC
traffic never pollutes terminal scrollback. The host does
the watch/diff/read work and streams results — the client never mounts or
mirrors the tree.

### Remote Transport Provider Boundary

`RemoteProvider` talks to the host through a **mechanism-agnostic
`RemoteTransport` interface** (`electron/main/providers/remote/transportTypes.ts`)
rather than a raw ssh2 client. The wire mechanism is swappable behind a factory;
ssh2 is the default and currently only implementation.

```mermaid
flowchart TB
  RP[RemoteProvider]
  HL[RemoteHelperLauncher]
  ML[RemoteMuxLauncher]
  subgraph boundary[RemoteTransport interface]
    direction LR
    I["connect/disconnect/state · exec · execStream<br/>file ops"]
  end
  RP --> I
  HL --> I
  ML --> I
  I -. implemented by .-> SH[SharedHostTransport - one per project]
  SH --> LINK[HostLink - pool per host identity]
  LINK --> S2[Ssh2Transport - one per physical connection]
  LINK -. future .-> NS[alternate wire]
  FAC["createRemoteTransport()"] --> SH
  RP --> FAC
```

- **`ssh2` is encapsulated in exactly one file.** `Ssh2Transport`
  (`transport.ts`) is the only module that imports `ssh2`/`@types/ssh2`; an ESLint
  `no-restricted-imports` rule enforces this. The one other importer is test
  support, never app code: `ssh2TestServer.ts` runs ssh2's server half in the test
  process for the wire tests of that transport, and the ESLint entry names it. The old `transport.client()` raw-
  client leak is removed — `RemoteHelperLauncher`, `RemoteMuxLauncher` (the mux
  daemon start and its bridge) and every other consumer depend only on the interface.
- **Operation surface:** lifecycle/state (`connect`/`disconnect`/`state`/
  `onStateChange`), one-shot `exec` (lenient: returns `{stdout, stderr, code}`,
  never rejects on non-zero), long-lived `execStream` duplex for the helper RPC
  (the existing `RpcStream` shape, so `rpcClient.ts` is untouched) and for the
  host's mux bridge, a single-SFTP-session
  file-provisioning surface (`uploadExecutable`/`mkdirp`/`exists`), and two
  per-call SFTP byte-read primitives — `stat(remotePath)` and the range-capable
  `createReadStream(remotePath, { start?, end? })`, the Download capability's
  remote byte source (see "Bounded File Export (Download) & Row Context
  Menus"). No ssh2 type leaks through any of these: `createReadStream` returns
  a Node `Readable`, `stat` a plain `StatResult`.
- **No PTY channel.** The transport opens no PTY: a terminal is a pane the host's
  mux daemon runs, reached over the bridge's `execStream` (pinned by
  `transport.conformance.test.ts` "the transport has no PTY channel").
- **Raw-byte channel contract (typed):** `DuplexChannel` `onData` is typed
  `(b: Uint8Array) => void` and delivers wire bytes undecoded; the transport never
  decodes a channel (the mux bridge carries MessagePack frames, the helper RPC
  length-prefixed JSON).
- **`~/.ssh/config` alias resolution:** because ssh2 does not read
  `~/.ssh/config`, `Ssh2Transport` resolves a `Host`-alias spec through an in-repo
  resolver (`sshConfigResolve.ts`), applying the alias's `HostName`/`Port`/`User`/
  `IdentityFile` (spec-explicit values win, then config, then default) so
  alias-based projects connect instead of failing `ENOTFOUND`. The host-key check
  below verifies against the **resolved** host. ProxyJump, bastions, and the wider
  OpenSSH config surface (`Match`/`Include`) remain deferred to a future
  native-ssh transport; this resolver stays minimal.
- **Host-key verification:** `Ssh2Transport` accepts a host only when the key it
  presents is a key recorded for it (ssh2 `hostVerifier`; the rules are in
  `knownHosts.ts`, which imports no `ssh2`). Files in OpenSSH's `known_hosts`
  format are read on every handshake: the user's `~/.ssh/known_hosts` and
  `~/.ssh/known_hosts2` and the system's `/etc/ssh/ssh_known_hosts` (so a system
  `@revoked` line applies), which the app never writes, and the app's own
  `userData/ssh_known_hosts`. An explicit `hostKeyPolicy.knownHostsPath` replaces
  the first three. Hashed names
  (`|1|salt|hash`), wildcard and negated patterns, the `[host]:port` form (and,
  on a non-default port, a key recorded under the plain name) and `@revoked` are
  evaluated. Every verdict but a match is a typed `RemoteTransportError` with
  `phase: 'hostkey'` that names the host, the presented key's type and SHA256
  fingerprint and the deciding file and line:
  - a different key of the presented type (`changed`), a `@revoked` key, and a
    host recorded only with keys of other types are refused;
  - what cannot be verified is refused, never accepted: a `@cert-authority` line
    naming the host (ssh2 negotiates no host certificate), a line for the host
    whose key or marker cannot be read, a known-hosts file that exists and cannot
    be read;
  - a host no line names is **unknown**: the handshake is ended, main asks the
    user in its own native dialog (the key type and SHA256 fingerprint; Cancel is
    the default and the dismiss answer), and only their yes appends the key to
    the app's file. The connection is then opened once more and that handshake is
    checked like any other, so a host that presents another key after the yes is
    refused. The question is asked with no handshake pending, so no handshake
    timeout runs against the user; the transport stays `connecting` meanwhile and
    a disconnect during the question cancels the connect. `hostKeyPolicy.tofu:
    false` refuses an unknown host without asking.

  The pin file has one writer, `HostKeyTrust.offer`, which writes only after its
  own dialog answered yes (whole file to a temporary name created with mode 0600,
  then rename; a host name that would be a pattern, a list or a marker is never
  recorded). It looks in the file again before asking and again after the yes, so
  a key already recorded (a settled earlier offer, another process, a change while
  the user answered) is neither asked about nor written a second time. A thrown
  offer ends the connect as a `hostkey` refusal, never leaving it `connecting`.
  The OS notification object is held until the system reports it done (Electron
  may otherwise collect it before it shows). No IPC
  channel reaches it and the renderer holds no trust state. A first-use pin and
  every refusal write a log line (`remote-connect`); a pin and a refusal other
  than the user's own no also show an OS notification (a refusal's at most once
  a minute per host and reason), and a refusal is the project's status detail
  (`[hostkey]` and the sentence). So that a host recorded with, say, only its ECDSA key is not
  refused for presenting another type, the client asks first for the key types
  recorded for the host (`algorithms.serverHostKey`), as OpenSSH does.
  `hostKeyPolicy` is part of the `connect` options contract so any future
  transport satisfies the same verification. Auth (privateKey from
  `identityPath`, else SSH agent) is a transport responsibility behind `connect`.

  Residuals: the `UserKnownHostsFile`, `GlobalKnownHostsFile` and `HostKeyAlias`
  of `~/.ssh/config` are not read, so a host known or revoked only there is
  unknown here and the user is asked. A system file that exists and cannot be
  read (for example not readable by this user) refuses every host, like any
  known-hosts file that cannot be read. A host covered
  only by a certificate authority cannot be connected to until its own key is in
  `known_hosts`. The fingerprint check is the user's: a wrong yes pins a wrong
  key, removed only by editing the app's file. `CheckHostIP` is not applied.
- **Selection seam:** `createRemoteTransport()` (`transportFactory.ts`) returns a
  per-project `SharedHostTransport` over the app's `HostLinkPool`, whose physical
  connections are `Ssh2Transport`s. Adding an alternate wire replaces the pool's
  connection factory plus one new file — no consumer change. Connection status
  remains owned solely by each project's `ConnectionMachine`; the transport only
  emits transport-level state.
- **SSH keepalive:** a pooled connection is opened with `keepalive`
  (`SSH_KEEPALIVE`, 15 s x 3) so a silent link is declared dead once per host. An
  ssh2 `error` after `ready` (a keepalive timeout or a socket reset) is logged, the
  connection is destroyed, and the following `close` moves the state; it never
  escapes as an unhandled event.

### Shared SSH Connection per Host

Projects on one host share its SSH connections instead of logging in once each,
and share ONE host connection above them: one `HostConnection` per host identity
(the pool key below) owns the host's link state, its one helper process, its one
dev-environment `ensure()` and its one mux bridge
([hostConnection.ts](../electron/main/providers/remote/hostConnection.ts),
[hostMux.ts](../electron/main/providers/remote/hostMux.ts),
[hostLink.ts](../electron/main/providers/remote/hostLink.ts),
[sharedTransport.ts](../electron/main/providers/remote/sharedTransport.ts)). Each
project keeps its own `SharedHostTransport` only for its byte-exact SFTP reads and
its one-shot execs; its terminals go through the host's mux bridge.

```mermaid
flowchart LR
  subgraph host["HostConnection for host H (one machine, one helper, one dev-env ensure, one mux bridge)"]
    H[SharedHostTransport H: helper RPC, mux bridge, exec, SFTP, broker spawn]
  end
  subgraph projects["Projects on host H (each with its own SFTP reads and execs)"]
    A[SharedHostTransport A]
    B[SharedHostTransport B]
  end
  subgraph link["HostLink for (user, host, port, identity file, host-key policy)"]
    C1["connection 1: up to 8 long-lived channels"]
    C2["connection 2: opened when 1 is full or refuses"]
  end
  H --> C1
  A --> C1
  B --> C1
  A -. overflow .-> C2
```

- **Host connection.** `HostConnectionManager` (one per app, injected into every
  `RemoteProvider` by [providers/index.ts](../electron/main/providers/index.ts))
  returns the `HostConnection` for a spec's pool key, so two aliases of one account
  share one while one account under two identity files gets two (each with its own
  helper and `ensure()`; they share the host's mux daemon and its
  dev-environment scope, as before). A project `acquire()`s the host (its status
  subscription is wired then, before anything connects), then `ensure()` connects it
  once for all callers: SSH connect, helper launch, dev-environment `ensure()`. A run
  made stale by a disconnect or loss is never handed to a new caller: the next
  `ensure()` waits for it to settle, then starts over. On a
  connected host `ensure()` is a no-op unless the dev-environment settings changed
  since the last one, which then runs again; a dev-environment step that fails only
  warns, and the host connects uncapped. The project's `release()` is idempotent; the
  last one disconnects the host (its helper ends; the pool linger still applies).
  Helper RPC, the mux bridge and agent broker spawn run over the host's transport.
- **One mux bridge per host.** The host's daemon is reached through ONE
  bridge channel shared by every project on the host (`HostMuxBridge`); each project
  uses a view of it. See "Remote mux bridge per host" under "Cockpit-mux backend".
- **Known limits of one host connection.** The dev-environment `ensure()` runs once per
  host connection, not on every project connect, so re-capping a running mux daemon
  (stopping it, then a fresh connect) takes every project on the host disconnected
  first. The shared helper executes requests on one FIFO worker (only `callback.reply`
  is answered inline), and `HelperRpcClient.call` has no timeout, so one slow request
  of any project delays every other project's requests on that host.

- **Key and target.** The pool key is the `~/.ssh/config`-resolved user, host,
  port and identity file (`resolveSshTarget`) plus the host-key policy, so two
  aliases of one account share connections while two identities never do. The
  target is resolved once, when the link is made, and every connection of the
  link (overflow ones included) is opened to it.
- **Single flight.** Concurrent connects to one key coalesce into one handshake;
  a failure rejects every waiter with the same typed error and is not cached.
- **Budget and refusal.** Long-lived channels (helper RPC, mux bridge, agent
  attach) are counted per connection against a budget of 8, leaving
  headroom for short-lived exec and SFTP channels under the assumed OpenSSH limit
  of 10 sessions. A channel open the server refuses surfaces from `Ssh2Transport`
  as `ChannelOpenRefusedError` with the SSH reason code. A capacity refusal
  (administratively prohibited, connect failed (what OpenSSH's sshd sends at
  `MaxSessions`) or resource shortage) marks that connection full
  at its current channel count and the open is retried on another connection, at
  most three opens in all. The link-wide session limit is lowered only when a
  second connection was refused, to the larger count seen and never below 4
  sessions (budget 2); it returns to the default when the link has no
  connection. Any other refusal fails the open and changes nothing.
- **Liveness.** A channel open the server does not answer within 20 s retires its
  connection: it is never offered again, its projects are told as for a drop, and
  its socket is destroyed. A connect that would reuse a connection which has not
  answered a channel open in the last 5 s first runs `true` on it (5 s to open the
  channel); with no answer that connect skips it and moves on (to another
  connection or a new handshake), so a Reconnect never lands on a link that died
  while it lingered. A failed probe does not retire the connection: the projects
  already on it stay connected, and only keepalive, the socket close or the 20 s
  channel-open timeout end it. A refusal counts as an answer.
- **Dependencies and loss.** A project depends on its home connection (chosen at
  connect) and on every connection that carried one of its long-lived channels
  since it connected. When one of them drops, the project's transport reports
  `disconnected` first and then closes its remaining channels, so a channel
  owner's `reconnecting` report (the mux bridge's) lands on a machine that is already
  `disconnected` (illegal edge, no-op) instead of stranding it. This matches
  ssh2's order when the socket dies abruptly (the client's `close` before its
  channels'); on a graceful close the channels may close first and the bridge
  reports `reconnecting` before the loss. The project then ends `failed`
  with `host connection lost` at once (the host's loss or its own link's loss
  reaches a `reconnecting` machine, which has no edge to `disconnected`), instead
  of after the reattach backoff. Projects that do not depend on the dropped
  connection see nothing; a dropped connection that carried the host's helper takes
  every project of the host down (see "Connection State Machine").
- **No cross-project revival.** Every channel operation requires the project's own
  transport to be `connected`; a channel that finishes opening after the project
  disconnected is closed and never handed out. A dropped project's pending
  reattach therefore cannot obtain a channel on a connection another project
  re-established; only its own `connect()` revives it.
- **Release and linger.** A project's `disconnect()` closes only the channels it
  opened (streams get EOF first, then a forced close after 1 s) and abandons its
  operations still in flight (an exec that has not returned rejects and gives its
  slot back), so a hung command never keeps a connection open. A connection with
  no user and no channel closes after a 10 s linger, so a quick reconnect reuses it.
  Closing a channel never throws and always gives its slot back exactly once (see
  the next rule for a connection that already died).
- **A loss report never depends on a channel operation.** When a connection dies,
  ssh2 tears its protocol down and leaves every channel `open` on its outgoing
  side for good. A later `end()`, `write()`, `close()` or `destroy()` of such a
  channel still builds a packet through the dead protocol: once zlib compression
  was negotiated (the transport offers it to every server) that throws
  synchronously (`Invalid Zlib instance`), and an SFTP request made then is never
  answered. The owners of the channels (the mux bridge, the helper RPC client, an
  agent attach) close them exactly when they are told the connection was lost, so
  one such throw used to end the report part way: the host and its projects stayed
  `connected` on a dead link, the exception surfaced as uncaught in main, and
  Reconnect found nothing to do. Four layers each hold on their own:
  - `Ssh2Transport` wraps the three methods that reach the protocol (`eof`,
    `close`, `_write`) on every stream channel it hands out: a throw is dropped,
    and a dropped write completes. Node itself destroys an already-ended channel
    when its readable side ends, which no caller can catch; only this guard does.
  - `HostLink` tells each consumer of a lost connection in its own `try`, and
    `SharedHostTransport` runs each state handler and each channel teardown in its
    own, so one consumer or handler that throws keeps no other from being told.
  - `HostConnection` isolates the close of the mux bridge and of the helper channel
    when it drops its resources, so its machine always reaches `disconnected`.
  - SFTP: a provisioning session refuses every request once its connection is gone
    (also one made from another request's failure callback, which ssh2 runs while
    it cleans the dead connection up) and is marked closed as the connection
    closes, so ssh2's own file transfer does not close its remote handle on the
    dead session (which threw inside ssh2's cleanup with zlib and never called back
    without it: an upload that hung). A byte stream is failed when its connection
    closes, with or without a read in flight.
- **Wire latency.** `Ssh2Transport` creates the TCP socket itself with Nagle's
  algorithm off (`setNoDelay(true)` before connecting) and hands it to ssh2 as
  `sock`; with Nagle on, every channel open, exec and SFTP request waited on the
  peer's delayed ACK (measured: exec `true` 87 ms down to 2-3 ms, an 8 MiB SFTP
  read 3.2 s down to 0.15 s).
- **Epochs are unchanged.** A mux bridge reopened on a new pooled connection after
  a channel-level drop raises a fresh attach epoch and nothing else; the project's
  machine sees `reconnecting -> connected` only through the bridge's hooks (see
  "Mux channel reattach (epoch signal)" under "Cockpit-mux backend"). The host's
  mux bridge hands its one new epoch to every project using it, and each of their
  machines sees that one cycle.

### Hosts (first-class, derived from projects)

A host is something the user can see, name, connect and disconnect. A project's home is
on exactly one host; its terminal and agent windows may run on others (see "Windows on Other Hosts",
"Agents on Any Host").
A host is **derived**,
never entered: `HostsService`
([hostsService.ts](../electron/main/hosts/hostsService.ts)) groups the projects of
the store by the SSH pool key (`hostLinkKey`: resolved user, host, port, identity
file), the same key `HostConnectionManager.hostFor` gives each `HostConnection`, so
a listed host is exactly one connection owner. Every local project is on "This
computer" (`hostId` `local`, never stored). A host added in the dialog without a
project is listed from its stored address until a project uses it.

```mermaid
flowchart LR
  P[(agent_cockpit_projects)] --> S[HostsService]
  R[(agent_cockpit_hosts: id, identity_key, label)] --> S
  A[(agent_cockpit_host_addresses)] --> S
  K["hostLinkKey (resolveSshTarget)"] --> S
  M["HostConnectionManager: peek, onHostStatus"] --> S
  S -->|"hosts:list"| UI[hostsStore: Hosts dialog, host chips]
  S -->|"evt:hosts-changed"| UI
  UI -->|"hosts:connect / disconnect / add / preview-edit / edit / remove"| S
  S -->|"connect / disconnect / close each project"| SM[SessionManager]
  S -->|"confirmed edit: projects + host rows"| P
  SM --> M
```

- **Records.** `agent_cockpit_hosts` (migration 0014) keeps one row per host
  identity ever listed: a stable UUID, the identity key, the user's name (NULL: the
  alias or host name as typed in the host's first project) and the creation time.
  Rows are made when `hosts:list` first sees an identity and are never deleted, so a
  host keeps its id, name and hue while it has no project.
  `agent_cockpit_host_addresses` (0019) keeps the typed address of a host added
  without a project; removing such a host deletes only that row (see "Remove host").
  The projects table is written by hosts code only by a confirmed
  address edit; see DESIGN.md "Hosts (persisted data)".
- **State.** A host's state is its own `HostConnection` machine: the manager reports
  every transition of every host (`onHostStatus`, wired when the host is created,
  observers only) and `peek(key)` reads one without creating it. A host never
  connected is `disconnected` with no start time; "This computer" is always
  `connected`. A project's own status stays the projection described under
  "Connection State Machine"; nothing gates on host state in the renderer.
- **Actions.** Connect calls `SessionManager.connect` for every project of the host
  (none becomes active; they share the host's one `ensure()`); Disconnect calls
  `SessionManager.disconnect` for every open one, and the host disconnects when its
  last project releases it. Each answers per project (`HostActionResult`). Rename
  changes only the row's label. A host with no project has nothing to Connect. This
  computer refuses every action.
- **Add host.** `hosts:add` validates the typed address in main
  (`normalizeHostAddress`: user and host of ASCII letters, digits, `.`, `-` and `_`,
  not starting with `-` or `.`, so no `@`, `:`, `/`, brackets, whitespace, control or
  Unicode format characters and no non-ASCII look-alike; an IPv6 literal goes through
  an alias; port 1 to 65535; an optional identity file without control or format
  characters). These rules hold for new input only: an edit that leaves the user or
  host as the host already has it passes, so a host a project's own dialog (which
  checks less) made stays editable. It resolves the identity, and
  stores a record and the address; an address that is already a listed host is
  refused, and one remembered from removed projects brings that record back. Nothing
  connects.
- **Address edit.** `hosts:preview-edit` returns what an edit of user, host and port
  would do: every project of the host with its address before and after, the open
  projects that will disconnect, the outcome (`same-host`, `new-identity`,
  `joins-host`) and a token hashed over the state it was computed from AND the list of
  projects it says will disconnect. `hosts:edit` applies only with the token of the
  current state (none, a stale one, or one whose open projects differ is refused
  before anything happens), and never disconnects a project the preview did not list
  (one that connects during the edit refuses it). It then disconnects every open project of the host through
  `SessionManager.disconnect` (each project's normal `disconnected` edge; the host's
  machine goes down with its last project) and drops the session with
  `SessionManager.close` (the eviction a project's own Edit uses, so no cached provider
  keeps the old address), repeating for a project that reconnected meanwhile (three
  rounds, then refused). With no await left, it recomputes the plan, refuses if the
  state moved, and writes the projects' connections and the host's rows in one
  transaction (`applyHostEditOn`, which compares each project first). It announces
  `evt:hosts-changed` and `evt:projects-changed`, also when it refuses after a session
  was already closed (main's active project may have been cleared); nothing
  reconnects. Before anything disconnects it also forgets the persisted active project
  when that is one of the host's projects, so `projects:get-active` (which restores
  the persisted project when nothing is active, `activeOrRestore`) does not connect it
  to the new address when the windows re-read: a cold-boot restore that had failed, or
  one still connecting, stays inactive. The renderer never sends a command, only the typed address fields and
  ids. Its confirm cannot be reached by the Enter that asked for the preview: the
  preview focuses Back, the confirm is inert for `CONFIRM_ARM_MS` (400 ms) after it
  appears, and repeated keydowns (a held key) do nothing.
- **Remove host.** `hosts:remove` takes a host added by mistake off the list; the
  dialog offers it only for a host added there (`HostInfo.added`, a stored address).
  It
  names the host and the address the user confirmed (`HostInfo.address`; another
  address is refused as changed). Main refuses this computer, a host with a project,
  a host any window record (closed too; one whose project was removed is counted
  apart, `orphanWindows`, until the orphan list forgets it), panel pin or location of
  an existing review note names (`HostInfo.uses`, counted by `hostUsesOn` from the
  window, project-meta and note-location tables), and a connected one (`hostRemoveBlock` in `src/shared/hosts.ts`,
  which the dialog also uses to explain a disabled Remove). The store then checks
  again inside the one transaction that writes (`removeHostOn`): the stored address
  is still the confirmed one, no project's connection resolves to the host's identity
  (an unreadable remote connection refuses too), and nothing names it. It deletes the
  host's `agent_cockpit_host_addresses` row and clears its name; the
  `agent_cockpit_hosts` row stays (never deleted), so a later Add of the same address
  brings back the same id and hue. No project, consent key (`user@host:port` of each
  project) or connection is touched, and nothing connects. The confirm is the address
  edit's: focus on Keep host, Remove host inert for `CONFIRM_ARM_MS`, repeated
  keydowns ignored, Escape keeps the host.
- **A late connect never evicts its successor.** The edit closes sessions that may
  still be connecting to the old address (an SSH ready timeout); the project can be
  activated again before that connect fails. `SessionManager.open()` evicts, unwires
  and reports only while the map still holds the provider it created (and its
  soft-reconnect path reports only for the session it reconnected), so the stale
  failure leaves the new session in place. `SessionManager.activate()` refuses a
  session closed while it connected (its connect succeeded late), so a pending
  restore is never made active or persisted.
- **Short code and hue.** Derived on every read, not stored: the hue is the record's
  position among all records (four hues, repeating), so it never moves when another
  host goes away; the short code is the first three letters or digits of the name,
  made unique with a digit, `loc` reserved for this computer.
- **Unchanged.** Consent prefixes stay per project address (`agentHostKey`,
  `user@host:port` as typed), so two aliases of one host remain two consent scopes and
  a host name or id never reaches consent; an address edit writes no consent, so the
  edited projects ask again at the new address. Project ids, socket paths and every
  per-project IPC are unchanged; connection specs change only by a confirmed edit.
- **Identity drift.** The key is resolved through `~/.ssh/config`, so an edit there
  that changes the resolved target (or the identity file) makes a new identity: the
  projects show under a new host with the default name, and the old row is kept
  unlisted.

### Per-Session Liveness Model

```mermaid
stateDiagram-v2
  [*] --> Live: open() / activate() (lazy: first visit)
  Live --> Live: another project activated (only activeId moves)
  Live --> [*]: close() (explicit kill)
  Live --> [*]: idle aging-out (remote-only reaper)
```

**The session is the liveness unit, not the panel.** `SessionManager` keeps at
most one provider per project and a single `activeId`, but **every live session
stays fully active** — there is no warm/hot distinction and no `suspend()`/
`resume()`. A backgrounded session keeps its terminal, its watch subscription,
and its helper RPC live, so its per-session data (Changes, Workgraph) stays
continuously current regardless of which project is focused. `activate()` only
sets/persists `activeId` (which project's panels render); it never pauses another
session, and no read resolves through it.

Liveness is **lazy**: a project becomes live when first activated, not
pre-connected on boot; a never-visited project is not connected. Per-session data
is **resident in memory until the session ends**, and a session ends only by
**explicit kill** (`SessionManager.close`) or by **idle aging-out** (the remote-only
reaper below) — losing focus never ends a session. This is the concurrency and
resource model: cost grows with the number of _live_ sessions (one watch
subscription each, no per-session polling), bounded by explicit kill plus aging-out.

Provider reads name their project or location (`providerFor(projectId)`, a
required id; see "Explicit addressing at the IPC boundary"), so any live
session's data can be loaded/refreshed regardless of which project is active.
The renderer holds one `byLocation[locationKey]` slice per live or resident
location in `changesStore`/`beadsStore`/`worktreeStore`, and panels are pure
derivations of `(navigation value, perSessionStatus, byLocation slice)` (see the
Connection State Machine invariant and "Panels by Location"). A single renderer
`panelDataSync` orchestrator drives load/refresh/clear off per-session connection
status + location-routed watch events.

### Session Idle Aging-Out (resource bound)

`sessionReaper` (`electron/main/providers/sessionReaper.ts`) bounds the live set
by automatically ending sessions that have gone unused past a configurable
threshold — the same mental model as reaping idle terminal windows. It is the
**first periodic main-process timer** and establishes the canonical pattern for
any future periodic main work: a single `setInterval` at a coarse cadence (~60 s,
independent of the threshold), an **injected clock** for testability, and
**clear-on-quit** (`will-quit` stops the reaper before `closeAll`, so no leaked
interval and no tick during quit).

- **Remote-only in v1:** only `kind === 'remote'` sessions age out (local sessions
  free no SSH/RPC and are exempt); `provider.kind` makes it uniform later.
- **Non-destructive:** aging-out calls the shared `SessionManager.close(projectId)`
  teardown — the same path as explicit kill (eviction listeners → IPC terminal-cache
  disposal → location watch release + renderer slice evict). It detaches the
  project's mux terminals but never destroys a mux session, so the host's panes and
  any running agent survive; the **project stays listed** and re-selecting it
  reconnects and reattaches via the normal `activate()`/`open()` path.
- **Candidate gating:** the active/focused session is never reaped (re-checked
  immediately before `close()` to close the focus race), nor is a session that is
  `connecting`/`reconnecting`/not `connected`. Status is read from the
  `ConnectionMachine` truth (`SessionManager.statusOf`), never a renderer enum.
- **Activity sources:** a runtime `activityAt` map (owned by `SessionManager`,
  not persisted) is touched by exactly these: `projects:activate` and `nav:set`
  after the project connected
  ([electron/main/ipc/index.ts](../electron/main/ipc/index.ts)), the cold-boot
  restore of the persisted active project
  ([electron/main/providers/activeRestore.ts](../electron/main/providers/activeRestore.ts)),
  the seed in `open()`, and the moment a project stops being the active one (it
  was in use until then, so its idle time counts from leaving, not from its last
  focus). Terminal output (mux pane
  data), watch events and agent activity do not count. Touching
  a project touches its live attachments to other hosts too: they share its clock.
- **Configuration:** `sessionIdleTimeoutMin` in `AppSettings` (default 20; `0`
  disables), read each tick so changes apply without restart. An aged-out session
  sets a distinct `ConnectionStatus.detail` cue so it is not mistaken for a
  network drop. Aging drives status through the existing `ConnectionMachine`
  teardown, not a parallel state.

### Connection State Machine (invariant)

Connection state has **one authoritative owner in main**: a `ConnectionMachine`
([electron/main/providers/connectionMachine.ts](../electron/main/providers/connectionMachine.ts)).
For a remote project the link state is owned by its **host's** machine (one per
`HostConnection`, see "Shared SSH Connection per Host"); the project's own machine
stores a projection of it plus the reconnect overlay of its host's mux bridge (one
bridge cycle per host, reported to every project on the bridge along the same
edges; no new edge). A
local project's machine is its own. All state changes flow through a machine; there
is no ad-hoc `setStatus` from scattered call sites and no parallel "connection-ish"
truth that can disagree. This is an enforceable invariant: reintroducing a second
connection state (e.g. a renderer terminal-status enum) reintroduces the
mishmash class of bugs (disconnect not reflected, terminal not recovering, panels
showing stale data).

```mermaid
stateDiagram-v2
  [*] --> disconnected
  disconnected --> connecting: connect / activate / reconnect
  connecting --> connected: helper RPC ready (remote: after launch())
  connecting --> failed: ssh/helper error thrown (phase detail)
  connecting --> disconnected: clean drop mid-provision
  connected --> disconnected: user disconnect / socket close / idle age-out
  connected --> reconnecting: mux channel drop (auto)
  reconnecting --> connected: reattach ok
  reconnecting --> failed: reattach gave up
  failed --> connecting: user reconnect
```

- **Remote: the project status is a projection.** `projectStatus`
  ([projectStatus.ts](../electron/main/providers/remote/projectStatus.ts)) computes a
  remote project's status from its phase (idle, connecting, ready, failed), its
  host's status and its own transport, and `applyProjectStatus` walks the project's
  machine to it along the edges above only; the project's transport never moves the
  machine itself. A project is `connecting` while its connect runs (`failed` with
  the host's detail when the host fails), `connected` only once the host's helper
  RPC is ready AND its own transport is up AND its callback bind settled, and the
  projection never replaces the `reconnecting` overlay with `connected`. The host
  going `disconnected` (its connection or its helper lost; there is no automatic
  host reconnect) takes every project on it down with detail `host connection lost`;
  a project that was `reconnecting` ends `failed` with that detail (there is no
  `reconnecting -> disconnected` edge). `evt:status` keeps its shape: it forwards
  the project's machine. It is **deprecated**: it stays main's feed of a project's status on its
  own folder's host, and no new consumer may subscribe to it; an attachment's status goes on
  `evt:scope-status`. In the renderer both feeds write one store keyed by scope id (see "One
  status per presence").

```mermaid
flowchart LR
  HS["host machine (HostConnection)"] --> P["projectStatus(phase, host, own link)"]
  L["project's own transport"] --> P
  PH["project phase (connect / disconnect / loss)"] --> P
  P --> M["project machine (+ reconnecting overlay from the mux bridge)"]
  M --> E["evt:status (unchanged shape)"]
```

- **Guarded transitions.** Only the edges above are legal; illegal transitions
  are rejected (warn-logged, no-op), never thrown. Concurrent
  `connecting`/`reconnecting` requests coalesce to the in-flight transition so a
  rapid toggle never builds duplicate providers/channels.
- **Remote `connected` means helper-RPC-ready.** For remote, the host's
  `toConnected()` fires **after** `RemoteHelperLauncher.launch()` resolves (RPC
  proven) and its dev environment is ensured, not on raw socket-up — socket-up
  maps to `connecting` — and a project follows only once its own transport and
  callback bind are done, so a read issued the moment a
  project reports `connected` never fails "helper unavailable". The
  `connecting → disconnected` edge is legal so a drop during provisioning resolves
  cleanly instead of stranding the machine; `connecting → failed` is the
  thrown-error edge. Local projects short-circuit to `connected` (already "ready")
  and never flow remote transitions.
- **Main is authoritative; renderer derives.** Providers/transport feed events
  into the machine; `SessionManager` forwards the machine's `ConnectionStatus`
  via a single `evt:status`. The renderer's status indicator, terminals, and the
  Changes/Explorer/Workgraph panels are **pure derivations** of
  that status (the presence store in `sessionStore.ts` + `isConnected`/`isDisconnected`
  selectors; see "One Status per Presence"); the
  Changes/Workgraph panels additionally derive their `byLocation` slice
  off per-session status + location-routed watch events (never `activeId` alone). No parallel
  connection truth — and no `suspend()`/`resume()` — may be reintroduced.
- **Status is wired before connect.** `SessionManager` subscribes to provider
  status in `open()` _before_ calling `connect()`, so the first
  `connecting → connected` transition is never dropped (the wire-after-connect
  ordering left the UI stuck on the `disconnected` fallback).
- **Disconnect = teardown, reconnect = rebuild.** On `disconnected`, the renderer
  retires the project's terminals (`panelDataSync` → `terminalEpochStore.retire`,
  which disposes their registry entries, so a reconnect binds fresh output sinks
  rather than reusing a cached entry with no sink) and clears its terminal list,
  mux topology, agent tabs and attention; main evicts the project's IPC terminal
  cache (`termDisposers`, via `SessionManager.onEviction`, so a new provider wires
  fresh data and exit subscriptions); and panels clear to an explicit
  "Disconnected" state. A remote project's disconnect (or the loss of its link) releases only what
  is its own: its mux terminals (detached) and its share of the host's mux bridge,
  its callback socket (`callback.unbind`), its watches on the host's helper, its own
  channels and its use of the host; the host, its helper and its mux bridge stay up
  while another project uses them. On reconnect the provider is rebuilt fresh (re-running remote helper
  provisioning when the host is down), the terminal re-acquires and re-focuses, and
  panels reload.
  Freeze-and-reattach (preserving scrollback across a disconnect) is a deferred
  future option, not the v1 behavior.
- **`reconnect()` reports the drop itself.** It unwires the old provider before
  disconnecting it, and a local provider never leaves `connected`, so
  `SessionManager.reconnect` sends `disconnected` for a session that was not
  already down before it evicts. Without that edge the renderer keeps panes main
  has detached.
- **A plain local `disconnect()` reports the drop too (soft disconnect).** A local
  provider's `disconnect()` frees its terminals and watch but its machine stays
  `connected`, and a plain disconnect evicts nothing. `SessionManager.disconnect`
  therefore records a `disconnected` status for a local session
  ([electron/main/providers/sessionManager.ts:858](../electron/main/providers/sessionManager.ts#L858)),
  pushes it, and `statusOf` returns it so every reader (a renderer reload's status
  hydrate, the idle reaper, the agent and callback gates) agrees with what was
  pushed. The next `open()` (project activation) calls `connect()` again, clears the
  record only once that succeeded, and reports the real status. Remote sessions are
  excluded: their own machine reports the drop, and a remote left in `reconnecting`
  must not be revived with `connect()` instead of the evicting `reconnect()`. The
  status-bar connect/disconnect toggle stays remote-only; the local path is reached
  through the `projects:disconnect` IPC. On the renderer side the edge retires the
  project's mux terminals and the next `connected` edge bumps a
  per-project terminal epoch so mounted views re-acquire (see "Unified Terminal and
  Agent Tabs").
- **Selecting a dropped project reconnects it, once.** A session whose own machine
  reports `disconnected` or `failed` after it connected (a remote whose host
  connection was lost or that the user disconnected; a local session left in that
  state too) stays cached, and `open()` hands a cached session back as it is. So
  `SessionManager.activate` (`projects:activate`, the startup restore) and `navigate`
  (`nav:set`) go through `connect()`: such a session is evicted and rebuilt, exactly
  as the inbox's Connect and the status bar's Reconnect rebuild it; a session still
  connecting, or `reconnecting` on its mux bridge, is left to its own connect, and a
  connected one is left alone. A selection therefore counts as an explicit connect: a
  failed remote project latched by the Settings mux shutdown gets a fresh, unlatched
  provider, as Reconnect would give it. It is one attempt per selection: a rebuild
  that fails evicts the provider, and nothing tries again until the next selection,
  Reconnect or Connect. Only the selected project is rebuilt; another project the same
  host loss took down stays down until it is selected or reconnected. A
  `projects:activate` (a notification click, a Logs go-to) of such a project on a host
  that cannot be reached now waits for that connect and, when it fails, does not
  switch (`attentionNotifier` clears the selection it was holding); `nav:set` switches
  at once and the failure is the project's own status. Without this, selecting such a
  project left it down while the user looked at it, and its terminal panel's opens
  failed against the dead session.

### Terminal Lifecycle Decoupling (invariant)

Terminal lifecycle is **decoupled from React mount and from project switching**.
This is an enforceable invariant, not a preference: violating it reintroduces the
project-switch rebuild class of bugs (blank-until-keystroke, empty-state flash,
keyboard lag, and cross-project output bleed).

- **Pane renderers are owned by one module-level registry keyed by project
  identity**, never by the React component tree:
  [`terminalRegistry`](../src/renderer/terminal/terminalRegistry.ts), keyed by
  `(projectId, kind, key)` (`kind` is `terminal` or `run`; an attachment's terminals
  use its scope id in the `projectId` slot, see "Windows on Other Hosts"). A terminal
  key (`t1`, `run`) repeats across projects, so output, exit and open events are
  matched on the full triple. Each renderer draws into a detached container that is
  **reparented** into the current panel host; React views attach and detach, they do
  not create or dispose.
- **Switching projects only moves the active selection.** It MUST NOT dispose or
  recreate a renderer, reset a project's terminal or topology slice, or re-open a
  terminal. Every visited project's terminals stay subscribed, so a return is instant.
- **Disposal is explicit, idle or a retirement.** An explicit close (tab, pane,
  window), the registry's idle reaper (`sweepIdle`: a detached entry untouched for
  30 minutes; background output does not count as a touch) and the disconnect
  retirement (`terminalEpochStore.retire`, see "Connection State Machine") dispose an
  entry. The daemon's pane survives each of them except an explicit close, so a later
  return reattaches and the daemon replays the pane's history.
- **Bytes stay bytes.** A pane's output reaches the renderer as `Uint8Array`
  (`evt:terminal-data`; the daemon's MessagePack frames carry raw bytes) and is written
  to the renderer undecoded (`PaneRenderer.write`); only input the app composes itself
  (`[session ended]`) is encoded there. Any intermediate UTF-8 decode would split a
  multi-byte glyph across two chunks.
- **Scrollback has one depth.** `TERMINAL_SCROLLBACK`
  ([src/shared/terminal/scrollback.ts](../src/shared/terminal/scrollback.ts)) IS
  `max_lines` of the daemon's
  [scrollback-policy.json](../cockpit-mux/daemon/scrollback-policy.json) (imported):
  the daemon retains that many lines per pane and both pane renderers keep the same
  depth (xterm `scrollback`, wterm `scrollbackLimit`), so what a user can scroll back
  through is what the daemon replays on attach. Change the policy file, never a
  second number. Pinned by `xtermAdapter.test.ts` and `wtermAdapter.test.ts`
  (`src/renderer/terminal/paneRenderer/`).
- **Backend:** Cockpit mux is the only terminal backend (see "Cockpit-mux backend
  (macOS/Linux)" and "Terminal backend" under Configuration and Environment
  Contracts).

### Cockpit-mux backend (macOS/Linux)

Cockpit mux is the app's only terminal backend, on this computer and on every
remote host: every terminal tab, split, Run panel tty and harness terminal window is
a pane of a mux daemon. `cockpit-mux` is a standalone Go component under
[`cockpit-mux/`](../cockpit-mux/), not an Electron child implementation. One
daemon per mux home owns PTYs, logical sessions/windows/panes, a libghostty-vt
shadow, and private SQLite keyframes plus raw tails. Its Unix socket lives in a
private `0700` home and validates peer credentials; attach is exclusive and
seeded through a sequence barrier so a new client receives a coherent screen
before live bytes resume. The Go binary remains usable through its terminal
fallback independently of Cockpit. The daemon owns a pane's terminal identity: it
starts every pane process with `TERM=xterm-ghostty`, `COLORTERM=truecolor` and
`TERM_PROGRAM=agent-cockpit` ([cockpit-mux/daemon/pane.go:173](../cockpit-mux/daemon/pane.go#L173)),
so main sets none of them. Its retained history is the scrollback policy
(`cockpit-mux/daemon/scrollback-policy.json`), the same number as the renderer's
`TERMINAL_SCROLLBACK`.

The daemon returns topology as an epoch-and-revision snapshot, rather than a
bare window list. The epoch changes whenever a daemon starts; its revision is
assigned while that daemon holds the topology lock. Cockpit's middle layer
retains only the newest revision within the active epoch for the active project,
so a late IPC read cannot resurrect a window or pane that a later lifecycle
operation removed, while a recovered daemon's restarted counter is accepted.

**Remote daemon start is liveness-aware.** `RemoteMuxLauncher` brings the host's
daemon up with one bounded exec (`ensureDaemonCommand` in
[mux.ts](../electron/main/providers/remote/mux.ts)) that keys on whether a daemon
process of this user and home runs, not only on the socket file: a host crash or
reboot leaves `~/.agent-cockpit/mux/mux.sock` behind with nothing listening, and a
socket-only check then never started the daemon (every `bridge` attach failed and
the project ended at "mux channel lost"). Process liveness is `MUX_DAEMON_PGREP`
([mux.ts](../electron/main/providers/remote/mux.ts)), which the dev-environment scope
check uses too.

`pgrep` runs under a 1 s watchdog; a failure or timeout counts as unknown, never as
"no daemon". The regex escapes `$HOME`'s ERE metacharacters in the shell and drops
its trailing slashes (`/+` follows), so an unusual home neither misses its daemon nor
matches another directory.

| Socket | Daemon process | Action |
|--------|----------------|--------|
| present | running, or unknown | running: only the recorded-build check (`exit 42` = upgrade) applies |
| present | none, connect refused, home's `host-name` absent or this machine's `uname -n` | stale: remove that socket only (the marker is printed only if `rm` succeeded), log a WARN naming the host, start as on a fresh host |
| present | none, connect refused, `host-name` names another machine | nothing removed or started; `exit 44`, a `MuxLaunchError` naming that machine |
| present | none, connect not refused | kept and treated as running |
| absent | running | starting (or exiting after an idle restart): wait for its socket, never start a second; start only once `pgrep` reports it gone |
| absent | none, or unknown | start (unchanged) |

Every start first records `uname -n` in the mux home's `host-name`. A `$HOME` shared
by two machines (NFS) makes another machine's daemon invisible to `pgrep` here and
refuses a connect from here, so without that record this machine would delete the
other's live socket and start a second daemon on the same state. `uname -n` (not the
boot id) is stable across the reboot this recovers from.

The connect probe is the uploaded binary's own `--socket <path> ls`, capturing only
its stderr (`$(… 2>&1 >/dev/null)`) for `connect: connection refused`; a pipe after
`>/dev/null` would, under zsh's MULTIOS, also carry the client's stdout. Nothing
starts while a daemon process is alive, and the checks of one host are serialized
within the app process (projects reconnecting together after a host restart).
`pgrep` is kept ahead of the connect probe on the healthy path: skipping it there
would put an `ls` round trip on every connect and turn a busy daemon into a failed
launch.

**The daemon refuses to replace a socket that still answers.** Binding the socket
needs its path free, and a daemon that removed any existing socket would orphan a
live one: its listener stays open but nothing can reach it, so every pane it holds
becomes unreachable. So the daemon's own start
([socket_guard.go](../cockpit-mux/daemon/socket_guard.go), used by `Listen` and by the
entrypoint in [main.go](../cockpit-mux/cmd/cockpit-mux/main.go)) connects to an
existing socket first and decides from the result alone:

| Connect to the existing socket | Action | Exit |
|--------------------------------|--------|------|
| succeeds | refuse (`ErrDaemonRunning`); the socket and the live daemon are untouched | 3 |
| refused (`ECONNREFUSED`) on 3 attempts 50 ms apart | stale: remove that socket, listen | (serves) |
| anything else: 1 s timeout, `EAGAIN` (a full Linux backlog), `EACCES`, ... | refuse (`ErrSocketStateUnknown`), delete nothing, name the cause | 4 |
| path absent (or removed before the connect) | listen | (serves) |
| path is not a socket | refuse (`ErrSocketStateUnknown`), delete nothing | 4 |

A refused connect is retried because macOS answers `ECONNREFUSED`, not `EAGAIN`, when
a live listener's backlog is full. The check, the removal and the bind run under an
exclusive `flock` on `<socket>.lock` (never deleted), which the entrypoint takes right
after opening the home and BEFORE any side effect on it: a refused start therefore
neither rewrites `daemon-source-hash` (which both launchers compare to decide on an
upgrade) nor opens `state.db`. Two starts racing over one stale socket serialize on the
lock: the first listens, the later one re-probes, finds it live and refuses (without
the lock both removed and bound, leaving two daemons and one unreachable). A start
waits at most 10 s for the lock, then refuses as unknown. `StartGuard.Listen` re-probes
under the lock, which also catches a daemon of an older build (it takes no lock) that
bound the path between the entrypoint's check and its bind. A filesystem without
`flock` support (`ENOLCK`/`EOPNOTSUPP`) logs a warning and keeps the probe but not the
serialization. The handoff child never binds (`AdoptListener`), so `mux.upgrade` is
unaffected. Both launchers start the daemon detached and only wait for its socket, so
the refusal exits are diagnostics in `mux.log`, not part of the launch protocol.

Any Go change alters the mux source hash, so a build carrying this guard reaches each
host (and the local home) through one `mux.upgrade` live handoff; the guard protects
starts from then on, while a daemon still running an older build keeps its old start
code until that upgrade. Not covered:

- A start of an older build (no lock, removes any socket) can still replace a guarded
  daemon's socket.
- The remote shell's own stale-socket `rm -f` in `ensureDaemonCommand` runs outside
  the daemon's `flock`. After a host reboot, two app processes sharing the host's
  `~/.agent-cockpit/mux` (a dev and a packaged build, which the per-host
  serialization inside ONE app process does not cover) can interleave: P1 removes the
  stale socket and its daemon D1 binds, then P2, whose probe had also found the old
  socket refused, removes D1's fresh socket and its daemon D2 finds the path absent
  and binds, orphaning D1. The window is the few milliseconds between P2's probe and
  its `rm`, and only right after a reboot left a stale socket; closing it needs the
  shell to leave stale-socket removal to the daemon.
- The local launcher's own connect probe
  ([local/mux.ts](../electron/main/providers/local/mux.ts)) still unlinks the socket on
  any connect error, not only a refusal, before it spawns, so the guard then finds the
  path absent (a TypeScript follow-up).

**The local live upgrade marks windows that keep no session record.** A daemon older
than the pane `resume_spec` accepts a harness window and drops the spec, and a live
handoff keeps that pane under the new daemon, still without one. So before
`liveUpgradeLocalMux` ([local/mux.ts](../electron/main/providers/local/mux.ts)) hands
off, it probes the running daemon (an empty `pane.respawn`, which a spec-keeping daemon
refuses "command is required"); when that cannot be proven it first writes
`spec-unproven-panes.json` (owner-only, temp + rename) in the mux home, pending, and
afterwards records the spec-less terminal panes in it. The earlier-session gate refuses
archive and delete while one of those panes remains and removes the file once none
does (docs/design/agent-pane-controls.md "Earlier sessions: archive, delete and Pi's
list"). When the marker cannot be written the handoff is skipped and a warning logged:
the old daemon keeps serving. A handoff made by an earlier build wrote no marker.

**A daemon of another build that holds no pane is restarted, not handed off.** A live
handoff transfers panes, and a daemon with no session at all has nothing to transfer:
it answers `mux.upgrade` with "mux handoff requires at least one live pane"
([handoff_prepare.go](../cockpit-mux/daemon/handoff_prepare.go)). The mux protocol
carries an error as text only, so both launchers recognize that answer by its exact
text (`MUX_IDLE_HANDOFF_REFUSAL` in
[muxClient.ts](../electron/main/providers/remote/muxClient.ts)) and replace the idle
daemon instead of failing the launch, which would refuse every terminal create on
that host until the daemon was stopped by hand:

| Answer to `mux.upgrade` | Launcher action |
|-------------------------|-----------------|
| accepted | live handoff: every pane is kept (unchanged) |
| exactly the idle text | `mux.shutdown` to that daemon, wait until nothing answers on its socket, start the new build's daemon through the ordinary start |
| any other error, a timeout, a dropped channel | the launch fails with that error; the old daemon keeps serving and nothing else is sent |

The daemon is stopped only through its own `mux.shutdown`, never by a signal. That
request is refused while a live pane exists ("mux shutdown refused while live sessions
exist"), which is what proves the restart closes no terminal: a pane another client
opened between the two requests makes it refuse, the launch then fails naming that
refusal, the daemon keeps serving, and the next launch hands that pane off live.

On this computer `liveUpgradeLocalMux` sends the shutdown on the connection the idle
answer came on and returns `idle-stopped` once the socket is gone or refuses a connect
(three attempts, as `connectRunningLocalMux`); a socket that still answers, or cannot
be reached for another reason, after 2 s fails the launch and starts nothing beside it.
An answer lost because the channel closed with the request counts as accepted only by
that same socket check. `LocalMuxLauncher.ensureDaemon` then runs its ordinary start:
a socket file the stopped daemon left behind is removed first (the start waits for the
socket file, so a leftover would read as ready), the daemon gets the same arguments and
the same environment without callback variables as on a home with none, an ephemeral
run's lease on the stopped daemon is released before the new one is taken, and the new
daemon records its own source hash before it listens. The whole sequence runs inside
the launch that is single-flight per mux home (`ownerStarts`), so creates arriving
together stop and start the daemon once and all attach to the new one; the terminal
create that found the idle daemon succeeds without an error shown. A marker the handoff
attempt wrote pending for a daemon it could not prove is settled against the new
daemon at once, where no pane survived, so a terminal opened afterwards is not counted
as a window from before. On a remote host `RemoteMuxLauncher` does the same over its
bridge (`restartIdleDaemon`, then `ensureDaemonCommand` again). The Settings "Shut
down Cockpit mux" action is separate and unaffected: a project latched by it opens no
channel and so never reaches a launch.

Not covered: a daemon whose only sessions are exited or recovered panes is not idle in
this sense (it answers "mux handoff cannot transfer exited pane ..."), so its launch
still fails until those tabs are closed or the daemon is shut down from Settings; it
is not restarted automatically, because a daemon shutdown closes every session it still
lists for good (`Operations.Close`). The restart waits for the old daemon's socket, not for its process to exit. Covered by
`muxIdleRestart.test.ts` (both daemons faked over real Unix sockets, each rule
mutation-verified, and the idle text pinned against the Go source),
`muxIdleRestart.live.test.ts` (opt-in, two real builds on a throwaway home) and
`remote/mux.test.ts`.

#### Mux channel reattach (epoch signal)

A mux channel (this computer's Unix-socket bridge, or a remote host's bridge exec
stream) reconnects **independently of the SSH transport and the
`ConnectionMachine`**. `RemoteMuxConnectionManager`
([muxConnection.ts](../electron/main/providers/remote/muxConnection.ts), used for
local and remote projects) opens a fresh channel with bounded backoff when the
current one drops, and bumps a monotonic **epoch** on every successful attach, the
first one included (`onAttached`). Each project's `RemoteMuxTerminalManager`
([muxTerminal.ts](../electron/main/providers/remote/muxTerminal.ts)) reattaches
every live terminal of the project on a new epoch, and the daemon reseeds each one
through its attach sequence barrier, so a pane's content is correct after a drop
with no user action. Correctness therefore never depends on a status transition.

- **Honest status (observability).** The manager's
  `onReconnecting`/`onReattached`/`onReattachExhausted` hooks are wired by
  `wireMuxConnectionStatus`: a **local** project short-circuits to `connected` on
  any working channel, including from `failed` (its mux daemon is the only thing
  that takes it out of `connected`); a **remote** project applies each report only
  on its legal edge, so a remote machine left `failed` stays `failed` until the user
  reconnects, without an illegal-transition warning.
- **One drop, one cycle.** Only the CURRENT client's close schedules a reattach, and
  the backoff timer skips its attach when an on-demand `open()` (a consumer
  re-acquiring a terminal) already restored the channel, so one daemon death is one
  `reconnecting → connected` pair. A drop of a channel an on-demand `open()` restored
  while the backoff timer is still pending reports `reconnecting` again, and the
  timer's attach then reports `connected`, so the machine never stays `connected`
  through that outage. Nothing is scheduled after `close()`.
- **Budget.** Four backoff steps; restored only by a reattached channel that stays up
  `STABLE_CHANNEL_MS` (10 s) or by an explicit `open()` after exhaustion. Exhaustion
  reports `reconnecting` before `failed`, because the dropped channel may have been a
  reattached one that had reported `connected`, and `connected → failed` is not a
  machine edge. The first attach after exhaustion keeps the fresh budget but still
  reports `onReattached`.

Covered by `muxConnection.test.ts`, `muxTerminal.test.ts` and `hostMux.test.ts`
(`electron/main/providers/remote/`). Live: on a remote project, kill the SSH
transport or sleep and wake the machine; the terminals show their content again with
no user action.

#### Remote mux bridge per host

A remote host runs one mux daemon, reached
through ONE bridge channel owned by the host's `HostConnection`
([hostMux.ts](../electron/main/providers/remote/hostMux.ts),
[hostConnection.ts](../electron/main/providers/remote/hostConnection.ts)), not one
per project:

- **One channel, demultiplexed by request.** `HostMuxBridge` holds one
  `RemoteMuxConnectionManager` over the host's own transport (launched by
  `RemoteMuxLauncher`, its daemon start wrapped by the host's dev-environment scope,
  evaluated at every launch). Every request frame names its project (`project_id`,
  the daemon's `authorizeProject` boundary) and replies are matched by request id,
  so no protocol change was needed. Each project uses a `HostMuxView` that stamps
  its own project id on each request; its terminal manager, explicit shutdown and
  status wiring use the view exactly as they used a manager of their own.
- **One launch, one epoch, one reattach cycle per host.** Projects opening together
  on a cold host share the manager's one open in flight, so the daemon is launched
  once (`ensureDaemon`'s stale-socket and host-name guards are unchanged). Each
  attach raises the bridge's epoch once and hands it to every view that is on the
  bridge, so every project's terminal manager reattaches its own panes on that epoch
  (see "Mux channel reattach (epoch signal)" above). The reattach cycle is reported to each
  project on the bridge through `wireMuxConnectionStatus` (`reconnecting`,
  `connected`, `failed` `mux channel lost` on exhaustion): the same edges as before,
  once per host. Its start goes to every attached project that is not latched; its
  end (reattached or exhausted) goes to every project its start went to, latched
  since or not. A Settings shutdown latches every project of the daemon while a
  reattach may be in flight; that reattach completes for them so the shutdown can be
  sent, and its end must still reach them, or they would stay `reconnecting` on a
  bridge that works (the daemon refused) or on a daemon that stopped. A host loss
  closes the bridge with nothing reattached; the projects see the host's own edge.
- **A project is a user of the bridge only from its own first open**, connected and
  not latched, as with a channel of its own: a bridge another project keeps open is
  never used by a project that is not connected, a view that never opened (a
  disconnected project whose topology is polled, a latched one) neither keeps the
  bridge up nor counts toward holding it, and only users hear its epochs, stolen
  panes and reconnect cycle.
- **Leaving.** A project's disconnect, loss or eviction detaches its mux terminals
  (the detach requests are written first), then closes its view: its pending
  requests reject, a later reply or event for it is dropped, and the bridge and the
  other projects' panes are untouched. A closed view never opens again (the provider
  makes a new one for its next use). The last user to leave closes the bridge (the
  daemon then detaches every session the bridge still owned).
- **Shutdown latch per project.** A held view opens nothing and is not reattached
  (after a reattach for the others it sends nothing on their channel, as its own
  dropped channel would send nothing); the bridge itself is held only while every
  user is held, so a project still
  latched after a stopped daemon never keeps a reconnected project off it.
- **A stolen pane does not stop the host.** The daemon closes the whole client
  connection it stole a pane from; a project's own bridge stopped there, the shared
  bridge reattaches (`reattachAfterSteal`) and only the stolen pane stays stolen.

```mermaid
flowchart LR
  subgraph main["Electron main"]
    PA["project A: RemoteMuxTerminalManager"] --> VA["HostMuxView A"]
    PB["project B: RemoteMuxTerminalManager"] --> VB["HostMuxView B"]
    VA --> BR["HostMuxBridge (one manager, one epoch)"]
    VB --> BR
    HC["HostConnection"] --> BR
  end
  BR -->|"one exec stream on the host transport"| D["mux daemon (requests carry project_id)"]
```

Known limits of the shared bridge (accepted; each follows from one channel per
host, none loses data):

- **A steal cycles every project.** A tty attach by anyone to a pane the bridge
  owns makes the daemon close the whole bridge, so every project on the host goes
  `reconnecting` -> `connected` while the bridge reattaches, not only the project
  whose pane was taken.
- **The reattach budget is the host's.** Five drops without 10 s of stability
  (`STABLE_CHANNEL_MS`) between them, steals included, exhaust the backoff budget
  for every project on the host at once (`failed` `mux channel lost`).
- **An overflow connection makes a loss host-wide.** The bridge channel opens on
  whichever pooled SSH connection has room; when that is an overflow connection
  rather than a project's own, losing that connection drops the bridge for every
  project on the host (each sees the reattach cycle), not only the projects whose
  channels it carried.
- **One channel orders every project's frames.** A large `pane.output` reply (up to
  8 MiB) of one project is written before the frames queued behind it, so it delays
  the other projects' replies and events on the same host.

#### Holder read of another host's mux daemon

The earlier-session and rewind gates ([agent-pane-controls.md](design/agent-pane-controls.md) "Earlier sessions:
archive, delete and Pi's list") of a session on another host read that host's harness windows, of every project there
([muxHolders.ts](../electron/main/providers/remote/muxHolders.ts), through `HostConnection.harnessWindows`). It is a
one-off read over the host's own transport, apart from the bridge: a connected project need not have opened the
bridge, and listing sessions must not provision, start or upgrade a daemon.

- A `sh` probe runs `~/.agent-cockpit/cockpit-mux --home ~/.agent-cockpit/mux bridge` with no input. `bridge` only
  dials the daemon socket (`cockpit-mux/cmd/cockpit-mux/main.go` `bridgeSocket`), so it cannot start a daemon.
- Nothing runs, so nothing is held, when the account has no mux home, or the binary reports its connect answered "no
  such file or directory" or "connection refused". Both are said by a command that ran on the host, so a transport
  failure is never read as either.
- A failed connect counts only when the mux home's `host-name` is absent or names this machine (`uname -n`), the
  rule by which the launcher calls a socket stale. A `$HOME` shared between machines can hold another machine's
  daemon, which refuses a connect from here; the gate then refuses and says the home is in use by another machine.
  A machine that changed its name is refused the same way.
- A daemon that answers is read over a `bridge` channel by the reader the local gate uses, spec proof included, and the
  channel is closed. Panes keep their identity (`projectId`, `paneId`).
- Anything else rejects and the gate refuses.

A daemon older than the resume spec is not upgraded by this read: the gate refuses until a terminal is opened on that
host, whose launch upgrades it. The host's `spec-unproven-panes.json` marker is not read: this app opens no harness
window on another host under a daemon without spec support. The launcher of an app running on a machine itself writes
no `host-name`, so such a daemon on a shared `$HOME` is not told apart.

Covered by `muxHolders.test.ts` and `hostMux.test.ts`.

#### Cockpit mux topology and focus ownership

The mux daemon, not a Cockpit renderer store, owns selected topology. Each
logical session has exactly one selected window, an ordered window placement,
and one selected pane for **each** of its windows. A window ID is opaque
identity rather than position: `WindowRecord.idx` persists its session-local
placement and the daemon holds that order as `windowOrder`. Switching from
Window A to Window B changes the logical session's active window; returning to
A restores A's saved active pane. Closing the active window selects its next
placement, or the preceding final placement when no successor exists. The daemon
persists this interaction state with the window layout catalog, so the same
selection and order survive renderer reload, a new local/remote client, daemon
recovery, and live handoff. Browser focus is necessarily ephemeral: when
Cockpit makes a daemon-selected pane visible, the renderer focuses that pane's
textarea/xterm; it must never choose a different pane from client-only history.

```mermaid
erDiagram
  PROJECT ||--o{ LOGICAL_SESSION : scopes
  LOGICAL_SESSION ||--o{ MUX_WINDOW : owns
  MUX_WINDOW ||--o{ MUX_PANE : contains
  LOGICAL_SESSION ||--|| TOPOLOGY_STATE : selects
  MUX_WINDOW ||--|| WINDOW_INTERACTION : has
  MUX_PANE ||--o| PTY_ATTACHMENT : runs

  PROJECT {
    string project_id
  }
  LOGICAL_SESSION {
    string session_id
    string project_id
  }
  MUX_WINDOW {
    string window_id
    string session_id
    int placement_index
  }
  MUX_PANE {
    string pane_id
    string key
    string window_id
    string kind
    string host_ref
  }
  TOPOLOGY_STATE {
    string active_window_id
  }
  WINDOW_INTERACTION {
    string active_pane_id
    string zoomed_pane_id
    json split_layout
  }
  PTY_ATTACHMENT {
    string pty
    string scrollback
  }
```

`TopologyState` is represented in the daemon as `activeWindowID`, `windowOrder`,
`activePaneByWindow`, `zoomedPaneByWindow`, and `layoutByWindow`; it is stored
in the private mux catalog rather than in the renderer. The catalog's
`SessionRecord`, `WindowRecord`, and `PaneRecord` preserve identities and
recovery metadata; `WindowRecord.Index` is the durable position projection of
`windowOrder`. The topology and handoff protocol repeat that order explicitly,
and the middleware maps it into `MuxTopologySession.windowOrder`; the renderer
keeps each project's topology in `muxTopologyStore` and lists the windows in that
order to the unified tab strip, whose saved order (not the daemon's) decides display
and previous/next navigation (see "Unified Terminal and Agent Tabs"). Live
`managedSession`/`Pane` objects own PTYs, attachments, and screen bytes.

```mermaid
flowchart LR
  subgraph Backend["Mux daemon"]
    Ops["Operations + topology state"]
    Catalog["Private catalog"]
    PTY["PTY / attachment"]
    Ops --> Catalog
    Ops --> PTY
  end
  subgraph Middleware["Provider and IPC"]
    Manager["Mux terminal manager"]
    Provider["WorkspaceProvider"]
    Bridge["IPC + preload API"]
    Manager --> Provider --> Bridge
  end
  subgraph Renderer["Cockpit renderer"]
    Model["Topology model"]
    Panel["TerminalPanel"]
    Registry["Terminal registry / xterm"]
    Model --> Panel --> Registry
  end
  Ops --> Manager
  Bridge --> Model
```

Mux PTYs identify as `xterm-ghostty`. The exact pinned Ghostty terminfo entry is
embedded in the daemon and installed in the private mux home under both macOS
hexadecimal and Linux letter directory conventions, then passed through `TERMINFO`.
This removes any dependency on a host-wide Ghostty installation.

Local and remote providers use the same MessagePack client and terminal manager.
The local launcher verifies a manifest-selected packaged binary before opening the
Unix-socket bridge; the remote launcher detects its POSIX target, verifies the same
artifact checksum before upload, then uses an SSH exec bridge. Release manifests
are append-only and select the newest complete version. On macOS, the packaging sign
hook refreshes manifest hashes after nested artifacts are signed and then re-seals
the outer application.

Every configuration resolves to `cockpit-mux` (a stored `terminalBackend` of any
value is read as it, with no prompt and no migration); the wterm DOM renderer is the
default pane renderer and the xterm adapters remain independently selectable
(`terminalRenderer`). macOS and Linux are the supported platforms. WTerm 0.5 supplies a bounded direct Kitty PNG/RGB/RGBA graphics
subset through its DOM overlay. A live mux shadow retains supported direct
graphics in native memory and composes a WTerm-only quiet replay seed under the
attach sequence barrier. That capability negotiation also supplies renderer cell
pixels for PNG placements that omit a grid span; non-direct transports and graphics recovery across a
daemon restart, replacement, or handoff remain excluded.

#### Agent panes and daemon residency

A pane has a kind: a `terminal` pane runs a PTY attachment; an `agent` pane has
none and is an identity placed in the topology (key `agent:<agentId>`, opaque
`host_ref` `<profileHash>/<agentId>`). One topology covers both kinds: window
order, the active window and pane, zoom and splits mix them, and crash recovery,
the "no live pane left" rule and live handoff treat an agent pane as a live
non-PTY pane. Ownership is split by fact: the **daemon owns placement**; the
helper's session broker (reached through `BrokerAgentManager`) owns whether a
session exists and is live; main's `MuxAgentPanes` binds a started session to a
pane, reconciles panes with live sessions on every connect, closes app-first
(session, then pane) and decides every destroy of an agent pane; it keeps only
the resume facts of placed agents (`agent-windows.json`, mirrored to the older builds'
`agent-pane-resume.json`), which never decide
placement or liveness (the same entries are also the project's memory of its agent
tabs, on every backend: see "Unified Terminal and Agent Tabs"). Each profile acts only on panes whose `host_ref` carries
its own profile hash, because the mux home is shared by every profile and install
on the machine. The first agent pane raises the catalog schema so an older daemon
refuses the home unchanged. Agent panes are placed only for local projects; the
renderer half is in "Unified Terminal and Agent Tabs".

The daemon is **resident**: it is started on demand as a
detached process, a project disconnect or app quit closes only the channel, and
only the explicit shutdown (`mux-sessions:shutdown`) stops it. That shutdown
latches each provider before any request (`shutdownMuxLatched`), never starts a
daemon just to stop it, and then settles the latch per daemon
(`shutdownMuxDaemons`): where a project stopped the daemon, every project of that
daemon is latched (also one that released itself on a refusal) until its next explicit `connect()` (an on-demand channel open
rejects with `MuxShutDownError` instead of starting a daemon, and a channel the
stopping daemon drops is not reattached); where nothing was stopped (nothing ran,
nothing was reached, or the daemon refused), every project of it is released. An isolated ephemeral development run stops only the
daemon it started. Requirements MP1 to MP13 are in
[docs/requirements/mux-agent-panes.md](requirements/mux-agent-panes.md); the
design is in [docs/design/mux-agent-panes.md](design/mux-agent-panes.md).

Ownership and flows (as built:
[electron/main/agent/muxPanes.ts:92](../electron/main/agent/muxPanes.ts#L92),
[electron/main/agent/index.ts:131](../electron/main/agent/index.ts#L131),
[electron/main/providers/remote/muxConnection.ts:286](../electron/main/providers/remote/muxConnection.ts#L286),
[cockpit-mux/daemon/operations.go:1245](../cockpit-mux/daemon/operations.go#L1245)):

```mermaid
flowchart LR
  subgraph app["Electron main"]
    IPC["agent IPC<br/>(start, close, status-watch)"]
    BM["BrokerAgentManager<br/>(existence, liveness)"]
    MP["MuxAgentPanes<br/>(bind, reconcile, close, destroy checks)"]
    RF["resume facts<br/>(agent-windows.json)"]
    PV["LocalProvider<br/>(mux channel + shutdown latch)"]
  end
  Broker["Helper session broker<br/>(runs the harness)"]
  D["Mux daemon<br/>(placement: kind, host_ref, layout)"]
  R["Renderer<br/>(strip, pane tree)"]
  IPC --> BM --> Broker
  IPC --> MP
  MP --> BM
  MP --> RF
  MP --> PV --> D
  MP -->|"evt:agent-panes"| R
  D -->|"session.topology"| R
```

## Major Data and State Model

- **App-local SQLite** under `userData/` (WAL), schema via ordered idempotent
  migrations tracked in `migrations(version)`. Cockpit tables:
  `agent_cockpit_projects` (registry, full `ConnectionSpec` as JSON, plus
  `sort_order` for the user-controlled tab order and `run_command` for the Run
  panel), `agent_cockpit_active_project` (single-row active pointer),
  `agent_cockpit_notes` (review notes by project/worktree/file/hunk/block/bead
  target, with an optional line anchor and a resolved time) and
  `agent_cockpit_hosts` (a stable id and the user's name per host identity; hosts
  are otherwise derived from the projects, see "Hosts (first-class, derived from
  projects)"), plus `layouts` (global / `project:<id>`) and `settings`. The host and project
  model adds `agent_cockpit_windows` (the app's record of each window),
  `agent_cockpit_project_meta` (panel location, active window, projects with no
  home yet), `agent_cockpit_note_locations` and `agent_cockpit_model_meta` (the
  model's flags, never `config.json`): create-only, with no foreign key to the old
  tables, so `agent_cockpit_projects` stays the authoritative project table and an
  older build keeps working on the profile. Before the first of them is created,
  `getDb()` writes a verified backup of the database and the profile's agent and
  settings files under `userData/backups/`; a failed backup migrates nothing. Their readers and
  writers (window records, terminal records, moves, name-only projects, panel modes and pins,
  note locations) are listed in DESIGN.md "Projects and windows (persisted data)". Legacy v1
  tables (`projects`, `review_state`, `notes`, `review_passes`, `since_seen`)
  remain in the migration history but are not part of the cockpit schema. No
  migration ever touches a repository or beads database. See
  [docs/DESIGN.md](DESIGN.md) for the full schema.
- **Renderer state** is zustand, consumed via selectors and keyed by the active
  project so background-project changes do not re-render the active view.
  External IPC/watch results are pushed into stores from outside React.
  Connection state specifically is a **derived** mirror (the presence store in
  `sessionStore.ts`, fed by `evt:status` and `evt:scope-status` from main's machines); the renderer holds no
  independent connection truth (see the Connection State Machine invariant).

```mermaid
flowchart LR
  DB[(App SQLite)] --> Projects[Project registry]
  DB --> Layouts[Layouts and settings]
  DB --> Notes[Review notes]
  Backup[Pre-migration backup] -. taken before 0015 .-> DB
  DB --> Model[Window records, project meta, note locations]
  Projects --> Main[SessionManager]
  Main --> Status[ConnectionMachine]
  Main --> IPC[Provider IPC]
  IPC --> Stores[Project-keyed zustand stores]
  Status --> Stores
  Notes --> Stores
```

### Workgraph Relationship & State Model (beads_rust) (invariant)

#### Summary

The workgraph normalizes beads issues into `BeadsIssue[]` + `BeadsDep[]` and
derives every rendered state from one pure module
([src/renderer/beads/graphSelectors.ts](../src/renderer/beads/graphSelectors.ts)).
List, Tree, Graph, and TaskDetail are pure derivations of it.

#### Details

- **Dependency direction (authoritative).** A normalized edge is
  `BeadsDep { from = issue_id, to = depends_on_id, type }`. beads*rust stores a
  dependency as *`issue_id` depends on `depends_on_id`\_, so for a `blocks` edge
  **`to` blocks `from`** (`from` is the blocked/dependent node). An issue is
  dep-blocked iff it is the `from` of a `blocks` edge whose `to` is non-terminal.
  `parent-child` edges are `{from = child, to = parent}` — structural hierarchy,
  not a work blocker by themselves. This direction is the single authoritative
  reading; an earlier inverted reading marked the wrong side blocked.
- **Terminal equivalence.** `isTerminal(status)` treats `closed`, `tombstone`,
  and `deleted` identically as done (tombstones are also filtered at the read
  layer in `electron/main/beads/normalize.ts`).
- **Three kinds of "blocked", one `deriveState`.** Precedence `done >
blocked(flag) > in_progress > dep_blocked > child_blocked > ready`:
  - `blocked` — stored `status === 'blocked'` (a deliberate flag) → **red**,
    urgent, sorted first.
  - `dep_blocked` — derived from an open `blocks` dependency → **yellow**,
    informational.
  - `child_blocked` — derived: a parent/epic with ≥1 open child (the epic↔child
    reverse-block, app-derived; beads_rust does **not** auto-block epics) →
    **yellow**, informational.
    Only the flag is red; both derived reasons are yellow and sort below the
    actionable in_progress/ready groups. `openBlockerCount`/`openChildCount` expose
    the derived reasons as independent secondary badges so a node whose primary
    state masks another reason still surfaces it. Colors map to existing Solarized
    tones (red=removed, green=added, blue=accent, yellow=warn, muted=neutral).
- **Graph view** ([graphLayout.ts](../src/renderer/beads/graphLayout.ts))
  traverses both `blocks` and `parent-child` edges and returns typed edges
  (`blocks`, `parent-child`, and the derived `reverse-block` = an open child of
  an epic) drawn distinctly. Every arrow points at the bead that waits:
  `GraphView`'s `arrowEnds` draws a `blocks` edge from its `to` (the blocker) to
  its `from` (the dependent) and a hierarchy edge from child to parent. This is
  rendering only; it never reinterprets the edge.
- **State words.** `stateWord` (graphSelectors.ts) is the one place a derived
  state becomes the words every view shows ("Waiting on 2", "3 open children",
  "Other: done"); it reads `deriveState` and never maps a status itself.

## Interfaces and Ownership Boundaries

- **`WorkspaceProvider`** ([src/shared/providers/types.ts](../src/shared/providers/types.ts))
  is the contract every panel depends on and both providers implement.
- **Bounded byte paths (one read, one write).** `WorkspaceProvider.readFileBytes`
  (IPC channel `provider:read-file-bytes`) is the single renderer-facing byte
  READ: stat-gated at `FILE_BYTES_CAP` (10 MiB — one authoring site,
  [src/shared/providers/fileBytesCap.ts](../src/shared/providers/fileBytesCap.ts)),
  whole-file base64 over IPC, no range; an optional `ref` reads the bytes at a git
  ref (the image-diff baseline pane) under the same cap; the main handler whitelists
  `{ worktreePath, ref }` explicitly rather than forwarding the renderer's options
  wholesale. `WorkspaceProvider.exportFile` (channel `files:save-as`) is the
  single byte WRITE, OUT of the repository to the app host, streaming with no
  bytes over IPC. See "Content Modes & Bounded Binary-Preview Reads" and
  "Bounded File Export (Download) & Row Context Menus".
- **Beads read/write split.** Beads has two distinct paths behind the provider.
  **Reads** (`getTaskGraph`/`getTask`) are read-only — local opens the beads
  SQLite DB `readonly`/`query_only` (open-read-close), remote parses
  `.beads/issues.jsonl` over the helper `readFile` RPC. **Writes**
  (`beadsClose`/`beadsReopen`/`beadsComment`/`beadsCreate`, plus the
  `beadsListComments` read) go through the **`br` CLI**, so `br` owns the audit
  trail, policy gates, WAL handling, and JSONL sync — never a direct SQLite write.
  The argv builders ([electron/main/beads/runner.ts](../electron/main/beads/runner.ts))
  are shared by both transports so they issue identical, injection-safe commands
  (argv only, no shell): local via `runBr` (`spawnSync`), remote via the helper
  **`beadsExec`** RPC (formerly `beadsQuery`, renamed once writes started flowing
  through it). Five IPC channels (`provider:beads-{close,reopen,comment,create,
list-comments}`) carry these; the renderer store reloads the graph on a
  successful mutation and surfaces `br`'s own message inline on failure. This is
  the one app-IPC repository-mutation path (REQUIREMENTS NFR-2).
- **Terminal renderer boundary (`PaneRenderer`).** The terminal registry
  ([src/renderer/terminal/terminalRegistry.ts](../src/renderer/terminal/terminalRegistry.ts))
  owns provider lifecycle, input/reply routing, output, geometry, history hydration
  and the idle reaper. Its renderer calls (`open`, input/reply write, resize, close,
  history, and broadcast) carry their owning project id through preload and main
  IPC, so a background renderer can never resolve a same-key terminal against the
  currently active provider. It draws through the pluggable
  **`PaneRenderer`** interface ([src/renderer/terminal/paneRenderer/](../src/renderer/terminal/paneRenderer/)),
  selected by the `terminalRenderer` setting. Two adapters implement it:
  **`XtermPaneRenderer`** (`dom`/`webgl`, the default + fallback) and
  **`WtermPaneRenderer`** (`wterm` — `@wterm/dom`'s DOM renderer driven by the
  `@wterm/ghostty` libghostty VT core). Its bounded, DOM-owned canvas overlay
  renders the documented direct Kitty PNG/RGB/RGBA subset. The mux never
  intercepts raw Kitty bytes: it reads libghostty's parsed in-memory registry only
  while composing a WTerm attach seed, and never persists graphics. The terminal invariants — raw-byte
  `ready()`, raw-byte `write(Uint8Array)`, input/reply routing, optional local
  scrollback, non-destructive repaint-from-buffer recover, font-derived cell metrics —
  are interface contracts each adapter honors. DOM rendering (xterm DOM, wterm) shapes/snaps glyphs via the browser
  font engine, so powerline/nerd glyphs align (a canvas reimplementation does not).
  wterm's libghostty WASM is served from the dedicated, fetch-capable
  `cockpit-wasm://ghostty-vt/ghostty-vt.wasm` endpoint. The main process maps that
  one URL to the packaged binary (never arbitrary files or a network resource),
  which avoids Electron `file:` fetch restrictions; the production CSP permits that
  scheme and carries `script-src 'self' 'wasm-unsafe-eval'` for narrow WASM
  compilation only. WTerm graphics never add renderer filesystem privilege: the
  accepted direct subset excludes file-path, shared-memory, and URL media.
- **Typed IPC contract** ([src/shared/ipc/](../src/shared/ipc/)) is the single
  source of truth for channels and the `RendererApi` shape; preload exposes it
  as `window.api`, the renderer wraps it as `cockpit`. The main IPC bridge owns
  input validation at the boundary and routes to the provider of the project, terminal scope or
  location each request names via `SessionManager` (see "Explicit addressing at the IPC boundary"
  below) and to the SQLite store. Terminals use the `terminal:*` channels with the
  `evt:terminal-data`/`evt:terminal-exit` pushes and the mux's
  `mux-topology:*` and `mux-sessions:*` channels. The unified tabs add
  `agent:consent-{check,record,list,remove}` (the only writers of the consent
  record; `settings:set` strips `agentConsent` from a renderer patch),
  `agent:status-watch` with the `evt:agent-status` push (the per-host attention
  feed), `agent:notify-need` with the `evt:agent-notify-open` push (the optional
  OS notification), and
  `terminal:harness-{support,info,resume}` (harness terminal windows; opening or
  resuming one is gated by the consent record). The attention inbox adds
  `attention:{list,dismiss,clear-finished,mark-seen,set-visible}` with the `evt:attention` push,
  and `projects:connect` (open a project's session without making it active). First-class hosts add
  `hosts:{list,connect,disconnect,rename,add,preview-edit,edit,remove}` (addressed by host id only;
  connect and disconnect act on every project of the host and answer per project; see "Hosts
  (first-class, derived from projects)") with the `evt:hosts-changed` push (re-read the list), registered
  from [electron/main/hosts/hostsIpc.ts](../electron/main/hosts/hostsIpc.ts). The agent channels, the status feed and notifications serve a remote
  project through its host's helper; the consent channels take an optional `projectId` and then resolve and
  record the directory on that project's host.
- **Explicit addressing at the IPC boundary.** Every provider read (git, files, diff bundles,
  worktrees, beads), beads write, Download (`files:save-as`), terminal call and mux call names what
  it acts on, and main resolves that name to exactly one live object or refuses. A read or Download
  takes `ReadAddress` ([src/shared/ipc/channels.ts](../src/shared/ipc/channels.ts)): a project id
  (its home) or a location `{hostId, root}`, never neither. A terminal or mux call takes a project
  id or a terminal scope id. A request that names nothing is refused with `AddressRequiredError`
  (`kind: 'address-required'`, [electron/main/ipc/addressing.ts](../electron/main/ipc/addressing.ts))
  before anything resolves; a named project with no live session is `SessionGoneError`. Main never
  falls back to the project that happens to be active: a project-scoped sequence that spans several
  round trips (a terminal open and its history read, a topology listing and the select that
  follows it) would otherwise run its later calls against whichever project became active
  meanwhile, and since pane and window ids are unique only per daemon a misrouted call can SUCCEED on
  the wrong pane. **There is no ambient form**: the resolvers (`providerFor`,
  `terminalProviderFor`, `readsFor` in [electron/main/ipc/index.ts](../electron/main/ipc/index.ts))
  take a required id, `ipc/index.ts` never reads the active project, and a request marked
  `onScreen: true` is refused like any other that names nothing. Main reads which project is
  active only where it means navigation (`providers/activeRestore.ts`,
  `providers/sessionReaper.ts`). ESLint bans the name `activeProvider` in every file
  (`no-restricted-syntax` in [eslint.config.js](../eslint.config.js)); a new channel takes an
  explicit address from the start. Pinned by `electron/main/ipc/addressing.test.ts` and
  `addressing.static.test.ts`. The folder reads of the create dialogs follow the same rule with
  their own address, a host id and an absolute path (`folders:list`, `folders:check`; "Windows on
  Other Hosts", "Choosing a folder"): they resolve no session and never connect a host. In the renderer, Content views read through
  `useContentAddress()` ([src/renderer/content/contentLocation.ts](../src/renderer/content/contentLocation.ts)):
  the tab's location when it has one, else the project the Content panel shows, passed to main
  explicitly. The agent consent calls are the one optional project left (`agent:consent-check`,
  `agent:consent-record`): with no project they address this computer, not the active project.
  An agent call's host is likewise never ambient: a call on an existing agent takes its host from
  main's own window record of that agent id, and a session-less call (consent, start, the session
  list) may name a `hostId` that main accepts only for the project folder's host or a host a live
  presence of the project reaches (see "Agents on Any Host").
- **Link routing (single authority).** `openLinkTarget`
  ([src/renderer/links/openLinkTarget.ts](../src/renderer/links/openLinkTarget.ts))
  is the one renderer module deciding what a clicked link does, shared by
  markdown anchors (TaskDetail, content view, and assistant messages in an agent
  transcript) and terminal OSC 8 links (via the `linkHandler` on both xterm
  construction sites). Web URLs go to the OS browser
  (`window.open` → `setWindowOpenHandler` → `shell.openExternal`); local paths
  are resolved + existence-validated + classified by the provider
  (`resolvePath` → `{exists,isDir,insideProject,relPath,absPath}`, run on the
  correct host for local vs remote — the renderer never stats the FS). An
  in-project file opens in the content panel and reveals in the Explorer; an
  out-of-project file opens in the content panel only (`external-file`, no git
  diff); a non-existent path is a no-op.
  Agent output is untrusted text, so the agent transcript routes with `confine`
  (resolved against the session directory): a `#L12`/`:12` suffix and any fragment
  are dropped, a percent-encoded path is decoded and a scheme other than `file:` is
  refused. There is no containment rule: the owner works across projects, and a
  clicked link only asks the Content panel to show a file, which reads it after the
  click and never on the model's behalf. The guard against a link to a device or a
  pipe is at the READ, not in the link: see "Why `readFile` is not the byte source"
  (non-regular files are refused there, so every entry point is covered). A file in a listed worktree opens as a `file`
  selection relative to its deepest worktree; one in the project root as a `file`
  selection, revealed in the Explorer; any other existing file (outside the root,
  the worktrees and the session directory) as an `external-file` by its normalized
  absolute path, with no Explorer reveal and no `baseline`; a directory outside the
  project is `revealed-dir` with no reveal; a missing path is `missing` (a notice
  "Not found"). Lexical helpers for the worktree choice are in
  [src/renderer/links/pathContainment.ts](../src/renderer/links/pathContainment.ts).
  The Content panel is shown without moving focus, as for `cockpit open`; a refused
  scheme or missing target leaves a notice under the message. A link resolves on the
  project folder's host: an agent on another host than the project folder's is a
  known gap (see CLAUDE.md "Worktree awareness").
  **Right-click on a link** in rendered Markdown (the Content panel's rendered view,
  an agent message, Task Detail) opens the link's own menu
  ([src/renderer/links/LinkMenu.tsx](../src/renderer/links/LinkMenu.tsx), a `PointMenu`
  at the pointer). A local-path link offers **Copy path**: the absolute path a click
  would resolve it to, from `linkPathFor`, which runs the click's own classification
  (`classifyLink`: the same `confine` cleaning and scheme refusal) and the same
  `resolvePath` call with the same base, and opens nothing and tells no `onOutcome`.
  It is therefore the path on the project folder's host, as text for a remote project;
  a path that does not exist is still copied. Resolution starts at the right-click and
  the copy waits for it; a provider that cannot answer gives an error toast and copies
  nothing. A web link (and a link whose scheme a click refuses) offers **Copy link
  address**, its text as written. A fragment, an inert link and a local-path link where
  clicks do nothing (no link context) open no menu and are left alone. A handled
  right-click is `preventDefault`ed and stopped, so no other menu opens with it; a left
  click is unchanged. Closing the menu puts the keyboard back on the link. The menu's
  state lives in `LinkMenu`, so opening it does not render the Markdown again.
- **Dev-environment launcher seam (resource caps).** How a host's Cockpit mux daemon
  is started is a pluggable `EnvLauncher` (`ensure()`, `wrapExec()`, `wrapDaemonStart()`)
  selected by the global `devEnv.mode` setting via `createEnvLauncher`
  ([electron/main/providers/remote/envLauncher.ts](../electron/main/providers/remote/envLauncher.ts)),
  the same encapsulation pattern as `createRemoteTransport()`. The default `systemd-scope`
  starts the daemon, lazily from `RemoteMuxLauncher` through `wrapDaemonStart`, inside
  `systemd-run --user --scope --unit=cockpit-devenv` with a `MemoryMax` cgroup cap
  (default 32 GB, capped at 50% of host RAM; `TasksMax` 4096) so a runaway OOM-kills inside
  the scope instead of crashing the host. The daemon spawns its panes itself (never via
  systemd), so every pane inherits the scope's cgroup, and a live-handoff child too.
  **`OOMPolicy=continue`** makes an over-allocation OOM-kill only the runaway process and
  leave the daemon and the other panes running (the default policy fails the scope and
  tears down the whole daemon). The host's `HostConnection` runs its one `ensure()` (per
  host, shared by every project on it; `RemoteProvider.connect()` awaits it) after the
  helper RPC is proven and before `toConnected()`; a throw from it only warns. The cap is
  **per host**, not per project: one daemon serves every project on the host, so the scope
  bounds the host's whole cockpit workload; per-project caps are a future overlay. The
  scope lives under `user@<uid>.service`, so **lingering** (`loginctl enable-linger`) is a
  host prerequisite. Where a host cannot support the scope (no cgroup v2, no systemd user
  bus, lingering off), `ensure()` falls back to an uncapped daemon, **surfaced** as an
  `uncapped` WARN with the fix, never silently and never a hard block. `devEnv.mode` is
  `systemd-scope` or `none` (no cap); any other stored string reads as `none`.
  **Where the daemon runs decides, and nothing is ever stopped.** After preflight one probe
  reads whether the scope unit is active, its `ControlGroup`, and the cgroup
  (`/proc/<pid>/cgroup`) of every mux daemon of this user and home (`MUX_DAEMON_PGREP`; a
  failed `pgrep` is unknown). A daemon found by `pgrep` is only "a daemon runs somewhere";
  it is `inside` the scope only when its cgroup is the unit's or below it. Inside: the
  current limits are pushed onto the scope (`systemctl --user set-property --runtime`,
  best-effort) and the connect logs the cap. Outside (it started before the cap, or while
  the unit was held by something else): an uncapped leftover, WARNed on every host connect (each `ensure()`)
  until the daemon is restarted, never stopped, and nothing is pushed onto a unit it is not in.
  No daemon and the unit free: the next start enters the scope. No daemon and the unit
  active: something else holds it (an older build may have left its own payload there),
  so the daemon starts uncapped with a WARN naming the unit (it counts in the status bar's
  problems); whatever holds it is not stopped. Unknown, or an unreadable probe: a WARN, no
  limit pushed. Every daemon start after a passed preflight decides the scope itself, when
  it runs (`scopedDaemonStart`: the daemon is `exec`ed plainly when the unit is already
  active, else through `systemd-run --unit`, which would fail on an active unit), so a
  restart of an uncapped daemon never leaves the host without terminals. A connect runs no
  terminal-backend probe and never ends another backend. The cap only binds a freshly
  started daemon: re-capping a running one means stopping it (and whatever holds the unit)
  and reconnecting.
- **Remote helper protocol** is a pinned `PROTOCOL_VERSION = 2`,
  length-prefixed JSON RPC (request/response + server-push `watch` and `callback`
  events) over the SSH exec channel; a mismatch re-provisions once, else
  hard-fails. The version is stated in four places that a test keeps equal (Go
  `ProtocolVersion`, the TypeScript client, `build.sh`, the Makefile). The client
  codec (`HelperRpcClient`, with an event registry) is decoupled from ssh2.
- **Trust boundaries:**

| Boundary                                    | Trusted?    | Notes                                                                                                                 |
| ------------------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------- |
| Renderer code                               | No          | No Node/FS; receives only typed payloads.                                                                             |
| Preload                                     | Yes (small) | Forwards typed IPC; no business logic.                                                                                |
| Main process                                | Yes         | Owns providers, PTY/SSH, SQLite, dialogs, watchers.                                                                   |
| Repository content (Markdown/Mermaid/bytes) | No          | Sanitized + sandboxed iframe; large/binary degrade.                                                                   |
| Remote helper                               | Constrained | RPC over SSH: file/git/beads reads, the `beadsExec` `br`-CLI write seam (argv only, no shell), the callback listeners and the agent session brokers; capped frame size. |
| App-local SQLite                            | Yes         | Under `userData/`, never inside any repo.                                                                             |

## Filesystem Watch Subsystem

The watch subsystem is organized into four separated layers. Policy flows down
(one definition → every consumer); raw events flow up (raw → canonical).

```mermaid
flowchart TD
  P["Layer 1 — Policy<br/>src/shared/watch/policy.ts<br/>classifyWatchPath · deriveWatchSpec<br/>isHiddenFromChanges · WATCH_DEBOUNCE_MS"]
  L["Layer 2 — Mechanism (per transport)<br/>LocalWatchManager: native recursive fs.watch or chokidar + fs.watch signals<br/>Remote provider: WatchSpec over watch.subscribe RPC<br/>Go helper: watches per received WatchSpec"]
  I["Layer 3 — Ingest<br/>electron/main/watch/ingest.ts<br/>normalize → classify → debounce → CanonicalWatchEvent"]
  D["Layer 4 — Dispatch<br/>Main: evt:watch IPC<br/>Renderer: src/renderer/watch/hub.ts<br/>Subscribers by WatchCategory interest"]
  P -->|WatchSpec| L
  L -->|"raw (path, op)"| I
  I -->|CanonicalWatchEvent| D
```

### Layer 1 — Watch Policy (single source of "what to watch")

`src/shared/watch/policy.ts` is the **only** place that defines what the app
watches and how paths are classified. It has no Node dependencies and is
importable by both main and renderer.

Key exports:

- `WatchCategory = 'working-tree' | 'git-state' | 'beads'` — the three event
  classes panels subscribe by.
- `classifyWatchPath(relPath): WatchCategory | null` — the one place that maps
  a repo-relative path to a category, or `null` when excluded. Encodes:
  - `git-state`: `.git/HEAD`, `.git/packed-refs`, `.git/refs/**`, plus
    `.git/worktrees` and exactly one entry below it (`.git/worktrees/<name>` —
    a linked worktree being added/removed). Unlike `.git/refs/**`, this is
    depth-BOUNDED at directory level: `.git/worktrees/<name>/HEAD` and other
    paths nested inside a worktree's own metadata dir stay noise, so a routine
    commit made inside an already-known worktree doesn't spam a refresh.
  - `beads`: `.beads/beads.db`, `.beads/issues.jsonl` (never `-wal`/`-shm`/`.lock`
    → WAL self-feed suppressed at the policy level).
  - `working-tree`: everything else not excluded.
- Mechanism descriptors consumed by Layer 2: `NEVER_RECURSE` (`node_modules`),
  `DIRECTORY_GRANULARITY` (`.git`, `.beads` — watched at directory level, never
  per-file walked), `GIT_STATE_SIGNALS`, `BEADS_SIGNALS`.
- `WATCH_DEBOUNCE_MS` — the single debounce constant, shared by all transports.
- `deriveWatchSpec(): WatchSpec` — serializable projection of interest/exclusion
  descriptors for the Go helper (the transport cannot import TS modules).
- `CHANGES_HIDDEN_PREFIXES` + `isHiddenFromChanges(relPath, { showAll }): boolean`
  — the display filter for the Changes list (surfacing concern, distinct from
  watching).

### Layer 2 — Mechanism (per transport, policy-driven)

The provider contract on the main side is `WorkspaceProvider.subscribeWatch(globs, handler):
Promise<WatchSubscription>` ([`src/shared/providers/types.ts`](../src/shared/providers/types.ts));
each mechanism derives its `WatchSpec` itself with `deriveWatchSpec()`.

- **`LocalWatchManager`**
  ([`electron/main/providers/local/watch.ts`](../electron/main/providers/local/watch.ts)):
  the working-tree watcher of
  [`workingTreeWatcher.ts`](../electron/main/providers/local/workingTreeWatcher.ts)
  (one native recursive `fs.watch` on macOS: one handle, no tree walk, no
  per-directory FD; chokidar on Linux, which has no recursive inotify and whose
  `ignored` prunes `node_modules` before adding watches; both apply the same
  gitignore + excluded-segment predicate; detail in DESIGN.md "Watch") + targeted
  `fs.watch` for git-state and beads signals. The _what_ (exclusions, signal paths) comes from the `WatchSpec`, not
  inline regexes. Mechanism-safety invariants are enforced here as _how_:
  directory-granularity for `.git`/`.beads` (no per-file descent, no FD pin on
  `beads.db`), gitignore + `node_modules` pruning (EMFILE avoidance).
- **Remote** (`RemoteProvider` in `remote/index.ts` + `rpcClient.ts`): sends the
  derived `WatchSpec` in the `watch.subscribe` RPC params. The Go helper
  ([`remote-helper/watch.go`](../remote-helper/watch.go)) hardcodes no
  exclusion set of its own and watches/filters per the received spec.
  `node_modules` + gitignore pruning remain as mechanism concerns in Go.
- Both providers emit raw `(path, op)` events upward to Layer 3.
- **Second, worktree-rooted subscription** (`WorkspaceProvider.subscribeWorktreeWatch`):
  both mechanisms also expose a second entry point
  rooted at an arbitrary worktree path instead of the project root — a
  working-tree-only mechanism (no `.git`/`.beads` signal watchers, since a
  linked worktree's own `.git` is a pointer FILE, not a directory). Local
  reuses the SAME `createBase` scaffolding as the primary watch (own
  `excludedSegments`, own `createGitignoreFilter(worktreePath)`); remote reuses
  the SAME `watch.subscribe` RPC with a different `cwd`/`token` — the helper
  already supports multiple concurrent, independently-rooted subscriptions, so
  no Go changes were needed. See "Active-external-worktree watch" under
  [Worktree-Aware Reads & Shared Selection](#worktree-aware-reads--shared-selection-invariant)
  for the full design (when it is established, at most how many, and how its
  events are tagged).

**Important operational note:** After changing `remote-helper/*.go`, the dist
binary must be rebuilt (`remote-helper/build.sh`) and the app restarted so the
provisioner re-uploads on reconnect (hash mismatch) — otherwise the remote host
runs the stale helper.

### Layer 3 — Ingest (canonical event stream)

`electron/main/watch/ingest.ts` (`createWatchIngest`) — one pipeline per watch subscription:

1. Normalizes incoming paths to repo-relative POSIX.
2. Runs `classifyWatchPath` to tag each path with a category (dropping `null`).
3. Debounces + coalesces with the single `WATCH_DEBOUNCE_MS`.
4. Suppresses `-wal`/`-shm` echo (belt-and-suspenders, also enforced at policy).
5. Emits: `CanonicalWatchEvent { categories: WatchCategory[], paths: { rel, category }[], at }`.

This replaces the divergent 150 ms / 200 ms debounce windows and the
renderer-side path classification that previously duplicated logic across stores.

### Layer 4 — Dispatch (central hub)

- **Main** forwards `CanonicalWatchEvent` over a single `evt:watch` IPC carrying
  `categories`, plus an optional `worktreePath` (`WatchPushEvent.worktreePath`)
  — present only for a batch from the second, worktree-rooted subscription;
  absent for the primary root-rooted watch's
  events, exactly as before this field existed. Each event also carries the
  `hostId` and `root` of the location it was watched at (see "Watch ownership
  by location" below); the renderer still routes by `projectId`.
- **Renderer** hub (`src/renderer/watch/hub.ts`): subscribers register
  `{ interest: WatchCategory[], onEvent }`. The hub routes canonical events only
  to matching subscribers — panels do not re-implement path filtering.
  `worktreePath` passes through unchanged on `HubWatchEvent`; classification
  is unaffected by it.
  - Changes store → `interest: ['working-tree', 'git-state']` (git-state →
    relist worktrees; working-tree → refresh changeset — unconditionally, so a
    tagged event costs at most one harmless extra refresh; `refresh()` itself
    always reads whichever worktree is CURRENTLY active).
  - Beads store → `interest: ['beads']`.
  - Explorer → `interest: ['working-tree']`.
  - Content panel's FoldingView read cache → `interest: ['working-tree']`,
    matching tagged/untagged events against a discriminated per-entry target
    (see the worktree-watch subsection linked below).
  - Content panel's manual-refresh staleness indicator (`ContentViewer.tsx`'s
    `FileContent`) → `interest: ['working-tree']`,
    per-mount (not module-scoped like FoldingView's cache), matching an event
    against the ONE currently-displayed `(worktreePath, path)` the same way
    (untagged event ⇒ root selection, `worktreePath`-tagged event ⇒ exact
    string match), and only an event watched at the tab's own location (a
    tab away from the home, its location; any other tab, the home). A match only sets a passive `stale` flag (a `StatusDot`
    next to a header Refresh `IconButton`) — it deliberately never triggers a
    reload itself (auto-reload was explicitly rejected). Clicking Refresh
    bumps a `refreshToken` that (a) is in the deps of `FileContent`'s own
    diff-bundle/markdown-source fetch effects, and (b) key-remounts whichever
    child view owns its own internal fetch (`RawFile`/`FoldingView`/
    `ImageCompare`/`ImageView`/`HtmlPreview`), forcing every view mode to
    re-read from disk on demand.
- **Changes surface filter:** `ChangesPanel` applies `isHiddenFromChanges(rel, { showAll })`
  from the shared policy to the changeset rows for display, keyed off the
  `showAllChanges` setting (`src/shared/settings.ts`). The changeset stays
  complete in main; surfacing is a renderer concern keyed off the central
  predicate.

### Single-Source Invariant

**"What to watch" has exactly one definition: `src/shared/watch/policy.ts`.**
No layer — local mechanism, remote Go helper, or renderer store — may define a
private watch or exclusion set. The remote helper receives a derived `WatchSpec`
over the `watch.subscribe` RPC and must NOT hardcode its own `excludedDirs`.
Surfacing (hiding `.git`/`.beads` from the Changes list) is a **display** concern
encoded in `isHiddenFromChanges`, distinct from the watch concern — both `.git`
and `.beads` remain watched so their changes drive refresh signals even when they
are hidden from the Changes list.

Violating this invariant reintroduces the divergence class of bugs this subsystem
replaced: remote Changes panel not auto-refreshing on `br` flushes/commits/branch
switches, remote workgraph panel not live-updating, and `.beads` entries
cluttering the Changes list.

### Watch ownership by location (host and root)

A **location** is a directory root on one host (`{hostId, root}`, keyed by
`locationKey` in [`src/shared/hostProject/keys.ts`](../src/shared/hostProject/keys.ts)).
"How many watches exist and who hears them" has one owner,
`LocationManager` ([`electron/main/locations/locationManager.ts`](../electron/main/locations/locationManager.ts));
"what to watch" stays the policy above.

```mermaid
flowchart LR
  SA["Session of project A<br/>(home: local /repo)"]
  SB["Session of project B<br/>(home: local /repo)"]
  LM["LocationManager<br/>location local NUL /repo<br/>holders: session:A, session:B"]
  PW["one primary watch<br/>(through the owner's provider)"]
  XW["at most one extra watch<br/>(selected external worktree)"]
  IPC["evt:watch per holder project<br/>{projectId, hostId, root, worktreePath?}"]
  SA -->|"hold on connected / release on end"| LM
  SB -->|"hold on connected / release on end"| LM
  LM --> PW
  LM --> XW
  PW -->|"batch"| LM
  XW -->|"batch (tagged)"| LM
  LM -->|"fan out, each project once"| IPC
```

- **One primary watch per live location.** A location is live while it has a
  holder. Holders are a SET keyed by holder id, never a count: holding twice is
  one reference, and a release by a holder that does not hold is a no-op, so no
  holder ends another's watch. Two projects on one root have one watch; N
  projects on N roots have N, so a project with one host and one directory
  behaves exactly as before.
- **Holders today are project sessions.** `SessionManager` holds its project's
  HOME location on every edge into `connected` and releases it on the edge into
  `disconnected`/`failed` and on eviction (a plain local disconnect fires no
  eviction, so the status edge is load-bearing). `closeAll` ends every location
  at once (`releaseAll`), so quitting hands nothing off. The home's
  host id is the host record's id (`hostIdOfSpec`,
  [`electron/main/locations/hostIds.ts`](../electron/main/locations/hostIds.ts)),
  the id the Hosts dialog uses. A project's panels are the second holder
  (`panel:<projectId>`): see "Panels by Location" below.
- **Watches ride a holder's provider.** The first holder's provider subscribes;
  when the holder whose provider carries a watch leaves while others remain, the
  watch is subscribed again through a remaining holder's provider and then the
  old one is ended. A change in the gap between the old provider's own teardown
  and the new subscription can be missed, and a batch while both are alive
  reaches the holders twice.
- **A failed subscribe is retried by the next hold.** Nothing retries on a
  timer: a hold of a location with no live and no in-flight primary subscribes it
  through the holding holder's provider, and a session holds again (one
  reference) on every edge into `connected`. That retries a failed first
  subscribe (as the per-session watch did) and a failed handoff.
- **Events fan out** to every project holding the location, each once, tagged
  with the location; `diffCache` is invalidated per project and per location.
- **The extra external-worktree watch is per location** (see
  "Active-external-worktree watch" below): at most one, shared by every project
  showing the location; the latest selection wins.

**Location-addressed reads.** Every provider read channel (and the beads writes
and `files:save-as`) also accepts `location: {hostId, root}` in place of
`projectId` (`window.api.location.*`; `watch.setActiveWorktreeAt`). Main serves
a location only when a record it owns names it on that host: a project's home, a
window record's location, the stored folder of one of its terminals on its home's
host (`listTerminalFolderPlacesOn`; such a terminal has no window record), or a
panel pin (`LocationService`, `ownedLocationsOf`,
[`electron/main/locations/service.ts`](../electron/main/locations/service.ts)).
Otherwise it refuses with a `location-refused` error whose `reason` is
`invalid`, `host-mismatch`, `unknown-host`, `unknown-location` or
`project-mismatch` (a location that is not the named project's). A read never
connects a host: a host that is down fails with `host-not-connected`. Reads use
the location read surfaces the providers themselves delegate to
(`LocalLocationReads`, and `RemoteLocationReads` over the host's helper RPC with
the location root as the absolute base). The byte-exact reads (`readFileBytes`
without a ref, `files:save-as`) use SFTP, which rides a project's own transport:
for a remote location they borrow the SFTP of a connected remote session on that
host (a project's own, else a presence of a project on that host), looked up
again at each read (`sftpOnHost`), and fail with
`location-read-unsupported` only when none is connected. A
location-addressed diff bundle is cached only while its location is live. A
request without `location` is served by the named project's provider; a request
naming neither a project nor a location is refused (`AddressRequiredError`,
see "Explicit addressing" under Interfaces and Ownership Boundaries).

## Changes View — Diff Targets

The Changes view supports two selectable diff targets, toggled by the toolbar "Compare with"
`Select` in [`src/renderer/changes/ChangesPanel.tsx`](../src/renderer/changes/ChangesPanel.tsx):

- **HEAD** (default, the working tree against HEAD): the existing baseline-undefined path — `getChangeset`
  with no baseline, which the providers interpret as HEAD.
- **Branch point**: working tree vs `merge-base(HEAD, parentBranch)`. The parent branch
  is the current HEAD's configured upstream (`@{upstream}`) if set, otherwise
  `origin/HEAD → origin/main → origin/master` (remote-tracking refs only; bare
  `main`/`master` are not used because they would match local branches in a repo
  with no remote, producing a self-referential merge-base equal to HEAD).

### Provider Capability

`resolveBranchPoint(worktreePath, projectId?)` is a first-class method on `WorkspaceProvider`
([`src/shared/providers/types.ts`](../src/shared/providers/types.ts)):

- **Local**: `electron/main/git/branchPoint.ts` — runs `git rev-parse --abbrev-ref @{upstream}`,
  then `git symbolic-ref refs/remotes/origin/HEAD`, then tries `origin/main`/`origin/master`
  in order; then runs `git merge-base HEAD <parentRef>`.
- **Remote**: Go handler `handleGitBranchPoint` in `remote-helper/commands.go` applies
  the same rule over the helper RPC (`gitBranchPoint` method, `HelperRpcClient`
  in [`electron/main/providers/remote/rpcClient.ts`](../electron/main/providers/remote/rpcClient.ts)).
- Returns `{ parentRef, parentKind: 'upstream' | 'default', mergeBase }` or `null`
  (orphan branch, unrelated histories, or no resolvable parent).

The channel is `provider:resolve-branch-point`; the IPC contract lives in
[`src/shared/ipc/channels.ts`](../src/shared/ipc/channels.ts).

### Liveness Invariant

The branch-point baseline stays **live**: on every watch-triggered or manual refresh,
`changesStore.refresh()` re-resolves `resolveBranchPoint` before calling `getChangeset`.
HEAD and the parent branch both advance on new commits; re-resolving on each refresh
keeps the diff correct without freezing a SHA at selection time.

When `resolveBranchPoint` returns `null` (orphan, no upstream + no remote default),
the store falls back to HEAD diff automatically and sets `branchPoint: null` in the
slice so the panel can surface a "no parent" affordance rather than silently showing
an incorrect result.

### Store Integration

`changesStore` ([`src/renderer/changes/changesStore.ts`](../src/renderer/changes/changesStore.ts))
extends each `ChangesSlice` with:

- `target: 'head' | 'branchPoint'` — the selected diff target (default `'head'`).
- `branchPoint: BranchPoint | null | undefined` — the last resolved branch point
  (`undefined` = not in branchPoint mode; `null` = no parent resolvable).

The `setTarget(projectId, target)` action patches target, clears the current selection,
and triggers a refresh. `refresh()` derives the `baseline` from the resolved `mergeBase`
(or `undefined` for head/null), then calls `getChangeset` and `getFileDiff` with that
baseline — so the row list and per-file diffs always agree on the same diff target.

### Change sizes

Each `FileChange` may carry `linesAdded`/`linesRemoved`, the size of its change against the
same baseline as the list (both optional, so a version-skewed helper degrades to rows without
a size). Local takes them from the `git diff --stat` it already runs
([`electron/main/git/changeset.ts`](../electron/main/git/changeset.ts)); the remote helper's
`gitStatus` adds `added`/`removed` to each entry from `git diff --numstat -z <baseline or HEAD>`
(`diffLineCounts` in `remote-helper/commands.go`), best effort: a repository with no commit
returns its entries without sizes. Untracked and binary files have none.

### Explorer filter and change marks

Both are renderer-only and add no read path. The Explorer filter walks the tree with the same
worktree-parametrized `listDir(dirPath, base)` the tree uses (bounded, keyed by project, base
and Refresh so a project switch drops the old result before anything else shows); see DESIGN
"Explorer". The change marks are derived from the active project's `changesStore` slice and
shown only while its `changeset.worktree` equals the shared `activeWorktree` the Explorer reads,
so the Explorer never owns a second worktree or changeset truth.

### Regression Check

On a branch tracking `origin/main` with local commits, branch-point mode must show
exactly the changes since the branch diverged — not uncommitted-only (HEAD mode), not
the entire repo history. Making a new commit while in branch-point mode and triggering
a watch-refresh must update the diff without requiring the user to reselect the target.
`resolveBranchPoint` should not be called at all when target is `head`.

## Panels by Location (follow, pin, location chip)

Requirement: FR-21. Changes, Explorer and Workgraph show ONE location `{hostId, root}` per project, chosen
by the project's panel setting (`agent_cockpit_project_meta.panel_mode`):

| Setting | Shown location |
|---|---|
| `follow` | the active tab's location, on whichever host it runs: an agent window's, a terminal window's on another host (both main's `windowLocationOf` of the window record), or the folder a terminal on the home's host was started in (the same rule over its stored folder). The home when there is no active tab, the tab waits for its host, or a terminal's folder was never kept |
| `pinned-home` | the project's home, whatever window is active |
| `pinned {hostId, root}` | that location, on any host (one the project owns: its home, a window record's location, a stored terminal folder, or an earlier pin) |

Which location is SHOWN never depends on what is connected. Whether it can be READ does: a
location is reached through one presence of the project (see "One Status per Presence"), its
own for a location on the home's host and its presence on the location's host otherwise
(`reachScopeOf`). While that presence is not connected the panels show its offline block
(with its reason and Reconnect) and no data: never the home's, and never what was last read
there.

```mermaid
flowchart LR
  PS["projectsStore<br/>(home, panel, activeId)"]
  TS["workspaceTabsStore<br/>(active tab)"]
  AW["agentWindowsStore<br/>(window locations)"]
  TW["terminal records, kept folders,<br/>mux topology"]
  PR["presence store<br/>(status per project and host)"]
  NAV["navigationStore<br/>activeProjectId + scopes<br/>(one set)"]
  PDS["panelDataSync<br/>live locations"]
  ST["worktree / changes / beads / explorer<br/>byLocation[key]"]
  UI["Changes, Explorer, Workgraph<br/>+ location chip"]
  SM["main: SessionManager<br/>hold panel:projectId"]
  PS --> NAV
  TS --> NAV
  AW --> NAV
  TW --> NAV
  NAV --> UI
  NAV --> PDS
  PR --> PDS
  PR -->|"offline block"| UI
  PDS -->|"load / clear / evict"| ST
  ST --> UI
  PDS -->|"watch:hold-panel-location"| SM
  SM -->|"evt:watch {hostId, root}"| PDS
```

- **One navigation value.** `navigationStore`
  ([`src/renderer/workspace/navigationStore.ts`](../src/renderer/workspace/navigationStore.ts))
  derives, in ONE `set`, the active project and every project's scope (shown location,
  its key, the home and the setting) from the projects, the active strip tab, the agent
  windows' locations (main's `windowLocationOf`), the recorded terminal windows on other
  hosts (`TerminalWindowInfo.location`, the same rule; computed here from the record when
  an older main sends none) and, for a terminal on the home's host, the folder it was
  started in (`startedInByWindow` over the kept folders and the mux topology; it has no
  window record). It reads the terminal records from `windows/terminalWindowsState.ts`, a
  module that imports only the store library: `terminalWindowsStore.ts` reaches the terminal
  registry, which reaches this module again, so importing it here would leave the store
  undefined whenever that chain is loaded first. Changes, Explorer, Workgraph,
  Task Detail and the chip read the project (`useActiveProjectId`, `activeProjectIdOf`)
  AND the key from it, never `projectsStore.activeId` beside it, so no render pairs one
  project with another's location. Render-level A to B to A tests hold the data side for
  Changes, Workgraph and Explorer, between two projects and between two tabs of one
  project on two hosts (a panel reading another location's data fails them);
  reading the project from `projectsStore.activeId` instead is not caught by a test (in
  jsdom both stores update in one batch) and is held by review.
  The stored active tab of a project whose tabs are not loaded is read from storage once
  per project list, not on every recompute. `shownLocationOf`
  ([`src/shared/hostProject/panelLocation.ts`](../src/shared/hostProject/panelLocation.ts))
  is the one rule for the table above.
- **Reads.** A home is read through a CONNECTED project at it, so a project with one host
  and one directory reads exactly as before; any other location is read by
  `{hostId, root}` through `agentCockpit.location.*` (`readTargetOf`, `locationReads`). A
  home that no connected project is at (its projects never opened or disconnected) but
  that a connected project's panels show (following a window there, or pinned) is read by
  location too, and its worktree selection is sent to main by location: main has no
  session for the home's own projects (`providerFor` refuses `SessionGoneError`).
  "Connected" for a project that SHOWS a location means the presence that reaches it
  (`shownReachable`): its presence on the location's host, which need not be its home's.
  With no connected project at or showing it, nothing loads it. A Content tab opened at a location away from the
  home carries it (`ContentSelection.location`) and every reader in it (raw file,
  rendered, diff bundle, CSV, HTML, image bytes, Download) reads there
  (`ContentLocationContext`, `contentReads`). Link resolution stays at the home. Such a
  tab's id names the host and resolves against the location (its root when no worktree
  is selected), so it never collides with the home's tab for the same path.
- **A tab at a location main refuses.** When main refuses a tab's location with its
  typed refusal (`LocationRefusedError`: no record it owns names that directory on that
  host any more, for example its window record and any pin naming it are gone;
  `HostNotConnectedError`: the host is down), the tab shows "This file's directory is not
  available" with the directory, the host and the reason, and offers "Open in the project
  directory" (the same path at the home, replacing the tab) and "Close tab". Electron
  passes only an invoke error's message to the renderer, so `isLocationRefusal`
  (`src/renderer/locations/refusal.ts`) matches the message each refusal writes. Any other
  failed read at a served location (a directory that is not a git repository, a missing
  file) shows that view's own error, and Raw and Rendered still read the file there
  (Download too). The diff, the rendered Markdown source and RawFile each end in an
  error state rather than a spinner that stays.
- **A tab's stale mark comes from its own location's watch.** An event names the
  location it was watched at; a Content tab marks itself changed on disk only for an event
  at its location (a tab at the home: the home), so the same relative path changing in
  another directory never marks it. An event without a location (an older main) is the
  home's.
- **Byte-exact reads by location use a borrowed SFTP.** Remote `readFileBytes` and
  `files:save-as` by location go over the SFTP of the FIRST connected remote session on
  that host in `lenderOrder`: the home sessions in `SessionManager.listOpen()` order, then
  the presences on other hosts (`listScopes()`), so a location reached only through a
  presence (no project's home is on that host) has a lender (`sftpOnHostOf`, over
  `RemoteProvider.locationSftp(hostKey)`, which lends only while that session is
  connected and its host key matches); there is no preference for the calling project.
  The lender is resolved again at every read, and `files:save-as` resolves the location
  again after its save dialog, so a lender that disconnected meanwhile is never used; with
  no connected project on the host they refuse `location-read-unsupported`. The host's own
  transport stays private to `HostConnection`.
- **Live, resident, cleared, evicted.** `panelDataSync` keeps a location LIVE (loaded
  and refreshed by its watch) while a project is at it with its own presence connected, or
  shows it with the presence that reaches it connected. A location that stops being shown
  stays RESIDENT, unwatched, while a project has a window there (an agent window, a
  terminal record, a kept terminal folder) whose presence is connected, and is read again
  when shown; otherwise it is cleared while a listed project still maps it and evicted when
  none does. Each presence's edges act only on what that presence reaches: its connect edge
  force-loads the locations it reaches; the project's own state (terminals, agent tabs,
  attention) is loaded and torn down only on the project's own presence's edges, never on
  a presence on another host. So the home's host going down leaves a location on another
  host loaded, and the reverse.
- **Watch by holder.** For a shown location that is not its home, the renderer calls
  `watch:hold-panel-location`; `SessionManager.holdPanelLocation` holds it with holder
  `panel:<projectId>` and a primary watch rooted at it (`subscribeWorktreeWatch(root)`,
  working tree only, the coverage the old ad-hoc directory had), through the session that
  reaches its host: the home session on the home's host, the project's presence on another
  (`releasePanelThrough`). It is held only while that session is connected; the new hold
  is taken before the old is released. The renderer sends the hold when the reaching
  presence is connected and the shown location changed, and again on every edge of that
  presence into `connected`. It sends a release only when the panels MOVE off the held
  location (to the home, or to a location nothing reaches); while the same location's
  presence is only on its way (`connecting`, `reconnecting`) it sends nothing, because
  main ends the hold itself on that presence's own edges and a release then would drop a
  hold main still has.
- **A pin's host is connected by navigation.** `nav:set` connects, in the background, the
  hosts of the project's recorded terminal windows and the host of a panel pin on another
  host than the home's (`pinnedElsewhereOf`), so a pin is readable and held with no tab on
  that host. A host a recorded window already names is connected once, with that window's
  folder. The project restored as active at app start, and one made active by
  `projects:activate`, get the same attach (see "Windows on Other Hosts", "Three routes attach
  a project's recorded hosts").
- **A rooted watch never stands in for a home's full watch.** The panel hold's source is
  ROOTED (`rooted: true`: working tree only); a session's own source is FULL (working
  tree plus git state and beads). In `LocationManager` a full source that holds a
  location whose primary watch comes from a rooted source replaces that primary, and a
  hand-off prefers a holder with a full source. So project A's panel holding project B's
  home, before or after B connects, never leaves B's home without its git-state and beads
  watch. A hold through the home session is released with the home in `releaseHome`, on
  the same edges (disconnected/failed, eviction, `closeAll`); one through a presence on
  another host on that presence's own edges, and never by the home's. The renderer sends
  it again on every edge of the reaching presence into `connected`.
- **A location too broad to watch is held read-only.** A followed terminal's folder, an
  agent's directory or a pin can be any directory, so the panel hold's watch has a floor
  (`isTooBroadWatchRoot`,
  [`src/shared/paths/directoryFloor.ts`](../src/shared/paths/directoryFloor.ts), asked
  in `SessionManager.holdPanelLocation` on every hold, whatever record makes the location
  the project's): `/`; the home directory of the app's own host; on any other host, whose
  home directory cannot be known, a directory of fewer than three path segments (`/home`,
  `/home/u`, `/srv/app`); and a directory that contains a project's folder on that host
  (every connected project's home, and every project the store lists there,
  `projectRootsOnHost`). Such a location is still held, read and shown, and its selection
  is accepted, but its hold's source refuses the primary subscribe, so the provider is
  never asked to watch it (locally a recursive watch of the tree, remotely a walk on the
  helper's one worker with no cap). The project still hears a FULL source's watch of that
  location (another connected project whose own folder it is). A session's own folder is
  never asked: it is the folder the user opened. `watch:hold-panel-location` answers
  `unwatched: true`; `panelDataSync` records it per project
  ([`src/renderer/workspace/panelWatchStore.ts`](../src/renderer/workspace/panelWatchStore.ts),
  only the answer of the hold still in force, dropped when the panels move off it and on
  the reaching presence's edges) and the location chip says "not live". Its panels are
  read when the location is shown again and on a panel's Refresh; nothing else updates
  them.
- **Watch events route by location.** An event carrying `hostId`/`root` goes to that
  location's slices; one without (an older main) to the project's home. Only a live or
  resident location is acted on, and the same batch arriving again for another project
  holding the location is dropped (one project's own repeats never are).
- **Selection projection.** At a home, `watch:set-active-worktree` is sent for each
  connected project at it (as before); elsewhere it names the location. A location shown
  again that kept its selection fires no worktree transition, so `panelDataSync` sends the
  selection again after its worktrees reload: main ended the location's extra watch when the
  panel hold was released, and this resumes it.
- **Notes by location.** A line note taken in a Content tab at a location away from the
  home records that location (`agent_cockpit_note_locations`); `notes:list` returns each
  note with its `location` when it is not the home, and the content views show only the
  notes taken at the tab's location (`lineNotesByLine(notes, path, location)`). The
  Notes panel still lists every note of the project; a note taken away from the home is
  grouped apart and labelled `(in <directory>)` (the host named when not this computer),
  and the Markdown export adds the same to its heading, so the same path in two
  directories never merges.
- **Adoption, never overwrite.** `projects:list` adopts every listed project with no
  stored mode once (`adoptPanelLocationOn`, `INSERT … ON CONFLICT DO UPDATE … WHERE
  panel_mode IS NULL`): `pinned-home`, or `follow` with "Follow terminal cwd" on, so an
  existing project keeps what it showed. A stored mode, including one a newer build
  wrote, is never replaced; a project this build adds follows. A pin equal to the home
  is stored as `pinned-home`; a pin on any host is accepted where the project owns a
  record (`ownedLocationsOf`: its home, a window record's location, the stored folder of
  one of its terminals on the home's host, an earlier pin), and one it does not own is
  refused (`project-mismatch`), whoever else owns a record there. The chip's "Pin to" list
  offers the project's locations on every host and names the host of one that is not on
  the shown location's host. An older build that has panel locations shows the home for a
  stored pin on another host and acts on nothing there (see docs/DESIGN.md "Projects and
  windows (persisted data)").
- **The offline block is the reaching presence's.** Changes, Explorer and Workgraph read
  their offline state from `useShownOffline`
  ([`src/renderer/workspace/panelStates.tsx`](../src/renderer/workspace/panelStates.tsx)):
  the presence that reaches the shown location, down (`disconnected`, `failed`, or, for a
  presence on another host, never reported in this run). On the home's host that is the
  project's own block; on another host the block names that host, gives main's reason and
  its Reconnect connects THAT presence (`reconnectPresence`, `windows:create` with
  `connectOnly`). A presence on ANOTHER host that is on its way (`connecting`,
  `reconnecting`) shows "Connecting to <host>…" with the directory in the three panels
  (`useShownConnecting`): its slices were cleared and nothing is read through it yet, so
  the panels show neither an empty list nor a read error. The project's own presence on
  its way is not covered by that block: its panels show what they showed before this
  step while a project connects (their own cold state).
- **The location chip** ([`src/renderer/locations/LocationChip.tsx`](../src/renderer/locations/LocationChip.tsx))
  sits at the left of the first toolbar row of the three panels; see
  [docs/design/ui-design-language.md](design/ui-design-language.md) "Location chip". Its
  one live region is owned by the first mounted chip but portalled to `document.body`,
  outside every panel: Dockview detaches a hidden tab's DOM (the React tree stays), so a
  region inside a panel would be silent while that panel's tab is hidden. jsdom cannot
  show that a screen reader reads it; the test asserts the region stays in the document
  when the owning chip's panel is detached.
- **Known limits.** A held non-home location has no git-state or beads signals (as the
  ad-hoc directory had none); two projects at one location share its panel state. A pin on
  another host shows that host's offline block from the moment the project is opened until
  main reports its presence there, then the connecting block (`nav:set` starts the connect;
  nothing is read meanwhile). The floor is lexical: a symlink to a broad directory is not
  followed, and a remote home directory three or more segments deep
  (`/export/home/u`) is not recognized as one. The three-segment rule also leaves an
  ordinary shallow directory on another host (`/srv/app`) unwatched as a panel location
  (it is watched as a project's own folder). A directory that contains a project folder
  is read-only even when it is a repository the project is part of (a project opened on a
  subfolder, the panels following a terminal at the repository root). The remote helper's
  `watch.subscribe` itself still walks whatever root it is given with no cap: the floor
  is main's, and a walk cap in the helper is not built. A project with a pin on another host that existed before pins there were
  shown (an older build showed the home for it) shows the pinned location from this build
  on. A plain in-project link still opens relative to the home (see "Worktree-Aware Reads
  & Shared Selection").

## Windows on Other Hosts (terminal scopes)

Requirement: FR-22. Main side, then the renderer below. A project's home (its **project folder**
in the UI) is still its one stored host and root; a **terminal scope** `(projectId, hostId)` is
what main attaches a project to a host with, so a window can run on a host that is not the home.

**The model: a project is present on each host it has windows on, and every presence is the same
kind of thing.** A **presence** is the project's live session on one host: the home session on the
project folder's host, an **attachment** (the code's name) on any other. Both get the same
capabilities: terminals, agents ("Agents on Any Host"), panel locations ("Panels by Location"),
one status each ("One Status per Presence"). The project folder is a default (where a new tab
opens when nothing else decides) and the anchor older builds read, not a type. Every window runs
in one **folder** `(hostId, directory)`, fixed when it is created; a window never changes host. A
**location** `(hostId, root)` is what the panels read, derived from a window's host and folder
(`windowLocationOf`). One rule replaces every home check: a feature is available in a folder when
that folder's host is connected for the project and the feature's own precondition holds
(consent, an idle session, a listed window); which host the project folder is on is never a
precondition. Two named exceptions stay at the project folder: the Run panel, and `cockpit open`
(only the home presence binds a callback socket). Rationale and the alternatives weighed:
docs/DESIGN.md "Cross-host model: presences and the project folder".

```mermaid
erDiagram
  PROJECT ||--|| PROJECT_FOLDER : "opens in"
  PROJECT ||--o{ WINDOW : groups
  PROJECT ||--o{ PRESENCE : "is present as"
  HOST ||--o{ PRESENCE : serves
  HOST ||--o{ FOLDER : contains
  WINDOW }o--|| FOLDER : "runs in"
  PRESENCE ||--o{ WINDOW : carries
  PROJECT ||--|| PANEL_SETTING : shows
  PANEL_SETTING }o--|| LOCATION : "follows or pins"
  FOLDER }o--|| LOCATION : "resolves to"

  PROJECT {
    string projectId
    string label
  }
  PRESENCE {
    string scopeId
    string status
  }
  WINDOW {
    string windowId
    string kind
  }
  FOLDER {
    string hostId
    string directory
  }
  LOCATION {
    string hostId
    string root
  }
```

Sources: the project folder is the `agent_cockpit_projects` row (a name-only project's
`homeless` meta row until its first window places it, docs/DESIGN.md "Projects and windows
(persisted data)"); a presence is a `SessionManager` session keyed by scope id
([src/shared/hostProject/scope.ts:40](../src/shared/hostProject/scope.ts#L40),
[:48](../src/shared/hostProject/scope.ts#L48);
[electron/main/providers/sessionManager.ts:891](../electron/main/providers/sessionManager.ts#L891)
`attach`), its status the session's `ConnectionMachine`; a window is an `agent_cockpit_windows`
record or, for a terminal on the project folder's host, a listed mux window with its folder in
`agent_cockpit_terminal_folders`; a location is `locationKey`
([src/shared/hostProject/keys.ts:64](../src/shared/hostProject/keys.ts#L64)) and the panel
setting resolves through `windowLocationOf` and `shownLocationOf`
([src/shared/hostProject/panelLocation.ts:39](../src/shared/hostProject/panelLocation.ts#L39),
[:68](../src/shared/hostProject/panelLocation.ts#L68)). The scope id is never persisted, so no
stored key changed form when presences became peers.

```mermaid
flowchart LR
  R["renderer: terminal / mux IPC with projectId = scope id"] --> T["terminalProviderFor(scopeId)"]
  R2["every other call (reads, projects, agents on the project folder's host)"] --> P["providerFor(projectId): refuses a non-home scope id"]
  R3["an agent call on another host"] --> AP["main's agent wiring: host from main's own record,<br/>then that presence's session (Agents on Any Host)"]
  AP --> SM
  T --> SM["SessionManager.sessions (keyed by scope id)"]
  P --> SM
  SM --> H["home session: key = projectId"]
  SM --> A["attachment: key = projectId NUL hostId, provider built with the REAL projectId"]
  A -->|status| S2["evt:scope-status (never evt:status)"]
  H -->|status| S1["evt:status"]
```

- **Scope ids** ([src/shared/hostProject/scope.ts](../src/shared/hostProject/scope.ts)). The home
  scope id IS the project id, so every map, channel and test keyed by project id is unchanged for
  a project with one host. Another host's scope id is `projectId NUL hostId` (branded
  `TerminalScopeId`). A scope id is never persisted, never a `localStorage` key and never looked up
  as a project; `scopeProjectId` is the only way back to the project.
- **Attachments in `SessionManager`.** `attach(projectId, hostId, directory)` connects the
  project's home session when `hostId` is the home's, else builds a session under the scope id
  from `scopeSpec` (production: this computer, or the host's address as the Hosts service lists it,
  with `directory` as its root), wires its status before connect like any session, and never makes
  it active. An existing attachment keeps the directory it was made with; its spec is resolved
  again from the host's current address every time its provider is rebuilt (never cached across a
  rebuild); a failed connect caches nothing. `attach` resolves only once the session is
  `connected`: a connect already in flight (another attach, a navigation) is waited for and never
  evicted, so `windows:create` never reports a live directory missing and Hosts Connect never
  reports a still-connecting attachment as done (the same holds at the home host, racing a
  navigation). An attachment's connect, and every attach waiting on it, ends when the session is
  closed or evicted (`was closed while it connected`), even if the provider's connect never
  settles; a home session's connect is awaited as before. `listOpen()` lists home sessions only (projects);
  `listScopes()` lists every session; `activate`/`navigate` refuse a scope id, and so does every
  `projects:*` call. An attachment holds no home location (so no watch) and serves no terminal
  callback, local or remote (built with `attachment: true`, so `callbackHooksFor` gives it neither
  a `callback.bind` handler nor a callback environment); its teardown edges release only a panel
  location held through it. The home going down never touches an attachment, and an attachment
  going down never touches the home (a host that is down affects only its windows).
- **IPC.** Terminal and mux channels resolve `terminalProviderFor(scopeId)` and key their caches
  and events (`evt:terminal-data`, `termDisposers`, the topology failure log) by the provider's
  scope id, so a home and an attachment with the same terminal key never cross. Every other
  channel resolves `providerFor`, which refuses a non-home scope id
  (`ScopeNotAProjectError`): no read or project action can reach an attachment, and no renderer
  call carries a scope id to an agent channel. An agent call reaches an attachment only through
  main's own agent wiring, which resolves the host from main's window record of that agent, or
  from a host a session-less request names and main checks (see "Agents on Any Host"). A harness
  terminal (a harness TUI in a terminal pane) on an attachment answers to the same gate as at the
  home (`guardHarnessSpec`): a backend that can run one, and the directory approved for that
  harness on the host the window runs on. On a remote host (a remote project folder or an
  attachment) main also resolves the executable there (`agent-which`), stores it in the pane's
  spec, gives the pane that host's login `PATH` (a script harness needs its interpreter; never
  stored) and reads Pi's level and grok's holders from that host only; a remote backend asked
  without those host checks is refused, and a remote provider refuses a harness spec that names no
  executable ([harnessTerminal.ts](../electron/main/ipc/harnessTerminal.ts); UX in
  [unified-tabs.md](design/unified-tabs.md)). An attachment's status goes on its own channel `evt:scope-status`
  (`scopes:statuses` for the first read), never `evt:status`. The renderer writes it to the same
  presence store as a project's own status, under its scope id; `panelDataSync` runs a project's
  own load and teardown only for a project id (`homeStatusEntries`, `isHomeScopeId`) and the attention inbox reads by project id, so neither treats a scope id as a project
  (see "One Status per Presence"). Its eviction disposes only its own terminal subscriptions.
- **Creating a window.** `windows:create` ([createWindow.ts](../electron/main/windows/createWindow.ts))
  makes a terminal window on any host (each host's own mux daemon runs it) and checks an agent
  window on any host. It refuses an unknown project or host, a
  host that does not connect and a directory that is not there; an agent window answers to
  `consentedRoot` on the resolved path, in the consent scope of the host it is asked on (the
  project's presence there; see "Agents on Any Host"), and its session is then started with
  `agent:start` naming that host. **Main creates the terminal itself and answers with it**
  ([createTerminal.ts](../electron/main/windows/createTerminal.ts)), at the home and on any other host
  alike, so the renderer creates nothing and waits for no listing:
  1. a local session's callback socket bind is awaited before the pane exists (see "Environment
     injection (invariant)");
  2. the scope's provider creates the window under a key main chose (`t<digits>`) in the resolved
     directory (`createMuxWindow` → `RemoteMuxTerminalManager.createWindow`): in the project's
     interactive mux session (the one holding the daemon's selected terminal pane, else any terminal
     pane but the Run panel's; with none it is that session's first pane), never in the Run session
     or an agent pane's, with the callback operands read at that moment like any pane. No view is
     attached: the pane is remembered as detached, exactly like a pane listed after an app restart,
     and the body that mounts for the key attaches it through `open`, which never creates it again.
     A key that names an agent pane or the Run tty, or one already in use, is refused. Creates of one
     manager run one at a time, each reading the topology after the one before it settled (a failed
     one does not stop the next), and a create first waits for every terminal a view is opening that
     has not yet found its pane or made its session: two creates at once on a project with no
     terminal, or a create beside a view opening the project's first terminal, make one session with
     two windows, never two sessions (a second session's terminal would get no tab). Residual: a view
     that starts opening the project's first terminal after a create has finished that wait still
     makes its own session;
  3. the folder is kept (see "A terminal's folder" below);
  4. on another host the scope is listed once so the window's record exists, and the record is
     part of the answer. A listing that fails leaves the window in place and the answer without a
     record (the next listing records it);
  5. the directory becomes a recent folder of its host (a failure here never fails the create).

  A terminal request may carry `harnessTerminal {harness, resume?, newSessionId?}`: the window then runs that
  harness instead of a shell (the New agent dialog's "Open in terminal" and the two views, where the shown mux
  session has no terminal window to open one next to). Main runs `guardHarnessSpec` (backend support; consent on the resolved directory in the host's
  scope; on a remote host the executable found there; the Pi tool level; no agy) on the resolved directory
  before step 2, and a refusal creates nothing (`agent-consent-required`, or `failed` with the reason). The
  create itself is step 2 with the harness argv and its `resume_spec`.

  The terminal flow, as built
  ([electron/main/windows/createWindow.ts:112](../electron/main/windows/createWindow.ts#L112)
  `createWindow`, [:135](../electron/main/windows/createWindow.ts#L135) `createAt`;
  [electron/main/windows/createTerminal.ts:54](../electron/main/windows/createTerminal.ts#L54)
  `terminalCreator`; the renderer's
  [src/renderer/windows/createTerminal.ts:58](../src/renderer/windows/createTerminal.ts#L58)
  `createTerminalAt`). An agent session does not take this path: the New agent dialog calls
  `agent:start` naming the host ("Agents on Any Host"), and an agent-kind `windows:create` is
  only checked (below).

  ```mermaid
  sequenceDiagram
    participant R as Renderer
    participant W as windows:create
    participant S as SessionManager
    participant P as Scope provider
    participant D as Host mux daemon
    R->>W: projectId, hostId, kind terminal, directory
    W->>S: attach(projectId, hostId, directory)
    S-->>W: scope id, once connected
    W->>P: resolve the real directory
    W->>P: createMuxWindow(new key, directory)
    P->>D: create window, no view attached
    W->>W: keep folder, list the scope once (off the home), recent folder
    W-->>R: scope id, directory, terminalId, window record
    R->>R: adopt the key, read the topology once, show the tab
  ```

  The answer carries the scope id, the real directory, `terminalId` (the pane key) and, off the
  home, `window` (the record as `windows:list-terminals` lists it). A create the host refuses is
  `failed` with its reason and records nothing. `connectOnly: true` (a terminal request only) stops
  after the attach and the directory check and makes no window: the offline card's Reconnect. An
  agent request is only checked here; the session is started with `agent:start`, which checks
  consent again. A name-only project's first window
  places it: before those checks the requested host and directory become its home
  (`promoteHomelessProjectOn`, as a move does), so the window is a home window; when the window is
  then refused the project is closed and made name-only again, except for an agent that only waits for
  its approval (its pending tab asks in that project).
- **Terminal records** ([terminalRecords.ts](../electron/main/windows/terminalRecords.ts)). A mux
  terminal window of an attachment is recorded in `agent_cockpit_windows` (`kind = 'terminal'`,
  `backend_ref` = its first terminal pane's key, `conn` = the address typed for the host, the
  directory it was created in) on the first `mux-topology:list` of that scope that shows it. A
  listing only adds: an empty, partial or failed listing, a daemon restart or a detached
  attachment removes nothing. A window is ONE record: a listed window matches a record by any of its
  pane keys (the stored `backend_ref`, or a key seen in that window by an earlier listing), and
  when the recorded pane left a window that still matches (split, then the original pane closed),
  `backend_ref` moves to the window's current first terminal pane. A record is deleted after
  the daemon destroyed the window on a user close (`mux-topology:destroy-window`), or when its
  shell ends by itself: on a terminal exit with no signal from an attachment's provider (a daemon
  crash names a signal, a lost connection sends no exit), the exit handler in `ipc/index.ts` takes a
  fresh listing through that provider and `TerminalRecorder.exited` deletes the record when no listed
  window holds its `backend_ref` or any pane key seen in it. A split with a live pane keeps the
  record; a closed-marked record stays; an attachment that is not connected (before or after the
  listing) or a failed listing deletes nothing. The ended window's pane keys are remembered so a
  listing answered late does not record it again. A missing pane reported by the daemon (another
  client destroyed it, or a restarted daemon no longer has it) ends a terminal the same way, and the
  same proof applies. **Limit:** a pane that exited while nothing was attached to it reports no exit
  until something attaches, so its record stays.
  **The tab of a missing window.** The attachment's body shows its scope's current window, so when
  the loaded topology of a connected presence does not list the shown tab's window, the body is
  hidden and takes no focus ([endedWindow.ts](../src/renderer/windows/endedWindow.ts)): one fresh
  listing and record read cover a copy that lags, then the tab says the terminal ended and offers
  Close (`windows:forget-terminal`). Not said while the topology is not loaded or the presence is not
  connected, nor for a tab on the project folder's host.
  `windows:forget-terminal` only marks the record `closed_at`, and only when the host is known to
  be unable to destroy the window: the attachment is not connected, or a complete listing since it
  connected (the recorder forgets its listings when the attachment's provider is evicted) no
  longer shows the window. A window the connected host still lists is refused
  (`host-can-destroy`), and a connected attachment not listed yet is refused as `unknown`.
  Forgetting a marked record again changes nothing; a store failure is an error, never "not
  found". A marked record is not offered as a tab, never recorded again or rewritten by a listing,
  never attached by `nav:set`, and does not count as a use of its host (`hostUsesOn`, so a host
  with only forgotten terminals can be removed). One window that cannot be written (a bad
  directory) is skipped and the rest of the listing recorded; a relative created-in directory is
  no hint. **Limit:** the pane keys seen together in a window are kept in memory only (no column
  holds them); across a restart only `backend_ref` (the window's first terminal pane at the last
  listing) is known, so a window whose recorded pane closed between the last listing of one run
  and the first of the next is recorded again as new, and its old record stays as a tab the host
  no longer lists (forget clears it). Home mux windows are not recorded (they are listed from the
  backend).
  `windows:list-terminals` answers the records off the home with the scope id to open them by.
- **A terminal's folder.** Every terminal keeps the folder it was created in, so the tab's hint and
  tooltip, "a new terminal here", the create dialogs and the panels that follow the tab (see "Panels
  by Location": the folder is the tab's location, and one main serves and holds) can read it. A window on another host keeps
  it in its record (`directory`). A window on the project folder's host has no record (recording
  every such terminal would change what an older build lists as orphans), so the folder of each of its panes is kept by the app's pane
  key in the create-only table `agent_cockpit_terminal_folders`
  ([store/folders.ts](../electron/main/store/folders.ts); `TerminalRecorder.created`, called by
  `windows:create` and by the terminal-open and new-window handlers for a pane created with a
  directory): a split takes
  its source pane's folder (`split`), the rows of a window leave when the daemon destroyed it on a
  user close, and the folders of a window moved to another project are held in memory from
  `movedOut` until `movedIn` writes them under the project it arrived in (only when it arrives on
  that project's own folder's host). `windows:terminal-folders {projectId}` answers them by pane
  key; the renderer's [terminalFoldersStore.ts](../src/renderer/windows/terminalFoldersStore.ts)
  reads them when the project becomes active, after a create and on `evt:windows-changed`. A pane
  with no row (started by an older build, or before folders were kept) reads as the project's own
  folder. Persisted-data rules: docs/DESIGN.md "Folders (persisted data)".
- **Choosing a folder.** Three read-only calls serve the Host and Folder controls
  ([HostFolderControl.tsx](../src/renderer/folders/HostFolderControl.tsx)), each naming what it
  acts on; none reads the active project or tab. `folders:list {hostId, path, prefix?}`
  ([folderList.ts](../electron/main/windows/folderList.ts)) lists the folders of one folder on a
  host, for completion and Browse. `folders:check {projectId, hostId, path}`
  ([folderCheck.ts](../electron/main/windows/folderCheck.ts)) answers whether a typed path is a
  folder that can be used: only that it exists and is a folder, that it can be read, and whether
  it is in a git repository (with the branch). `folders:recent {hostId}` lists the folders last
  used to start a terminal or an agent session on a host, newest first (20 kept per host; an
  unknown host reads nothing); they are written only by main, when a create or an agent start
  succeeded. The rules of the two folder reads, which work on any listed host:
  - **Shape first.** Main checks the request before it looks anything up: a host id, an absolute
    POSIX path with no NUL or control character and at most 4096 characters (`folderPathRefusal`
    in [src/shared/folders.ts](../src/shared/folders.ts)), and for a listing a typed name that is
    one name (no `/`, no control character, at most 255 characters). Then the project (the check
    only), then that the host is this computer or a host of the Hosts list with an address.
  - **Never connects.** A host other than this computer is read only when its host connection
    already exists and is up (`folderReadsOn` in
    [windows/index.ts](../electron/main/windows/index.ts): the host's record, then
    `HostConnectionManager.peek`, which creates nothing, then `isUp()`), whichever project
    connected it. Otherwise the answer is `not-connected` and nothing was sent: no connect, no
    host-key question, no helper start. This computer is always readable.
  - **Folder names only.** A listing answers `{name, link}` rows and whether it was cut short:
    no files, no sizes, no dates, no contents. A name starting with a dot is listed only when the
    typed name starts with a dot. A link is listed (marked `link`) only when it leads to a
    folder; the listing never enters it, and listing below it happens only when the typed path
    itself goes through it. Names with a control character, names that are not valid UTF-8 and
    names longer than 255 characters are never listed.
  - **Bounded.** At most 500 names (`FOLDER_LIST_CAP`) and 5 s (`FOLDER_TIME_LIMIT_MS`) for the
    whole call. A listing that stopped at either bound says which (`truncated: 'entries'` or
    `'time'`); the typed name narrows the listing on the host (contains, case ignored), so a
    folder past the cap is still reached by typing part of its name. With no answer inside the
    time limit the result is `timeout`.
  - **Two implementations, one contract.** This computer is read by main with plain `fs`
    ([hostFolders.ts](../electron/main/windows/hostFolders.ts) `localFolderReads`); another host
    by two methods of the remote helper, `folderList` and `folderCheck`
    (`remote-helper/folders.go`), which hold the same rules and bounds (the helper's own walk
    stops at 4 s so its partial answer arrives inside main's limit, opens with `O_DIRECTORY` so
    a named pipe at the path is refused instead of waited on, and answers a stuck filesystem
    call from another goroutine). Main reads the helper's answer as untrusted: every name is
    checked again, the dot rule and the cap are applied again, and only `name` and `link` are
    passed on (`parseFolderListing`, `clampListing`). Both are run through one parity suite.
  - **An older helper.** Both methods are additions: a helper built before them answers
    `unknown method`, which main reports as `unsupported` ("runs an older helper"). An older app
    on a newer helper never sends them. The helper is uploaded by source hash on connect, so
    this lasts only until the host is next connected by this build.
  - **What a refusal means for the create.** `not-connected`, `unsupported`, `timeout` and
    `failed` are answers about the read, not about the folder: the dialog says the folder is
    checked when the window opens and leaves Start enabled, and main checks the folder at the
    create (`directory-missing`). `missing` and `unreadable` are answers about the folder and
    keep Start disabled. The check grants nothing: an agent start is still gated by
    `consentedRoot` on the real path (see "Launch and consent" in
    [docs/design/unified-tabs.md](design/unified-tabs.md)).
  - **Git.** The check runs `git rev-parse --is-inside-work-tree` and, in a repository,
    `git symbolic-ref --short -q HEAD` in the folder, each under a short limit. A git that fails
    or is slow answers `unknown` (the line then says only "Folder found"), never "not a git
    repository", and never fails the check.
- **Hosts.** `HostsService` unions the hosts of existing projects' window records off their home
  (`windowUses`): such a host is listed (with `windowProjectIds`) even when no project has it as its
  home, Connect attaches each project with windows there, and Disconnect lets go of those
  attachments too (results name projects, never scope ids). An address edit disconnects and
  closes every attachment to the host as well (their projects are in the confirmed preview's
  `disconnects`; one that opens during the disconnect rounds refuses the edit unseen), so no
  attachment keeps the old address; that includes an edit that joins another host. A host listed
  only for other projects' windows refuses an address edit: its address is the one their records
  were created with.
- **Mux shutdown.** The Settings "Shut down Cockpit mux" takes every live session as a
  participant, attachments included: an attachment shares its host's daemon (remote) or this
  computer's (local), and is held and latched like the home sessions there, so its bridge cannot
  start the stopped daemon again. The result names `failedProjectIds` (the request failed) apart from
  `refusedProjectIds` (the daemon answered and kept running because it holds live panes); the daemon's
  protocol carries an error as text only, so `isLiveSessionsRefusal` recognizes the refusal by the
  daemon's stable text (`MUX_SHUTDOWN_REFUSED_TEXT`, pinned by the Go test on `ErrLiveSessions`). Both
  log at WARN with the daemon's error, and Settings tells a refusal ("still has live terminals; close
  them and try again") from a failure.
- **Navigation.** `nav:set {projectId}` makes the project the active one at once (persisted) and
  opens its home session in the background, as `activate` does, and attaches each host its open
  (not closed-marked) terminal records are on. It answers before any connect; a host that is down is
  that host's status, never a refused switch. A session already connected is left as it is.
- **Three routes attach a project's recorded hosts.** Which hosts those are
  (open terminal records, a pin on another host, agent windows; never the project folder's host)
  has one definition, `recordedHostsOf`, and one attach, `attachRecordedHosts`
  ([electron/main/providers/recordedHosts.ts](../electron/main/providers/recordedHosts.ts)),
  called by exactly these: a user switch (`nav:set`), `projects:activate` once the project
  connected, and the startup restore of the persisted active project (`activeOrRestore`, once the
  restore succeeded). `projects:reconnect` (Reconnect of the shown project's own connection)
  attaches nothing: a presence on another host is reconnected by its own Reconnect. The
  renderer sends no `nav:set` for a project it finds active at start, so without the restore's
  call a project with windows on host-b came back after an app restart with those tabs offline
  until the user switched projects or pressed Reconnect. The attach is started in the background
  and never awaited: a host that is slow or down delays neither the start nor the switch, is
  logged at WARN and leaves that presence down with Reconnect available; records that cannot be
  read are a WARN on the restore and on `projects:activate` (the project is already active), and
  a refused `nav:set` as before. Overlapping restores (a second `projects:get-active` while the
  project folder's host still connects) start one attach; a read of an already active project
  starts none. Only the active project is attached: a project that is not shown keeps whatever
  presences it has.
- **Reaper.** It reads every scope and never ages out an attachment of the active project; other
  attachments age out like any idle remote session, on their project's clock (a touch of the project,
  including the one when it stops being active, is a touch of its attachments), so an attachment of
  a project used a minute ago is kept.
- **Project edit.** `projects:update` closes the project's sessions only when the patch's connection
  differs from the stored one (the edit dialog sends it with every save; an equal one, or a label
  only, closes nothing), and only after the store accepted the patch. The home session and every
  attachment then close with a final `disconnected` (detail `CONNECTION_EDITED_DETAIL`), the
  attachment's on `evt:scope-status`: the renderer tears an attachment down only on its own edges.
- **Renderer.** An attachment's status is an entry of the one presence store, keyed by its scope
  id (see "One Status per Presence").
  [scopeStatusStore.ts](../src/renderer/windows/scopeStatusStore.ts) is its feed and its teardown,
  outside `panelDataSync` (whose teardown order is unchanged): it takes `evt:scope-status` (push
  first, then the one-shot read, which never overwrites a newer push), refuses a plain project id,
  writes the status and runs the edge.
  [terminalWindowsStore.ts](../src/renderer/windows/terminalWindowsStore.ts) holds main's terminal
  records per project (read when the project becomes active and on `evt:windows-changed`, evicted
  with the project; plus the attachments a create opened before main has a record). An
  attachment's OWN edges drive its terminal teardown: into `disconnected`/`failed` it retires the
  scope's terminals (`terminalEpochStore`) and clears its terminal and mux lists; the next
  `connected` re-acquires them. The home's status never touches an attachment, and the reverse.
- **Bodies.** The Terminal workspace mounts one body per attachment (`ScopedTerminalPanel`: the same
  mux panel with `scopeId`), hidden unless its window is the shown tab, beside the home body. Every
  terminal and mux call, store slice, registry entry and mux tab-action registration of that body is
  keyed by the scope id; everything that means a project (the projects store, the unified strip's
  registries, failure reports and log scopes) takes `projectOfScope` of it first
  ([scopes.ts](../src/renderer/windows/scopes.ts)). A body takes the keyboard only while shown
  (`active`); the home body gets `active={false}` while a window on another host shows. A key typed
  in one body never acts in another (`data-terminal-scope-body`). The scope id never reaches the DOM
  (it holds a NUL).
- **Strip.** A record is a tab of its own source in `useUnifiedStrip`: key
  `term:host:<hostId>:<recordId>` (the record id, never a scope or daemon window id), authoritative
  once the records were read, so an unread list keeps its slot. Its label is the user's rename (by tab id), else the title, else
  "shell" (never the directory: see docs/design/unified-tabs.md "Tab names and the folder hint");
  a saved active off-home tab stays active over the home backend's current window (like
  an agent tab with its own body). Once a project's windows are on two or more hosts every tab
  carries `host` (its host and the state of its own presence: the attachment's, or the project's at
  home) and draws the host chip; a tab whose presence is down is `offline`: struck through and
  named "offline" (one rule for every tab, `tabOffline`; see "One Status per Presence"). Selecting it shows its body, which then selects the record's daemon window (the
  window holding its `backendRef` pane). Close, by the attachment's state:
  - **connected** and the window is in the attachment's topology (the panel's copy, else a fresh
    `muxSessions.topology` read): the daemon ends it through the body's mux actions. A body that
    has not rendered a window its daemon lists yet answers `MuxPanelCatchingUpError`, and the close
    waits for it (20 tries, 50 ms apart) instead of failing. Refused while the body has not
    registered its actions, and when the fresh read fails.
  - **connected** but the host no longer lists it: `windows:forget-terminal`, and main decides.
  - **connecting** or **reconnecting**: refused with "Its host is reconnecting. Try again once it is
    connected." (it is connected or down shortly, and a forget now would lose a window that still
    runs). The tab is not `offline`, so no dialog is shown.
  - **disconnected**, **failed** or never connected in this run (`offline`): the workspace asks
    first, then `windows:forget-terminal` runs and main decides.

  Main's typed refusal (`{ok:false, reason}`) keeps the tab and the active tab, and the reason is
  shown. ⌘W in an attachment's body closes that body's own window and never asks the workspace's
  harness closer, which matches home tabs only (each daemon numbers its windows on its own, so the
  attachment's `window-2` is not the home's). Selecting an off-home tab never selects a window of
  the home backend. A hand-off ("Type in terminal tab") targets it only under the host rule (see
  "Projects as Names in the UI", "Hand-offs by host"): for a command of an agent on that same host,
  typed through the attachment's own scope. A hand-off with no agent behind it, and one of an agent
  on the project folder's host, lists and awaits terminal tabs on the project folder's host only,
  and its new tab waits for and selects the new tab THERE, never a window on another host appearing
  meanwhile; a hand-off's new agent starts from the project's own folder while an off-home tab is
  shown: the record's directory is a path on the other host, and only a terminal "here" (⌘T, the `+`
  button, "New terminal in another folder…" on that tab), the New agent dialog (which opens on that
  tab's host and folder) and a hand-off of an agent on that host use it. An attachment's body
  polls its daemon's topology only while the attachment is connected.
- **Eviction.** Removing a project drops its attachments' renderer state: scope status, terminal
  list, mux topology, terminal epoch and registry entries (`evictProjectScopes`, from
  `initTerminalWindowsSync`). An attachment main closes without a status edge (`closeAttachments`)
  keeps that state until its project is removed or the attachment reports a status again. A failed
  activation read of the records is retried on the next projects-store change.
- **Offline card** ([OfflineCard.tsx](../src/renderer/windows/OfflineCard.tsx)). A labelled group
  over the shown terminal tab's body while that tab's presence is not connected, the same card on
  the project folder's host and on any other: "<host> is offline" (or "Connecting to <host>…"; on
  this computer "This project is not connected on this computer"), that the session keeps running
  and reattaches (for a tab that waits: what opens once the host is connected), the reason and
  since when, the project's other windows on that host, Reconnect (`windows:create` with
  `connectOnly`: the attach, no window made; a refusal is shown in the card), Open Hosts and Show
  in Logs. When it is shown is `showsOfflineCard` ("One Status per Presence").
- **One create path** (docs/design/unified-tabs.md "Creating a tab"). ⌘T and the strip's `+` open
  a terminal at once on the active tab's host, in the active tab's folder, on the home and on any
  other host alike: the workspace asks `windows:create` and shows what main answers
  ([createTerminal.ts](../src/renderer/windows/createTerminal.ts)). Showing is store-only: the pane
  key joins the scope's terminal list and is marked as the app's own key (so its view mounts and
  attaches the pane main created), the scope's topology is read once so the tab is in the strip's
  model now, and off the home the answer's record is listed at once (its attachment's body mounts
  from it). Nothing is shown or selected once the user left the project the create was for
  (checked after every await); when the read after the create fails the tab is shown as soon as a
  listing names it (waited for 6 s). The new tab takes the keyboard once it is the shown tab,
  unless the user moved to another panel meanwhile; an automatic focus move of a terminal body
  still asks `mayTakeFocusAutomatically()` (see "All Projects Area"). On a host whose presence is
  not connected the create is accepted as a tab that waits (see "One Status per Presence", "A tab
  that waits for its host"). A project with no
  folder of its own has nothing to name, so its ⌘T falls back to the terminal backend's own new
  tab. The chevron beside `+` holds "New terminal", "New agent…" (⇧⌘T: the New agent dialog,
  [AgentLauncher.tsx](../src/renderer/agent/AgentLauncher.tsx), opening on the active tab's host
  and folder, any listed host selectable; see "Agents on Any Host") and
  "New terminal in another folder…" ([NewTerminalDialog.tsx](../src/renderer/windows/NewTerminalDialog.tsx):
  the Host and Folder controls, defaulting to the active tab's host and folder; main's refusal
  stays in the dialog). The earlier New window dialog (Kind, Host, Directory) is removed: a
  project's first window is asked for by the New project dialog and by Choose folder… in Manage
  projects (see "Projects as Names in the UI").
- **Navigation.** Project tabs (click and ⌘1 to ⌘9) use `projectsStore.navigate`: `activeId`
  changes before `nav:set` answers, so a project whose host is slow or down shows its own
  connecting or offline state. Only a navigation main refuses restores the previous project. Other
  callers (the attention jump, Logs "Go to") still use the blocking `activate`.
- **Not in this build.** (Agent windows on other hosts are built: "Agents on Any Host".) The Host and Folder controls
  list and check folders on any listed host that is already connected (see "Choosing a folder");
  on a host that is not connected the path is typed or filled from a quick pick and main checks
  it at the create. There is no "Add host…" in a create dialog. The host and project model's
  first-run screen after the upgrade (what the upgrade changed, shown once to an existing profile)
  is not built; the welcome a profile with no projects shows is a separate screen and ships (see
  "Top Bar and First Run"). A terminal on another host has no `cockpit` callback (`cockpit open`
  there has no socket: only the home presence binds one, and how callback sockets would be owned
  per host is undecided), and the Run panel runs only at the project folder. Deferred, each with
  no mechanism in this build: a split beside a terminal pane for an agent on another host (such an
  agent is a tab of its own, "Agents on Any Host"); recording every terminal window on the project
  folder's host as a window record (only its folder is kept, "A terminal's folder"); an address
  edit of a host that only other projects' windows use (refused, "Hosts" above); moving a live
  window to another host or folder, or a folder that follows the shell's directory changes.
  Known gaps: the `refresh()` that `navigate` runs after `nav:set` answers sets `activeId` from main,
  so a second navigation made while that read is in flight can be put back to the first project
  until the user navigates again; an edit of a host's address reaches an attachment's body only
  through its next status edge. On a close: a close decided on the panel's copy can act on a
  window the host ended meanwhile (the daemon's destroy then finds nothing and the record stays
  until main's next listing); a connected host whose topology cannot be read refuses the close
  until it can; two closes of one tab in quick succession are not merged (the second can find
  the window gone and ask main to forget the record); and a name given to an off-home tab
  stays in the project's tab labels after its record is gone (until the project is removed).

## One Status per Presence

A **presence** is a project's live session on one host. Main owns every presence's state (one
`ConnectionMachine` per session; see "Connection State Machine") and reports it on two feeds:
`evt:status` for the presence on the project folder's host, `evt:scope-status` for a presence on
any other host. The renderer mirrors both in ONE store and derives every connection surface from
it. Nothing here adds a state, a transition or a second truth in main.

```mermaid
flowchart LR
  M1["main: project session<br/>evt:status, provider.getStatuses"] --> F1["initSessionSync"]
  M2["main: attachment<br/>evt:scope-status, scopes:statuses"] --> F2["initScopeStatusSync<br/>(refuses a project id)"]
  F1 --> S["presence store<br/>statuses by scope id"]
  F2 --> S
  F2 --> T2["own-edge teardown<br/>of that scope's terminals"]
  S --> PD["panelDataSync<br/>project ids only"]
  S --> D["pure derivations<br/>presence.ts"]
  D --> U1["status bar and host list"]
  D --> U2["project tab dot and badge"]
  D --> U3["strip strike-through"]
  D --> U4["offline card"]
```

- **The store** ([sessionStore.ts](../src/renderer/providerClient/sessionStore.ts)):
  `usePresenceStore.statuses` holds one `ConnectionStatus` per terminal scope id
  (`@shared/hostProject/scope`): the project id on the project folder's host, `projectId NUL
  hostId` elsewhere. `useSessionStore` is the same object under its older name, so a reader that
  names a project id reads that project's presence on its own folder's host. Both feeds write
  through one reducer (`withPresenceStatus`): one entry changes, every other entry keeps its
  object, and the same status sent again changes nothing.
- **Who acts on an edge.** `panelDataSync` runs a project's own load and teardown (terminals,
  agent tabs, attention) only for the project's own presence (`homeStatusEntries` at its start,
  `isHomeScopeId` on an edge): the order is unchanged and never runs for a scope id. It reads
  every presence's edges for one thing only, the panel locations that presence REACHES (see
  "Panels by Location": a location on another host is loaded, cleared and held on the edges of
  the project's presence there). A presence on another host has its terminals torn down by its
  own feed ([scopeStatusStore.ts](../src/renderer/windows/scopeStatusStore.ts)), on its own
  edges. A drop of one presence therefore changes no other presence's status or terminals, and
  no panel data but that of the locations it reaches.
- **Derivations** ([presence.ts](../src/renderer/presence/presence.ts), pure: it reads no store,
  so it cannot read the active project). `presencesOf` lists a project's presences: its folder's
  host first, then every host it has a recorded window on, a tab waiting for, or a status for.
  `showsOfflineCard`: a presence on another host whenever it is not connected; the project
  folder's presence while `disconnected`, `failed` or `connecting` (it keeps its terminals on
  screen through `reconnecting`, where nothing was torn down, and before main reported anything).
  `tabOffline` (the strike-through): `disconnected`, `failed`, or never reported for a presence on
  another host; a host on its way is not struck through. `summarizePresences` (the project tab):
  any presence connecting pulses `warn`; all connected is `added`; some connected and some down
  is `warn` with the `! host` badge naming the down hosts; none connected is `removed` with the
  badge when a connection failed, else `neutral` with no badge (a project the user or the idle
  limit disconnected says nothing). A host main has not reported yet is not called down while
  another is still connecting.
- **Every reader names its project and host.** `useProjectPresences(projectId)` and
  `usePresenceStatus(projectId, hostId)` ([usePresences.ts](../src/renderer/presence/usePresences.ts))
  take the host of the project's own folder from the navigation value for that project id. The
  status bar shows the project the navigation value names
  ([StatusRegion.tsx](../src/renderer/shell/StatusRegion.tsx)); a project tab reads its own
  project's presences whichever project is shown.
- **Status bar.** "project · tab · host chip folder" for the project's shown tab, then that
  presence's state in words and its action. The tab's name, host and folder are one value the
  project's own workspace publishes per project
  ([activeTabPlaceStore.ts](../src/renderer/presence/activeTabPlaceStore.ts), memory only); with
  no tab it is the project's own folder. Beside it, once the project is on two or more hosts,
  the **host list**: every presence with its own state (this project's connection to that host,
  not the host link's and not another project's) and Reconnect where it is down.
- **Reconnect is one call** ([reconnect.ts](../src/renderer/presence/reconnect.ts)):
  `windows:create` with `connectOnly`, naming the project, the host and a folder there, from the
  offline card, the status bar and the host list, on the project folder's host and on any other.
  The outcome reaches every surface through the store. Disconnect is offered in the status bar
  only for the project folder's presence of a remote project (`projects.disconnect`, after a
  confirm); a presence on another host is disconnected from the Hosts dialog.
- **A tab that waits for its host**
  ([waitingTabsStore.ts](../src/renderer/windows/waitingTabsStore.ts), memory only). A terminal
  asked for on a host whose presence is not connected is accepted: a tab
  `term:host:<hostId>:wait-<n>` joins the strip (the namespace of recorded windows, with an id no
  record has), shows that host's offline card, and the connect is asked for at once. When ITS
  presence is `connected` (by any route) the workspace asks main for the terminal, which takes
  the tab's slot and selection. A create main refuses then (the folder is missing there) ends the
  tab with the reason until the user closes it; nothing was created. It cannot be closed while
  its terminal is being opened, renamed or moved; it is lost at quit and on a reload.
- **Sessions.** `mux-sessions:list` lists every presence only when asked with `presences: true`
  (the Sessions dialog): a row on another host carries the real project id, its `hostId` and the
  `scopeId` its destroy and pin are addressed by. Without the flag (the terminal hand-off's
  inventory) only project folder presences are listed, as before: that inventory is keyed by
  project and pane ids repeat across daemons, so another host's rows are never mixed into it. A
  hand-off into a terminal on another host reads the flagged listing instead and takes only the row
  whose `scopeId` is that presence's (see "Projects as Names in the UI").
  Another host's inventory that cannot be read lists nothing for it and never marks its project
  unread (that signal is the hand-off's). An agent pane on another host is never offered as an
  orphan to remove.

**Limits.** The panels' own not-connected state (Changes, Explorer, Workgraph) is that of the
presence that reaches the shown location (`useShownOffline`, see "Panels by Location"): on the
project folder's host the project's own block, whose Reconnect is still `projects.reconnect`; on
another host that host's, whose Reconnect is `reconnectPresence`. While the reaching presence (the project's own included) is `connecting`, the Explorer mounts no tree and runs no walk ("Reading files…"); the tree first mounts at `connected` and lists once, so a listing refused "helper RPC unavailable" never leaves an error that only Retry clears. `reconnecting` (the mux overlay) does not unmount it. A tab that waits for its host leaves the
panels on the project folder's location (it has no folder main serves yet); whether they should
show the waiting host's not-connected block instead is an open design question (docs/DESIGN.md
"Cross-host model: presences and the project folder"). An agent tab's body states its own link
and is not covered by the offline card. A waiting tab does not survive a restart.

## Agents on Any Host

Requirement: FR-22. An agent session runs on ONE host: the host of its project's folder, or any
other listed host the project is attached to (a presence there; see "Windows on Other Hosts" and
"One Status per Presence"). Which host is never a function of the project alone and never a value
the renderer chooses for an existing session: it is the host of main's own window record of that
agent id (`agent_cockpit_windows.host_id`, written by main when the session started). Everything a
call needs is then taken from the project's presence on THAT host: the helper, the consent scope,
the directory check and the listing.

```mermaid
flowchart LR
  R1["renderer: a call that names an agent<br/>(projectId, agentId)"] --> PR["ipc.ts paneRef:<br/>host = main's window record<br/>(a named host that differs is refused)"]
  R2["renderer: a call with no agent<br/>(start, consent check and record, list,<br/>status watch, choices, earlier sessions)<br/>may name hostId"] --> HO["ipc.ts hostOf:<br/>the project folder's host, or a host<br/>the project has a live presence on<br/>(any other is refused)"]
  PR --> M["BrokerAgentManager<br/>sessions keyed (hostId, agentId)"]
  HO --> M
  M --> C["agent/index.ts client(projectId, hostId):<br/>that presence's helper"]
  PR --> CS["consentScopeOf(projectId, hostId):<br/>this computer, or remote: + that host's address"]
  HO --> CS
  C --> HA["helper on the project folder's host"]
  C --> HB["helper on host-b"]
  M --> F["agentWindowFacts.on(hostId):<br/>agent-windows.json, by host"]
  F -->|"only entries on the project folder's host"| O["agent-pane-resume.json<br/>(older builds)"]
```

**Main: which host, and what is taken from it.**

- **The host of an agent** ([electron/main/agent/index.ts](../electron/main/agent/index.ts)
  `agentHostOf`, `agentAwayHost`): the window record's `host_id`, else the project folder's host.
  `registerAgentIpc` ([electron/main/agent/ipc.ts](../electron/main/agent/ipc.ts)) reads only the
  project and the agent id from a request that names an agent (`paneRef`) and pins the host main
  resolved for every later step of that call. A request that names a host anyway is only compared
  with main's answer: one that differs is refused `agent-host-not-available` before anything is
  read or changed.
- **A host a request names** (a call with no agent yet: `agent:start`, `agent:consent-check`,
  `agent:consent-record`, `agent:list`, `agent:status-watch`, the start choices, availability and
  the earlier-sessions list and actions; `hostOf` in `ipc.ts`): absent, or the project folder's
  host, is the call it always was (the same arguments, so nothing changes for a project with one
  host). Any other must be a host the project has a LIVE presence on
  (`namedHost` in [electron/main/ipc/index.ts](../electron/main/ipc/index.ts): a session under the
  scope id of that project and host); an unlisted host, or one not connected for this project, is
  refused `agent-host-not-available` with no helper asked, no consent read and nothing written.
  There is no ambient form: a start with no host is the project folder's host.
- **What a presence gives** (`agent/index.ts`): `client(projectId, hostId)` is that presence's
  helper (this computer's for a presence on this computer, the host's own over that presence's
  SSH connection otherwise); `consentScopeOf(projectId, hostId)` is this computer's scope or
  `remote:` plus THAT host's typed address, with directories resolved on that host;
  `isDirectory` and the restore listing use the same presence. A host with no live presence gets
  nothing (`requirePresence`): a call meant for host-b never falls back to this computer's helper,
  consent record or files.
- **Consent** is checked in main with the scope of the session's host at every site that already
  checked it: start, restart, resume, fork, restore, `/cd`, a dangerous permission mode, a Pi tool
  level, an agy level, the user's shell command, a rewind, and an agent window asked through
  `windows:create`. An approval of the same path on this computer, or on another host, does not
  count, and nothing spawns before it.
- **Single writer per host.** `BrokerAgentManager` keys a session by `(hostId, agentId)` and
  `liveHolder` asks the listing of the host the start names: a resume joins the live session of
  that host and never one another host runs under the same harness session id. Start choices
  (models, efforts) are the ones a session reported on that host in this run.
- **Two host records, one account.** Two host records can reach the same account on the same
  machine (one machine under a name and an address, `ssh localhost` beside this computer, two
  records that differ only in their `known_hosts` file or trust setting). Each presence's helper
  then lists the SAME brokers, and the helper keeps one attached client per broker: a second
  presence that attached one would take the view from the first. So a listed broker belongs to a
  presence only by main's record (`BrokerAgentManager.ownerOf`,
  [electron/main/agent/brokerManager.ts](../electron/main/agent/brokerManager.ts)):
  - its window record on THAT host names the project it belongs to there;
  - a broker whose agent id has its record on ANOTHER host (`WindowRegistry.elsewhere`, read after
    the tab memory was reconciled) is that other host's session and is not this presence's: it is
    not listed, not attached by the status feed, and not adopted by the restore pass, and no entry
    is written for it under this host;
  - a broker with no record at all (one an older build or an earlier run started) is known only by
    the project it stores, and counts only on that project's own folder's host, never on another
    presence.

  A resume asked through one record of a conversation a tab on the other record runs is refused
  ("open in a tab on another host that reaches the same account"), and a restore never starts a
  remembered session again while such a broker runs its conversation: one writer and one view,
  whichever record the request came through.
- **Session-hold gates.** The earlier-sessions list, archive and delete, and a rewind's holders
  ask the helper of the host the request is for (`brokerSessions`, `hostSessions`, `markCockpit`,
  `hostSessionAction`, `otherHolders` with the host), on top of the profile-wide memory
  (`agentHeldSessions`, which lists every host's entries). An unreachable helper fails closed as
  before.

**Main: state per presence.**

- **Teardown and restore follow the presence's own edges.** A presence's `disconnected` or
  `failed` edge, and its eviction, run `agentPresenceEnded(projectId, hostId)`: only the project's
  sessions on that host are detached (`detachProject` with a host filter; the brokers keep
  running), only that presence's restore pass is forgotten, and only those agents' needs leave the
  attention ledger (an eviction also closes those agents' OS notifications). The project folder's
  presence going down leaves the project's agents on other hosts attached, and the reverse. Which
  presence ended is what the caller says and an agent's host is what main's record says; neither
  is compared with the project's stored home, because a connection edit stores the new address
  before it closes the sessions (the agents of the home that was in force are the ones recorded on
  the old host). `SessionRestorer`
  ([electron/main/agent/restore.ts](../electron/main/agent/restore.ts)) keeps its passes, in-flight
  marks, connection counters and stop reasons per `(projectId, hostId)`, reads the tabs of that
  host's store, and starts a remembered session again only on THAT presence's `connected` edge,
  once per connection, under its own agent id, with that host's consent. One helper listing is
  shared per presence scope (`sharedListing.ts`).
- **Opening a project attaches its agents' hosts.** `nav:set` attaches, in the background, every
  host the project's recorded agent windows are on (besides the hosts of its recorded terminal
  windows), so their sessions are restored when that host connects. A host that is down is that
  host's status only. The project restored as active at app start gets the same attach from the
  restore itself, and one made active by `projects:activate` from that call (one shared
  derivation, `attachRecordedHosts`), so an agent tab on host-b is restored after an app restart
  with no switch and no Reconnect.

**Memory and what older builds see.**

- **By host.** `agentWindowFacts.on(hostId)`
  ([electron/main/agent/agentWindowFacts.ts](../electron/main/agent/agentWindowFacts.ts)) is the
  same store over the entries of one host of `agent-windows.json`; the address the entries and the
  record are written under is that presence's (`presenceOf`). No stored key changes form: the file
  is the version-2 shape it already was (host id, agent id, the project a field), and the window
  record is an ordinary row with that host's id and address.
- **Never mirrored off the project folder's host.** The older builds' `agent-pane-resume.json`
  lists a project's tabs with no host, and an older build starts what it lists on the project
  folder's host. An entry on another host is therefore never written there, and a moved entry is
  listed under its origin only while that origin's folder is on the entry's host.
- **An older build** opens such a profile, lists the agent under no project, starts nothing for it,
  and keeps its record. A build that reads the version-2 file keeps the entry under its host while
  rewriting the file (it reads a project's tabs under the project folder's host only). Verified per
  older build by the previous-build harness (TEST_PLAN.md "Agents on any host").
  One residual: when a host has exactly the same user, host name, port and identity file as the
  project folder's host but is a different host record (another `known_hosts` file or trust
  setting), a build's "same address, new host id" rule (`settle`) moves an entry of a session
  STARTED through that record to the project folder's host record, and its window record follows;
  both are the same account on the same machine, and the session is then the project folder's
  host's. A broker that is merely LISTED through both records is never written under the second
  one (see "Two host records, one account" above), so `settle` has no copy to move. Should a file
  hold the same agent id under both anyway, the entry already under the project folder's host is
  kept as it is (its placement, halt reason and tries) and the copy is dropped with a log line;
  it is never overwritten.
- **Entries left on an earlier host by a project address edit.** When a project's address was
  changed, the sessions remembered under its earlier host stay under that host ("stay on the host
  they ran on"). Since agents run on any host, such an entry is an agent of the project on another
  host like any other, as long as the Hosts list still lists that host: its window record is
  ensured there when the memory is opened, `nav:set` attaches that host when the project is
  opened, and its session is restored on that presence's connect under THAT host's approval of
  its directory (the approvals recorded for the earlier address still apply, since the scope is
  the same `remote:` address). Before agents ran on other hosts these entries were kept and never
  restored. A host the Hosts list no longer lists gets nothing: no record, no attach, no restore.

**No pane, no callback.** An agent on another host is a tab only. `MuxAgentPanes`
([electron/main/agent/muxPanes.ts](../electron/main/agent/muxPanes.ts)) places nothing for it
(`awayFacts`): no pane in any mux daemon, no split, no two-views; its facts live in that host's
store and a close stops the session and forgets the entry and the record there. The terminal
callback variables stay the project folder's host's: a session on this computer for a project
whose folder is elsewhere gets the app's scrubbed environment and no callback variables.

**Renderer.**

- **The dialog** ([src/renderer/agent/AgentLauncher.tsx](../src/renderer/agent/AgentLauncher.tsx),
  [src/renderer/folders/HostFolderControl.tsx](../src/renderer/folders/HostFolderControl.tsx)): the
  Host selector offers the project folder's host and every listed host, each with the state of the
  project's presence there. The folder check, the approval, the earlier-sessions list, the start
  choices and the start all name the chosen host. A tab menu's "New <harness> in…" (and "New
  terminal in…") opens the dialog on that tab's host and folder.
- **A tab on its host** ([src/renderer/agent/agentPresence.ts](../src/renderer/agent/agentPresence.ts)):
  a tab's host is main's record (`agentWindowsStore`), or the host a tab the renderer opened itself
  asked for until the record exists. It is read only to show the tab on its host and to apply THAT
  presence's status to it; no call of an existing agent sends it. The tab's body is the agent
  tab's own (`AgentPane`), never a terminal body.
- **Per-presence listing and teardown**
  ([src/renderer/agent/agentPresenceSync.ts](../src/renderer/agent/agentPresenceSync.ts)): on
  another presence's edge into `connected` (from `windows/scopeStatusStore.ts`) that host's sessions
  are listed and its attention feed starts; on `disconnected` or `failed` only that host's tabs,
  live views and statuses are forgotten. `panelDataSync`'s project edge does the same for the
  project folder's host and leaves the tabs on other hosts alone. A listing asked from a status
  edge is not awaited by anyone, so it never rejects.
- **A host that is down.** A recorded agent tab whose host is not connected keeps its slot and
  shows that host's offline card (the same card and Reconnect as a terminal tab there). A new agent
  asked for on a host that is not connected is accepted as a tab that WAITS
  ([src/renderer/agent/pendingAgent.ts](../src/renderer/agent/pendingAgent.ts)): the connect is
  asked for at once, nothing else is asked while the host is down, and when THAT presence connects
  (by any route) the folder is checked on that host, the approval is asked in the tab, and the
  session starts naming the host. A folder missing there, or a host no connect can reach (unknown),
  ends the tab with the reason. A waiting tab is memory only. The New agent dialog's "Open in
  terminal" on such a host opens the same waiting tab marked `view: 'terminal'`: after the same
  folder check and approval it asks main for the harness window there (`windows:create` with
  `harnessTerminal`, gated by `guardHarnessSpec` before anything is created) instead of
  `agent:start`, and the terminal tab takes the waiting tab's place. A project's presence on a host
  that holds no window, pin or agent window of it is attached by no project switch (see "Agents on
  Any Host": the recorded hosts only) and, when the project is not the shown one, is aged out by the
  idle reaper like any other remote session, so the dialog finds such a host not connected more
  often than one with windows; it is never refused for that.

**Inbox coverage and host labels go by the presence.** The attention inbox's coverage is read per
presence (`inboxCoverageOf`, `electron/main/agent/inboxCoverage.ts`): the project's agent tabs
are counted by the host main's window record names, and each host's presence is read from its
own status (the one presence model, no second truth), so a project whose folder's host is up but
whose agent tab is on a host that is down is listed as uncovered on THAT host (its entry carries
`hostId`, and its Connect is that presence's own Reconnect, not the project's). An inbox row's
host chip is the host main's record of the agent names (`InboxItem.host`), the project folder's
host only for an agent on it. A read that fails at a location is logged with the host of that
location (`locationLogScope`), never the project folder's.

**Limits.** The harness status row, the ended-session body and the two views of a session are
for the project folder's host. An agent on another host cannot be shown as a split. Closing a
recorded agent tab while its host is down asks main to close it, which needs that host. Panels do
not follow an agent tab's host through this section (see "Panels by Location").

**Regression check:** `npx vitest run electron/main/agent/agentsOnAnyHost.test.ts
electron/main/agent/presenceWiring.test.ts electron/main/agent/agentWindowFacts.presence.test.ts
electron/main/agent/ipc.test.ts electron/main/agent/restore.test.ts
electron/main/agent/muxPanes.test.ts src/renderer/agent/agentsOnAnotherHost.test.ts
src/renderer/agent/AgentLauncher.test.tsx src/renderer/workspace/offHomeWorkspace.test.tsx
src/renderer/workspace/offHomeStrip.test.tsx` and `npm run test:compat` (TEST_PLAN.md "Agents on
any host").

## Moving Windows Between Projects

Requirement: FR-23. Main side and the Cockpit mux daemon first, the renderer below. A window moves
into another project without changing the host it runs on. The target's folder may be on another
host than the window: an agent window then becomes one of the target's agents on the window's host
(its record and its tab memory entry change project and stay under that host; its session keeps running
where it is; see "Agents on Any Host"), and a Cockpit mux
terminal window becomes one of that project's windows
on another host (recorded below, "Windows on Other Hosts"), a harness TUI in one of its panes included. An agent shown as a split in a terminal window moves with the window; when the target's folder is on another host than the window, the split (a view that only the project folder's host's mux places) is destroyed first, the session keeps running, and the agent arrives as a tab of its own. A split that cannot be taken out refuses the move (`failed`) with nothing moved, and the source's next reconcile places the view again.
A name-only target is located at the window's host by the move, BEFORE the host moves anything; if the move is then refused the target is made
name-only again (`demoteToHomelessProjectOn`). Every reply is typed (`WindowMoveResult` in
`src/shared/windows.ts`); a refusal changes nothing.

```mermaid
flowchart LR
  R[renderer: windows:move] --> M[main: moveWindow.ts]
  M -->|agent| A[record + tab memory + view]
  M -->|mux terminal| D[daemon: window.move]
  D --> T[target record by pane key]
  A --> P[next reconcile: old agent pane destroyed, target places its own]
```

- **Agent window** (`moveAgent`): the window record moves (`WindowRegistry.move`), then the tab memory
  entry (`agentWindowFacts.moveTab`; the record is put back if that throws OR finds no entry, so a record
  never moves without its memory; a failed save leaves the memory as it was, in its order), then the view held under
  the old project is dropped (`BrokerAgentManager.moveView`: its status entry ends; this run's own
  sessions name the new project). Nothing is written on a host: the broker keeps running and keeps the
  project it stores, which becomes the entry's ORIGIN (`originProjectId`, an extra field older version-2
  builds keep). The older builds' `agent-pane-resume.json` keeps listing a moved tab under its origin
  with its current facts (an older build attaches only to a broker of the section's project); facts an
  older build learns there come in through that section. Its local mux agent pane, if any, is the old
  project's view: the next reconcile there destroys it and never reports it (`MuxPanesDeps.movedAway`,
  the record says another project), and the target's reconcile places its own. A target that already
  holds `MAX_AGENTS_PER_PROJECT` tabs refuses (the cap would drop one).
- **Cockpit mux terminal window** (`moveTerminal`): the window is found by the pane key the renderer names (the window id is only a hint) in a fresh topology of the
  scope, then the host's daemon moves it (`window.move {window_id, target_project_id, private_keys}`,
  one SQLite transaction: window and panes repointed, the emptied source session deleted after the
  repoint, the target made active; no schema change, no protocol bump). The destination is the target's
  workspace session (one holding a pane whose key is not private): its active one when that qualifies,
  else the lowest id (ids compare by number: `session-9` before `session-10`). A target with none gets a
  session that takes an id ALREADY carried, never a newly allocated one: a window that is its whole
  session moves with that session (the session row changes project and keeps its id, and the window
  keeps its layout, active pane and zoom), and a window split off a session takes its lowest pane's
  runtime id. A window moved INTO an existing session, whose own root pane then closes, leaves that
  session's logical id above every runtime id. Recovery and this build's live handoff reseed identifiers
  from logical ids, so they never hand it out again. A daemon built before that reseed would (it reseeds
  from runtime ids only): the next `session.create` of any project would get the id, the catalog row
  would be re-stamped to that project and the original project would lose the session. So
  `PrepareHandoff` sends manifest version 7 (`handoffLogicalIDManifestVersion`, agent panes allowed) when
  any pane's logical id is above every runtime session and pane id, and version 5 or 6 otherwise (an
  older binary still adopts those). Every older binary rejects version 7, and the handoff fails closed
  exactly as a version-6 manifest (agent panes) does in a daemon older than agent panes: the child NACKs
  before the running daemon releases anything, `mux.upgrade` answers "mux handoff rejected: unsupported
  mux handoff manifest version 7", and the running daemon restores its own source-hash marker and keeps
  serving. The older app's connect then fails with that error (local: `LocalMuxLauncher`'s live upgrade
  throws; remote: `MuxLaunchError('upgrade', 'remote Cockpit mux rejected live handoff')`) and tries again
  on its next connect; this build and newer ones are unaffected. The state ends when the session closes
  or a pane with a higher id is created on the daemon. Preventing the state instead would mean renaming
  a logical id clients and the catalog already hold, or refusing an ordinary tab close. The
  Run panel's tty (key `run`, its own one-pane session, sent as `private_keys`) never moves and its
  session is never the destination (`run-window`; main refuses it first, and never lists it for a
  delete). The daemon refuses a window holding a logical session's root pane while that session keeps
  other windows (`first-tab`), every tab of the host's first terminal session (logical `session-1`,
  which backs the recovery record older versions read) and that recovered record (`legacy-primary`), a
  window whose session has only exited panes (`exited`), a target whose workspace sessions have all
  exited (`target-exited`; their catalog rows are reaped), and an older daemon answers "unknown mux
  operation" (`MuxMoveUnsupportedError` → `mux-update-required`: reconnect the project to update it). The daemon re-stamps the moved panes' attach owner (clears the client in
  `Operations` and the server's owner table for owners the source project stamped), so the target's
  first attach does not steal and close the source's whole connection (one local connection per
  project). The old project's `RemoteMuxTerminalManager` lets the moved panes go without an exit and
  never creates a shell under a moved key again (`movedAway`), attaching it again only when its own
  inventory lists it (moved back). An agent split inside the moved window moves with it (its own route).
- **Attribution.** A moved shell keeps the callback socket of the project it started in. The target
  records the window by its first terminal pane's key (`TerminalRecorder.movedIn`; at the target's home a
  record that is never offered as a tab, on another host the target's off-home window record and tab; it
  leaves when the window is closed or moved again), and the callback broker
  sends a `cockpit open` from a mux pane whose record is in another project on the same home host to
  that project (`CallbackBroker.setMuxPaneOwner`), classified against its root and only while it is
  connected. The arrival project's rate limit and status still gate the request.
- **Projects as names** (`projectLifecycle.ts`). `projects:create {label}` makes a name-only project
  (`agent_cockpit_project_meta.homeless`; never in `projects:list`, read with `projects:list-name-only`)
  that its first window locates (`promoteHomelessProjectOn`, same id): one moved into it, or one
  `windows:create` opens for it (see "Windows on Other Hosts"). `projects:rename {projectId, label}`
  changes only the name of a listed or name-only project (one line, 1 to 200 characters, trimmed; an
  unknown project is `unknown-project`); it never touches the connection and closes no session (as a
  `projects:update` whose connection is unchanged). A remote
  project's name is never rewritten at launch: the launch-time relabel (`relabelRemoteProjectsOn`)
  changes only the labels older builds wrote (`host:base`, `user@host:base`, the same with the whole
  remote path, or the bare remote path), so a rename survives restarts of this build and newer (an older build's launch relabel on a shared profile rewrites renamed remote labels). `projects:delete
  {projectId, disposition}` takes an explicit disposition: `move` (every window moves first, terminal
  windows before agents; a window refused `first-tab` is tried again once its siblings moved, so a
  project with several tabs empties in one delete; a window that cannot move keeps the project and is
  listed in `remaining`, with the count that did move), `close` (each closes as its tab does; one that
  refuses, or whose host is not connected, keeps the project) or `keep` (the home mux windows are
  recorded, all or nothing in one transaction (`TerminalRecorder.keptAtHome`), then the project is
  removed as `projects:remove` does; records and sessions stay; a window that cannot be recorded, or a
  project with no home location, refuses the delete and removes nothing, unlike a move's record, whose
  failure is only logged because the move is done). The Run
  panel's terminal is no window here: it is left to the project's removal. A name-only project is
  deleted directly, unless a window record names it. `projects:merge {from, into}` is delete with
  `move`. Deletes, merges and moves run one at a time (`moveIpc.ts`, one queue).
- **Orphans.** A record whose project is gone (`orphanWindowsOn`) is listed by
  `windows:list-orphans` with a `notice` flag that stays until each is acknowledged
  (`windows:acknowledge-orphans`, kept in `agent_cockpit_model_meta['windows.orphans-acknowledged']`;
  input that is not a list of ids is a typed `invalid`). An orphan agent window moves with
  `windows:move` naming its former project; `windows:forget-orphan` deletes only an orphan's record and
  touches nothing on a host. An agent orphan's tab memory entry goes first (both files: the new one and
  its origin in the older builds' one), so its harness session no longer counts as held; when the
  memory cannot be changed the record is kept and the reply says so (`memory-failed`, apart from
  `not-found`).

**Limits.** An orphan TERMINAL window can only be forgotten (moving or closing it needs a mux view of a
project with no session); its shell keeps running on the host. A moved window's shells lose `cockpit
open` once the project they started in is deleted or disconnected (its socket is gone). A tab
restarted after a move starts
a broker that stores the target, so an older build lists it under the origin with a session it cannot
attach to; an older build that already writes the version-2 tab memory mirrors a moved entry under its current project.
Tabs of the host's first terminal session (logical `session-1`: the first project that opened a
terminal on that daemon) never move (`legacy-primary`). While a moved-into session's logical id is
above every pane id, an OLDER app build sharing the daemon cannot connect to the Cockpit mux on that
host or home (its live upgrade is refused, see above); this build keeps working. After a daemon death
and recovery a respawned pane's runtime id is `recovered-pane-<n>`, so a window split off its session
into a project with none takes that text as its logical session id; it carries no number, so it is
never allocated again (cosmetic only). A name-only target is located before the host moves the window
and made name-only again when the host refuses: in between, another read of the project list sees it
located, and the demote does not happen (warned, and the renderer told) if a window record names the
project by then or its row changed.

### Renderer side

The renderer only names the window, says what will happen, asks main and shows its answer
(`src/renderer/windows/`). Rules, each pinned by a test that fails when the rule is removed:

- **Which tab is which window** (`windowMove.ts::moveAvailability`): an agent tab names its agent id; a
  home mux tab names its scope (the project id), its window's first terminal pane key and the window id
  as a hint; an off-home tab names its record's scope and `backendRef`. A tab whose host is not
  connected, or whose window its host does not list yet, is offered disabled with the reason.
- **Targets** (`moveTargets`): every other project, in tab order, then the name-only ones, each
  enabled: any project takes any window, a terminal or an agent, wherever the project's folder is (the
  window stays on its own host; into a project whose folder is elsewhere it becomes that project's
  window on this host, so for a terminal window `movedTabId` names none). Main decides everything else,
  and its refusal is shown as it is. A name-only project takes
  any window. "New project…" in the dialog creates the project once: from then on that project is the
  chosen target (the dialog says it was created), so a retry after a refusal moves into it and never
  creates another; a failed create keeps the typed name and says why.
- **Refusals.** Each of main's reasons is shown with its sentence (the renderer's own sentence for
  `run-window`, `exited` and `target-exited` only if main's is blank, `refusalSentence`);
  `mux-update-required` offers "Reconnect to update" (the Hosts dialog for a window on another host),
  `host-not-connected` "Reconnect", `exited` "Refresh tabs" (reads the window's scope topology and the
  project's window records again, so the strip shows it ended), `target-exited` "Choose another project"
  (the dialog stays open with that project disabled with the reason until it is opened again; after a
  drop the action opens the dialog for the tab); `run-window` offers nothing. A refusal that belongs to
  the window (`first-tab`, `legacy-primary`, `mux-update-required`, `run-window`, `exited`)
  is remembered in memory per tab, so the menu item is then disabled with main's reason, until the
  scope's topology snapshot or connection status object is replaced; a target's
  (`target-exited`) never is.
- **One update after a move** (`applyMoveResult`): the topologies of every scope in `result.scopes` and
  both projects' agent and terminal records are read first, then committed in one synchronous batch, so
  no render shows the window in both strips or in neither; a moved agent's tab leaves the source strip in
  the same batch, and the tab's user name follows it to its new tab id. When the moved tab was the shown
  one, its neighbour is shown; it takes the keyboard only when nothing else holds it (focus on the page,
  in the workspace, or in the Move to project dialog) and `mayTakeFocusAutomatically()` allows it, since
  a remote move can take seconds and the user may have gone to the All projects area or another panel.
- **Drag** (`windowDrag.ts`): a strip tab dragged onto another project's tab moves its window (the
  workspace that shows the tab registers the mover); every outcome is a toast with its follow-up, never a
  silent failure (a tab gone meanwhile: "That tab is no longer there"); a drop on the tab's own project
  does nothing; without a window drag a drop on a project tab stays a reorder. The drag ends on any drop
  or dragend in the page, and when the dragged tab leaves its strip or the strip unmounts (its own
  dragend never comes), so project tabs never stay offered as targets. The keyboard path is the tab
  menu's "Move to project…".
- **Projects as names** (`shell/ProjectLifecycleDialogs.tsx`, `shell/ProjectFolderDialog.tsx`,
  `windows/projectsAsNames.ts`): New project (a name and a folder; see "Projects as Names in the UI"),
  Rename (a double-click or F2 on a project tab, or Rename… in Manage projects; main's refusal
  shows under the field), Choose folder… for a name-only project in Manage projects (the same folder
  dialog; once main placed it, the project list is read again, Manage closes and the project is shown
  with the terminal main created), Delete with a disposition the user must pick (none is preselected; the safe button has the
  focus; a name-only project sends `keep`, which main ignores; "Close windows and delete" waits until the
  windows have been counted, and after a failed count until Retry counted them), Merge. `windows-remain` keeps the dialog
  open, says how many windows had moved or closed before it stopped (`moved`/`closed`; they stay where
  they went, and the lists are read again) and how many remain, and lists each window that stayed with
  its reason, told apart ("Terminal window 2 of 3 (web)": its position among the remaining windows of
  its kind, and its name when the shown strip or the agent tab knows it). Name-only projects have no project tab; Manage
  projects lists them apart and they are move targets. Both lists are read again on `evt:projects-changed`,
  the orphans also on `evt:windows-changed`.
- **Orphans** (`windows/Orphans.tsx`): a notice under the top bar while main's `notice` flag is set
  (Dismiss and Review… acknowledge exactly the windows listed; an acknowledgement main refuses
  (`invalid`, nothing stored) or a failed call is told in a toast and the notice comes back with main's
  flag; the open list asks once per open for the same windows), and a list where an agent orphan moves
  through `windows:move` naming its former project and any orphan is forgotten after an inline confirm
  (`memory-failed`: the row stays and says that its agent tab memory could not be changed, so its
  session still counts as in use).
- **Go to** (⇧⌘P, `src/renderer/goto/`): windows of every project (a mounted strip's tabs as shown, else
  the saved strip order with the names the app keeps; pending tabs skipped), then projects; every typed
  word must match. A window jump goes through `requestUnifiedSelect` (the strip's own select-and-focus)
  and skips the dialog's focus return; a project jump runs after the focus return, so the switch's
  automatic restore (`mayTakeFocusAutomatically`) leaves the keyboard in the All projects area when it was
  there. The chord is ignored in a text field and behind a modal dialog. A jump to a window the shown
  strip no longer lists, or one held for another project's strip that never lists it within 10 s, is
  told in a toast ("That tab is gone"). The rows sit in two named groups (Windows, Projects).

Nothing here is persisted: the remembered refusals, the drag and the Go to state are in memory, and no
scope id reaches the DOM or a stored key.

**Regression check:** `npx vitest run src/renderer/windows
src/renderer/goto src/renderer/shell/manageProjectAgents.test.tsx` (31 rules mutation-checked, each
failing a test).

## Projects as Names in the UI

Requirement: FR-23 (and NFR-8 for the hand-off rule). Renderer only: nothing in main, the helper,
the store or the shared contract changed for it, and no stored value changes form.

**Words.** In the UI a project's stored connection is its **project folder** (a host and a folder
on it: where a new tab opens when nothing else decides) and a host is named by its name. The code
keeps its own term for the same thing: `home` (`ProjectInfo.home`, `homeOfProject`, the home
session, `releaseHome`), `homeless` for a project with a name and no stored connection yet, and
the stored panel mode `pinned-home`. Where this document says "home" it means that code term;
"off-home" means a window on a host other than the project folder's. No user-visible string uses
those words: [wording.static.test.ts](../src/renderer/wording.static.test.ts) parses every non-test
renderer source and fails on a string literal, template or JSX text that says "home host", a
project's "home", "at home", "homed", "off-home", "other host", "another host" or "default place"
(`BANNED`), with the two exempted sentences listed by file (`ALLOWED`).

**A new project** ([ProjectFolderDialog.tsx](../src/renderer/shell/ProjectFolderDialog.tsx)). The
dialog holds a name and the shared Host and Folder control. It asks main for two existing things,
in order, and decides nothing itself:

```mermaid
sequenceDiagram
  participant D as New project dialog
  participant M as main
  participant H as host
  D->>M: folders:list (the check)
  M-->>D: listed, missing, or cannot ask now
  D->>M: projects:create {label}
  M-->>D: project id (name only)
  D->>M: windows:create {projectId, hostId, terminal, directory}
  M->>M: place the project at host and folder
  M->>H: connect, check folder, create terminal
  alt created
    M-->>D: ok
    D->>M: projects:list, nav:set
  else refused
    M->>M: make the project name-only again
    M-->>D: reason
    opt dialog closed
      D->>M: projects:delete {keep}
    end
  end
```

- The renderer names a host id and a folder, never an address: main places the project from its own
  record of the host (`windows:create` on a name-only project, "Windows on Other Hosts", "Main").
- **One project per opening.** The project a refused attempt left is kept in the dialog: a retry
  asks for the tab again in that project (renamed with `projects:rename` when the name was edited),
  never a second `projects:create`. Closing the dialog without a placed project deletes it
  (`projects:delete` with `keep`, which a name-only project ignores); a delete that fails is said in
  a toast naming the project and where it is listed. A dialog unmounted without closing leaves the
  project listed under "No windows yet".
- **The check before Create.** `useFolderCheck` with no project
  ([HostFolderControl.tsx](../src/renderer/folders/HostFolderControl.tsx)) asks `folders:list` for
  the typed folder, because `folders:check` names an existing project: a folder that lists is `ok`
  (no git branch is read), a missing or unreadable one refuses with main's sentence, and a host that
  cannot be asked now (not connected, an older helper, a timeout) defers to the create, which
  connects the host and checks the folder in main. An unknown host refuses.
- With `project` set (Choose folder… on a project with a name and no tab) the dialog has no name
  field, creates and deletes no project, and only asks for that project's first terminal.
- "New project from folder…" is `addLocalProject` unchanged (the system folder dialog, then
  `projects:add` and activate).

**The folders a project uses** ([ProjectFolders.tsx](../src/renderer/shell/ProjectFolders.tsx),
under each Manage projects row). `foldersOfProject` is a pure function of four inputs: the project
folder (`homeOfProject`), `windows:list` (agent windows on every host), `windows:list-terminals`
(terminal windows on hosts other than the project folder's) and `windows:terminal-folders` (the
folder of each terminal pane on the project folder's host). It groups by host, the project folder's
host first with the project folder first, lists a folder once per host with its counts, and skips a
record that names no host or folder. The three reads are of main's stored records and connect
nothing; they run when the list mounts and again on `evt:windows-changed` for that project. An
answer is shown only for the project it was read for, and a read that fails keeps the rest with a
note. Only the project folder has an action: Change…, the existing `projects:update` (for a project
on a host over SSH the connection dialog in edit mode; for one on this computer
`EditLocalProjectFolderDialog`, a Folder control whose Save needs a changed folder that main's
`folders:check` found). Main's rules are unchanged: the connection keeps its kind, and a changed
connection closes the project's session and its attachments.

**Hand-offs by host** ([TerminalWorkspace.tsx](../src/renderer/workspace/TerminalWorkspace.tsx)
`handoffHostImpl`, [terminalInput.ts](../src/renderer/workspace/terminalInput.ts)). A command is
typed only into a terminal on the host it comes from; the rule compares hosts and never asks which
host the project folder is on.

- The source of a hand-off is the agent whose card offered it (`HandoffSource`). Its host is its
  strip tab's (`StripTab.host`, else the project folder's host for a tab that carries none), else
  the host of main's window record of the agent (`agentWindowsStore.facts`), else unknown. Unknown
  lists nothing and types nothing; the project folder's host is never assumed for a named agent.
- `terminalTabs(source)` lists the terminal tabs on that host that are usable now: not waiting,
  and for a tab on another host its record's scope known and its presence not offline.
  `terminalHostNote(source)` gives the chooser its sentence when other terminal tabs exist.
- `typeInTerminal` reads the source's host before anything is awaited and compares the chosen
  tab's host with it at the moment of sending. `'new'` for an agent on a host other than the
  project folder's goes through the one create path (`createTerminalAt` → `windows:create` on that
  host, in the agent's folder; no known folder creates nothing), then waits for the tab to be
  listed with its record.
- A tab on another host is addressed by its window record: `typeAtPrompt` takes `{scopeId,
  paneKey}` (`AwayTerminal`), finds the window in that scope's topology slice by the pane key, reads
  broadcast from `mux-sessions:list {presences: true}` taking only the row with that `scopeId` and
  the active pane's key, and pastes through the renderer registered under that scope. A listing that
  fails, no such row (main lists nothing for a presence it cannot read), broadcast on, an agent
  pane or a window that is gone refuses, as on the project folder's host. A host-backend tab with no
  record is refused before anything is read.

Nothing here is persisted.

**Regression check:** `npx vitest run src/renderer/shell/projectFolderDialog.test.tsx
src/renderer/shell/projectFolders.test.tsx src/renderer/shell/manageProjectAgents.test.tsx
src/renderer/shell/remoteAddDialog.test.tsx src/renderer/workspace/offHomeWorkspace.test.tsx
src/renderer/workspace/terminalInput.test.ts src/renderer/workspace/handoffChoosers.test.tsx
src/renderer/wording.static.test.ts` (38 rule mutations, each failing a test) and
`npm run test:e2e:projects` (the built app: a new project with a name and a folder, and one cancelled
after a refused first tab). Not covered: see
[docs/TEST_PLAN.md](TEST_PLAN.md) "Known Verification Gaps: Projects as Names in the UI".

## Worktree-Aware Reads & Shared Selection (invariant)

Git-worktree awareness spans two layers that must both hold, or opening a file in a
linked worktree fails ("File not found") or shows the main tree's content.

### Shared selection — one authoritative owner

Per-project `(worktrees, activeWorktree)` has exactly **one** owner:
[`src/renderer/worktree/worktreeStore.ts`](../src/renderer/worktree/worktreeStore.ts)
(`useWorktreeStore` / `useActiveWorktree`), mirroring the "one authoritative owner"
pattern used for connection state. **Both** the Changes panel and the Explorer are
pure consumers — neither owns the other's worktree state:

- **Keyed by location, not by project.** `worktreeStore`, `changesStore`,
  `beadsStore` and the Explorer's tree state hold one slice per LOCATION key
  (`byLocation[locationKey]`); a panel selects the slice of the location the active
  project's panels show (`useActiveKey()`, "Panels by Location" below), so two projects
  at one directory share one selection and one set of data. Per-project UI memory (the
  remembered Changes selection, the Workgraph view and focus) stays per project
  (`memoryProjectOf(key)`).
- `ChangesPanel` and `followCwd` read/write the selection through `worktreeStore`
  (with "Follow terminal cwd" on, so does showing an agent tab: `TerminalWorkspace`
  selects the LISTED worktree of the shown location that contains the agent's
  directory, and nothing when none does);
  `changesStore` no longer holds `worktrees`/`activeWorktree` and its `refresh()`
  reads the active worktree from `worktreeStore`.
- `ExplorerPanel` reads `useActiveWorktree()`, lists/opens from that worktree, and
  remounts its tree (key includes the worktree) on a switch.
- The **Workgraph** follows the same selection. Every beads call (`detectBeads`,
  `getTaskGraph`, `getTask`, and the `br` writes/comment reads) takes an optional
  absolute `base` directory: absent = the project root, otherwise that directory's
  `.beads` is read and `br` runs there, locally (the base must be an existing
  directory; it is resolved to its real path) and remotely (an absolute POSIX path
  through the helper's `stat`/`readFile`/`beadsExec`, which accept any absolute
  path, so no helper change was needed). `beadsStore` passes `selectionBase()`
  (`worktreeStore`: `null`, the location's root, for the DEFAULT selection, which at a
  home is git's first worktree and away is the location's root, and for a chosen
  selection that is the root; otherwise the worktree the user chose, so an ordinary
  connect never reads as a change of directory, also when git spells the root
  differently or the home is a linked worktree whose list starts with the main worktree),
  records the base its graph was read from, and drops the graph the moment the base
  changes — it never shows one directory's tasks for another.
- **A location away from a home selects its own directory.** The ad-hoc selection
  (an agent's directory outside every listed worktree, the `adhoc` field) is gone: an
  agent window's directory is now a LOCATION the panels follow to. At a location that
  is no project's home, the default selection is the location's root, kept when the
  worktree list fails (a folder that is not a git repository still lists files and
  shows Changes' "Not a git repository" state); an unlisted selection is listed last
  in the pickers (`unlistedSelectionOf`) so the select's value is always an option.
  At a home the default stays the first listed worktree.
- **Orchestration is centralized in `panelDataSync`**, not in a panel or a store
  action: it loads/clears/evicts `worktreeStore` off per-session connection status,
  and subscribes to `activeWorktree` transitions to trigger `changesStore.refresh`
  and, when the Workgraph shows another directory, `beadsStore.load`. A `.beads`
  watch event reloads the Workgraph only when it concerns the shown directory: one
  tagged with a `worktreePath` must equal the selection; an untagged one (the
  project-root watch) counts while the root or a directory inside it is shown.
  A same-worktree refresh keeps last-good (no flicker); a switch is detected via
  `changeset.worktree !== activeWorktree` (the provider stamps `changeset.worktree`),
  which clears stale files first. Do not reintroduce a per-panel worktree or route
  cross-store orchestration through a component.

### Worktree-parametrized read surface

The read surface is uniformly parametrized by worktree, base =
`worktreePath || projectRoot`, across **both** transports:

- `FileReadOptions.worktreePath?` and `WorkspaceProvider.listDir(dirPath, worktreePath?)`
  ([`src/shared/providers/types.ts`](../src/shared/providers/types.ts)) — threaded through
  `api`, the IPC handlers, and the preload bridge. Additive/optional: an absent
  worktree behaves exactly as before, so a version-skewed helper/renderer degrades to
  root-relative reads instead of erroring.
- **Local**: `localReadFile`/`localListDir` resolve against `worktreePath || rootPath`;
  `getDiffBundle` reads **both** content sides from the worktree `cwd` (previously the
  local path read them from the fixed root — a local/remote asymmetry now erased).
- **Remote**: `RemoteProvider.readFile`/`listDir` forward `worktreePath`; the Go helper
  (`remote-helper/commands.go`) resolves relative targets against it, falling back to
  `remotePath`. Ref reads run in `cwd: base` so a linked worktree on another branch
  reads that branch's HEAD.
- **Renderer call-sites** pass the selection's `worktreePath`: `ContentViewer`
  (rendered), `RawFile`, `ImageCompare`, and `ExplorerPanel` (`listDir` + file-open
  selection). Link resolution (`openLinkTarget`/`resolvePath`) is **not yet**
  worktree-aware — a tracked follow-up.

### Worktree dropdown labels (shared builder)

The worktree picker shown by both panels is built by one shared function,
[`worktreeSelectOptions`](../src/renderer/worktree/worktreeOptions.ts): each entry is
`"<workspace> - <branch>"` (workspace = the worktree directory basename; detached
worktrees show a short HEAD), value = the worktree path. `git worktree list
--porcelain` emits the main worktree first, so index 0 is the **primary** workspace:
it is pinned at the top and the rest are sorted by workspace name. Both `ExplorerPanel`
and `ChangesPanel` consume it — do not reintroduce a per-panel `w.branch ?? w.path`
label map.

### Explorer root browsing (Explorer-local override)

The Explorer's dropdown carries one extra, **Explorer-only** entry — `Root (/)` — that
lists the filesystem root so files outside the project can be browsed. This is held in
`explorerStore.rootBrowse` (per project), **not** the shared `activeWorktree`, so it is
NOT a second worktree truth: selecting root never moves the Changes panel, and returning
to the project is just picking a workspace from the same dropdown. When root browsing,
the Explorer reads with base `'/'` (the same worktree-parametrized `listDir` path — no new
read surface) and opens files as absolute `external-file` selections (no git diff). The
Changes panel does **not** offer root. Do not route root browsing through
`worktreeStore.setWorktree` or add root to Changes.

### Regression Check

Add a linked worktree on a branch that adds a file absent from the primary worktree;
select it in Changes. The Explorer must list that worktree and follow the shared
selection, and opening the branch-only file must show its content (no "File not
found") with diff-highlight content matching the worktree — on **both** local and
remote projects. Selecting the primary worktree (or none) must behave exactly as
before (project-root reads). Covered by the linked-worktree case in
`electron/main/providers/local/local.test.ts`, the `remote-helper` `*WorktreePath`
Go tests, and `worktreeStore.test.ts`.

### Active-external-worktree watch (lazy, at most one)

The worktree-parametrized read surface above makes a sibling/external linked
worktree's files READABLE. Observing EDITS to those files — so the Content
panel's cache and the Changes panel refresh on an external change, the same
way they already do for the primary worktree — needs filesystem watch
coverage, which the primary watch (rootPath/remotePath-scoped) structurally
cannot provide: it can never see outside its own subtree.

**Problem.** A file in a worktree NESTED under the project
root is covered (the primary watch sees it; `FoldingView`'s cache converts
its path to root-relative), but a
SIBLING/EXTERNAL worktree (the common `git worktree add ../foo` shape) was
not observable by the primary watch. `toWatchTarget` in
[`src/renderer/content/FoldingView.tsx`](../src/renderer/content/FoldingView.tsx)
recognizes this case; without the extra watch below nothing could match it.

**Design decision — lazy, at most one, follows the SELECTION not the LIST.**
Rejected: an eager watch per known worktree (unbounded N × recursive
watchers, especially costly for a large/`node_modules`-heavy checkout).
Chosen: a per-location, at-most-ONE extra watch
subscription, established ONLY while the selected worktree is
EXTERNAL (neither the root nor nested under it — a nested worktree is
already covered by the primary watch, so a second subscription there would
be redundant). A worktree's extra watch follows the active SELECTION, not
the worktree LIST — the same "liveness is lazy" principle this app already
applies to sessions themselves.

```mermaid
flowchart LR
  WS["worktreeStore<br/>activeWorktree selection"]
  PDS["panelDataSync<br/>(renderer)"]
  IPC["watch:set-active-worktree"]
  SM["SessionManager.setActiveWorktree<br/>(main)"]
  EXT{"external to<br/>project root?"}
  SUB["provider.subscribeWorktreeWatch(worktreePath)"]
  NONE["no extra subscription"]
  WS -->|"transition"| PDS -->|"projects the selection"| IPC --> SM --> EXT
  EXT -->|yes| SUB
  EXT -->|"no (root / nested)"| NONE
```

**Renderer is the single driver; main keeps no second truth.** Main has no
other way to learn which worktree the renderer's `worktreeStore` currently
considers active. `panelDataSync`'s existing `activeWorktree` transition
observer (the same one that already triggers `changesStore.refresh`) also
calls `agentCockpit.watch.setActiveWorktree(projectId, activeWorktree)` on
every transition, including to `null` (project switch / worktree-clear) —
one owning site for "detect a worktree-selection transition," not a second,
parallel diffing effect. `SessionManager.setActiveWorktree` (main,
[`electron/main/providers/sessionManager.ts`](../electron/main/providers/sessionManager.ts))
applies the selection to the project's held home LOCATION, and
`LocationManager.setActiveWorktree`
([`electron/main/locations/locationManager.ts`](../electron/main/locations/locationManager.ts))
normalizes both the candidate path and the location root, classifies external
vs. root vs. nested, and reconciles (at most one extra watch per location):
a same-target call is a no-op; otherwise it stops any existing extra
subscription and, iff the new target is external AND the location is live AND not
too broad to watch (never `/`, the user's home for a local session, or a directory
that contains the project root — a selection can be any agent directory; the one
definition is `isTooBroadDirectory` in
[`src/shared/paths/directoryFloor.ts`](../src/shared/paths/directoryFloor.ts)), establishes
a new one. It keeps no independent "desired worktree" cache
beyond that reconciliation bookkeeping — the renderer's selection is the
only source of truth for the target, mirrored by an in-flight call-sequence
guard (per location) so a superseded call never clobbers a newer one.

**Mechanism (both transports, zero Go changes).**
`WorkspaceProvider.subscribeWorktreeWatch(worktreePath, handler)`
([`src/shared/providers/types.ts`](../src/shared/providers/types.ts)) is
working-tree-only — no `.git`/`.beads` signal watchers, since a linked
worktree's own `.git` is a pointer FILE (`gitdir: ...`), not a directory, so
those signal paths never exist under it to watch in the first place. Local
(`LocalWatchManager.subscribeWorktree`,
[`electron/main/providers/local/watch.ts`](../electron/main/providers/local/watch.ts))
shares the SAME `createBase` scaffolding the primary watch uses (own
`excludedSegments`, own `createGitignoreFilter(worktreePath)` — the
WORKTREE's own `.gitignore`, not the project root's), just rooted
differently and without the primary's dedicated git/beads signal watchers.
Remote (`RemoteProvider.subscribeWorktreeWatch`) reuses the SAME
`watch.subscribe` RPC with a fresh `token`/`cwd` — the Go helper
([`remote-helper/watch.go`](../remote-helper/watch.go)) already keys
subscriptions by token with an arbitrary per-subscription `Cwd`, so a second,
independently-rooted subscription needed no helper changes.

**Event tagging and consumption.** `WatchPushEvent`/`HubWatchEvent` gain an
optional `worktreePath` (see Layers 2/4 above): present only for a batch
from this extra subscription, absent for the primary watch's events. Two
consumers key off the tag:

- **`diffCache`** (`electron/main/providers/diffCache.ts`) — `onWatch(projectId,
paths, worktreePath?)`: a tagged batch drops only entries whose OWN stored
  `worktreePath` equals the tag AND whose path is in the changed set; an
  untagged batch keeps its pre-existing behavior (path-only match, or a
  project-wide clear on a git-state signal) unchanged.
- **`FoldingView`**'s read cache
  (`src/renderer/content/FoldingView.tsx`) — each entry's `watchTarget` is a
  discriminated `{kind:'root'; rel}` (primary/nested worktree, matched by an
  UNTAGGED event) or `{kind:'worktree'; worktreePath; rel}` (external
  worktree, matched ONLY by a TAGGED event for that exact worktree).
  `changesStore.refresh` (via `panelDataSync`'s existing `working-tree`
  handler) needs no gating at all: it already refreshes unconditionally on
  any working-tree event, and always re-reads whichever worktree is
  CURRENTLY active, so a stale-tagged event costs at most one harmless extra
  refresh.

**Unwatched-interval staleness guard.** The extra watch covers ONLY the
currently-active external worktree — the moment the selection moves away,
its subscription is torn down, so an edit made during that unwatched
interval would never arrive as an event. `FoldingView` subscribes
(module-level, alongside its hub subscription) to `useWorktreeStore`
transitions and, on a transition AWAY from a worktree path, evicts every
`kind:'worktree'` cache entry for that path — so reopening the same worktree
later forces a real re-read rather than silently trusting a possibly-stale
cached entry.

**Symmetric lifecycle.** The extra subscription belongs to the location
exactly like the primary one: the location's last holder leaving ends BOTH in
one place, and `SessionManager` releases its hold on every teardown edge
(status → disconnected/failed, eviction, `closeAll`) through one
`releaseHome` — no second, independently-called teardown path.

**Scope boundary (explicit).**

- Covered: the ACTIVE external worktree, on both transports — Changes
  refresh, FoldingView cache invalidation, and `diffCache` sibling
  invalidation, with symmetric session lifecycle.
- Deferred by design, not a bug: every OTHER known-but-not-active worktree
  stays unwatched. This is handled by the switch-away eviction guard above,
  not by adding more watchers; do not reintroduce an eager per-known-worktree
  watch fan-out.
- Known gap, not fixed here: `diffCache`'s NESTED-worktree path-shape mismatch
  (an untagged event's path is project-root-relative while a nested worktree's
  own cached entry stores a worktree-relative path, so they can fail to match),
  documented in `diffCache.ts`'s `onWatch` doc comment.
- Link resolution (`openLinkTarget`/`resolvePath`) is not worktree-aware (the
  known follow-up noted above).

**Regression check.** With a sibling/external linked worktree active, edit a
tracked file in it externally (outside the app) — the Changes panel must
refresh without a manual action, and toggling a JSON/YAML file's Content view
from Raw to Rendered must show the edited content. Switch the active worktree
away and back without any external edit — the switch-away staleness guard
unconditionally evicts that worktree's cache entries, so the return always
re-reads; the content shown is correct either way (unchanged if nothing
happened to change, current if something did). The already-covered primary
and nested-linked-worktree cases must show no behavior change.
Covered by the worktree-watch describe blocks in
`electron/main/providers/sessionManager.test.ts`,
`electron/main/providers/local/local.test.ts`,
`electron/main/providers/diffCache.test.ts`, `src/renderer/watch/hub.test.ts`,
and `src/renderer/content/foldingView.test.tsx`.

## Bounded File Export (Download) & Row Context Menus

The Changes and Explorer panels offer a per-row context menu (right-click, or
the platform context-menu key) with three actions — **Copy path (fully
qualified)**, **Copy path (relative)**, and **Download** — and Download is the
application's one **bounded file-export write path**: it streams a project
file's bytes OUT to a user-chosen destination on the app host via a native
Save-as dialog.

**Invariant — the read-only model stands.** Repository access is read-only —
the embedded terminal is the only write path INTO a project.
`WorkspaceProvider.exportFile` is the one deliberate, bounded exception: it
copies a file OUT of the repository to a user-chosen destination on the app
host (the Download capability), at explicit user request. It never writes into
the repository, local or remote, and it is not license to reopen the read-only
model. (The `WorkspaceProvider` header doc comment in
[src/shared/providers/types.ts](../src/shared/providers/types.ts) carries this
same statement; the two must not drift.)

```mermaid
---
config:
  layout: elk
---
flowchart LR
  Menu["Row menu: Download"]
  IPC["files:save-as"]
  H["main: save dialog"]
  EF["provider.exportFile"]
  LS["local fs stream"]
  RS["SFTP stream"]
  W["temp → rename writer"]
  Menu -. typed IPC .-> IPC --> H --> EF
  EF --> LS --> W
  EF --> RS --> W
```

### Why `readFile` is not the byte source

`provider.readFile` is the **text preview/diff channel**, text-only by
construction: the local implementation (`getFile` in
[electron/main/git/files.ts](../electron/main/git/files.ts)) returns
`content: null` for binary content (`looksBinary`) and for files over the
preview `maxBytes` cap, and the remote Go helper's `readFile` RPC returns a
JSON string capped at `maxReadFileBytes` (2 MiB by default —
[remote-helper/commands.go](../remote-helper/commands.go)). Raising the cap
does not make it binary-safe — that channel exists to feed text preview/diff
rendering, and a download built on it would silently save empty or corrupt
output for exactly the files most worth downloading. The text preview path
(`readFile`/`FileReadResult`/`getDiffBundle`) therefore
stays text-only. **Regular files only:** every file read the Content panel can reach (`readFile`, `readFileBytes`
without a ref, Download/`exportFile`) decides from a stat that never opens the path (it follows links) and refuses
anything that is not a regular file (a device such as `/dev/zero`, a named pipe, a socket, a directory), because
such a path reports size 0, passes every size cap, and its read never ends (it blocks main or the helper's one
worker). `readFile` answers the additive `FileReadResult.notRegular` (the Raw view shows "Not a regular file"),
`readFileBytes` the reason `not-regular`, `exportFile` throws. The Go helper stats first and then opens with
`O_NONBLOCK` and checks the descriptor again (a path swapped to a pipe in between cannot block it); an older helper
keeps its old behavior and an older renderer shows "not found". There are exactly TWO bounded, deliberately-shaped
exceptions to it — one in each direction, not to be mistaken for each other:

**`maxBytes` is a per-call cap override, not a second channel.** `FileReadOptions.maxBytes` raises `readFile`'s
cap for one call, still entirely within the text-preview contract above — it
is consumed by exactly one caller today: ContentViewer.tsx's structural-fold
size-degrade override (see "The two runtime reclassifications (one rule)"
below). Both transports stay refuse-never-truncate at whatever the effective
cap is (never a partial/truncated string served as if complete): locally
`getFile` already refused rather than truncated at any cap; the remote Go
helper's `handleReadFile` was fixed to match — a file over its effective cap
now refuses (empty content, `truncated: true`, the true `sizeBytes`, read
WITHOUT even opening the file on the working-tree branch) instead of the
prior behavior of silently serving a truncated prefix. The helper clamps any
requested `maxBytes` to a 12 MiB ceiling (`maxReadFileCapBytes`) regardless of
the caller's request, and additionally refuses a response that would exceed
the RPC frame budget once JSON-escaped even under that ceiling (escape-heavy
text can inflate 2-6x) — both guard the same underlying constraint: the RPC
frame codec hard-caps a single message at 16 MiB
(`MAX_MESSAGE_BYTES`/`maxMessageBytes`) and a dropped oversized frame would
otherwise hang the caller's pending RPC forever with no error surfaced on
either side (`main.go`'s `writeFrame` only logs, never replies, on failure).

- **`exportFile` — the bounded byte WRITE (Download).** Whole file, uncapped,
  streamed OUT of the repository to a user-chosen destination on the app
  host; no file bytes ever cross IPC. This section describes it.
- **`readFileBytes` — the bounded byte READ (in-app preview).** Whole file,
  refused (never truncated) above a 10 MiB cap, delivered INTO the renderer
  as base64 over IPC — the one channel that intentionally carries file bytes
  across IPC. See "Content Modes & Bounded Binary-Preview Reads".

### Byte sources and the shared writer (main-only)

- **Remote — SFTP on `RemoteTransport`.** The transport boundary gained two
  byte-read primitives — `stat(remotePath)` and
  `createReadStream(remotePath, { start?, end? })`
  ([transportTypes.ts](../electron/main/providers/remote/transportTypes.ts)) —
  implemented by `Ssh2Transport`
  ([transport.ts](../electron/main/providers/remote/transport.ts)) over ssh2's
  built-in SFTP client. The single-ssh2-import boundary is preserved (the
  ESLint `no-restricted-imports` ban is unchanged), no ssh2 type leaks through
  the interface (`createReadStream` returns a Node `Readable`, `stat` a plain
  `StatResult`), and both are selectable through the same swap seam as every
  other transport method (`createRemoteTransport()` in
  [transportFactory.ts](../electron/main/providers/remote/transportFactory.ts) —
  consumers depend only on the interface). SFTP channel lifecycle: a fresh
  `conn.sftp()` per call, ended exactly once — `stat` ends it in its callback;
  `createReadStream` wires a once-guarded release to BOTH `'close'` and
  `'error'` on the returned stream, so normal EOF, early destroy, a read
  failure, and a transport disconnect mid-stream all release the channel.
  `stat` resolves `{ exists: false, … }` for a missing path rather than
  rejecting. This path **bypasses the helper RPC entirely** (no
  `remote-helper` Go change): a file larger than the helper's 2 MiB cap
  downloads byte-identically. `stat` ships as part of the primitive pair;
  Download itself calls only `createReadStream`, always for the whole file.
- **Local — no new abstraction.** `localExportFile`
  ([electron/main/providers/local/export.ts](../electron/main/providers/local/export.ts))
  streams via Node stdlib `fs.createReadStream`; there is deliberately no
  local mirror of the transport interface.
- **Worktree-parametrized base.** Both sides resolve the source exactly like
  every other provider read: base = `worktreePath || project root` (local
  `rootPath`, remote `remotePath`), with an already-absolute path passed
  through unchanged (the Explorer root-browse shape).
- **One shared writer.** Both transports funnel their stream through
  `writeStreamToDest`
  ([electron/main/providers/exportWrite.ts](../electron/main/providers/exportWrite.ts)):
  `pipeline` into a same-directory temp file, atomically renamed into place
  only on success; on ANY failure the temp is best-effort unlinked and the
  error rethrown — the destination never holds partial/truncated content, and
  the whole file is never buffered in memory.
- **Main-only dialog + write; no bytes over IPC.** The renderer sends a
  descriptor over one channel, `files:save-as`
  ([src/shared/ipc/channels.ts](../src/shared/ipc/channels.ts); renderer shape
  `files.saveAs` in [api.ts](../src/shared/ipc/api.ts) — deliberately not part
  of the `provider:*` group); main resolves the provider **before** showing
  the dialog (so a gone session fails fast instead of flashing a dialog),
  opens `dialog.showSaveDialog` with the source basename prefilled, streams on
  confirm, and returns only the saved path — `null` on cancel, with nothing
  written. The preload bridge only invokes the typed channel; no `fs`, `path`,
  or `dialog` is exposed to preload or the renderer, and no file bytes ever
  cross IPC.

### Future streaming (deferred; the range capability)

`RemoteTransport.createReadStream(path, { start?, end? })` is deliberately
**range-capable** (inclusive byte offsets, `fs.createReadStream` semantics)
even though Download never passes a range. The range parameters exist for a
FUTURE, separately proposed capability — viewing a large remote media file
in-app via range-based streaming/seek — because retrofitting range support
onto the transport boundary later is more disruptive than shaping the
primitive correctly now (ssh2's `sftp.createReadStream` supports
`{start, end}` natively, so it costs nothing today). Streaming/media playback
was an explicit **non-goal** of the work that introduced the primitive: there
is no streaming UI, no media player, no HTTP range proxy, no renderer-facing
range API, and nothing in the repository passes a range. Do not strip
`start`/`end` as unused, and do not build a range consumer ad hoc — a future
streaming proposal MUST start from this primitive rather than inventing a
second remote byte path.

### Row context menus (Changes + Explorer)

The substrate is one shared module,
[src/renderer/files/rowMenu.ts](../src/renderer/files/rowMenu.ts)
(`buildFileRowMenuItems(descriptor, ctx)` → `MenuItemDef[]` for the Radix
`ContextMenu`; `Row` is `forwardRef` so it serves directly as the
`Trigger asChild` target). It lives in `renderer/files/` — a domain-aware
sibling of the presentation-only `ui/` package, following the `worktree/`
precedent. Path semantics:

- **Copy path (relative)** copies the row's path relative to the selected
  worktree/project root, verbatim (Changes: `file.newPath`, the same string
  the row displays; Explorer in-project: `entry.path`).
- **Copy path (fully qualified)** copies `resolveAbsolutePath(...)`: base =
  `activeWorktree || project root`, POSIX join (`absoluteUnder`, whose single
  home is now this module). For a REMOTE project the root is
  `RemoteConnectionSpec.remotePath`, so "fully qualified" means the absolute
  path **on the remote host** — the useful value; there is no local file at
  that path, and it must not be "fixed" into a local path. An already-absolute
  row path (root browse) passes through unchanged.
- **Download** calls `files.saveAs(relPath, { worktreePath, projectId, suggestedName: basename })`;
  main re-resolves the path exactly like every other provider read.

Shipped disabled-state rules — disabled with an explanatory `title`, never
omitted, so the menu's shape (and the capability's discoverability) stays
stable across row types:

- **Directories** (Explorer `DirNode`): Download disabled ("Directories cannot
  be downloaded"); both copy actions stay enabled. No directory archiving.
- **Deleted Changes rows** (`status === 'deleted'`): Download disabled ("This
  file cannot be downloaded" — no working-tree bytes to fetch); both copy
  actions stay enabled.
- **Root-browse rows** (Explorer `Root (/)` mode, files AND directories):
  "Copy path (relative)" disabled ("This path is outside the project") — a
  project-relative path is semantically undefined outside the project. The
  fully-qualified copy and (for files) Download stay enabled.

Right-clicking never changes state: it does not select a Changes file, move
the content selection, toggle Explorer expansion, or consume a reveal target.
Action feedback is a toast (`notifyRowAction` in
`src/renderer/files/rowMenu.ts`, shown by the app-wide `Toaster`) in both the
Changes panel and the Explorer: "Copied fully-qualified path" / "Copied
relative path" / "Downloaded". A canceled save dialog is a clean no-op; a
failed download shows a failure toast with the reason and is logged to the
renderer log (`rowMenu` scope); a failed clipboard write is a silent no-op
(the NotesPanel precedent).

### Regression Check

On a LOCAL and a REMOTE project, download (a) a UTF-8 text file, (b) a binary
file, and (c) a file larger than 2 MiB: each saved file must be byte-identical
(`shasum`) to its source — (c) proves the remote helper RPC is not on this
path. Cancel must write nothing and resolve `null`. Abort a transfer
mid-stream: the destination must not exist with partial content (the temp file
is unlinked). With a linked worktree selected, a branch-only file must
download that worktree's bytes. In the menus: a deleted Changes row and a
directory row disable only Download (with their titles), a root-browse row
disables only the relative copy, and right-click changes no
selection/expansion. Covered by `exportWrite.test.ts`, the export cases in
`local.test.ts`, the stubbed-SFTP cases in `transport.conformance.test.ts`,
the factory-level interface case in `remote.test.ts`, `rowMenu.test.tsx`, and
the panel cases in `changes.test.tsx` / `explorer.test.tsx`.

## Content Modes & Bounded Binary-Preview Reads

The Content panel presents every file through one uniform mode model: **Diff**,
**Rendered**, and — text-like content only — **Raw**, chosen with a segmented
control in its header (the header's View menu and the file bar under it are
described in [DESIGN.md](DESIGN.md) "Content viewer"; both are presentation
in `ViewerChrome.tsx` over values `ContentViewer` owns). It owns an
ephemeral Content-body-only zoom state (50–200% in 10% steps, with reset to
100%) and applies it using Chromium CSS `zoom` to the body wrapper only,
leaving application and terminal scale untouched. Which modes a file
offers, which is the default, and which component renders each combination are
all decided in a single authoring site,
[src/renderer/content/modeSwitcher.tsx](../src/renderer/content/modeSwitcher.tsx),
replacing the old per-extension mode values (`'image'`, `'html-preview'`) and
the hand-branched render blocks that used to live in `ContentViewer`. The
model's companion is the application's one **bounded byte READ**,
`WorkspaceProvider.readFileBytes` — the renderer-facing binary-preview channel
that the image views consume — described below in the same terms the Download
work framed its bounded WRITE exception.

### Class model and (class, mode) dispatch (single authoring site)

`classOf(path)` is a **pure, path-only** classifier producing a `ContentClass`
(`markdown | html | image | text | json | yaml | generic-binary`); `modesFor`
computes mode availability, `defaultModeFor` the default, and `viewFor` the
`(class, mode) → component` lookup (`VIEW_DISPATCH`). `ContentViewer`
dispatches on `viewFor`'s result — no other module branches on extension or
mode name. `isJsonPath`/`isYamlPath` extend the same extension-set pattern
`isMarkdownPath`/`isHtmlPath`/`isImagePath` already use: `.json`/`.jsonc` both
classify as `json` (`isJsonPath`; jsonc-parser — the same parser the
structural-folding view below builds on — natively tolerates
JSON-with-comments and trailing commas, so there is no grammar mismatch to
hide); `.json5` deliberately does NOT — its grammar is materially richer than
jsonc-parser handles, so it falls through to `text`, unchanged. `.yaml`/`.yml`
both classify as `yaml` (`isYamlPath`); `.csv`/`.tsv` both classify as `csv`
(`isCsvPath`; the delimiter comes from the extension via `delimiterFor`).
Shipped matrix (`ImageView` and `BinaryPlaceholder`
were new with the content-mode epic; `FoldingView` is a later addition — see
"Content Panel Structural Folding (JSON/YAML)" below — every other cell
reuses a pre-existing component):

| Class            | Diff                              | Rendered                                         | Raw               |
| ---------------- | --------------------------------- | ------------------------------------------------ | ----------------- |
| `markdown`       | `DiffView`                        | `RenderedMarkdown`                               | `RawFile` (plain) |
| `html`           | `DiffView`                        | `HtmlPreview` (sandboxed iframe)                 | `RawFile` (plain) |
| `text`           | `DiffView`                        | `RawFile` (Shiki-highlighted)                    | `RawFile` (plain) |
| `json`           | `DiffView`                        | `FoldingView` (source-mapped structural folding) | `RawFile` (plain) |
| `yaml`           | `DiffView`                        | `FoldingView` (source-mapped structural folding) | `RawFile` (plain) |
| `csv`            | `DiffView`                        | `CsvView` (sortable/filterable table)            | `RawFile` (plain) |
| `image`          | `ImageCompare` (before/after)     | `ImageView` (working-tree image)                 | —                 |
| `generic-binary` | `DiffView` (graceful placeholder) | `RawFile` (graceful placeholder)                 | —                 |

An `external-file` selection (out-of-project, no git baseline) never offers
Diff; its image/generic-binary classes fall back to Raw only (a deliberate
carve-out preserved from the pre-epic behavior — see `modesFor`'s doc
comment). Defaults: markdown/html → Rendered; image/generic-binary → Diff
(the type-appropriate comparison); text-like (`text`/`json`/`yaml`/`csv`) → Diff for
a Changes row, Raw for an Explorer file; external files → Raw.

### What Diff / Rendered / Raw mean

- **Diff is a real textual diff only for text-like classes.** For images it is
  the type-appropriate comparison (`ImageCompare`); for generic-binary it is
  the graceful cannot-compare placeholder (below) — never a fake byte-level
  textual diff.
- **Rendered is the nicest available presentation per class**; **Raw is the
  plainest** (a settled rule — see `RawFile.tsx`'s doc comment). For the
  `text` class both dispatch to the SAME `RawFile` component and the SAME
  single read; a `highlight` prop (`true` for Rendered, `false` for Raw)
  decides whether Shiki tokenization runs at all, so toggling never
  re-fetches.
- **json/yaml's Rendered and Raw are DIFFERENT dispatch cells — unlike
  `text`.** `text`'s Rendered/Raw both dispatch to the same `RawFile`
  instance (a prop toggle, no remount, no re-read). `json`/`yaml`'s Rendered
  dispatches to `FoldingView`, Raw to `RawFile` — two different components,
  so toggling between them unmounts one and mounts the other. `FoldingView`
  owns a module-level read cache keyed `(worktreePath, filePath, gitRef)`
  specifically to absorb this: a Rendered → Raw → Rendered round trip repaints
  from the cache instead of re-reading the file. See "Content Panel Structural
  Folding (JSON/YAML)" below.
- **Raw exists only for text-like classes.** An image or a confirmed binary
  file has no meaningful plain-text presentation — a byte dump helps no one —
  so `CLASS_MODES` omits Raw for both rather than offering a junk view.
- **HTML's Raw is plain text — a deliberate behavior change.** Before this
  model, `.html` had a single highlighted-source view. Now Rendered is the
  sandboxed `HtmlPreview` iframe and Raw is plain text via `RawFile`
  (`highlight` is false), so HTML has no highlighted-source mode at all. This
  is the faithful reading of Rendered-nicest/Raw-plainest, not a regression;
  `html` stays in the highlight language registry solely for `DiffView`'s
  diff sides. (Markdown was never in the registry, so its Raw was already
  plain.)

### Generic-binary is a RUNTIME reclassification (the classifier stays pure)

An extension list can enumerate markdown/html/image reliably but can never
enumerate every binary format, so `classOf` does not try: it **never** returns
`'generic-binary'` — an unrecognized extension classifies as `'text'`
("unknown at classification time"). True binary-ness is resolved at runtime by
the component that already reads the file: `RawFile`'s one existing `readFile`
call reports its outcome upward via `onBinaryConfirmed`
(`RawFileConfirmation`: `text | binary | too-large | missing`, with the size
it already has), and `ContentViewer` derives an **effective class**
(`'generic-binary'` once `binary` is confirmed) and an **effective mode**
(re-derived synchronously in the same render when the current mode falls out
of the reclassified availability — no placeholder flash). Reclassification
changes only availability/default (drops Raw, defaults to Diff); the
dispatch cells reuse the same `DiffView`/`RawFile` components, which render
the shared `BinaryPlaceholder`
([src/renderer/content/BinaryPlaceholder.tsx](../src/renderer/content/BinaryPlaceholder.tsx))
— one component parameterized by `(mode, reason: binary|too-large|missing,
size?, changed?)`, pointing at the Download escape hatch (see "Bounded File
Export (Download) & Row Context Menus") for the binary and too-large reasons.
Diff mode additionally gets git's own signal: a patch carrying the
"Binary files … differ" summary line (`parsePatch`'s `binary` field) renders
the placeholder with `changed: true`; an unmodified/untracked binary — whose
patch is empty and carries no signal — is covered by `RawFile`'s confirmation
threaded through as `DiffView`'s `knownReason`/`knownSize` props.

This is the first of **two** runtime reclassifications `ContentViewer` derives
from a real read result rather than from `classOf`. The second — an oversized
`json`/`yaml` file degrading to `text` — is documented together with it, as
one coherent rule set, in "Content Panel Structural Folding (JSON/YAML)"
below.

Two deliberate boundaries of this mechanism, both settled after review:

- **No extra read, ever.** Classification never triggers a new
  `stat`/`readFile`/`readFileBytes` call — the signal is exclusively the
  outcome of the read `RawFile` was already going to make. An earlier version
  added one fallback `provider.readFile` purely to put a size on the Diff
  placeholder; it was removed outright because it fired a real (if capped)
  byte transfer on remote just to render a placeholder and, ungated by view,
  also fired an unconsumed read for every changed image. The size is simply
  omitted when `RawFile` never mounted (`BinaryPlaceholder` renders gracefully
  without it). See `ContentViewer.tsx`'s `rawFileSize` doc comment for the
  full history; do not reintroduce a fallback.
- **Remote binary detection works too.** `RemoteProvider.readFile` derives a
  real `isBinary` from the Go helper's own NUL-byte sniff (mirroring
  `looksBinary`'s bound and semantics) and, critically, nulls `content` when
  binary — `toFileReadResult` in
  [electron/main/providers/remote/index.ts](../electron/main/providers/remote/index.ts)
  mirrors local's `getFile` contract exactly, so `RawFile`/`HtmlPreview` reach
  their `isBinary` branch on remote instead of always taking the
  `content !== null` text path first (the same fix also corrected `sizeBytes` to the helper's true stat/blob-length
  rather than a value derived from the — possibly UTF-8-mangled —
  content string). Image previews were unaffected throughout (the image class
  is extension-based and reads via `readFileBytes`, not this path).

### The bounded binary-preview read (`readFileBytes`)

**The read-only model is unchanged.** Repository access stays read-only, and
`exportFile` remains the one deliberate, bounded WRITE exception (see
"Bounded File Export (Download) & Row Context Menus" and the
`WorkspaceProvider` header doc comment in
[src/shared/providers/types.ts](../src/shared/providers/types.ts) — the two
statements must not drift). `readFileBytes` is a READ: it moves bytes INTO
the renderer for preview and never writes anywhere.

`WorkspaceProvider.readFileBytes(path, opts?) → FileBytesResult`
(`{ bytesBase64, sizeBytes, exists, reason }`,
`reason: 'missing' | 'too-large' | 'is-dir' | null`) is the general-purpose
byte source for in-app previews — images today, other binary types (audio,
PDF, …) later with no signature change ("file bytes" names the read, not a
content class). Contract, as shipped:

- **Stat-first, refuse — never truncate.** Both transports stat the resolved
  path first and refuse with metadata only (`reason: 'too-large'`,
  `sizeBytes` set, no bytes) above the cap. A truncated prefix is useless to
  every decode-dependent consumer (a half-read PNG does not render), so
  refusal is both the correct product behavior and the boundary-preserving
  one. A missing path resolves `{ exists: false, reason: 'missing' }` rather
  than rejecting.
- **One cap authoring site.** `FILE_BYTES_CAP` (10 MiB) lives in
  [src/shared/providers/fileBytesCap.ts](../src/shared/providers/fileBytesCap.ts)
  (the `TERMINAL_SCROLLBACK` single-site precedent) with its full
  justification: it bounds a one-shot IPC preview payload, covers virtually
  every repo-committed image, and deliberately exceeds the remote helper's
  2 MiB text-read cap — a remote binary between 2 and 10 MiB previews
  correctly over this primitive when the helper RPC cannot serve it at all.
  It is not a call-site parameter anywhere (a cap parameter would be a bypass
  seam). Anything larger uses the unbounded Download escape hatch.
- **Byte sources.** Local: `localReadFileBytes`
  ([electron/main/providers/local/readFileBytes.ts](../electron/main/providers/local/readFileBytes.ts)),
  a worktree-aware `localStat` + `fs` read. Remote:
  `readFileBytesOverTransport`
  ([electron/main/providers/remote/index.ts](../electron/main/providers/remote/index.ts))
  over `RemoteTransport` SFTP (`stat` + `createReadStream`) — **never** the
  text-only helper RPC. Both resolve base = `worktreePath || project root`,
  exactly like every other provider read.
- **Base64 over IPC.** The one channel that intentionally carries (capped)
  file bytes across IPC: `provider:read-file-bytes` →
  `window.api.provider.readFileBytes`
  ([src/shared/ipc/channels.ts](../src/shared/ipc/channels.ts) /
  [api.ts](../src/shared/ipc/api.ts)). Worst-case renderer allocation for a
  just-under-cap file is ~13.4 MiB — a tolerable one-off, not a steady
  footprint. An existing 0-byte file yields `bytesBase64: ''` (falsy but
  valid): consumers branch on `reason === null`, never on `bytesBase64`
  truthiness.
- **No range, ever.** This is a whole-file read gated by the prior size
  check. `RemoteTransport.createReadStream`'s optional `{start, end}` remains
  reserved for the separately-proposed future streaming capability (see
  "Future streaming (deferred; the range capability)" — that non-goal is
  reinforced, not weakened, by this primitive): `readFileBytesOverTransport`
  never passes a range, a bounded preview needs none (refuse-over-cap makes a
  partial read pointless), and a conformance test pins the SFTP fake's
  recorded stream opts to `{start: undefined, end: undefined}`.
- **`ref` (git-object read at a baseline).**
  `FileBytesOptions.ref`, when set, reads the file's bytes AT that git ref
  instead of the working tree — the byte-safe counterpart to
  `FileReadOptions.ref`, added to serve the image-diff baseline preview (see
  "Image views and the baseline-side decision" below). It applies the SAME
  size gate and refuse-never-truncate contract as the working-tree path above
  (still `FILE_BYTES_CAP`, still no partial bytes) — an ADDITION to the v1
  contract, not a rework of it. Byte sources, mirroring the non-ref split:
  - **Local:** `localReadFileBytes`'s `ref` branch calls
    `simpleGit.binaryCatFile` — the SAME plumbing `getFile`'s text-preview ref
    branch already uses (electron/main/git/files.ts), so no new git shell-out
    is introduced. No filesystem inode exists to stat first, so the cap is
    checked AFTER the read (mirroring `getFile`'s existing ref-branch shape),
    but it still refuses rather than truncates.
  - **Remote:** a dedicated `readFileBytes` RPC on the Go helper
    (remote-helper/commands.go's `handleReadFileBytes`) — reusing the SAME
    `git show ref:path` mechanism `readFile`'s ref branch already runs, with
    two deliberate differences: the ENCODING (a `[]byte` result field, which
    `encoding/json` marshals as base64 directly — byte-faithful, unlike
    `readFile`'s `Content string` field, which substitutes invalid UTF-8 with
    U+FFFD at the JSON boundary — see "Generic-binary is a RUNTIME
    reclassification"'s "Remote binary detection works too" bullet above) and the cap contract (refuse over
    `FILE_BYTES_CAP`, mirrored into Go as `maxRefBytesCap` since Go cannot
    import the TS constant — same mirroring precedent as `binarySniffBytes`).
    `RemoteProvider.readFileBytes` routes a `ref`-bearing call through this RPC
    — **never** SFTP (filesystem-only, cannot serve a git-object read) and
    **never** the text-only `readFile` RPC. `repoRelative()` gives `git show`
    the repo-relative POSIX pathspec it expects.
  - **Absence, not an error.** A path absent at `ref` (an added file, which has
    no baseline version) resolves `{ exists: false, reason: 'missing' }` on
    both transports — a failed `binaryCatFile`/`git show` is caught and mapped
    to this outcome, never left to reject — exactly like a missing
    working-tree path, so callers do not need a separate "absent at baseline"
    case.
  - **Boundary enforcement.** The IPC handler's opts whitelist was extended
    (deliberately, not bypassed) to forward `{ worktreePath, ref }` — still
    only these two named fields, never the renderer's `opts` wholesale.
  - **Graceful staleness.** A remote helper built before the ref-capable byte read lacks the
    `readFileBytes` RPC method entirely; the call rejects with an "unknown
    method" error, which the renderer's existing catch path already maps to
    the `'unreadable'` pane state — no crash, no hang, and the provisioner
    re-uploads a current helper on the next reconnect (hash mismatch).

```mermaid
---
config:
  layout: elk
---
flowchart LR
  UI["useImageBytes"]
  IPC["provider:read-file-bytes"]
  RB["provider.readFileBytes"]
  ST["stat gate (10 MiB)"]
  LF["local fs read"]
  SF["SFTP read"]
  GC["local: binaryCatFile(ref)"]
  RPC["remote: readFileBytes RPC (git show ref)"]
  B64["base64 reply"]
  UI -. typed IPC .-> IPC --> RB
  RB -- "no ref" --> ST
  ST --> LF --> B64
  ST --> SF --> B64
  RB -- "ref set" --> GC --> B64
  RB -- "ref set" --> RPC --> B64
```

### Image views and the baseline-side decision

The image bug this epic fixed: the old image compare's `makeDataUrl` stub
returned `null` unconditionally, so BOTH panes silently read "(unavailable)"
— no image ever rendered. Now `useImageBytes`
([src/renderer/content/useImageBytes.ts](../src/renderer/content/useImageBytes.ts))
fetches bytes via `readFileBytes` and builds a **`data:` URL**
(`data:<mime>;base64,<bytes>` — the bytes already arrive base64-encoded, so
there is no Blob/`createObjectURL` indirection and nothing to revoke); a
small local extension→MIME map is the one place deciding which extensions
render as images at all (an unrecognized extension degrades to `unreadable`,
never a wrong-MIME URL). `ImagePaneBody` renders every pane state in one
place, exclusively via `<img src>` (script-inert even for SVG bytes);
`ImageView` (Rendered) and both of `ImageCompare`'s panes share the hook.

**The "before (baseline)" pane:** the v1 limitation
recorded here — `readFileBytes` had no `ref`, so the baseline pane was
hardcoded to an explicit `'no-baseline-preview'` state for every
add/modify/delete/rename case — is **lifted**. `ImageCompare` now calls
`useImageBytes(previousPath, worktreePath, { ref: baseline })` for the
"before" pane (`previousPath` = `oldPath ?? filePath`, so a rename reads the
content at its OLD name) exactly like the "after" pane calls it for the
working tree, sharing every state (`loading`/`shown`/`absent`/`too-large`/
`unreadable`) and the same `ImagePaneBody` rendering — no
`'no-baseline-preview'` state exists anymore. An added file (no baseline
version) resolves the SAME way a deleted working-tree file always has: the
failed ref read maps to `reason: 'missing'` → the `'absent'` state ("Not
present in the working tree.") — deliberately not a new, baseline-specific
message, and never faked from the working-tree image. See "The bounded
binary-preview read (`readFileBytes`)" above for the `ref` byte-source detail.

### Regression Check

Run the epic's end-to-end gate: `npm run verify:content-modes` (builds, then
drives the REAL built app via Playwright —
[scripts/screenshots/verify-content-modes.mjs](../scripts/screenshots/verify-content-modes.mjs)).
It asserts the full (class × mode) matrix on rendered evidence: exact offered
modes per class; real added/removed diff rows; Rendered vs Raw observably
different (token-color spans present vs absent; markdown heading elements vs
literal `#` source); real image pixels (`naturalWidth > 0`) on **both** the
baseline (`ref`-read) pane and the working-tree pane for a MODIFIED image,
the `'absent'` text for an ADDED-only image's
baseline pane (no fabricated pixels), with the literal "(unavailable)" and the
retired "Baseline preview unavailable" text both asserted globally absent;
the generic-binary placeholders naming Download and Raw NOT offered once
binary-ness is confirmed; the gutter-alignment invariant across Wrap/mode
round-trips; and an uncaught-renderer-error gate. Recorded outcome
(2026-07-31, before the ref-capable byte read): 41/41 local checks passed against the then-current
assertions (the "before" pane's hardcoded `no-baseline-preview` text). Since the
panel-groups change the Content actions (mode tabs, View menu) render in the
Dockview GROUP header, so the script scopes to the `.dv-groupview` and switches to
the Review layout (Content in the wide center; in Edit's narrow column the actions
collapse behind "More actions"). Last recorded run (2026-12-22, with panels by location):
84/84 local checks passed; remote pass skipped. The remote pass is
**opt-in** (`AC_VERIFY_REMOTE_HOST`/`_USER`/`_PATH`, precondition in the
script header) and remains **explicitly SKIPPED** in the last recorded run —
the remote transport path (including the new `readFileBytes` RPC) exists but
has not been exercised against a live host, so remote parity is not asserted
here. Unit coverage: the `readFileBytes` cases (including the `ref` branch) in
`local.test.ts`, `remote-rpc.test.ts` (`toFileBytesResult`), and
`transport.conformance.test.ts` (including the no-range pin, non-ref path
only); the Go `handleReadFileBytes` cases in `commands_test.go`; and the
renderer cases in `content.test.tsx`, `useImageBytes.test.ts`, and
`modeSwitcher.test.ts`.

## Content Panel Structural Folding (JSON/YAML)

For the `json` and `yaml` classes, **Rendered** (`VIEW_DISPATCH`'s
`'folding-view'` cell, rendered by
[src/renderer/content/FoldingView.tsx](../src/renderer/content/FoldingView.tsx))
is **source-mapped structural folding**, not a re-parsed/re-rendered value
view. The pipeline parses ONLY for structure — region boundaries, document
boundaries, anchor/alias linkage — never for value. Every character
`FoldingView` renders is a literal `content.slice(...)` of the exact source
`readFile` returned: no pretty-printing, re-indenting, key reordering, or
comment dropping. Collapsing a region hides exactly `[region.headerEnd,
region.end)` behind an "N items" placeholder chip; everything outside that
span — including the opening delimiter, a block scalar's `|`/`>` indicator
line, and any trailing content on the closing line — stays literal, visible
source. Because no value graph is ever materialized (`.toJS()`,
`JSON.parse`, and `yaml.parse` are never called anywhere in the fold
pipeline — grep-pinned by a dedicated regression test, `foldModel.test.ts`'s
"guardrail: never materializes a re-serialized JS value"), comments,
formatting, key order, number precision, and YAML anchors all survive
automatically: there is no serialization step that could drop or reorder
them.

### The fold model (single owning module)

`src/renderer/content/folding/` is the single owning module for fold-region
derivation. `foldModel.ts` defines the pure data model shared by both
formats: `FoldRegion` (`[start, end)` the full collapsible span, `headerEnd`
the point a collapsed placeholder actually starts replacing, `kind`,
`itemCount`, `depth`), `FoldDocument` (a JSON file is always exactly one
document spanning the whole file; a YAML stream is one per `---`-separated
document), `AnchorLink` (a YAML `&name` definition plus every `*name` alias
referencing it, scoped to the single document both appear in), and
`FoldModel` (`{ format, documents, regions, anchors, errors }`, `regions`
sorted start-ascending then end-descending — outer container before its
inner children) — plus `lineStartOffsets`/`offsetToLine`, a binary-search
line index shared by every downstream consumer. Every offset in the model is
a UTF-16 code-unit index into the original source string, never a byte
offset.

`jsonFold.ts` builds regions via `jsonc-parser`'s `parseTree` — a
structure-only DOM whose container nodes carry `offset`/`length`/`children`
and never a materialized value — tolerating JSONC (comments, trailing
commas via `allowTrailingComma`) and excluding single-line containers from
folding (folding one gains nothing). `yamlFold.ts` builds regions and anchor
links from `yaml`'s Document layer (`parseAllDocuments` + each node's
`range` tuple), never the value-resolving `.toJS()`; anchor scope resets per
document (the same `&name` in two documents produces two independent
`AnchorLink` entries), and a definition's own `&name` token — never included
in the node's own `range` — is located by a bounded backward scan tolerant
of whitespace/`#`-comments. Both extractors are total: malformed input never
throws, and parse/recovery errors land in `model.errors` instead.

Structured-clone safety is load-bearing, not incidental: the worker/cache
delivery below sends a `FoldModel` across a Web Worker `postMessage`
boundary, and `structuredClone` throws on a cycle — exactly the shape a
resolved YAML alias graph would take if this module ever built one. Keeping
the model range-only plain data (numbers/strings/booleans/plain
objects/arrays; no class instances, library node references, functions, or
cycles) is what avoids ever constructing that cycle. Round-trip tested per
fixture in `jsonFold.test.ts`/`yamlFold.test.ts` ("round-trips every fixture
through `structuredClone`").

### Worker/cache delivery (second instance of the highlight pattern)

The delivery shape deliberately mirrors `highlight/`'s worker/cache pipeline
(below) — one recognizable worker-offload pattern in this codebase, not two.
`foldCore.ts`'s `computeFoldModelSync(text, format)` is the ONE function
both an ES-module Web Worker (`foldWorker.ts`) and an inline main-thread
fallback (`foldClient.ts`) call, so their output is identical by
construction; only the delivery differs. `foldClient.ts`'s
`computeFoldModel` fronts both with a content-addressed cache (key: format +
text length + the full text) and transparently falls back to inline compute
if the worker fails to start, errors, or is running under test
(the `disabled` latch in `content/workerClient.ts`) — a caller never sees the difference. `useFoldModel`
is the progressive-enhancement hook (`loading → ready | unavailable`; a
`null` input or a compute failure resolves to `unavailable` with no broken
pane; a stale in-flight result from a fast input change is discarded).

The cache is capped at `MAX_FOLD_CACHE_ENTRIES = 8` — deliberately smaller
than the highlighter's 32-entry token cache below. A fold-cache entry is
dominated by its key, which embeds the FULL source text; this view
specifically targets JSON/YAML files up to the near-threshold size
`structuredFoldMaxMb` allows (~10 MB by default), and a user realistically
has several such files open/recently viewed in one session, so 32 entries
would bound a worst case around 320 MB of retained source text for a
convenience cache — 8 entries bounds it to ~80 MB while keeping useful hit
behavior across tab/reselect churn.

The worker offload is load-bearing here, not merely defensive: a measured
timing finding on ~10 MiB fixtures found `computeFoldModelSync` takes
roughly 220–300 ms for JSON but roughly 4.3–4.9 SECONDS for YAML (~15–20x
slower at the same byte size) — long enough to visibly freeze the renderer
main thread if run inline, which is exactly what the worker exists to
prevent for a realistically-sized YAML file.

### View dispatch and the ContentViewer branch

`modeSwitcher.tsx`'s `ViewKind` gains `'folding-view'`, and
`VIEW_DISPATCH.json.rendered`/`VIEW_DISPATCH.yaml.rendered` are its only two
cells — `ContentViewer` has exactly one new branch, rendering `FoldingView`
with the file's `(worktreePath, filePath, format, gitRef, wrap)` and an
`onBinaryConfirmed` callback. `FoldingView` owns its own `readFile` call (see
"What Diff / Rendered / Raw mean" above for why this differs from `text`'s
shared-instance model) and reports the same `RawFileConfirmation` shape
`RawFile` does, so the reclassification signal below is available regardless
of which component actually performed the read.

`src/renderer/content/foldingRows.ts` is the pure row-projection layer
between the fold model and FoldingView's render.
`visibleFoldRows(lineStartOffsets, regions, collapsed)` walks regions
(re-sorted defensively) and produces the ordered `FoldRow[]` FoldingView
actually renders — an ordinary `LineRow` for a visible original line, or one
`FoldedRow` per collapsed region's header line (carrying
`prefixEnd`/`suffixStart` so the renderer can re-attach the still-visible
prefix/suffix around the placeholder). Rows are always in ascending
ORIGINAL line order; folding hides rows, it never renumbers or mutates them,
so tokens computed once over the full original content
(`useHighlightedTokens`) stay indexed by that same original line everywhere
(`tokenLines[row.line]`), never by visible-row position. `groupRowsByDocument`
is a pure post-pass on top of `visibleFoldRows`'s unchanged output —
bucketing an already-projected `rows` list into per-document groups only
when `documents.length > 1` — rather than a second, forked projection; a
single-document file (every JSON file, most YAML files) never runs it at all
and renders through the identical single-document path.

Resolving an EXCLUSIVE end offset (`region.end`, `region.headerEnd`,
`row.suffixStart`) to a line goes through `lastTouchedLine(starts,
exclusiveEnd, minOffset)` (the line holding `exclusiveEnd - 1`, clamped),
never `offsetToLine(starts, exclusiveEnd)`, at all three sites
(`visibleFoldRows`'s header and end resolution, `FoldedRowContent`'s
suffix line, `FoldingView`'s `expandableAt`). The `yaml` package's node
ranges often run through a block region's trailing newline, so a YAML
region's end lands exactly on the next line's start and `offsetToLine`
resolves one line too far: a collapsed region ending a document swallowed
the next document's `---` line, and a block scalar's folded row anchored one
line below its `|`/`>` indicator. jsonc-parser offsets are always mid-line,
so no JSON test can catch this; `foldingRows.test.ts` pins it with real
`yamlFoldModel` output.

### The two runtime reclassifications (one rule)

`ContentViewer` performs two runtime reclassifications from a real read
result, both living in `ContentViewer` (`effectiveCls`) rather than in the
pure, path-only `classOf` — because both signals (true binary-ness, true
byte size) are only knowable once a real read has happened (see
"Generic-binary is a RUNTIME reclassification" above):

1. **Confirmed binary → `generic-binary`.** Unchanged from the content-mode
   epic — `rawConfirmation?.kind === 'binary'`.
2. **Confirmed-text, oversized json/yaml → `text`.** A `json`/`yaml`-classified
   path whose CONFIRMED-text size (`rawConfirmation.kind === 'text'` —
   never an as-yet-unknown `null`, and never the sizeless `'missing'`
   outcome) exceeds `structuredFoldMaxMb * 1024 * 1024` (strict `>`)
   downgrades `cls` to `'text'` — the file falls back to the plain
   Shiki-highlighted line view (the SAME `RawFile`-backed `text` Rendered
   cell every other text file uses) instead of the structural fold view.
   Folding a very large document is the more expensive presentation (see the
   timing finding above), so this is a cost/benefit fallback, not a
   correctness one.

   **Reachable via a per-read cap override.**
   `getFile`'s `DEFAULT_MAX_BYTES` (256 KiB, `electron/main/git/files.ts`)
   caps an ordinary text read, and — before this fix — neither `FoldingView`
   nor `RawFile` ever overrode it, so any file large enough to exceed
   `structuredFoldMaxMb`'s 1 MB minimum always returned `truncated: true` and
   rendered the too-large placeholder before `oversizedStructured` was ever
   evaluated: the branch had unit coverage against mocked confirmations, but
   was a dead path end to end. ContentViewer.tsx now computes
   `structuredReadMaxBytes` — `structuredFoldReadMaxBytes(structuredFoldMaxMb)`
   (src/shared/settings.ts, 2x the threshold) — for json/yaml-classed paths
   ONLY (keyed on the pure `cls`, see the correctness note below), and passes
   it as `maxBytes` to BOTH `FoldingView` and `RawFile`. A file strictly
   between the threshold (T) and the raised cap (R = 2T) now reads
   successfully and this branch fires for real; a file above R still refuses
   (the generic too-large placeholder), so `effectiveCls` correctly stays
   json/yaml rather than degrading for a non-`'text'` confirmation. Remote
   parity: the Go helper accepts the same `maxBytes` override, clamped to a
   12 MiB effective ceiling (an RPC frame-size constraint — see "Why
   `readFile` is not the byte source" above) and made refuse-never-truncate to
   match local exactly (previously it truncated silently instead of refusing
   — a separate bug this fix also closes).

   **Correctness detail: keyed on `cls`, never `effectiveCls`.** If the read
   cap were derived from `effectiveCls` instead of the pure `cls`, it would
   self-defeat: once the degrade fires, `view` switches `folding-view` →
   `raw-file`, and `effectiveCls` is ALREADY `'text'` by the time `RawFile`
   mounts for that degraded view — so a naive `effectiveCls === 'json' ||
effectiveCls === 'yaml'` guard would be false for that very mount, RawFile
   would read at the DEFAULT (smaller) cap, refuse, report `'too-large'`,
   un-set `oversizedStructured` (which requires `kind === 'text'`), flip
   `effectiveCls` back to json/yaml, remount `FoldingView`, which reports
   `'text'` again — degrading again, in an infinite mount loop. Keying on the
   pure, unchanging `cls` gives the SAME file the SAME cap in every mode
   (folding, degraded-rendered, and Raw), which is what makes the state
   machine stable. `content.test.tsx` asserts every `readFile` call for the
   same selection (across a FoldingView→RawFile remount) requested the
   identical `maxBytes`, specifically to guard this invariant.

`confirmedBinary` wins outright over the size degrade — ordering matters, so
a json/yaml-PATH file whose bytes turn out to be binary always lands on the
binary placeholder, never the size-degraded text view. Neither
reclassification is visible in the mode switcher itself: `CLASS_MODES` gives
`json`/`yaml`/`text` the identical 3-mode array, so only `view` (which
component renders) changes, never which modes are offered — and neither
reclassification ever writes the persisted `contentMode` setting; both are
synchronous DISPLAY corrections for the current render only.

`structuredFoldMaxMb` (Preferences → Panels → "Largest file to fold", default
10, bounds `STRUCTURED_FOLD_MAX_MB_MIN`/`_MAX` = 1/100 — a value below the
minimum falls back to the default rather than clamping up, the same
asymmetric shape as `workgraphColumnsSoftCap`) is a SEPARATE setting from
`FILE_BYTES_CAP` (the 10 MiB binary-preview read cap — see "The bounded
binary-preview read" above): they gate different read paths for different
reasons. `FILE_BYTES_CAP` bounds a base64-over-IPC BYTE read for binary
preview; `structuredFoldMaxMb` bounds a much more expensive PARSE (not just a
read) of already-confirmed TEXT content. The two share a same-order-of-
magnitude default only coincidentally.

### Known, accepted behaviors

- **Find searches unfolded text only.** Find-in-file (`useFindInContent`)
  walks the rendered DOM; a collapsed region's hidden lines are not in the
  DOM, so a match inside a folded region is not found until that region is
  expanded. `findable` includes `'folding-view'`; this is a documented v1
  limitation, not a bug.
- **Every fold-model failure degrades to the plain highlighted view, never
  blank.** An `unavailable` model (compute failed, or inputs not ready) or a
  model carrying `errors` (malformed input recovered only a partial region
  list) both ignore `regions`/`documents`/`anchors` entirely and render the
  same plain Shiki-highlighted rows the `text` class uses, with a visible
  notice explaining why. Zero foldable regions or an empty file are NOT
  notice-worthy — an empty/valid `regions` array renders identically to
  "nothing to fold".
- **A `.jsonc` file classifies as `json` but is not Shiki-highlighted.**
  Shiki's `json` grammar entry only recognizes the `.json` extension (see
  "Content Panel Highlighting" below); a `.jsonc` file's Rendered/Diff
  highlighting is plain, unhighlighted text. This is a highlight-registry
  gap, not a folding defect — folding itself works identically for both
  extensions.

```mermaid
---
config:
  layout: elk
---
flowchart LR
  CV["ContentViewer"] --> FV["FoldingView"]
  FV --> UFM["useFoldModel"]
  FV --> VFR["visibleFoldRows"]
  UFM --> FC["foldClient cache"]
  FC -- "miss" --> W["Worker"]
  FC -- "worker down" --> INL["Inline fallback"]
  W --> CFS["computeFoldModelSync"]
  INL --> CFS
  CFS --> JF["jsonFoldModel"]
  CFS --> YF["yamlFoldModel"]
  VFR --> GBD["groupRowsByDocument"]
```

### Regression Check

In the running app: open a `.json` and a `.yaml` file from Changes or
Explorer — Rendered dispatches to the folding view
(`data-testid="folding-view"`), every foldable object/array/map/sequence/
block-scalar shows an always-visible chevron (keyboard-operable,
`aria-expanded` tracks state), and collapsing one replaces it with an "N
items" chip while gutter line numbers stay the file's ORIGINAL numbers
(never renumbered) and stay aligned across a Wrap toggle. Open a
3-document YAML stream — all three documents render, stacked, each in its
own labelled `role="region"` ("Document i of N") separated by a visible
(but `aria-hidden`) band, with file-global (not per-document) line numbering
throughout. Open a file with `&anchor` definitions and `*alias` references —
each carries a small glyph badge (`&N`/`*N`) with a Radix tooltip explaining
the linkage, reachable by Tab. Lowering Preferences' 'Largest file to
fold' below an open json/yaml file's size — but leaving the file's size
within twice that threshold — DOES now produce the plain highlighted line
view: no fold toggles, the file's real content
visible, no too-large placeholder (see 'The two runtime reclassifications
(one rule)' above). Raise the file further, past twice the lowered threshold,
and it correctly falls back to the too-large placeholder instead (folding
view stays dispatched, never degrading for a refused read). Toggle
Rendered → Raw → Rendered on the same file — no second read fires (the
module-level read cache serves the second Rendered mount).

Unit/component coverage: `foldModel.test.ts`, `jsonFold.test.ts`,
`yamlFold.test.ts`, `foldClient.test.ts`, `useFoldModel.test.tsx`,
`foldingRows.test.ts`, `foldingView.test.tsx`. The end-to-end matrix is
extended by `npm run verify:content-modes`
([scripts/screenshots/verify-content-modes.mjs](../scripts/screenshots/verify-content-modes.mjs))
— see its own Regression Check entry above for the harness's general shape.

## Content Panel CSV/TSV Table View

For the `csv` class, **Rendered** (`VIEW_DISPATCH`'s `'csv-view'` cell, rendered
by [src/renderer/content/CsvView.tsx](../src/renderer/content/CsvView.tsx)) is a
read-only, sortable, filterable table. Diff and Raw reuse `DiffView`/`RawFile`
unchanged.

```mermaid
flowchart LR
  CV[ContentViewer] -->|"maxBytes = tabularMaxBytes(heap), once per file"| V[CsvView]
  V -->|"readFile(maxBytes)"| P[Provider]
  V -->|"text"| C[tabularClient]
  C -->|"postMessage"| W["tabularWorker (TabularEngine)"]
  V -->|"query(sort, filter) / rows(start, end)"| C
  W -->|"count / visible rows only"| V
```

**Ownership.** The parsed table lives in exactly one place: a per-file Web
Worker (`tabularWorker.ts`, created and terminated by `tabularClient.ts`, with
an inline fallback under test or if the worker cannot start — the same shape as
`foldClient.ts`). `TabularEngine` (`tabular/tabularCore.ts`, pure) parses RFC-4180
records once; sort and filter never copy rows or cells — they build a
`Uint32Array` of body-row indices (4 bytes/row), and the view fetches only the
window of rows in its viewport (fixed row height, windowed rendering). The main
thread therefore never holds the parsed table and never blocks on it.

**Memory budget — one definition.** `tabularMaxBytes(heapStats)`
(`tabular/tabularCap.ts`) is the single source of "how large a file may be
loaded into the table": `clamp(heapHeadroom × 0.25 ÷ 8, 1 MiB, 32 MiB)`, where
`heapHeadroom` is the renderer's `jsHeapSizeLimit − usedJSHeapSize`
(`performance.memory`) and 8 is a conservative bytes-of-heap-per-file-byte
expansion factor for per-cell JS strings. A roomier heap is bounded by the hard
ceiling so sort/filter stay interactive; a pressured heap shrinks the budget but
never below the floor, so small files always work. When heap stats are
unavailable a fixed 8 MiB fallback applies. `ContentViewer` evaluates it **once
per opened file** (state initializer — `FileContent` remounts per selection)
and passes it to `CsvView` as the read cap, so the cap is stable for the file's
lifetime. The budget is an estimate of the renderer's own headroom, not of
system RAM.

**Over-budget behavior (deliberately NOT a reclassification).** `CsvView` reads
with `maxBytes = budget`; a file over it comes back `truncated`, and the view
shows a notice (size and budget) instead of parsing. Unlike the json/yaml
oversize degrade, `effectiveCls` is NOT changed, and `CsvView` does **not**
report `too-large` through `onBinaryConfirmed`: that budget is a memory
decision, not the file-read cap, and reporting it would make Diff claim the
file is too large to diff. It reports only `text`, `binary` and `missing`, so a
binary `.csv` still reclassifies to the generic-binary placeholder. Raw uses
the default read cap, unchanged. Because nothing flips `effectiveCls` on this
outcome, none of the json/yaml mount-loop hazard (see that section) applies.

**Known limits.** Remote `readFile` is hard-capped at 2 MiB by the helper RPC,
so a remote CSV above that shows the over-budget notice even when it is under
the local budget. Rows are fixed-height with truncated cells (the full value is
the tooltip), so the view is not wrappable and is excluded from find-in-file.
The first record is always treated as the header.

Unit/component coverage: `tabularCore.test.ts`, `tabularCap.test.ts`,
`csvView.test.tsx`, plus the csv cases in `modeSwitcher.test.ts` and
`content.test.tsx`.

## Content Panel Tabs

The Content panel shows a project's **open files as tabs** instead of a single
selection. State is one `{ tabs, activeId }` slice per project in
[src/renderer/content/selectionStore.ts](../src/renderer/content/selectionStore.ts)
(`useContentSelection`); pure open/close/activate/parse logic lives in
[src/renderer/content/tabState.ts](../src/renderer/content/tabState.ts) and the UI in
[src/renderer/content/ContentTabs.tsx](../src/renderer/content/ContentTabs.tsx), hosted by
`ContentPanelHost` (`workspace/panels.tsx`).

```mermaid
flowchart LR
  C[Changes panel] -->|select| S[useContentSelection]
  E[Explorer] -->|select| S
  L[Link opener] -->|select| S
  S -->|tabIdFor: fully-qualified path| T[tabState: open / reuse / close]
  T --> P[(localStorage per project)]
  S --> H[ContentPanelHost → ContentTabs]
  H --> V[ContentViewer per visited tab]
```

- **Identity.** A tab's id is the file's fully-qualified path (`resolveAbsolutePath`:
  worktree-or-project-root joined with the relative path; absolute for external files). The
  same file opened from Changes, Explorer, a link, or the root-browse Explorer is one tab, and
  the same relative path in two worktrees is two tabs. Re-opening an existing tab replaces its
  selection with the latest opener's (`kind`/`baseline`/`oldPath`) and activates it. The label
  is the filename; the full path is the tab's `title`.
- **Writers are unchanged.** Changes, Explorer, and `openLinkTarget` call
  `select(projectId, selection)`, now meaning "open or activate". A plain file open still
  carries no `baseline`: a `baseline` becomes `RawFile`'s `gitRef`, and a ref read of a
  file that exists only in the working tree fails (`getFile` turns the git error into
  `content: null`), so Raw shows "File not found at ref." for a file on disk. Diff mode
  still compares against `HEAD`, because `getDiffBundle` defaults its ref to `HEAD`.
- **Per-tab view state.** Every tab that has been in front stays mounted (hidden with
  `invisible` + `pointer-events-none`, **not** `display:none`, so scroll offsets survive), so
  its `ContentViewer` keeps its mode, zoom, scroll, and find state. Tabs restored from a
  previous run mount lazily on first activation, so a restart issues no reads for every
  remembered file. Switching projects remounts (state is not carried across projects), and
  hidden tabs keep their data subscriptions live.
- **Closing.** Closing the active tab activates its right neighbour, else the left; closing
  the last tab restores the empty state. Middle-click and Delete/Backspace on a focused tab
  also close; arrow keys/Home/End move between tabs.
- **Cmd/Ctrl+W** (Cmd on macOS, Ctrl elsewhere; no other modifier, not a held key) closes the
  active tab when the keyboard is in the Content panel: its body, its strip, its panel root
  (`[data-panel-id]`) or its actions in the group header (the panel's header slot). It is a
  bubble-phase `window` listener in `ContentTabs`, so a key a body handled first
  (`defaultPrevented`) is not taken. Keys from anywhere else (a terminal or agent tab, another
  panel) are not the Content panel's, so the terminal workspace's own Cmd/Ctrl+W is unchanged.
  A dialog's keys, IME composition and a text field holding the user's words (a line note
  being written: `textarea`, `contenteditable`) are left alone, and with no tab open the key is
  not taken (the menu's Close Window does nothing for the main window). When the closed tab
  had the keyboard, it moves to the tab now in front, or, with none left, to the panel through
  `focusPanelForce` (the focus seam), so the next press still reaches the panel.
- **Tab menu.** Right-click on a tab (or the context-menu key) offers Close, Close others,
  Close tabs to the right/left, Close all and, apart from them, **Copy path** and **Copy
  relative path** (`tabPaths` in `tabState.ts`). Copy path is the file's absolute path where
  the tab reads it: under its worktree, else its location's root (a tab at a location on
  another host: the path on that host), else the project folder (on a remote host, the path
  there); an external file's own absolute path. Copy relative path is the path relative to
  that root; an external file has none. A Changes (diff) tab copies its file's path. An item
  with nothing to copy (a relative path with no root to put it under) is left out. A copy is
  confirmed with the row menus' success toast.
- **Persistence.** Each project's slice is saved to `localStorage`
  (`agent-cockpit:content-tabs:v1:<projectId>`) on every change and read once (cached, so
  selectors stay referentially stable) the first time a project is read. Parsing is defensive:
  malformed entries are dropped, a dangling active id falls back to the first tab, and an
  unreadable store degrades to no tabs. A restored tab whose file has since been removed shows
  the viewer's normal missing-file state. The key is versioned; changing the stored shape needs
  a new version and a migration.
- **File naming trap.** The pure module is `tabState.ts`, not `contentTabs.ts`: on a
  case-insensitive filesystem `./ContentTabs` resolves to `contentTabs.ts` before
  `ContentTabs.tsx`.

Unit/component coverage: `tabState.test.ts`, `tabPersistence.test.ts`, and the tab cases in
`contentPanelHost.test.tsx`.

## Content Panel Highlighting

The Content panel supports **Shiki-based syntax highlighting** for the text-class
**Rendered** view and the **Diff** view (Raw is deliberately plain — see "Content
Modes & Bounded Binary-Preview Reads"). Supported languages (TypeScript/TSX, JavaScript/JSX, Java, Python, Rust, Go, HTML,
CSS, JSON, YAML, and shell — bash/sh/zsh) are defined entirely by the language registry below;
extending the set is a registry-only change. Markdown highlighting uses a separate
pipeline (`rehype-highlight` in `markdown.tsx`) and is not part of this subsystem.

### Language Registry (single authoring site)

`src/renderer/content/highlight/languages.ts` is the **one place** that maps file
extensions to Shiki TextMate grammars. Adding a new language is two changes: one entry in
the `ENTRIES` map + one fine-grained grammar import. No other module in the highlight
pipeline changes. `resolveLanguage(filePath)` is the public API; it returns a `LangId`
or `null` for plaintext fallback. (The `json` grammar entry recognizes only the `.json`
extension — a `.jsonc` file classifies as `json` for folding purposes, but its
highlighting is plain; see "Content Panel Structural Folding (JSON/YAML)"'s "Known,
accepted behaviors".)

### Highlighter core (worker-offloaded + cached)

`src/renderer/content/highlight/highlighter.ts` is the public entry
(`tokenizeLines(code, langId) → TokenizeResult`, per-line token arrays +
theme `fg`/`bg`, never HTML). There is one Shiki theme, `cockpit-scheme`
(`themeForApp.ts`), whose colours are CSS variables (`var(--syn-*)`,
`var(--color-fg)`), so tokens do not depend on the colour scheme. It is a thin **cache + Web-Worker client** — the pattern
"Content Panel Structural Folding (JSON/YAML)"'s fold pipeline deliberately mirrors as
its own, second instance of the same shape:

- The actual Shiki tokenize lives in `tokenizeCore.ts` (`shiki/core` + the
  pure-JavaScript RegExp engine — still no Oniguruma WASM, no `wasm-unsafe-eval`
  CSP, nothing extra to package) with its own promise-memoized core + lazy,
  per-language grammar loading.
- It runs in an **ES-module Web Worker** (`tokenizeWorker.ts`, built with vite
  `worker.format: 'es'` because the grammars are dynamic-imported) so a large
  file no longer freezes the renderer main thread. If the worker can't start or
  errors — and under test, where there is no functional `Worker` — it falls back
  to inline `tokenizeInline`; output is identical because both call the same core.
- A **content-addressed token cache** (keyed by `code`+`lang`, entry-count
  bounded) fronts both paths, so a re-opened file, a diff↔raw toggle, or a
  scheme change never re-tokenizes.

### CodeTokens render boundary

`src/renderer/content/highlight/CodeTokens.tsx` is the **render seam** that turns a
`TokenLine[]` into React elements:

- `CodeTokens` renders a whole `<pre><code>` block (used by `raw` mode).
- `CodeLineTokens` renders one line's tokens as `<span>` elements (used by `diff` mode,
  one line at a time).

Text content is preserved verbatim inside `<span>` text nodes — no `dangerouslySetInnerHTML`
— so the find-in-content pass (CSS Custom Highlight API over text nodes) works over
highlighted code (AC5). This boundary is also the **future edit-toggle seam** (FR7): a
future editable mode can mount a CodeMirror 6 renderer alongside this read path without
changing any call site.

### Progressive enhancement hook

`useHighlightedTokens(content, lang)` returns `{ state: 'plain' }` synchronously
so first paint is immediately readable, then resolves tokens asynchronously and flips to
`{ state: 'ready', lines, fg, bg }`. Re-runs on content or language change.

For large files, each diff/raw row carries `content-visibility: auto` +
`contain-intrinsic-size`, so the browser skips layout/paint of off-screen rows
(the dominant cost of thousands of token spans) while keeping every row in the
DOM. That is a deliberate alternative to node-removing windowing: find-in-content
walks the rendered DOM (a `TreeWalker`), so removing rows would break it —
`content-visibility` preserves find, the wrap toggle, and note anchors.

### Rendered/Raw wiring (text class)

`RawFile.tsx` is the single component behind BOTH the text-class Rendered and
Raw modes; a `highlight` prop (from the active mode) decides whether
`resolveLanguage` + `useHighlightedTokens` + `CodeTokens` run at all. Rendered
(`highlight=true`) tokenizes when the language is supported, with the plain
progressive first-paint fallback; Raw (`highlight=false`) always renders plain
and performs NO tokenization work (the hook's `lang=null` no-op branch). The
file is read exactly once regardless of toggling. The binary/too-large/
missing cases render `BinaryPlaceholder` under Rendered and the original terse
messages under Raw (the loading state is unchanged in both).

### Diff bundle — one round trip + cache

`ContentViewer` opens a changed file via a single provider call,
`getDiffBundle(worktreePath, path, baseline) → { patch, newContent, oldContent }`
(WorkspaceProvider; helper RPC `getDiffBundle` on remote, composed locally),
instead of the old `getFileDiff` + 2× `readFile`. On remote that collapses three
serialized SSH round trips into **one**; the helper reads the new side from the
working tree, the old side via `git show <baseline>:<path>`, and the patch via
`git diff` in one region (tolerant — added/deleted files yield a null side). A
main-process `DiffBundleCache` (`providers/diffCache.ts`, keyed per project by
worktree+path+baseline) serves re-opens / mode toggles with **zero** round trips;
the existing filesystem watch invalidates it precisely (changed paths dropped; a
git-state signal — HEAD/packed-refs/refs — clears the project as the baseline
moved). (Remote `readFile` separately honors `opts.ref` via the same `git show`
capability, fixing the old "raw at baseline" working-tree read.)

### Diff mode wiring

`DiffView.tsx` receives both sides' content from the bundle (it issues **no**
`readFile` of its own) and tokenizes each side in full via `tokenizeLines`. Full-
side tokenize preserves cross-line grammar state (multi-line strings, block
comments, template literals). For each rendered diff line,
`pickTokenLine` maps the 1-based `PatchLine.oldLine`/`newLine` to the correct token array
entry (0-based index):

- `del` lines → old-side token array (keyed by `oldLine`)
- `add` lines → new-side token array (keyed by `newLine`)
- `context` lines → new-side first, old-side fallback

Add-only files (no baseline) tokenize only the new side; delete-only files tokenize only
the old side; absent sides render plain. The existing add/delete background tints and
old/new line-number gutters are preserved. Fallback to plain diff on unsupported language,
files exceeding 256 KiB, or tokenize failure.

### Scheme reactivity

Token colours are CSS variables, so a colour-scheme change recolours `RawFile`,
`DiffView` and `FoldingView` through the apply step alone: nothing re-tokenizes
and none of them reads the scheme setting.

### Bundle shape

Shiki grammars are emitted as separate lazy chunks by Vite. Only the 8 initial grammars
are in the bundle; adding a language is a registry entry + one new grammar import.

## Explorer File Icons

The Explorer file tree renders **VS Code-style icons** to differentiate folders from files
and to show recognizable brand logos for known filetypes (replacing the earlier
`▸`/`▾`/`·` glyphs). A curated subset of [Material Icon Theme](https://github.com/material-extensions/vscode-material-icon-theme)
SVGs (MIT) is **vendored into the repo** under `src/renderer/explorer/icons/svg/` — only the
~24 icons actually rendered, not the full upstream set. `material-icon-theme` is a
dev-only dependency used to source the SVGs; there is **no runtime dependency**, and the
vendored copies plus license/version provenance are recorded in
`src/renderer/explorer/icons/ATTRIBUTION.md`.

### Color rule

File-type brand logos render in their **own published colors** (the fill is baked into the
SVG). The three theme-tinted glyphs — `folder`, `folder-open`, and the generic `file`
fallback — have their fixed fill normalized to `fill="currentColor"` at vendor time, so the
renderer tints them with the app `text-dim` token and they stay cohesive with the UI in
every colour scheme.

### Icon registry (single authoring site)

`src/renderer/explorer/icons/fileIcons.ts` is the **one place** that maps a file's base name
to a vendored icon. Adding a new filetype icon is two changes: drop its SVG under `svg/` +
add one import and one mapping entry. `resolveFileIcon(name)` is the public API and returns
an `IconId` using this resolution order:

1. **Exact lowercase filename** (`package.json` → `nodejs`, `Cargo.toml` → `rust`,
   `Dockerfile` → `docker`, `.gitignore` → `git`, …) — so project-marker files beat their
   bare extension.
2. The **`tsconfig*.json` pattern** → `tsconfig`.
3. **File extension** (`ts` → `typescript`, `tsx` → `react_ts`, `py` → `python`,
   `sh`/`bash`/`zsh` → `console`, image extensions → `image`, …).
4. The generic **`file`** fallback for everything else.

`getIconSvg(id)` returns the raw SVG markup; `isTintedIcon(id)` reports whether an id is in
the tinted set (`file`, `folder`, `folder-open`).

### Render boundary

`IconSvg.tsx` is the render primitive: it draws a vendored SVG (raw markup, injected via
`dangerouslySetInnerHTML` — the assets are trusted and repo-vendored) inside a fixed 16px
box, applying `text-dim` only when the icon is tinted. `FileTypeIcon` (resolves a filename
to its icon) and `FolderIcon` (open/closed, always tinted) wrap that primitive.

### Explorer wiring

`ExplorerPanel.tsx` renders the icons in the `Row` `prefix` slot: `DirNode` shows the
expand chevron plus a `FolderIcon` (open icon when expanded), and `FileNode` shows a
chevron-width spacer plus a `FileTypeIcon`, keeping the icon column aligned across folders
and files. Listing, selection, and reveal-scroll behavior are unchanged.

## Application Menu

The app installs a **custom Electron application menu** at `app.whenReady()` via
`electron/main/menu.ts`. This replaces Electron's default menu and is an architectural
fact because it governs which keyboard accelerators are owned by the menu vs. the renderer.

The key difference from the default: `role: 'reload'` (Cmd/Ctrl+R) is **omitted** so the
renderer's Cmd/Ctrl+R view-switch shortcut reaches the `keydown` handler in
`CockpitWorkspace.tsx`. `role: 'forceReload'` (Cmd/Ctrl+Shift+R) is retained for developer
use. All other standard menu roles and items (Edit, Window, Help, macOS app menu) are
preserved. The menu covers both platforms (macOS app menu block + Linux file/quit item).

**Cmd/Ctrl+W never closes the main window.** The renderer sees a key first and the menu gets it only when the
renderer did not `preventDefault()` it. Electron's `role: 'close'` (macOS File menu, the Linux Window menu)
carries Cmd/Ctrl+W and closes the focused window, so an unhandled Cmd+W (focus in Changes, an agent pane, once Content)
closed the single main window and `window-all-closed` quit the app. The menu has no `role: 'close'`: its Close
Window (Close on Linux) keeps Cmd/Ctrl+W and closes a secondary window (the Logs window) only; for the main
window it does nothing (`applicationMenuTemplate`, given `isMainWindow`). The red close button and Quit
(Cmd+Q; Ctrl+Q on Linux) still close and quit as before. Where the key means something, the body
handles it first: a cockpit-mux terminal's own close-window, an agent tab's close (asking while a turn runs), and
the Content panel's active tab (see "Content Panel Tabs").

Menu items belong in `electron/main/menu.ts`. Go to (⇧⌘P) and the other app chords are renderer
key handlers with no menu item (see Keyboard Shortcuts).

## Keyboard Shortcuts

The app has two application-level view-layout shortcuts, handled by a `keydown` listener
in `CockpitWorkspace.tsx`:

- **Cmd/Ctrl+E** → `choosePreset('edit')` — switch to Edit workspace layout
- **Cmd/Ctrl+R** → `choosePreset('review')` — switch to Review workspace layout

`metaKey` is used on macOS; `ctrlKey` on Linux; no other modifiers. Both call
`preventDefault()`. These shortcuts persist the chosen layout per project via
`localStorage` (existing `choosePreset` behavior). Cmd/Ctrl+R works reliably only because
the custom application menu removes the `reload` accelerator from the Electron menu (see
Application Menu above).

Cockpit mux terminal topology shortcuts are frontend commands, independent of
the selected terminal renderer: Cmd/Ctrl+T creates a window (delegated to the
unified tab strip, so it opens in the launching tab's directory); Cmd/Ctrl+D and
Cmd/Ctrl+Shift+D split right/below; Cmd/Ctrl+Alt+Arrow moves pane focus;
Cmd/Ctrl+Shift+[ / ] moves to the previous/next tab of the unified strip;
Cmd/Ctrl+W closes the selected window (asking first when it runs a harness; with focus in an agent tab's
body it closes that agent tab, asking while a turn runs; with focus in the Content panel it closes the active
Content tab, see "Content Panel Tabs"; anywhere else it does nothing, see Application Menu);
and Cmd/Ctrl+Shift+Z toggles pane zoom. `muxKeyboard.ts` reduces these chords
before xterm or WTerm can observe them, and `TerminalPanel` dispatches the same
daemon operation for both renderer choices. `byobuKeybindings` is enabled by
default (and can be explicitly disabled); with it enabled,
Shift+Arrow moves panes and the two-second Ctrl+A prefix accepts z/n/p/a
(zoom, next/previous window, literal Ctrl+A; n/p follow the unified strip order).
Inside the `terminal` panel the mux's own tab area is hidden; the unified
strip shows window identity tabs only, not topology-manipulation buttons.

The unified tab strip adds four chords, checked against every key above, the
terminal keyboard scope and the application menu's accelerators (no collision): Cmd/Ctrl+T a new
terminal at once on the active tab's host and in its folder,
Cmd/Ctrl+Shift+T the New agent dialog (inside it Alt+1..4 choose the harness, matched by the
physical digit key because Option+digit types a symbol on macOS; while a text field has the keyboard,
a layout whose Option+digit types a plain character such as `@`, `#` or `|` keeps that key for the
field), Cmd/Ctrl+Shift+J jump to the next agent tab
of the active project that needs the user (a window-level capture handler, so it
works from any panel), and Cmd/Ctrl+Shift+K "Ask an agent" about a terminal
selection (claimed only while the terminal has one). Matching is by the produced
character and ignores key repeat; none acts in a text input or while a modal dialog is
open. Cmd/Ctrl+T and Cmd/Ctrl+Shift+T are window-level capture handlers of the workspace that act
wherever the window has the keyboard and nothing else owns it (`windowOwnsCreateChord`,
[createChordTarget.ts](../src/renderer/workspace/createChordTarget.ts)): with nothing focused (the
last tab closed, a dialog or menu gave the keyboard back to nothing), on a panel host's focusable
root (a click on a part of a panel that takes no focus, such as the offline card or the empty
strip's text, lands there, outside the workspace's own element) and from a control in any panel.
They never take a key typed in a text field, inside the workspace or outside it (input, textarea,
select, contenteditable, a text box; only this workspace's agent composer and its own terminals keep
them, as before), from an open menu or while one is open, from the All projects area, from a hidden
body, or a key another handler already took or typed during IME composition; inside a terminal the
backend still owns Cmd/Ctrl+T. The workspace stays mounted while the Terminal panel is a background
tab or behind another maximized group, so a chord it takes first brings that panel on screen
(`showPanel` of the workbench controls, `revealPanel` over `activatePanel`; a panel already on
screen is left as it is, so the active group and the keyboard do not move). The full table and the per-backend scoping are in
[docs/design/unified-tabs.md](design/unified-tabs.md) ("Shortcuts").

Cmd/Ctrl+Shift+G shows the All projects area and moves the keyboard into it, or hides it and gives
the keyboard back (`useGlobalAreaShortcut`, a window-level capture handler with the same scope as
the inbox chord). While the docked Attention list is on screen, Cmd/Ctrl+Shift+A moves the keyboard
into it and back instead of opening the popover. See "All Projects Area".

The other app-level chords are renderer key handlers. Cmd/Ctrl+Shift+A opens the attention inbox
(`useInboxShortcut`), Cmd/Ctrl+Shift+H the Hosts dialog (`useHostsShortcut`) and Cmd/Ctrl+Shift+P
Go to (`useGoToShortcut`), window-level and ignored in an `<input>` and behind a modal dialog.
There is no chord per harness and none for a create dialog other than the New agent dialog
(Cmd/Ctrl+Shift+X and Cmd/Ctrl+Shift+O are not bound). Cmd/Ctrl+1..9 select a project
(`ProjectTabs`). Cmd/Ctrl+, opens Preferences and Cmd/Ctrl+Shift+L the Logs window (`AppShell`); both
go through `useAppChord` like the chords above (capture phase on the window, consumed, so a focused
terminal or agent body never sees them; no menu accelerator exists for either) but work from a text
input. Preferences does not open behind another modal dialog; Logs opens regardless (`AppChordScope`:
`inInput`, `behindModal`). The labels shown in tooltips come from `tabShortcuts.ts` (and
`useHostsShortcut.ts` for Hosts).

### Agent message box keys

The message box of a native agent pane has its own line editor (readline keys, recall of sent messages,
reverse search), the same for every harness. It lives in `src/renderer/agent/composerKeys/`: a binding
table (`bindings.ts`, per platform and key set), pure text commands (`commands.ts`, `history.ts`), one
kill ring for the window (`killRing.ts`), and one edit seam (`editSeam.ts`) that applies every edit with
`execCommand` so the platform's undo keeps working (a `setRangeText` plus `input` event where it is
missing). `useComposerKeys` runs from the composer's own `onKeyDown`; it adds no native listener.

Window-level capture handlers run before the message box sees a key, so each one that could take a key
the box claims asks `composerClaims(event)` (`composerClaims.ts`) first and stands down: the view switch
(`CockpitWorkspace`), the create chords (`TerminalWorkspace`) and `useAppChord`. The predicate is true
only for a key the current key set binds, pressed in a message box (`data-composer-input`) or its search
field (`data-composer-search`), so it never matches a terminal pane and the terminal keyboard scope,
`muxKeyboard.ts` and the Byobu prefix are unchanged.

Sent messages are main's, per project (`prompt-history:*`, every call naming its project; see DESIGN.md
"Sent-message history (persisted data)"); the renderer reads them through a cache and records a message
as it is sent. The key set (`readline` or `system`) is main's too, in the profile's database (`composer:*`), so an
older build's settings save cannot drop it. The draft a recall sets aside is kept beside the draft in the renderer's
draft store, per project and agent, so a remount keeps it. While a search previews a match the box is read-only and
nothing sends the draft under it. Interaction
design and what is not built: [design/ui-pane-keybindings.md](design/ui-pane-keybindings.md).

## Panel Focus

Activating a panel has **two distinct concerns** that are deliberately separated:
**visual focus** (which Dockview panel/tab is active) is owned entirely by Dockview
(`panel.api.setActive()`); **keyboard focus** (DOM focus, so typing/Tab/shortcuts target the
panel) is routed through one shared seam, `src/renderer/workspace/panelFocus.ts`.
Without this seam, `api.addPanel()` would make a new panel visually active but leave keyboard
focus wherever it was — the original "open a panel, can't type in it" bug.

### Focus registry (single seam)

`panelFocus.ts` maps a `PanelId` to a focus handler. It is a pure module (no React/DOM) with
three behaviors that make it robust against real ordering/threading:

- **Pending focus** — `focusPanel(id)` for a panel whose handler has not mounted yet (the
  common `addPanel` case: the active-panel event fires before the new panel's effect
  registers) records the id as pending; the handler fires the instant it registers.
- **Suppression** — `setFocusSuppressed(true)` makes `focusPanel` a no-op so the cascade of
  `setActive` calls during programmatic layout/preset application does not thrash focus.
- **Force** — `focusPanelForce(id)` moves focus even while suppressed, for explicit intents
  (project-switch restore, Ctrl+\`).

### Focusable host + per-panel overrides

`PanelHost` (`panels.tsx`) wraps every panel in a focusable root (`tabIndex={-1}`,
layout-neutral) and registers a focus handler keyed by the panel id. The default handler
focuses the wrapper **only when focus is not already inside the panel** (a containment guard,
so clicking an element inside an inactive panel is not refocused away). A panel may override
the default with its own target via `usePanelFocusOverride` (`panelFocusContext.tsx`): the
**Terminal** panel (the unified `TerminalWorkspace`) overrides to focus the composer of the
active agent tab when one is selected, and otherwise to dispatch `FOCUS_TERMINAL_EVENT`
(focusing the active pane through the existing, proven path every terminal backend listens
for), and the **Run** panel overrides to focus its command input.

### Activation wiring

`CockpitWorkspace.tsx` drives the seam at every activation site: `onDidActivePanelChange`
calls `focusPanel(panel.id)` (covers tab clicks and menu-opens), `loadLayout` wraps layout
application in `setFocusSuppressed(true)` cleared on the next animation frame, and
`restoreFocusedPanel` + the Ctrl+\` handler call `focusPanelForce`. This generalized the
former terminal-only `FOCUS_TERMINAL_EVENT` special case to all panels via their registered
handlers. `focusMemory.ts` is unrelated — it is `localStorage` persistence of _which_ panel
was last active per project, not a focus mechanism.

### Activating a panel already on screen

Dockview 4.13's `panel.api.setActive()` on the tab its group already shows renders that panel
again: the group's content container removes the panel's element from the page and appends it
back in the same task. An element taken out of the page loses the scroll position of everything
inside it, with no scroll event and no size change, so nothing inside can notice: Ctrl+\` from
another panel put an agent transcript that was following its end on its first row, and a reader
who had scrolled up lost their place. The sites that activate a
panel that may already be on screen (Ctrl+\`, the project-switch restore, the Panels menu and
the All projects area's `openPanel`) call `activatePanel` (`workspace/activatePanel.ts`): for the
shown tab it activates only the group (the same `onDidActivePanelChange`, leaving a maximized
other group first, as `setActive()` does) and for a hidden tab it calls `setActive()`. A hidden
tab is detached while hidden by the default `onlyWhenVisible` renderer and appended again when
shown, after layout has run: the agent transcript's size observers see it come back and re-pin a
transcript that was following its end, but nothing restores a reader's place there (the reset to
the top was measured with the re-pins removed; it applies to every panel's scroll positions). Tested in `activatePanel.test.tsx`,
`globalAreaWorkspace.test.tsx` and `scripts/screenshots/verify-agent-scroll.mjs`.

### Revealing a panel without focus

A programmatic reveal that must not take the keyboard (a terminal's `cockpit open`
showing the Content panel) does not use `panel.api.setActive()`: it activates the
panel's group and emits `onDidActivePanelChange`, whose handler writes the focus
memory unconditionally and calls `focusPanel`, and `withFocusSuppressed` silences only
the last. `src/renderer/workspace/panelReveal.ts` makes the panel the visible tab of
its own group with `group.model.openPanel(panel, { skipSetGroupActive: true })`: no
activation event, so the registry, the focus memory and the `lastActivePanelId` guard
are untouched. It declines when showing the panel would hide the Terminal or the group
in use, because Dockview's default renderer detaches a hidden tab's DOM and drops focus
with it. See Terminal Callback Socket, "Showing Content without moving keyboard focus".
`PanelHost`'s root carries `data-panel-id` so tests and DevTools can see which panel
holds the focus.

### A terminal's own focus follows its selection, not its geometry

The Cockpit mux panel (`terminal/TerminalPanel.tsx`) moves the keyboard to the daemon's selected
pane on its own (next frame and at 75 ms) so a restored topology takes real keyboard ownership.
That effect is keyed on WHICH pane is selected (the shown window's id and the selected pane's
key), never on the window object. Every topology read whose panes changed size replaces the
window object: leaving a maximized group, a window resize or a panel drag resizes the panes, and
the next read (the poll, every 500 ms) carries new `cols`/`rows`. Keyed on the object, the effect
took the keyboard back from the panel the user had just focused (Show in Content after a declined
`cockpit open` ended in the terminal). A read with the same content and a newer revision already
keeps the object (`reconcileMuxTopology`); geometry is real content, so the effect must not
depend on it. Tested in `terminal/muxGeometryFocus.test.tsx` (the reliable guard); the maximized case of
`tests/e2e/callback-open.spec.ts` shows it only intermittently.

### Panel group header actions

A panel's actions render in its Dockview group header, not in a row of its own
([design/ui-ux-revamp.md](design/ui-ux-revamp.md), "One header row per panel group" and
"Terminal strip"):

- **The slot belongs to the panel.** `PanelHost` creates one detached element per panel (the
  header slot), registers it by panel id in `workspace/panelHeaderSlots.ts`, and provides it
  through `PanelHeaderSlotProvider`. A panel wraps its actions in `PanelHeaderActions`
  (`ui/headerActions.tsx`), which portals them into the slot: they stay in the panel's React
  tree, so handlers, stores and context are the ones the panel already uses. Without a slot (a
  panel mounted outside a host, as in most tests) the same actions render as an inline row.
  `HeaderActionsShownProvider` hides the actions of a kept-mounted body that is not shown
  (Content's inactive file tabs).
- **The group header shows the active panel's slot.** `GroupHeaderActions` is Dockview's
  `rightHeaderActionsComponent`; it looks up the active panel's slot and moves that element into
  the header (`MovableActions`, a DOM append: nothing remounts), followed by the group's
  Maximize/Restore control. A panel moved to another group is taken by the new group's header and
  released by the old one in the same commit, in either order: each `MovableActions` removes the
  slot only from the host it appended it to and only while it is still there (a layout-effect
  cleanup; React runs every layout cleanup of a commit before any layout setup), so the old group
  never pulls it out of the new header.
- **Collapse is measured, never clipped.** The header measures the room left after Dockview's
  tabs (their natural scroll width) and the fixed controls; when the slot's natural width does
  not fit, the slot moves into a popover behind a "More … actions" button. A slot marked
  `data-header-fill` (the terminal's tab strip) takes the free width instead and never collapses;
  it collapses its own pane actions the same way, inside the strip.
- **Focus and activation.** Focus inside the slot counts as inside the panel: `PanelHost`'s
  default focus handler leaves it there, and `TerminalWorkspace` treats keys and focus in its slot
  as its own. Focus entering the slot activates the panel's group (`group.api.setActive()`), as
  Dockview does for focus entering the panel body, so `onDidActivePanelChange`, the
  `lastActivePanelId` guard and `panelReveal` behave as before; the header is outside the body
  element, so without this a header control would act on a panel whose group is not active.
- **Terminal pane actions.** `TerminalWorkspace` owns one more detached element, the strip's
  actions slot (`workspace/stripActionsSlot.tsx`), and hands it to the mux `TerminalPanel` on
  screen, which portals its pane actions there (`StripPaneActions`): Reset terminal (detach the
  active tab's terminal, then re-acquire it so the daemon pane reattaches fresh,
  `terminalRegistry.reset`) and Sessions. The handlers are the ones the panel's own toolbar uses.

## Unified Terminal and Agent Tabs

The `terminal` dock panel (title "Terminal", id kept so saved layouts load) renders
`TerminalWorkspace`: one tab strip whose tabs are terminal tabs of the active backend or
agent tabs (native Claude, Codex, Pi or Antigravity sessions, local or remote), and one body per tab
below it. The separate Agents dock panel, its own strip and its per-launch consent dialog
are retired. The strip and tab model are FR-16 and NFR-8, the native agent pane FR-24. Requirements are U1 to U13 in
[docs/requirements/unified-tabs.md](requirements/unified-tabs.md); the lifecycle diagrams,
the full ownership table and the cross-process sequences are in
[docs/arch/unified-tabs.md](arch/unified-tabs.md); the implementation detail is in
[docs/design/unified-tabs.md](design/unified-tabs.md). Which harness capabilities an agent tab
turns into controls, and the rules for adding one, are in
[docs/design/agent-pane-controls.md](design/agent-pane-controls.md); the full per-harness inventory
of SDK and protocol surfaces with the cockpit's support state for each is in
[docs/design/agent-harness-inventory.md](design/agent-harness-inventory.md).

### Diagram

Components and data flow (as built:
[src/renderer/workspace/useUnifiedStrip.ts:253](../src/renderer/workspace/useUnifiedStrip.ts#L253),
[src/renderer/workspace/terminalTabsSource.ts:58](../src/renderer/workspace/terminalTabsSource.ts#L58),
[src/renderer/workspace/TerminalWorkspace.tsx:106](../src/renderer/workspace/TerminalWorkspace.tsx#L106),
[electron/main/agent/ipc.ts:228](../electron/main/agent/ipc.ts#L228),
[electron/main/agent/brokerManager.ts:421](../electron/main/agent/brokerManager.ts#L421),
[src/renderer/workspace/handoff.ts:36](../src/renderer/workspace/handoff.ts#L36)):

```mermaid
flowchart TB
  subgraph main["main process"]
    CONS["consent.ts<br/>(realpath, agentConsent)"]
    AM["AgentManager<br/>(status per host)"]
    NOTE["notify.ts"]
    SM["SessionManager<br/>(soft disconnect)"]
  end
  subgraph renderer["renderer"]
    SRC["TerminalTabsSource<br/>(mux)"]
    HS["harnessStore"]
    WT["workspaceTabsStore"]
    STRIP["useUnifiedStrip + UnifiedTabStrip"]
    WS["TerminalWorkspace<br/>(bodies kept mounted)"]
    ATT["attentionStore"]
    HO["HandoffHost"]
    TI["terminalInput.typeAtPrompt"]
    PR["PaneRenderer"]
  end
  SRC --> STRIP
  HS --> STRIP
  WT <--> STRIP
  STRIP --> WS
  AM -->|"evt:agent-status"| ATT
  ATT --> STRIP
  WS -->|"agent:start / restart"| CONS
  WS --> HO
  HO --> TI
  TI -->|"PaneRenderer.paste"| PR
  ATT -->|"agent:notify-need"| NOTE
  SM -->|"evt:status"| WS
```

### Ownership and invariants

- **The strip owns identity, order and selection only.** A `TabKey` names a terminal tab
  (`backend`, the backend's session `epoch`, the backend tab `id`) or an agent tab (an agent
  id). `workspaceTabsStore` holds the saved order and the active key per project
  (`localStorage` `agent-cockpit:tabs:<projectId>`, separate from the layout key). Terminal
  state stays in the terminal stores (`terminalsStore`, `muxTopologyStore`, both per project)
  and agent identity in `harnessStore`. On the Cockpit mux an agent may also be placed in
  a terminal window's split: the daemon owns that placement and main's agent-pane report says
  whether it is live or ended (see "Agent panes and daemon residency"); the agent's key and slot in
  the strip do not change. The strip is the pure derivation
  `composeStrip(saved, sources)`
  ([src/renderer/workspace/workspaceTabsStore.ts:65](../src/renderer/workspace/workspaceTabsStore.ts#L65)):
  the saved order filtered to live keys, then new keys appended. A saved key is dropped only when
  every source that owns its namespace is authoritative (loaded and connected), so a backend's
  sync can never remove an agent tab and a loading or disconnected source removes nothing.
- **One adapter, reading stores.** `TerminalTabsSource` (list, select, create in a directory,
  rename, close, subscribe; optional harness health) is implemented once, for the mux
  (`muxTabsSource`); it reads the project's topology store, never a mounted component. The
  daemon keeps owning terminal lifecycle, naming and splits. A saved `term:` id of a retired
  backend from an older build is owned by the home terminal source like every non-off-home
  `term:` id, so it is dropped once that source is authoritative (`useUnifiedStrip.ts`); agent and
  off-home ids are untouched.
- **Bodies are kept mounted.** Every opened body stays mounted and inactive bodies are hidden, so
  component-held state (the mux's issued-key bookkeeping, an agent pane's slot) survives a
  switch. A hidden host measures 0x0, so a mux terminal fits only with a non-zero container
  (`terminalRegistry` `fitTerminal`) and skips a resize equal to the last size sent
  (`lastGeometry`): a hidden body never shrinks its pane or SIGWINCHes its app.
- **Agent pane rendering: per-keystroke state never renders the transcript.** `AgentPane` owns the
  composer's draft (`draftStore`) and, through `useFileMentions`, the caret, so every key typed renders
  the pane (twice: the draft, then the caret read after it). The transcript of a long session is
  thousands of nodes (every activity row's collapsed detail stays in the DOM, `hidden`), and each
  render of an assistant message serializes its blocks again (`RenderedMarkdown`'s `outerHTML` per
  block); rendering it on every key cost about 25 ms (production React) to 40 ms (development React)
  a key at 150 rows. So `Transcript` and its rows (`Message`, `UserTurn`, `ActivityGroup`,
  `ActivityRow`) are `memo` components ([src/renderer/agent/Transcript.tsx](../src/renderer/agent/Transcript.tsx)),
  and the pane passes them only stable props: `links` and `rewind` are memoized from values that change
  only with the view, their callbacks (`onOpen`, `onRewind`) are `useStableCallback`s (one identity,
  the latest closure), and `onEarlier` is a `useCallback`. An event re-renders only the rows whose
  entry it replaced: the fold keeps every other entry object, and since the segmentation rebuilds the
  `items` arrays and the `nested` map on every transcript render, `ActivityGroup` and `ActivityRow`
  compare their items, and the items under them, by identity (`sameSubtree`, recursively). Markdown is parsed
  only when a message's text changes and once more when its streaming ends (`renderDoc` runs in an
  effect keyed on the source and the streaming flag), never on a re-render. A new prop to `Transcript`
  must be stable across a keystroke, or typing renders the whole transcript again; the `rewind` prop
  still changes when what holds a rewind does (a turn starts or ends). Regression check:
  [src/renderer/agent/transcriptRenders.test.tsx](../src/renderer/agent/transcriptRenders.test.tsx) and
  the held-then-offered case of [src/renderer/agent/rewind.test.tsx](../src/renderer/agent/rewind.test.tsx).
- **Consent lives in main.** `agentConsent` (`{claude, codex, pi, agy}` of resolved real paths) in the app
  settings file is written only by `consent.ts`; `settings:set` strips the key from any renderer
  patch. `agent:start`, `agent:restart`, `agent:reload` (a typed `/restart`), `agent:change-directory` (a typed `/cd`), every harness terminal
  window and Resume of a recovered harness window resolve the directory with `realpath` once
  (`consentedRoot`), refuse an unapproved one with `agent-consent-required` before anything is spawned
  or moved, and start the harness in the resolved path. A `/cd` is a restart of the session under the
  same agent id in the new directory, resuming it; the tab memory and the window record's directory
  follow (see [docs/design/agent-pane-controls.md](design/agent-pane-controls.md) "Change directory"). Nothing is written to a harness's own configuration.
- **A remote host's earlier sessions are read on the host.** `agent:list-sessions` for a remote project
  runs the helper's `agent-threads` (Codex: a throwaway app-server asked only for `thread/list`; Claude: the
  host's own transcript files) and `agent-history` replays a Claude conversation there (read from the
  transcript's tail, bounded by the tail rather than the file; a failed read is a typed reason the resumed
  pane names, see [docs/design/unified-tabs.md](design/unified-tabs.md) "Resume history replay"); this machine's files
  are never consulted, and listing never starts a harness or writes trust. Renaming a remote Claude session
  is also done there: `agent-rename` appends the SDK's custom-title line to the host's existing transcript
  (its only write; a session with no transcript yet keeps the title until a turn has been saved). See
  [docs/design/unified-tabs.md](design/unified-tabs.md) "Launch and consent".
- **Scoped Codex discovery uses a separate helper command.** `agent-profile-resolve` resolves a private
  home on the host and returns its canonical path and directory identity. `agent-profile-threads`
  rechecks that binding before starting a short Codex app-server. The subprocess gets the bound
  `HOME`, `CODEX_HOME`, and XDG roots, plus a small allowlist of host environment variables.
  The helper pins Codex's SQLite and log locations within the profile, requests only `thread/list`,
  verifies the binding again before returning sessions, and advertises no session actions. The existing
  `agent-threads` command uses the unprofiled environment.
- **Native launch profiles scope harness state on the selected host.** Local and SSH launches use
  the same host-side profile resolution. The named binding scopes the harness-specific account and
  session paths, including earlier-session discovery. An unprofiled launch keeps the ordinary host
  paths. See [Native agent launch profiles](design/agent-launch-profiles.md) for selection,
  provisioning, and the five harnesses' sign-in paths.
- **Launch profile settings live in the app database.** The registry stores definitions, the app default,
  and a generation that changes when an entry's home changes or the entry is recreated. Project
  overrides use project-scoped metadata. This keeps the settings outside the preferences JSON rewritten
  by older apps. A stored override whose profile was removed remains visible for recovery and never
  resolves to a different profile. Preferences edits the registry and Manage projects selects the
  project default. A save compares the values shown by the editor with the current database values.
  For an explicit project choice it also compares the selected profile's generation.
- **Named-window facts use separate SQLite storage.** Each record pins the project, host, profile
  generation, canonical home, and host directory identity. The ordinary window table and the legacy
  resume files stay outside this path. The scoped binding resolver uses the selected host helper
  and rechecks the settings after that request. On restore it verifies the saved profile generation
  and directory identity before reusing the binding. Turns, session IDs, and close records for a named
  window update SQLite. Named windows use the project tab strip without legacy mux placement.
- **Codex brokers can be scoped by launch home.** A scoped broker start carries the host's previously
  resolved home binding. The helper rechecks it and applies the same state locations as scoped discovery.
  It derives its broker namespace from the app profile, canonical path, and directory identity. Scoped
  list, attach, stop, and collection use that derived namespace. Legacy clients continue to address the
  unprofiled namespace. The broker rechecks the home binding before attach, session-ID updates, and
  incoming requests. Session-ID updates from a named view carry the broker's start time so a delayed
  update cannot reach its replacement. Stop remains available if the home was moved. A running harness owns its process
  state, so stop the broker before moving its trusted profile home. Restore and attachment use broker
  namespaces from saved windows. Duplicate-session checks, recorded approvals, and model choices use
  those namespaces. For a named Codex start, the launcher previews the selected host and home and main
  checks that preview again before starting the broker. The broker's window binding is reserved in SQLite
  first. A fork reserves another window using the source binding, even if the project's default changed.
- **Codex account readiness is read inside the named home.** The preview asks `account/read` through
  a short-lived app-server in that home. The helper reports readiness and whether a ChatGPT account
  is present. The renderer uses that status for the selected home. Scoped app-server
  processes select Codex's file credential store under their bound `CODEX_HOME`. [Codex credential storage](https://learn.chatgpt.com/docs/auth#credential-storage)
- **Named Codex sign-in runs on the selected host.** New agent starts Codex's ChatGPT device flow
  in the bound home. The requesting window receives the one-time display code and opens the fixed
  ChatGPT verification page. Codex stores the subscription credentials in its profile. The host
  coordinates sign-in and Codex processes through a shared profile lock. The launcher checks for a
  ChatGPT account in a new scoped app-server after device sign-in completes. [Codex device authentication](https://learn.chatgpt.com/docs/auth#preferred-device-code-authentication-beta)
- **Codex trust follows the named home.** `agent-profile-trust` reads the selected home's effective
  Codex configuration. The broker recomputes that plan before launch and honors a recorded rejection
  in the selected profile. The attached view uses the trust record from the broker that launched Codex.
  The named start specification carries no caller-supplied trust override.
- **A resume reattaches to the live session that holds the harness session (one writer).** Codex lets
  one `codex app-server` write a thread, Claude refuses nothing (two processes would interleave one
  transcript), and a session's broker keeps running after its view detaches, so `BrokerAgentManager.start`
  with a `resume` of any harness first asks the project's helper (`agent-list`) for the oldest live,
  not-ended broker of the same harness and session id on the host, for Claude and Codex whatever its directory (a
  `/cd` moves it; Pi's must match too),
  whichever project's tab it is (a
  moved or imported window keeps its origin project), and attaches to it instead of launching a second one
  (`liveHolder`, [electron/main/agent/brokerManager.ts:795](../electron/main/agent/brokerManager.ts#L795)); a
  holder another project owns refuses the start. A helper that cannot be asked, or no match, launches as before
  (agy: refused, fail closed, see below); a launch codex still refuses
  ("already has an active writer") shows a plain message, codex's own text going to the log
  ([electron/main/agent/host/codex/adapter.ts:165](../electron/main/agent/host/codex/adapter.ts#L165)).
  Detail: [docs/design/unified-tabs.md](design/unified-tabs.md) "Launch and consent".
- **The Claude Agent SDK is downloaded by the user into the app's profile; the package carries none of it.**
  The SDK is a devDependency (types, tests, `npm run dev`); the main bundle keeps it external and
  `electron-builder.yml` excludes it and its per-platform packages (docs/BUILD.md "Claude Agent SDK: not
  packaged; downloaded by the user into the app's profile"). The packaged app loads only
  `<userData>/sdk/<version>/sdk.mjs`, by its file URL (`loadClaudeSdk`,
  [electron/main/agent/claudeSdk/loader.ts](../electron/main/agent/claudeSdk/loader.ts)), so a copy installed
  anywhere else on the computer is never used. `ClaudeSdkInstaller`
  ([electron/main/agent/claudeSdk/installer.ts](../electron/main/agent/claudeSdk/installer.ts)) installs it:
  main's own dialog first, the bytes verified against the pinned integrity and the registry's, the tarball read
  by a small checked reader, unpacked beside the target and renamed into place. Every Claude launch ensures it
  in `prepareLaunch` (an explicit start may ask; a restore never does), and a view of a running Claude broker
  attaches only once it is installed. The SDK runs only in the app's main process on the user's computer; a
  remote host runs only the `claude` CLI under the helper. Detail:
  [docs/design/agent-pane-controls.md](design/agent-pane-controls.md) "Claude Agent SDK download".
- **The Claude CLI is the host's own; the app ships none.** The helper's broker runs the `claude` it finds on the login PATH of the
  host the session runs on (this computer's through the PATH `bootstrapPath` imported, a remote host's through
  its login shell), so a remote host needs Claude Code installed there. Every Claude start names the floor
  `minVersion: CLAUDE_MIN_VERSION` ([src/shared/agent/claude.ts](../src/shared/agent/claude.ts)), the pinned SDK's
  `claudeCodeVersion`, which the helper requires for Claude, and `agent-start` runs `claude --version` under the
  broker's own environment (`claudeEnv`; from `/`, its own process group, 15 s and 4 KB at most) BEFORE it looks for
  the binary in any other way, refusing a missing, unreadable or older CLI with fixed words and no path
  (`checkClaude` in [remote-helper/agent_cmds.go](../remote-helper/agent_cmds.go)). Main turns them into the tab's
  text naming the host (`claudeRefusal` in
  [electron/main/agent/host/claude/refusal.ts](../electron/main/agent/host/claude/refusal.ts)), and an older
  helper's refusal of the field into "reconnect the project to update it". An attach to a broker that already
  runs asks no version: that binary keeps running whatever the host has since. In main the SDK is given the bare
  name `claude` as its executable (`CLAUDE_EXECUTABLE`; with none it looks for its own platform package and
  throws), which it never runs: its process is the broker's view (`brokerProcess`). This computer's launcher
  availability (`ClaudeAdapter.probe`) is first the SDK's install in the app's profile ("SDK not installed",
  with Install in the launcher, on every host), then `claude --version` on the PATH against the same floor, then
  the sign-in (`claude auth status`).
- **Pi is a third harness under the same broker, a writer with no approval step.** `pi --mode rpc` runs as
  the child of the helper's broker on the session's host, local or remote, started with the typed spec fields
  `toolAccess` and `minVersion`; the helper builds the argv (`--mode rpc --session-id <uuid>`, plus
  `--tools read,grep,find,ls --no-mcp --exclude-tools bash,edit,write` for read-only), removes the loader and
  outer-session variables from Pi's environment, and refuses the start before any broker exists when `pi`
  is missing, older than 1.10.0 or its version is unreadable (`checkPi` in
  [remote-helper/agent_cmds.go](../remote-helper/agent_cmds.go)). Pi's command answers go to the attached view
  only, never into the ring file, so nothing Pi answers (its model object holds the endpoint and can hold
  headers) is stored on the host's disk. In main, `PiRpc` (JSONL framing, answer matching by id and nonce,
  timeouts, and the allowlist of fifteen command types: the model picker's `get_available_models` and
  `set_model`, the thinking picker's `set_thinking_level`, the `/` list's `get_commands`, `compact`, Send now's
  `steer`, the usage meter's read-only `get_session_stats`, and the shell escape's `bash` and `abort_bash`
  included:
  [electron/main/agent/host/pi/rpc.ts](../electron/main/agent/host/pi/rpc.ts)) and `PiAdapter`
  ([electron/main/agent/host/pi/adapter.ts](../electron/main/agent/host/pi/adapter.ts)) map Pi's events onto the
  pane's, project the model to id, provider, name and context window, log no payload, and read the session's
  recent history through the helper (`agent-history pi`, the bounded tail reader with path checks). Every start
  takes the tool level from the session's permission record (no record: full; unreadable: read-only with a
  notice), a level change is a restart of Pi on the same session by `BrokerAgentManager.setToolAccess`, and a
  read-only session in which a tool outside the read set appears is stopped with a warning. Starts of one Pi
  session id are serialized in main and the live-holder lookup covers Pi, Pi itself refusing nothing. Detail:
  [docs/design/agent-pane-controls.md](design/agent-pane-controls.md) "Pi tool access" and
  [docs/design/unified-tabs.md](design/unified-tabs.md) "Launch and consent", "Resume history replay".
- **Grok is a fifth harness under the same broker, behind the same ACP proxy with its own allowlist row.**
  `grok agent stdio` runs as the child of the helper's broker
  (`remote-helper/agent_grok.go`, `agent_acp_grok.go`); main's `AcpClient` and `GrokAdapter`
  ([electron/main/agent/host/grok/adapter.ts](../electron/main/agent/host/grok/adapter.ts)) speak to it through
  grok's row of the per-harness tables (a harness with no row is sent nothing). Ownership is unchanged: the helper
  holds the session, its turn state, its background set and the turns grok starts by itself; main owns consent, the
  tab memory, the permission record (Ask only, set by the helper through grok's environment at start), the
  one-writer decision between agent tabs and grok terminal tabs of every project on the host, and the restore; the
  renderer renders. Grok also keeps its terminal tab ("Open in terminal"), with no switch between the two views.
  Detail: [docs/design/agent-pane-controls.md](design/agent-pane-controls.md) "Grok levels and controls",
  [docs/design/unified-tabs.md](design/unified-tabs.md) "Creating a tab" and
  [docs/design/agent-harness-inventory.md](design/agent-harness-inventory.md) "Grok".
- **Antigravity (agy) is a fourth harness under the same broker, behind the helper's ACP proxy.** `agy acp`
  runs as the child of the helper's broker, which owns its turn and session state and replays it to a view that
  attaches (`remote-helper/agent_acp.go`); main's `AcpClient` and `AgyAdapter`
  ([electron/main/agent/host/agy/adapter.ts](../electron/main/agent/host/agy/adapter.ts)) speak to it. A new
  session launches under a `pending-` id until agy answers `session/new`; a restore, a restart and a level change
  name agy's own session id at launch and `session/load` it; an agy view always attaches from the ring's start.
  Only a new session takes the Preferences default (the shipped one is Auto, a profile that stores none reads Ask; set by
  `session/set_mode` where the session lists it, else Ask with a notice). A resume from the picker or an ended pane (a new agent id
  naming an existing agy session) starts at Ask and records Ask for that agent id; a restart, a restore, a
  reattach and a level change take the level from the agent id's own permission record (`{ agyLevel }`; no record
  or an unreadable one: Ask, never the Preferences default), and never write it. Skip permissions is the launch flag
  (`allowBypass`), entered and left by a restart on the same session (`BrokerAgentManager.setAgyLevel`), and shown
  for a live process from the helper's listing only. The single-writer lookup for agy (`agyStartDecision`) is per
  host and per session id, of any project and any directory, the same for a start, a restart and a restore, and
  fails closed: a listing that cannot be read refuses a resume, restart or restore, a holder in another project's
  tab or another directory is refused, and starts of one agy session id are serialized. A tab is halted on agy's
  -32002 to its load only by the adapter's typed `sessionGone()`, and only when the helper answered the listing
  then. A stop main asks for that reached SIGKILL is told once, from the helper's stop record, on the tab's next
  view. agy has no terminal view. The pane offers agy's `/` list (`available_commands_update`, typed commands sent as
  text, `/goal` refused), the model and thinking pickers (`session/set_config_option` for `model` and
  `thought_level` only, offered when the helper's state line names `configIds`; the `mode` inside every
  `configOptions` is a mode report under the same rule), the context meter (`usage_update`, no cost) and the plan
  (the `update_steps` tool call). A model or thinking pick agy took is the app's memory, not agy's: kept in
  `userData/agy-session-choices.json` by agy's session id
  ([electron/main/agent/host/agy/choices.ts](../electron/main/agent/host/agy/choices.ts), configured once by
  `electron/main/agent/index.ts`) and set again after a load, since agy forgets it in a new process. It also offers
  Send now (a second `session/prompt` while one is open, taken once its "prompt started" frame came, refused while
  anything else holds the turn; the turn runs until the last open prompt ended), images (`image` blocks before the
  text, only when `initialize` announces `promptCapabilities.image`) and `@` file mentions (the helper's
  `agent-files` search; a file a search of the view offered and the message names goes as a `resource_link` with a
  `file://` URI inside the session's directory; a typed path is text), with no ACP method beyond the session's own. The
  earlier-sessions list, plan limits and Fork each go through a helper command rather than a session's connection:
  `agent-threads agy` (`session/list`) and `agent-fork agy` (`session/fork`) run a short `agy acp` of the helper's own,
  and `agent-usage agy` runs `agy usage --json` (outside ACP) in a temporary directory; the list only for a directory
  approved for agy, the limits as the existing `limits` event for the model's group, read only while the host's
  `harness.yaml` names an agy limit and through main's one reader per host (`AgyUsageReader`, owned by
  `BrokerAgentManager` and handed to each agy view as `broker.agyUsage`: every view of every project on that host
  shares one read, at most one a minute), and a fork as a new agent id loading agy's new session by id, always at Ask
  (`BrokerAgentManager.fork`, `ForkState.byId`). Detail:
  [docs/design/agent-pane-controls.md](design/agent-pane-controls.md) "Antigravity (agy) levels".
- **A typed `!command` runs only through its own op, after a confirm.** Where a session reports
  `capabilities.shell` (Codex `thread/shellCommand`, Pi `bash`), the pane asks a per-command confirm and its Run
  calls `agent:shell` ([electron/main/agent/ipc.ts](../electron/main/agent/ipc.ts)), which requires
  `confirmed: true`, checks the command (`checkShellCommand`,
  [src/shared/agent/shell.ts](../src/shared/agent/shell.ts): one line, no control or invisible character), a live
  project, an attached session and `consentedRoot`, then sends the host's additive `shell` op (`HOST_PROTOCOL`
  unchanged; `parseCommand` checks the command again). The host runs it as a turn of its own and refuses it while
  a turn runs; the `send` op stays text, so nothing queued, restored or written by a model runs a command. The
  command runs without a sandbox, so Pi's read-only level refuses it. Claude and an older host have no
  `capabilities.shell` and send a typed `!` as text. Detail:
  [docs/design/agent-pane-controls.md](design/agent-pane-controls.md) "Shell escape".
- **The helper holds an Antigravity (`agy`) session behind an ACP proxy.** The helper accepts the harness `agy`: `agy acp`, plus `--dangerously-skip-permissions` only when the
  spec's `allowBypass` is set, never `agy login` and never a session argument. The spec refuses `resume`,
  trust fields, `toolAccess`, `minVersion` and `forkFrom`, and takes as its session id only a lowercase UUID
  (with an optional `pending-` prefix for a new session), because agy makes the id and the broker loads it over
  ACP. The environment loses the loader variables and the ten `ANTIGRAVITY_*` variables of an outer agy session
  (`agyArgv`, `agyEnv` in [remote-helper/agent_spec.go](../remote-helper/agent_spec.go)). The broker runs agy
  behind `acpProto` ([remote-helper/agent_acp.go](../remote-helper/agent_acp.go)), the ACP counterpart of
  Codex's `codexProto`: it reads every line with its keys matched exactly and only the six JSON-RPC top-level
  keys (a line Go and `JSON.parse` would read differently, or one from agy that could pass for a broker
  `{"type":…}` frame, is replaced, from agy, by an error frame, and refused from a view), matches ids by value,
  caches `initialize`, rewrites request ids, and forwards from a view only `initialize`, `session/new`,
  `session/load`, `session/prompt`, `session/set_mode`, `session/set_config_option` (for `configId` `model` or
  `thought_level` only, `acpAgyTable.configIDs`; never `mode`) and the `session/cancel` notification, each with its
  top-level params rebuilt from the checked fields (the broker's resolved directory, the bound session, no MCP
  servers, no `_meta`, form questions only, no `auto` mode, a config value of at most 256 bytes with no control
  character). The prompt content and a view's answer to agy pass as
  sent, checked only for exact keys at every depth. It refuses an `initialize` that offers file-system, terminal or terminal sign-in capabilities,
  a session request whose `cwd` is not the broker's directory or that names MCP servers or extra
  directories, a second session, a request for another session or before one is bound, and a load while a prompt
  is open or a load or new is in flight. Several prompts may be open at once (Send now). It writes the session's
  state as `_cockpit/*` ring frames (prompt started and ended, load started and failed, session ready, request
  answered; a "prompt started" frame records the text blocks as sent and every other block reduced to its type and
  short naming fields, never an image's data: `acpRingPrompt`) and sends a
  `_cockpit/session_state` line on every attach and after every gap, its session-ready payload kept current by
  agy's mode and config updates and config answers, with the `mode` config option and `modes.currentModeId` kept as
  one (whichever agy reported last), and naming the config ids it forwards (`configIds`). agy's permission and question requests raised during a prompt are replayed to a later view
  until answered or the last prompt ends; one raised outside a prompt goes only to the attached view, is
  answered only by it, and is declined when no view is attached or that view detaches; one it cannot keep (over the waiting or the frame limit)
  is declined at once. An open prompt keeps a detached broker from being reaped for idleness, up to
  24 hours (`acpOpenPromptMaxIdle`); when agy exits the proxy ends its open prompts and forwards
  nothing more. Every stop first cancels open
  prompts and waits up to the default stop wait; a stop that reaches SIGKILL leaves a stop record that
  `agent-list` reports under `stopRecords` and `agent-collect` prunes after 7 days, with unreadable records and
  leftover temporary files. The listing,
  the broker's meta and the state line carry agy's data directory (`<HOME>/.gemini/antigravity-cli`). Main starts
  and views it as the bullet "Antigravity (agy) is a fourth harness" above says. Outside any broker, the helper's
  `agent-threads agy`, `agent-fork agy` and `agent-usage agy`
  ([remote-helper/agent_agy_oneshot.go](../remote-helper/agent_agy_oneshot.go)) start a short process of their own:
  `agy acp` limited to `acpOneShot` (`initialize`, `session/list`, `session/fork`; agy's own requests answered
  "method not found"), or `agy usage --json`; each with a time limit, its stderr discarded, its refusals told by code
  only, and its output reduced to the fields main reads (no account name or credential).
- **A project remembers its agent sessions; the helper only holds them.** A session's broker ends itself
  when no client is attached and nothing happens for its idle period, and can die with its host; the
  helper then lists nothing for it. Which agent tabs a project has is therefore the app's own memory, in
  main: the `tab` mark and the harness, directory, harness session id, title and restore bounds in the
  entries of `agent-windows.json` (version 2, keyed by host id and agent id with the project as a field;
  [electron/main/agent/agentWindowFacts.ts](../electron/main/agent/agentWindowFacts.ts)), read under the
  host the session runs on: the project's home host, or another host the project is present on
  (`on(hostId)`; see "Agents on Any Host"). The older builds' `agent-pane-resume.json`
  ([electron/main/agent/resumeFacts.ts:51](../electron/main/agent/resumeFacts.ts#L51)) is imported once (never
  written by the import), mirrored for home-host entries only (an entry under another host is never written;
  only an agent whose entry left is removed) and reconciled at start by a canonical hash in
  `agent_cockpit_model_meta`: what an older build added comes in, a missing entry removes nothing, and at every
  start the session id and `conversed` an older build learned for a known entry are merged. A new host id under the
  project's unchanged typed address (an `~/.ssh/config` change) moves its entries and records to it; a changed
  address leaves them on their host (a log line). A newer version-2 file is read only: never kept aside or rewritten,
  and nothing is saved to the old file or the window records under it. Every agent tab is also a window record
  (`agent_cockpit_windows`, written only by `WindowRegistry`,
  [electron/main/agent/windowRegistry.ts](../electron/main/agent/windowRegistry.ts); `windows:list`,
  `evt:windows-changed {projectId}`): membership, which the renderer's strip keeps whatever a listing says and
  only a close removes. Sessions are addressed by `(hostId, agentId)` in `BrokerAgentManager`; a broker's
  stored project id is only an origin label, ownership is the record's project, and `liveHolder` matches per
  host with no project filter, so a new start that resumes a session another project's tab runs is refused
  (the automatic restore and a tab's Restart stay project-scoped). Records leave with their tab memory: a close,
  or the restore's forget. The helper is asked only what it still runs and to start a session; no tab, panel or order
  state is in a broker's metadata, the helper protocol or any Go code. On a project's own `connected`
  edge, `SessionRestorer` ([electron/main/agent/restore.ts:135](../electron/main/agent/restore.ts#L135))
  runs one pass per connection in the BACKGROUND, started by the first of `agent:list`,
  `agent:status-watch` and `agent:panes-reconcile` and awaited by none, so the agent tabs appear at once
  (the pass stays per project connect; its `agent-list` is shared by the passes of one helper that ask
  together: every project of a remote host, or every local project, `SharedListing` in
  [electron/main/agent/sharedListing.ts](../electron/main/agent/sharedListing.ts), each keeping its own sessions):
  each remembered session whose broker is gone is started again under its **own agent id**,
  resuming the harness's session (the saved order, the tab's name, the permission record and a mux pane
  are keyed by that id and so apply again), through `BrokerAgentManager.revive` with `consentedRoot`
  ([electron/main/agent/brokerManager.ts:678](../electron/main/agent/brokerManager.ts#L678)). Nothing is
  sent to the harness and no tab is activated. A Claude or Codex session's effort is set again once its new
  view lists it (`reapplyEffort`, from `userData/agent-efforts.json` by agent id, as on a restart and a `/cd`):
  Claude keeps a chosen effort only in the binary that took it, so the resumed binary would run the model's own
  level; one the new view does not list is not set, and the pane says so. Until its start settles the session is `restoring`
  (an additive `restoring: true` on its snapshot and per-host status, link `connecting` underneath, a mux
  pane reported `live`): its tab shows "Restoring…", and main refuses a Restart, a Close and a resume of
  the same harness session meanwhile; on settling, main looks at it again (`recheck`) and the usual
  push turns the tab running or not running. A session the helper still runs is attached to, a harness
  session another running broker holds is never started a second time, an unapproved directory starts
  nothing and writes nothing, and a start that fails, or a harness the helper reports ended, leaves the
  tab listed not running with the reason and is not retried by itself. The idle period is a launch
  argument of a new broker (Preferences → Agents → "End idle sessions after", `idleMinutes` in the launch
  spec, omitted at the default so an older helper is unaffected); it is the only thing about this the
  helper is told. Detail: [docs/design/unified-tabs.md](design/unified-tabs.md) "Remembered sessions".
- **Attention is published by main.** `AgentManager` attaches to every host the registry lists for a
  project (`agent:status-watch`) and publishes one status per host with a monotonically rising
  revision (`evt:agent-status`); `attentionStore` folds it per project, so the tab marks, the
  status-bar count, the jump command and the optional OS notification work with no view mounted.
  Composer drafts live in `draftStore`, so a hand-off can reach a tab that is not showing.
- **Subagents are a derivation of the session view, shown in the pane's own area.** An agent pane
  shows a session's subagents in a Subagents area inside the pane (a column beside the conversation
  when the pane is at least 64rem wide, a layer over the transcript when narrower), not as rows of
  the transcript; the transcript keeps one marker line per run. `selectSubagents`
  ([src/shared/agent/subagents.ts:79](../src/shared/agent/subagents.ts#L79)) is the one pure
  derivation of the subagents, their states, owners and needs-you from the view's `entries`,
  `pending` and `state`; the marker, the header button, the area and the request cards' origin line
  all read it, and there is no store of subagent data. Whether the area is open, which subagent it
  shows, its Finished fold and which failures were looked at are renderer state per session in
  `subagentsAreaStore`, dropped with the tab, never persisted and never sent to main. The area
  never opens, closes or moves focus by itself, and it produces no terminal size. Each harness
  mapper keeps a subagent's item running until the harness reports its end: a Claude background
  subagent stays running past its launch result until the task's end report, and a Codex subagent
  follows its thread's turns rather than the spawn call. The extra facts (background, elapsed time,
  tokens, last tool) travel in the item's `meta` map, so the host protocol and its version are
  unchanged. Design: [docs/design/ui-subagents-area.md](design/ui-subagents-area.md).
- **Hand-offs cross one seam.** The mounted workspace registers a `HandoffHost` per project. A command
  is typed only when it is one printable line of at most 4096 characters with no control or Unicode
  format characters, through `PaneRenderer.paste` (the terminal's own conditional bracketed paste),
  never with a newline, and only into a pane whose state is read as safe (input broadcast off,
  read from the daemon's inventory); an unreadable state refuses. It is typed only into a terminal
  on the host of the agent it comes from (see "Projects as Names in the UI", "Hand-offs by host"). A terminal selection is attached to a
  composer as a capped, fenced quote and never sent.
- **Two views of one session** are a native agent tab and a harness terminal tab on the mux
  (local projects); switching ends one view through the mux daemon's window destroy before
  opening the other with the same session id.
- **Disconnect retires, reconnect re-acquires.** A project's disconnect edge retires its
  mux terminals in the renderer, marks the lists non-authoritative and clears the
  agent tabs and attention (hosts keep running); the next `connected` edge bumps the project's
  terminal epoch so mounted views acquire fresh entries, restores agent tabs from the registry and
  restarts the status feed. The saved order and drafts are untouched throughout. A local session's
  disconnect is reported by `SessionManager` itself (see "Connection State Machine").
- **Layout migration.** A saved layout with the retired `agents` panel loads with that panel removed
  and `terminal` added in its group when missing, and is re-saved; the layout version is unchanged.

## Attention Inbox

One list of every
agent window that needs the user, stopped or failed to start, or finished a turn unattended,
across all projects (FR-18). UI: [the UI record](design/ui-host-project-model.md#attention-inbox).

```mermaid
flowchart LR
  subgraph main["main process"]
    BM["BrokerAgentManager<br/>(AgentAttention per session)"]
    WRAP["status send wrapper<br/>(ipc/index.ts)"]
    LED["AttentionLedger"]
    RES["SessionRestorer<br/>(onStartFailed)"]
    SM["SessionManager<br/>(status, eviction)"]
    WIN["BrowserWindow focus"]
  end
  subgraph renderer["renderer"]
    INB["inboxStore"]
    UI["Attention button + popover,<br/>dock panel, project tabs,<br/>status bar"]
    VIS["attentionVisibility"]
    JUMP["attentionJump"]
  end
  BM --> WRAP
  WRAP -->|"apply"| LED
  WRAP -->|"evt:agent-status"| renderer
  RES --> LED
  BM -->|"ends: expectEnd, cancelExpectEnd,<br/>sessionEnded (helper's verdict)"| LED
  SM -->|"dropNeeds, refresh,<br/>removeProject"| LED
  WIN -->|"windowFocused"| LED
  LED -->|"evt:attention (snapshot, rev)"| INB
  INB --> UI
  UI --> JUMP
  VIS -->|"attention:set-visible"| LED
  UI -->|"dismiss, clear-finished,<br/>mark-seen, projects:connect"| LED
```

- **One owner, one feed.** `AttentionLedger`
  ([electron/main/agent/attentionLedger.ts](../electron/main/agent/attentionLedger.ts)) is fed
  from the same send wrapper that forwards `evt:agent-status`, so the inbox, the tab marks and the
  renderer's `attentionStore` see the same pushes. It owns the items; the renderer's `inboxStore`
  only folds snapshots and drops one whose revision is not newer than the one it holds.
- **Items.** A need (`need:<projectId> <agentId>`) exists while a session's state is `needs-you`,
  named by the first pending request (`AgentAttention.waiting`, additive), kept through an
  `unknown` reattach for 30 s like the renderer's hold, and refused by `dismiss`. A finished item
  is recorded on `running` to `idle`. A problem is recorded only from the helper's answer, never
  from an `ended` status (a lost channel ends the view too while the session lives on, and main
  attaches again): `BrokerAgentManager` reports `sessionEnded` when the helper lists the harness as
  exited after a view ended, or no longer has the session (`notRunning`, not while it is being
  restored). It is a problem when the session was seen up (running, idle or needing the user) since
  it last ended or its project disconnected, and main did not stop it itself: every stop main makes
  (a close, a restart, a Pi tool-level change, an isolated run's quit) is announced with `expectEnd`
  (30 s) just before the helper is asked, and taken back with `cancelExpectEnd` when the stop is
  refused or fails, and once a restart, restore or Pi level change has dropped the old view (that
  view never reports the end, and a leftover excuse would hide the new run's end). The ledger also
  spends an excuse when the session comes up again from a state that was not up. A remembered session whose restart failed is a problem too
  (`SessionRestorer.onStartFailed`; a missing consent is not a failure). One event of each kind per
  window; a newer one replaces it.
- **Visibility.** The renderer reports the active project's active agent tab
  (`attention:set-visible`, explicit project and agent ids); main reads the window's focus itself.
  No event is recorded for that window while the app window has focus, and its events are cleared
  when it becomes visible with focus or when the window gains focus.
- **Connection edges.** A project's `disconnected` or `failed` edge and its eviction drop its needs
  (its sessions are not observed any more) and keep its events; removing a project removes all of
  its items. Every project-list or status change re-reads coverage: each presence (a project on a
  host) that is not connected and has remembered agent tabs (main's window records) on that host is
  listed as uncovered with that host, so an agent presence that is down is named while the
  project folder's host is up. The list then shows one line
  per HOST that is not connected, by the host's own state in the Hosts list (`coverageByHost`,
  `src/renderer/attention/InboxList.tsx`): an entry on a connected host or on this computer shows
  nothing. `projects:connect` (`SessionManager.connect`) opens such a project's session without
  changing the active project; a cached session whose own state is `disconnected` or `failed` is
  evicted and built again first (as `reconnect` does, without its activation). A Connect that fails
  says why on the coverage line and offers Try again.
- **Not persisted.** Items live in main's memory only; a restart starts empty, and the next status
  pushes rebuild the needs.
- **Jump.** A row, or the jump chord once the active project has no other need, selects the
  window through the strip's registered select path (`openNeedingTab`, a held select when the
  project is switched). A need's jump carries `{ focusRequest: true }` with that one select
  (`UnifiedSelectOptions`), so the agent body focuses its request card; nothing is left armed for a
  later ordinary selection, and a held select that is never delivered goes with the select itself
  (its TTL, or the project's activation failing). No Dockview panel is activated. The status bar announces "Went to <window> in <project>".
- **Chords.** Cmd/Ctrl+Shift+A toggles the popover and Cmd/Ctrl+Shift+J jumps, both at the
  window's capture phase, ignored in a text input or while a modal dialog is open. The popover is a
  non-modal dialog (no `data-state="open"`), so both chords keep working while it is open.

## Top Bar and First Run

The window has one 36 px top bar (`ProjectTabs`,
[src/renderer/shell/ProjectTabs.tsx](../src/renderer/shell/ProjectTabs.tsx)) and no separate title
strip. Behaviour and copy are in [DESIGN.md](DESIGN.md#top-bar-and-status-bar); the visual rules
are in [design/ui-design-language.md](design/ui-design-language.md).

- **Window chrome contract.** The bar is the window's drag region (`app-drag`); every control in
  it is `app-no-drag`. `TITLE_BAR_HEIGHT` in
  [electron/main/window.ts](../electron/main/window.ts) and `TOP_BAR_HEIGHT` in `ProjectTabs.tsx`
  are both 36 and must change together: macOS (`hiddenInset`, traffic lights at y 11) reserves
  80 px on the left; Linux keeps the native frame.
- **Layout menu.** The bar reads the workbench through `workspaceControlsStore`, the bridge
  `CockpitWorkspace` publishes (view, `openPanels`, `openPanel`, `closePanel`, `choosePreset`,
  `resetTo`). `openPanels` is republished on every Dockview layout change and after a layout load,
  and only when it differs, so the menu's checkmarks follow the panels without a component reading
  Dockview. With no active project, or no workbench mounted (the welcome), the project entries are
  disabled; the menu itself stays enabled for its "All projects area" section (see "All Projects
  Area").
- **Problems indicator.** `problemsStore`
  ([src/renderer/shell/problemsStore.ts](../src/renderer/shell/problemsStore.ts)) counts the
  `warn` and `error` entries of the `evt:log` stream (see "Logs Pipeline") this window has received
  since it opened. It keeps no entries and writes nothing; the button opens the Logs window filtered
  to warnings and errors (`openLogs`).
- **Setup check.** `setup:check` runs `runSetupCheck`
  ([electron/main/setupCheck.ts](../electron/main/setupCheck.ts)) in main: for the fixed list in
  [src/shared/setupCheck.ts](../src/shared/setupCheck.ts) (`git`, `br`, `claude`, `codex`,
  `pi`) it walks `process.env.PATH` (the login-shell PATH `bootstrapPath` imported) and returns the
  first regular, executable file per name, or `null`. Nothing is executed, installed or written;
  the renderer cannot name a tool. The renderer only shows the result.
- **First run.** `AppShell` shows `Welcome` in place of the workbench when the project list has
  loaded (`projectsStore.loaded`), holds no projects, and the welcome has not been dismissed. The
  dismissal is the additive localStorage key `agent-cockpit:welcome-dismissed` (`'1'`); older
  builds ignore it, and "Show welcome" in the empty top bar removes it.

## All Projects Area

The window body is split once (FR-20; UI record [design/ui-global-area.md](design/ui-global-area.md)):
the **project area** is `CockpitWorkspace` unchanged, and the **All projects area** is a second,
separate Dockview instance beside it whose panels are about every project.

```mermaid
flowchart LR
  subgraph shell["AppShell"]
    TOP["Top bar<br/>AreaToggle, Layout menu, AttentionButton"]
    subgraph body["WindowBody (one split)"]
      PA["Project area<br/>CockpitWorkspace (dock 1)"]
      SASH["Sash"]
      GA["All projects area<br/>GlobalArea (dock 2)"]
    end
  end
  STORE["globalAreaStore<br/>(shown, side, sizes, dock controls)"]
  REC[("agent-cockpit:global-area:v1")]
  PL[("agent-cockpit:layout:v8:*")]
  SEAM["panelFocus.ts<br/>(one focus seam)"]
  TOP --> STORE
  STORE --> body
  STORE <-->|"shown, side, sizes"| REC
  GA -->|"arrangement"| REC
  PA <-->|"per project and view"| PL
  PA --> SEAM
  GA --> SEAM
```

- **Two docks, one seam.** `WindowBody`
  ([src/renderer/globalArea/WindowBody.tsx](../src/renderer/globalArea/WindowBody.tsx)) lays out the
  project area (`role="main"`, "Project workspace"; the welcome brings its own `main`), the sash and
  the area (`aside`, "All projects", `data-global-area`). Both docks use the same themed host
  (`Workspace`) and the same panel host factory (`makePanelHost` in `panels.tsx`), so every panel
  gets the keyboard-focus seam and a header slot. The registries are separate: the area's component
  is `global-panel-host` and its ids (`GlobalPanelIds`, `all-attention`) differ from every project
  panel id, so the window-wide focus and header-slot registries never collide and no layout of one
  dock can name a panel of the other. Dockview already refuses a drag from the other instance (its
  root target refuses it; a group target hands it to `onUnhandledDragOverEvent`, which nothing
  accepts); `refuseForeignDrops`, wired by `Workspace`, refuses it at the group seams too, as
  defence in depth.
- **State.** `globalAreaStore`
  ([src/renderer/globalArea/globalAreaStore.ts](../src/renderer/globalArea/globalAreaStore.ts))
  owns shown, side and sizes; `GlobalArea` publishes its controls (`openPanel`, `closePanel`,
  `reset`, `focusActive`), the panels it holds and whether Attention is its group's visible tab, as
  `CockpitWorkspace` publishes into `workspaceControlsStore`. A show's request (a panel to bring
  forward, the keyboard to move in) waits in the store until the dock is mounted and the area laid
  out. The area reads the active project in one place (the inbox's here tag) and holds no
  per-project state.
- **Mounting and sizing.** The area's dock mounts the first time the area is shown and stays
  mounted while hidden (`display: none`, which Dockview does not lay out). Its size is fixed in px
  and held between its minimum and what leaves the project area at its minimum
  (`effectiveAreaSize`, from the body's ResizeObserver; an unmeasured body sets no upper limit).
  Showing, hiding and resizing are one resize of the project area's container, so the workbench and
  each terminal take it through their existing ResizeObserver paths; nothing is animated.
- **Focus.** `areaFocus.ts` remembers the element outside the area that had the keyboard when the
  area took it, and gives it back on hide (or to the project area's active panel through
  `workspaceControlsStore.focusActivePanel`). While the keyboard is in the area, every focus move a
  project makes on its own is skipped (`mayTakeFocusAutomatically`, checked when the move fires):
  `CockpitWorkspace`'s switch-time `restoreFocusedPanel` (which calls `isFocusInGlobalArea()`
  directly, the same test), the terminal panels' and views' mount, open, switch, selection and
  becoming-active focus (the Cockpit mux panel and `XtermView`), the wterm renderer's focus
  asked for before it booted, and an agent pane's composer or Start button. Explicit moves are
  not: a click in a pane, Ctrl+`, a panel focus override, and a jump's own select, which moves it.
  A click on a project tab gives the keyboard back to the area element that had it at the press
  (`returnFocusToArea`; the press itself is not prevented, which would stop the tab's drag), and
  the area toggle's press is always prevented, so hiding from inside the area gives the keyboard
  back. With "This project only" on in the docked list, a switch that removes the focused row
  moves the keyboard to the list itself (`InboxList`), not to the page. Two known gaps, not
  fixed: the focus registry's one pending slot (`panelFocus.ts`) can hold a terminal target asked
  for before its handler registered and fire the terminal override when it registers, even if
  the keyboard moved into the area in between (tight timing only); and a switch chosen from the
  "N more" overflow menu returns the keyboard to that menu's trigger in the top bar, not to the
  area. The area's
  activation handler moves the keyboard on a genuine tab change and never writes project focus
  memory. `WindowBody` mirrors which area holds the keyboard as `data-keyboard-area`, used only by
  the focused-area accent rule in `dockview-theme.css`.
- **Persistence.** One localStorage value, `agent-cockpit:global-area:v1`
  ([src/renderer/globalArea/record.ts](../src/renderer/globalArea/record.ts)), read field by field
  (an invalid field takes its default; an unreadable value gives the defaults and is replaced on the
  next save), and every save merges onto a fresh read of the stored object, keeping fields this
  build does not know (a newer build's). The arrangement is saved only while the area
  is shown and its dock has a box; a panel id this build does not know is left out on load. No
  existing key, `LAYOUT_VERSION`, `migrateRetiredPanels` or `config.json` key changes.
- **Hosts panel.** `GlobalHostsPanel`
  ([src/renderer/globalArea/GlobalHostsPanel.tsx](../src/renderer/globalArea/GlobalHostsPanel.tsx),
  id `all-hosts`) is the list half of the Hosts dialog, offered in the Layout menu's area section
  like Attention; the default arrangement stays Attention alone. Its rows are the same
  `hostsStore` list the dialog and the host chips read (kept current by `initHostsSync` on
  `evt:hosts-changed` and `evt:projects-changed`), and each row states the host's own
  `HostInfo.state`; the panel reads neither the active project nor any presence's status, and shows no
  scope id. Connect, Reconnect and Disconnect (with its confirm) are the dialog's own action,
  `useHostConnectAction` in
  [src/renderer/hosts/HostConnectAction.tsx](../src/renderer/hosts/HostConnectAction.tsx), which
  both surfaces call with the host id; adding, renaming, editing an address and removing stay in
  the dialog ("Manage hosts…"). The rows take one Tab stop (a roving current row; Up, Down, Home,
  End) while each row's controls stay in the Tab order; its focus override lands on that row, it
  moves no focus on its own, and a focused row that leaves the list gives the keyboard to the panel
  root, not the page (a row the keyboard already left for the page does not, as in `InboxList`).
  A focus move the shared action asked for is dropped when the action goes away in the same
  render. At the area's minimum width the action wraps under the host name. No main API was
  added.

## Terminal Callback Socket

A terminal-to-app channel. A process in a cockpit terminal pane — a user, or an
agent — runs `"$COCKPIT_CLI" open <path>` and the file opens as a tab in the
Content panel of the pane's own project, local or remote. The channel is general and versioned (a length-prefixed
JSON request/reply envelope with a default-deny operation allowlist, `open` being
the only operation), not an "open" socket, so later operations reuse it. This
section describes what is built: the transport, the environment injection, the
remote helper's listener, the `cockpit` CLI, and the renderer leg that opens the
file as a Content tab without moving keyboard focus. The numbered requirements are in
[docs/requirements/terminal-callback-socket.md](requirements/terminal-callback-socket.md), the
implementation detail in [docs/design/terminal-callback-socket.md](design/terminal-callback-socket.md)
and the verification in [docs/test/terminal-callback-socket.md](test/terminal-callback-socket.md).

```mermaid
---
config:
  layout: elk
---
flowchart LR
  subgraph Pane["Terminal pane"]
    CLI["cockpit CLI"]
  end
  subgraph Host["Remote host"]
    HL["Helper listener"]
    RW["Helper reader + worker"]
  end
  subgraph Main["Electron main"]
    BR["CallbackBroker"]
    BG["remoteBridge"]
    SM["SessionManager"]
    EV["open event"]
  end
  subgraph Rend["Renderer (main window)"]
    RD["callbackOpen: validate, select, reveal"]
  end
  CLI -->|"local socket"| BR
  CLI -->|"host socket"| HL
  HL --> RW
  RW -->|"callback event"| BG
  BG --> BR
  BG -->|"callback.reply"| RW
  SM --> BR
  BR --> EV
  EV -->|"evt:callback-open"| RD
```

Sources (as built): [electron/main/callback/broker.ts:82](../electron/main/callback/broker.ts#L82),
[electron/main/callback/listener.ts:46](../electron/main/callback/listener.ts#L46),
[electron/main/callback/remoteBridge.ts:75](../electron/main/callback/remoteBridge.ts#L75),
[electron/main/providers/remote/hostConnection.ts](../electron/main/providers/remote/hostConnection.ts),
[electron/main/callback/rendererForward.ts:30](../electron/main/callback/rendererForward.ts#L30),
[electron/main/providers/sessionManager.ts:304](../electron/main/providers/sessionManager.ts#L304),
[remote-helper/callback_service.go:92](../remote-helper/callback_service.go#L92),
[remote-helper/cockpit_cli.go:106](../remote-helper/cockpit_cli.go#L106),
[src/renderer/workspace/callbackOpen.ts:126](../src/renderer/workspace/callbackOpen.ts#L126).

- **Local project:** main's `CallbackBroker` owns the unix socket and decides each
  request in-process.
- **Remote project:** the project's own helper owns the socket on the host
  (`electron/main/callback/` never opens a remote socket). It validates the
  envelope, the allowlist and the operation's arguments at the edge, applies its
  own burst limit (10/s), forwards what survives to main over the existing helper
  RPC stream as a `callback` event carrying a request RE-ENCODED from the
  validated fields only (unknown fields a same-user process put in the frame never
  reach main), and relays main's `callback.reply` back to the CLI. `remoteBridge`
  turns each event into a call of the SAME decision function the local listener
  uses, bound to the project whose helper stream delivered it — never to whichever
  project is ambiently active. Main re-validates everything: the helper's checks
  spare a round trip and bound what a stream can carry, but main is the
  authority.
- **One decision function:** `CallbackBroker.handle(projectId, request)` validates
  the envelope, applies the allowlist, the per-project burst limit (10/s) and the
  connection-status gate (only `connected` is served), checks the argument bounds,
  replies `dispatched`, and only THEN classifies the path asynchronously (its
  provider RPCs, such as `listWorktrees`, may queue behind slow helper methods and
  must never sit on the reply path). Classification builds a `ContentSelection`
  from the canonical path the CLI sent (worktree path plus relative path, the same
  inputs the Explorer uses, so the tab id equals the Explorer's; an external path
  keeps its logical form) and never carries a `baseline`.

### Identity and trust

The project is the one that owns the socket a request arrived on; a request can
never name another. `pane` (`{kind: 'mux', id}`, read by the CLI from
`COCKPIT_CALLBACK_MUX_KEY`; no other variable is read) is attribution metadata
only: main cannot verify it. A request without a pane is accepted, and one naming
a pane of any other kind (an older build's shell sends one) is treated as carrying
no pane, never refused, on both sides of the wire
([src/shared/callback/protocol.ts](../src/shared/callback/protocol.ts),
[remote-helper/callback_protocol.go](../remote-helper/callback_protocol.go)). No secret exists. Access control
is the filesystem: the socket directory is 0700 (`lstat`-verified: a real
directory, owned by the user, no group or other access, or the project's callback
fails closed) and the socket is explicitly 0600; on Linux the helper also checks
the peer uid with `SO_PEERCRED` (it fails closed). Any process of the same user can
connect, which is the accepted trust boundary. Everything is bounded: frames are
length-prefixed with a 64 KiB cap, one request per connection, a 5 s read deadline
from accept (absolute, so a trickling peer is cut off), at most 32 concurrent
connections on main's listener (a connection past the cap is dropped without a
reply, so the CLI exits 3) and 16 on a helper's (a connection past the cap is
answered `rate-limited`, under a write deadline, and closed, so the CLI exits 4),
and `open` only reads and displays. Callback traffic never feeds the `ConnectionMachine`; the broker only
reads a session's status.

### Socket location

`<h>` is the first 12 hex characters of SHA-256(projectId); `<hosthash>` the first
8 of SHA-256(host name), because a remote home may be shared over NFS between
hosts and a socket is reachable only on the host that bound it. A path over the
90-byte guard (counted in bytes; the OS limit is 104 on macOS and 108 on Linux and
the takeover temp name needs a few more) or one that could not be injected into an
environment falls back to a short per-user `/tmp` directory, which never disables
the feature.

| Project | Primary                                                                                              | Fallback                               |
| ------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------- |
| Local   | `<userData>/callback/<h>.sock`                                                                       | `/tmp/ac-cb-<uid>/<h'>.sock`           |
| Remote  | `$XDG_RUNTIME_DIR/agent-cockpit/callback/` (else `~/.agent-cockpit/callback/`) `<hosthash>-<h>.sock` | `/tmp/ac-cb-<uid>/<hosthash>-<h>.sock` |

`<h'>` (local fallback only) hashes the resolved `userData` path together with the
projectId, because two profiles that share a projectId (a copied `store.db`) must
never share a socket. The remote helper takes no launch arguments and serves every
project of its host: main binds each project with `callback.bind {projectId}`
(additive to protocol 2) and the helper returns that project's absolute
`callbackSock` and `cliPath`, so the location never matters to main or to the CLI.
`callback.unbind {projectId}` retires only that project's socket. An older client's
handshake that names a `projectId` still binds exactly that one project (replacing
any other); the host connection's handshake names none. The path is unchanged, so a
pane that outlived an older build still reaches its project.

### Listener lifecycle and takeover (invariant)

A local listener follows the session-owned watch: it is started on the edge into
`connected` (and awaited before any terminal is created, because a pane reads the
socket path at creation), and stopped on
`disconnected`/`failed` and on eviction. A remote listener is bound by the host's
helper when its project connects (`callback.bind`, after the host is up and the
project's own transport connected, before the project reports `connected`) and
lives until the project's `callback.unbind` or the end of the helper's RPC stream,
whichever comes first: when the stream ends the helper releases every bound socket
path first, then exits. `RemoteProvider.disconnect()` (called by `SessionManager`
on close, reconnect and shutdown) and the loss of the host both unregister the
project's handler and unbind its socket; the last project to leave the host ends
the helper channel. There is no second teardown path.

The **newest listener always wins the path unconditionally**. The new owner binds a
uniquely named temporary path in the same directory, `chmod`s it 0600 and `rename`s
it over the real one (atomic, so the path is never briefly absent). A stale
predecessor — a helper left alive by a half-open ssh drop — stays bound to an inode
nothing can reach. Every owner unlinks on close only if the path's inode is still
its own (an `lstat` device + inode identity, with the runtime's own unlink-on-close
turned off), so a stale owner can neither hold the path nor delete the newer
socket. A fixed temporary name would let an old listener's close unlink a new one.

### Remote reply path

```mermaid
sequenceDiagram
  participant C as cockpit CLI
  participant L as Helper listener
  participant R as Helper reader
  participant M as Main (bridge + broker)
  C->>L: request frame
  Note over L: envelope, allowlist, args, burst limit
  L->>M: callback event (re-encoded request)
  Note over M: status, rate limit, bounds
  alt main replies in time
    M->>R: callback.reply (dispatched)
    R->>L: deliver to the waiting connection
    L->>C: reply frame
    M-->>M: classify path, emit open
  else no reply within 4 s
    L->>C: timeout reply
  end
```

Sources (as built): the helper's reader/worker loop
[remote-helper/main.go:125](../remote-helper/main.go#L125), the forward and reply handling
[remote-helper/callback_service.go:129](../remote-helper/callback_service.go#L129) and
[remote-helper/main.go:165](../remote-helper/main.go#L165) (`callback.reply` answered inline by the reader), and the
demultiplexer [electron/main/callback/remoteBridge.ts](../electron/main/callback/remoteBridge.ts)
(`demuxRemoteCallbacks`: one per host helper client, routing each event by the
`projectId` the helper stamps on it; an event for a project not bound there is
answered `not-connected` and logged, never routed to another project).

The helper's forward timeout (4 s) is shorter than the CLI's 5 s deadline so that
`timeout` can reach the user; it means "no confirmation", not "the tab did not
open". A request still pending when the helper's RPC stream ends is answered
`not-connected`, as is one whose event cannot be written (a dead stream) or whose
event queue (one writer goroutine, 64 events) is full behind a stalled stream.
The helper relays main's reply re-stamped with the CLI request's own id and turns
anything malformed into `internal` (relayed error text is capped at 512 bytes and
cut on a character boundary), so correlation never depends on main. The `connId`
that correlates an event with its `callback.reply` comes from ONE counter for the
life of the helper process, not one per listener: a rebind of a project replaces
its listener, several projects' listeners are live at once, and per-listener ids
restarting at 1 would let a late reply meant for one listener's request answer a
different CLI's request on another. The helper stamps each forwarded event with
the project its listener serves. A replaced listener releases its socket path and
answers its pending requests at once; draining its old connections happens in the
background so the bind that replaced it is never held for the grace period.

Main registers its `callback` demultiplexer on the helper's client BEFORE the
handshake is sent (`RemoteHelperLauncher`'s `onClient` hook, in `HostConnection`),
not after `launch()` returns, and registers a project's handler on it BEFORE that
project's `callback.bind` is sent: a listener serves from the moment it is bound,
so a request from a pane that outlived the previous app run can reach main as an
event ahead of the bind reply, and a handler registered later would miss it (the
CLI would then wait out the helper's 4 s and report `timeout`). An early request is
answered by the broker's normal status gate (`not-connected` while the session is
still `connecting`). `callback.bind`/`callback.unbind` run on the helper's worker
like every method but `callback.reply`.

### Helper concurrency: reader and worker (invariant)

The helper is a reader plus one worker. The reader decodes frames, answers
`callback.reply` **inline** (it never waits on anything), and pushes every other
request onto an **unbounded** FIFO that the worker drains in arrival order. So a
slow `beadsExec`, diff or status can neither delay main's reply to a pending
`cockpit open` nor block the reader, while every existing method keeps the ordering
it had when the read loop was also the executor. At EOF the callback listener is
released first (nothing can answer a forwarded request any more, and the path must
be free for the next helper), then the worker finishes what was already accepted —
every request that arrived before EOF is still executed. Do not route
`callback.reply` through the queue, bound the queue, or make the reader execute
methods: each reintroduces the blocking the split exists to remove.

### The `cockpit` CLI

A multi-call mode of the helper's Go binary: invoked as `cockpit` (a symlink) or
`remote-helper cockpit …` it dispatches **before** `bootstrapPath()` and before
anything that could start the RPC server or read stdin. `open <path>` makes the
path absolute from the logical working directory (`$PWD` when it names the current
directory) plus a lexical clean, computes the canonical form (the symlink-resolved
PARENT directory joined with the base name, so a symlinked file inside a worktree
is not misclassified as external), reads `COCKPIT_CALLBACK_SOCK` and the pane
identity, sends one request and prints nothing on success. Exit codes: 0
dispatched, 2 usage, 3 not connected (no socket in the environment, nothing
listening, the connection closed before a reply, or an app `not-connected`), 4
rejected (`unsupported-op`, `bad-request`, `rate-limited`), 1 anything else
(including no confirmation within the 5 s deadline).

- **Local:** the same Go source is already built per host platform and shipped
  with `remote-helper/dist` (electron-builder's `extraResources`); the macOS signer
  signs the darwin binary with the app's identity like the mux binaries and
  refreshes the manifest hashes. Before each local listener binds, the app links
  `<userData>/callback/bin/cockpit` to the host's entry of that manifest
  (packaged: the app resources; dev: the built dist), atomically and idempotently,
  under a directory created 0700 and verified like the socket directory. A failure
  is logged once and never fails a session; `COCKPIT_CLI` then dangles. The link is
  one path per user data directory, so it follows the app instance that bound last:
  a Linux AppImage's resources are a per-run mount, so between runs the link
  dangles (a surviving pane's `$COCKPIT_CLI` reports "No such file or directory";
  nothing is running to answer it anyway) until the next start re-links it; dev
  runs share one profile, so a second checkout or worktree re-points the link at
  its own built `remote-helper/dist`, and deleting a checkout or rebuilding its
  `dist` leaves it dangling until the next start. It is refreshed only when a
  listener binds, never in the background.
- **Remote:** at startup the helper retargets `~/.agent-cockpit/bin/<os>-<arch>/cockpit`
  (0700 directories, atomic temp link plus rename) at its own executable and
  reports it as `cliPath`. The link has a FIXED name per os/arch (the per-os/arch
  directory exists because dispatch keys on the program name and an NFS home can be
  shared between hosts of different architectures); what changes is its target,
  and the newest helper launch wins. That target is an immutable build: the
  uploaded helper's file name is keyed on the build's source hash (see Helper
  provisioning), so no other app build can overwrite the bytes under the link.
  Protocol skew between the CLI the link names and a listener of another build is
  what the envelope's `v` is for.

### Environment injection (invariant)

Variables reach a pane only as operands of its own start, read when the pane is created, and never
through a typed shell command (a typed `NAME=value` echoes into pane output and shell history). A mux
pane's environment is fixed when it is created: `COCKPIT_CALLBACK_SOCK`, `COCKPIT_CALLBACK_VERSION`,
`COCKPIT_CLI` and the per-pane `COCKPIT_CALLBACK_MUX_KEY` are `NAME=value` operands of the pane's
`/usr/bin/env BYOBU_DISABLE=1 … /bin/sh -c …` trampoline (`RemoteMuxTerminalManager.shellArgs` and
`callbackMuxOperands`), at every creation site (`session.create`, `pane.split`, `window.new`) and a
harness respawn (`pane.respawn`), local and remote. They are argv, so a value is never quoted and any
character but NUL and a line break is safe; no daemon protocol change carries them.

```mermaid
flowchart LR
  subgraph Main["Electron main"]
    SCRUB["startup scrub of inherited\nCOCKPIT_CALLBACK_* / COCKPIT_CLI"]
    SRC["CallbackEnvironmentSource\n(read when a pane is created)"]
    MGR["RemoteMuxTerminalManager.shellArgs\n(local and remote)"]
  end
  D["mux daemon\n(spawned with withoutCallbackEnv)"]
  PANE["pane process"]
  SCRUB --> D
  SRC --> MGR
  MGR -->|"NAME=value operands on the\n/usr/bin/env trampoline"| D
  D --> PANE
```

Sources (as built): the operands
[src/shared/callback/env.ts:91](../src/shared/callback/env.ts#L91) applied at
[electron/main/providers/remote/muxTerminal.ts:372](../electron/main/providers/remote/muxTerminal.ts#L372);
the startup scrub [electron/main/callback/envScrub.ts:21](../electron/main/callback/envScrub.ts#L21)
(run by [electron/main/callback/startupScrub.ts](../electron/main/callback/startupScrub.ts), the first
import of [electron/main/index.ts](../electron/main/index.ts)); the local daemon's spawn environment
[electron/main/providers/local/mux.ts:269](../electron/main/providers/local/mux.ts#L269).

Invariants (each reintroduces a cross-project leak or a silently absent feature if broken):

- **Never in the daemon's environment.** The daemon is shared by every project of the profile and
  outlives the app, so a value in ITS environment would reach every project's panes. The local daemon
  is spawned with `withoutCallbackEnv()`; a remote daemon is started by a command that carries none.
- **The inherited environment is scrubbed at startup**, unconditionally and before any spawn: the app is
  routinely launched from inside a cockpit pane. The `COCKPIT_MUX_HOME`, `COCKPIT_MUX_BIN` and
  `COCKPIT_MUX_EPHEMERAL` overrides are kept. A project's values are added to each pane explicitly,
  never to `process.env`.
- **Read per pane, from the project's own source.** The values are read from the project's
  `CallbackEnvironmentSource` when the pane is CREATED, not when the provider is built, so a pane made
  after a rebind gets the current socket. No setting gates it: a mux session is namespaced by the raw
  project id, so two projects never share a pane.
- **A local session's pending listener bind is awaited before any terminal is created**
  (`SessionManager.open()`, and `callbackReady` of the ADDRESSED project in the terminal open, mux split
  and mux new-window handlers, which resolve the provider without `open()`; a remote session never
  waits): a terminal created before the bind would start without the variables for the life of its pane.
- **Every creation is explicitly addressed** to the project's own provider (never to the ambiently
  active project), see "Explicit addressing at the IPC boundary".

A remote project's values are exactly what the host's helper reported for its `callback.bind`, read at
each pane creation, and are absent while that helper's stream is closed or the project is unbound.
Panes created by the in-pane `cockpit-mux` commands (`pane split`, `window new`) and terminals of an
attachment to another host do not get the variables.

Regression check: `npx vitest run electron/main/providers/local/injectionGate.test.ts
electron/main/providers/local/mux.injection.test.ts electron/main/providers/remote/injection.test.ts
electron/main/providers/remote/callback.test.ts electron/main/callback/muxInjectionEndToEnd.test.ts
electron/main/callback/injectedValues.test.ts electron/main/callback/envScrub.test.ts
electron/main/providers/local/muxDaemonEnv.test.ts electron/main/ipc/terminalCreationWiring.test.ts`
and `npm run test:e2e:callback`.

### Known limitations

- **Already-running shells never gain new variables**; re-attaching to a surviving pane does not retrofit
  it. They keep working across an app restart because the socket path is deterministic.
- Old helper builds accumulate on remote hosts (about 4 MB per os/arch per source change); there is no pruning.
- A symlinked remote project root cannot be canonicalized without a realpath RPC, so a path under it is
  classified as an external file.

### Renderer: `evt:callback-open` and the no-focus reveal

Main pushes each classified `open` the broker emits to the renderer as
`evt:callback-open` `{projectId, selection}` (`forwardCallbackOpens`,
`electron/main/callback/rendererForward.ts`, wired in `registerIpc`). It goes to the
**main window only**: the Logs window is among `BrowserWindow.getAllWindows()`
and has no Content panel, so it is never a broadcast. `projectId` is the project whose
socket carried the request, never the ambiently active one. The selection is copied
field by field (`kind` of `file` or `external-file`, `path`, `worktreePath`), so the
unverified `pane` attribution stays in main and a `baseline` cannot cross. A push with
no live main window is logged, since the CLI was already answered `dispatched`. The
preload exposes it as `events.onCallbackOpen`, which returns its unsubscribe.

In the renderer, `initCallbackOpenSync` (`src/renderer/workspace/callbackOpen.ts`;
`AppShell` subscribes for its lifetime and releases on unmount):

1. validates the payload and rebuilds the selection from the validated fields only. A
   malformed payload, an empty project id, a `change` kind, or a shape main never
   produces is ignored and logged: a `file` is relative to its worktree (or the project
   root when `worktreePath` is empty) with no `..` segment and a `worktreePath` that is
   empty or absolute; an `external-file` is an absolute path with no `..` segment and
   no worktree;
2. records the tab with `useContentSelection.select(projectId, selection)`, first and
   unconditionally, so a reveal that declines or throws never loses the open; the tab
   for the same fully-qualified path is activated, not duplicated;
3. only when `projectId` is the **active** project, asks the workbench to show the
   Content panel (`workspaceControlsStore.revealContent(projectId)`, published by
   `CockpitWorkspace`). A non-active project only records its tab: the active project
   is never switched, the layout is never touched and nothing is revealed on its behalf.
   The workbench also refuses (`not-loaded`) while Dockview still shows ANOTHER
   project's layout. `activeId` flips before the layout effect rebuilds the panels, so
   acting then would reveal in, and save, the previous project's layout; `loadLayout`
   records which project's layout is loaded (`loadedRef`) and the reveal and every
   saved-layout write key on that, never on `activeId`. The tab shows once the switch
   completes.

An open that reaches a renderer which is not subscribed (the window is reloading, or
`AppShell` has not mounted yet) is lost: nothing queues or replays it, the CLI was
already answered `dispatched`, and no tab is recorded.

#### Showing Content without moving keyboard focus (invariant)

The user is typing in the terminal that ran the command, so the open must neither take
the keyboard nor rearrange what they are working in. `panelReveal.ts` (in
`src/renderer/workspace/`) therefore **never activates anything**. It makes Content the
visible tab of ITS OWN group with `group.model.openPanel(panel, { skipSetGroupActive: true })`:
no activation event is emitted (Dockview re-emits a group's active-panel change
globally only when that group is the active one), so there is no focus-memory write, no
`focusPanel` call and the `lastActivePanelId` guard is untouched.

`panel.api.setActive()` under `withFocusSuppressed` is not a substitute. `setActive`
makes the group the active group (exiting a maximized group) and fires
`onDidActivePanelChange`; its handler writes the persisted focus memory
unconditionally, records `lastActivePanelId` and calls `focusPanel`, and
`withFocusSuppressed` silences only that last call. The memory would still be
overwritten (the next project switch-back would `focusPanelForce` Content), the
active-group highlight would move while keystrokes keep going to the terminal, and the
suppression flag is a global that also swallows a genuine `focusPanel` in the same
window.

Dockview's default `onlyWhenVisible` renderer DETACHES a hidden tab's DOM, so showing
Content in a group replaces what that group shows and drops DOM focus if the replaced
panel held it. The reveal therefore decides by layout:

| Content is…                                                                                                   | Outcome                                                                   |
| ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| the visible tab of its own group (the Edit and Review defaults)                                               | left alone (`already-visible`); only the tab strip changes                |
| a background tab of a group that is not in use                                                                | becomes that group's visible tab, the group is not activated (`revealed`) |
| tabbed behind the Terminal                                                                                    | declined (`withheld-terminal`): it would hide the terminal                |
| a background tab of the group in use: Dockview's active group (it follows DOM focus) or the one holding focus | declined (`withheld-active-group`)                                        |
| anywhere while another group is maximized                                                                     | declined (`withheld-maximized`): maximize is never exited                 |
| closed, with room to add it without resizing the terminal                                                     | re-added inactive, then shown without activating its group (`added`)      |
| closed, with no such room                                                                                     | declined (`withheld-no-room`)                                             |

A declined reveal leaves the tab recorded, writes one renderer log line saying why
(`logDiagnostic`: sent to main's log, so it reaches the Logs window and the log file,
and mirrored to the main window's console) and raises
a **status-bar cue**: `StatusRegion` shows "Opened <file> in Content (hidden)" in an
always-mounted `role="status"` live region, with a **Show** action and a tooltip
carrying the path and the reason (`openCueStore`). The cue is renderer-only state and
not part of the saved layout. It is replaced by a newer decline, dismissed by an open
that did show the panel, by Show, or after 15 s, and shown only while its project is the
active one. Show is the user's explicit request, so it goes through the workbench's own
`openPanel` (which exits a maximized state and takes the focus); the automatic path
never does.

A closed panel is re-added without activating anything: under the Changes group (the
Edit view's own slot for it), else as a new column at the right edge; one
view-independent rule, because the Review view's Content slot is a root-level column
that reference-plus-direction placement cannot express. **The terminal is never resized
by the add.** Adding a group makes Dockview equalize EVERY sibling in the splitview it
joins (`Sizing.Distribute`): measured against the real presets, the Review view's
terminal fell from 430 to 288 high (it shares the right column with Changes) and either
right-edge fallback cut its width from 720 to 480. The terminal group is therefore
pinned at its current size (`group.api.setConstraints`, min == max, restored in a
`finally`) for the add. Dockview's equalizing skips inflexible views and its resize
absorption clamps to [min, max], so the terminal cannot change, by construction, and
the other groups split what is left (in Review, Changes and Content share Changes' old
cell). The terminal is never carved: when Changes shares the terminal's group the right
edge is used, a Changes cell under 200px (too short to split) falls back to the right
edge, and when the right edge leaves under 200px for the columns that are not the
terminal's the add is declined, because a group added without room lands OUTSIDE the
container (measured: 100px past the edge when the terminal is alone). The Panels
menu's `openPanel` is not reused: it adds to the ACTIVE group (usually the terminal's)
and activates the new panel. A panel added `inactive` into a brand-new group has no
visible tab and renders blank until its group is activated, so the re-add also calls
`openPanel(…, { skipSetGroupActive: true })`. The saved layout follows the reveal: a
re-added panel is saved by Dockview's buffered layout-change event, but a tab switch in
a group that is not the active one emits none of the events that listener watches, so
`CockpitWorkspace` saves the layout itself after a `revealed` outcome (otherwise a
restart would restore the old visible tab).

Options not adopted for the declined layouts, so the next decision is informed: moving
Content out of the shared group (`panel.api.moveTo({ group, position, skipSetActive:
true })`) would show it and keep the terminal's focus but rearranges a layout the user
chose; a floating group covers part of the terminal and is serialized with the layout;
leaving a maximized group resizes the terminal; a badge on the hidden Content tab would
change a title that is serialized into the layout (the status-bar cue above, which is
renderer-only state, shipped instead). Declining, recording and saying why never
rearranges, hides or refocuses anything.

### Regression Check

- `cd remote-helper && go vet ./... && go test ./...` pins the wire codec (the same
  fixtures the TypeScript reference replays), the edge allowlist, argument
  validation, burst limit and frame cap, the re-encoded forwarding, the
  process-wide `connId`, the over-cap `rate-limited` reply, the takeover inode
  check, the reader/worker split, the CLI's exit codes and its dispatch before
  `bootstrapPath()`.
- `npx vitest run electron/main/callback electron/main/providers/remote` pins the
  bridge and its registration before the handshake, the handshake-derived
  environment, the provider lifecycle, the hash-keyed atomic helper upload and
  `replaceExecutable`'s cleanup and SFTP fallback, and the CLI link, and runs one
  test with the real Go helper, the real CLI and the real broker
  (skipped, with a stated reason, when no Go toolchain is present).
- On a live remote project: a pane's `"$COCKPIT_CLI" open README.md` returns
  silently; while a slow `br` write is running it still returns promptly; killing
  the ssh transport makes the CLI exit 3 within 5 s and a reconnect takes the
  socket path over without a stale predecessor deleting it.
- `npx vitest run src/renderer/workspace src/renderer/shell electron/main/callback/rendererForward.test.ts electron/main/ipc`
  pins the renderer leg against the REAL Dockview in jsdom (the full `CockpitWorkspace`
  with the real `PanelHost`): for every Content layout (visible, hidden in its own
  group, tabbed with the Terminal, a background tab of the active group or of the group
  holding the focus, another group maximized, closed) DOM focus stays on the same
  attached element, no activation event is emitted, the focus memory is untouched and
  `focusPanel` is never called; a plain `setActive()` on the same tab is pinned to DO
  emit one (the reason the reveal never uses it). Re-adding a closed Content panel is
  asserted never to change the terminal's size in the real presets (Edit, Review, both
  right-edge fallbacks, Changes tabbed with the terminal) and to be declined when there
  is no room. It also pins the payload validation and shapes, the non-active-project
  rule, the refusal while another project's layout is loaded, the status-bar cue and
  its Show action, and the main-window-only send.
- `npm run typecheck` also type-checks the test support (`src/renderer/testing`) and
  this feature's tests (`tsconfig.renderer-tests.json`, `tsconfig.main-tests.json`),
  which `tsconfig.renderer.json` and `tsconfig.main.json` exclude from the production
  projects.
- `npm run test:e2e:callback` drives the built app (isolated profile, its own mux
  home and hidden window): a real `"$COCKPIT_CLI" open README.md` typed into the
  focused terminal adds the Content tab, the terminal keeps the keyboard (the next
  command typed is run by the shell), a closed Content panel is re-added without taking
  focus, with the terminal maximized the open is declined and the status cue's Show
  exits maximize and takes the focus, and an open aimed at a background project's
  socket records its tab there with no switch and no reveal.

## Logs Pipeline

One stream of log entries, owned by main. The entry shape and the file format are in
[DESIGN.md](DESIGN.md#app-log-entries-persistence-and-crash-capture); the view is
[design/ui-ux-revamp.md](design/ui-ux-revamp.md#logs-redesign).

```mermaid
flowchart LR
  MAIN["main code: logger.*"] --> BUF["logger buffer (5000)"]
  REND["renderer: logDiagnostic"] -- "logs:append" --> INTAKE["rendererLog intake: bound, redact, rate-limit"]
  INTAKE --> BUF
  BUF --> FILE["main.log (rotating JSON lines)"]
  BUF -- "evt:log" --> VIEW["Logs window"]
  FILE -- "logs:read-earlier" --> VIEW
```

- **Main is the only writer.** The renderer never adds an entry to its own view:
  `logDiagnostic` ([providerClient/logsStore.ts](../src/renderer/providerClient/logsStore.ts))
  mirrors to the console and sends the entry over `logs:append`. Main
  ([electron/main/rendererLog.ts](../electron/main/rendererLog.ts)) treats it as
  untrusted input. It first checks the payload's shape (a level, and text in the part of
  the message that would be kept) and the sender's limit (at most 50 at once and 10 a
  second per window, keyed by the sending `webContents` and forgotten when it is
  destroyed; what it drops is counted and reported in one warning), so a flood costs
  nothing more. It then stamps the time and the source `renderer`, cuts each part to
  twice its cap (2000 characters of message, 64 of context, 200 per scope value; at most
  20 fields of 500, looking at no more than 80 keys), replaces what looks like a secret
  with `[redacted]` in the message, context, scope and fields, and cuts each part to its
  cap. Redacted, in this order: the body of a PEM private key (`-----BEGIN … PRIVATE
  KEY-----` to its END line, or to the end of the text when there is none; the armor lines
  are kept); URL user info (so a URL keeps its host and path); an `Authorization` header;
  a `Cookie`/`Set-Cookie` header; the value of a `name=value`, `name: value` or
  `"name":"value"` pair whose name ends in a secret word (`password`, `password_hash`,
  `pwd`, `secret`, `SECRET_KEY`, `secret_key_base`, `token`, `api_key`, `access_key`,
  `private_key`, `credentials`, `sessionid`, with any prefix such as `GITHUB_` or
  `client_`); a name ending in `pass` after a separator or a camel boundary (`DB_PASS`,
  `dbPass`) or a bare `pass=` (not `pass: 12`, `bypass` or `compass`); the same names as
  `--flag value`; a Bearer value with a digit or punctuation in it or of 16 letters or more
  (`Bearer of bad news` stays); and well-known token shapes on their own (`ghp_`,
  `github_pat_`, `glpat-`, `sk-ant-`, `sk-`, `AKIA`, `xox`, and a JWT `eyJ….eyJ….sig`).
  A quoted value goes whole to its closing quote (escapes included), or to the end of the
  line when unterminated. **Scheme words:** before a pair's or flag's value, a known scheme
  (`Basic`, `Bearer`, `Token`, `Digest`, `Negotiate`, `NTLM`, `ApiKey`) is kept and the
  credential after it redacted (`token=Bearer [redacted]`). An `Authorization` header keeps
  its first word only when it is a known scheme (those, plus `AWS4-HMAC-SHA256`, `HOBA`,
  `Mutual`, `SCRAM-SHA-1`, `SCRAM-SHA-256`, `vapid`, `DPoP`, `GNAP`, `PrivateToken`); any
  other first word is the start of the credential (`Authorization: [redacted]`). **Header
  extent:** a header's quoted value goes to its closing quote; header text inside quotes
  (`-H "Authorization: Bearer x"`) goes to the closing quote, escapes included; a bare
  header goes to the end of its line, quotes included (a Digest header's quoted
  parameters are part of the credential); a header with nothing after it is left alone. A field is redacted when its name says it is a
  secret: the secret words above, `auth` (`basicAuth`, `proxy_auth`, `authCode`; not
  `author` or `authority`), `cookie`, and `pass` as the whole name or its last word (`pass`,
  `db_pass`, `dbPass`; not `bypass`, `compass` or `passes`). The patterns are linear in
  their input: a match starts only at a word, flag or scheme start, the repetitions it can
  backtrack into are bounded, a quoted value is one pass, and a PEM block is one forward
  scan for its END line. Redaction is a safety net, not a guarantee: a renderer must still
  never send terminal output, typed input or credentials.
- **Export** (`logs:export`) refuses text over 256 MiB (`MAX_EXPORT_CHARS`, a guard
  against a runaway payload; the view's 20,000 entries stay far below it) before the save
  dialog opens, then shows the dialog with a bounded base name and writes through the
  shared temp-then-rename writer (`writeStreamToDest`,
  [electron/main/logsExport.ts](../electron/main/logsExport.ts)), so a failed write leaves
  no partial destination and keeps an existing file intact.
- **The Logs window is a second renderer** (`createLogsWindow` in
  [electron/main/window.ts](../electron/main/window.ts)). It seeds from `logs:get`, holds
  pushes that arrive before the seed and drops those the seed already has, then batches
  live entries. "Load earlier entries" reads the rotated files backwards from the oldest
  entry it holds (a time plus a count of entries at that time, so none is read twice),
  never past 20,000 entries in the view. It applies the colour scheme and font from
  settings, which main broadcasts to every window.
- **Show in Logs** asks main to open the window with a filter (`window:open-diagnostics`
  with `{filter}`): main keeps it pending for a window that is starting and pushes it
  (`evt:logs-filter`) to one that is open
  ([electron/main/logsWindow.ts](../electron/main/logsWindow.ts)). A plain open never
  changes the filter a window has. Internal names (`diagnostics.html`, the `diagnostics/`
  folder, `window:open-diagnostics`) keep the old word.
- **Scope** on main's entries comes from the project store at the time of writing
  (`projectLogScope`, [electron/main/logScope.ts](../electron/main/logScope.ts)): the
  project id, its label, and the host of a remote project. The view names a project that
  an entry carries only by id from the project list.
- **Host and window on entries** (UX revamp "Logs, part 2"). The scope's added keys `hostId`
  and `hostName` come from the last `hosts:list` answer, cached by project in
  [electron/main/hosts/hostIndex.ts](../electron/main/hosts/hostIndex.ts) (never a second
  source of hosts and no I/O while logging; a local project is `local`), and in the
  renderer from the hosts store. `window`, `windowKind` (`terminal` or `agent`) and
  `windowName` are set where a window is known: a terminal open and end, a terminal start
  failure and an agent session start. Main reads a renderer scope through `readLogScope`
  ([src/shared/logs.ts](../src/shared/logs.ts)): own keys only, each bounded, an unknown
  window kind dropped. The view keys a host by `hostId`, else the host of the entry's
  project, else the SSH host name, so older entries still group. The hosts-changed event
  is sent to the Logs window as well, for its host strip.
- **Go to window** (`logs:go-to`, from the Logs view) is validated by `normalizeLogsGoTo`
  and forwarded to the main window only (`evt:logs-go-to`), which is restored and focused;
  the main window's `handleLogsGoTo`
  ([diagnostics/logsGoTo.ts](../src/renderer/diagnostics/logsGoTo.ts)) activates the
  project, waits for its tab strip, selects the tab and announces the result. "Open Hosts"
  uses the same channel. A filter with a host (`LogsFilter.host`) is opened from the Hosts
  dialog and the offline card through the existing Show in Logs path.

## Colour Schemes

A colour scheme is data: one record per scheme in
[src/shared/schemes.ts](../src/shared/schemes.ts) (interface roles, seven code
colours, terminal palette), shared by main and the renderer. Design and the
contrast pairs: [design/ui-ux-revamp.md](design/ui-ux-revamp.md#colour-schemes).

```mermaid
flowchart LR
  rec["schemes.ts records"] --> res["resolveSchemeId(settings, systemDark)"]
  res --> apply["apply step (renderer)"]
  res --> win["windowScheme.ts (main)"]
  apply --> css["CSS variables on the root"]
  css --> ui["Tailwind tokens, Dockview, --syn-*, --ansi-*"]
  res --> term["xtermThemeFor (xterm, wterm)"]
  res --> mer["Mermaid themeVariables"]
  win --> bg["window background, title-bar overlay, --cockpit-scheme= argument"]
  files["profile themes/*.json"] -- "userSchemes.ts (main): read, check" --> reg["user scheme registry (setUserSchemes)"]
  reg -- "user-schemes:list, evt:user-schemes" --> rreg["renderer registry copy"]
  reg --> res
  rreg --> res
```

- **Scheme in force.** `resolveSchemeId` takes the four scheme settings and
  whether the system is dark: the chosen `colorScheme`, or with
  `matchSystemScheme` on, `darkScheme` or `lightScheme`. The renderer reads the
  system from `prefers-color-scheme` (`settings/scheme.ts`), main from
  `nativeTheme.shouldUseDarkColors`.
- **Apply step** (`settings/appearance.ts`, both windows): sets every role as a
  CSS variable on the document root (`--color-*`, `--elevation-*`, `--syn-*`,
  `--color-host-*`, `--ansi-*`), `data-theme` to the id and `color-scheme` to the
  kind, and listens for a system switch. The stylesheet's `@theme` values are the
  default record's, for the first paint of a page with no scheme named.
- **Consumers.** Interface tokens, the Dockview theme, Shiki tokens (a theme of
  `var()` colours) and Markdown code classes read the variables. The terminals
  build their theme from the record (`terminal/xtermThemes.ts`) and re-apply on a
  scheme change (keyed on the scheme id, so a system switch counts). Mermaid takes
  plain colours from the record (`content/diagramTheme.ts`) and renders again
  (the scheme id is in its render key); Graphviz output is re-coloured by
  `.ac-graphviz` CSS rules, whose black-text rule is limited to filled node and
  cluster groups (an edge group always holds a black-filled arrowhead).
- **First paint.** Main creates each window with the scheme's background
  (`electron/main/windowScheme.ts`) and passes `--cockpit-scheme=<id>` in
  `additionalArguments`; the preload exposes it as `api.settings.initialScheme`
  and the page applies it before React renders. `watchWindowScheme` repaints open
  windows after a settings save (`onSettingsSaved` in `config.ts`) and on
  `nativeTheme` `updated`. `additionalArguments` is fixed at window creation, so
  a page reload after a scheme change first paints the creation-time scheme, then
  the scheme in force once `settings.get` answers.
- **User scheme files** (UX revamp "User-made scheme files"). Main reads `<userData>/themes/*.json`
  ([electron/main/userSchemes.ts](../electron/main/userSchemes.ts)) at startup before the
  settings load, and again on `user-schemes:reload` (Preferences open, Reload). The folder
  and each file are `lstat`ed and a link refused; a file is opened `O_NOFOLLOW`, checked
  again on the handle and read to at most 32 KiB. The text is parsed by the pure
  [src/shared/userSchemes.ts](../src/shared/userSchemes.ts): UTF-8 only, a nesting
  pre-scan before `JSON.parse`, only known own keys, `#rrggbb` colours, a bounded plain
  label, a slug id that is not a built-in's; the record is built from scratch from a
  built-in base. `setUserSchemes` ([src/shared/schemes.ts](../src/shared/schemes.ts))
  checks each record again and holds at most 24, under ids `user:<slug>`; the renderer
  receives them over `user-schemes:list` and `evt:user-schemes` (broadcast only when the
  read differs) and re-applies on a change (`onUserSchemesChange`). Terminals key their
  theme on the id plus the registry version, so a re-read file re-themes them. Refused
  files are listed in Preferences and logged once per folder, file and reason
  (`scheme.file.invalid`). The format:
  [reference/colour-scheme-files.md](reference/colour-scheme-files.md).
- **Saved settings (compatibility).** `colorScheme`, `matchSystemScheme`,
  `lightScheme` and `darkScheme` are added keys. The old `theme` key is kept as a
  mirror (`LEGACY_MIRROR_KEYS`, no Preferences row) written as the scheme's kind
  (`solarized-light` or `solarized-dark`), so older builds keep reading a valid
  value. Normalisation: a known `colorScheme` wins, else the scheme named by
  `theme`, else the default. A well-formed `user:<slug>` id is kept whether or not its
  file is loaded; until it loads, the scheme in force falls back to the default, and the
  `theme` mirror keeps its stored value (it follows the user scheme's kind once loaded).
  The command-line `--cockpit-scheme=` argument names built-in ids only. Older builds drop unknown keys when they save, so
  their file never carries a stale `colorScheme`. The mirror follows
  `colorScheme`'s kind even with `matchSystemScheme` on, not the scheme on screen
  (older builds have no system matching).

## Configuration and Environment Contracts

### Settings persistence

`userData/config.json` is the one settings file, and it is the shared truth, not
a process's copy of it ([electron/main/config.ts](../electron/main/config.ts),
`ConfigStore`):

- **A save sets only the keys its patch names on a fresh read of the file** and
  writes it atomically (a per-write temp file, then rename, through the one profile
  JSON writer `writeFileAtomicSync` in [electron/main/atomicWrite.ts](../electron/main/atomicWrite.ts),
  which the agent record files `agent-windows.json`, `agent-pane-resume.json`, the
  permission record and `agy-session-choices.json` use too: the temp is created
  exclusively, unique per write, and removed when the write or the rename fails). A process holding an
  older copy therefore never writes back keys it did not change. The bug this
  closes: a second app process on the same profile wrote its whole stale copy on
  its next unrelated save (a content toggle, a directory approval), and undid
  another process's change. The merge is shallow and the result is normalized before it is
  written: keys this build does not know are dropped (a newer build's keys do not
  survive an older build's save), an invalid value becomes its default, and an
  object-valued key the patch names replaces the file's value whole.
- **`loadSettings` re-reads the file when it changed on disk** (a `stat` per call,
  keyed by inode, size and mtime). Every key another writer changed is applied and
  `onSettingsSaved` listeners hear it with `origin: 'external'`; the IPC layer
  broadcasts `evt:settings-changed` so every window applies it.
- **The terminal backend is a constant.** `normalizeConfigSettings` resolves every
  stored `terminalBackend` (any value, or none) to `cockpit-mux`, and every save writes
  that constant, a mirror for older builds; nothing is written at startup, so an older
  build reads its own stored value until this build's first save. (One exception: a profile
  whose stored agent permission defaults are converted once at startup gets that save then,
  after a copy of the file was kept: docs/DESIGN.md "Agent permission defaults (persisted
  data)".) The keys of the
  removed backends are not in the settings type: normalizing drops them, so they have
  no effect and the next save drops them from the file. `devEnv.mode` is
  `systemd-scope` (the cap) or `none`; any other stored string reads as `none`.
  `settings:set` only saves and broadcasts. The stored values and what an older build
  then reads: docs/DESIGN.md "Terminal backend default".
- **A file that cannot be parsed is never overwritten silently.** Loading uses the
  established-profile defaults and leaves the file as it is; the next save first
  copies it to `config.json.unreadable-<time>.bak` (and fails if it cannot) and logs
  both paths. A file deleted under a running app changes nothing in force; the next
  save writes the settings in force.
- Consent records stay owned by `consent.ts` (`settings:set` strips
  `agentConsent`), unchanged.

### Single instance per profile

One app process runs per profile
([electron/main/singleInstance.ts](../electron/main/singleInstance.ts)).
Electron's `requestSingleInstanceLock()` is keyed by the `userData` directory; it
is requested at module load in [electron/main/index.ts](../electron/main/index.ts),
after the crash reporter and before any `whenReady` work. A later launch on the
same profile logs one line naming the profile, focuses the running instance's main
window (restored if minimized; a missing or destroyed window is logged and
ignored), and quits without opening a window, the store or a session; its
`before-quit`/`will-quit` handlers do nothing. `npm run dev` keeps the historical
development profile and is therefore single-instance with every other normal
launch on it; isolated runs (`dev:isolated`, the e2e suites, the `scripts/screenshots`
verify scripts) pass their own `--user-data-dir`, which is a different lock, so they
start beside the normal app. Launches built before this lock do not take it, so an
older build on the same profile can still run beside a newer one. If the lock
holder's startup (`whenReady` work) throws, it logs the error, releases the lock and
quits (`abandonStartup`), so it never sits on the profile with no window while every
later launch hands over to it.

### Terminal backend

Cockpit mux is the only terminal backend. There is no switch: Preferences shows no
backend row, `settings:set` runs no backend hook, and a remote connect probes and ends
no other backend on the host ("Dev-environment launcher seam" under the remote
provider). Terminal sessions an older build's other backends left running on this
computer or a host are never listed, attached or killed. The app, its tests and its
scripts start no other terminal multiplexer. Persisted values: docs/DESIGN.md
"Terminal backend default".

### Local Terminal Process Ownership

Packaged Cockpit starts its local mux daemon detached and without an owner pipe
by default, so active panes survive Electron quit/relaunch. The optional
`COCKPIT_MUX_EPHEMERAL=1` mode adds an inherited owner pipe for isolated tests
and development runs whose guardian owns teardown; EOF cancels that daemon's
server context, including after parent SIGKILL. For panes launched by that daemon,
teardown enumerates the private PTY session and signals its current members
(TERM, bounded grace period, then KILL), not just the shell PID, so helpers such
as `gitstatusd` are included. During live handoff, the session-leader ID and
its original start-time identity are transferred, and the replacement records
PID/start-time identities only while
the original leader is verifiable. After that identity disappears, cleanup
signals only recorded identities that still match; it does not discover targets
from SID alone. For an owned pane, the daemon holds its exited shell unreaped
until same-session cleanup completes, preventing numeric SID reuse during the
scan. The adopted-pane fail-closed policy accepts a narrow race where a helper
created after the last sample can survive. See
[`docs/operations/process-lifecycle.md`](operations/process-lifecycle.md) for
the evidence and accepted limitation.

Cockpit-mux sessions are daemon-owned live processes, not Electron-owned child
processes. Normal app quit only disconnects the client; it does not stop the
daemon or reap session history. An explicit pane/session close reaps its catalog
and history. Stopping the daemon itself terminates active process groups; daemon
restart restoration is not required. No automatic TTL is applied to a detached
mux session, because it may still contain a running agent; it is removed only by
an explicit user action (a tab, pane or window close, or Destroy in the Sessions
dialog).

**Legacy single-pane recovery record.** Beside the catalog (sessions, windows,
panes), the daemon's `state.db` keeps the pre-catalog single-pane record in its
own `keyframes`/`tail_batches` tables. Only the pane of logical `session-1`
mirrors into it, and the catalog cascade does not reach it, so every explicit
destroy of that session's pane (`session.destroy`, and `window.destroy`, which
is how a terminal tab closes) reaps it in `destroyManagedSessionLocked`
([cockpit-mux/daemon/operations.go:2080](../cockpit-mux/daemon/operations.go#L2080)).
A record that outlives the catalog is loaded on the next daemon start with an
empty catalog as `recovered-session`/`recovered-pane`, in one of two forms:

- **Compatible** (current engine, grounded boundary): read-only, exited content
  with no live PTY in the `standalone` namespace, never written to the catalog.
  It does not block creation: new sessions and agent panes are created beside
  it, and the daemon reserves the `session-1` identity
  ([operations.go:284](../cockpit-mux/daemon/operations.go#L284)) so no new
  pane mirrors into it or reaps it. Only an explicit `session.destroy` of
  `recovered-session` clears it.
- **Diagnostic** (forced boundary, another engine version, or an unreadable
  catalog): never imported and never silently overwritten, so every
  `session.create` and `pane.createAgent` is refused with `ErrRecoveryConflict`.
  The refusal is visible: `session.list` returns the record to every project as
  an exited `recovered-session` row carrying the diagnostic
  ([operations.go:2175](../cockpit-mux/daemon/operations.go#L2175)), which the
  Sessions dialog shows as "cold restart required" with its destroy button, and
  main turns the refusal into `MuxRecoveryConflictError`
  ([electron/main/providers/remote/muxTerminal.ts:123](../electron/main/providers/remote/muxTerminal.ts#L123)),
  a message that names the record and that destroy. Nothing removes the record
  without that explicit user action.

E2E, isolated development, and `bin/run-isolated` runs set `AC_ISOLATED_RUN=1`
with their own `COCKPIT_MUX_HOME` (the marker without a mux home is not isolated, and
any run that starts with the pair is:
[electron/main/isolatedRun.ts](../electron/main/isolatedRun.ts)); main reads the marker
once and removes it from its own environment, so its panes do not inherit it. Such a run
stops the agent hosts it started when it quits (`createIsolatedQuitGate`) and keeps its
logs under its own profile (`applyRunLogsDir`, as does any `--user-data-dir` run). An
ephemeral run (`COCKPIT_MUX_EPHEMERAL=1`, the one variable for "this run's daemon dies with
the app") also gives its daemon the owner pipe; the run's guardian stops only the processes the
run started (and their descendants) or whose command line names the run's own temporary
directories, then removes those directories. `npm run dev` and a
persisted isolated run (`npm run dev:isolated -- --persist <dir>`) carry no marker. The
default mux home and the user's profiles are never targeted by automated teardown.

For confirmed causes, unresolved historical evidence, and the cleanup
acceptance commands, see
[Process Lifecycle and Leak Findings](operations/process-lifecycle.md).

- **Terminal callback environment:** a cockpit terminal pane of a project with a live callback
  socket has `COCKPIT_CALLBACK_SOCK` (the project's socket), `COCKPIT_CALLBACK_VERSION` (the
  callback protocol version) and `COCKPIT_CLI` (the absolute path of the `cockpit` CLI; locally it
  contains a space on a default macOS profile, so the documented form is `"$COCKPIT_CLI" open
<path>`), and in a cockpit-mux pane `COCKPIT_CALLBACK_MUX_KEY` (the pane's terminal key). The app
  removes inherited `COCKPIT_CALLBACK_*` and `COCKPIT_CLI` from its own environment at startup and
  keeps `COCKPIT_MUX_HOME`/`COCKPIT_MUX_BIN`/`COCKPIT_MUX_EPHEMERAL`. `PATH` is not modified.
- **`PATH` for local tools (GUI launch):** main spawns `br` (`beads/runner.ts`'s
  `runBr`) and the harness CLIs (`codex`, `pi`, `agy` under `agent/host/`) by bare
  name, and a Dock, Finder or Spotlight launch inherits launchd's minimal `PATH` (no
  Homebrew, no `~/.local/bin`). `bootstrapPath()`
  ([electron/main/pathBootstrap.ts](../electron/main/pathBootstrap.ts)) is
  therefore the first step of `app.whenReady`, before any spawn: it imports the
  login shell's `PATH` (`$SHELL -ilc`, marker-delimited so banner output is
  ignored), adds `staticPathDirs()`, and dedupes in order (login shell, then
  fallbacks, then the prior `PATH`). A `runBr` ENOENT names
  the effective `PATH` (`resolveBin('br')`). A launch from a terminal works
  without it, which is why the failure looked intermittent.
- **Remote host prerequisites:** an SSH account and the ability to run the
  uploaded static helper and `cockpit-mux` binaries. The mux artifact exists for
  macOS arm64, Linux amd64 and Linux arm64 only, so a host of another OS or
  architecture gets no terminal. No package manager, language runtime, or root.
  Hosts are POSIX (macOS/Linux). Beads **writes** on a remote project additionally require `br` on the
  remote host's PATH (run by the helper's `beadsExec` RPC); beads **reads** parse
  `.beads/issues.jsonl` directly and do not need `br`.
- **SSH auth:** an explicit identity file when provided, otherwise the SSH agent
  at `$SSH_AUTH_SOCK`. Secrets and full key paths are never logged. Auth is a
  `RemoteTransport` responsibility behind `connect`.
- **Host-key verification:** `Ssh2Transport` connects only to a host whose
  presented key is recorded for it in the user's `known_hosts` or in the app's own
  `userData/ssh_known_hosts`. A changed key, a revoked key and a host that cannot
  be verified are a typed `phase: 'hostkey'` error. An unknown host is offered to
  the user in a native dialog with the key's fingerprint, and only their yes
  records the key (in the app's file, never `~/.ssh/known_hosts`). Rules and
  residuals: "Remote Transport Provider Boundary".
- **Idle aging-out:** `sessionIdleTimeoutMin` (default 20 min; `0` disables)
  bounds the live remote-session set; see the Session Idle Aging-Out section.
- **Helper provisioning:** the matching prebuilt binary is selected from the
  local `remote-helper/dist` manifest by `uname -sm`, SFTP-uploaded to
  `~/.agent-cockpit/helper-<version>-<sourceHash12>-<os>-<arch>` (the name is
  keyed on the build's source hash, so one path is one build for good; a manifest
  without a hash keeps the unkeyed `helper-<version>-<os>-<arch>`), and run over
  an exec channel. Every write goes to a temporary name beside the target and is
  renamed into place (`posix-rename@openssh.com`, or remove-then-rename on an SFTP
  server without it; the temporary is removed on any failure), so the final name
  never holds a partial file and a helper still running from it keeps its inode. A
  present file is skipped when it reports the current source hash and replaced the
  same way when it does not (a damaged upload). Old builds are not pruned: each
  source change leaves one more binary (about 4 MB) per os/arch in
  `~/.agent-cockpit/`, as the mux binaries there also accumulate. At startup the
  helper retargets the `cockpit` CLI link under `~/.agent-cockpit/bin/<os>-<arch>/`
  at itself (see Terminal Callback Socket).

## Linked Documents

- [docs/REQUIREMENTS.md](REQUIREMENTS.md) — objective, scope, FR/NFR,
  acceptance criteria.
- [docs/DESIGN.md](DESIGN.md) — implementation design, flows, full schema, and
  phasing.
- [docs/TEST_PLAN.md](TEST_PLAN.md) — test strategy, scope, and the
  better-sqlite3 ABI constraint.
- [docs/requirements/terminal-callback-socket.md](requirements/terminal-callback-socket.md) —
  the numbered terminal callback socket requirements.
- [docs/design/terminal-callback-socket.md](design/terminal-callback-socket.md) — the terminal
  callback socket implementation design.
- [docs/test/terminal-callback-socket.md](test/terminal-callback-socket.md) — the terminal callback
  socket scenarios, evidence and verification gaps.
- [docs/requirements/unified-tabs.md](requirements/unified-tabs.md) — the numbered unified terminal
  and agent tab requirements (U1 to U13).
- [docs/arch/unified-tabs.md](arch/unified-tabs.md) — unified tabs ownership, lifecycle state
  diagrams and cross-process sequences.
- [docs/design/unified-tabs.md](design/unified-tabs.md) — unified tabs implementation design.
- [docs/design/agent-pane-controls.md](design/agent-pane-controls.md) — agent pane controls: the
  rules for turning a harness capability into a control.
- [docs/design/agent-harness-inventory.md](design/agent-harness-inventory.md) — every Claude SDK and
  Codex app-server surface with the cockpit's support state, comparison and ranked gaps.
- [docs/test/unified-tabs.md](test/unified-tabs.md) — unified tabs scenarios, evidence and known
  gaps.
- [docs/requirements/mux-agent-panes.md](requirements/mux-agent-panes.md) — the numbered agent
  panes in the Cockpit mux topology requirements (MP1 to MP13).
- [docs/design/mux-agent-panes.md](design/mux-agent-panes.md) — agent panes daemon and main design,
  and the mux daemon's explicit-shutdown latch.
- [docs/test/mux-agent-panes.md](test/mux-agent-panes.md) — agent panes scenarios, evidence and
  verification gaps.
