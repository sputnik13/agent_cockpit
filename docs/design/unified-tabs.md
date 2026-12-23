<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=design_breakout -->

# Unified Terminal and Agent Tabs — Design

## Summary

The `terminal` dock panel renders `TerminalWorkspace`: the unified tab strip on top and the tab
bodies below. The strip is a pure derivation over three inputs: the active terminal backend's tab
list (read through one `TerminalTabsSource` adapter per backend), the project's agent tabs
(`harnessStore`), and the saved order and selection (`workspaceTabsStore`). Every opened body stays
mounted and the inactive ones are hidden, so no terminal, draft or scroll state is lost on a switch.
Agent consent is decided and enforced in the main process; agent attention comes from a per-host
status feed in main; hand-offs go through a single renderer seam that applies the text rules once.

Requirements: [docs/requirements/unified-tabs.md](../requirements/unified-tabs.md) (U1 to U13).
Structure, state and flows: [docs/ARCHITECTURE.md](../ARCHITECTURE.md) "Unified Terminal and Agent
Tabs". Scenarios and gaps: [docs/test/unified-tabs.md](../test/unified-tabs.md).

## Diagram

Strip composition and bodies (as built:
[src/renderer/workspace/useUnifiedStrip.ts:254](../../src/renderer/workspace/useUnifiedStrip.ts#L254),
[src/renderer/workspace/workspaceTabsStore.ts:181](../../src/renderer/workspace/workspaceTabsStore.ts#L181),
[src/renderer/workspace/terminalTabsSource.ts:75](../../src/renderer/workspace/terminalTabsSource.ts#L75),
[src/renderer/workspace/TerminalWorkspace.tsx:104](../../src/renderer/workspace/TerminalWorkspace.tsx#L104)):

```mermaid
flowchart LR
  subgraph backends["terminal backends (unchanged)"]
    CM["tmuxStore<br/>(control-mode)"]
    SP["terminalsStore<br/>(session-per-tab)"]
    MX["muxTopologyStore<br/>(cockpit mux)"]
  end
  CM --> AD["TerminalTabsSource<br/>adapter for the backend"]
  SP --> AD
  MX --> AD
  HS["harnessStore<br/>(agent tabs)"] --> CS
  AD --> CS["composeStrip<br/>(useUnifiedStrip)"]
  WT["workspaceTabsStore<br/>saved order + active"] --> CS
  CS --> ST["UnifiedTabStrip<br/>(+ menu, overflow)"]
  CS --> BD["TerminalWorkspace bodies"]
  BD -->|"terminal tab"| TB["TerminalPanel<br/>(backend view, strip hidden)"]
  BD -->|"agent tab"| AB["AgentPane / PendingAgentBody"]
  AS["attentionStore"] --> ST
```

Two views of one session, native to terminal (as built:
[src/renderer/workspace/twoViews.ts:184](../../src/renderer/workspace/twoViews.ts#L184),
[electron/main/ipc/harnessTerminal.ts:20](../../electron/main/ipc/harnessTerminal.ts#L20)):

```mermaid
sequenceDiagram
  participant U as User
  participant TV as twoViews (renderer)
  participant M as main (agent IPC)
  participant G as guardHarnessSpec (main)
  participant B as terminal backend
  U->>TV: switch to TUI
  TV->>M: pre-checks (backend support, consent, session id)
  TV->>M: agent:close (native host)
  M-->>TV: close resolved
  TV->>G: open terminal with harness spec
  G->>G: consentedRoot (realpath, record check)
  G->>B: create window running the harness
  B-->>TV: reserved tab id
  TV->>TV: watch health (running and stays 2.5 s, up to about 5 s)
  alt refused, missing binary or early exit
    TV->>B: end the terminal by key
    TV->>M: agent:start with the same session id
  else running
    TV->>TV: link the tab, take the agent tab's strip slot
  end
```

## Key Design Rationale

- **The strip owns identity, order and selection only.** Terminal state stays in the backend stores
  and agent state in `harnessStore`/`agentStore`. A strip that held terminal state would have to
  reconcile with three protocols; a strip that only orders keys cannot corrupt them, and a backend's
  own list sync can never remove an agent tab.
- **Adapters read stores, never mounted components.** The mux topology and the session-per-tab list
  were moved out of `TerminalPanel` component state into per-project stores
  (`muxTopologyStore`, `terminalsStore`) so every adapter, the attention jump and the hand-offs can
  read a project's tabs without a mounted panel.
- **Keep bodies mounted, hide the inactive ones.** Unmounting a body on each switch would lose state
  held only in components: control-mode's selected window, pending active pane and reattach listener,
  its resize baseline, the mux's issued-key and retired-epoch bookkeeping (the "never reuse a key"
  rule), and an agent pane's slot. Hiding has its own trap: a hidden host measures 0x0. Every
  size-producing path therefore treats a zero box as "no observation": control-mode checks `isHostVisible`;
  session-per-tab and mux terminals fit only with a non-zero container and skip a same-size push.
- **Consent is a main-process decision.** The renderer asks first (to show the disclosure without a
  round trip at Start), but `agent:start`, `agent:restart` and every harness terminal window resolve
  the directory with `realpath` once, check the record under the resolved path and start the harness
  in that resolved path, so a renderer bug or a symlink swapped after the check cannot start a harness
  in an unapproved directory.
- **Attention is computed in main.** Live turn and approval state lives in `agentStore` slots that only a
  mounted `AgentPane` opens; a background tab has none. Main already folds every attached host's view,
  so it publishes one small status per host and the renderer folds that.
- **Hand-offs reuse the user's own paste path.** Typing through `PaneRenderer.paste` gets the
  terminal's conditional bracketed-paste wrapping for free and never adds a newline, so the app adds
  no escape sequences of its own.

## Walkthrough

Grounding example: a local project at `<project>` on the cockpit-mux backend with one terminal tab
(`Tab 1`, app-side name `<project-basename>`) and no recorded consent.

1. The user opens the `+` menu and chooses New Claude session. `createTab('claude')` asks the strip for
   the launching directory: the active terminal is a mux tab, which reports no live directory, so the
   active worktree (here `<project>`) is used.
2. `openPendingAgent` adds a pending agent tab (`agent:pending-<n>`, phase `checking`) at the end of the
   strip and selects it. Its key is never persisted.
3. Main answers `agent:consent-check` with `{consented: false}`; the tab switches to phase `asking` and
   shows "Start this session?", the directory `<project>`, Start and Cancel. No host and no harness
   process exist.
4. The user presses Start: `agent:consent-record` stores the resolved real path under `claude` in the
   settings file, then `agent:start` re-checks it in main (`consentedRoot`) and starts the host in the
   resolved path.
5. The pending key is replaced in place (`replaceKey`), any draft attached to the pending tab moves to
   the real session, and the composer takes focus once the session is attached.
6. Later the agent asks to run `<command>` (one line). The approval card offers "Type in terminal tab";
   the user picks `Tab 1`. The pane's input broadcast is read from the daemon inventory (off), the text
   is pasted through the pane's renderer with no newline, and `Tab 1` is selected and focused. The
   approval stays pending until the user answers it in the agent tab.
7. The status feed for that host reports `needs-you` throughout; the strip shows the badge and the status
   bar reads `1 needs you (1 in this project)` until the approval is answered.

## Details

### Tab model and strip composition

- A `TabKey` is `{kind:'terminal', backend, epoch, id}` or `{kind:'agent', id}`; its saved form
  (`tabKeyId`) is `term:<backend>:<epoch>:<id>` or `agent:<agentId>`
  ([src/renderer/workspace/workspaceTabsStore.ts:36](../../src/renderer/workspace/workspaceTabsStore.ts#L36),
  [src/renderer/workspace/workspaceTabsStore.ts:31](../../src/renderer/workspace/workspaceTabsStore.ts#L31)).
  The epoch is the backend's session identity: the tmux session id on control-mode (tmux window ids
  restart with the server), the topology epoch on the mux, and empty on session-per-tab. Because control
  ids repeat across tmux servers, every per-tab cache is scoped by project.
- `composeStrip(saved, sources)` keeps the saved order filtered to keys that still exist, then appends any
  live key not yet ordered. A saved key missing from every source is dropped only when every source that
  could own it is authoritative; each source declares the id namespace it owns (`term:` or `agent:`), so a
  source that never loads cannot pin another source's stale ids forever.
- A source may rebase a saved id (`rebase`): the cockpit mux keeps its window ids across a daemon restart under
  a new topology epoch, so its adapter maps a saved `term:mux:<old epoch>:<window id>` to the listed tab with the
  same window id. `composeStrip` then keeps the saved slot for the new id (only for a live id no saved slot claims
  already) and reports the pair; `useUnifiedStrip` moves the tab's app-side name and the saved active entry to the
  new id. Control-mode is not rebased (tmux window ids restart with the server). Not kept across the restart: links
  held by other per-tab stores (`harnessTabsStore`); and a daemon started on a fresh home that reuses a window id
  gives the old slot and name to whatever window now has that id.
- Authority: a terminal source is authoritative when its list is loaded and the project is connected
  (control-mode additionally waits for the control session's first non-empty sync of the current channel
  epoch); the agent source is authoritative once the host registry was read on a connected project, local or
  remote (a remote project's list is its host's helper's).
- The active tab: the saved active wins when it is an agent tab that exists; otherwise the backend's own
  current terminal tab wins (on the mux the window `shownTerminalWindow` picks: the daemon's active window when it
  holds a terminal pane, else the first terminal window, the same rule the terminal panel renders by) (tab cycling inside a backend, a shell's `select-window` and a reattach move it
  without going through the strip), then the saved active, then the first tab. A backend's notion of its
  active window never moves the strip off a selected agent tab.
- An adapter whose `list()` throws yields an empty, non-authoritative list and a visible error line under
  the strip; the saved order is untouched and agent tabs keep working
  ([src/renderer/workspace/useUnifiedStrip.ts:151](../../src/renderer/workspace/useUnifiedStrip.ts#L151)).

### Adapters

`TerminalTabsSource` exposes `list`, `select`, `create(directory?, harness?)`, `rename`, `close`,
`subscribe`, and optionally `currentDirectory`, `tabIdFor` and `health`
([src/renderer/workspace/terminalTabsSource.ts:75](../../src/renderer/workspace/terminalTabsSource.ts#L75)).

| Backend | List source | Label | Rename | Live directory |
| --- | --- | --- | --- | --- |
| control-mode ([:160](../../src/renderer/workspace/terminalTabsSource.ts#L160)) | `tmuxStore` visible windows | tmux window name (index fallback) | `rename-window` with `#` escaped as `##` | `display-message -p -t <window> '#{pane_current_path}'`, project-addressed |
| cockpit mux ([:275](../../src/renderer/workspace/terminalTabsSource.ts#L275)) | `muxTopologyStore` active session windows that hold a terminal pane | app-side name, else project basename | app-side (`terminalTabLabelsStore`) | none |
| session-per-tab ([:363](../../src/renderer/workspace/terminalTabsSource.ts#L363)) | `terminalsStore` key list | app-side name, else project basename | app-side | none |

When a backend panel is mounted, select, create, rename and close go through that panel's registered
actions so its own bookkeeping runs; otherwise the adapter issues the store-level command. Session-per-tab
create and close address only the project on screen.

### Agent panes in the mux topology (cockpit-mux only)

On the cockpit-mux backend an agent session may also have a daemon pane (kind `agent`, no pty), placed by
`agent:start`'s optional `place` or by main's reconcile ([docs/design/mux-agent-panes.md](mux-agent-panes.md)). The renderer
reads two facts: main's `AgentPanesReport` (`agentPanesStore`: `supported`, and per pane `live` or `ended`) and the
topology (`muxTopologyStore`, where the pane sits). `useAgentPlacement` derives from them; nothing is stored.

- Keys do not change: an agent tab is `agent:<id>` (no topology epoch), the strip still owns order only, and the
  mux terminal adapter lists only windows that hold a terminal pane (an agent-only window is that agent's tab).
- Only the report places: an agent is in a split only when the report lists it live or ended in a window that also
  holds a terminal pane. Before the first report, after a disconnect, or with `supported: false`, no agent is placed:
  `MuxLayout` mounts no body for an agent pane it sees in the topology, and the agent keeps its own body. So an
  agent never has two bodies.
- A placed agent's one body lives in a host element held by `agentPaneHosts` (`InSplitAgentHost`, rendered by
  `TerminalWorkspace`, portals the `AgentPaneLeaf` into it); the pane tree's leaf (`AgentPaneSlot`) only attaches
  that element. A zoom or a split change remounts the leaf, not the agent: the draft and the agent's link survive.
  No size is read from it or sent for it. Its strip tab (`inSplit`) selects the window and the pane.
- The selected tab follows the topology while an agent is placed: the agent's tab is selected only while its
  pane is the active pane of the shown window; another window or the window's terminal pane selects that
  window's terminal tab. Focusing the panel on a placed agent's tab focuses its composer.
- A saved agent tab is not pruned (order or name) while a reconcile is in flight, or while the topology still holds
  its pane and main's report (once answered) still lists it: after an app restart the registry is read before the
  report, and an ended pane is not in the registry. An agent the report leaves out (closed in the app, its pane
  only waiting to be destroyed) is not waited for.
- Placing an agent in a new window (no place, or a gone split target) does not change the window the user is in:
  main restores the daemon's previous active window after the create, as reconcile does, and only while the
  window it created is still the active one (a window the user switched to meanwhile is kept).
- Closing an agent stops its host, then destroys its pane. When the pane cannot be destroyed then (the backend is
  not the mux right now, the daemon refused, or the topology could not be read) main marks the agent closed in its
  resume facts and publishes a report without it (when the fresh report cannot be read either, the last published
  report without the agent, so the renderer stops awaiting it and strip pruning settles; main drops that last report
  when the project's connection ends, when a reconcile fails and on an `unsupported` answer, so a report of an
  earlier connection is never re-published). On the mux a bounded retry
  (1 s, 5 s, 15 s; `CLOSED_PANE_RETRY_MS`) destroys the pane and publishes a fresh report, so it does not stay an
  empty box until the next connect; after that the next reconcile on the mux, or the Sessions dialog, removes it
  instead of showing it ended. An agent whose host was lost (never closed in the app) has no such mark and still
  reads ended.
  Limitation: with no facts entry for the agent (the facts file was unreadable and kept aside), the pane reads
  ended as before. An in-split agent whose tab is gone mounts no body while the report is on its way.
- An `ended` pane stays in place as `EndedAgentBody`. The daemon stores no harness, directory or session id, so
  main keeps them: `agent-pane-resume.json` in the app's user data, per profile and project, written when the
  session starts and when the harness reports its session id, and returned on the report's ended entries
  (`resume`). It is not a placement or liveness record: entries go when the pane is closed, or at reconcile when
  neither a pane nor a live session holds the agent and the project does not remember a tab for it (see "Remembered
  sessions": the same entries are the project's memory of its agent tabs, on every backend and for remote projects),
  and on first read the entries of projects no longer in the settings are dropped (this profile's only). The file is
  bounded: at most 4 MiB (a larger one is kept aside like an unreadable one), 200 agents per project (the oldest are
  dropped) and clipped text fields. An unreadable file is kept aside as `<file>.corrupt-<time>` and never
  overwritten; writes go through a uniquely named temporary file and a rename; `__proto__`-like and non-object
  entries are ignored. The facts also carry `conversed` (main saw a turn: an `agent:send` the session took, or a
  resumed start whose resumed harness session is already `conversed` in a placed agent's facts of the project, the
  ended pane being resumed) and the closed mark above. A resume id alone never marks a start `conversed`: "Try to
  resume" of a pane with no turn stays unconversed.
- Resume starts a new session as a split of the ended pane through `agent:start` (consent and the real path are
  checked there), closes the old pane, then moves the tab's place and name to the new key; if the close fails the
  old tab stays and the new session is shown beside it. A harness reports its session id before any turn, and
  resuming a session with no turn finds no conversation, so "Resume session" is the default only when the facts
  say `conversed`. Otherwise, with a harness and directory known, the pane offers "Start a new session here" (the
  same flow without `resume`) and, when a session id exists, "Try to resume" as a secondary action. With nothing
  known, only Close.
- `canCreate` on the report says the daemon created or holds an agent pane: "New … beside this pane" is offered
  only then. A gone split target makes main create a new window instead.
- A reconcile failure that is not `unsupported` keeps the last report (main rejects instead of reporting
  `supported: false`), and main restores the active window after a partial create.
- The mux window health check ignores agent panes (a window of agent panes only is not "gone"). A hand-off never
  types into an agent pane (`terminalInput.ts` refuses). Closing a window that holds an agent pane (strip or
  primary+W) is decided on a fresh topology: its exited terminal panes are destroyed one by one (`session.destroy`
  on the pane's own session id), otherwise it is refused with a message until the agent is closed (app-first
  close). The Sessions dialog lists no agent pane of this app (closing one is `agent:close`). An orphaned agent pane
  (no tab here, and main's supported report does not list it: another profile's pane, an older profile's, or this
  profile's pane of an agent closed here whose destroy failed) is listed with a confirmed "Remove pane…" that
  destroys the daemon pane only; its text says that no session or host is touched and does not claim which profile
  owns it. Nothing is offered while the report cannot tell. The dialog repeats the orphan check at the click and
  shows a refused or failed destroy. Main decides on its own: `mux-sessions:destroy` reads a fresh listing and
  refuses an agent pane of this profile while its agent is live in the helper or not marked closed
  (`destroyMuxSessionChecked`, fail closed when the helper or the listing cannot be read, and for a pane the
  listing does not contain). `mux-topology:destroy-window` applies the same check to every agent pane of the window
  on a fresh topology (`destroyMuxWindowChecked`; a window of terminal panes only closes as before, an unreadable
  topology or a window it does not contain refuses), so a renderer whose view missed an agent pane cannot end its
  session; the refusal reaches the user like the panel's own. Closing a window whose only agent panes are orphans
  is refused with a pointer to Sessions.
- `session.list` agent rows are never terminal keys: the mux terminal manager skips them when listing or hydrating
  sessions and refuses to open an `agent:` key, so a relaunch never asks to attach a terminal to an agent pane.
- `supported: false` (another backend, a daemon without the operation) changes nothing: no placement, no ended pane.

### Panel and bodies

- `TerminalWorkspace` is registered for the `terminal` panel id (the title stays "Terminal") and is not keyed
  by project: the terminal backend body switches projects itself, as the Terminal panel always did. Agent
  bodies are rendered per agent tab of the project on screen
  ([src/renderer/workspace/TerminalWorkspace.tsx:1168](../../src/renderer/workspace/TerminalWorkspace.tsx#L1168)).
- One terminal body (`TerminalPanel hideTabStrip`) shows the backend's own current window; its tab strip is
  hidden and its toolbar actions stay. Agent bodies are siblings outside the terminal's
  `data-terminal-shortcut-scope` root, so terminal shortcuts never fire in an agent body.
- Inactive bodies get `display:none`. `isHostVisible(el)` is true only for an attached element with a
  non-zero box ([src/renderer/terminal/hostVisibility.ts:7](../../src/renderer/terminal/hostVisibility.ts#L7));
  control-mode skips client-size pushes and background-tab refresh queueing for a hidden host
  ([src/renderer/tmux/ControlTerminalPanel.tsx:78](../../src/renderer/tmux/ControlTerminalPanel.tsx#L78)).
- Session-per-tab and mux terminals skip a resize equal to the last size sent (or in flight) for that
  terminal and retry after a failed push
  ([src/renderer/terminal/terminalRegistry.ts:177](../../src/renderer/terminal/terminalRegistry.ts#L177)), so
  showing the body after an agent tab sends no same-size push.

### Strip chrome and verbs

- Each tab shows a type icon, the label, a state mark for agent tabs, and a close control. Double-click or
  F2 renames (Enter commits, Escape cancels, a blur commits); a pending agent tab cannot be renamed. No
  programmatic focus move takes focus from the rename input (`isTabRenameFocused`: the tab-body focus, every pane
  renderer, and an agent body's composer, which an in-split agent focuses when the topology reports its pane
  active, a round trip after the click that selected its tab or window). Drag reorders both types
  and writes the order to the store. The `+` stays outside the scrolling row, the active tab is scrolled into
  view, and an "All tabs" menu lists every tab while the row overflows.
- Accessibility: a `tablist` that owns only `role=tab` elements, one tab stop (roving tabindex), Arrow
  Left/Right, Home and End move focus with wrap, Enter and Space select, F2 renames, Delete closes; each tab
  has `aria-controls` naming its body. The close button and the rename input are siblings of the tablist.
- Agent state marks ([src/renderer/workspace/UnifiedTabStrip.tsx:44](../../src/renderer/workspace/UnifiedTabStrip.tsx#L44)):
  needs-you is a filled badge with `!`, running a hollow pulsing ring, ended a small square, and a session main is
  starting again (see "Remembered sessions") the small word "Restoring…"; idle and unknown show nothing. The words
  `, needs you` / `, running` / `, ended` / `, restoring` are in the accessible name and the tooltip adds the
  waiting request's title (or says the session is being started again).
- Agent tab names are stored by the app in `terminalTabLabelsStore` under `agent:<id>` keys, kept while the
  agent list is not authoritative and dropped once the agent is gone; the harness's own session title is not
  changed (no harness rename call is wired).
- Tooltip context: agent tabs carry their session directory and the branch of the worktree containing it
  (`branchForPath`). Control-mode terminal tabs read the pane directory on hover or focus through
  `describe` ([src/renderer/workspace/useUnifiedStrip.ts:590](../../src/renderer/workspace/useUnifiedStrip.ts#L590)),
  one addressed query per hover, never polled; the answer is kept per project, dropped on a project switch
  and pruned with its tab ([src/renderer/workspace/UnifiedTabStrip.tsx:150](../../src/renderer/workspace/UnifiedTabStrip.tsx#L150)).
  Mux and session-per-tab tabs show the project directory with the active worktree's branch.

### Close rules

- Closing a terminal tab is unchanged and never refused; control-mode keeps one tab because its panel
  respawns a window when the last closes.
- A started agent tab asks first when main's feed says `needs-you` or `running`, or `unknown` while the
  link is still connecting, or the mounted pane's view shows a running turn or pending requests
  (`agentTabBusy`, [src/renderer/workspace/twoViews.ts:56](../../src/renderer/workspace/twoViews.ts#L56),
  `isBusy`, [src/shared/agent/attention.ts:96](../../src/shared/agent/attention.ts#L96)). Idle, ended,
  another profile's host and pending tabs close at once. Closing calls `agent:close` and removes the tab and
  its draft. A pending tab is just removed (no host exists).
- Closing a harness terminal tab asks first (the app cannot know whether a turn is running there), both from
  the strip's close control and from the mux primary+W shortcut.
- App quit only detaches agent hosts; they keep running, so no quit-time prompt exists.

### Launch and consent

- Launching directory: an agent tab's session directory; a control-mode terminal tab's pane path; else the
  active worktree; else the project directory (the remote path for a remote project). Control-mode creates
  with `new-window -c <dir>` (the directory-basename rename is unchanged)
  ([src/renderer/tmux/controlSession.ts:239](../../src/renderer/tmux/controlSession.ts#L239)), the mux passes the
  directory to `window.new`, and session-per-tab opens the new terminal's first session there.
- tmux format-expands the `-c` argument and `rename-window` names, so `escapeFormat` writes a literal `#` as
  `##` ([src/shared/tmux/commands.ts:18](../../src/shared/tmux/commands.ts#L18)) at every `-c` site (control-mode
  `new-window` and `split-window`, the local and remote session-per-tab `new-session`, the local and remote
  control-mode openers); every user-supplied control-mode rename writes `#` as `##` the same way. A pty's own `cwd` is passed raw, and the
  creation-time `rename-window '#{b:pane_current_path}'` stays a deliberate format.
- The `+` menu holds New terminal, then one "New <harness> session" entry per id of `HARNESS_IDS`
  ([src/shared/agent/types.ts:13](../../src/shared/agent/types.ts#L13)) in that order (today Claude, Codex, Pi and Antigravity),
  then, on the Cockpit mux with agent panes, one "New <harness> session beside this pane" entry per id, then New
  session with options
  ([src/renderer/workspace/UnifiedTabStrip.tsx:588](../../src/renderer/workspace/UnifiedTabStrip.tsx#L588)). The
  entries are built from that list, so a harness id added there gets its entries with no UI edit. A shortcut is
  shown only for a harness that has one (`HARNESS_TAB_SHORTCUTS`: Claude and Codex; Pi and Antigravity have none). Every entry
  opens the same pending tab and calls the same `agent:start` with the harness, the directory and the title only:
  for Pi, main picks the tool level from the session's permission record (a new session starts at full access),
  and the renderer never names one. Without a project directory every harness entry is disabled with the reason.
- The pending tab ([src/renderer/agent/pendingAgent.ts:44](../../src/renderer/agent/pendingAgent.ts#L44)) lives
  only in `harnessStore` (never in the host registry, so a restart drops it) with phases `checking`,
  `asking`, `starting` and `error`. Consented: the host starts and the tab is replaced in place (same strip
  slot and selection). Not consented: the disclosure shows and nothing is spawned before Start. A start
  refused with `agent-consent-required` (the approval was removed meanwhile) returns to `asking`. Try again
  after an error asks the record again rather than approving unseen. A tab closed while its host is starting
  ends that host.
- "New session with options" (`AgentLauncher`) shows the same disclosure only while the chosen harness and
  directory have no record; Start there records the approval. It is also the resume path (the picker lists
  earlier sessions; a session already open in either view is offered as Show, never started twice). A
  remote project's list is read on its host: `agent:list-sessions` asks the project's helper
  (`agent-threads <claude|codex> <cwd>`, at most 50, newest first, `{sessions: AgentSessionInfo[]}`). Codex
  runs a throwaway app-server and sends only `thread/list` (no `thread/start`/`thread/resume`, no trust
  override, so nothing is recorded as trusted); Claude reads the host's `~/.claude/projects/<slug>/*.jsonl`
  (id from the file name, `updatedAt` from its mtime, title from the custom or AI title, else the last prompt,
  summary or first prompt, sidechains and untitled files skipped). It is consent-neutral: a read, never a
  start. A helper that predates the command lists none, without an error. Resuming a remote Claude session
  replays its conversation through `agent-history claude <cwd> <id>` (the last 200 messages of the
  conversation chain plus the total, so the "earlier messages are not shown" notice stays right; see
  "Resume history replay" below); a Codex replay already goes over the harness connection. Renaming a remote Claude session (`/rename`) writes on
  the host too: `agent-rename claude <cwd> <id> <title>` appends the one line the SDK's `renameSession`
  appends locally (`{"type":"custom-title","customTitle":…,"sessionId":…}`) to that session's existing,
  non-empty transcript, found by the same lookup. It takes only a UUID session id, an absolute existing
  directory and a title of at most 200 characters (control and format characters become spaces), opens with
  no create and no symlink follow, and writes nothing else (no trust, settings or config). A session with no
  transcript yet answers `found: false` and nothing is written; locally the SDK's "not found" is read the
  same way. Either way the adapter keeps the title, says it takes effect when the first turn is saved, and
  writes it when a turn ends (a later rename replaces it; a failed write is reported once). A helper that
  predates the command is reported as "update the remote helper by reconnecting the project". A resume from this list is a new session in the app, so
  it takes the Preferences permission default like any start (agent-pane-controls.md "Permission modes"); a
  restart or reattach of it keeps the mode its view showed (`restorePermissions`), on either host.
- A resume of a harness session that a live session of this profile already runs is that session, not a
  new one, for every harness (one writer per session; agy's stricter per-host rule is in
  agent-pane-controls.md "Antigravity (agy) levels"). Codex lets one `codex app-server` write a thread (a
  second `thread/resume` is refused with JSON-RPC -32600 "thread <id> already has an active writer");
  Claude refuses nothing, so a second process would append to the same transcript as the first, interleaved.
  A broker keeps running after its view detaches (leaving a pane, a disconnect or a quit is a detach), so the picker's Show, which knows only the
  open tabs, does not cover it. `BrokerAgentManager.start` therefore asks the project's helper
  (`agent-list`) first and attaches to the OLDEST broker on the project's host with the same harness, directory and
  harness session id that is `live` and not `exited` (the liveness `viewEnded` reads), returning its agent id: nothing
  is started or stopped, its trust decision and permission mode are the ones it runs with, and the tab
  shows it (an existing tab of it is focused). The match has no project filter (a broker's stored project id is
  only its origin label, and a tab moved or imported into this project keeps a broker started under another): the
  holder's owner is its window record's project, falling back to that label. A holder another project owns is
  not attached, and the start fails with "this conversation is open in a tab of another project; use that tab"
  (`HELD_ELSEWHERE`). The automatic restore (`revive`) and a Restart from a tab stay project-scoped: they consider
  only the project's own brokers. The oldest wins because a broker that resumes a session
  records its id at once, so a later broker of the same session is one whose own resume was refused (Codex)
  or a second process started before this lookup existed (Claude); attaching to the oldest reaches the
  holder, or resumes the session again if the holder has gone. A helper
  that cannot be asked, an ended broker, or no match launches as before
  ([electron/main/agent/brokerManager.ts:661](../../electron/main/agent/brokerManager.ts#L661), `liveHolder`). A launch that
  codex still refuses (the holder is another profile, another machine's app, or a Codex client outside the
  app) shows "This thread is still open in another Codex process (a session on this host or another Codex
  client). Close it there, or stop that session, then try again."; codex's own text is logged as a warning
  in the `agent` context ([electron/main/agent/host/codex/adapter.ts:165](../../electron/main/agent/host/codex/adapter.ts#L165)).
- Pi refuses nothing either (a second process opens the same session file, probed), so main is its only
  single-writer guard: the same `liveHolder` lookup (a Pi session id is the lowercase UUID main generated) and,
  in addition, one start at a time per host and Pi session id (`oneStart` in
  [electron/main/agent/brokerManager.ts](../../electron/main/agent/brokerManager.ts)): a second start of the
  same id waits for the first, then finds its broker and attaches to it. Every Pi start names its session with
  `--session-id <uuid>` (never `--session`, which matches partially and across directories). The launcher offers
  Pi without an earlier-sessions list in this version: Pi is always a new session there. Outside the guard: another
  app profile, and a `pi` the user starts in a terminal on the same session.
- The launcher picks the directory with `DirectoryTree`
  ([src/renderer/agent/DirectoryTree.tsx](../../src/renderer/agent/DirectoryTree.tsx)), a lazy tree of the
  project's host from `/` (`provider.listDir(rel, '/', projectId)`, `.git` and `node_modules` hidden) whose
  branch holding the typed directory is open; it replaces the local-only system folder picker, so a remote
  project picks a host directory the same way. A typed remote directory that is not one is refused with the
  host's own words: `RemoteProvider.resolveAgentDirectory` throws `not a directory on <host>: <dir>
  (<reason>)` from `probeRemoteDirectory` (the last line of `cd`'s stderr), which the consent check and the
  start show.
- With "Follow terminal cwd" on, showing an agent tab (its own body, or a mux agent pane in a window's split)
  selects the worktree its session directory is in (`worktreeForCwd`), or the directory itself as the ad-hoc
  selection when no listed worktree contains it, so Changes, Explorer and the Workgraph follow it as
  Changes and Explorer follow a control-mode terminal pane ([src/renderer/workspace/TerminalWorkspace.tsx](../../src/renderer/workspace/TerminalWorkspace.tsx)).
- What approving a directory means for Pi is its own paragraph in `ConsentDisclosure`: Pi does not ask before
  it uses a tool and has no sandbox (it edits files and runs shell commands, each command seen when it starts),
  a session can be switched to read-only tools in its picker, the user's own Pi extensions, skills and settings
  load as in a terminal (extensions are not limited by the tool choice), instruction files in the directory are
  read even if Pi does not trust it, what Pi reads goes to the configured model provider, the session is not
  resource-limited and keeps running when the app quits; closing its tab ends it. A new Pi session starts at the
  full level (agent-pane-controls.md "Pi tool access").
- The consent record: `agentConsent: { claude: string[], codex: string[], pi: string[] }` of resolved real paths in the
  app settings file (`userData/config.json`), default empty so an older file loads unchanged
  ([src/shared/settings.ts:253](../../src/shared/settings.ts#L253)). Four IPC calls (check, record, list,
  remove) reach `electron/main/agent/consent.ts`; `settings:set` strips the key from any renderer patch
  (`withoutConsent`, [electron/main/ipc/index.ts:1678](../../electron/main/ipc/index.ts#L1678)). Settings lists
  the entries, flags a directory that no longer exists as missing, and removes one; a missing directory
  never matches at launch.
- Enforcement: `consentedRoot`
  ([electron/main/agent/consent.ts:71](../../electron/main/agent/consent.ts#L71)) is called by `agent:start`
  ([electron/main/agent/ipc.ts:357](../../electron/main/agent/ipc.ts#L357)), by `agent:restart` against the
  session's own harness and directory ([electron/main/agent/ipc.ts:414](../../electron/main/agent/ipc.ts#L414)),
  by every harness terminal window (`guardHarnessSpec`) and by Resume of a recovered harness window
  (`resumeHarnessGuarded`, [electron/main/ipc/harnessTerminal.ts:61](../../electron/main/ipc/harnessTerminal.ts#L61)).
  A refused restart in an existing tab shows the disclosure in that tab (Approve and restart / Cancel).
  Attaching to an already-running host is unchecked: consent gates only starting or restarting a harness.
  A session created before consent existed asks on its first restart; there is no silent migration.

### Resume history replay

A resumed session shows its earlier conversation first (Claude: the newest 200 messages of the chain from
the newest message back through `parentUuid`, a rewound branch left out; Codex: the newest page of
`thread/items/list`, else `thread/read`). The session resumes whether or not that read works.

- **Reading from the tail.** `agent-history` (remote-helper `agent_history.go`) reads the transcript from
  its end in 1 MiB blocks, parses lines backwards and follows the chain as it goes, so its cost follows the
  tail, not the file: the newest messages of a multi-GB transcript are found without reading the rest.
  Memory is one block, the current line, the kept messages and an index of the lines passed (uuid, parent,
  offset; never a body, capped at 100,000 lines), which resolves a parent written after its child. The old
  rules hold: the last line of a uuid wins, sidechain lines are not part of the chain, meta and non-message
  lines link but are not shown, a missing parent ends the chain, a cycle stops it. A partial line at a block
  edge, CRLF and a file without a final newline read as before; a partial last line (being written) is
  skipped.
- **`total`.** After the 200 messages the walk keeps counting the chain without bodies for at most 256 MiB
  more. When it reaches the root (or a cycle, or a missing parent the index could not have dropped), `total`
  is exact. Otherwise it is a lower bound, and the answer carries `totalExact: false`; the pane then says
  "At least N earlier messages are not shown" ("Earlier messages may not be shown" when none were counted
  beyond the kept ones). `totalExact` is additive: an older app reads the lower bound as exact.
- **Bounds.** The newest messages must be resolved within 1 GiB read and a line may be at most 64 MiB (the
  old whole-file cap, so every transcript that replayed before still does); past either the read fails as
  too large. A string in a kept message is cut at 64 KiB (the pane shows 20,000 characters of it) and the
  kept messages stay within 6 MiB, so the answer fits the client's 8 MiB output limit; older messages that do
  not fit are counted, not kept.
- **Reasons, not a bare warning.** A failed read prints `{"error": code, "reason": text}` on stdout (and the
  reason on stderr), exit 1: `no-session` (no transcript yet), `too-large`, `unreadable` (the reason
  without the file path). `BrokerClient.claudeHistory` answers `no-session` as an empty history
  (`found: false`) and turns the others into a `HistoryReadError`. A helper that predates the typed answer
  said why on stderr only; its two fixed texts ("no such session", "too large to replay") are matched, any
  other text is shown as the generic reason, and a helper that predates `agent-history` is "too old".
  Locally, the SDK's reader answers a missing session with no messages.
- **The notice.** No transcript yet: nothing is said. Otherwise one `warn` notice, code `history`, naming the
  reason: "…is not shown: its transcript is too large to read", "…is not shown: this host's helper is too old
  to read it (reconnecting the project updates it)", or "The earlier conversation could not be read:
  <reason>" (one line, control and format characters removed, at most 160 characters). The error class and
  message (never a message body) go to the app's log (context `agent`); for Codex, both reads' errors.

- **Pi.** `agent-history pi <dir> <session id> <session file>` reuses the same tail walk, budgets (newest 200
  messages, 6 MiB) and typed failures; the chain is Pi's `id`/`parentId`, and only `user`, `assistant` and
  `toolResult` messages are shown. The file is the one Pi reports in `get_state`, treated as untrusted: it is
  opened only if the path is absolute and clean, its name ends with `_<session id>.jsonl`, it is a regular file
  owned by the helper's user (no symlink, opened with `O_NOFOLLOW` and checked to be the same file), and its
  first line is a Pi session header with that id and a directory equal to the session's (or its real path).
  Anything else is `unreadable`, with no path in the text. Pi's own `get_messages` is not used (one line holding
  the whole conversation would exceed the broker's frame limit). When a turn is running at attach, the adapter
  holds live events until the read returns and drops a message the read already holds (role and timestamp
  identify it). A session the tab memory says had a turn that comes back with no messages shows "Pi did not find
  this session's earlier conversation on this host and started it empty." Locally and remotely the read is the
  same helper command.

### Shortcuts

Checked against every registered key: project tabs own primary+1 to 9; Preferences primary+`,`; the view
presets primary+E and primary+R; content find primary+F; Logs primary+Shift+L; workspace focus
Ctrl+`; the terminal scope owns primary+D, primary+Shift+D, primary+W (mux), primary+Shift+Z,
primary+Alt+arrows, primary+Shift+[ and ], and the byobu Ctrl+A prefix; an agent body owns primary+Shift+B.
Primary is Cmd on macOS and Ctrl elsewhere. Matching uses the produced character, not the physical key, and ignores key repeat.

| Action | Chord | Notes |
| --- | --- | --- |
| New terminal tab | primary+T | From the strip or an agent body; inside a control-mode or mux terminal the backend handler delegates to the strip; session-per-tab claims it inside the terminal on macOS only (off macOS Ctrl+T reaches the shell). Off macOS control-mode also leaves Ctrl+T to the shell (its handler requires the Meta key), while the mux claims it. |
| New agent tab | primary+Shift+T | A Claude session (the default agent). |
| New Codex tab | primary+Shift+X | A Codex session; the same create path as the `+` menu's New Codex session. No other registered key uses X. |
| Jump to the next tab that needs you | primary+Shift+J | Continues into other projects when the active one has none (the attention inbox). Window-level capture handler, so it works from any panel and ahead of a focused terminal; never in a text input or while a modal dialog is open. Plain primary+J is avoided because Ctrl+J is a newline off macOS. |
| Ask an agent about the selection | primary+Shift+K | Claimed only by a terminal that has a selection; otherwise the chord reaches the program. |
| Previous / next tab | primary+Shift+[ and ] | Follows the unified strip order; the byobu prefix n/p and the mux window move delegate to it. |
| Open or close the Subagents area | primary+Shift+B | Claimed only while focus is inside an agent body (its message box included) and no modal dialog is open; with focus in a terminal the chord reaches the program. Opening moves focus to the list; closing returns it to where it was. See [ui-subagents-area.md](ui-subagents-area.md) "Keyboard and assistive technology". No other registered key uses B. |

Focus lands in the new tab: the terminal for a terminal tab (focus follows the first terminal tab that was not
present when the create was asked for, once it is shown), the Start button for a disclosure, the composer once
a session is attached (the pane keeps that focus owed until the composer exists and takes it only when focus is
on the page body or already inside the pane).

### Empty start state

With the mux, session-per-tab or an agent-only strip and no tabs, the body shows "No tabs yet" with New
terminal and one "New <harness> session" button per id of `HARNESS_IDS`, the same list as the `+` menu (today
Claude, Codex, Pi and Antigravity)
([src/renderer/workspace/TerminalWorkspace.tsx:1141](../../src/renderer/workspace/TerminalWorkspace.tsx#L1141)).
It waits for the terminal list to be authoritative and, on a project with agents, for the host registry read (a
failed read counts as read). Control-mode keeps its respawn rule, because tmux ends without a window. The mux
needs no terminal to stay alive, so the panel never starts a shell by itself: a project with no terminal window,
including one with only agent windows, shows the start state, and New terminal from it starts a root shell in the
launching directory. A root shell whose open fails, or finishes while another project is on screen, releases the
project's root claim, drops its dead tab and shows the reason, so the next create works.

**Backend cannot start.** When the terminal backend cannot start, the terminal body shows the shared error state
([src/renderer/terminal/TerminalFailedState.tsx](../../src/renderer/terminal/TerminalFailedState.tsx)): "The terminal
could not start", the reason, Retry, Terminal settings and, when main wrote the failure to its log, Show in Logs.
Main logs every terminal or control-mode open it refuses (a guard that refuses before the backend is reached
included), a local control session that ends, and a mux topology read that fails while the project is connected; a
failure only the renderer saw (an open that failed before it reached main, a refused window close) shows the state
without Show in Logs. The three backends reach it in their own way:

- **Control mode:** the control session could not be opened, or a LOCAL tmux ended it (`%exit`, or the client
  process exiting) while nothing re-opens it. Both set the project's `openError` in `tmuxStore`; a new `attached`
  epoch clears it, and while the connection is `reconnecting` the terminal and Run panels show "Reconnecting…"
  instead. Main does not forward a REMOTE `exit` (`electron/main/ipc/index.ts`, the remote notification
  forwarder): tmux's `%exit` arrives before the manager reattaches, and a Disconnect closes the manager before the
  status changes, so it would show a failure for a link that is reconnecting or was closed on purpose. The
  connection status carries a remote outcome instead: the manager's hooks move it to `reconnecting` on a drop, back
  to `connected` on a reattach, and to `failed` when the manager gives up (`RemoteProvider.tmuxControl`; a channel
  that flaps is back in `connected` at that point, so the hook passes through `reconnecting`, the only legal way to
  `failed`). `failed` tears the control session down and shows the offline state with Reconnect. A user Disconnect
  is `disconnected`. The manager logs tmux's `%exit` reason. Retry runs `acquireControlSession`.
- **Cockpit mux:** the topology has never been read for the project. The panel's topology reads (first read and
  the half-second poll) record the failure in `muxTopologyStore.loadError`, only while no model was loaded and the
  project is connected (a read that fails while the link is down is the link; the terminal keeps its offline state
  and last screen); the next snapshot or a disconnect clears it, and the workspace draws it only while the project
  is connected. A root shell create that fails shows the same state over the empty strip; a failure reported while
  any tab exists (a refused close) is dropped, so it never shows later when the strip empties. Retry forgets the
  failure and lets the next poll read again, or creates the root shell again.
- **Session-per-tab** (and a mux window whose own open failed): the terminal view covers its host with the same
  state; Retry resets the registry entry and opens it again. The host stays mounted and is sized as before.

### Attention, jump and notification

- Main derives one `AgentAttention` per host from its attached view and link (`attentionOf`,
  [src/shared/agent/attention.ts:74](../../src/shared/agent/attention.ts#L74)): `needs-you` (any pending approval or
  question), `running`, `idle`, `ended`, or `unknown` (not attached yet, another profile's host, or a state this
  build does not know), plus the pending count and the first waiting item's title clipped to 120 characters.
  An older host's welcome without the field degrades to `idle` or `unknown` and never throws.
- `agent:status-watch(projectId)` attaches main to every host the registry lists for the project and returns the
  snapshot (`watchProject`, [electron/main/agent/brokerManager.ts:486](../../electron/main/agent/brokerManager.ts#L486)); changes arrive as
  `evt:agent-status {projectId, agentId, attention}` (`null` when a tab was closed for good). Every status
  carries a revision from one counter that only rises over a main run
  (`attentionRev`, [electron/main/agent/brokerManager.ts:1658](../../electron/main/agent/brokerManager.ts#L1658)). The call is refused for a
  project that is not connected (a remote project's hosts are its helper's, watched the same way).
- `attentionStore` keeps the newest revision per agent and the highest revision after removal (a late push
  cannot resurrect a removed session), ignores pushes for a project that is not connected, and holds a
  needs-you or running status for up to 30 s while only `unknown`/`connecting` arrives, carrying the real link
  ([src/renderer/agent/attentionStore.ts:44](../../src/renderer/agent/attentionStore.ts#L44)).
- The status bar shows the count of windows that need the user across projects, with the active project's share
  ("N need you (M in this project)", from main's attention inbox), in an `aria-live` region with a button for
  the jump ([src/renderer/shell/StatusRegion.tsx:137](../../src/renderer/shell/StatusRegion.tsx#L137)). The jump takes the
  active project's agent tabs in strip order, starts after the active tab and wraps
  ([src/renderer/workspace/attentionJump.ts:22](../../src/renderer/workspace/attentionJump.ts#L22)), selects through
  the click path registered by the mounted workspace and touches no other dock panel. When the active project has
  no other tab that needs the user it goes to the longest-waiting need in another project (switching project) and
  the status bar says where it went; a jump focuses the waiting request card. The inbox itself is described in
  [ui-host-project-model.md](ui-host-project-model.md#attention-inbox).
- The composer draft lives in `draftStore`, keyed `(projectId, agentId)`: it survives a tab switch and an
  unmount, is cleared on send, on tab close and on project removal, and is kept across a disconnect.
- OS notification: the renderer decides a new need (a live push whose pending count rises above the last known
  count while `document.hasFocus()` is false; a snapshot, a repeat, an answer or a reattach never notifies) and
  calls `agent:notify-need`; main re-checks `agentNotify`, skips when notifications are unsupported or the window
  is focused, replaces an earlier notification for the same tab, and drops it when the tab ends or is removed,
  the project is evicted, or the app quits
  ([electron/main/agent/notify.ts:71](../../electron/main/agent/notify.ts#L71)). The title is `<Harness> needs you`
  and the body the directory basename and the project label
  ([src/renderer/agent/attentionNotifier.ts:63](../../src/renderer/agent/attentionNotifier.ts#L63)); it omits the
  session title and the request. A click focuses the window and sends `evt:agent-notify-open`; the renderer
  selects the tab, switching project first when needed, holding the request for at most 10 s until that
  project's workspace lists the tab.

### Hand-offs

- The seam is `HandoffHost`, registered per project by the mounted workspace
  ([src/renderer/workspace/handoff.ts:36](../../src/renderer/workspace/handoff.ts#L36)); with no host both directions
  report unavailable and change nothing.
- Command into a terminal tab: the approval event carries an optional `command` (set for a Claude Bash tool and a
  Codex command execution). The card offers "Type in terminal tab" only when `checkCommandForTyping` accepts it
  ([src/renderer/workspace/handoff.ts:108](../../src/renderer/workspace/handoff.ts#L108)): one trailing line break is
  dropped; any other line break (LF, CR, U+2028, U+2029, U+0085) refuses as multi-line; C0 and C1 controls and DEL
  refuse; Unicode format characters (category Cf: bidi overrides and isolates, zero-width, tag characters, the BOM)
  refuse; more than 4096 characters refuses. The same check runs again at send time.
- Delivery: `typeAtPrompt` ([src/renderer/workspace/terminalInput.ts:177](../../src/renderer/workspace/terminalInput.ts#L177))
  resolves the tab's active pane (control-mode through an addressed `display-message`; the mux through the
  window's active pane key; session-per-tab by its key), reveals the tab when it has no live renderer yet and waits
  up to 2.5 s for one, then calls `PaneRenderer.paste(text)`
  ([src/renderer/tmux/paneRenderer/index.ts:64](../../src/renderer/tmux/paneRenderer/index.ts#L64)), which wraps in
  bracketed-paste markers only when the pane's application enabled them. Nothing adds a newline or a marker.
- Residuals of the delivery: a pane can enter copy-mode between the check and the paste (a few milliseconds,
  narrowed by a second check after any wait for a renderer, not guarded further); text typed into a brand-new
  terminal before its prompt is drawn is buffered by the tty and echoed; a project switch while a hand-off is in
  flight leaves a newly opened terminal open in its original project with nothing typed, and the message says so;
  text typed into a program running in the terminal arrives as keystrokes, and the chooser says so.
- Fail-closed refusals ([src/renderer/workspace/terminalInput.ts:71](../../src/renderer/workspace/terminalInput.ts#L71)):
  a tmux pane in a mode such as copy-mode, a tmux window with synchronize-panes on, a mux pane with input broadcast
  on, and any of those states that cannot be read. Control-mode asks `#{pane_synchronized} #{pane_in_mode}` in the
  addressed query and asks again once a pane that had no renderer mounts; session-per-tab asks main
  (`terminal:pane-state`, local only, exact session match), so a remote session-per-tab project always refuses.
- The chooser lists live terminal tabs, shows the requesting agent's directory, and offers New terminal opened there.
  Afterwards the tab is selected and focused through the strip's select path. A project switch during a hand-off
  types where it was addressed and selects nothing on the project now showing. While any modal dialog is open,
  tab cycling and the jump chord do not act behind it.
- Output to an agent: right-click on a terminal that had a selection before the click (read in a capture listener
  ahead of xterm, which selects the word under a right-click on macOS) or primary+Shift+K opens the chooser.
  `formatQuotedSelection` ([src/renderer/workspace/handoff.ts:175](../../src/renderer/workspace/handoff.ts#L175)) strips
  controls (except tab) and format characters, trims padding, refuses a blank selection, keeps the first 16000
  characters with a visible cut note, and wraps the text in a fence longer than any backtick run inside under a
  header naming the source tab. The block is appended to the chosen composer draft and never sent; a new session
  goes through the pending/consent flow and its draft follows it to the real session.

### Two views of one session

- An agent tab's header offers the harness TUI where a harness terminal window exists: the mux and session-per-tab on
  a local project whose backend reports `harnessSupport.open`. It is hidden on control-mode tmux, on remote projects,
  on a daemon that reports `{open:false}`, and on a mux project with no terminal window (a harness window is created
  next to an existing one). A daemon that reports `{open:true, resume:false}` keeps the toggle; only Resume of a
  recovered pane is refused with "this mux daemon cannot resume a pane; restart the mux to update it".
- Order: every pre-check that can fail without side effects (backend support, directory still approved, valid
  session id) runs first; then the view being left is ended ("ended" means the backend's own close resolved: the
  native `agent:close`, the mux daemon destroying the window, or the tmux session being killed); a rejected close
  leaves the user where they were. Native to terminal then creates the terminal tab (the backend returns the tab it
  reserved) and watches it for up to about 5 s, requiring it to be running and stay so for 2.5 s
  ([src/renderer/workspace/twoViews.ts:73](../../src/renderer/workspace/twoViews.ts#L73)). A refused create, a missing
  binary or an early exit ends that terminal by key and restarts the native view with the same session id; if it
  cannot be ended, or a window may exist whose key is unknown, nothing is restarted and the message says so.
- Edge cases of the watch and the placement: a terminal still starting when the watch ends is accepted
  unconfirmed. A project switch while the window is being created leaves the window linked to the session and kept
  (the strip of that project is not on screen to place or watch it), never replaced by a native view. A
  session-per-tab key reused by another tab meanwhile is neither accepted nor ended: the backend's creation token
  must stay the same one. Placement in the strip waits for the strip to list the new tab.
- Resume of a terminal tab uses `pane.respawn` on a recovered pane, started in the directory main resolved when
  consent was checked (never the stored one), after re-reading the stored spec and refusing when the recorded
  session changed meanwhile. After the respawn main sends the size the terminal kept while the pane was a
  read-only screen, so the resumed harness does not run at the daemon's old size. Resume support is a three-way answer from main's probe of the daemon (supported,
  unsupported, unknown). An unknown answer (a transient failure) is never cached. A known answer from a backend
  that can open a harness window, Resume supported or not, is cached only to seed the first render of a later
  mount, which asks again. On the mux, main answers `harnessInfo` for a pane it has not
  attached yet (after an app restart a background window is only listed by the daemon), and a failed lookup is
  retried on later topology changes (a few times) instead of being taken as a plain terminal.
- The harness command is built in main from a validated spec: an absolute directory without control characters, a
  session id matching `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`, every word a separate argument or single-quoted. The mux
  daemon stores an opaque resume spec per harness pane and main re-validates it on read.
- A Pi terminal view runs `pi --session-id <uuid>` plus the read-only flags when the session's record says
  read-only. The level is never taken from the renderer (`guardHarnessSpec` refuses a request that carries one)
  and never stored with the window: main fills it from the record of the agent tab that holds that session
  (`piLevelFor` in [electron/main/agent/index.ts](../../electron/main/agent/index.ts), read-only when the record
  cannot be read), or the default when no tab holds it, both when the window opens and when a recovered window
  is resumed. The id must be the shared UUID pattern.
- The terminal tab takes the agent tab's strip slot and carries its draft through a link in `harnessTabsStore`
  (renderer memory). On the mux the link is recognised again after a reload from the daemon's stored spec; on
  session-per-tab it is lost (accepted residual). One toggle per session runs at a time and the picker treats the
  session as open meanwhile. If the project is switched while a view is being ended, the switch finishes in the
  background (native to terminal then restores the native view, since a terminal cannot be created for a project
  not on screen) and a failure message is shown when the user returns.
- Not guaranteed: a crash between ending one view and opening the other leaves neither until the session is resumed
  from the picker or the harness's history; a harness that exits after the watch window is not rolled back (on
  session-per-tab the ended terminal stays with "Native view"; on the mux the window closes like any exited
  terminal).

### Persistence and migration

- The tab order and active tab: `localStorage` key `agent-cockpit:tabs:<projectId>`
  ([src/renderer/workspace/workspaceTabsStore.ts:150](../../src/renderer/workspace/workspaceTabsStore.ts#L150)),
  separate from the layout key (a layout save overwrites the whole layout value and Reset deletes it). It does not
  include the layout version and survives a layout reset. Pending agent keys are dropped on save and on load.
- App-side tab names: `agent-cockpit:tab-labels:<projectId>`, keyed by `tabKeyId`, so a reused id after an epoch
  change does not inherit an old name.
- Layout migration: every panel is a `panel-host`, so a restored `agents` entry would render an "Unknown panel" tab,
  and bumping the layout version would discard every saved layout. `migrateRetiredPanels`
  ([src/renderer/workspace/layoutMigration.ts:15](../../src/renderer/workspace/layoutMigration.ts#L15)) therefore
  removes an `agents` panel after `fromJSON`, adds `terminal` within that group when the layout has none, and the
  caller persists the layout. The first-run path that used to add the Agents panel is removed; the layout version
  stays 8.
- New settings: `agentConsent` (main-written only) and `agentNotify` (a plain preference, default off, a Settings
  checkbox whose help text says the notification shows the agent, directory and project names on a lock screen).
- The project's memory of its agent sessions: optional fields (`tab`, `placed`, `title`, `halted`, `tries`) of the
  version-1 entries of `agent-pane-resume.json` in the app's user data. A file written before them reads as entries
  with no tab, so nothing is started from it and a profile with no saved entries behaves as before; every value is
  validated on read. A build from before them reads the facts it knows and ignores the rest.
- `agentIdleMinutes` (a plain preference, default 0: the helper's own 30 minutes). A value that is not -1 or a whole
  number of minutes from 1 to 10080 reads as the default.

### Disconnect and reconnect

- On a project's `connected → disconnected/failed` edge, `panelDataSync` retires the project's session-per-tab and
  mux terminals in the renderer (`terminalEpochStore.retire` disposes their registry entries), marks the terminal
  lists non-authoritative, clears the agent tab list and the attention slice, and keeps drafts and the saved order.
  On the next `connected` edge it bumps the project's terminal epoch so mounted `XtermView`s acquire fresh entries,
  restores agent tabs from main's listing (same order, since the saved order was untouched), and restarts the
  attention feed. Main answers that listing at once and starts again, in the background, the remembered sessions
  whose broker was gone: their tabs are listed restoring until each start settles, and the ones it could not start
  as not running (see "Remembered sessions"), so a tab is not lost because its session host ended while the project
  was away.
- A local provider's `disconnect()` frees its terminals and watch but never leaves `connected` itself, so
  `SessionManager.disconnect` reports a `disconnected` status for a local session and remembers it as
  soft-disconnected; `statusOf` returns that status, and the next `open()` (project activation) reconnects the
  provider and reports its real status. Remote sessions report their own drop.

### Remembered sessions

A project remembers its agent sessions and starts them again when it connects. The helper holds a session only while
its broker runs: a broker with no client attached and nothing happening ends itself after its idle period (30 minutes
by default, see "The idle period" below), and a broker that dies with its host is gone too. Without the memory, the
tab went with the broker although the harness still had the conversation.

- **The memory is the app's, per project, on the host the sessions run on.** It lives in main's
  `agent-windows.json` (version 2: per profile, keyed by host id and agent id, the project a field of the entry;
  [electron/main/agent/agentWindowFacts.ts](../../electron/main/agent/agentWindowFacts.ts)), with the same facts as a
  version-1 entry of `agent-pane-resume.json`: for each agent the app started or found running on a connect, the mark
  `tab`, the harness, the directory, the harness's own session id, whether a turn was seen (`conversed`), the tab's
  title, and two fields that bound the restore (`halted`, `tries`)
  ([electron/main/agent/resumeFacts.ts:51](../../electron/main/agent/resumeFacts.ts#L51)). Every caller still names
  `(projectId, agentId)`; the store reads the entry under the project's home host (agent windows run only at a
  project's home), so an entry held under another host is never restored on the wrong machine. The permission mode a
  restart would use is the session's own entry in `agent-permissions.json`, the place in the strip is
  `workspaceTabsStore`'s saved order and the user's name for the tab is `terminalTabLabelsStore`'s, all keyed by the
  agent id. **The helper learns nothing about tabs**: no tab, panel or order field is in a broker's metadata, in the
  helper protocol or in any Go code. The helper is asked only what it still runs (`agent-list`) and to start a session
  (`agent-start`).
- **Older builds keep their file.** On first use the version-1 file is imported (read, never written) into the
  version-2 file; entries of a project the app does not list are held aside (a home that cannot be read stops the
  import, which is then done at a later start). Every later change to a home-host entry is mirrored to the old file in
  the version-1 shape (`placed` included; other profiles and unknown fields kept; an entry held under another host is
  never written); the mirror removes only the agent whose entry just left (a close, or the restore's forget). The hash
  of this profile's section in a canonical form (entry presence, harness, directory, session id) is recorded in
  `agent_cockpit_model_meta`. When the hash differs at the next start, an older build wrote the file: each entry it
  has that the new store does not know is imported, and **a missing entry removes nothing** (older builds drop Pi
  entries and strip tab fields on any write), so a tab closed in an older build may come back. At every start,
  whatever the hash, what an older build learned about a known entry comes in: a session id the new store lacks, and
  `conversed`; a different session id only when the new store's cannot be resumed and the older build's can.
- **A new host id under the same address follows.** An `~/.ssh/config` change can resolve a project's unchanged typed
  address to another host record; its entries and window records then move to the new host id. When the typed address
  itself changed, the tabs stay on the host they ran on and a log line says so (not restored on the new home).
- **A newer file is left alone.** A version-2 file a newer build wrote (higher version, read before anything else, so
  its size or the shape of another section never makes it unreadable) is read as far as its shape is this build's and
  never kept aside, renamed or rewritten; this build then saves nothing to it, to the old file or to the window records
  (one log line). A rewrite of a version-2 file keeps fields and entries this build does not know.
- **Every agent tab is a window record.** Each tab that opens, is renamed, is closed while its pane could not be
  destroyed, or leaves is told to the window registry (`agent_cockpit_windows`,
  [electron/main/agent/windowRegistry.ts](../../electron/main/agent/windowRegistry.ts)); `windows:list` reads a
  project's records and `evt:windows-changed {projectId}` announces a change. The record is membership only: the
  renderer (`agentWindowsStore`) keeps a recorded tab's saved slot and name in the strip whatever a listing says
  (an empty, failed or disconnected listing never removes one), and a record its harness slice lacks makes it list
  again. Only a close removes the record, and then the listing decides as before.
- **A remembered session is started again under its own agent id.** That one decision is what makes every other
  per-tab fact apply again without being copied: the saved order, the tab's name, the permission record and a mux pane
  binding are all keyed by the agent id. The start resumes the harness's own session (Claude and Pi by session id; Codex with
  `thread/resume`), so the conversation is replayed and the harness waits. Nothing is sent to it, so no quota is
  spent, and no tab is activated or focused.
  A Pi session starts at its recorded tool level (no record: full; an unreadable one: read-only with a notice);
  a Pi tab in which no turn was seen has no session file and is forgotten quietly, as a Claude tab is; a refused
  start (Pi missing or too old on the host) is `halted` like any failed start.
- **When, in the background.** Main runs one restore pass per connection of a project
  ([electron/main/agent/restore.ts:158](../../electron/main/agent/restore.ts#L158)). The renderer's existing calls on a
  project's own `connected` edge (`agent:list`, `agent:status-watch`, `agent:panes-reconcile`, all issued by
  `panelDataSync` per project, never for `activeId` alone) each start that pass if it is not running yet and **none
  of them waits for it** ([electron/main/agent/ipc.ts:237](../../electron/main/agent/ipc.ts#L237)), so the project's
  agent tabs appear at once. The pass's own `agent-list` is shared by the passes of one helper that ask while one is
  in flight (the projects of one remote host, or the local projects; `SharedListing`,
  [electron/main/agent/sharedListing.ts](../../electron/main/agent/sharedListing.ts)), each keeping its own sessions.
  `agent:list` answers the helper's sessions followed by the remembered sessions it does
  not run (no start time), leaving out a remembered tab the plan would forget
  ([electron/main/agent/restore.ts:233](../../electron/main/agent/restore.ts#L233)). A project's disconnect, failed
  or eviction edge ends the connection for the restorer
  ([electron/main/ipc/index.ts:395](../../electron/main/ipc/index.ts#L395)); the pass of the next connection starts
  only after the previous one settled, and a pass cut short because the connection went is not kept as that
  connection's pass.
- **Restoring, until each start settles.** From the call that starts the pass (synchronously, before the helper is
  asked) every remembered tab the plan could start is `restoring`
  ([electron/main/agent/restore.ts:213](../../electron/main/agent/restore.ts#L213)); once the helper answered, only
  the ones the pass starts stay so, and each of those is attached so its status reaches the strip unmounted. While a
  session is restoring, main's view of it has link `connecting` with `restoring: true` on its snapshot and on its
  per-host status ([electron/main/agent/brokerManager.ts:1495](../../electron/main/agent/brokerManager.ts#L1495)),
  never `not-running`; the tab shows a small "Restoring…" status in the strip and "Restoring…" in its pane, with no
  Restart and no Close offered. When its start settles the restorer asks main to look at the session again
  (`recheck`, [electron/main/agent/brokerManager.ts:1452](../../electron/main/agent/brokerManager.ts#L1452)), and the
  usual reload and status push turn the tab running, or not running with the reason. `restoring` is an additive
  optional field: with link `connecting` underneath, a consumer that does not know it shows the tab connecting and
  offers no Restart. On the mux, a pane whose session is restoring is reported `live`, never `ended`, so its
  Resume is never offered meanwhile; the restorer reconciles the panes again once the pass settled (which also gives
  a session started again without a pane its pane).
- **Single-flight per agent id.** While a session is restoring, main refuses a Restart and a Close of it ("this agent
  session is being started again") and a start that resumes the same harness session in the project ("this
  conversation is being started again in its own tab"), so nothing races the automatic start; a start-again of an
  agent id whose Restart is already in flight is not a failure and writes nothing.
- **The plan** is a pure function of the remembered tabs and the helper's listing
  ([electron/main/agent/restore.ts:68](../../electron/main/agent/restore.ts#L68)):

  | Remembered tab | Step |
  | --- | --- |
  | The helper runs a broker under its agent id | Left alone; the status watch attaches to it as before. |
  | Another running session of the project already runs its harness session, or an earlier step starts it | Forgotten (the other tab shows the session): one Codex app-server may write a thread, and two tabs of one session start it once. |
  | No session id, or a Claude session no turn was seen in | Forgotten quietly: a normal reopen would not bring it back either. |
  | `halted` is set | Listed not running with that reason; not started. |
  | Started again `MAX_AUTO_STARTS` (3) times without ever being seen up | Listed not running; the user restarts it. |
  | Otherwise (its broker is gone, or the helper lists only a dead broker's leftovers) | Started again, resuming its session. |

  A dead broker the helper still lists whose session cannot be resumed is left as the helper shows it.
- **Consent, trust and permissions apply as for a restart from the tab.** The start goes through
  `BrokerAgentManager.revive` ([electron/main/agent/brokerManager.ts:1365](../../electron/main/agent/brokerManager.ts#L1365))
  with `consentedRoot` as its authorizer ([electron/main/agent/index.ts:155](../../electron/main/agent/index.ts#L155)):
  the directory is resolved and checked in main, the Codex trust decision is made by the helper, and the session
  starts with its own recorded permission mode (the strictest values when none is recorded), never the Preferences
  default. A directory that is not approved starts nothing and writes nothing (no consent, no `halted`); its tab comes
  back not running and says the harness is not approved there; Restart on it shows the consent disclosure in the
  tab ("Approve and restart"), as for any restart main refuses for consent.
- **Never a duplicate.** `revive` asks the helper again at the moment of the start: a live broker under the agent id
  is attached to (`held`), a running broker of the same project, harness and harness session is not started a second
  time (`elsewhere`, the remembered tab is forgotten), and one start per agent id runs at a time (a second is
  refused). A session is addressed by `(hostId, agentId)`; a broker's stored project id is only its origin label, and
  which project a broker belongs to is its window record's (falling back to that label).
- **Bounded.** A start that fails while the project is connected sets `halted` to the reason and is not tried again by
  itself. A session whose harness ended sets `halted` too; that is taken only from the helper's own answer (a broker
  listed with `exited`), never from a view that says `ended`, because a lost helper channel ends the view as well. A
  start interrupted by the connection going counts one `tries` and is no verdict. `tries` returns to 0 and `halted` is
  cleared when main sees the session up (attached, and idle, running or waiting)
  ([electron/main/agent/brokerManager.ts:1669](../../electron/main/agent/brokerManager.ts#L1669)), so a session that
  works is started again every time its broker is gone. A restart from the tab clears both.
- **A tab that is not running** (its restore settled without starting it) is an ordinary agent tab whose link is `not-running`: the pane says why
  ("The session host is not running (reason)."), and offers Restart, which resumes from the remembered facts, and
  Close tab, which removes the entry. Entries leave only when the user closes the tab, when the plan forgets them, or
  when their project no longer exists; never because a broker ended or a connection dropped.
- **Adoption.** Every session the helper lists on a connect is marked as a tab (a session started before the memory
  existed, or by another run of the app), so a profile with no saved entries behaves as before until one of its
  brokers ends.
- **Local projects** use the same path. A local helper's brokers survive an app restart, so the pass normally finds
  every session running and starts nothing.

```mermaid
sequenceDiagram
  participant R as Renderer (panelDataSync)
  participant I as main agent IPC
  participant S as SessionRestorer
  participant F as tab memory (agent-windows.json)
  participant M as BrokerAgentManager
  participant H as Helper
  R->>I: agent:list (project's connected edge)
  I->>S: restore(project), once per connection, not awaited
  Note over S: tabs it may start are restoring from here
  I->>H: agent-list (through the manager)
  I-->>R: helper's sessions + remembered tabs (at once)
  S->>H: agent-list (through the manager)
  H-->>S: brokers it still runs
  S->>F: mark listed sessions as tabs
  S->>S: planRestore(tabs, listed)
  S->>M: attach each session to start (status: restoring)
  loop each tab whose broker is gone
    S->>M: revive(agent id, harness, directory, session id)
    M->>M: consentedRoot, trust, recorded permissions
    alt approved
      M->>H: agent-start (same agent id, resume)
      M-->>S: started
    else not approved or failed
      M-->>S: refused or error
      S->>F: failure only: halted reason
    end
    S->>M: recheck(agent id): status push, running or not running
  end
  Note over S: pass settled: the mux panes are reconciled again
```

**The idle period.** A broker with no client attached and no activity ends itself after its idle period. The default
(30 minutes) is unchanged. Preferences → Agents → "End idle sessions after" (`agentIdleMinutes` in the app settings:
0 the default, -1 never, or minutes up to 7 days; choices Default (30 minutes), 2 hours, 8 hours, 24 hours, 7 days,
Never) is given to the helper when a broker is **started**, as the launch spec's `idleMinutes`
([electron/main/agent/brokerManager.ts:1578](../../electron/main/agent/brokerManager.ts#L1578)); the helper validates
it (-1, 0, or 1 to 10080) and a broker started with -1 is never stopped for being idle
([remote-helper/agent_spec.go:46](../../remote-helper/agent_spec.go#L46),
[remote-helper/agent_broker.go:852](../../remote-helper/agent_broker.go#L852)). A running broker keeps the period it
was started with; the setting applies to brokers started from then on. At the default the field is not sent at all,
so a helper older than the field starts every session as before; with a non-default setting, an older helper refuses
the unknown field and the start is sent again without it (that session keeps the helper's default, and a warning is
logged). This field is the only thing the setting adds to the helper. Whatever the setting, the project remembers its
sessions and starts them again on connect.

### Failure handling

- An adapter that throws: no terminal tabs, a visible error line, saved order untouched, agent tabs unaffected.
- A backend that cannot start: the terminal error state ("Empty start state", "Backend cannot start"); agent tabs
  unaffected.
- A consent record whose directory no longer exists: shown as missing in Settings, never matched at launch.
- A start refused by main for consent: the pending tab returns to the disclosure; a refused restart shows the
  disclosure in the existing tab.
- A hand-off whose tab was closed: "That terminal tab was closed. Choose another one."; a pane whose state cannot be
  read: refused with a message, never assumed safe.
- A status push for a disconnected project, a duplicate or an out-of-order push: dropped by revision and connection
  checks.
- A resumed session whose earlier conversation cannot be read: it resumes, with one notice naming the reason
  ("Resume history replay"); a session with no transcript yet shows nothing and says nothing.
- A remembered session that cannot be started again on connect (the directory is gone, the helper refused, the harness
  session cannot be resumed): its tab, shown restoring meanwhile, turns not running with the reason and is not tried
  again by itself; Restart tries again and Close tab removes it. A helper that cannot be asked fails the listing as
  before (nothing is pruned); a pass that cannot ask it ends every restoring mark it set, and the next call runs the
  pass again.
- A remembered tab the pass forgets only at the moment of its start (another session of the project began running the
  same harness session after the helper was asked) was already listed: it turns not running ("the session is not in
  the helper") and Close tab removes it. Closing a restoring tab from the strip asks first, as for any session that
  may be running, and main then refuses the close until the start settled. A tab memory that cannot be written is logged and never fails a start.
- Accepted residuals: a disconnect that lands while a mux root shell is still opening leaves the project's root
  claim held until the project reconnects, and the recovery message then names a terminal the user did not ask
  about; a remote disconnect issued while the connection is `reconnecting` leaves the session in `reconnecting`
  (the connection machine has no `reconnecting` to `disconnected` edge; the status bar makes Disconnect
  non-interactive in that state, so only a race reaches it).

## References

- Requirements: [docs/requirements/unified-tabs.md](../requirements/unified-tabs.md).
- Store and composition: [src/renderer/workspace/workspaceTabsStore.ts](../../src/renderer/workspace/workspaceTabsStore.ts),
  [src/renderer/workspace/useUnifiedStrip.ts](../../src/renderer/workspace/useUnifiedStrip.ts),
  [src/renderer/workspace/terminalTabsSource.ts](../../src/renderer/workspace/terminalTabsSource.ts).
- Workspace and strip: [src/renderer/workspace/TerminalWorkspace.tsx](../../src/renderer/workspace/TerminalWorkspace.tsx),
  [src/renderer/workspace/UnifiedTabStrip.tsx](../../src/renderer/workspace/UnifiedTabStrip.tsx),
  [src/renderer/workspace/tabShortcuts.ts](../../src/renderer/workspace/tabShortcuts.ts).
- Remembered sessions: [electron/main/agent/restore.ts](../../electron/main/agent/restore.ts),
  [electron/main/agent/resumeFacts.ts](../../electron/main/agent/resumeFacts.ts),
  [electron/main/agent/brokerManager.ts](../../electron/main/agent/brokerManager.ts),
  [remote-helper/agent_spec.go](../../remote-helper/agent_spec.go).
- Consent: [electron/main/agent/consent.ts](../../electron/main/agent/consent.ts),
  [src/renderer/agent/pendingAgent.ts](../../src/renderer/agent/pendingAgent.ts).
- Attention: [src/shared/agent/attention.ts](../../src/shared/agent/attention.ts),
  [src/renderer/agent/attentionStore.ts](../../src/renderer/agent/attentionStore.ts),
  [electron/main/agent/notify.ts](../../electron/main/agent/notify.ts).
- Hand-offs and two views: [src/renderer/workspace/handoff.ts](../../src/renderer/workspace/handoff.ts),
  [src/renderer/workspace/terminalInput.ts](../../src/renderer/workspace/terminalInput.ts),
  [src/renderer/workspace/twoViews.ts](../../src/renderer/workspace/twoViews.ts),
  [electron/main/ipc/harnessTerminal.ts](../../electron/main/ipc/harnessTerminal.ts).
