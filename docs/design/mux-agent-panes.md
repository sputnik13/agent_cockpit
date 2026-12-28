<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=design_breakout -->

# Agent Panes in the Cockpit Mux Topology — Design

## Summary

The daemon and main-process half of agent panes on the Cockpit mux backend (requirements MP1 to MP13 in
[docs/requirements/mux-agent-panes.md](../requirements/mux-agent-panes.md)): the pane kind and host
reference in the daemon, its catalog and recovery, main's placement coordinator (`MuxAgentPanes`: bind,
reconcile, app-first close, the report it publishes, the resume facts it keeps, the destroy checks), and
the mux channel's explicit-shutdown latch that keeps the daemon resident. The renderer half (strip,
pane tree, ended body, Resume, Sessions dialog) is in [docs/design/unified-tabs.md](unified-tabs.md)
("Agent panes in the mux topology"). The structure is in [docs/ARCHITECTURE.md](../ARCHITECTURE.md)
("Agent panes and daemon residency").

Agent sessions run in the helper's session broker (local and remote) and the app keeps only a view of
them; `BrokerAgentManager` is main's handle on the broker. Agent panes are placed only for local projects
on the mux: a remote project's agent sessions stay agent tabs.

## Diagram

Placement of a started session and the reconcile that follows a connect (as built:
[electron/main/agent/ipc.ts:459](../../electron/main/agent/ipc.ts#L459),
[electron/main/agent/ipc.ts:673](../../electron/main/agent/ipc.ts#L673),
[electron/main/agent/muxPanes.ts:114](../../electron/main/agent/muxPanes.ts#L114),
[electron/main/agent/muxPanes.ts:194](../../electron/main/agent/muxPanes.ts#L194),
[cockpit-mux/daemon/operations.go:801](../../cockpit-mux/daemon/operations.go#L801)):

```mermaid
sequenceDiagram
  participant R as Renderer
  participant IPC as agent IPC (main)
  participant BM as BrokerAgentManager
  participant MP as MuxAgentPanes
  participant D as Mux daemon
  R->>IPC: agent:start (harness, cwd, place?)
  IPC->>BM: start session in the broker
  BM-->>IPC: agentId
  IPC->>MP: bind(projectId, agentId, place, facts)
  MP->>D: session.topology
  MP->>D: pane.createAgent(key agent:<id>, host_ref <profileHash>/<id>, pane_id?)
  MP->>D: window.select (previous window, new window only)
  MP-->>R: evt:agent-panes (report)
  Note over R,D: later, on connect or reconnect
  R->>IPC: agent:status-watch
  IPC->>BM: list this profile's sessions
  IPC->>MP: reconcile(projectId)
  MP->>D: session.topology, pane.createAgent per unplaced live session
  MP-->>R: evt:agent-panes (live / ended per pane)
```

## Key Design Rationale

- **The daemon owns placement, the broker owns existence.** The daemon already persists windows,
  layout, order and selection across a crash; the broker already knows which sessions live. Each fact
  has one owner, so the two cannot disagree after a crash the way a second placement store would.
- **The host reference carries the profile.** The mux home is shared by every profile and install on a
  machine, so `<profileHash>/<agentId>` lets each profile recognise its own panes and leave every other
  profile's alone (never adopted, ended or given a pane), and lets main tell an orphan from a pane of
  a live session.
- **Main keeps resume facts, nothing else.** Neither the daemon (no process) nor the broker (it forgets
  an ended session) can answer an ended pane's harness, directory and harness session id, so main keeps
  them per profile and project. They never decide placement or liveness.
- **Reconcile places a missing pane in a new last window.** No remembered-window restore: the window a
  session had is gone with its pane, and guessing a split target could land in a window the user is
  using. The user's active window is restored after the create.
- **Fail closed everywhere a decision could end a session.** A destroy is decided in main on a fresh
  listing, a reconcile failure is not a report, and the schema gate refuses an older daemon instead of
  letting it drop panes.

## Walkthrough

Grounding example: a local project `<project>` on the mux with one window `w1` holding terminal pane `p1`.

1. The user starts Claude beside `p1` ("New Claude session beside this pane"). `agent:start` checks
   consent, the broker starts agent `a7`, and `bind` reads the topology, finds no pane for `a7` and sends
   `pane.createAgent` with key `agent:a7`, host reference `<profileHash>/a7` and `pane_id p1`. The daemon
   splits `p1`; the window stays `w1`. Main records the resume facts (`claude`, `<project>`, no harness
   session id yet) and publishes a report listing `a7` live in `w1`.
2. The daemon is SIGKILLed and relaunched. Its catalog restores `w1` with `p1` and the agent pane at the
   same layout position, key and host reference (no keyframe is needed for an agent pane).
3. The channel reattaches; the renderer's `agent:status-watch` triggers a reconcile. The broker lists `a7`,
   the topology holds its pane: nothing is created and the report lists `a7` live in place.
4. The broker forgets `a7` (its process ended). The next report lists the pane ended with its resume facts;
   the pane shows "Start a new session here" (no turn was sent from the app) and "Try to resume" when the
   harness had reported its session id.
5. The user closes the ended pane: main asks the broker to close `a7` (already gone, so it succeeds),
   destroys the pane on a fresh topology and removes the facts entry.

## Details

### Daemon

- `TopologyPane` and the catalog `panes` row gain `kind` (`terminal` by default, `agent`) and `host_ref`,
  stored and returned verbatim; `session.topology` and `session.list` return both. A catalog written before
  kinds existed reads as all terminal panes.
- `pane.createAgent` (`session_id` or `pane_id`, `key`, `host_ref`, optional `direction`/`ratio`) creates
  an agent pane in a new window of the logical session or as a split of `pane_id`, starting no pty; a project
  with no logical session gets one. A second agent pane with the same host reference in a project is refused
  (`ErrAgentHostExists`); a create that fails part way rolls back, restoring the catalog's active row and pin,
  and reports a failed cleanup instead of hiding it.
- `attach`, `respawn`, `write` and `resize` refuse an agent pane (`ErrAgentPane`); select, zoom, ratio,
  `session.destroy` and `window.destroy` work as for a terminal pane. There is no operation that takes a pane
  out of a split while its session goes on, and no window or pane move operation: tab order stays app-side
  (the strip's saved order). An agent pane counts as live for the "no
  live pane left" rule, is never reported exited, is carried by `mux.upgrade` (the handoff manifest is
  version 6 only when it holds one) and is skipped by input broadcast. The daemon never signals anything for an
  agent pane and emits no close event for it.
- **Schema gate.** The first agent pane written raises the catalog's `user_version` to 7, before its rows are
  written, so a daemon that predates agent panes refuses the home unchanged; a catalog where no agent pane
  create was attempted stays at 6. The version is never lowered.
- **Recovery is kind-aware.** The loader needs no screen keyframe for an agent pane and builds it with no
  attachment and no diagnostic; recovery dedupes agent panes by host reference per project (the oldest wins).
- **Saved topology is the user's.** A window's layout, active pane, zoom and the session's active window are
  written only by topology interactions (split, select, zoom, ratio, destroy). Pane lifecycle writes, including
  the attach and resize every client sends after a reconnect, go through `EnsureWindow`
  ([cockpit-mux/persistence/store.go:808](../../cockpit-mux/persistence/store.go#L808)), which writes a window's
  identity and never replaces a layout it already has, so a crash right after a reattach restores the layout and
  selection the user last had.

### Main: the placement coordinator

`MuxAgentPanes` ([electron/main/agent/muxPanes.ts:98](../../electron/main/agent/muxPanes.ts#L98)) runs every
operation of one project one at a time, so a bind racing a reconcile cannot place two panes for one session.
It reaches the daemon through the provider's `MuxAgentPaneApi` (null for any backend other than the local mux).

- **Bind** (after `agent:start`): a pending agent tab (waiting for directory consent) has no session, so
  nothing is bound until the broker starts one; it stays a renderer-only tab. A session that already has a pane
  gets none. A split target that is gone
  (checked on a fresh topology, and again if the create fails) places the session in a new window instead,
  never two panes. A new window is the agent's own tab: main re-selects the window the daemon moved off, only
  while the created window is still the active one (a window the user switched to meanwhile is kept).
- **Reconcile** (on `agent:status-watch`, i.e. every connect and reconnect, and `agent:panes-reconcile`):
  destroy panes of agents marked closed (below), then give each live session of this profile with no pane one
  pane in a new last window of the active logical session, restoring the user's active window afterwards (also
  after a create failed part way). Facts entries with neither a pane nor a session are pruned. Another
  profile's panes are not looked at.
- **The report** (`AgentPanesReport`, pushed as `evt:agent-panes`): `supported`, `canCreate` (the daemon created
  or holds an agent pane on this connection), the agent panes of this profile with `live` or `ended` and their
  window, and the resume facts of ended ones. A pane whose session main is starting again on the project's connect
  (`restoring`, see unified-tabs.md "Remembered sessions") is reported `live` without resume facts, never `ended`,
  so its Resume (a second process on the same harness session) is never offered meanwhile; the restorer
  reconciles again once its pass settled. A failure that is not "this daemon has no agent panes" is not a
  report: reconcile rejects and publishes nothing, so the renderer keeps its last report. `supported: false`
  (a project not on this computer's mux daemon, or a daemon that answers `pane.createAgent` as unknown, `AgentPanesUnsupportedError`) keeps
  today's agent tabs. The last published report per project is kept only so that a close whose fresh report
  cannot be read can re-publish it without the closed agent; it is dropped when the project's connection ends,
  when a reconcile fails and on `unsupported`, so a report of an earlier connection is never re-published.
- **App-first close** (`agent:close`): the broker closes the session (a refusal rejects and the pane stays);
  then the pane is destroyed on a fresh topology and its facts entry removed. When the pane cannot be destroyed
  (the backend is not the mux right now, the daemon refused, the topology could not be read), the agent is
  marked **closed** in the facts: no report lists it again, a bounded retry (1 s, 5 s, 15 s,
  `CLOSED_PANE_RETRY_MS`) destroys the pane, and failing that the next reconcile or the Sessions dialog does. An
  agent whose session was lost (never closed in the app) has no mark and reads ended.
- **Resume facts** (the rules of [electron/main/agent/resumeFacts.ts](../../electron/main/agent/resumeFacts.ts), stored
  by host by [electron/main/agent/agentWindowFacts.ts:360](../../electron/main/agent/agentWindowFacts.ts#L360)): the
  version-2 `agent-windows.json` in the app's user data, keyed by profile, host id and agent id with the project as
  a field (the older builds' `agent-pane-resume.json`, keyed by profile and project, is imported once and mirrored
  for home-host entries; see unified-tabs.md "Remembered sessions"): harness, resolved directory,
  harness session id (taken when the harness reports it), `conversed` (main saw a turn sent from the app, or a
  resumed start whose resumed session is itself `conversed` in this project's facts; a resume id alone never
  sets it) and the closed mark. Every agent tab has an entry (its `tab` mark is the project's memory of the tab), not
  only an agent with a pane. Entries the import finds for a project the app does not
  list are kept aside (`unhomed`), never read for behaviour and never dropped. An unreadable file is kept aside as
  `<file>.corrupt-<time>` and never overwritten; writes go through a uniquely named temporary file and a rename;
  `__proto__`-like and non-object entries are ignored. A facts write that fails is logged and never fails a
  placement, report or close.
- **Destroy checks.** `mux-sessions:destroy` (Sessions dialog) runs `destroyMuxSessionChecked` and
  `mux-topology:destroy-window` runs `destroyMuxWindowChecked`
  ([electron/main/agent/muxPanes.ts:579](../../electron/main/agent/muxPanes.ts#L579)): the pane (or every agent
  pane of the window) is looked up on a fresh listing; a pane of this profile is refused while its session is
  live in the broker or it is not marked closed; a pane of another profile, or one with an unreadable reference,
  may go (daemon pane only). An unreadable listing, an unreadable broker, or a pane the listing does not
  contain refuses.

### Residency and the explicit-shutdown latch

The daemon is started on demand (`LocalMuxLauncher.ensureDaemon` locally, the SSH launcher remotely) as a
detached process that outlives the app. A project disconnect and app quit only close the channel; at quit
`stopLocalMuxOwners` stops only a daemon an ephemeral development run started with an owner pipe.

"Shut down Cockpit mux" (`mux-sessions:shutdown`) runs `shutdownMuxDaemons`
([electron/main/providers/remote/muxConnection.ts:404](../../electron/main/providers/remote/muxConnection.ts#L404))
over every open project. It starts each provider's `shutdownMux` in the same synchronous pass, so every latch is
set before any request reaches a daemon. Each runs `shutdownMuxLatched`
([electron/main/providers/remote/muxConnection.ts:323](../../electron/main/providers/remote/muxConnection.ts#L323)):

1. Synchronously, before any request: the provider's latch flag is set and the current channel manager is
   held (`hold()`: `open()` rejects with `MuxShutDownError` instead of launching, a dropped channel is not
   reattached and a pending reattach is cancelled; an attach already in flight still completes). A manager the
   provider creates while the flag is set is held too.
2. An open or launch in flight is awaited, so the shutdown is sent on the channel it attaches rather than
   reported as having nothing to stop.
3. With a channel, `mux.shutdown` is sent on it. Success, or the channel going down with the request (the
   daemon closes every channel when it stops, which also ends other projects' channels to the same daemon),
   is `stopped` and the manager is closed. A refusal answered on a channel that is still up (live sessions)
   lifts this provider's latch and rejects.
4. With no channel, a local provider probes the daemon's socket without launching
   (`LocalMuxLauncher.connectExisting`): no answer is `not-running`; an answer gets `mux.shutdown` on that
   one-off channel (`stopped`, or a refusal as above). A remote provider has no way to reach its host's daemon
   without launching, so it reports `not-open`. Nothing of the provider (terminals, pending exit-finalize
   retries, manager) is touched before the outcome is known, so a shutdown that stopped nothing leaves it as it
   was. On `stopped` through the probe the terminals and the manager are closed, as on the channel path, so no
   retry keeps trying the gone daemon.

The provider drops its terminal and channel managers after `stopped` only when they are still the instances it
shut down: a disconnect and reconnect during the await leaves the new ones in place.

`shutdownMuxDaemons` then settles the latch per daemon, grouping projects by `muxDaemonKey()` (local: the mux
home, shared by every local project; remote: the SSH account, host and port, with an alias resolved through
`~/.ssh/config` as the transport resolves it). It decides regardless of what each project concluded on its own.
When any project of a daemon stopped it, every other project of that daemon is latched again
(`latchMuxShutdown`, which also closes its terminals and channel), including one that released itself on a
refusal; otherwise (nothing running, nothing reached, or a refusal) every project of that daemon is released
(`releaseMuxShutdown`), so no project is left unable to start a daemon nobody stopped. The reply carries
`stopped`, `unreached` (nothing stopped and a remote project reached nothing) and the projects that failed;
Settings says "stopped", "not reached; it may still be running", "no running Cockpit mux daemon was found" or
which projects failed.

Until a latched provider's next `connect()` (an explicit project connect, or a new app run), every on-demand
open (a topology read, an agent-pane reconcile, bind or retry, a terminal open) rejects instead of starting the
daemon, and no status transition is reported for the dropped channel.

### Compatibility

- Existing catalogs read as all terminal panes; there is no adoption step, because agent identity is already
  in the broker and reconcile creates placement idempotently.
- The protocol hello is an exact version match with no capability report: the app learns that
  `pane.createAgent` is missing from the unknown-operation error and remembers it for that connection
  (`agentPanesKnown`).

### Alternatives considered

- Strip-level placement with no daemon change: nothing below the strip commingles, and two stores disagree
  after a crash. Rejected.
- The daemon hosting the harness: one owner, but it rewrites the broker, resume and consent paths. Rejected.
- Restoring a missing pane to a remembered window at reconcile: rejected for a new last window (rationale above).

## References

- [docs/requirements/mux-agent-panes.md](../requirements/mux-agent-panes.md) — MP1 to MP13.
- [docs/test/mux-agent-panes.md](../test/mux-agent-panes.md) — scenarios MAP1 to MAP19 and their states.
- [docs/design/unified-tabs.md](unified-tabs.md) — the renderer half ("Agent panes in the mux topology").
- [docs/ARCHITECTURE.md](../ARCHITECTURE.md) — "Cockpit-mux backend" and "Agent panes and daemon residency".
- [cockpit-mux/README.md](../../cockpit-mux/README.md) — the daemon's agent-pane protocol and saved topology.
