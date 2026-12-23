<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=test_breakout -->

# Agent Panes in the Cockpit Mux Topology — Test Plan

## Summary

Agent panes are verified in three layers: Go tests of the daemon and its catalog (recovery and handoff
tests need the `libghostty` build tag, because recovery is stubbed out without it), main-process tests of
the placement coordinator, the resume facts store and the mux channel (fake daemons and fake brokers), and
jsdom tests of the strip, the pane tree, the ended body and the hand-offs. Three live runs of the built app
on an isolated profile (a throwaway Electron profile and a private mux home owned by the run, the daemon
built with its `libghostty` tag) covered the crash and
reconcile path end to end. This breakout lists each scenario with its honest state. Master test plan:
[docs/TEST_PLAN.md](../TEST_PLAN.md). Requirements:
[docs/requirements/mux-agent-panes.md](../requirements/mux-agent-panes.md). Design:
[docs/design/mux-agent-panes.md](../design/mux-agent-panes.md).

## Strategy

- Daemon behaviour is pinned at the daemon boundary (`cockpit-mux/daemon`, `cockpit-mux/persistence`), with
  real SIGKILL-and-reload of a daemon process for the recovery scenarios.
- Main's decisions are pinned against a fake `MuxAgentPaneApi` and a fake broker list
  (`electron/main/agent/muxPanes.test.ts`), so reconcile, close and the destroy checks run without a daemon.
- The residency latch is pinned through a real `LocalProvider` and a real `RemoteProvider` over a shared fake
  daemon that counts launches and probes (`electron/main/providers/local/muxResident.test.ts`,
  `electron/main/providers/remote/muxResident.test.ts`, fake in `fakeMuxDaemon.ts`), and the shared helper and
  per-daemon settlement in `muxConnection.test.ts`. Each part of the latch (awaiting an open in flight, the local
  probe, the refusal release, the per-daemon release and re-latch, keeping instances replaced during the await,
  leaving the provider untouched when nothing was reached, closing terminals after a probe stop, the resolved
  remote daemon key, letting an in-flight attach complete) was removed in turn and at least one case
  failed each time.
- Stated states follow the scenario vocabulary: **executed-pass** means every clause was executed and
  observed at the named layer; the Notes column says which clauses were also seen live and which were not.

## Scenarios

| ID | Scenario | State | Evidence | Notes |
| --- | --- | --- | --- | --- |
| MAP1 | A catalog written before kinds loads as terminal panes with the same keys, windows and layout. | executed-pass | `TestPanesWrittenBeforeKindsReadAsTerminalPanes`, `TestRecoveryReadsAPreKindCatalogAsTerminalPanes` (tagged) | Go only. |
| MAP2 | An agent pane created in a new window and as a split: both listed with kind, key and host reference; no pty. | executed-pass | `TestAgentPaneIsCreatedInANewWindowAndAsASplitWithoutAPty` | Go only. |
| MAP3 | SIGKILL with two windows (one mixed split): the reloaded topology has the same windows, layout, active pane, keys and host references. | executed-pass | `TestAgentPanesSurviveDaemonSIGKILLWithTheirTopology`, `TestAttachAndResizeKeepTheSavedTopologyAcrossSIGKILL` (tagged) | Also seen live (MAP10). |
| MAP4 | After MAP3 the app reconciles: a live session shows in place; a gone one shows ended with its resume path. | executed-pass | `muxPanes.test.ts` "MAP4 (main half)" and "resume facts … survive an app restart", `AgentPaneLeaf.test.tsx` | Live: executed (live and ended panes in place after a relaunch). |
| MAP5 | Select, zoom, ratio and close on an agent pane; close ends its session and leaves the layout consistent. | executed-pass | `TestAgentPaneSupportsSelectZoomRatioAndClose`, `muxPanes.test.ts` "stops the host first, then destroys the pane" | Not exercised live. |
| MAP6 | Input broadcast never reaches an agent pane. | executed-pass | `TestInputBroadcastSkipsAnAgentPane` | Go only. |
| MAP7 | A daemon without the create operation: agent tabs keep working and nothing fails. | executed-pass | `muxPanes.test.ts` "MAP7 (main half)", `useUnifiedStrip.test.tsx` "MAP7", `TestUnknownOperationIsStillRefusedAsUnknown` | No live run against an older daemon binary. |
| MAP8 | Reconcile is idempotent: an unplaced live session gets exactly one pane; a second reconcile or a restart adds none. | executed-pass | `muxPanes.test.ts` "MAP8" (five cases, including concurrent reconciles and a bind) | Live: executed (no duplicate pane after repeated connects and a relaunch). |
| MAP9 | A hand-off to a terminal pane in a mixed split works and keeps its refusals; an agent pane is never a typing target. | executed-pass | `terminalInput.test.ts` "MAP9" (two cases) | Not exercised live. |
| MAP10 | Live, built app, isolated profile: a window with an agent pane and a terminal split survives a daemon SIGKILL and relaunch. | executed-pass | Live runs (ad-hoc drivers, not committed) | Local only. |
| MAP11 | The last shell of a mixed session exits, then SIGKILL and reload: the agent panes and layout remain. | executed-pass | `TestExitOfTheLastShellKeepsAMixedSession`, `TestAgentPanesSurviveTheLastShellExitingThenSIGKILL` (tagged) | Go only. |
| MAP12 | `mux.upgrade` with an agent pane present completes and the pane survives it. | executed-pass | `TestHandoffCarriesAnAgentPane`, `TestHandoffManifestVersionDependsOnAgentPanes` (tagged) | Go only. |
| MAP13 | A daemon that predates agent panes refuses a home that holds one and leaves the catalog unchanged. | executed-pass | `TestAgentPaneRaisesTheSchemaAndAnOlderDaemonRefusesTheHomeUnchanged`, `TestCatalogWithoutAgentPanesStaysReadableByAnOlderDaemon`, `TestSchemaIsRaisedBeforeAnAgentPanesRowsAreWritten` | The older daemon is simulated by a catalog handle capped at the previous schema, not an older binary. |
| MAP14 | A window holding only an agent pane is not reported exited or gone by the daemon or the strip. | executed-pass | `TestWindowWithOnlyAnAgentPaneIsNotExited`, `terminalTabsSource.test.ts` "a window holding only an agent pane is not gone" | Not exercised live. |
| MAP15 | Agent tab names and order are unchanged across a daemon SIGKILL and relaunch. | executed-pass | `useUnifiedStrip.test.tsx` "MAP15" (three cases), `terminalTabsSource.test.ts` "(MAP15)" | Live: executed. |
| MAP16 | Close: a session that refuses to stop keeps its pane; a pane destroyed from outside is recreated at reconcile for a live session; another profile's session is left alone. | executed-pass | `muxPanes.test.ts` "MAP16" (five cases) | Live: partial. A pane removed outside the app came back at reconcile; a session refusing to stop and another profile's pane with a live session of its own were not run live. |
| MAP17 | A pending (pre-consent) agent tab gets no pane; a project with no logical session gets its first agent pane. | executed-pass | `muxPanes.test.ts` "MAP17" (four cases), `pendingAgent.test.ts` | Not exercised live. |
| MAP18 | `respawn` and `attach` (and `write`, `resize`) on an agent pane are refused. | executed-pass | `TestAgentPaneRefusesRespawnAttachResizeAndWrite` | Go only. |
| MAP19 | Residency: a disconnect never stops the daemon. After an explicit shutdown that stopped it (over the project's channel, an open still launching, or a local probe of a running daemon), no on-demand open of any project of that daemon starts it again until that project connects again, and another project's dropped channel does not reattach. A project of a stopped daemon whose own shutdown failed is latched too. A shutdown that stopped nothing (nothing running, nothing reached, or a refusal) starts nothing, touches nothing, and leaves every project of that daemon working, including after a later channel drop. | executed-pass | `local/muxResident.test.ts` (ten cases), `remote/muxResident.test.ts` (six cases), `muxConnection.test.ts` "explicit shutdown latch", "shutdownMuxLatched", "shutdownMuxDaemons" | Fake daemon only. Not exercised live: the built app was not run after this latch landed, and no remote host was used. |

### Evidence

- Go: `go test -count=1 ./...` and `go test -tags libghostty -count=1 ./...` in `cockpit-mux/`. The tagged run
  covers every scenario above that names a tagged test. The untagged run carries one pre-existing failure
  unrelated to agent panes (`TestOperationsAttachSendsLiveGraphicsOnlyToNegotiatedWTerm`, graphics need the tag).
- TypeScript: `env -u TMUX -u TMUX_PANE npx vitest run` over the files named above.
- Live: three runs of the built app on an isolated profile drove a mixed window through a daemon SIGKILL and
  relaunch (MAP10), the reconcile after it (MAP4, MAP8), tab order and names across it (MAP15), and a pane
  removed outside the app (MAP16, partially).

## Verification gaps

- **Remote.** Agent panes are not placed on a remote project's mux (out of scope); nothing remote was run.
- **A session that refuses to stop**, and **another profile's pane beside a live session of that profile**, are
  covered only by main-process tests against a fake broker.
- **An older daemon binary** was not run against a home holding an agent pane; the schema gate is tested with a
  catalog handle capped at the previous schema.
- **Residency (MAP19)** is covered by tests over a fake daemon; a live "shut down, then use the app, then quit"
  run of the built app was not performed after the latch landed.
- **The remote provider's latch** is tested with a stand-in launcher and no SSH host: the real SSH launch, a
  remote daemon refusing, and a remote link dropping during the shutdown were not run. A remote project with no
  channel reports `not-open` and cannot stop a daemon on its host on its own.

## Verification environment

macOS; the daemon built from `cockpit-mux/` with and without the `libghostty` tag against the
repository's pinned libghostty-vt build; Node and Electron as pinned by the repository.

## References

- [docs/requirements/mux-agent-panes.md](../requirements/mux-agent-panes.md) — MP1 to MP13.
- [docs/design/mux-agent-panes.md](../design/mux-agent-panes.md) — daemon and main design.
- [docs/test/unified-tabs.md](unified-tabs.md) — the unified strip's scenarios.
- [docs/TEST_PLAN.md](../TEST_PLAN.md) — master test plan.
