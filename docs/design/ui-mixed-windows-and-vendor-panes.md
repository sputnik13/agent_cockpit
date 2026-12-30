<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=design_breakout -->

# Mixed Windows And Vendor Terminal UI Panes

## Summary

**Status: proposed, not implemented.** This is a UI design record. No code implements it and nothing in
it was run against a vendor program. What a live check of the built app found about the parts it relies
on, and the code changes those findings make necessary, are in
[Observed In The Built App](#observed-in-the-built-app); what is still not verified is in
[Assumptions And Unverified Behavior](#assumptions-and-unverified-behavior).

**Owner decisions of 2026-12-29: what this record delivers now.** Three decisions narrowed it (verbatim):

- "make the TUI support behave identically to the native harness as far as how it's created first, allowing agent
  panes to split requires some UX design for how to create splits, I don't want to tackle that right now";
- "then don't change it I didn't know you added this, keep "Open in terminal"" (said of this record's View field);
- "remote support is necessary".

So, surface by surface (each section below is labelled the same way):

| Surface | In the current delivery |
| --- | --- |
| 1. Window model in the strip | **Deferred** (mixed windows: a tab as a window, the roster, panes of every kind in one window), except the terminal UI pane's bar and its close rule, which apply to a terminal UI tab |
| 2. Creating | **Applies in part.** A vendor session is created as a native one is, through the dialog's existing "Open in terminal" button, as a tab of its own, on this computer and on a remote host. The **View** field and the removal of "Open in terminal" are **rejected by the owner**. The **Open in** field and the **Beside this pane** group are **deferred** |
| 3. Resuming | Applies (the list, the ended card, its states and refusals) |
| 4. Native Grok pane | Applies, once the native Grok harness exists |
| 5. Approvals | Applies |
| 6. Accepted differences | Applies |
| 7. Edge states | Applies, except the rows for mixed windows and for placing a native pane beside another, which are deferred |
| Keyboard | The pane keys from inside a native pane are deferred with mixed windows; the rest applies |

The deferred and rejected content is kept below, clearly labelled, for the design work splits will need. The
mechanism (what main checks and stores) is the vendor CLI proposal's, which on this record's surfaces follows these
labels.

The cockpit is about to gain two things for a new agent vendor (first: Grok Build, the `grok` program):

- **a vendor terminal UI pane**: the vendor's own terminal program in an ordinary mux terminal pane, with
  the cockpit remembering the exact session and resuming exactly it after the terminal service (the mux
  daemon) restarts;
- **a native Grok pane**: the cockpit's own agent pane over the vendor's protocol.

The owner's requirement is that a native agent pane and a vendor terminal UI pane are "treated
effectively the same from a window management standpoint", and that one mux window may hold terminal
panes, native agent panes and vendor terminal UI panes together. Today a native agent placed in a split
has a tab of its own while the terminal panes beside it share the window's tab (see
[unified-tabs.md](unified-tabs.md) "Agent panes in the mux topology"), and the only way to open an agent
beside a pane is a list of chevron entries that is hidden until the app has created one agent pane on
its connection to the terminal service, so a fresh project does not show it.

This record decides seven surfaces:

1. **Window model in the strip** (deferred). A tab is a window. Its panes are shown as a small roster in the tab, and
   the tab carries the most urgent state of any pane.
2. **Creating.** Current delivery: the New agent dialog's existing "Open in terminal" button creates a
   vendor terminal UI session, as a tab of its own, on any host. As first drawn (View field rejected by the
   owner; Open in and the beside group deferred): a **View** field (native pane, or the vendor's terminal
   UI) and an **Open in** field (a new tab, or beside the active pane), opening beside the active pane
   offered from the start, in a fresh project too, and from every pane kind.
3. **Resuming.** One earlier-sessions list for both views, and one "This session ended" card for both
   kinds, naming the session it will resume. The cockpit never resumes "the latest".
4. **Native Grok pane.** Background shell tasks and subagents live in the existing Subagents area (titled
   "Background work"), each row with its own Stop; a turn Grok starts by itself is marked as such.
5. **Approvals.** The permission control says who decides. "Ask" is shown only where the cockpit has
   verified that the vendor asks.
6. **Accepted differences.** The pane's kind chip ("TUI") opens "About this pane", the one place that
   lists what the cockpit does not do in a vendor terminal UI pane.
7. **Edge states.** After a terminal service restart the layout is back and each pane says what happened
   to it (the one line that offers to resume every recorded session is deferred with mixed windows).

Words used here: a **window** is a mux window (one tab); a **pane** is one cell of its split; a
**terminal pane** runs a shell; a **native pane** is the cockpit's agent pane; a **terminal UI pane** is a
terminal pane that runs a vendor's own program with a recorded session. "Terminal service" is the
user-facing name of the mux daemon in the texts below.

## Diagram

The life of one agent-like pane. It is the same for a native pane and a terminal UI pane; the notes under
it say where the two differ.

```mermaid
stateDiagram-v2
  [*] --> Asking: opened in a folder not approved
  [*] --> Waiting: opened on a host that is down
  [*] --> Starting: opened in an approved folder
  Waiting --> Asking: host connected, folder checked
  Asking --> Starting: Start
  Asking --> [*]: Cancel
  Starting --> Running: program up, session id recorded
  Starting --> NotStarted: program missing, not signed in, refused
  NotStarted --> Starting: Try again
  Running --> Ended: session or program ended
  Running --> Ended: terminal service restarted
  Running --> Offline: host lost
  Offline --> Running: host back, reattached
  Ended --> Resuming: Resume session
  Resuming --> Running: the recorded session is up
  Resuming --> Ended: refused, with the reason
  Ended --> Starting: Start a new session here
  Running --> [*]: Close pane
  Ended --> [*]: Close pane
```

- **Running.** A native pane reports more inside this state (working, needs you, idle, idle with
  background work). A terminal UI pane reports nothing: the cockpit knows only that its program runs.
- **Ended after a terminal service restart.** A native pane's session runs outside the terminal service,
  so it normally stays Running and is attached again. A terminal UI pane's program dies with the service,
  so it is Ended with its last screen kept behind the card.
- **Offline.** A native pane's session keeps running on its host. A terminal UI pane on a host that is
  down is in the same card; what it does when the host is back follows the terminal it is.

## Decision

### 1. Window model in the strip

> **Deferred, not part of the current delivery** (owner, 2026-12-29: splits need their own UX design). Kept
> as drawn for that work. What applies now: a terminal UI session is a tab of its own (one window, one
> terminal UI pane), named as today's harness terminal tabs are ("Grok (terminal)", "Grok · <title>"), with
> the **terminal UI pane bar** below and the **Closing** rule for a terminal UI pane (always asks). The
> roster, the kind chip in a tab, the aggregated state mark, the window menus listing panes, the contract
> table's "beside" row and the Move row's mixed-window case are deferred.

**A tab is a window.** One tab per mux window, whatever its panes are. An agent or a terminal UI that is
alone in its window looks exactly as a tab does today. A placed native agent no longer has a second tab:
it is a pane of its window's tab.

**Tab anatomy**, left to right:

| Part | Content |
| --- | --- |
| Roster | One 12px glyph per pane, in layout order, at most three, then "+n". Shown only when the window has more than one pane. The active pane's glyph is full strength, the others dimmed. Glyphs: terminal; the harness mark (native pane); the harness mark inside a terminal frame (terminal UI pane). With one pane the tab shows that pane's glyph alone, as today. |
| Name | The window's name: the user's own (Rename window), else the title of its first native or terminal UI pane (a native pane's session title, else the harness label; a terminal UI pane's harness label), else "shell". |
| Kind chip | "TUI", only when the window's single pane or its named pane is a terminal UI pane. |
| Folder hint | Unchanged rule: shown only between tabs on one host that otherwise read alike. |
| Host chip | Unchanged: the host's short name, struck through while that host is down. |
| State mark | The most urgent state of any pane in the window, in this order: needs you ("!"), running (ring), idle with background work (dashed, still ring), ended (small square). A terminal UI pane contributes only "ended". A terminal pane contributes none. |

The accessible name of a tab spells the roster and the state out: "Window with 3 panes: terminal, Claude,
Grok terminal UI. api refactor, needs you".

**Telling the kinds apart** never depends on colour: the terminal UI glyph has a frame the native glyph
does not, the chip is a word, and the pane bar repeats both.

**Pane bar.** Every native pane and terminal UI pane has a one-row bar at the top of its pane. A terminal
pane keeps its small floating label ("1 · zsh").

| Kind | Bar content, left to right |
| --- | --- |
| Native pane | harness mark, session title, folder, state word ("Working", "Needs you", "Idle · 3 in the background", "Ended"), Background work button with count, permission chip, pane menu. This is today's session header. |
| Terminal UI pane | framed harness mark, harness label, **TUI** chip (a button, see [surface 6](#6-accepted-differences-of-a-terminal-ui-pane)), session id (first four and last four characters; the tooltip has all of it; a click copies it), "Approvals: Grok's own" chip, state word only when not running ("Ended", "Resuming", "Not started", "Waiting for host-a"), pane menu. |

The active pane has the accent line along its top edge and its name in bold. The active window is the
selected tab. The status bar names the active pane in words ("pane 2 of 3 · Claude "api refactor"").

**Menus.** A tab's menu holds window verbs: Rename window (F2), Move left, Move right, Move to project…,
New window like this in…, then a list "Panes in this window" (each pane with its state; choosing one
selects it), then the active pane's own actions (Resume session, About this pane, Copy session id, Close
pane), then Close window… (Delete). A pane's menu is the same list for every kind: Split right, Split
down, New agent beside this pane…, Zoom pane, Copy session id, Rename session…, About this pane, Close
pane…. An item a kind cannot do stays in the list, disabled, with the reason under it (for a terminal UI
pane, Rename session… reads "Grok names its own sessions; rename the window instead.").

**Closing.** Close pane acts at once on an idle terminal pane, asks when a native pane is busy, waiting or
has background work, and always asks for a terminal UI pane (the cockpit cannot see whether a turn runs
there). Close window names every pane and what closing does to it ("shell: a running program is ended",
"api refactor: waiting for your answer; the session ends", "Grok terminal UI: the cockpit cannot tell
whether a turn is running there; session 3f9c…a21b can be resumed later").

**What "the same window management" means**, as a contract. Each row holds for all three kinds unless a
cell says otherwise.

| Verb or fact | Terminal pane | Native pane | Terminal UI pane |
| --- | --- | --- | --- |
| Open as a new window (tab) | yes | yes | yes |
| Open beside the active pane | yes | on this computer; on another host it opens as its own tab and says so | yes, on any host that can run it |
| Select, zoom, resize the split | yes | yes | yes |
| Close pane | at once | asks when busy, waiting or with background work | always asks |
| Close window, Move left or right, Rename window | yes | yes | yes |
| Move to project | yes | yes, once the placed agent moves with its window (today it is left "not attached": see [Observed In The Built App](#observed-in-the-built-app)) | yes |
| Name shown for the pane | "shell" | session title, else the harness | the harness; the vendor's own title is inside its UI |
| Host chip, struck through when the host is down, waits for its host | yes | yes | yes |
| After the terminal service restarts | last screen, read only | pane back in place; live if its session still runs | last screen, read only, with Resume of the recorded session |
| State mark on the tab | none | needs you, running, background work, ended | ended only |
| Target of "Type in terminal tab" | yes | no (as today) | no: a command typed there would be read as a prompt |

### 2. Creating

**Current delivery (owner decisions of 2026-12-29).** A terminal UI session is created exactly as a native
session is: the same entries (chevron "New agent…", primary+Shift+T, the empty strip's "New agent…"), the
same New agent dialog with its Agent row (Grok fifth, Alt+5), Host, Folder and check, earlier-sessions list
and folder approval, and the dialog's existing **Open in terminal** button, unchanged for Claude, Codex and
Pi. For Grok, until the cockpit's native Grok pane exists, **Start** is disabled with "Grok has no native
pane in the cockpit yet: use Open in terminal", ↵ runs Open in terminal, and Model, Approval and Effort are
replaced by one line: "Model, approvals and effort are set inside Grok's terminal UI. The cockpit passes the
folder and the session to continue, nothing else." Once the native pane exists, Start opens it and Open in
terminal the terminal UI, as for the others. Open in terminal works on a remote host too (a remote project
folder, or another host chosen in the dialog); for a host that is down it opens a tab that waits for that host
and then opens the terminal there (unified-tabs.md "A tab that waits for its host"). The tab opens on its own, never beside a pane. Remembered: only the
agent used last, as today (for Grok also after Open in terminal). The point-by-point list is the vendor CLI
proposal's "Creating a vendor session".

What follows in this section is the design as first drawn. The **Beside this pane** group, "Again" and the
**Open in** field are **deferred** (they create splits). The **View** field, and removing "Open in terminal"
for it, are **rejected by the owner** ("keep "Open in terminal""). The folder approval text and the
"Another host" facts still apply where they do not depend on those.

**Chevron menu** (deferred). The entries of today stay (New terminal, New agent…, New terminal in another folder…).
The per-harness "New *harness* session beside this pane" entries are replaced by a group **Beside this
pane** with three entries:

- **Terminal** (primary+D);
- **Again**: the agent and view started last, by name (for example "Grok terminal UI"). It opens the pane
  at once; a folder not approved yet is asked for in the pane, as a native pending pane does today;
- **Agent…**: opens the New agent dialog with Open in set to "Beside the active pane".

**The group is there from the start.** It is shown whenever a window is shown, in a project that has
never started an agent as well, and whatever the active pane's kind is: beside a terminal pane, beside a
native pane in a split, and beside a native pane that is alone in its window (which then becomes a
window of two panes). Nothing in it waits for a first agent. This is a required change: today the
"beside this pane" entries are hidden until the app has created one agent pane on its connection, and
they need a terminal tab to be active (see [Observed In The Built App](#observed-in-the-built-app)).

What the group does before the first agent exists: exactly what it does afterwards. If the terminal
service turns out unable to place a native pane at that moment, the agent opens as its own tab and a
toast says so ([surface 7](#7-edge-states)); when the app already knows the service cannot, "Agent…" and
a native "Again" are disabled with that reason. An entry is never absent without a reason on screen.

**New agent dialog** (as first drawn; the View field rejected, Open in deferred). The fields, in order:

1. **Agent**: the radio row of today, with Grok as the fifth (Alt+5). An agent whose program is not on
   the chosen host is listed, disabled, with the reason ("grok was not found on host-a").
2. **View** (new): two options, each with one line of consequences.
   - *Native pane*: "The cockpit's own pane: transcript, running work with Stop, state marks on the tab."
   - *Grok's terminal UI*: "Grok's own program in a terminal pane. You answer it inside the pane; the
     cockpit shows no approval cards and no state marks."
   An agent with one view shows the field with that one option and a line saying why the other is absent.
3. **Open in** (new): "A new tab" or "Beside the active pane", the second naming the pane (""shell" in
   `<work>`"). It is disabled with the reason when it cannot apply (no window is shown; another host than
   the active pane's; a native pane on a host where it cannot share a window).
4. **Host** and **Folder**: unchanged.
5. **Session**: the earlier-sessions list ([surface 3](#3-resuming)), identical for both views.
6. **Model, Approval, Effort**: for the native view, the pickers of today, with the approval statement of
   [surface 5](#5-approvals). For the terminal UI view the three are replaced by one sentence: "Model,
   approvals and effort are set inside Grok's terminal UI. The cockpit passes the folder and the session
   to continue, nothing else, and records the session id so this pane can resume exactly it."

The footer has Cancel and Start. The separate "Open in terminal" button of today is removed: the View
field replaces it for every agent that has a terminal view.

**Folder approval text for a terminal UI** (in the dialog, or in the pending pane for "Again"):

> Start Grok in `<work>`? Grok runs with your account's full access and no sandbox. It follows your own
> Grok settings, hooks and MCP servers on this computer. It may run commands and edit files without
> asking. In the terminal UI, anything Grok asks is asked inside the pane. The cockpit shows no approval
> card and cannot tell when Grok is waiting for you. What Grok reads here may be sent to its provider.
> The cockpit does not mark this folder as trusted for Grok.

**Remembered** (as first drawn; with the View field rejected, only the agent used last is remembered, as
today): the agent used last (as today) and, per agent, the view used last. Nothing else.

**Another host** (the "beside" half deferred; Open in terminal on a connected remote host is in the
current delivery). With a connected host chosen, a native pane cannot share a window there today, so
"Beside the active pane" is disabled for the native view with: "On host-a a native pane opens as its own
tab: sharing a window with terminal panes is available on this computer only. Grok's terminal UI can open
beside the active pane on host-a." With a host that is down, the folder reads "Checked when the tab
opens" and the tab or pane opens and waits, as every tab does (see [unified-tabs.md](unified-tabs.md) "A
tab that waits for its host").

### 3. Resuming

**One earlier-sessions list.** The Session field is the same control for both views: a "New session" row
that is always present, then the sessions of the chosen folder, newest first. Each row has the title, a
"cockpit" badge when the cockpit started it, the session id (first four and last four characters, all of
it in the tooltip), the branch when known, and the time. A filter field ("Filter by title or id") appears
when the list has more than eight rows. Only the sentence under the list differs by view: "Resumes
session 3f9c…a21b in a native pane. Its conversation is shown again." or "Resumes session 3f9c…a21b
inside Grok's terminal UI. Grok shows the conversation its own way." (With the View field rejected the
sentence follows the button: Start resumes in a native pane, Open in terminal in the terminal UI.)

A session that is in use is a row that cannot be chosen, with where it is: "open in a native pane" or
"open as terminal UI" with a **Show** button (selects that window and pane), or "open in project
"proj-cd34"". A session that was active a moment ago and that no tab holds can be chosen, with the
existing warning ("This session was active a moment ago. If it is still open in a terminal, both would
write to the same conversation."): a program the user started by hand is invisible to the cockpit, so the
row warns and does not refuse. Archive and Delete are not offered for Grok in either view; the list says
so in one line, not as disabled buttons on every row.

**Data states of the list.** "New session" is there in every state, so Start always works.

| State | What is shown | Way out |
| --- | --- | --- |
| Loading | "Looking for earlier sessions…", with where it is asked ("Asked on this computer. Start does not wait for the list.") | none needed |
| Empty | "No earlier Grok sessions in this directory." and "Sessions are listed by the folder they ran in. Choose another folder above to see its sessions." | the Folder field |
| Filtered-empty | "No session matches "9e14"." and "12 sessions are in this directory." | **Clear the filter** |
| Error | "Earlier sessions could not be read on host-a." with the reason ("grok did not answer within 10 seconds.") and "A new session can still be started." | **Try again**, **Show in Logs** |
| Populated | the rows above | choose a row |
| Folder not approved | "Earlier Grok sessions are listed once this directory is approved for Grok." | the approval text below; Start records it |
| Host not connected | "host-b is not connected, so its earlier sessions cannot be read." and "The tab opens and waits for host-b. To continue an earlier session, connect host-b first." | **Connect host-b** |

An error is never shown as an empty list.

**One ended card.** A native pane whose session ended and a terminal UI pane whose program is gone show
the same card, centred in the pane, with the words and button order the native ended pane has today:

- heading "This Grok session ended";
- one sentence saying why (native: "Its process is gone. Grok can continue the conversation here.";
  terminal UI after a restart: "The terminal service restarted, so Grok is no longer running in this
  pane. The screen behind is the last one received. Grok can continue the conversation here.");
- the facts that make "exactly this session" checkable: **Session** (the id, with Copy), **Folder**,
  **Last active**;
- **Resume session** (primary), **Start a new session here**, **Close pane**.

In a terminal UI pane the last screen stays behind the card, dimmed and read only.

Other states of the same card:

| State | Card |
| --- | --- |
| Resuming | "Resuming session 3f9c…a21b. Starting Grok in `<work>`. The pane takes the keyboard when Grok is up." Resume disabled, **Cancel**. |
| No conversation seen | "The app saw no conversation in it, so Grok may find nothing to resume. A new session can start here instead." Start a new session here (primary), **Try to resume**, Close pane. |
| Session id not recorded | "The cockpit did not record which session ran in this pane, so it will not guess. Pick it from the earlier sessions of `<work>`, or start a new one." **Choose a session…** (primary), Start a new session here, Close pane. |

"Choose a session…" opens the same earlier-sessions list, fixed to this agent, view and folder; the
chosen session starts in this pane. The cockpit never resumes "the latest", "the most recent" or a
session it guessed.

**Refusals.** When Resume was pressed and nothing was started, the reason is an alert inside the card with
the one action that helps; the card stays so Resume can be tried again.

| Reason | Text | Action |
| --- | --- | --- |
| Held by a tab of this project | "This session is open in the tab "fix flaky test" of this project. One process writes a session." | **Show that tab** |
| Held in another project | "This conversation is open in a tab of another project ("proj-cd34"). Use that tab, or close it there and resume again." | Resume session |
| Holders could not be read | "The cockpit could not check which sessions are open on host-a, so it started nothing. Reconnect host-a, then resume." | **Reconnect host-a** |
| Program missing | "grok was not found on host-a. Install it there, then resume. The cockpit does not install it." | **Open a terminal on host-a** |
| Folder approval removed | "`<work>` is no longer approved for Grok. Resume needs the approval again." | **Approve and resume** |
| Session gone | "Grok no longer has session 3f9c…a21b: it answered that the session does not exist. It may have been deleted outside the app." | Start a new session here, Choose a session… |

**The session id in a terminal UI pane's bar.**

| State | Bar reads | Meaning |
| --- | --- | --- |
| Recorded | "3f9c…a21b" | the session Resume will start. This is the state from the first moment when the cockpit can choose the id of a new session itself. |
| Finding | "finding the session id…" | only where a new session's id cannot be chosen and has to be found after the start; Resume becomes possible once it is recorded |
| Not recorded | "session id not recorded · Choose…" | none, or more than one, new session appeared; the cockpit does not guess |
| Resumed | "3f9c…a21b" and a "resumed" chip | after Resume; the chip goes when the pane next takes input |

### 4. Native Grok pane

Everything not named here is the agent pane as the other harnesses have it.

**Background work.** Grok's background shell tasks and subagents outlive the turn that started them. They
are rows of the existing Subagents area ([ui-subagents-area.md](ui-subagents-area.md)), which is titled
**Background work** for a harness that also reports shell tasks. The header button reads "Background
work" with the count.

- Sections Active and Finished, as today. Each row: name, state word with elapsed time and latest step
  ("running · 1m 12s · reading a file"), and a type chip: "subagent" (solid) or "shell task" (dashed, the
  existing mark for "background").
- **Stop** is on each active row. After a click the row reads "Stopping…" ("stop asked; waiting for Grok
  to report the end"); the row changes state only when Grok reports the end. A refusal is an alert on the
  row.
- **Stop all** is in the area's header ("3 running · 1 done · Stop all"). It asks once, in place of the
  header: "Stop the running turn, 2 subagents and 1 shell task? What they have already changed stays.
  This cannot be undone." with Stop all and Cancel.
- A line under the list states the rule: "Interrupt stops the turn only. Background work keeps running
  until it finishes, you stop it, or the tab closes. It ends when Grok ends."

**Interrupt** stops the running turn and nothing else. Its tooltip says so. After an interrupt with work
still running, the state word is "Idle · 3 in the background", the tab shows the dashed still ring, and a
notice row reads "You interrupted this turn. 2 subagents and 1 shell task keep running." with **Show
them**.

**Messages while a turn runs.** The message box always accepts a message; while a turn runs its hint
reads "a message sent now is queued". The queue is the cockpit's existing one ("Queued · 1 · Sent when
this turn ends. Send now adds one to the running turn without interrupting it."), with Send now, Edit
and Cancel on each item.

**A turn Grok starts by itself.** A divider in the transcript reads "Grok started this turn itself ·
10:52 · no message from you". What Grok says started it (for example "Background task "npm run bench"
completed (exit 0).") is a notice row labelled **Grok notice**, never a user bubble and never a Rewind
point. The state word reads "Working · started by Grok"; the tab shows the ordinary running ring, and
Interrupt works as in any turn.

**Notice rows.** One row shape with the speaker on the left: **Cockpit** for what the app says, **Grok
notice** for what Grok reports about itself. Examples: "Grok started a turn after background work
finished. It was stopped because no pane was open."; "Grok ran `npm install` without asking: its own
settings on this computer allowed it."

**A message with no answer.** Under the user's message: "Sent 2 minutes ago · no answer from Grok yet",
with Interrupt.

**Plan limit.** The refused message is marked "Not taken: Grok's plan limit was reached". A banner over
the message box reads "Grok's plan limit is reached. It resets at 14:00. Nothing is sent again by itself:
send the message again after the reset." with Dismiss, and the usage meter reads "plan 100% · resets
14:00".

**Closing with background work running.** The confirm names what ends: the turn if one runs, and each
background item, because background work ends when Grok ends.

### 5. Approvals

The permission control is the picker the message box bar already has, repeated as a chip in the pane
bar. For Grok it has three states, each with its own shield shape and words:

| State | Reads | Shield | Tone | When |
| --- | --- | --- | --- | --- |
| Unverified | **Grok decides** (long form: "Grok's own settings decide") | question mark | warning | the cockpit has not verified that Grok asks before it acts on this host with this version |
| Known not to ask | **Acts without asking**, with the existing `unsafe` badge | struck through | danger | Grok reports that it skips its prompts, or an action ran with no request in this session |
| Verified | **Ask** | check | baseline | the cockpit has verified that this Grok version asks, and watches for an action with no request |

The menu of the first two states lists "Ask" as an entry that cannot be picked, with the reason ("Not
offered: the cockpit cannot prove that this Grok version asks."), so the user sees what is missing. Every
menu ends with: "Your Grok rules on this computer outrank this pane. The cockpit never changes them."

**An action with no request.** At "Grok decides" the action is named once per session in a Cockpit notice
("Grok ran `npm install` without asking: its own settings on this computer allowed it."), the level
changes to "Acts without asking", and the session goes on. At "Ask", where the pane had said that Grok
asks, the session is stopped: "Session stopped: Grok acted without asking. This session was at Ask. Grok
ran `rm -r build` with no request, so its own settings allow what the pane said would be asked. Nothing
else was run." with **Resume at "Acts without asking"…** and Close pane.

**New agent dialog and Preferences.** Where no level can be chosen, the Approval field is a sentence, as
Pi has today: "Grok's own settings decide. The cockpit cannot verify that Grok asks before it acts on
this host, so no Ask level is offered. Grok may run commands and edit files with no approval card."
Preferences' permission defaults gain a Grok row with the same statement and no select.

**Terminal UI pane.** Its bar carries the chip **Approvals: Grok's own**. It opens a short explanation:
"Grok asks, or does not ask, inside this pane, by your Grok settings on this computer. The cockpit shows
no approval card here, sets no level, and cannot tell when Grok is waiting for you."

### 6. Accepted differences of a terminal UI pane

The **TUI** chip in the pane bar is always visible and is a button. It opens **About this pane**, a
popover with two lists:

- **The cockpit does:** starts Grok in the folder you approved; split, zoom, move, rename and close, as
  for any pane; records the session id, and Resume starts exactly that session; scrollback, search and
  copy.
- **Not in this pane:** approval cards and levels (Grok asks inside); "needs you" and "running" marks,
  notifications, the Attention list; the cockpit's transcript, queue and Send now; the Background work
  list, usage meter, Fork, Rewind.

It ends with the way to get them: "For those, continue this conversation in a native pane: close this
pane, then New agent… → Grok → Native pane → session 3f9c…a21b." (shown only where the native view
exists). The same text is the pane menu's "About this pane", and the tab's tooltip carries its one-line
form, so it is reachable by keyboard from the strip. Nothing else in the pane announces the differences:
no banner, no first-run notice.

**Attention list.** When the profile has terminal UI panes, the Attention list ends with one line: "2
terminal UI panes are not watched: the cockpit cannot see when Grok waits for you there." with **Show
them**. Jump to the next pane that needs you never lands on a terminal UI pane.

### 7. Edge states

| Case | What is shown |
| --- | --- |
| Terminal service restarted, mixed window (the "Resume all" line deferred: with one terminal UI pane per tab each tab has its own ended card) | The layout is back. A line over the panes: "The terminal service restarted. 2 Grok terminal UI panes of this project can be resumed on their recorded sessions." with **Resume both** (or **Resume all**) and Dismiss. A terminal pane: card "This shell ended" with Start a new shell here and Close pane, its last screen behind. A native pane whose session kept running: attached again, with a Cockpit notice saying so. A terminal UI pane: the ended card of [surface 3](#3-resuming). Nothing is resumed without a click (default; see [Open Questions](#open-questions)). |
| Program not on the host | In the dialog the agent is disabled with "grok was not found on host-a" and "Grok is installed by you, per host. The cockpit looks on the account's PATH and in Grok's usual install folders, and never installs or updates it. Both views are unavailable while it is missing." A pane that could not start: "Grok could not start. grok was not found on host-a. Install it there, then try again. Nothing was started." with Try again, Open a terminal on host-a, Close pane. |
| Host down, pane was running | The offline card of today, for both kinds: "host-b is offline. The session keeps running on host-b, with its background work, and this pane reattaches when the host is back. Nothing can be sent or stopped from here meanwhile." with Reconnect and Show in Logs. |
| Host down, pane asked for | The pane opens and waits: "Grok's terminal UI opens in `<work>` when host-b is connected. The folder is checked there first and any approval is asked in this pane." with Reconnect and Close pane. |
| Not signed in | Native pane: "Grok is not signed in on host-a. In a terminal tab there, run `grok login` (`grok login --device-auth` on a host without a browser), then start again. The cockpit does not sign in for you and reads no credential." with Open a terminal on host-a and Try again. Terminal UI pane: Grok's own sign-in screen; the bar reads "no session yet" where the session id would be. |
| Host where a native pane cannot share a window (deferred) | The native pane opens as the next tab, and a toast says so: "Grok opened as its own tab: on host-a a native pane cannot share a window yet." The chevron group carries the same sentence. A terminal UI pane opens beside the active pane. |
| Older terminal service (deferred with the Beside this pane group) | "Native agent…" under Beside this pane stays, disabled: "The terminal service running now is older and cannot place a native pane beside a terminal. It updates when it next restarts (Sessions → Shut down). Until then use New agent… for a new tab." |
| Session in use elsewhere | The refusals of [surface 3](#3-resuming). |
| Window with a native pane moved to another project (deferred with mixed windows; the existing defect is left as it is) | Every pane arrives attached, the native pane included, and the Move dialog lists the panes that move. If a pane cannot move, the move is refused before anything changes, naming that pane and why. A pane is never left "not attached" in the target project. Required change: today the placed agent is left "not attached" after such a move (see [Observed In The Built App](#observed-in-the-built-app)). |
| Older build of the app on the same profile | Not designed (nothing can be drawn into an older build). Expected, not verified: a terminal UI window is a plain terminal tab with no Resume; a native Grok tab is left out; a placed native agent is a tab of its own, as before. |

### Keyboard and assistive technology

Primary is Cmd on macOS and Ctrl elsewhere. **Deferred with mixed windows:** the "new" cells for a native
pane below, and the tab menu ending with the active pane's actions; the rest is as today. Two things in
this table are **required changes, not existing behaviour**: the pane keys work from a native pane, and the tab menu lists the active pane's
actions. In the built app no pane key acts while the keyboard is inside a native pane: split, zoom,
moving between panes and the terminal service's prefix keys all do nothing there, because the terminal
key scope leaves out everything inside an agent body
([src/renderer/terminal/keyboardScope.ts](../../src/renderer/terminal/keyboardScope.ts),
`isTerminalKeyboardTarget`). A user in a native pane therefore cannot zoom it, split it or leave it by
keyboard. The cells marked "new" below are that change; every one of them also has a pane-menu item, so
the keys are never the only way.

| Action | Key | Terminal pane | Terminal UI pane | Native pane |
| --- | --- | --- | --- | --- |
| New terminal in a new tab | primary+T | as today | as today | as today |
| New agent… (as first drawn: agent, view, where it opens; current delivery: the dialog as today) | primary+Shift+T | as today | as today | as today |
| Split right / down with a terminal | primary+D / primary+Shift+D | as today | as today | new. On macOS always. Elsewhere not while the message box has the keyboard (Ctrl+D deletes a character there, see [ui-pane-keybindings.md](ui-pane-keybindings.md)): use the pane menu |
| Move to the pane left, right, above, below | primary+Alt+arrows | as today | as today | new, on every platform |
| Zoom the active pane | primary+Shift+Z | as today | as today | new |
| Close the active pane (the last pane closes the window) | primary+W | at once | asks | new; asks when busy. Off macOS not from the message box (Ctrl+W deletes a word there) |
| Previous / next tab | primary+Shift+[ / ] | as today | as today | as today |
| Jump to the next pane that needs you | primary+Shift+J | selects the window and the pane inside it; never a terminal UI pane | | |
| Open or close Background work | primary+Shift+B | to the program | to the program | as today for Subagents |
| Interrupt the running turn | the pane's Interrupt key | none | Grok's own key, inside the pane | as today; background work keeps running |
| Stop one item, Stop all | no chord: Tab to the row's Stop, Enter | none | none | in the area; Stop all asks |
| Tab strip | arrows, Home, End, Enter, F2, Delete, Shift+F10 | as today; the menu ends with the active pane's actions | | |

**Focus.** Selecting a tab shows its window and gives the keyboard to that window's active pane: a
terminal or a terminal UI gets the terminal, a native pane its message box, an ended pane its Resume
button. Moving between panes with the arrows does the same. A pane that opens beside another takes the
keyboard when it is shown, unless the user has moved on. A menu or dialog that started something does not
give focus back to its trigger. This is today's rule (docs/ARCHITECTURE.md "Panel Focus") applied to
panes of every kind.

**Assistive technology.** The strip stays a tab list of windows. A window with more than one pane is a
group labelled with the window's name; each pane is a region labelled with its kind and name ("Grok
terminal UI, session 3f9c…a21b", "Claude, api refactor, needs you"). The ended card moves focus to its
primary button and is announced once. Row Stop buttons are named with their row ("Stop npm run bench").
State changes of a native pane are announced through the pane's existing live region; a terminal UI pane
announces only "ended" and "resumed". Every state has a word or a shape beside its colour: the shield
shapes, the dashed ring, the struck host chip, the "TUI" word.

## Alternatives

**Window model** (deferred with surface 1).

- *B, a tab per session, tabs of one window joined by an underline.* Lost: a tab then means two things.
  Clicking one of three grouped tabs changes the pane inside a window that is already shown; reorder has
  to keep a group together; Close tab means Close pane for some tabs and Close window for others; and two
  shells split in one window still share one tab, so the kinds are again not alike. The strip grows by a
  tab per pane.
- *C, as designed today: a placed native agent has its own tab, a terminal pane does not.* Lost: this is
  the difference the requirement removes. A native agent in a split is a tab; a terminal UI in the same
  split is invisible in the strip; nothing says that the terminal tab and the agent tab are one window.

**Telling a terminal UI apart.** *K1, the framed glyph alone:* at 12px the frame is easy to miss, and a
tab with no state mark then reads as an idle native agent. *K3, the terminal glyph and the harness as a
name prefix ("grok: shell"):* reads as a shell the user named, loses the harness mark, and a rename
removes the only cue. Chosen: K2, the framed glyph and the word "TUI".

**Chevron menu** (deferred with the beside group). *M2, one entry per harness and view* (the list of today, doubled): nine entries now,
two more with every harness. Chosen: M1, three entries, one of them the last choice again.

**Where the view is chosen.** **Owner's decision (2026-12-29): V3**, the footer's "Open in terminal"
button, is kept ("then don't change it I didn't know you added this, keep "Open in terminal""); V1, the
View field this record first chose, is rejected. The reasoning below is kept as drawn. *V2, the terminal UI
as a separate agent in the Agent row* ("Grok", "Grok
TUI"): nine entries, no room for the Alt digits, and the two read as two products with separate sessions,
which they are not. *V3, the footer's "Open in terminal" button of today:* the dialog above the button
still shows Model, Approval and Effort, which the terminal UI ignores; nothing is remembered; the button
has no place to say what the terminal UI does not provide. Chosen: V1, a View field.

**Resume.** *R2, the slim bar of today over the dead screen* ("Grok session in the terminal ended",
Resume): does not say which session Resume starts, offers no new session, looks unlike the native pane's
ended state for the same event, and the uncovered dead screen reads as live. Chosen: R1, one card.

**Background work.** *W2, a strip over the message box:* a growing list between the conversation and the
message box, beside the queue, which is the other list there; with five items the transcript is half its
height, and a row has no room for its steps. *W3, a second header button and area for shell tasks:* two
buttons, two chords and two areas for one question ("what is still running?"), and Stop all belongs to
neither. Chosen: W1, the existing area.

**A turn Grok starts.** *T2, Grok's notice drawn as a bubble on the user's side:* reads as something the
user sent, looks like a place a Rewind could start from, and hides that the turn spends the plan with
nobody having asked. Chosen: T1, a divider and a notice row.

**Words for the unverified level.** *L2 "Ask (unverified)":* the first word read is "Ask", and in a
narrow bar the second word is the one cut. *L3 "Unknown":* true, but names neither who decides nor what
may happen, and reads as a fault to fix. Chosen: L1 "Grok decides".

**Terminal UI approval chip.** *C2 "Not managed by the cockpit":* vague, and reads as if the pane were
outside the app. *C3 no chip:* a native pane always shows a level in this position, so an empty position
reads as "no level set". Chosen: C1 "Approvals: Grok's own".

**Saying the differences.** *D2, a banner in every new terminal UI pane:* takes rows from the program,
and once dismissed is gone on the day the user wonders why no mark appeared. *D3, a tooltip:* hover only,
no keyboard path, no room for the list. Chosen: D1, the kind chip opens About this pane.

**After a terminal service restart.** *E2, resume every recorded terminal UI session automatically,* as a
native session is restored today: the closer match to "the same", but it starts the vendor's program,
with the user's own hooks and servers and possibly turns it starts itself, in every such pane with nobody
asking, and it replaces the last screen, the only record of what the pane was doing. Default: E1, one
line that asks once. This one is the owner's call (see [Open Questions](#open-questions)).

## Mockups

No mockup is committed with this record. The design was explored in session-local HTML mockups built on
the stylesheet of the committed revamp mockups
([design/mockups/ux-revamp/02-terminal.html](../../design/mockups/ux-revamp/02-terminal.html),
[03-agent-pane.html](../../design/mockups/ux-revamp/03-agent-pane.html)), with placeholder data only,
and screenshot-checked in a headless browser: nine pages (window model, create, earlier sessions, resume,
native Grok pane, approvals, differences, edge states, narrow and keyboard), each with its variants side
by side. They are scratch and are not linked from here. Promoting them to `design/mockups/` is a decision
for the owner. The variant letters in [Alternatives](#alternatives) and the state names in
[Flow](#flow) are the ones the mockups use.

## Design Language Usage

Existing elements used as they are (see [ui-design-language.md](ui-design-language.md)): the terminal
strip in the panel group header and its tab anatomy, host chip and folder hint; menus and dialogs of the
shared anatomy; the agent pane's header, pickers, approval card, queue and message box bar; the
Subagents area (rail and sheet, rows, state words, type chips, the dashed "background" mark); the
`unsafe` badge and the permission tones; the offline card, the waiting pane and the ended pane's card;
notice rows of the transcript; toasts.

New elements this design introduces, recorded as proposed in
[ui-design-language.md](ui-design-language.md#mixed-windows-and-vendor-panes-proposed-not-implemented):

- **Roster** (deferred): the row of pane glyphs in a tab.
- **Framed harness glyph**: a harness mark inside a terminal frame, for a terminal UI pane.
- **Kind chip**: the word "TUI", a button in the pane bar (and, deferred, a label in a tab).
- **Pane bar of a terminal UI pane**: one row with kind, session id and approvals chip.
- **Session id chip**: shortened id, full id in the tooltip, click to copy.
- **Background ring**: a dashed, still ring for "idle with background work running".
- **Shield glyphs for a permission state**: question mark (unverified), struck (acts without asking),
  check (verified).
- **Turn divider**: a line across the transcript saying who started a turn.
- **Speaker label on a notice row**: "Cockpit" or "Grok notice".
- **About this pane** popover: two short lists and one way out.
- **Row Stop** in the Background work list, and the in-place Stop all confirm.

## Flow

The topology is in [Diagram](#diagram). The mockup page for each state, and what each transition does:

| State | Mockup page and frame |
| --- | --- |
| Asking | create: "Again in a folder not approved yet" (pending pane); create: the dialog with the approval text |
| Waiting | edge states: "Waiting for host-b" |
| Starting, Resuming | resume: "Resuming" |
| Running | window model: the mixed window; native Grok pane: every frame |
| NotStarted | edge states: "Grok could not start", "Grok is not signed in" |
| Offline | edge states: "host-b is offline" |
| Ended | resume: the two cards, the three other states and the refusals; edge states: the restarted window |

| Transition | Trigger | What changes | What persists |
| --- | --- | --- | --- |
| Open beside the active pane (deferred) | Beside this pane → Terminal, Again or Agent… then Start | the active pane splits; the new pane takes the keyboard; the tab's roster gains a glyph | the window's name, order and other panes |
| Asking → Starting | Start in the pane or the dialog | the approval is recorded by main; the program starts | the pane's place |
| Starting → Running | the program is up | terminal UI: the session id appears in the bar; native: the header shows the session | nothing lost |
| Running → Ended | the session or program ends, or the terminal service restarts | the card covers the pane; the tab's mark becomes "ended" if nothing more urgent is in the window | terminal UI: the last screen, dimmed; native: the transcript |
| Ended → Resuming → Running | Resume session | the card shows progress, then goes; the pane takes the keyboard | the pane, its place, the session id; terminal UI: screen and history |
| Resuming → Ended | a refusal | an alert in the card with one action | the card and its facts |
| Ended → Starting | Start a new session here | a new session in the same place; the bar shows the new id | the window and layout |
| Turn running → interrupted | Interrupt | the turn ends; state word "Idle · n in the background"; dashed ring on the tab | every background row, still running |
| Row running → stopping → finished | Stop on a row | "Stopping…" until Grok reports the end; then the row moves to Finished | the other rows |
| Idle → working, started by Grok | Grok starts a turn | the divider and a Grok notice row; state word "Working · started by Grok" | the queue; nothing of the user's is sent |

Motion follows the design language: no new animation. The card appears without a transition under
reduced motion and with the overlay timing otherwise; the rings are the existing ones (the dashed ring
does not turn).

### Journeys

No project user-journey document exists, and peers keep their journeys in the record (see
[ui-subagents-area.md](ui-subagents-area.md) "Journeys"), so the journeys this design serves are recorded
here. **Every step below is design-only**: none is implemented, and no capture of a running app exists.

**Work in one window with a shell, a native agent and a vendor terminal UI** (deferred with mixed windows). (1) In a terminal tab the
user opens the chevron menu and chooses Beside this pane → Agent…. (2) New agent dialog: Agent Grok, View
"Grok's terminal UI", Open in "Beside the active pane", Start. (3) The shell's window now has two panes;
the tab shows a roster of two glyphs and keeps its name. (4) The user repeats with Claude in the native
view; the roster has three glyphs. (5) Claude asks for an approval: the tab shows "!", and primary+Shift+J
lands on that pane inside the window. Success: one tab, three panes, each named in its bar, the tab's
mark telling that one of them needs the user.

**Come back after the terminal service restarted and continue exactly the same vendor session.** (1) The
window is back with its layout (the "Resume both" line is deferred). (2) The Grok terminal UI pane shows the
ended card with Session 3f9c0d1e-…-a21b, Folder and Last active over its last screen. (3) Resume session:
the card reads "Resuming session 3f9c…a21b", then the vendor's program shows that conversation; the bar
shows the same id and "resumed". Success: the id in the bar after Resume is the id the card named before.

**Continue an earlier vendor session from the list.** (1) primary+Shift+T. (2) Agent Grok.
(3) Session list: the user types part of an id in the filter, chooses the row. (4) Open in terminal (Start,
once the native Grok pane exists). A row that
reads "open as terminal UI · Show" selects that pane instead. Success: the pane shows the chosen
conversation and its id.

**Stop one runaway background task without stopping the rest.** (1) Native Grok pane: the header button
reads "Background work 3". (2) The user opens it (primary+Shift+B) and presses Stop on "npm run bench".
(3) The row reads "Stopping…", then moves to Finished when Grok reports the end. The turn and the two
subagents go on. Success: the count reads 2 and the conversation never stopped.

**Understand why a tab never asked for attention.** (1) A Grok terminal UI pane waited for an answer and
its tab showed no mark. (2) The user activates the "TUI" chip: About this pane lists "needs you" marks
under "Not in this pane". (3) The Attention list's last line says the same for all such panes. Success:
the user knows the limit and the way to a native pane for that session.

Gap against the outcomes the owner named: none of the five can be completed today. The first step that
fails is, in order: the Beside this pane group (in a fresh project the entries of today are hidden until
one agent has been started, and there is no View field), the recorded session id on a vendor pane (not
recorded for a new vendor), the picker for the vendor (no lister), row Stop (in the detail view only,
for two harnesses), the kind chip (does not exist). The part of the first journey that does work today,
with a native agent of an existing harness and after one agent has been started, is recorded in
[Observed In The Built App](#observed-in-the-built-app).

## State Ownership

| State | Owner | Survives |
| --- | --- | --- |
| Windows, panes, layout, active pane, zoom | the terminal service (mux daemon), read by the renderer as topology | app restart; service restart (layout) |
| A terminal UI pane's session id, folder and program | the pane's resume record in the terminal service, re-checked by main on every read | app restart and service restart |
| A native pane's session, permissions, tab memory | main (the existing agent records) | app restart; service restart |
| Roster, aggregated state mark (deferred); tab name default, pane-bar words | derived in the renderer from topology and the agents' status; never stored | nothing to survive |
| Window name the user gave | the existing tab-name store | as today |
| Agent used last (the view used last per agent: rejected with the View field) | the dialog's existing `localStorage` value `agent-cockpit:agent-dialog:v1`, a new field merged onto a fresh read; an older build ignores it | app restart |
| "Again" (last agent and view; deferred) | the same value | app restart |
| Filter text, open menus, About this pane open, Stop all confirm, "Stopping…" | surface-local | nothing |
| The restart line dismissed | surface-local, per window, until the next restart | nothing |
| Permission state of a native Grok session | main, from what the harness reports and what the app observed; the renderer never names a level | as the permission record does today |
| "Acts without asking" noticed once per session | main, with the session | the session |

Nothing here adds a renderer-written truth about a session: the renderer shows what main and the
terminal service hold.

## Responsive Behavior

The surfaces are responsive to their own container, never the window: the strip to the strip's width, a
pane bar to its pane's width, the Background work area to the agent pane's width.

**Strip** (the roster and kind-chip rows are deferred with surface 1). A state mark is never dropped.

| Strip width | Shift |
| --- | --- |
| 760px and under | folder hints are dropped (they stay in the tooltip) |
| 640px and under | the "TUI" chip in tabs and the words of the strip's buttons are dropped; the framed glyph and the spoken name stay |
| 520px and under | the roster folds to the active pane's glyph and a count; the host chip moves to the tooltip |
| Under that | names shorten to no less than five characters, then the row scrolls and an **All tabs** button appears. Its menu lists every window with its panes, the ones that need the user first. |

**Pane bars.** Kept to the end: the kind glyph, the name (no less than five characters), the state word,
and for a terminal UI pane the "TUI" chip, because it is the kind and the way to About this pane.

| Pane width | Shift |
| --- | --- |
| 460px and under | the folder is dropped |
| 400px and under | chip words fold to their glyphs: Background work to its icon and count, the permission chip to its shield |
| 280px and under | the session id and the approvals chip move into the pane menu; a native pane's permission state stays in the message box bar |

**Requirement for every pane bar:** at no pane width may one item of a bar be drawn over another. An
item that does not fit is folded or moved to the pane menu by the table above. This is stated as a
requirement because the built app's agent header was seen with its items drawn over each other in a
narrow split (see [Observed In The Built App](#observed-in-the-built-app)).

**Background work area.** The existing rule of the Subagents area, unchanged: a rail beside the
conversation in a pane 64rem and wider, a sheet over the transcript under that, the button's label
dropped under 40rem, the type column dropped under 30rem. Row Stop stays at every width; under 30rem it
is an icon button named by its row.

**Dialog.** The New agent dialog keeps one column; View and Open in are radio groups that wrap to two
rows in a narrow window. **Ended card.** `min(480px, pane width minus margins)`; its three buttons wrap
under each other in a pane narrower than the card.

## Open Questions

Each is a decision for the owner; the default is what this record draws.

| # | Question | Default |
| --- | --- | --- |
| 1 | (Deferred with mixed windows.) Does a tab become a window, so that a placed native agent no longer has a tab of its own? This changes [unified-tabs.md](unified-tabs.md) "Agent panes in the mux topology" and what the built app does (a placed agent keeps its own strip tab there). | Yes. |
| 2 | After a terminal service restart, are recorded terminal UI sessions resumed with one click for all, or automatically? | One click per tab; "Resume all" is deferred with mixed windows. |
| 3 | Is Stop on the row also given to Claude and Codex, and is the area titled "Background work" for every harness? | Row Stop for every harness that can stop one item; the title only where shell tasks are listed. |
| 4 | May one session be switched between the terminal UI and the native pane in one step? | No. One writer; continue it from the list in the other view. |
| 5 | If no asking level of Grok can be verified, is the native Grok pane offered at "Grok decides" and "Acts without asking", or held back? | Offered, labelled as here; "Ask" never shown. |
| 6 | Taking a pane out of a window into its own tab, and joining a tab into a window. | Deferred with mixed windows (the terminal service has no such operation). |
| 7 | The Attention list's "not watched" line; a terminal bell as a "needs you" signal for a terminal UI pane. | The line: yes. The bell: no (a program rings for many reasons). |
| 8 | The filter field in the earlier-sessions list. | Yes, above eight rows, for every harness. |
| 9 | "Start a new session here" on an ended terminal UI pane (it needs the new session's record written for an existing pane). | Offered; if the first package cannot record it in place, the button is left out for that kind and the card says to close the pane and open a new one. |
| 10 | The View field for Claude, Codex and Pi, replacing "Open in terminal". | **Decided by the owner (2026-12-29): no.** No View field; "Open in terminal" stays as it is. |
| 11 | Should a draft in a native pane's message box survive an app restart? It did not in the live check. | Not decided here; it is the agent pane's question, not this design's. |
| 12 | Does creating a terminal UI session include a remote host in the first delivery? | **Decided by the owner (2026-12-29): yes** ("remote support is necessary"): Open in terminal works on a remote host for Claude, Codex, Pi and Grok. |

## Observed In The Built App

A live check ran the built app, in an isolated profile with its own terminal service and a stand-in
harness in place of a real one (no vendor program, no model turn). Its evidence is not committed. This
section records what it found and what each finding means for this design.

**Works today.**

- A native agent's body is drawn inside a split beside a terminal pane.
- A draft typed in the placed agent's message box survives zooming the agent pane and splitting the
  terminal pane beside it.
- After an app restart on the same profile and the same terminal service, the agents came back live and
  the split was restored. The draft was not kept.

**Differs from this design, so the design requires a code change** (rows 1 to 5 are deferred with mixed
windows and the beside group; none is part of the current delivery, and the native behaviour they describe
is left as it is).

| # | Observed | What this design requires |
| --- | --- | --- |
| 1 | The "New *harness* session beside this pane" entries are hidden in a fresh project. Main's report offers them only once this connection has created one agent pane, or the terminal service already holds one (`canCreate` in [electron/main/agent/muxPanes.ts](../../electron/main/agent/muxPanes.ts)). A user has to start some agent once before the entries exist; after that they appear whenever a terminal tab is active. | The Beside this pane group is available from the start ([surface 2](#2-creating)). Whether the terminal service can place a native pane has to be known without a first create; where it is not known, the entry is still offered and a refusal falls back to an own tab with a toast. |
| 2 | From inside a native pane no pane key acts: split, zoom, the prefix keys and moving between panes do nothing ([src/renderer/terminal/keyboardScope.ts](../../src/renderer/terminal/keyboardScope.ts)). | Pane keys and pane-menu items that work from a native pane ([Keyboard](#keyboard-and-assistive-technology)). |
| 3 | A terminal cannot be added beside an agent that is in its own tab: the beside entries need a terminal tab. With the agent already in a split, a terminal can be added only from a terminal pane. | Split right, Split down and Beside this pane → Terminal work from a native pane, alone in its window or in a split. |
| 4 | Moving a window that holds a placed agent to another project leaves the agent "not attached" in the target: the attach is refused with "this agent session belongs to another project" (`attach` in [electron/main/agent/brokerManager.ts](../../electron/main/agent/brokerManager.ts)). Moving an agent that has its own window works. | A prerequisite for Move to project on any window with a native pane: the agent's session follows its window, or the move is refused before anything changes ([surface 7](#7-edge-states)). Until then Move to project must be disabled for such a window, with the reason. |
| 5 | A placed agent keeps its own strip tab beside its window's terminal tab. | Replaced by "a tab is a window" ([surface 1](#1-window-model-in-the-strip)); a change of behaviour, and the owner's decision ([Open Questions](#open-questions), 1). |
| 6 | In a narrow split the agent header's items were drawn over each other. | The pane-bar order and the no-overlap requirement in [Responsive Behavior](#responsive-behavior). |

The check used agents of the existing harnesses only. It says nothing about a vendor terminal UI pane, a
native Grok pane, another host, or an older build.

## Assumptions And Unverified Behavior

This design was made without running any vendor program and without the owner's running app. Beyond
what [Observed In The Built App](#observed-in-the-built-app) records, it assumes the following and none
of it is verified; where one fails, the named fallback is already drawn.

- **Mixed windows with a vendor terminal UI pane** (deferred). A native pane beside terminal panes is observed (on
  this computer, with a stand-in harness). A window that also holds a terminal UI pane with a recorded
  session, and a window of a native pane and a terminal UI pane with no shell, were not run: no such
  pane kind exists yet. If a native pane cannot share a window somewhere, it opens as its own tab and
  says so (edge states), which is also the rule for another host.
- **The design's own behaviour.** Nothing this record changes was run: a tab as a window, the roster,
  the Beside this pane group in a fresh project, pane keys from a native pane, a terminal added beside
  a native pane, a mixed window moved to another project with its agent attached.
- **A native pane on another host is a tab only.** Taken from docs/ARCHITECTURE.md "Agents on Any Host".
- **A vendor terminal UI on another host.** Assumed possible because it is a terminal pane. Today a
  harness terminal window is offered on this computer only: "Open in terminal" is hidden when another host
  is chosen, and a remote project refuses it ("a harness terminal window is available for local projects
  only"). The owner made remote support part of the current delivery; until it lands, Grok reads
  unavailable on a remote host with that reason.
- **The session id of a new vendor session** is assumed to be chosen by the cockpit at the start. Whether
  the vendor's terminal program accepts that is not verified. Fallback: the "finding the session id…" and
  "not recorded" states.
- **Resume of an id the vendor no longer has** is assumed to fail visibly. If it silently starts another
  session, Resume must check the id against the list first (the "Session gone" refusal).
- **Grok approvals.** No asking mode of Grok is verified; the one measured run saw no approval request in
  its default mode. Hence "Grok decides" as the state every native Grok session starts in. The "Ask"
  state is drawn for the day it is verified. That Grok reports an "always approve" setting is assumed.
- **Grok behaviour in a native pane** (messages accepted at any time, steering a running turn, background
  work surviving an interrupt, per-item stop, turns it starts itself, background work ending with its
  process) is taken from the Grok harness proposal's measurements and reading, not from this author.
- **Earlier-sessions list for the vendor** is assumed to exist without a model turn. If it does not, the
  Session field shows only "New session" and the error state's sentence.
- **Pane keys from a native pane** (split, move, zoom, close) are a required change (observed absent
  today). That the chosen chords are free off macOS, apart from the two message-box exceptions, was
  checked against [ui-pane-keybindings.md](ui-pane-keybindings.md) only, not in the app.
- **Older builds** are described, not tested (edge states).
- **Narrow panes.** The pixel values are the mockups' and were checked only there. The pane-bar order
  that is to replace the overlapping header seen in the live check has not been tried in the app.
- **A draft across an app restart** was observed lost; whether that is intended is not known here
  ([Open Questions](#open-questions), 11).

## References

- Strip and workspace: [src/renderer/workspace/UnifiedTabStrip.tsx](../../src/renderer/workspace/UnifiedTabStrip.tsx),
  [src/renderer/workspace/TerminalWorkspace.tsx](../../src/renderer/workspace/TerminalWorkspace.tsx),
  [src/renderer/workspace/useUnifiedStrip.ts](../../src/renderer/workspace/useUnifiedStrip.ts).
- Harness terminal bar of today:
  [src/renderer/workspace/HarnessTerminalBar.tsx](../../src/renderer/workspace/HarnessTerminalBar.tsx).
- New agent dialog: [src/renderer/agent/AgentLauncher.tsx](../../src/renderer/agent/AgentLauncher.tsx).
- Ended pane, header, queue: [src/renderer/agent/EndedAgentBody.tsx](../../src/renderer/agent/EndedAgentBody.tsx),
  [src/renderer/agent/SessionHeader.tsx](../../src/renderer/agent/SessionHeader.tsx),
  [src/renderer/agent/QueuedMessages.tsx](../../src/renderer/agent/QueuedMessages.tsx).
- Subagents area: [src/renderer/agent/SubagentsArea.tsx](../../src/renderer/agent/SubagentsArea.tsx).
- Where the beside entries are gated, the terminal key scope, and the attach refusal after a move:
  [electron/main/agent/muxPanes.ts](../../electron/main/agent/muxPanes.ts),
  [src/renderer/terminal/keyboardScope.ts](../../src/renderer/terminal/keyboardScope.ts),
  [electron/main/agent/brokerManager.ts](../../electron/main/agent/brokerManager.ts).
- Resume record of a harness terminal pane:
  [src/shared/agent/terminalCommand.ts](../../src/shared/agent/terminalCommand.ts),
  [electron/main/ipc/harnessTerminal.ts](../../electron/main/ipc/harnessTerminal.ts).
- Agent panes in a window: [mux-agent-panes.md](mux-agent-panes.md); [unified-tabs.md](unified-tabs.md)
  "Agent panes in the mux topology", "Creating a tab", "Two views of one session", "Close rules".
- Permission control and levels: [agent-pane-controls.md](agent-pane-controls.md) "Permission modes".
- Keys in the message box: [ui-pane-keybindings.md](ui-pane-keybindings.md).
- The two proposals this design serves: the native Grok harness and the vendor CLI terminal pane with
  session resume (`docs/proposals/`, active).

## Linked Documents

- [docs/DESIGN.md](../DESIGN.md) — master design document.
- [docs/design/ui-design-language.md](ui-design-language.md) — the design-language record this design extends.
- [docs/design/unified-tabs.md](unified-tabs.md) — tab strip, tab bodies, creating, closing and shortcuts.
- [docs/design/mux-agent-panes.md](mux-agent-panes.md) — agent panes in the mux topology.
- [docs/design/ui-subagents-area.md](ui-subagents-area.md) — the area this design reuses for background work.
- [docs/design/agent-pane-controls.md](agent-pane-controls.md) — permission modes and pane controls.
- [docs/design/ui-pane-keybindings.md](ui-pane-keybindings.md) — command-line keys in the message box.
