<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=test_breakout -->

# Terminal Callback Socket and `cockpit open` — Test Plan

## Summary

The callback socket is verified in layers: pure unit tests of the wire codec, identity, paths,
broker and injection contracts; integration tests against a real, isolated cockpit-mux daemon; Go
tests of the remote helper and the `cockpit` CLI; tests that run the real Go helper, the real CLI and
the real broker together; component tests of the renderer leg against the real Dockview in jsdom; and a
live acceptance suite that drives the BUILT app with real Cockpit mux panes and keystrokes. Cockpit mux
is the only terminal backend; the scenarios and evidence of the two backends since removed are retired
(their tests were deleted with them). This breakout lists each scenario with its
evidence, describes the live harness, and states plainly what has **not** been executed. Master test
plan: [docs/TEST_PLAN.md](../TEST_PLAN.md). Requirements:
[docs/requirements/terminal-callback-socket.md](../requirements/terminal-callback-socket.md). Design:
[docs/design/terminal-callback-socket.md](../design/terminal-callback-socket.md).

## Strategy

- Every end-to-end scenario uses an isolated mux home and Electron profile owned by the run, never the
  user's persistent resources, with an ephemeral daemon, except the restart scenario, which needs the mux
  daemon to outlive an app relaunch and therefore uses a non-ephemeral isolated mux home with explicit
  cleanup.
- Real binaries over mocks wherever the contract is a process boundary: a real mux daemon on a private
  home for the environment mechanism, a real Go helper over a real socket, the real CLI. Fakes are used
  only where a live counterpart cannot exist in CI (a remote mux bridge, an SFTP server).
- Cross-language contracts are pinned by shared fixture files (`src/shared/callback/fixtures/`) that the
  TypeScript reference and the Go mirror both replay.
- A guard is considered tested only if reverting it fails a test (mutation-checked). The live suite's
  guards were mutation-checked against rebuilt apps (below).

## Scenarios

| #   | Scenario                                                                                                                                                                                                                                                           | Result                           |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------- |
| 1   | Environment-delivery assumptions: mux operands, multi-call CLI/signing/targets, path lengths, rename takeover                                                                                                                                                      | Partly executed (gaps)           |
| 2   | Identity: `pane` read from `COCKPIT_CALLBACK_MUX_KEY` only; a pane of another kind reads as no pane (TS and Go); project derived from the receiving socket; a request cannot name another; missing `pane` accepted; no secret material                                                         | Verified                         |
| 3   | Wire codec round trip, 64 KiB cap, truncated/oversize/malformed frames, unknown `v`; the Go mirror replays the same fixtures                                                                                                                                       | Verified                         |
| 4   | Broker decision: allowlist, rate limit, `bad-request`, refusal when status is not `connected`, `dispatched` before classification, no renderer event for a rejected request                                                                                        | Verified                         |
| 5   | Socket path: deterministic 12-hex hash, spaces in `userData`, `/tmp` fallback with `lstat` checks failing closed, 0700 directory and 0600 socket, remote host-hash and `$XDG_RUNTIME_DIR` naming and length                                                        | Verified (no live host)          |
| 6   | Listener lifecycle: started on `connected`, closed on `disconnected`/`failed` and eviction, lazy, unlinked on project removal                                                                                                                                      | Verified                         |
| 7   | Takeover: newest listener wins via temporary-path `rename`; a stale predecessor can neither hold the path nor delete the newer socket; a helper that loses its RPC stream closes its listener                                                                      | Verified (no half-open)          |
| 8   | Injection at every mux creation site: argv at the three call sites and a live local daemon; the remote mux manager over fakes; creation waits for the bind; explicit project addressing                                                                            | Verified (no live host)          |
| 9   | Retired with the removed backends (a server option the mux does not use)                                                                                                                                                                                           | Retired                          |
| 10  | Environment hygiene: the startup scrub is unconditional and keeps the `COCKPIT_MUX_*` overrides; the local mux daemon starts variable-free (also when `process.env` is contaminated)                                                                               | Verified                         |
| 11  | Retired with the shared-session-name setting (scenario 20 covers a profile that still stores it)                                                                                                                                                                   | Retired                          |
| 12  | Path classification: primary root, linked worktree, symlinked path, symlinked file, unrelated tree (external), no `baseline`, tab id equal to the Explorer's, no remote realpath                                                                                   | Verified                         |
| 13  | Remote reply path: forward, `dispatched`, reader/worker split, connection cap, 4 s forward timeout, shutdown mid-request, event registry, handshake extension, per-project bind/unbind on one host helper, pre-handshake `onClient` hook, hash-keyed atomic upload | Verified (no live host)          |
| 14  | CLI exit codes and deadline, canonical-parent resolution, dispatch before `bootstrapPath`, listener frame cap/deadline/slowloris, helper directories and link retargeting, local link, signer                                                                      | Verified (no Linux/notarization) |
| 15  | Main listener read deadline and `maxConnections`; NUL/newline value rejection; values with spaces and shell characters passed as argv                                                                                                                                                | Verified                         |
| 16  | Renderer leg: a new tab, no duplicate, label and full-path hover, a non-active project records without switching or revealing, keyboard focus stays in the terminal in every Dockview layout                                                                       | Verified (local)                 |
| 17  | Live: `cockpit open` from a mux pane, a split, a new window, in-pane mux commands lacking the variables, two projects never crossing                                                                                                                              | Verified (local)                 |
| 18  | Live remote host: `cockpit open` from a mux pane and a second window (executed); two projects, helper reconnect, half-open drop, mux bridge reattach (not executed)                                                                                                                                                                     | Partly executed (gaps)                   |
| 19  | Restart: relaunch with the mux daemon alive; a re-activated project's existing pane works; a not-yet-activated project reports not-connected                                                                                                                       | Verified (local)                 |
| 20  | Negative: disconnected project or stale socket exits within 5 s; a stored `deterministicSessionNames` (retired) changes nothing for the mux                                                                                                                         | Verified (local)                 |
| 21  | Regression: terminal, mux, IPC, panel-focus and content-tab suites pass                                                                                                                                                                                            | Verified (see gaps)              |

### Evidence

- **1 (partial).** Run on macOS arm64 with Go 1.27.1 and git 2.56. Verified: a single Go binary run through a
  symlink named `cockpit` sees its program name and cross-compiles for darwin/arm64, darwin/amd64, linux/amd64 and
  linux/arm64 (the helper build script targets only darwin/arm64 among darwin builds); `git worktree list
  --porcelain` reports canonical roots; the temporary-socket-then-`rename` takeover works in Node and in Go; the
  default `userData` path is 85 bytes but a long username pushes it over the 104-byte macOS limit, so the `/tmp`
  fallback is required, not optional; `NAME=value` operands to `/usr/bin/env` deliver values including one with a
  space. Not executed: the oldest supported git. (The probes of the removed backends' environment mechanism are
  retired with them.)
- **2, 3, 4, 5, 6, 12, 15.** Unit tests in `src/shared/callback/` and `electron/main/callback/` (identity, codec
  with shared fixtures, broker, socket paths, lifecycle, classification, listener limits) plus the Go mirror's tests;
  a pane of another kind reads as no pane on both sides (`protocol.test.ts`,
  `TestEnvelopeAcceptsAMuxPaneNoPaneAndTreatsAnotherKindAsNoPane`).
- **7.** Node and Go: the newest listener wins on a real socket, a stale predecessor is unreachable and its close
  leaves the newer socket, the owner's close unlinks its own, a replaced path is never touched; a helper that loses
  its RPC stream closes its listener and unlinks, in-process over pipes and as a real helper process.
- **8, 10.** A live local mux daemon on a private mux home (`mux.injection.test.ts`,
  `callback/muxInjectionEndToEnd.test.ts`: the production wiring, an attach made while the bind is pending waits
  for it, a project not bound injects nothing, two projects on one daemon keep their own sockets) plus argv
  assertions at the three call sites; the remote mux manager over fakes (`muxTerminal.callback.test.ts`);
  behavioral tests of the real IPC handlers (`terminalCreationWiring.test.ts`: every local terminal open, mux split
  and mux new window waits for the addressed project's pending listener bind); the local daemon's spawn
  environment (`muxDaemonEnv.test.ts`: no callback variable, the mux overrides kept); the startup scrub
  (`envScrub.test.ts`).
- **13, 14.** Go tests in-process over pipes with the test acting as main (forward, relayed `dispatched`, edge refusals
  never forwarded, argument validation tables, re-encoded forwarding, the helper burst limit on a fake clock, the
  process-wide `connId`, error text cut on a character boundary, the 4 s forward timeout below the 5 s CLI deadline,
  shutdown mid-request, reply validation, the connection cap with a crowd of peers that never read, the reader/worker
  guarantees: a held slow method does not delay `callback.reply`, arrival order is kept, a 3000-request burst never
  blocks the reader, EOF drains what was accepted, the listener is released first); every CLI exit code, silent
  success, logical `$PWD` (in-process and as a real process in a symlinked directory), the canonical parent-only form,
  a deadline test, dispatch before `bootstrapPath` as a real process with a marker `$SHELL`, the CLI never reading
  stdin; helper directory/link creation with `lstat` checks and an atomic retarget against a concurrent reader; one
  helper with two bound projects answers each on its own socket with its own `projectId`, an unbind removes only its
  own socket, a rebind keeps the path and the others, bind and unbind require a project, an older client's handshake
  still binds exactly its project, a slow method never delays any bound project's `callback.reply`, and EOF releases
  every bound socket. The TypeScript side: the host's demultiplexer is registered in the `onClient` hook before the
  handshake and a project's handler before its bind, so an event that overtakes the bind reply is answered and one
  during the handshake is refused rather than dropped; an event for a project not bound on that helper is refused
  `not-connected`, never routed to another project; the demultiplexer answers through the production broker's
  decision function gated on the originating project's status;
  provisioning (hash-keyed names, atomic first upload and replacement, `replaceExecutable` against a fake SFTP:
  temporary removed on any failure, remove-then-rename when `posix-rename` is unavailable); `RemoteProvider` wiring and
  teardown through a real `SessionManager`; and tests with the REAL Go helper, the REAL CLI and the real broker
  (`remoteHelper.integration.test.ts`, `localCli.integration.test.ts`).
  The local link, packaging configuration and the signer's selection and hash refresh are covered; the signer was run,
  and `codesign --verify --strict` passed, on a synthetic bundle.
- **16.** Component level against the REAL Dockview in jsdom (`panelReveal.test.tsx`,
  `callbackOpenWorkspace.test.tsx`, `callbackOpen.test.tsx`, `openCueStore.test.ts`, `statusRegionCue.test.tsx`,
  `appShellCallbackOpen.test.tsx`, and on the main side `rendererForward.test.ts` and `callbackOpenWiring.test.ts`):
  for Content visible in its own group, hidden behind Changes in a non-active group, tabbed behind the Terminal, a
  background tab of the active group or of the group holding the focused element, another group maximized, Content
  itself maximized, closed, and restored from a saved layout — the outcome, that DOM focus stays on the same attached
  element, that Dockview's active panel does not change and that no activation event is emitted; that a plain
  `setActive()` does emit one (the reason the reveal never uses it); that re-adding a closed Content panel never changes
  the terminal's size in the real presets and is declined when there is no room; the persisted focus memory is
  untouched; the status-bar cue and Show; a non-active project records its tab and nothing else; an open for the project
  being switched to is recorded but not revealed in the previous project's layout; payload validation and a main-window
  only send. The live specs below confirm the focus retention with a real shell in a mux pane.
- **21 (recorded at the feature's closeout, before the removed backends went; not re-run since).** `npm run typecheck`: clean. `npm run lint`: 24 problems (23 errors, 1 warning), all in
  unrelated files, none added. Full vitest: 174 test files, 2552 tests passed, 31 skipped (the better-sqlite3 ABI suites
  `store/projects` and `store/notes`, and one opt-in live-mux test), 0 failed; under heavy load two timing-sensitive
  tests can time out (the remote-rpc one-byte-frame test, and the real-repository markdown corpus-parity test with its
  30 s limit) and each passes alone. `go vet` and `go test ./...` in `remote-helper`: ok (about 12 s), also vetted and
  test-compiled for linux/amd64 and linux/arm64. `npm run build`: ok. `npm run test:e2e:callback`: 37 passed (6 in
  `callback-open.spec.ts`, 31 in `callback-acceptance.spec.ts`; about 50 s). The existing live checks
  `npm run verify:content-tabs` and `npm run verify:content-modes`: all pass (local). Not run: `npm run test:e2e:mux`
  (needs a packaged app); the cockpit-mux Go suite has one failing test unrelated to this feature (see the gaps).
- **17, 19, 20** are the live suites described next.

## Live acceptance harness

`npm run test:e2e:callback` builds the app and runs two serialized Playwright specs against the BUILT app
(`playwright.callback.config.ts`, one worker):

- `tests/e2e/callback-open.spec.ts`: the renderer leg in Cockpit mux panes — a real `"$COCKPIT_CLI" open
README.md` typed into the focused terminal adds the tab (label, full-path hover) and the terminal keeps the keyboard
  (the next command typed is run by the shell); a repeat reuses the tab; a closed Content panel is re-added without
  taking focus; with the terminal maximized the open is declined (the keyboard stays, the maximized state is left
  alone) and the status cue's Show exits maximize, shows the file and takes the focus; the real CLI aimed at a
  background project's own socket records its tab there with no switch and no reveal.
- `tests/e2e/callback-acceptance.spec.ts` with `tests/e2e/support/callbackRun.ts`: the integrated acceptance.
  - **Scenario 17.** Cockpit-mux: the root pane's `COCKPIT_CALLBACK_MUX_KEY` is its own terminal key; a split (Cmd+D)
    and a new window (Cmd+T) each get the project's socket with a key of their own and open into A; B's pane created
    after A started the daemon opens into B only; panes made by the in-pane `cockpit-mux pane split` / `window new`
    carry no callback variable and nothing from the outer app while the isolation overrides survive, `"$COCKPIT_CLI"`
    fails in their shell and `${COCKPIT_CLI:?…}` explains; a linked worktree (the same relative name in two worktrees
    is two tabs), a symlinked directory (no new tab), an external file in its logical form, and a stale or a missing
    socket in the environment exiting 3 with no UI change.
  - **Scenario 19.** Cockpit-mux with the isolated daemon alive: with the app quit the sockets are gone; after the
    relaunch the same shell (same pid, byte-identical environment) opens into its project once re-activated; a project
    that was not activated has no listener (exit 3) until it is, then works from its surviving pane. Already-running
    shells gain no new variable and need none: the socket path is deterministic. A NEW split created after the
    relaunch has the variables with a key of its own.
  - **Scenario 20.** A profile that stored the retired `deterministicSessionNames` on: mux injection stays on and
    `open` works (mux sessions are namespaced by the project id).
- **Isolation and cleanup.** Each run owns one short directory (`/tmp/ac-e2e-cb-*`) holding its HOME, mux home,
  report files and git projects, and — for the runs that use the primary socket location —
  its Electron profile (a path with a space, like the real macOS profile). The runs that exercise the `/tmp` socket
  fallback keep their profile in a separate directory under the OS temp dir (a path too long for the primary location);
  teardown removes it and scans for processes that name it as well. The app is launched with the OUTER
  app's `COCKPIT_CALLBACK_*`/`COCKPIT_CLI` in its environment, so the startup scrub is exercised live. Teardown closes
  the app, shuts the mux daemon down through the app (then by signal), removes its
  fallback socket files (never the shared `/tmp/ac-cb-<uid>/` directory) and the directory, and then FAILS the run if
  any process, callback socket, pane shell or directory named for it is still present.
- **Reports, not screen scraping.** The environment and the CLI's exit code, duration and stderr of a pane are written
  to files by commands typed into the pane and read back by the test, so assertions never depend on how the terminal
  wraps a long path.

## Mutation checks

Each of these defects, introduced into the source and the app rebuilt, fails the intended live tests and no others of
its kind: a socket path that changes per app instance (a surviving pane cannot reach the relaunched app); a wrong mux
key; a disabled startup scrub (panes made by the in-pane mux commands inherit the outer app's variables); and a
classification that ignores the canonical path (a worktree reached through `/tmp` and a symlinked directory are
mis-classified). The checks of the removed backends' mechanisms (a project value in their server-start environment,
the shared-session gate) were retired with them. These checks were run when the feature closed, before the removal,
and were not repeated after it.

## Verification gaps

These are not verified, and should not be read as passing:

- **Live remote host (scenario 18), the part not run.** One live run on a Linux host over ssh (a built app, an isolated
  profile, one remote project, no agent sessions; 2026-12-29) executed `cockpit open` from a mux pane and from a second
  window: the helper was provisioned, the panes received the variables, each open returned 0 in a few milliseconds and
  opened a Content tab in the pane's own project with the terminal keeping the keyboard. A missing path also exits 0 and
  opens a tab that shows its own read error (the documented no-existence-check behaviour). Not run: two projects on one
  host, a reconnect or half-open ssh drop during a request, a stale helper after a half-open drop, a mux bridge
  reattach, a split pane, a packaged app and an NFS-shared home.
- **Linux.** The helper's `SO_PEERCRED` check is compiled for linux/amd64 and linux/arm64 and covered by Linux-only
  tests, but those tests have not been run on a Linux kernel; the whole feature has been exercised on macOS only.
- **A packaged, notarized app.** A real `electron-builder` package, its notarization, and the packaged app launching
  the CLI from `Contents/Resources` have not been run; the signer was run on a synthetic bundle only. An Intel Mac has no
  local CLI (the helper build has no darwin/amd64 target).
- **The oldest supported remote git** for `worktree list` is unchecked.
- **No sweep of leftover fallback sockets after a crash (requirement 5).** The app does not clean up the socket file a
  crashed run leaves under `/tmp/ac-cb-<uid>/`: a restarted app replaces its own project's file through the takeover
  rename, and a file left by a profile that never runs again stays. Only the live harness removes its own run's files
  (and never the shared directory); there is no app behavior to test and none is claimed.
- **No pruning of old remote helper builds.** Each source change leaves one more static helper (about 4 MB) per os/arch
  on a remote host; there is no cleanup, by design (see the design breakout).
- **Layouts and platforms of the reveal.** Drag-and-drop arrangement of the layouts in the live app, floating and popout
  Dockview groups, and native window focus (the live specs keep the window hidden and assert DOM focus).
- **Pre-existing, unrelated:** the cockpit-mux Go suite has one failing test
  (`TestOperationsAttachSendsLiveGraphicsOnlyToNegotiatedWTerm`) that fails identically without this feature; the
  packaged Playwright mux suite (`npm run test:e2e:mux`) needs a packaged app and was not run for this change.

## Verification environment

Evidence was recorded on macOS arm64 with Go 1.27.1, git 2.56 and the project's Electron 42 and Playwright versions
(`package.json`), against isolated profiles and mux homes. Run the suites with
`env -u COCKPIT_CALLBACK_SOCK -u COCKPIT_CALLBACK_VERSION -u COCKPIT_CLI npx vitest run electron/main/callback src/shared/callback`,
`cd remote-helper && go vet ./... && go test ./...`, and `npm run test:e2e:callback`.

## References

- [docs/TEST_PLAN.md](../TEST_PLAN.md) — the master test plan and quality gates.
- [tests/e2e/callback-acceptance.spec.ts](../../tests/e2e/callback-acceptance.spec.ts) and
  [tests/e2e/support/callbackRun.ts](../../tests/e2e/support/callbackRun.ts) — the live acceptance suite.
- [tests/e2e/callback-open.spec.ts](../../tests/e2e/callback-open.spec.ts) — the renderer-leg live spec.
