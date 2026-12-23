<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=requirements_breakout -->

# Unified Terminal and Agent Tabs — Requirements

## Summary

The centre dock group (panel id `terminal`) shows one tab strip whose tabs are either terminal
tabs (a window of the active terminal backend, with its splits) or agent tabs (one native Claude or
Codex session). One `+` menu creates every kind of tab, a directory is approved for an agent harness
once and the approval is remembered by the app, agent state that needs the user is visible from any
panel, and context moves between the two kinds of tab only through explicit, safe hand-offs. The
separate Agents dock panel, its own strip and its per-launch consent dialog no longer exist.

This breakout holds the numbered requirements (U1 to U13) and the constraints. The master entries
are FR-16 and NFR-8 in [docs/REQUIREMENTS.md](../REQUIREMENTS.md). The structure is in
[docs/ARCHITECTURE.md](../ARCHITECTURE.md) ("Unified Terminal and Agent Tabs"), the implementation
detail in [docs/design/unified-tabs.md](../design/unified-tabs.md) and the scenarios, evidence and
known gaps in [docs/test/unified-tabs.md](../test/unified-tabs.md).

## Vocabulary

- A **tab** is what tmux and the cockpit mux call a window; a **pane** is a split inside a tab.
- A **terminal tab** is a tab of the active terminal backend (control-mode tmux, session-per-tab or
  the cockpit mux), with its splits.
- An **agent tab** is one harness session shown in the native agent pane. A **pending** agent tab
  is one whose session host has not started yet (it is waiting for a consent answer or for Start).
- A **harness terminal tab** is a terminal tab whose process is a harness TUI (the second of the
  "two views" of one session, U8c).

## Scope

In scope: the unified strip and its `+` menu, the per-project tab order, agent tabs in the strip,
in-tab consent remembered per directory, attention states with a status-bar count, a jump command
and an optional OS notification, the two hand-offs (an agent command typed into a terminal tab, a
terminal selection attached to an agent composer), the two views of one session, and the
migration of saved layouts that contain the retired Agents panel.

Out of scope: a terminal pane and an agent view in one tab on the tmux backends; two tabs shown side by side;
moving a tab across projects; per-terminal activity or bell indicators; a harness terminal window on a remote project (a remote project's agent tabs are native sessions run by its host's helper);
a command palette or OS-menu entries for the new commands.

## Requirements

- **U1. One strip, two tab types.** The centre group has one tab strip whose tabs are terminal tabs
  or agent tabs, told apart by a type icon, with a state mark on agent tabs. A tab never holds both
  types on the tmux backends, where agent views never take part in splits or zoom. On the Cockpit mux
  an agent may also have a pane in a terminal window's split (splits and zoom included), placed by the
  daemon ([docs/requirements/mux-agent-panes.md](mux-agent-panes.md)); its tab and key are unchanged.
  An agent view never takes part in client-size handling.
- **U2. One creation point.** A single `+` menu creates every tab type: New terminal, one New
  <harness> session entry for every supported harness (Claude, Codex, Pi and Antigravity), and New session with options
  (agent, directory, or an earlier session to resume). The menu shows the keyboard shortcuts of the actions that have one.
- **U3. One-action launch.** A new agent tab opens in the directory of the tab it was launched from
  (the active worktree, else the project directory, when that tab has none), on the harness's
  defaults, ready for a prompt. Choosing a directory, a model or an earlier session is opt-in.
- **U4. Consent once per directory.** The disclosure that starting a session approves the directory
  (its project settings, hooks, plugins and MCP servers load, and tools the user's rules allow may
  run without asking) is shown inside the new tab the first time a harness is used in a directory,
  and no session host starts until the user accepts. Acceptance is remembered per harness and per
  directory by the app, is enforced by the main process for every way of starting or restarting a
  harness, is revocable in Settings, and is never written to a harness's own configuration or
  trust list.
- **U5. Free order, remembered per project.** Terminal and agent tabs interleave in the order they
  were created or dragged. The order is saved per project and survives an app restart and project
  switches. Reordering a terminal tab never renumbers a tmux or mux window.
- **U6. Same verbs for every tab.** Select, rename, reorder and close work for every tab type on
  every backend. An agent tab's label is the session's title or the user's rename, kept by the app
  (the harness's own session title is not changed). A terminal tab's label is its window name on
  control-mode tmux; on the mux and session-per-tab the app keeps a name, defaulting to the project
  directory's basename. Closing a terminal tab is unchanged. Closing an agent tab ends its session
  and asks first only while a turn or an approval is pending; an ended session can be reopened from
  the earlier-sessions picker.
- **U7. Attention is shared, per project.** An agent tab is in one of: needs you (a pending approval
  or question), running, idle, or ended. The state shows on the tab by shape and words (never colour
  alone), a status-bar count names how many agent tabs in the active project need the user, and a
  jump command that works from any panel selects the next such tab of the active project without
  revealing any other panel. An optional OS notification, off by default, fires for a new need while
  the app window is unfocused and carries no conversation text.
- **U8. Hand-offs.** (a) A single-line agent command can be typed at the prompt of the active pane of
  a chosen terminal tab without being executed; a multi-line or unsafe command is refused and the
  agent's approval stays pending. (b) Selected terminal output can be attached to the composer of a
  chosen agent tab as a quoted, size-capped block; it is never sent automatically. (c) A session can
  be shown either as the native view or as the harness's own TUI in a terminal tab, with the same
  session id; switching ends one view and resumes the session in the other. The toggle exists only
  where the backend can run a harness terminal tab (the mux and session-per-tab on local projects).
- **U9. Shared context.** Agent tabs show the session's directory and the branch of the worktree that
  contains it, in the tab tooltip and the agent header. Terminal tabs show a directory and branch in
  the hover tooltip only: control-mode tmux reads the pane's current directory once per hover,
  addressed to the project, never polled, falling back to the project directory; the mux and
  session-per-tab report no live directory, so they show the project directory paired with the
  active worktree's branch. A new terminal tab opens in the directory of the tab it was launched
  from where the backend reports one.
- **U10. Backends keep their terminals.** Control-mode tmux, session-per-tab and the cockpit mux keep
  owning terminal tab lifecycle, naming and splits; their protocols are unchanged. The app composes
  one strip from their lists and the agent tabs.
- **U11. The Agents panel is retired.** A saved layout that contains it loads with the panel removed,
  the `terminal` panel placed where it was when the layout lacks one, and the layout re-saved; no
  saved layout is discarded and the layout version is unchanged. Both presets show the unified group
  where the Terminal panel is. Agent sessions already running appear as agent tabs.
- **U12. Minimum tabs.** With control-mode tmux the strip always holds at least one terminal tab (a
  respawn when the last one closes). With the mux, session-per-tab or only agent tabs the strip may be
  empty, and an empty strip shows a start state with New terminal and a New <harness> session button for
  every supported harness.
- **U13. A project remembers its agent sessions.** The agent tabs of a project are the app's memory,
  not what the project's helper happens to hold. A session whose host process ended while its tab
  was open (the helper ends a session with no app attached and no activity after an idle period, and
  a session can end with its host) is started again when the project next connects, resuming its
  conversation in the same tab: same place in the strip, same name, same permission mode. The
  project's agent tabs appear at once on connect; a tab whose session is being started again says
  "Restoring…" and offers no restart or close until that start has succeeded or failed, and nothing
  else (a restart, a close, a resume of the same conversation from elsewhere) can start a second
  process beside it. Starting it again sends nothing to the harness and selects no tab. It goes through the same consent, trust
  and permission checks as a restart from the tab; where the directory is no longer approved nothing
  starts and the tab says so. A session that cannot be started again, or whose harness had ended,
  keeps its tab, not running, with the reason, a restart and a close; it is not retried without the
  user. A session a running host already holds is attached to and never started twice. A tab goes
  only when the user closes it. The helper stores nothing about tabs, panels or their order. The
  idle period after which a helper ends an unattended, quiet session is 30 minutes by default and
  can be lengthened or turned off in Preferences (Agents, "End idle sessions after"); the choice
  applies to sessions started afterwards, and remembering does not depend on it.

## Constraints

- A user with no agent tabs sees the terminal behaviour of the backends unchanged apart from the
  named changes: the type icon, the `+` menu entries, the app-side name, rename, `+` and close on the
  mux and session-per-tab strips, the new-tab directory (U9), the close confirmation (U6) and the
  empty start state (U12). Agent tabs keep their experimental label.
- The strip never prunes or reorders terminal state: a backend's own list sync can never remove an
  agent tab, and the saved order can never remove a terminal. A saved key is dropped only against a
  list its source reports as loaded and connected.
- The new keyboard shortcuts are checked against the existing keymap and the terminal keyboard scope;
  none collides (the design breakout lists the check).
- A remote project's agent sessions run in its host's helper over the project's SSH connection, so they keep
  running while the app is closed. Directory consent is recorded per host and real path there. A host's
  earlier sessions (the launcher's resume list, and the replayed conversation of a resumed Claude session)
  are read on the host by its helper, never from this machine, and listing them starts nothing and records
  no approval; the host's CLIs are not probed from here (a start reports a missing one). The pane-state query and harness terminal windows
  stay local-only and refuse a remote project.

## Accepted residuals

- A tab created outside the app (a tmux window made from a shell) appears at the end of the strip on
  the next sync (project activation or reconnect), not immediately. On session-per-tab a tmux session
  created outside the app never appears (the list is the app's own key list).
- The mux and session-per-tab tooltip pairs the project directory with the active worktree's branch,
  so with a linked worktree selected the branch can differ from the shown directory's real branch.
- On the mux a project with no terminal window shows the empty start state, also after an app restart or
  renderer reload; no shell is started by itself (only tmux needs a window to stay alive).
- On session-per-tab the link between a harness terminal tab and its native view is renderer memory;
  after a renderer reload that tab has no way back to the native view and the picker no longer knows
  the session is open.
- A pane can enter copy-mode in the few milliseconds between the hand-off's pane-state check and the paste; a
  second check after any wait for a renderer narrows the window and nothing guards it further.
- Text typed into a brand-new terminal before its prompt is drawn is buffered by the tty and echoed.
- A project switch while a hand-off is in flight leaves a newly opened terminal open in the original project with nothing typed; the message says so.
- Text typed into a TUI arrives as keystrokes; the chooser says so.
- Typing a hand-off command into a terminal of a remote session-per-tab project is not available: the
  pane state cannot be read there, so the hand-off fails closed.
- A genuinely new need that arrives after a host restart at the same pending count as before is not
  announced by the OS notification (the count is its only memory).
- A downgrade to an older build drops the consent record from the settings file; a downgraded profile
  asks again.
- A Claude session in which the app never saw a turn, and a session whose harness never reported a
  session id, cannot be resumed and are not remembered past their host: their tab goes with it, as a
  reopen would not bring them back either.
- A remembered session is started again one after another on connect: its tab is there at once, and a
  project with many of them shows the later ones "Restoring…" until the earlier starts were attempted.
- An older build that rewrites a remembered session's entry drops its tab mark: after a downgrade that
  session is not started again by itself.
- A disconnect that lands while a mux root shell is still opening leaves the project's root claim held
  until the project reconnects, and the recovery message then names a terminal the user did not ask
  about.
- A remote disconnect issued while the connection is reconnecting leaves the session in `reconnecting`:
  the connection machine has no `reconnecting` to `disconnected` edge. The status bar makes Disconnect
  non-interactive in that state, so only a race reaches it.

## Acceptance Criteria

- With no agent tabs, select, create, rename, reorder and close behave on each backend as before apart
  from the named changes; a terminal, a Claude and a Codex tab dragged into an interleaved order keep
  that order across a project switch and an app restart (U1, U5, U6, U10).
- A `+` Claude or Codex action in an unapproved directory shows the disclosure in the new tab with no
  host and no process started; Start records the approval and starts the host; the next launch there is
  immediate; Settings removes the approval; a settings patch cannot write the record (U2 to U4).
- A pending approval in a background agent tab sets its mark and the status-bar count; the jump chord
  from another panel selects it and changes no other dock group; answering clears both (U7).
- "Type in terminal tab" leaves the command at the prompt unexecuted with the approval still pending; a
  multi-line command is refused with the terminal untouched; "Ask an agent" puts a quoted block in the
  chosen composer and sends nothing (U8a, U8b).
- The two-views toggle resumes the same session id in the other view and is hidden on control-mode
  tmux, remote projects and a mux project with no terminal window (U8c).
- A saved layout containing the Agents panel loads with no "Unknown panel" tab and no layout discarded
  (U11).
- A project with two agent tabs whose session hosts ended while it was disconnected shows both tabs
  again after it reconnects, in their saved places and running, with their conversations and with
  nothing sent to either harness; both tabs are listed before either session is running, each
  showing "Restoring…" with no restart offered until its start settles, then running, or not running
  with the reason; a tab closed by the user does not come back; a profile with no remembered sessions
  behaves as before (U13).
