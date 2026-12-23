<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=requirements_breakout -->

# Agent Panes in the Cockpit Mux Topology — Requirements

## Summary

On the Cockpit mux backend an agent session (a native Claude or Codex session run by the helper's
session broker) can have a pane in the mux daemon's topology, next to terminal panes: in its own
window, or in a split of a terminal window. The daemon owns where the pane is (window, layout
position, active pane, zoom, window order) and keeps that placement across a daemon crash; the app
owns whether the session exists, is live or has ended, and what it is doing. The daemon stores only an
identity and an opaque reference to the session, never a process or any content. The daemon itself is
resident like a tmux server: quitting the app or disconnecting a project leaves it running.

This breakout holds the numbered requirements (MP1 to MP13). The master entry is FR-17 in
[docs/REQUIREMENTS.md](../REQUIREMENTS.md). The structure is in
[docs/ARCHITECTURE.md](../ARCHITECTURE.md) ("Cockpit-mux backend", "Agent panes and daemon
residency"), the implementation detail in [docs/design/mux-agent-panes.md](../design/mux-agent-panes.md)
(daemon and main) and [docs/design/unified-tabs.md](../design/unified-tabs.md) ("Agent panes in the mux
topology", renderer), and the scenarios, evidence and known gaps in
[docs/test/mux-agent-panes.md](../test/mux-agent-panes.md).

## Vocabulary

- A **terminal pane** runs a pty in the daemon. An **agent pane** is a pane of kind `agent`: an
  identity placed in the topology, with no pty.
- The **broker** is the helper's agent session broker (local and remote): it runs the harness and keeps
  running when the app is closed. A **session** is one broker agent session, named by its agent id.
- The **host reference** of an agent pane is the opaque string the daemon stores for it:
  `<profileHash>/<agentId>`, where the profile hash names the app profile (its user-data directory)
  that placed the pane.
- A **reconcile** lines a project's agent panes up with its live sessions (on connect and reconnect).
- An agent pane is **live** while its session is listed by the broker, **ended** when it is not.

## Scope

In scope: the pane kind and host reference in the daemon, kind-aware crash recovery, liveness and live
upgrade, the schema gate, the create operation, placing a started session (in a new window or beside a
pane), reconcile, the app-first close, the ended state with its resume path, the strip and pane tree on
the mux backend, hand-off refusals in a mixed split, the Sessions dialog's handling of agent panes, and
the daemon's residency across app quit, project disconnect and explicit shutdown.

Out of scope: making the mux the default backend, migrating tmux projects or removing the tmux
backends; moving the harness process into the daemon; daemon-side storage of transcript or screen
content; agent panes on a remote project's mux (a remote project's agent sessions stay agent tabs; its
daemon is shared with other machines' installs).

## Requirements

- **MP1. A pane has a kind.** The daemon topology distinguishes a terminal pane from an agent pane. A
  topology written before kinds existed reads as all terminal panes with the same keys, windows and
  layout.
- **MP2. An agent pane is an identity, not a process.** The daemon stores the pane's id, key
  (`agent:<agentId>`), window, layout position and host reference. It does not run, supervise, signal,
  resize-by-cells or read the content of the agent, and `attach`, `respawn`, `write` and `resize`
  refuse an agent pane.
- **MP3. One topology for placement.** Window order, the active window, the active pane, zoom, split
  ratios and close cover both kinds; a split may mix them. No operation removes a pane from a split
  without ending its session: closing an agent pane ends its session and the neighbour takes its space,
  as for a terminal pane. The daemon has no window or pane move operation, so reordering tabs stays in
  the app.
- **MP4. Recovery after a daemon crash.** After the daemon is killed and restarted, every agent pane
  returns in its window at its layout position with its own key and host reference, without needing a
  screen keyframe or a pty. The saved layout and selection are those of the user's last topology
  interaction: a client's attach or resize after a reconnect never overwrites them.
- **MP5. Content stays orthogonal.** An agent pane has no daemon-side screen content, and the topology
  carries none; terminal content retention is unchanged.
- **MP6. A pane without a pty is first-class.** A logical session is alive while any pane of either kind
  exists, so a mixed session whose last shell exits keeps its agent panes; an agent pane is never
  reported exited by the daemon; `mux.upgrade` carries it; input broadcast skips it.
- **MP7. Fail closed on skew.** The first agent pane written raises the catalog schema, so a daemon
  that predates agent panes refuses the home unchanged instead of dropping the pane. An app whose
  daemon answers the create operation as unknown keeps today's agent-tab behaviour and fails nothing.
- **MP8. Placement for every live session, exactly once.** A started session is placed in a new window,
  or as a split of the pane the user named (a new window when that pane is gone). Reconcile gives each
  live session of this profile with no pane exactly one pane, in a new last window, and never changes
  the window the user is in; it is idempotent across repeats and restarts. Another profile's panes are
  neither adopted, ended nor given panes. A pending agent tab (one waiting for directory consent) has
  no session and gets no pane; it stays in the app until its session starts.
- **MP9. Fail closed on a lost session.** A pane whose session is gone is shown ended in place, never
  removed from the layout or turned into a terminal pane without the user closing it. It offers "Resume
  session" by default only when the app saw a turn in that session; otherwise "Start a new session
  here" (same harness and directory), with "Try to resume" as a secondary action when a harness session
  id is known; with nothing known, only Close.
- **MP10. Close is app-first.** Closing an agent pane stops its session first and destroys the pane only
  after that succeeded; a session that refuses to stop keeps its pane. A pane that cannot be destroyed
  then is never shown again and is destroyed by a short bounded retry, the next reconcile, or the
  Sessions dialog. A pane destroyed by anything else is recreated at the next reconcile for a live
  session.
- **MP11. Main decides every destroy.** The Sessions dialog and a window close destroy an agent pane of
  this profile only when its session is not live and the app closed it; a pane of another profile, or
  one with an unreadable reference, may be removed (the daemon pane only, no session touched). The
  decision is made in main on a fresh listing and fails closed when the listing or the broker cannot be
  read.
- **MP12. Stable identity and order.** An agent tab keeps its key (`agent:<id>`, no topology epoch), its
  name and its position in the strip across a daemon crash and an app restart; a mux terminal tab keeps
  its slot and name across a daemon restart that keeps its window id.
- **MP13. The daemon is resident.** Quitting the app or disconnecting a project closes only the
  channel; the daemon and its panes keep running (an isolated, ephemeral development run stops the
  daemon it started, and no other). Only the explicit shutdown in Settings ("Shut down Cockpit mux")
  stops it, and the daemon refuses while live sessions exist; a confirmed terminal backend switch on a
  remote host is the existing exception that ends the other backend there. The shutdown never starts a
  daemon just to stop it. After a shutdown that stopped a daemon, nothing the app does on its own (a
  topology read, a reconcile, a retry, a terminal) starts that daemon again for any project that uses
  it until the project is explicitly connected again. A shutdown that stopped nothing (no daemon was
  running, no project reached one, or the daemon refused) leaves every project that uses that daemon
  working as before, and Settings reports which of "stopped", "nothing was running", "not reached" or
  a failure happened.

## Constraints

- The topology stays content-free; screen bytes stay on the pane output channel.
- The consent rule is unchanged: a directory is approved once, by main only; the daemon never grants
  consent, and a resume or a new session started from an ended pane goes through the same check.
- A hand-off ("Type in terminal tab", "Ask an agent") keeps its fail-closed refusals in a mixed split and
  never types into an agent pane.
- The mux home is shared by every install, profile and development build on a machine; the schema gate
  (MP7) is what protects it from an older build, and the profile hash in the host reference (MP8, MP11)
  is what keeps profiles apart.
- No size is ever read from or sent for an agent pane; the daemon's geometry for it is a placeholder.

## Accepted residuals

- Once an agent pane was written the shared mux home is unreadable by an older daemon, even after every
  agent pane is gone; a downgrade needs an export path that does not exist.
- An agent pane whose resume facts are missing (the facts file was unreadable and kept aside) reads
  ended with Close only.
- After an explicit shutdown a project's mux terminals do not come back until the project is
  reconnected or the app restarts.
- A shutdown whose channel to the daemon is lost with the request is counted as stopped (the daemon
  closes every channel when it stops); on a remote link that drops at that moment, or a project
  disconnected while its shutdown was in flight, the daemon may still run, and the app does not start
  another one there until the project reconnects.
- A remote project with no channel to its host's daemon cannot reach it, so its shutdown stops nothing
  and reports that the daemon was not reached and may still be running, unless another project on the
  same host stopped it. Projects count as sharing a remote daemon when their SSH user, host and port
  agree after `~/.ssh/config` alias resolution; two different aliases or addresses that reach the same
  account are not recognised as one daemon.

## Acceptance Criteria

- A window holding an agent pane beside a terminal pane survives a daemon SIGKILL and relaunch with the
  same windows, layout, active pane, keys and host references; a live session shows its body there and a
  gone one shows ended in place (MP3, MP4, MP9).
- Reconciling twice, or after an app restart, adds no pane; a live session with no pane gets one in a new
  last window without moving the user's window (MP8).
- Closing an agent stops its session and then removes its pane; a session that refuses to stop keeps it;
  the Sessions dialog refuses a pane of this profile whose agent is live (MP10, MP11).
- An older daemon opening a home that holds an agent pane refuses it unchanged; a daemon without the
  create operation leaves agent tabs working (MP7).
- Agent tab names and order are unchanged across a daemon SIGKILL and relaunch (MP12).
- Quitting the app leaves the daemon running; after "Shut down Cockpit mux" reports success, no daemon
  starts again until the project reconnects; when no daemon was running it says so and nothing stays
  blocked (MP13).
