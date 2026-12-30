<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=design_breakout -->

# Hosts, Projects As Groups Of Windows, And The Attention Inbox (UI Design)

## Summary

**Implemented, with the differences listed below.** The [Attention inbox](#attention-inbox), the
[host chip](#host-chip), the [Hosts dialog](#hosts-dialog) (edit address and Add host included),
[the location chip](#panels-and-the-location-chip) with panels that follow or pin on any host, terminal windows
on other hosts with their offline card, and moving windows between
projects, projects as names, the delete and merge dialogs, the orphan notice and Go to are in the
app. Creating a window is built differently from this record: one create path (⌘T and `+` at once,
the New agent dialog on ⇧⌘T, "New terminal in another folder…" with the shared Host and Folder
controls, their completion, Browse tree and recent folders) replaced the New window dialog and its
⇧⌘O chord; the dialog is removed, and a project's first tab comes from the New project dialog (a name
and a folder, with the same controls; see "What the projects-as-names-in-the-UI build does" below); see
[unified-tabs.md](unified-tabs.md) "Creating a tab" and "Choosing a folder". The status bar's active tab line and host list, the project tab's `! host` badge and a terminal
tab that waits for a host that is down are in the app
([docs/ARCHITECTURE.md](../ARCHITECTURE.md) "One Status per Presence"), and so are folder listing and checking on any connected host and agent windows on other hosts
([docs/ARCHITECTURE.md](../ARCHITECTURE.md) "Agents on Any Host"). Not built: the
first-run screen after the upgrade, and OS notifications for finished and problem events
(descoped; the existing opt-in notification for a new need is unchanged). Where this record says
"today", that is the app before the attention inbox. The architecture is in
[docs/ARCHITECTURE.md](../ARCHITECTURE.md) ("Hosts (first-class, derived from projects)", "Panels by
Location", "Windows on Other Hosts", "Moving Windows Between Projects", "Attention Inbox").

What the inbox build does differently from this record:

- The host chip in an inbox row is the host's name (`local` for this computer) in a neutral
  outlined chip, with no short code, identity hue or state.
- There is one coverage line per host that is not connected, by the host's own state (as the Hosts
  panel shows it), and it names no project: "<host> is not connected: its agents are not listed" with
  "Connect <host>". A host that is connected gets no line, even when a project's own session on it is
  not open, and neither does this computer; those projects' agents are then not listed and the inbox
  does not say so. Connect opens the projects that have agent tabs there without switching to them (a
  presence on a host other than the project folder's through its own Reconnect). A row's host chip is the host the agent runs on.
- Loading reads "Checking agent sessions…"; an error reads "Could not read the attention inbox"
  with Retry (there is no per-host error yet).
- The docked panel marks items seen when focus enters it, not when it is shown, because a hidden
  dock tab stays mounted.

What the panels build does differently from this record:

- The chip sits at the left of each panel's first toolbar row (Changes and Explorer: the worktree
  row; Workgraph: the search row, shown also while the graph loads or is empty), not in the dock
  tab header, which Dockview owns.
- Following goes to the active tab's location on whichever host it runs: an agent window's, a
  terminal window's on another host, and the folder a terminal on the project's own host was
  started in. A terminal whose folder was never kept, and a tab that waits for its host, leave the
  panels on the project's directory.
- The menu's "Pin to" list holds the project's directory and the other locations of its windows on
  every host (agent windows, terminal windows on other hosts, the folders of its terminals on its
  own host). An entry on another host than the shown location's names that host. Main accepts a pin
  wherever the project owns a record, and refuses one it does not own.
- A location on a host that is down stays the shown one: the three panels show that host's
  not-connected block (its reason, Reconnect, Show in Logs) in place of any data.
- The tooltip is the native `title` (the full directory, the host and the mode; when pinned with
  the active window elsewhere, "Pinned: the active window is in <directory>."). The announcer is
  one `aria-live="polite"` region owned by the first mounted chip and placed at the end of the
  page body, outside every panel (a panel in a hidden dock tab is detached from the page), and a
  project switch is not announced.
- A Content tab opened at another location stays there (its reads, Download and line notes), but
  shows no host chip beside its name yet; the status bar's "host:directory" text is not built.
  When that location stops being available (its agent window closed), the tab says "This file's
  directory is not available" with the directory, the host and the reason, and offers "Open in the
  project directory" (the same path in the project's directory, replacing the tab) and "Close tab";
  it never keeps spinning.
- The Notes panel lists a note taken at another location under its own heading,
  "<path> (in <directory>)", and the Markdown export names the directory the same way.
- A project that existed before keeps what it showed: pinned to its directory, or following with
  "Follow terminal cwd" on; a project added afterwards follows.

What the hosts build does differently from this record:

- Hosts come from the projects: projects whose connections resolve to the same account and machine
  are one host. A host appears with its first project and leaves the list with its last, unless it
  was added with "Add host…", which lists it from its own address with "No projects
  yet" and no Connect, or a terminal window of a project runs there (a window on another host),
  which lists it with the projects that have windows there; Connect then attaches those projects. There is no "Test connection". Remove is on the row of a host added with
  "Add host…" (a host listed only through its projects has none: it leaves the list with its
  last project). For a host added by mistake it asks "Remove <name> (<address>)?" in the row
  (Keep host focused, Remove host inert for a moment, Escape keeps it), the host leaves the list
  and focus goes to "Add host…"; it is disabled, its reason in the tooltip and accessible
  description ("2 projects use it", "1 window remembers it", a pinned panel, a note, or "it is
  connected"), while anything uses the host.
- Window records whose project was removed still name the host until the "Windows from deleted
  projects" list forgets them (or moves an agent window to a project); until then the host cannot
  be removed. Known gap: its Remove reason still reads "N window records from removed projects
  name it; they cannot be cleared yet" (`hostRemoveBlock`), which predates that list and does not
  point at it. With no host
  at all the dialog reads "No hosts yet" with "Add host…".
- The dialog is one list without a detail side. A row shows the chip, the name with Rename, the
  state with how long, the one action that fits the state (Connect, Disconnect, Reconnect), the
  address as typed and what it resolves to, and "N projects: <names>" (no window count, no
  terminal backend, no host-key state, no Switch…). This computer is listed when it has projects,
  as "Always available" with no action.
- The label is editable; the short code is suggested from it and is not editable yet.
- "Edit address" edits user, host and port in the row: "Review change" shows main's
  preview (each project's address before and after, how many connected projects disconnect first,
  and whether the address is the same machine, another machine, keeping the host's name and colour,
  or another known host the projects move to); "Disconnect and change" (or "Change address" when
  nothing is open) applies it, Back returns to the form, Escape leaves it. Each project keeps its
  own key file. Nothing reconnects; agents ask for consent again at the new address. A project's
  own project folder is changed from its folder list in Manage projects ("Change…"), which still changes
  just that project; the dialog is titled "Edit the project folder of <project>" (no "remote project")
  and says so, and that the change disconnects the project on every host it uses.
- Connect connects every project of the host without switching to any; Disconnect first says that
  the host's N projects disconnect while sessions keep running on the host.
- The host chip replaces the kind badge in the status bar, and the status bar's chip opens the
  dialog. Project tabs and Manage projects rows show no host chip, host code or `user@host` (a
  project is a named group, and the host of its project folder is only a default); a tab's tooltip gives the full
  connection, and every Manage projects row looks the same (the folder list under a row names the hosts
  the project uses). The inbox row keeps its interim chip.
- The project tab keeps a dot, which this record removes: it is every connection of the project
  together (connected on every host it uses, connecting, some hosts down, failed, or not
  connected), beside the `! host` badge. The badge reads `! host`, or `! N hosts` for several, and
  names the hosts in its tooltip and accessible name; it shows for a host that is down while the
  project is otherwise connected or connecting, and for a failed connection. A project that is
  simply not connected (by the user or the idle limit) shows no badge.
- The status bar's host list is inline in the bar, shown once the project is on two or more
  hosts: a "Hosts" button (the dialog) and one chip per host with this project's state there and
  Reconnect where it is down. Disconnect is in the bar only for a remote project's own folder's
  host; another host is disconnected from the Hosts dialog.
- A new terminal on a host that is down is accepted as a tab that waits with the offline card
  ([unified-tabs.md](unified-tabs.md) "A tab that waits for its host"); an agent tab waits the
  same way and asks for the folder's approval in the tab once its host is connected.
- Panels at a location on a host that is down show that host's not-connected state, with its
  reason and the same Reconnect, on the project folder's host and on any other.

What the projects-as-names-in-the-UI build does (the wording, a new project, a project's folders
and hand-offs by host):

- **Words.** The UI has no "home" and names no "other host". A project's stored connection is its
  **project folder**: a host and a folder on it, where a new tab opens when nothing else decides. A
  host is named by its name ("This computer" for this one). `src/renderer/wording.static.test.ts`
  reads every string, template and JSX text of the renderer's non-test sources and fails on "home
  host", "its/the/a project's home", "at home", "homed", "off-home", "other host(s)", "another host"
  and "default place"; two Preferences sentences about applying a terminal setting "on every other
  host" are the only exemptions, listed in the test. Code identifiers, stored keys and channel names
  keep their names (`home`, `homeless`, `pinned-home`).
- **New project.** "New project…" (the Add project menu and Manage projects) opens one dialog: Name
  (optional; empty means the folder's name, told apart from a project that already has it with a
  counter) and the shared Host and Folder controls, with every listed host and this computer to
  choose from. The keyboard starts in the name; ↵ there goes on to the folder. The folder is checked
  before Create project is enabled: a folder that is not there keeps it disabled with the reason, a
  host that cannot be asked now (not connected) does not, and the folder is then checked when the
  project is created. Create makes the project and asks main for its first terminal on that host
  and folder; main places the project there (the project folder), connects the host, checks the
  folder and creates the terminal, and the project is shown (Manage projects, when it was open
  behind the dialog, closes). A first tab main refuses stays in the
  dialog with main's sentence; trying again asks for the tab in the same project (renamed when the
  name was changed meanwhile, never created twice); closing the dialog removes the project it
  created, and says so in a toast, with where the project is listed, when it could not be removed.
- **"New project from folder…"** is the one-step shortcut on this computer: the system's folder
  dialog, then the project, named after the folder. "Remote (SSH)…" stays for a project on a host
  that is not listed yet (it asks for the host's address, a folder and an optional name).
- **Choose folder…** on a project with a name and no tab (Manage projects, "No windows yet") is the
  same dialog without the name; its first tab opens in the folder chosen and Manage projects closes
  once the project is shown. Cancelling leaves that project as it was.
- **The folders a project uses.** Under each project in Manage projects: one group per host the
  project uses, the project folder's host first with the project folder first (tagged "project
  folder"), then the folder of every tab the app remembers there, once each, with what runs in it
  ("2 terminals, 1 agent"). The list is read from main's memory when it is shown and again when the
  project's window records change: agent tabs on every host, terminal tabs on hosts other than the
  project folder's, and the folder each terminal on the project folder's host was started in.
  Nothing is connected to list it. A read that fails keeps what could be read and says "The folders
  of this project's tabs could not all be read."
- **Changing the project folder.** "Change…" beside the project folder (the row itself has no Edit).
  For a project on a host over SSH it is the project's connection edit, prefilled, titled "Edit the
  project folder of <project>" with the field named Folder; for a project on this computer it is a
  Folder field with completion, Browse and the check, on this computer only. Both save through the
  existing project edit with its consequences, which the dialog states: the project is disconnected
  on every host it uses, what runs in its tabs keeps running, and Run and `cockpit open` follow the
  new folder. Save is off until the folder differs and (on this computer) was found.
- **Hand-offs by host.** "Type in terminal tab" lists the terminal tabs on the host of the agent
  the command comes from, and says "Only terminal tabs on <host> are listed: the agent runs there,
  and the paths in its command are paths on that host." when the project has others. "New terminal"
  there opens on that agent's host in its folder. See [unified-tabs.md](unified-tabs.md)
  "Hand-offs".
- **"New <kind> in…"** on a tab's menu was already in the app (the agent dialog with that tab's
  harness chosen, or the terminal's Host and Folder dialog, from the tab's host and folder); nothing
  in the UI is called a move of a session.

Built differently from the journey first planned for it, or not built:

- The edit of a project folder on a host over SSH keeps the typed address fields (host, user, port,
  key) with a Folder text field: no completion, Browse or check there, because the edit may name a
  host that is not listed or connected yet. A project keeps the kind of connection it was created
  with, so a project on this computer cannot be given a folder on a host over SSH (or the reverse)
  by an edit; main refuses it. Moving its tabs to a new project there is the way.
- A new project's first tab is always a terminal; an agent is started from it with ⇧⌘T. The earlier
  dialog's choice of kind went with the dialog.
- The folder check of a project that does not exist yet is the host's folder listing (the folder
  can be listed), so it shows no git branch.
- A terminal on the project folder's host that was started before folders were kept has no folder
  on record and is not listed.

What the move and projects-as-names build does differently from this record:

- "Move to project…" in a tab's menu opens a dialog (the menus have no submenus): every other
  project as a radio with nothing chosen, then "New project…" with a name field. A Cockpit mux
  terminal window or an agent window can go to any project: into one whose project folder is on another host it
  becomes that project's window on this host (a tab with its host chip); an agent shown as a split
  in a moved terminal window arrives there as a tab of its own. Main's refusal shows in the dialog with its sentence and,
  for an older daemon, "Reconnect to update"; for a window whose terminal session has ended,
  "Refresh tabs"; for a target whose terminal tabs have all ended, "Choose another project" (the
  dialog stays, that project is then disabled with the reason, and nothing is chosen). The Run
  panel's terminal is refused with its sentence and no follow-up. A window refusal (the first tab of
  its session, the recovered legacy window, an older daemon, the Run panel's terminal, an ended
  session) then disables the item with that sentence until the window's host or topology changes.
  "New project…" creates the project once; it
  is then the chosen target, so a retry never creates a second one.
- When the moved tab was the shown one, its neighbour is shown; it takes the keyboard only if the
  user has not gone elsewhere meanwhile (the All projects area, another panel).
- After a move the target project's tab shows no dot; a success toast says "Moved “<window>” to
  <project>." with "Go to <project>". A drop on a project tab says every outcome the same way, a
  refusal with its follow-up. An "Open a new terminal there" that the other project does not take
  within 10 s (it did not connect) is said in a toast, as is a Go to jump to a tab that is gone.
- Delete and Merge are in Manage projects (rows: Rename…, Merge into…, Delete…), not in a
  project tab menu; there is no project tab menu. A project is renamed by a double-click or F2 on
  its tab, or Rename… in Manage projects: a dialog with the name selected; only the name changes
  (nothing disconnects), and it stays across restarts. Remote (SSH)… takes an optional name when a
  project is added (empty: named after the folder); New project from folder… names it after the folder.
  Delete and Merge offer every other project as a target, whichever host its project folder is on.
  Delete asks for one of three choices with
  none chosen and the safe button focused: move the windows to a project, close them (destructive;
  the consequence is spelled out), or keep them without a project (they are listed under "Windows
  from deleted projects"). Its count is the renderer's ("N agent windows and M terminal windows").
  Closing waits
  until the windows have been counted (a failed count offers Retry). When some
  windows cannot be moved or closed, the dialog stays open, says how many had already moved or
  closed before it stopped (they stay where they went) and how many remain, and lists each with
  main's reason ("Terminal window 2 of 3 (web)" when several are alike); the project is not deleted.
- "New project…" is in the Add project menu (`+`) and in Manage projects; see "What the
  projects-as-names-in-the-UI build does" below for the dialog and for "New project from folder…". A
  project that has a name and no tab yet has no project tab: Manage projects lists it under "No windows
  yet" with Choose folder…, Rename… and Delete…, and it is a move target. Its first window, opened by
  Choose folder… or moved into it, places it on that window's host and folder and gives it a tab; a first
  window that is refused leaves it with its name only. A project with a project folder but no tabs shows
  New terminal, New agent… and New terminal in another folder… (as built: the same three entries as the
  strip's `+` and its menu).
- The orphan notice is a one-line bar under the top bar ("N windows from a deleted project are
  still on their hosts, with no project.", Review… and Dismiss); the list is a dialog from the
  notice and from Manage projects, where an agent window moves to a project and any window is
  forgotten after a confirm (a terminal window can only be forgotten). A Dismiss main could not
  store is said in a toast and the notice comes back. When an agent window's tab memory cannot be
  changed, Forget keeps the row and says so: its session still counts as in use.
- Go to's top-bar button is an icon button after Add project. Rows show the kind icon, name,
  "<kind> · <project> · <host>" (the host only for a project on two or more hosts), "Needs you" and
  "not connected"; projects are listed after the windows. Name-only projects are not listed.

The design changes what the top-level objects mean and keeps the window's overall shape:

- A **project** is a named group of **windows** (the tabs of the terminal panel's strip). It has no
  host and no directory.
- Each window is on one **host** and in one directory, and is a terminal or an agent session
  (Claude or Codex). One project can hold windows on several hosts.
- Hosts are connected once and shared. Switching projects never connects or disconnects anything.
- Changes, Explorer, Workgraph and Content show one **location** (a host and a directory) and say
  which one in their header. The location follows the active window unless the user pins it.
- An **attention inbox** lists every agent session that needs the user, or finished or failed
  while unattended, across all projects and connected hosts.

All names, paths and numbers in this record and its mockups are placeholders.

## Diagram

Where each new element sits in the window, and what it reads.

```mermaid
---
config:
  layout: elk
---
flowchart TB
  subgraph top["Top bar"]
    PT["Project tabs<br/>count, dot, host badge"]
    GO["Go to"]
    AB["Attention button"]
    HB["Hosts button"]
  end
  subgraph strip["Terminal panel"]
    WS["Window strip<br/>icon, name, host chip, mark"]
    BODY["Window body<br/>or offline card"]
  end
  subgraph panels["Side panels"]
    LC["Location chip"]
    PD["Changes, Explorer,<br/>Workgraph, Content"]
  end
  subgraph over["Overlays"]
    INB["Inbox popover<br/>or dock panel"]
    HD["Hosts dialog"]
    NW["New window dialog"]
  end
  SB["Status bar<br/>host chips, total count"]

  PT --> WS
  WS --> BODY
  WS -->|"active window"| LC
  LC --> PD
  AB --> INB
  INB -->|"jump"| WS
  HB --> HD
  WS -->|"+ menu"| NW
  HD -->|"status"| SB
```

## Decision

### Parts

| Part | Where | What it is |
| --- | --- | --- |
| Project tab | top bar, left (existing component) | Name, a needs-you count, an unread dot, a host problem badge |
| Go to | top bar, after the project tabs | Opens the quick switcher for projects and windows |
| Attention button | top bar, right group | Count of windows that need the user; opens the inbox |
| Hosts button | top bar, right group | Opens the Hosts dialog |
| Window strip | terminal panel (existing unified strip) | One tab per window: kind icon, name, host chip, attention mark |
| Host chip | strip tabs, panel headers, inbox rows, status bar, dialogs | A short code naming a host, with its connection state |
| Location chip | header of Changes, Explorer, Workgraph | Host chip, directory, and "following" or "pinned" |
| Offline card | body of a window whose host is down | Reason, what else is affected, Reconnect |
| Inbox | popover under the Attention button, or a dock panel | The list of attention items |
| Hosts dialog | modal | Hosts, their state, what uses them |
| New window dialog | modal | Kind, host, directory |
| First-run screen | full window, once | What the upgrade changed |

### Project tabs and switching

- The project tab row stays where it is, with ⌘1 to ⌘9. A tab shows, in this order: index, name,
  needs-you count (filled, warn tone, only when above zero), unread dot (accent tone: something
  finished or stopped that the user has not seen), and a `! host` badge (removed tone) when a host
  one of its windows uses is offline or failed. A project whose hosts are all still connecting
  shows no badge; the windows themselves say so.
- The connection dot a project tab shows today goes away: a project has no connection. Host state
  is shown on the host chip everywhere a host appears, and in the status bar.
- Selecting a project shows its last active window at once. If a host that project needs is not
  connected, the app starts connecting it in the background and the affected windows show their
  offline card with "Connecting…" until it is ready. Nothing blocks the switch.
- **Go to** (⇧⌘P, or the top-bar button) is a filterable list of windows first, then projects.
  A window row shows kind icon, name, project, host chip and attention mark; a row whose host is
  offline says so and still jumps. ↑ and ↓ move, ↵ opens, Esc closes and returns focus.
- **Create:** the `+` after the tabs opens a menu: "New project…" (a name and, with the Host and
  Folder controls, a folder: the project folder, where the first tab opens) and "New project from
  folder…" (the one-step shortcut on this computer: pick a folder; the project is named after it). As
  built; this record first asked for a name alone, with the first window added afterwards.
- **Rename:** double-click the project tab, or "Rename" in its menu. Enter commits, Esc cancels.
- **Reorder:** drag the tab (existing behaviour).
- **Delete:** the tab menu's "Delete project…". An empty project is deleted after one confirm. A
  project with windows asks what to do with them: "Move the N windows to" another project
  (default), or "Close the N windows" (destructive; lists how many terminals and agent sessions
  end).
- **Merge:** the tab menu's "Merge into…" picks a target project; all windows move to the end of
  the target's strip and the emptied project is deleted. It is "delete, moving the windows" under
  a clearer name, with one confirm that states the count.

### Window strip

- A tab is: kind icon (`>_`, Claude, Codex), name, host chip, attention mark. The host chip is
  shown only when the project's windows are on two or more hosts; a one-host project looks as it
  does today.
- Tabs keep their natural width up to a label cap of about 13 characters. When they do not fit,
  the trailing tabs collapse into an "N more ▾" button at the right of the strip (a menu of the
  same rows). The overflow button carries the strongest attention mark of the tabs inside it, and
  the active tab is never collapsed.
- The strip's `+` button opens a terminal "here" at once (⌘T), and the chevron beside it holds
  "New terminal", "New agent…" (⇧⌘T: the New agent dialog) and "New terminal in another folder…".
  "Here" means the active window's host and folder, so ⌘T needs no dialog on any host. (As built.
  This record first asked for "New Claude here" (⇧⌘T), "New Codex here" (⇧⌘X) and "New window…"
  (⇧⌘O); the per-harness chords and ⇧⌘O are retired, the agent is chosen in the dialog.)
- A tab's menu: Rename, Duplicate in same directory, **Move to project ▸** (the other projects,
  then "New project…"), Pin panels to this window's directory, Close window. Dragging a tab onto a
  project tab is the pointer shortcut for the same move; the menu is the keyboard path.
- Moving a window keeps its session running; only the tab changes project. It lands at the end of
  the target strip and the source project selects its neighbour. A window that cannot move (the
  first tab of its session, the Run panel's terminal, an older daemon) shows "Move to project"
  disabled with the reason.
- Tab order within a project stays a saved order owned by the strip, as today.

### Host chip

- A host has a **label** (what the user calls it), a **short code** of up to three characters
  (suggested from the label, editable, unique), and an **identity hue** assigned in order from
  four non-status accents. This computer is always `loc` in the neutral tone.
- The chip is the short code in a 1px outlined pill, text and border in the host's hue. The code
  carries the identity; the hue only speeds recognition and repeats after four hosts.
- State is drawn on the chip and never by hue alone: connected (solid border), connecting or
  reconnecting (dotted border, warn tone, title "connecting"), offline or failed (dashed border,
  removed tone, a leading `!`, the word "offline" in the accessible name).
- Hover or focus shows a tooltip: label, address, state and how long.

### Panels and the location chip

- Changes, Explorer and Workgraph each show a location chip at the left of their header: host
  chip, directory (middle-truncated), and `⇄ following` or `⊙ pinned`.
- Clicking the chip (or pressing Enter on it) opens a menu: "Follow the active window", "Pin to
  this directory", then the other locations of this project's windows (choosing one pins to it).
- **Following:** the panels show the active window's location. Selecting a window in another
  directory or on another host changes all three panels together; the chip text changes in the
  same frame, and a polite live region announces "Panels now show <directory> on <host>".
- **Pinned:** the panels stay put whatever window is selected. The chip is filled so the state is
  visible, and when the active window is elsewhere the chip's tooltip says so.
- **Not live:** a shown location that is too broad to watch (`/`, a home directory, a directory
  that contains a project folder) is read and shown like any other, but nothing watches it. The
  chip then ends with "not live" in the warning colour, its accessible name ends ", not updated
  live", and its tooltip and the first line of its menu say "Not updated live: this folder is too
  broad to watch. The panels are read again when you come back to it or refresh a panel."
- One location per project, not per panel: the three panels never disagree with each other.
- The Content panel keeps its open tabs when the location changes. A tab whose file is on a host
  other than the current location shows that host's chip beside its name.
- The status bar's left side reads "project · window · host:directory" for the active window.

### Host down (partial state)

- Tabs of windows on an unavailable host stay in place: name struck through, chip in its offline
  form. They remain selectable.
- The body of such a window is the **offline card**: "<host> is offline", one sentence saying
  the session is still running on the host and will reattach (for an agent: that its session will
  resume), the failure reason and when, the other windows of this project waiting on the same
  host, and the actions Reconnect, Open Hosts, plus a pointer to Logs. While the host is
  connecting the card says "Connecting to <host>…" with a spinner and no failure line.
- Panels showing a location on that host show the same reason and a Reconnect button in place of
  data. They never keep showing the last data, and never show another location's. While that host
  is connecting they show "Connecting to <host>…" with the directory, in place of an empty list.
- Windows and panels on other hosts are unaffected and stay interactive.
- The project tab shows `! host`; the status bar shows the host chip in its offline form and
  "host-x not connected".
- On reconnect the card is replaced by the live body with no user action; windows that no longer
  exist on the host show the existing "ended" body with Reopen or Restart.

### Hosts dialog

- Opened by the Hosts button, ⇧⌘H, a host chip in the status bar, or "Open Hosts" on an offline
  card. A modal: host list on the left, detail of the selected host on the right.
- A list row: chip, label, address, state with duration ("Connected · 2h", "Connecting…",
  "Failed · <reason>"), terminal backend, "N projects · M windows", and one primary action that
  fits the state (Disconnect, Connect, Reconnect).
- Detail: address (Edit), host-key state, the shared connection ("1 SSH connection · 4 channels
  in use"), the windows that depend on the host grouped by project, the terminal backend with
  "Switch…", and Remove host.
- "Add host…" asks for label, user, host name or SSH alias, port and optional key file, offers
  "Test connection", and suggests a short code. Adding a host does not connect it.
- Disconnect says what it does before doing it: the host's windows go offline in every project;
  sessions keep running on the host.
- "Switch…" (terminal backend) is the existing confirmation, now listing every project whose
  terminal windows on that host will end.
- Remove host is disabled while any window uses it, and says how many do.
- Editing an address to a different machine is treated as a new identity: the host key is checked
  again and agent consent is asked again for that host.

### New window dialog

Removed. No chord opens one: ⇧⌘O, first recorded for it, is retired. Every create goes through the
one create path, whose Host and Folder controls carry the path field with completion, the tree and
the recent folders ([unified-tabs.md](unified-tabs.md) "Creating a tab", "Choosing a folder"); a
project's first tab comes from the New project dialog or from Choose folder… in Manage projects,
which use the same controls. What follows in this section is the record as first written.

- Three fields, top to bottom: **Kind** (segmented: Terminal, then each agent), **Host** (a
  select of this computer and the listed hosts with their state), **Directory** (an absolute path
  on that host, typed; no tree and no recent folders here).
- The project has no folder yet, so there is no active window to take defaults from: the dialog
  opens on Terminal with the host and directory its opener passes.
- Choosing a host that is not connected connects it on Open. A failure shows the reason in the
  dialog, which stays open.
- For an agent, main checks the approval for that host and directory; the session itself is
  started from the project's own tab, where the existing consent text is shown when the directory
  is not approved **on that host**. The approval covers that host and directory only.
- A directory that does not exist is refused by main with the reason shown in the dialog.

### Attention inbox

**Placement: both, one list.** The default surface is the **Attention button** in the top bar,
which opens a popover. The same list can be opened as a **dock panel** from Panels ▾ or the
popover's "Dock" button, for users who want it always visible. The button is present either way.

**Item anatomy.** One row, two lines:

- line 1: harness icon, a reason word in the role tone (**Approval**, **Question**, **Stopped**,
  **Failed to start**, **Finished**), then the request's or turn's title, truncated;
- line 2: project › window, host chip, and at the right the age ("6m") and, for rows that can be
  dismissed, a Dismiss button.

**Sections and order.**

1. **Needs you**: approvals and questions, longest wait first. These rows cannot be dismissed;
   they leave when the request is answered.
2. **Problems**: sessions that stopped with an error or failed to start, newest first. Dismissable.
3. **Finished**: turns that completed while their window was not being looked at, newest first.
   Dismissable, and cleared automatically when the window is visited.

Within a section, items are not grouped by project; the project is on each row. A "This project
only" toggle filters the list. "Clear finished" empties section 3.

**Actions.** Activating a row jumps: it selects the project and the window and focuses the
request card (or the composer). The popover closes; the dock panel stays. There is **no approve
or deny in the inbox**: a request is answered on its card, where its full content is shown. A
question's choices are not shown in the row either.

**Badge semantics.**

- The Attention button's number is the count of **windows that need the user**, across all
  projects (warn tone). Problems and finished items never raise the number; they show a small
  accent dot on the button when any is unseen.
- A project tab's number is the same count for that project; its dot has the same meaning.
- The status bar reads "N need you (M in this project)" and stays the screen-reader live region
  for the count.
- Opening the inbox marks problems and finished items as seen (the dot clears); it does not
  dismiss them.

**Coverage line.** When a host that has agent windows is not connected, the inbox ends with
"<host> is not connected: its agents are not listed · Connect". It goes by the host, not by a
project: agents of a project that is not open on a connected host are not listed and get no line.

**Empty state.** "Nothing needs you." and, under it, either "All N agent sessions are idle or
working." or, with no agent windows at all, "Agent windows that ask for approval or finish while
you are elsewhere appear here."

**Relation to what exists.**

- Tab marks on the window strip are unchanged and come from the same state, so the inbox and the
  tabs cannot disagree.
- The jump chord (⇧⌘J) keeps going to the next window that needs the user in the active project
  first; when none is left there it goes to the longest-waiting one in another project and says
  so in the status bar.
- The Subagents area inside an agent pane is not driven by the inbox. A request raised by a
  subagent is one item for its window; jumping focuses the request card, which is always in the
  main column. The area never opens by itself.
- The opt-in OS notification is unchanged by this design; extending it to finished and problem
  events and a dock badge was descoped.

### First run after the upgrade

- Shown once, full window, before the workspace. Title "Projects and hosts have changed", with a
  "Nothing was removed" badge.
- A table: each old project, the project it became and its window count, its host (marked
  "shared" where several projects use one), and the directory its panels are pinned to.
- Three short notes: hosts found and that they are now shared; that everything starts out behaving
  as before (panels pinned to the original directory until unpinned); that the previous data is
  untouched, a backup exists, and an older version still opens it.
- Actions: Continue (primary, default focus), Review hosts (opens the Hosts dialog), What changed
  (opens the short guide). The screen is reachable again from the Help menu.
- If the migration fails, nothing is half-applied and this screen is not shown. The app says
  that the upgrade of projects did not complete, with the reason, Show in Logs and Retry, and
  offers to quit so the previous version can be used; the previous data is untouched.

### States

| Surface | Loading | Empty | Error | Offline or partial |
| --- | --- | --- | --- | --- |
| Project tabs | restored from the store before first paint | "New project" prompt in the workspace | store unreadable: existing recovery screen | `! host` badge per affected project |
| Window strip | recorded tabs render at once; live state fills in | "No tabs yet" with New terminal, New agent… and New terminal in another folder… | a window that failed to start shows the existing failed body | tabs struck through with the offline chip |
| Window body | existing spinner or history replay | not applicable | existing ended or failed bodies | offline card |
| Panels | that location's own spinner on a cold load only | existing empty states | reason and Retry | reason and Reconnect; never stale data |
| Hosts dialog | list from the store at once; state live | only "This computer", with an "Add host…" prompt | per-row failure reason | per-row state |
| New window dialog | "Connecting to <host>…" in the tree | "No recent directories on <host>" | reason and Retry in the tree area | host select shows each state |
| Inbox | "Checking N hosts…" under the header on first open | text above | "Could not read agent state on <host>" row with Retry | coverage line |
| Go to | not applicable (local data) | "No project or window matches" | not applicable | offline rows labelled |

### Navigation

- Every top-level surface is reachable from the top bar: projects (tabs, Go to), hosts (button),
  attention (button), panels (existing Panels ▾), preferences (existing).
- Jumps from the inbox and Go to select project and window without activating any other dock
  panel, using the existing reveal-without-activate path.
- Closing any overlay returns focus to where it was, except a jump, which focuses the target.

### Keyboard

| Chord | Action | Status |
| --- | --- | --- |
| ⌘1 … ⌘9 | Select project | existing |
| ⇧⌘[ and ⇧⌘] | Previous and next window | existing |
| ⌘T | New terminal on the active window's host, in its folder | existing; "here" now includes the host |
| ⇧⌘T | New agent… (the New agent dialog; ⌥1 to ⌥4 choose the agent there) | built; replaced the per-harness chords ⇧⌘T (Claude) and ⇧⌘X (Codex) |
| ⇧⌘J | Next window that needs you; continues into other projects | existing, extended (built) |
| ⇧⌘A | Open or close the inbox | built |
| ⇧⌘P | Go to project or window | built |
| ⇧⌘H | Hosts | built |
| ⇧⌘O | New window… | retired: no chord; the one create path replaced it |

The new chords were checked against the chords the app binds today (project and tab shortcuts,
view switches, split and close, the Subagents and broadcast chords, reload and developer tools)
and clash with none. Like the existing ones, they are ignored while a text field outside the
terminal has focus or a dialog is open, and they work from a terminal or agent body.

Inside the inbox: ↑ and ↓ move between rows across sections, ↵ jumps, Delete dismisses a
dismissable row, Esc closes the popover. Inside dialogs: the standard dialog focus trap, Esc to
cancel, ↵ on the primary button.

### Accessibility

- A host chip's accessible name is "host <label>, <state>"; the short code alone is never the
  name. State is carried by text, border style and the `!` mark, not by colour.
- A window tab's accessible name is "<kind> <name>, on <host>, <state>", extending today's name.
- The location chip is a button named "Panels show <directory> on <host>, following the active
  window" or "…, pinned".
- The inbox is a labelled region; sections are headed lists with their count in the heading; a
  row is a single button whose name reads reason, title, project, window, host and age. The count
  is announced by the existing status-bar live region only (one announcer).
- The offline card is a labelled group; its reason is text, not a tooltip.
- All new controls meet the existing focus ring and contrast roles; the four host hues were
  chosen from the palette's accents for contrast on the panel background and are never the only
  signal.

### Data the design needs

- Per host: label, short code, hue index, address, state with since-when and reason, backend,
  and the windows that use it.
- Per window: kind, name, project, host, directory, whether it is live.
- Per project: ordered windows, panel location (following or pinned to a host and directory).
- Per attention item: kind (need, problem, finished), reason word, title, project, window, host,
  since-when, seen.

## Alternatives

**Inbox placement.**

- *Dock panel only.* Always visible and roomy, but it takes a panel slot from users who rarely
  need it, and it is hidden whenever its dock group shows another tab, which defeats "one place
  to look". Kept as the optional second surface.
- *Status-bar item only* (grow today's count into a menu). Cheapest, but the status bar is the
  least-noticed edge of the window and the list would open upward from a corner. The count stays
  there; the list does not.
- *A column in the project strip* (a pinned "Inbox" pseudo-project). Makes attention look like a
  project and breaks ⌘1 to ⌘9 numbering.

**Inline approve in the inbox.** Rejected: an approval is a decision about a specific command or
edit, and the row cannot show it in full. Approving from a truncated line is how the wrong thing
gets approved. The jump is one keystroke.

**Showing the host on a window.**

- *Full host name on every tab.* Unreadable at six windows.
- *Colour only* (a coloured edge per host). Fails without colour vision and with more hosts than
  hues.
- *Group tabs by host with separators.* Fights the user's own tab order and the saved-order rule.
- Chosen: a short text code with a supporting hue, shown only when it carries information.

**Where panels read from.** A managed list of "workspaces" per project, and a fixed primary
directory per project, were both considered; following the active window
with a pin needs no second thing to manage. The chip's menu gives the first, and pinning gives the second, without a second
thing to manage.

**Project switcher.** A left sidebar tree of projects and windows was considered for scale. It
costs permanent width in a window whose minimum size is already tight, and duplicates the strip.
The tab row plus Go to covers many projects without it.

**Hosts as a dock panel or a Preferences page.** A dock panel is too much presence for something
looked at when something is wrong; Preferences is too far away when a host is down. A dialog
reachable from the place the problem shows is the middle.

## Mockups

Committed, placeholder-only, one set for the chosen design. Each file is self-contained.

- [index](../../design/mockups/host-project-model/index.html)
- [01-main-window](../../design/mockups/host-project-model/01-main-window.html): project tabs,
  a strip with windows on three hosts and an overflow, panels following the active window
- [01b-go-to](../../design/mockups/host-project-model/01b-go-to.html): the quick switcher
- [02a-inbox-popover](../../design/mockups/host-project-model/02a-inbox-popover.html): inbox as
  a popover
- [02b-inbox-docked](../../design/mockups/host-project-model/02b-inbox-docked.html): the same
  list as a dock panel
- [03a-hosts](../../design/mockups/host-project-model/03a-hosts.html): Hosts dialog
- [03b-host-down](../../design/mockups/host-project-model/03b-host-down.html): one host offline
  in a three-host project
- [04-add-window](../../design/mockups/host-project-model/04-add-window.html): New window dialog
  with consent, and the tab menu's Move to project
- [05-migration](../../design/mockups/host-project-model/05-migration.html): first run after the
  upgrade

The mockups are static. They show each state as a separate file; transitions are described under
[Flow](#flow). The strip's overflow count is fixed text in the mockup and does not recompute when
the browser is narrowed. Losing variants explored during the session were not committed.

## Design Language Usage

Used as is: the Solarized colour roles and status tones, the Button and Badge variants, the
project tab and unified strip tab shapes, the tab attention marks (filled `!` badge, hollow ring),
the dock panel header, the Menu, Select and dialog treatments, the status bar, and from the
Subagents area the status row and the type chip.

New elements, folded into [ui-design-language.md](ui-design-language.md) in the same change as
proposed extensions:

- **Host chip**, with four host identity hues (the palette's violet, cyan, magenta and orange,
  which no status role uses).
- **Location chip.**
- **Inbox row** (a variant of the status row with a reason word and a second line of origin).
- **Count and unread marks** on top-bar buttons and project tabs (the tab strip's badge and a
  small accent dot).
- **Offline card.**

## Flow

How a window's body and the panels react to host state and selection.

```mermaid
stateDiagram-v2
  [*] --> Live
  Live --> Offline: host drops or is disconnected
  Offline --> Connecting: Reconnect, or project selected
  Connecting --> Live: host connected, session found
  Connecting --> Offline: connect fails
  Connecting --> Ended: host connected, session gone
  Live --> Ended: shell exits or harness stops
  Ended --> Live: Reopen or Restart
  Ended --> [*]: Close window
  Live --> [*]: Close window
```

| State | Mockup | Trigger in | What changes | What persists |
| --- | --- | --- | --- | --- |
| Live | 01-main-window | host connected and the session is listed | body shows the terminal or agent pane; chip solid | tab position, name, scrollback or transcript |
| Offline | 03b-host-down | host status leaves connected | body becomes the offline card; tab struck through; panels on that host show the reason; project tab gains `! host` | tab, selection, panel location, drafts in the composer |
| Connecting | 03a-hosts (row state) | Reconnect, or selecting a project that needs the host | card shows "Connecting…"; chip dotted | as Offline |
| Ended | existing ended body | the host answers that the session is gone | existing Reopen or Restart body | tab and name |

Other transitions:

- **Select a window in another location (following).** Trigger: tab click, ⇧⌘[ or ], Go to, a
  jump. The strip's active tab, the body and all three panels' location change in one frame; each
  panel shows that location's current data, or its own spinner if it was never loaded. No fade:
  content replaces content. Pinned panels do not change.
- **Switch project.** Trigger: project tab, ⌘n, Go to, a jump. The strip, body, layout and panel
  location become the target project's in one frame. No connection changes for connected hosts.
- **Open the inbox.** The popover appears anchored under the button with focus on the first row;
  unseen dots clear. Esc or a jump closes it.
- **Jump.** Project and window are selected, the body's request card receives focus and is
  scrolled into view; the status bar announces "Went to <window> in <project>".
- **Move a window.** The tab leaves the source strip and the source selects its neighbour; the
  target project's tab briefly shows the unread dot; the user stays in the source project.
- **Pin and unpin.** The chip's mode text and fill change; unpinning makes the panels jump to the
  active window's location at once.

### Journeys

No project user-journey document exists. Following the Subagents area record, the journeys this
design serves are recorded here. The steps were written before the build and the captures are the
mockup files named in each step; no journey has been walked end to end in the launched app as
written, and two were walked in part in the agent-driven live runs (see "Gaps" after the
journeys).

**Work on several projects on one host without reconnecting.** A user with five projects, four on
one host, starts the app.

1. Top bar, project tabs ([01-main-window](../../design/mockups/host-project-model/01-main-window.html)):
   the last project is shown; the status bar shows each host's chip and state.
2. Press ⌘2: the second project's strip and panels appear at once. The host chip in the status
   bar does not change state. Carried: nothing but the selection.
3. Success is visible as the absence of a connecting state: the terminal accepts input
   immediately and the panels show current data with no spinner.

**See everything that needs me, and answer it.** Agents are working in three projects on two hosts.

1. The Attention button shows 3; two project tabs show counts.
2. Press ⇧⌘A ([02a-inbox-popover](../../design/mockups/host-project-model/02a-inbox-popover.html)):
   "Needs you" lists three rows, longest wait first, each with project, window and host.
3. Press ↵ on the first row: the app selects that project and window and focuses the approval
   card. Carried: the item's window.
4. Choose "Allow once" on the card. The row is gone from the inbox, the tab mark clears and the
   count reads 2.
5. Press ⇧⌘J to go to the next one, which is in another project; the status bar says where it
   went.

**One piece of work across two hosts.** The user is in a project on host-a and needs an agent in
a repository on host-b.

1. Open the New agent dialog (⇧⌘T; the mockup
   [04-add-window](../../design/mockups/host-project-model/04-add-window.html) shows the earlier
   New window dialog): Claude, host host-b, pick the directory in the tree.
2. The dialog shows that Claude has not run in that directory on host-b; choose "Approve and
   start".
3. The new tab appears at the end of the strip with the host-b chip; now that the project spans
   two hosts, every tab shows its chip.
4. The panels (following) show the host-b directory; the location chip says so. Selecting a
   host-a tab brings the host-a directory back.
5. To keep the diff of host-a in view while watching the host-b agent, open the location chip and
   choose "Pin to this directory" while on the host-a window.

**A host goes down while I work.** A project has windows on three hosts and one host drops.

1. The affected tabs are struck through with the offline chip
   ([03b-host-down](../../design/mockups/host-project-model/03b-host-down.html)); the project tab
   shows `! host`; the inbox shows the coverage line.
2. Windows on the other two hosts keep working; the user continues there.
3. Selecting an affected tab shows the offline card with the reason; press "Reconnect host-c".
4. The card shows "Connecting…", then the terminal reattaches with its content, and the agent
   window resumes its session in the same tab. Success: no tab moved, nothing was re-created by
   hand.

**Reorganise.** A window started in the wrong project.

1. Open the tab's menu and choose Move to project ▸, then the target
   ([04-add-window](../../design/mockups/host-project-model/04-add-window.html), second frame).
2. The tab leaves this strip; the session keeps running. The target project's tab shows a dot.
3. Press that project's number: the window is the last tab there, with its content intact.

**First start after the upgrade.**

1. The first-run screen ([05-migration](../../design/mockups/host-project-model/05-migration.html))
   lists each project, its host and its pinned directory.
2. Press Continue: the workspace opens on the last active project, looking as before, with
   location chips in the panel headers reading "pinned".
3. Success: every project is present in the same order with the same windows; switching between
   two projects on one host no longer shows a connecting state.

**Gaps against the requested outcome.** Every journey's steps are built except the first-run
screen (journey 1, step 1: an existing profile opens with its projects pinned as before, and no
screen says so). In journey 4 the panels' reason and Reconnect cover whichever host the
shown location is on. None was walked end to end as written. "One piece of work across two
hosts" and "A host goes down while I work" were walked in part in the launched app against real
hosts, in agent-driven live runs (server-side link drops only; TEST_PLAN.md "Cross-Host
Scenarios"); what each journey was verified with is in [docs/TEST_PLAN.md](../TEST_PLAN.md)
("Host and Project Model Scenarios" and the known verification gaps).

## State Ownership

| State | Class | Survives navigation | Survives restart |
| --- | --- | --- | --- |
| Hosts and their labels, codes, hue, backend | shared, persisted in main | yes | yes |
| Host connection state | shared, main-owned, live | yes | no (reconnects on demand) |
| Projects, their order, windows and window order | shared, persisted in main | yes | yes |
| Active project and active window | shared; one navigation store | yes | yes |
| Panel location and mode per project | shared, persisted with the project | yes | yes |
| Data shown in panels | derived per location | kept while the location is live | no |
| Attention needs | derived from agent state | yes | re-derived on connect |
| Problems and finished items, seen flags | shared, main-owned, in memory | yes | no |
| Inbox open, filter, selected row | surface-local | no | no (dock placement is in the layout) |
| Hosts dialog selection, New window dialog fields | surface-local | no | no |
| Go to query | surface-local | no | no |
| Recent directories per host | shared, persisted | yes | yes |
| First-run screen shown | shared, persisted | yes | yes |

## Responsive Behavior

The window is resizable down to its existing minimum size; the layout is responsive, with these
transition points. The first is demonstrated in the mockups with a media query.

- **Window narrower than about 1100px.** The top bar's Go to button is hidden (the chord and the
  project tabs remain). The tab label cap drops from about 13 to about 9 characters, so more tabs
  move into the overflow sooner. Host codes are never shortened: with several hosts whose codes
  share a first letter, a one-letter form would leave only the hue to tell them apart.
- **Strip narrower than its tabs.** Trailing tabs collapse into "N more ▾" (not horizontal
  scrolling); the active tab and any tab needing the user collapse last.
- **Panel header narrower than about 220px.** The location chip keeps the host chip and the mode
  glyph and truncates the directory from the middle; below about 140px it drops the directory.
- **Inbox.** The popover has a fixed width and a maximum height of most of the window, scrolling
  inside. As a dock panel narrower than about 260px a row drops the age first, then wraps the
  origin line under the title; the Dismiss button stays.
- **Hosts dialog.** At the minimum window width the detail side moves under the list (one
  column); the table drops the "Terminals" column first.
- **New window dialog.** Fixed width up to the window width less a margin; the tree area takes
  the remaining height and scrolls.
- **First-run screen.** The table scrolls inside the card; the actions stay visible.

## Decisions

The design-level choices, each as built (the first-run screen is not built, so 6 is open):

1. Inbox placement: a popover by default plus an optional dock panel, which the All projects area
   holds ([ui-global-area.md](ui-global-area.md)).
2. No approve in the inbox: approvals are answered where the full request is shown.
3. ⇧⌘J continues into other projects once the active project has no window that needs the user.
4. The host chip is shown on window tabs only once a project spans two hosts.
5. New projects follow the active window; a project an existing profile had starts pinned to its
   directory, or following when "Follow terminal cwd" was on.
6. Open: the first-run screen is not built, and the migration is automatic and additive.
7. The chords ⇧⌘A, ⇧⌘P and ⇧⌘H are bound; ⇧⌘O was bound and is retired (one create path).

## References

- Project tabs today: [src/renderer/shell/ProjectTabs.tsx](../../src/renderer/shell/ProjectTabs.tsx)
- Window strip today: [src/renderer/workspace/UnifiedTabStrip.tsx](../../src/renderer/workspace/UnifiedTabStrip.tsx),
  [src/renderer/workspace/workspaceTabsStore.ts](../../src/renderer/workspace/workspaceTabsStore.ts)
- Attention state, marks and jump today: [src/shared/agent/attention.ts](../../src/shared/agent/attention.ts),
  [src/renderer/agent/attentionStore.ts](../../src/renderer/agent/attentionStore.ts),
  [src/renderer/workspace/attentionJump.ts](../../src/renderer/workspace/attentionJump.ts)
- Shortcuts today: [src/renderer/workspace/tabShortcuts.ts](../../src/renderer/workspace/tabShortcuts.ts)
- Status bar count: [src/renderer/shell/StatusRegion.tsx](../../src/renderer/shell/StatusRegion.tsx)
- The inbox as built: [electron/main/agent/attentionLedger.ts](../../electron/main/agent/attentionLedger.ts),
  [src/renderer/agent/inboxStore.ts](../../src/renderer/agent/inboxStore.ts),
  [src/renderer/attention/InboxList.tsx](../../src/renderer/attention/InboxList.tsx),
  [src/renderer/attention/AttentionButton.tsx](../../src/renderer/attention/AttentionButton.tsx)
- Colour roles: [src/renderer/styles.css](../../src/renderer/styles.css)

## Linked Documents

- [docs/DESIGN.md](../DESIGN.md) — master design document.
- [docs/ARCHITECTURE.md](../ARCHITECTURE.md) — hosts, panels by location, windows on other hosts, moving windows, the attention inbox and explicit addressing as built.
- [docs/design/ui-design-language.md](ui-design-language.md) — the design-language record this design extends.
- [docs/design/unified-tabs.md](unified-tabs.md) — tab strip, tab bodies, attention and shortcuts as built.
- [docs/design/ui-subagents-area.md](ui-subagents-area.md) — the in-pane Subagents area the inbox relates to.
