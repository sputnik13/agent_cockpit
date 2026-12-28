<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=operations -->

# Process Lifecycle and Leak Findings

## Scope and outcome

This record covers local `cockpit-mux` processes, PTY shells and their child
helpers, Electron/Playwright test processes, and packaging commands. Automated
teardown is scoped to a unique profile, mux home, process group, or temporary
root. It must never signal the live Electron instance launched from
`node_modules`, the default mux daemon, or a user profile's mux daemon. Cockpit
mux is the only terminal backend; terminal sessions an older build left running
under another backend are never listed, signaled or removed.

## Root causes and evidence

### Cockpit mux became orphaned

`LocalMuxLauncher.launch()` previously started the mux detached with stdin
ignored, then called `unref()`. The daemon had no observable owner, so Electron
exit or SIGKILL left it reparented to PID 1. `will-quit` closed provider clients
but did not stop the daemon. The daemon accepted SIGTERM but did not watch its
parent. Its `Operations.Close()` boundary retained persisted snapshots, which
was useful for state recovery but did not establish process ownership.

An interim fix gave every Electron-launched daemon an inherited owner pipe,
which made the daemon stop on app quit or SIGKILL. That contradicted the mux
contract: users expect live panes to survive closing and reopening Cockpit.
Production `LocalMuxLauncher` now starts an unowned, detached daemon by default;
Electron quit releases clients but does not close the daemon. The owner pipe is
opt-in through `COCKPIT_MUX_EPHEMERAL=1` for isolated test/development runs
whose guardian also owns teardown. The dedicated owner-pipe SIGKILL test uses
that mode; normal topology/relaunch tests exercise production lifetime.

Version 5 of the handoff manifest transfers each PTY session ID plus the
leader start-time identity captured at original launch. Older manifests
without that identity are rejected; the old daemon remains authoritative rather
than adopting a PID it cannot verify. The replacement begins pane-exit
monitoring only after acknowledging ownership; adopted panes observe the
original leader identity instead of treating a missing `exec.Cmd` as an
already-exited shell.

Accepted limitation (user decision, 2026-09-29): the replacement samples
adopted session members while the original leader identity is verifiable. A
helper created after the last successful sample and before the shell exits can
be absent from the captured identity set. Scanning all processes by the numeric
SID after the leader disappears is not a safe fallback: a fully emptied session
can release its SID, which can then be reused by an unrelated session before a
later scan. The current cleanup therefore fails closed and may leave that
narrowly timed helper alive. Closing this gap would require continuous
ownership across handoff (for example, a lifecycle reaper that retains wait
ownership or a stable per-pane supervisor); more frequent polling alone is not
a correctness fix.

### Shell helpers survived direct-PID termination

Pane cleanup previously killed only `exec.Cmd.Process`, which is the shell
leader. Shell integrations and helpers can outlive that process; the observed
zsh/gitstatusd population was consistent with this failure. Interactive job
control can put helpers in process groups other than the shell's group, so
cleanup enumerates kernel process-session membership and signals each member
with TERM, then uses KILL after a bounded grace period. The SID is the private
PTY session created for that pane, not a process group; this includes job-control
helpers and reparented children. An owned pane now observes the shell's exited,
unreaped state (Darwin process-table zombie state; Linux `waitid(WNOWAIT)`),
cleans the private session while the leader still pins its PID/SID, and only
then calls `cmd.Wait()`. An observer failure skips SID-based signaling and
waits/reaps only the owned child. On an adopted pane, the daemon also verifies
the original leader's start identity and records each observed member's start
identity while the leader remains valid. After leader exit, only those
recorded PID/start-time pairs that still belong to the original SID are
signaled; new processes are never selected by a possibly reused SID. After
cleanup, the reader drains PTY EOF and stops on a bounded timeout so a retained
duplicate master cannot hold the lifecycle watcher forever.

Natural pane exit and daemon shutdown serialize attachment finalization under
the operations lock. The attachment's recorder/database handles must not be
closed by the exit watcher while `Operations.Close()` is finalizing its final
keyframe.

### Isolated runs reached shared session resources

Test and isolated launches once shared a long-lived terminal server with the
user's own instance, so a scenario could add sessions to it. Packaged E2E,
explicitly isolated-development, and `bin/run-isolated` runs now set
`AC_ISOLATED_RUN=1` together with their own `COCKPIT_MUX_HOME`, so their daemon,
catalog and sockets live under that run's temporary root. The persistent
callback e2e run (`tests/e2e/support/callbackRun.ts`) sets only its own
`COCKPIT_MUX_HOME`: it carries neither the marker nor the ephemeral flag, so it
is not an isolated run in the sense of this section, though its daemon and
sockets still live under its own temporary root. Isolated development
and `bin/run-isolated` also set `COCKPIT_MUX_EPHEMERAL=1`, so the daemon stops
with the app (owner pipe); E2E scenarios that exercise production lifetime leave
it unset, and the supervisor stops their daemon (below).
`bin/run-isolated` starts a detached guardian
(`scripts/isolated-run-guardian.mjs`) before packaging; it watches the launcher
and app identities, stops only the processes the run started (and their
descendants) or whose command line names the run's temporary profile or build
directory anywhere (this intentionally covers orphaned agent brokers, the
agent-start helper, crashpad and the callback `cockpit` binary, which carry the
directory only in their executable path). A bystander such as
`tail -f <profile>/app.log` is therefore also reaped; keep inspection commands
off the run's directory names. The guardian removes the temporary profile, and removes an incomplete build
directory if the launcher dies before app launch. A successful isolated app
build remains available.

### Playwright hooks were insufficient on hard termination

The E2E spec had `afterEach` cleanup for ordinary completion, but a SIGKILL of
the Playwright runner bypasses all test hooks. The old cleanup also waited only
for SIGTERM of a detached mux and did not verify completion. The suite now runs
under `scripts/run-mux-e2e.mjs`: Playwright, Electron, and their non-detached
children share a dedicated process group; the supervisor terminates/verifies captured, identity-checked groups,
stops the run's profile-scoped mux daemon (its `--home` is unique to the run;
never a broad `pkill`), removes its unique temp root, and checks for app/mux
commands scoped to that root. Only
the separate owner-pipe SIGKILL regression sets `COCKPIT_MUX_EPHEMERAL=1`.
A run-scoped bootstrap remains the
detached-group leader while Playwright runs, so the guardian can identify the
exact group even if the supervisor dies before publishing the runner owner
record. Process manifests are atomically published. SIGINT/SIGTERM
routes through the same bounded teardown. The public-entrypoint SIGKILL
regression runs a packaged app, mux daemon, and Playwright, then verifies all
three are gone. The separate owner-pipe check verifies
mux shutdown without allowing process-group cleanup to mask a broken owner
pipe.

The dev launcher has a separate detached guardian in both modes. A short-lived
launcher starts the guardian in a detached process group before the build
begins. The launcher owns a local socket connection; if it exits or is
SIGKILLed, the guardian detects EOF and stops the `electron-vite` process tree
using captured PID/start-time/command identities. Normal `npm run dev` does
not override Electron `userData` or the default mux home, and its guardian
never signals the default mux daemon. It retains the historical
`agent-cockpit` dev profile, separate from packaged production's `Agent
Cockpit` profile, because the user chose not to migrate existing profile data.
`npm run dev:isolated` instead uses a temporary profile and mux home (with
`AC_ISOLATED_RUN=1` and `COCKPIT_MUX_EPHEMERAL=1`); the guardian cleans only
those resources. `npm run dev:isolated -- --persist <dir>` keeps its profile and
mux home under `<dir>` and carries neither the marker nor the ephemeral flag. In both modes, the
guardian removes its own temporary control root. Process-group signaling is
permitted only while its exact leader remains present, so an old PGID cannot
target a later unrelated group. The regression fixture SIGKILLs the controller
in both modes and verifies child reaping plus the normal-versus-isolated
resource boundary.

### Repeated spawner and restore behavior

The 2026-09-29 process census found a stale `npm exec electron-builder` →
`electron-builder` → `7za` process tree from the isolated `e2e-rehydrate-2`
packaging run, aged about ten days. That exact stale process tree was stopped
after confirming its command line and did not belong to the live app. The
current process/launch-agent census found no active `mux-merge-validation`
loop, related launchd job, or running agent task. Therefore the source of the
historical repeated `mux-merge-validation-*` launches is not established; no
watcher, cron, or launchd spawner should be claimed without further logs.

The daemon restore path loads persisted panes as recovered snapshots with no
PTY and no command. It does not recreate one shell per stored session, so
restore-on-start does not explain the observed shell bursts. Explicit session
destroy and natural exit already route through logical-session reaping that
removes catalog/history data; shutdown finalizes the terminal snapshot and
marks the logical session dead.

## Session lifetime policy

- Production Cockpit mux daemons and live shells survive Electron quit/relaunch.
  The daemon is detached and is stopped by explicit mux shutdown or host-level
  process management, not by the Electron `will-quit` hook. If the daemon itself
  is stopped, its live panes are terminated and daemon-restart restoration is
  not guaranteed. `COCKPIT_MUX_EPHEMERAL=1` opts isolated tests/development
  into owner-pipe shutdown; their guardian must still reap the exact profile.
- Closing a pane/session explicitly reaps its persisted catalog/history. A
  normal Cockpit quit is not a session close and must not reap that state.
- Test and isolated-dev mux daemons are intentionally ephemeral, use a mux
  home unique to the run, and are removed after it. The supervisor never
  queries or signals the default mux daemon or a user profile's daemon.
- The app, its tests and its scripts start no other terminal multiplexer, and
  never signal sessions an older build left running under another backend.

## Verification contract

Run from the repository root:

```sh
npm run test:e2e:mux
npm run test:e2e:mux:supervisor
npm run test:e2e:mux:supervisor:interrupt
npm run test:e2e:mux:verify-cleanup
npm run test:e2e:mux:guardian
npm run test:dev:supervisor
node scripts/test-isolated-run-guardian.mjs
```

These checks verify ordinary supervisor cleanup, interrupt cleanup, owner-pipe
cleanup after forced Playwright termination, public-entrypoint cleanup with a
live packaged app and mux daemon, and dev/isolated-launcher cleanup after
SIGKILL. Record before/after counts for `cockpit-mux|gitstatusd`; those global
counts must not increase. The count is a read-only process listing. All cleanup
commands operate only on the processes and temporary paths created by that run.
