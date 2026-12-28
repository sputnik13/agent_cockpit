<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=test_breakout -->

# Unified Terminal and Agent Tabs — Test Plan

## Summary

The unified tabs are verified in three layers: unit and main-process tests of the pure rules (strip
composition, consent, attention folding, the hand-off text rules, the two-views ordering), jsdom component
tests of the strip, the workspace and the hand-off choosers (most guards mutation-checked: the test fails with
the fix reverted), and live runs of the built app against stubs. Most scenarios run
against stubs only: a stub shell, a fake agent session host standing in for both harnesses, a stub harness
binary for the two-views toggle, and no real Claude or Codex. A scenario that needs a real harness needs a
quota go-ahead and was not run. This breakout lists each scenario with its honest state, the evidence, and the
known gaps. Master test plan: [docs/TEST_PLAN.md](../TEST_PLAN.md). Requirements:
[docs/requirements/unified-tabs.md](../requirements/unified-tabs.md). Design:
[docs/design/unified-tabs.md](../design/unified-tabs.md).

## Strategy

- Live runs use the built app with a throwaway Electron profile and a private mux home owned by the run
  (headless, never the user's persistent profile or sessions); the mux daemon is built with its libghostty tag
  so its pane renders. The live drivers are ad-hoc scripts that are not committed; their observations are
  recorded below.
- The live runs were recorded while the app still had two other terminal backends, since removed; they were
  run on each backend of that time. Only the Cockpit mux observations are kept as evidence below; a clause seen
  only on a removed backend is stated as not run on the mux. None was repeated after the removal.
- A fake session host speaks the agent host protocol for both harnesses (start, approval requests, listing
  and resuming earlier sessions), so consent, attention, close rules, hand-offs and the picker run without a
  real harness.
- Stated states: **pass** means every clause was executed and observed; **partial** names what was not; an
  **accepted gap** is a clause that stays unexecuted, with its risk recorded under "Verification gaps".

## Scenarios

| ID | Scenario | State |
| --- | --- | --- |
| UT1 | With no agent tabs, select, reorder, close and create terminal tabs behave as before apart from the named changes (icon, name and rename, `+` and close on the strip, new-tab directory); rename works | Pass on the mux (macOS, `/bin/sh` stub shell). Not run: another user shell, Linux |
| UT2 | Create a terminal, a Claude and a Codex tab; drag them into an interleaved order; restart the app and switch projects: the order is restored | Pass on the mux (fake host for both harnesses). Not run: a second window, a crash restart |
| UT3 | A backend list sync that drops a window removes only that terminal tab; an agent tab is never pruned; a tab created outside the strip is picked up at the end of the strip on the next sync, not immediately | Partial: the drop clause passes on the mux; the external-create clause was observed only on a removed backend; on the mux a window made in a pane (`cockpit-mux window new`) was not run |
| UT4 | The `+` button and primary+T create a terminal at once in the active tab's folder (main creates it and answers with the window); "New agent…" and primary+Shift+T open the New agent dialog (also the resume path), where ↵ starts with every field defaulted and an unapproved folder shows the approval text | Partial: the create path, the dialog and its keys pass in jsdom and against a real mux manager with a fake daemon ([docs/TEST_PLAN.md](../TEST_PLAN.md) "One Create Path Scenarios"). Not run: the launched app since the create path changed (the earlier `+` menu passed on stubs, on the mux); a consented start with a real harness; picking an earlier session from a real harness's list |
| UT5 | An unconsented directory shows the disclosure in the tab and starts no host before Start; Cancel closes without starting; Start records consent; the next launch is immediate; Settings revokes it; no harness config changes | Partial, accepted gap (below): every step on stubs; pressing Start with a real harness and inspecting a harness's own configuration were not done |
| UT6 | Closing a terminal tab is unchanged; an agent tab closes without a prompt when idle and asks when a turn or approval is pending; an ended session is reopenable from the picker | Pass for every stub-runnable part on the mux (ask on a running turn, Keep ends nothing, idle closes with no host left, terminal close unchanged, reopen from the picker with Resume disabled and Show offered while open). Partial: the real Claude or Codex turn state was not exercised |
| UT7 | A pending approval sets the tab mark and the status count; the jump command from another panel selects that tab and reveals no other panel; answering clears it; the OS notification fires only when enabled and unfocused and carries no conversation text | Partial, accepted gap (below): marks, count, jump from the Changes panel with every dock group's active tab unchanged, reload, and answering all observed on stubs; the OS notification only through a mock seam |
| UT8 | "Type in terminal tab" writes the command with no newline to the chosen live terminal tab and leaves the approval pending; with no terminal tab it offers to create one | Pass on stubs, on the mux (command at the prompt unexecuted, bracketed markers only while a program enabled them, approval pending, multi-line refused with the screen unchanged, focus in the terminal). Partial: a closed-tab race was not observed live, and no live run recorded the broadcast refusal (unit-tested) |
| UT9 | "Ask an agent" attaches the selection to the chosen composer within the size limit and sends nothing | Pass on the mux: the chord path, the right-click path, the new-session consent path and truncation |
| UT10 | The two-views toggle ends one view and resumes the same session id in the other, confirms while a turn is running, and is hidden where no harness terminal window exists | Partial, accepted gap (below): on the mux with a stub harness, native to terminal and back with the same session id, a project switch mid-toggle, a late harness exit, the mux close prompt, an old daemon (`{open:true, resume:false}`) and a daemon restart all observed |
| UT11 | A saved layout containing the `agents` panel loads without it, keeps the group in place, and shows the running agent tabs; both presets show the unified group; no layout is discarded | Pass, recorded on a removed backend (layouts injected into the saved layout key, both "within the terminal group" and "in place of terminal"; the migration does not depend on the backend). Not run: on the mux, remote, a layout written by a real older profile |
| UT12 | New shortcuts do not collide with the existing keymap or the terminal keyboard scope; focus lands in the new or selected tab's input | Partial: keymap and focus cases pass in jsdom (primary+Shift+T opens the New agent dialog, Alt+1..4 choose the agent by the physical digit key, primary+Shift+X and primary+Shift+O are not bound; the new terminal takes focus once shown; a dialog that created a tab hands the keyboard to it). Not run: the launched app since the create path changed (earlier: composer focused after a consented start, primary+T from an agent composer focusing the new terminal on the mux), Linux, a real harness |
| UT13 | Switching between a terminal tab and an agent tab loses no terminal content, agent draft or scroll, causes at most one client-size push per switch and none when the size is unchanged, and a hidden terminal never pushes; a reattach and a resize while an agent tab shows are applied when the terminal tab is next shown | Partial, accepted gap (below): content, draft and scroll kept, and zero same-size pushes on every switch, on the mux; zero pushes while hidden through a window resize and one on the next show were observed only on a removed backend |
| UT14 | A strip with 20 tabs scrolls, lists every tab in the overflow menu and keeps `+` visible | Pass on the mux (21 tabs). Not run: other window sizes, Linux scrollbars |
| UT15 | The strip is a tab list with keyboard navigation and labels; tab state is never conveyed by colour alone | Pass on the mux. Not run: a real screen reader, contrast measurement, forced-colors mode |
| UT16 | Agent tabs show the session's directory and branch; terminal tabs show the project directory with the active worktree's branch in the hover tooltip; a new tab opens in the launching agent tab's directory, else the active worktree | Pass on the mux live and in unit tests |
| UT17 | Rename works for agent tabs and terminal tabs and persists; closing the last tab leaves the empty start state; a disconnect clears and restores agent tabs without losing order; an adapter that throws leaves the saved order untouched; a consent record for a missing directory is ignored; on a remote project the `+` menu offers no agent entries | Partial, accepted gap (below): every local clause passes (the throwing adapter in unit and jsdom tests only); the remote disconnect clauses were not run |
| UT18 | A pending approval in a background agent tab (no mounted view) sets the mark and count, and a hand-off can attach to its composer | Partial, accepted gap (below): background attention passes on the mux (another project on screen, zero agent panes mounted); the hand-off into an unmounted composer is unit-tested only |
| UT19 | A project remembers its agent sessions: with agent tabs open, the sessions' hosts end (idle period, or with the host) while the project is disconnected; on reconnect each tab is listed at once, in its saved place, shows "Restoring…" with no Restart or Close while its start is in flight, then is running, resumed, with nothing sent to the harness and no tab selected (or not running with the reason when the start fails); a closed tab stays closed; an unapproved directory starts nothing and its tab asks; a failed start leaves a not-running tab with the reason and is not retried by itself; a session the helper still runs is not started twice; the idle period follows the Preferences choice for sessions started afterwards | Partial, accepted gap (below): every clause passes in main-process tests against the real helper build and a stand-in `codex app-server`, and in renderer tests. Live, one clause only: the cross-host live run 7 ([TEST_PLAN.md](../TEST_PLAN.md) "Cross-Host Scenarios", T-CH4), in the app with a real Claude on a remote host, stopped a conversed session's broker while its host was down; on reconnect it came back in its tab's place, resumed in its own session with nothing sent (the effort chosen at start was lost). The other clauses were not run live |

### Evidence

- Strip, order and verbs (UT1, UT2, UT3, UT14, UT15, UT17): `workspaceTabsStore.test.ts` (one source never prunes
  another's keys; pruning only against authoritative lists), `terminalTabsSource.test.ts`, `useUnifiedStrip.test.tsx`,
  `unifiedTabStrip.test.tsx`, `terminalWorkspace.test.tsx`, `muxPanelActions.test.tsx`, `muxRootClaim.test.tsx`
  (a failed or backgrounded root shell releases its claim). Live: on the mux a window destroyed through the daemon
  removed only that terminal tab and left both agent tabs and the rest of the order in place. Live
  empty-start cycle on the mux (close the last tab, New terminal) re-ran clean three times.
- One way to start an agent with a choice (UT4, UT17): `terminalWorkspace.test.tsx` "one way to start an agent
  with a choice, for every harness" and the mux block's "beside this pane" case: the create menu and the empty
  strip hold New terminal, New agent… and New terminal in another folder… with no entry per harness; the
  "beside this pane" entries list the harnesses in `HARNESS_IDS` order (a longer list gives one more entry with
  no UI edit); an agent tab opened with no dialog calls `agent:start` with its own harness, the project
  directory and no tool level (Pi's consent asked and recorded like the others); New agent… is disabled with
  the reason when the project has no directory, while a terminal still opens. The harness is chosen in the New
  agent dialog (`AgentLauncher.test.tsx`). The earlier per-harness menu entries and their chords are gone with
  their tests. Not run live, and no Pi session was started.
- Consent (UT4, UT5, UT17): `electron/main/agent/consent.test.ts`, `electron/main/agent/ipc.test.ts`,
  `electron/main/ipc/settingsConsent.test.ts` (a settings patch cannot write the record), `electron/main/ipc/harnessTerminal.test.ts`,
  `pendingAgent.test.ts`, `AgentLauncher.test.tsx`, `settingsConsent.test.tsx`. Live on a throwaway profile: the disclosure
  with no host and no new process, Cancel with no host, the record checked per harness and directory, the settings file
  holding only app keys after Start.
- Attention and close (UT6, UT7, UT18): `src/shared/agent/attention.test.ts`, `electron/main/agent/brokerManager.test.ts`
  (over the real helper: every listed session attached with no view mounted, an end heard only from the helper, main's
  own stops announced), `electron/main/agent/attentionLedger.test.ts`, `electron/main/agent/notify.test.ts` (only when
  enabled and unfocused), `attentionStore.test.ts`, `attentionNotifier.test.ts` (no conversation text, neither session
  title nor request), `attentionUi.test.tsx`, `draftStore.test.tsx`.
- Hand-offs (UT8, UT9): `handoff.test.ts`, `terminalInput.test.ts` (the window's active pane by the topology; the
  broadcast refusal; an unreadable daemon inventory refuses; an agent pane refused and no other pane chosen; a window
  on another host refused before anything is read), `handoffChoosers.test.tsx`, `handoffWorkspace.test.tsx`,
  `askAgentAffordance.test.tsx`, `muxSelectFocus.test.tsx` (a deferred mux pane refocus no longer closes an open
  context menu), `xtermAdapter.real.test.ts`, `wtermAdapter.test.ts`.
- Two views (UT10): `twoViews.test.ts` (pre-checks, rollback in both directions, the same session id, the busy confirm,
  hidden for remote, a daemon with no harness window and a mux project with no terminal window, kept on
  `{open:true, resume:false}`, authoritative close, project switch mid-toggle), `muxTerminal.harness.test.ts`, and the
  mux daemon's Go tests for `pane.respawn` and the stored resume spec.
- Layout (UT11): `layout.test.ts`, `workspace.test.tsx`, `callbackOpenWorkspace.test.tsx`.
- Hidden bodies and disconnect (UT13, UT17): `terminal.test.tsx` (a hidden host never sizes; no same-size push; a
  real size change still goes out; retire and re-acquire across a disconnect),
  `electron/main/providers/sessionManager.test.ts` (the soft-disconnected status),
  `src/renderer/workspace/panelDataSync.test.ts`.
- Context and shortcuts (UT12, UT16): `tabShortcuts.test.ts`, `branchFor.test.ts`, `useUnifiedStrip.test.tsx` (the
  terminal tab context), `agentPanes.test.tsx`.

- Remembered sessions (UT19): `restore.test.ts` (the plan: held, resumed, superseded, nothing to resume, halted, the
  cap; the pass: one per connection and shared by concurrent callers, keyed on the project asked for, successive
  connections never overlapping, a pass cut short not kept, consent refusal writing nothing, a failed start halted and
  not retried, the cap across reconnects, an idle end not counted as a failure), `resumeFacts.test.ts` (the tab memory
  in the same file: a file from before it loads unchanged and starts nothing, add, close, validation of every field,
  the size bounds, another profile untouched), `brokerManager.test.ts` with the real helper build and a stand-in
  `codex app-server` (a session whose broker was stopped behind the app is started again under its own agent id with
  `thread/resume` and no `turn/start`; a second call and a reconnect start no second broker; an app restart with the
  same memory; an unapproved directory starts nothing, its tab is listed not running with harness, directory and
  reason, and a restart from it resumes; a missing directory halts with the reason and is not retried; a harness the
  helper reports ended is not started again; a replaced attach is not taken for an ended harness; the idle field is
  accepted by the helper, refused out of bounds, retried without it on an older helper and never sent at the
  default; while a start is in flight the tab is listed at once and its session is `restoring` on its snapshot and its
  status with Restart, Close and a resume of the same thread refused, then up; a start that fails in flight turns
  the restoring tab not running with the reason and offers Restart again), `ipc.test.ts` (`agent:list`,
  `agent:status-watch` and `agent:panes-reconcile` start the pass and answer while it is still running; a failed
  pass never fails the listing), `restore.test.ts` also (a session is restoring synchronously from the call, listed
  at once and attached, stops restoring as soon as the helper shows it needs no start, settles one at a time with a
  recheck each and one pane reconcile per pass; a pass that cannot ask the helper or a disconnect drops its marks;
  a forgotten tab is never listed), `muxPanes.test.ts` (a reconcile keeps a remembered tab with neither pane
  nor session; a close off the mux; a restoring pane is reported live without a resume path, then ended),
  `agentPanes.test.tsx`, `unifiedTabStrip.test.tsx`, `useUnifiedStrip.test.tsx` and `attentionStore.test.ts` (the
  pane shows "Restoring…" with no Restart or Close and settles either way; the strip's small "Restoring…" status in
  words and tooltip; a restoring status is never held behind an earlier busy one), `panelDataSync.test.ts` (a background project's tabs return on its own reconnect
  in their saved places with the active tab unchanged), `host/broker/client.test.ts`, `settings.test.ts`,
  `settingsConsent.test.tsx`, and in Go `agent_broker_test.go` (`idleMinutes` bounds; a broker started never to idle is
  not reaped). Each main-process rule above was confirmed by reverting it and seeing its test fail.

## Verification gaps

Each accepted gap below is a clause left unexecuted with the risk stated. None is claimed as passed.

- **Real harness start and harness configuration (UT5).** Pressing Start with a real Claude or Codex, and any
  inspection of a harness's own configuration or trust files, were not done. Risk: a real harness could write its own
  config on first run in ways the stub does not show (the app itself writes only its settings file). Verified instead:
  every other step on stubs, the settings file holding only app keys, the consent unit tests.
- **OS notification and the jump chord off macOS (UT7).** A real OS notification being shown or clicked, and the jump
  chord on Linux. Risk: the platform notification or a platform chord could differ from the mock and the
  macOS run. Verified instead: the main-process notification tests through the mock seam, the renderer notifier tests,
  the jsdom chord and jump tests, and the macOS live run on the fake host.
- **Two views with a real harness and remote (UT10).** Resume of a recovered pane after a real daemon restart with a real
  harness, a real Claude or Codex, and a remote project. Risk: a real harness may resume or exit differently from the stub
  (session id handling, trust prompts); the remote path is exercised by tests only. Verified instead: the unit, component
  and Go tests named above and the stub-harness live runs. A SIGTERM of the mux daemon loses its windows (reported by a
  review run, not re-run).
- **Hidden-body edge cases (UT13).** A remote mux reattach while an agent tab shows, a Dockview group where the terminal
  is not the first tab, and a real size-changing resize on the mux while hidden. Risk: a reattach or a real resize could
  push a size while the body is hidden in a way the unit runs do not show. Verified instead: the hidden-host and dedupe
  tests and the live zero-push switches on the mux.
- **Remote disconnect (UT17).** Clearing and restoring agent tabs on a real remote disconnect, and a remote project's
  terminals re-acquired after reconnect. Risk: remote status edges and helper readiness could order differently from the
  local disconnect run. Verified instead: the local disconnect and reactivate runs, the soft-disconnect and panel sync
  tests, and the terminal retire and re-acquire tests. Later, the cross-host live run 7 (TEST_PLAN.md
  "Cross-Host Scenarios") re-acquired a remote project's terminals in the same shells after a
  Disconnect and after a link loss, and kept and restored agent tabs on another host across a
  link loss; agent tabs of a project whose own folder is on the remote host were not run.
- **Hand-off into an unmounted composer (UT18).** Every agent pane stays mounted within a project, so this is reachable
  live only across projects and was not run live. Risk: a regression in the attach-on-demand path would show only in that
  case. Verified instead: the main-process tests with a real host server, the jsdom hand-off tests and the live
  background-attention runs.
- **Resume of a session created under a symlinked path.** A session now runs in the directory's resolved real path, and
  resuming a session that was created under a symlinked path was not verified live. Risk: a harness that keys its
  session history by directory could fail to find the earlier session. Verified instead: the main-process tests that
  check the resolved path.
- **Not compared with a pre-change baseline:** the external-create timing of UT3.

- **Remembered sessions in the running app (UT19).** No run in the built app, against a remote host, or with a real
  Claude or Codex: the restore was exercised in main-process tests against the real helper and a stand-in
  `codex app-server`, and the renderer half in jsdom. Risk: a real harness could behave differently on resume (a
  Claude session whose transcript is gone, a Codex thread the app-server refuses), which would show as a tab that is
  not running with the harness's reason rather than a running one; how long a tab shows "Restoring…" on a slow remote
  host was not measured; and the strip's "Restoring…" mark and the pane's restoring state were not looked at in the
  built app (no visual check of their size or wrapping in a narrow tab). Verified instead: the scenarios listed under
  Evidence.

### Resolved: mux crash recovery with two or more windows

After the mux daemon was killed with SIGKILL and reloaded, every window of a logical session came back with the last
created window's key, so the strip listed one terminal key for several tabs. The cause was in the daemon, not the
strip, and it predates the unified tabs: a pane's key was stored in the session row (one per logical session, rewritten
by every new window) and recalled from it. The key is now stored on the pane itself, with the session name as the
fallback for a catalog written before that. Pinned by the daemon reload test `TestPersistentOperationsRecoversEachWindowsOwnKeyAfterDaemonDeath` and
the persistence tests `TestCatalogPanesRecoversEachPanesOwnKey` and
`TestPaneKeyColumnIsAddedToAnOlderCatalogWithFallback`. Not re-run through the app: the live two-window crash repro
was not repeated against a rebuilt daemon.

## Verification environment

macOS, the built app (`npm run build`) of the time of the runs, Electron with a throwaway profile and a private mux
home per run (and a private socket for each backend since removed), the mux daemon built with its libghostty tag, a
`/bin/sh` stub shell, the fake session host, and a stub harness binary. No Linux run, no remote host, no real harness.

## References

- Scenario definitions trace to U1 to U13 in [docs/requirements/unified-tabs.md](../requirements/unified-tabs.md).
- Quality gates and the master acceptance list: [docs/TEST_PLAN.md](../TEST_PLAN.md).
