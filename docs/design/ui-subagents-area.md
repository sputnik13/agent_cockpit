<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=design_breakout -->

# Subagents Area In The Agent Pane

## Summary

**Status: approved and implemented**, including "Stop this subagent" (see
[Stopping one subagent](#stopping-one-subagent)). The choices made at approval are under
[Decisions Taken](#decisions-taken). The implementation is covered by component tests in a simulated
DOM; the rail and sheet layout, and a real background subagent, have not been checked in the running
app (see [Verification](#verification)).

Before this change a subagent was a row of the transcript's activity card in the native agent pane.
The row started open and its steps nested inside it, so a few parallel subagents pushed the
conversation out of view, and a subagent that outlived its turn had no place of its own.

Subagents now live in a **Subagents area** that belongs to the agent pane: a column beside the
conversation when the pane is wide (the rail), a layer over the transcript when it is narrow (the
sheet). The transcript keeps one marker line per run of steps. A button in the pane header shows how
many subagents are active and opens the area. Requests from a subagent are still answered only on
the cards above the message box.

Master doc: [docs/DESIGN.md](../DESIGN.md). The pane this changes is described in
[docs/ARCHITECTURE.md](../ARCHITECTURE.md) "Unified Terminal and Agent Tabs".

## Diagram

Where each part gets its data. Everything is derived from the session view the pane already holds;
the design adds no store for subagent data. The selector is `selectSubagents`
([src/shared/agent/subagents.ts:79](../../src/shared/agent/subagents.ts#L79)).

```mermaid
---
config:
  layout: elk
---
flowchart LR
  subgraph view["AgentView (shared fold)"]
    E["entries"]
    P["pending"]
    PL["plans"]
  end
  SEL["subagent selector<br/>(pure)"]
  subgraph pane["agent pane"]
    T["transcript<br/>markers"]
    B["header button"]
    A["area: list"]
    D["area: detail"]
    C["request cards"]
  end
  E --> SEL
  P --> SEL
  PL --> D
  SEL --> T
  SEL --> B
  SEL --> A
  SEL --> D
  P --> C
```

## Decision

### Parts

| Part | Where | What it is |
| --- | --- | --- |
| Header button | Pane header, between the status indicator and the setup button | A disclosure button: agents icon, the word "Subagents", a count, a state mark. Present when the session has at least one subagent, and for as long as the area is open. |
| Marker | Transcript, directly under the activity card of the run that started the subagents | One line, one button. It never expands in place. |
| Area | Rail or sheet (see [Responsive Behavior](#responsive-behavior)) | A list of the session's subagents; selecting one replaces the list with that subagent's detail. |
| Request card line | Approval and question cards above the message box | One added line, "From subagent *title*", with a "Show its steps" link. |

### Subagent states

A subagent's state is its item's status
([src/shared/agent/types.ts:272](../../src/shared/agent/types.ts#L272)), plus one derived state. Every
state is a glyph and a word, never colour alone, using the glyphs the activity rows already use.

| State | Derived from | Glyph and word | Tone |
| --- | --- | --- | --- |
| Needs you | A pending request whose item belongs to this subagent or one it started | filled `!` badge, "needs you" | warn |
| Running | status `running` | spinner, "running" | default |
| Done | status `completed` | check, "done" | added (glyph only) |
| Failed | status `failed` | cross, "failed" | removed |
| Declined | status `declined` | ban, "declined" | warn |
| Interrupted | status `interrupted`, or `running` in a session that has ended | pause, "interrupted" | dim |

Needs you and Running are **active**; the rest are **finished**.

### Header button

- Count: the number of active subagents; when none is active, the total.
- Mark, most urgent first: the needs-you badge, the running ring (the same two marks the tab strip
  uses for agent tabs), otherwise none.
- A failure the reader has not looked at adds a cross and "*n* failed". A failure counts as looked
  at once the area has been open with it. What has been looked at is not persisted, so after an app
  restart a restored session's earlier failures count as not looked at until the area is opened
  once.
- Accessible name and tooltip spell the counts out: "Subagents: 1 needs you, 2 running".
- The pane's own status indicator ("Working", "Needs you") is unchanged.

### Transcript and the folded activity groups

The transcript groups consecutive activity items between two messages into one card, and folds a
card of three or more rows under a summary row
([src/renderer/agent/Transcript.tsx:293](../../src/renderer/agent/Transcript.tsx#L293)). The rules,
applied where the transcript builds its runs
([src/renderer/agent/Transcript.tsx:335](../../src/renderer/agent/Transcript.tsx#L335)):

1. **A subagent is never a row of an activity card**, folded or unfolded, and its steps are never in
   the transcript. The card holds only the main thread's own steps.
2. **A subagent does not break a run.** The steps before and after it stay one card, so a run folds
   exactly as compactly as it does today.
3. **One marker per run.** If a run started any subagents, one marker line sits directly under that
   run's card (alone, when the run has no other steps). One subagent: "Subagent · *title*" and its
   state. Several: "*n* subagents · *titles*" and a count per state, most urgent first.
4. The card's summary ("*n* steps · 3 tool calls, 1 command") counts only its own rows, and the
   three-row fold threshold applies to those rows. The summary's failed and declined counts and its
   spinner also cover only its own rows: a run whose steps have finished shows a quiet folded card
   with a marker that still says "2 running".
5. The marker's state updates in place for as long as the entry is in the view; a subagent that
   finishes long after its run still reports on the line where it was started.
6. The "Working…" line keeps its rule: it is not shown while the newest item of the main thread is
   running, and a running subagent's marker shows the progress instead. A subagent's own steps and a
   running background subagent do not count as the newest item, so the line still shows while the
   main thread itself is thinking.
7. A step whose parent subagent is no longer in the view (older entries dropped by the view's cap)
   is shown in the transcript as a top-level step, as today.
8. The "Subagent plan" block leaves the end of the transcript and moves into that subagent's detail.
   The main thread's plan stays.

The marker is a button. With one subagent it opens the area on that subagent's detail; with several
it opens the list and moves focus to the first of them. While the area shows one of its subagents
the marker is highlighted (`aria-current`).

**Deliberate change:** a collapsed step of the main thread stays in the document, so before this
change the transcript's text was the whole session. A subagent's steps are now in the document only
while its detail is open. Copying or searching the transcript no longer includes them.

### Area: list

- Header: the heading "Subagents", a one-line count per state, a close button.
- Two sections, each with a heading and a count. **Active**: needs-you first, then running, in the
  order they were started. **Finished**: the most recently started first (items carry no end time,
  so the order is by start, not by when each one ended).
- A row is one button, two lines: state glyph, title, then the latest step (active) or the state
  word and the first line of the result (finished). On the right: the subagent type and, where the
  data exists, elapsed time or "background".
- A subagent started by another subagent sits indented under it, one level of indent whatever the
  depth; its accessible name adds "started by *parent title*".
- Active rows are never folded. Past five finished rows the section folds to the two newest plus
  every one that did not succeed, with a "*n* more finished" disclosure.
- No subagents (after a conversation reset): "No subagents in this session."

### Area: detail

Top to bottom:

1. A back button naming where it goes ("Subagents", or the parent's title for a nested subagent).
2. Title, and the state as glyph and word.
3. Type, and where the data exists: "background", elapsed time, tokens.
4. Needs you only: a notice, "Waiting for you: *request title*", with **Go to the request**. It moves
   focus to the card above the message box. Nothing is answered from the area.
5. Prompt, collapsed.
6. Plan, when the subagent reported one, while it is active.
7. Steps: the subagent's own messages and activity, drawn by the same components and the same fold
   rules as the transcript. A subagent it started is one row that opens that subagent's detail.
   When the steps are not in the session's history: "The steps of this run are not in the session's
   history."
8. Result (done), or the error in the failed block style (failed), or the state word and what the
   harness reported (declined, interrupted).
9. Footer: **Copy result** for a finished subagent that reported one. **Stop this subagent** for an
   active one, where the session can stop one (see [Stopping one subagent](#stopping-one-subagent)).

### Request cards

A request raised inside a subagent already reaches the cards, the tab mark, the status-bar count and
the notification, because pending requests belong to the session
([src/shared/agent/attention.ts:74](../../src/shared/agent/attention.ts#L74)). The design adds one
line to such a card: an agents icon, "From subagent *title*", and "Show its steps", which opens the
area on that subagent. The line is absent when the request names no item or the item is not in the
view.

### Behaviour rules

- The area never opens, closes, or changes its selection by itself, and nothing here moves keyboard
  focus without a user action. A subagent starting, finishing or failing changes only the button,
  the marker and the rows.
- The area produces no terminal size. In a terminal window's split it lives inside the agent body
  like the rest of the pane.
- Opening or closing the rail changes the transcript's width; the transcript keeps following the
  end when the reader was at the end.

### Keyboard and assistive technology

- The header button is a disclosure button (`aria-expanded`, `aria-controls`). Activating it with
  the mouse or keyboard leaves focus on the button.
- Chord: primary+Shift+B, claimed only while focus is inside an agent body, including its message
  box, and never while a modal dialog is open. It opens the area and moves focus to the list;
  pressed again it closes the area and returns focus to where it was. No other registered chord uses
  B; it is listed in [docs/design/unified-tabs.md](unified-tabs.md) "Shortcuts". In a session with
  no subagents the chord opens the area on its empty state.
- The list is one tab stop (roving tabindex): Arrow Up and Down, Home and End move between rows;
  Enter and Space open a row. Section headings are real headings.
- Escape with focus in the area: from a detail, back to the list with focus on the row it came from;
  from the list, the area closes and focus returns to the control that opened it.
- Opening a detail moves focus to the subagent's title (a heading that takes programmatic focus), so
  a screen reader reads the title and state first.
- The area is a `complementary` landmark named "Subagents". It is never a modal dialog: in the sheet
  the header, request cards and message box stay reachable.
- One polite live region in the pane announces a subagent finishing or failing, for the session on
  screen only. Several within a second are one sentence ("3 subagents finished"). Progress is never
  announced.
- The spinner and the ring stop under `prefers-reduced-motion`.

### Data the design needs

Everything shown is read from the item events the host already sends. Nothing was added to the host
protocol or to the session view: the new facts travel in the item's `meta` map, which an older app,
host or renderer ignores, so the compatibility rules of
[docs/design/agent-pane-controls.md](agent-pane-controls.md) "Compatibility rules" hold without a
version change. Each fact is shown only where the harness reports it and is otherwise absent, never
faked.

| Shown | Source |
| --- | --- |
| That a subagent exists, its title | An item of kind `subagent` and its `title`. Claude: the task's description. Codex: the first line of the prompt the agent was given. |
| Type | `meta.subagentType` (Claude); `meta.model` (Codex) |
| State | The item's `status`; needs-you from `pending` through the request's `itemId` and the parent chain |
| Steps, nesting | Items whose `parentId` chain leads to the subagent |
| Prompt, result or error | The item's `input` (the prompt text) and `output` |
| Plan | `plans` keyed by the subagent's item id |
| Latest step | The newest child item's title, else `meta.lastTool` (Claude progress reports) |
| "background" | `meta.background` (Claude only). Set from the Agent tool's `run_in_background` input, from the launch result (`async_launched`), and from the task's `is_backgrounded` report, whichever arrives. |
| Elapsed time, tokens | `meta.durationMs` and `meta.tokens` (Claude only), copied from the harness's task progress and task end reports. They are the last reported figures, not a running clock. |

**A background subagent's state (Claude).** A background subagent's tool result arrives at once, as a
notice that it was launched. The mapper used to end the item at that result, so the subagent showed
as done while it still ran. It now keeps the item running past a launch notice and ends it when the
harness reports the task's end, with that report's status and summary as the result
([electron/main/agent/host/claude/mapper.ts:573](../../electron/main/agent/host/claude/mapper.ts#L573)).
A foreground subagent that the harness moves to the background mid-run is reopened the same way
([electron/main/agent/host/claude/mapper.ts:334](../../electron/main/agent/host/claude/mapper.ts#L334)).
A resumed conversation replays its stored history through the mapper; the stored notice of a
task's end is read from the harness's own user turn
([electron/main/agent/host/claude/history.ts:134](../../electron/main/agent/host/claude/history.ts#L134)).
A new binary (a resume, a restart) does not run the earlier session's background subagents, so one whose
end is not in the stored history is shown interrupted. Background shell commands are out of scope and
still end at their launch result.

**A view that attaches again to a running binary (Claude).** Restarting or reconnecting the app attaches a
new view to the binary the helper still runs. The view starts at the log's tail, so the conversation comes
from the stored history, and a subagent that still runs in the background has no stored end. The
replay then goes through the view's own live mapper and leaves such a subagent running
([electron/main/agent/host/claude/mapper.ts:258](../../electron/main/agent/host/claude/mapper.ts#L258)).
The view trues it up with the binary's set of live tasks, which the SDK documents as sent right behind the
answer to a repeated `initialize`
([electron/main/agent/host/claude/mapper.ts:284](../../electron/main/agent/host/claude/mapper.ts#L284),
[electron/main/agent/host/claude/adapter.ts:1380](../../electron/main/agent/host/claude/adapter.ts#L1380)):

- A subagent whose task is in the set as a subagent task (`local_agent`, not ambient) stays running, with
  its Stop. Its task id comes from its tool result: the structured `agentId` live, else a line that starts
  with `agentId: <id>` in the stored result's text (written for the model, not a documented format). An
  id quoted inside the text does not count. When two rows name the same id, the newer one has it.
- A subagent whose task is not in the set, is in it as a shell, a workflow or an ambient task, or whose
  task id is not known, is shown interrupted. It ended without a reported end that this view can read.
- A subagent moved to the background mid-run has a stored result that ended its row. When its task is in
  the set, that row runs again, so the subagent is not shown twice.
- A live subagent task with no row (launched before the replayed messages) gets a row keyed by its task
  id, with the task's description as title and its agent type. A backgrounded main session, an ambient
  task, a workflow and a shell get none.
- A CLI that sends no set at that point: after 3 seconds the subagents are shown interrupted, as before
  this true-up.
- The true-up runs once. A replay that fails part way shows none of its rows and leaves the view's mapper
  empty, so every live subagent task gets a row of its own.

A report of the task's progress or end that names a tool use this view never saw is matched to the row by
its task id, so a trued-up or added row ends when the harness reports the end. A foreground subagent and
a tool that never got a result are still shown interrupted. A fork's view shows its source's subagents
ended, since they ran in another binary. A view of a binary it started itself is unchanged.

**A Codex subagent's state.** Only the `spawnAgent` call is a subagent; the other collaboration
calls (wait, send input, close, and so on) are ordinary tool steps of the thread that made them. The
spawn call returns as soon as the agent exists, so the subagent's state follows its thread instead:
running while the thread has a turn in progress, then completed, interrupted or failed as the turn
ends, and as later calls report the thread's state
([electron/main/agent/host/codex/adapter.ts:2107](../../electron/main/agent/host/codex/adapter.ts#L2107)).
Codex reports no background flag, elapsed time or token count per subagent.

Not built:

| Shown | Gap |
| --- | --- |
| A running clock | Items carry no timestamps; elapsed time is what the harness last reported. |

### Stopping one subagent

**Stop this subagent** sits in an active subagent's detail. It is shown only while the session runs and reports
`capabilities.stopSubagent`, so an older host, Pi, Antigravity and a session that is not running show no button. A click
sends the host op `{ op: 'subagent-stop', itemId }` (`agent:subagent-stop`). The button reads "Stopping…"
until the host answers. A refusal is shown next to it as an alert, and the subagent stays as it was. The
subagent's state changes only when the harness reports the end, never in the pane.

- **Claude.** `stopTask` of the subagent's task. The task id comes from the binary's `task_started`, so a
  subagent whose task is not reported yet, or that has ended, is refused. The end comes back as a
  `task_notification` with status `stopped`, shown as interrupted. The pane declares `perTaskStopAffordance` at
  initialize. That changes what Interrupt stops: the binary then spares running background agents and workflows.
  Interrupt still stops every background agent and workflow the pane shows no Stop for (from the binary's last
  `background_tasks_changed`, ambient tasks and shell tasks left out), as Interrupt did before. A subagent shown
  running keeps going and has its own Stop. In a view that attached again, Interrupt does not stop a background
  agent from before the attach that the pane does not show running, only one the view saw start. With a CLI that
  sent no set of live tasks, such an agent can still run while its row reads interrupted, and the pane offers no
  Stop for it. The first client that initializes a binary decides, so a binary
  started by an older app keeps the old Interrupt. The reverse gap: an older app that attaches to a binary this
  app started keeps its own Interrupt, which then spares the background agents and workflows.
- **Codex.** `turn/interrupt` of the current turn of each thread the `spawnAgent` call started. A subagent with no
  turn in progress (waiting, or done) is refused. A subagent that agent started on its own thread is not stopped
  with it.

## Alternatives

- **A dockable Subagents panel.** Rejected. A dock panel is not tied to a session: it needs a rule
  for which session it follows, a picker, and an answer for when a terminal tab is active. It can be
  hidden behind another panel or absent from the layout, where only a dock-tab badge speaks for it.
  It needs a new panel id and a layout migration, and adding a panel resizes its neighbours,
  including the terminal. The app retired its separate Agents dock panel for the same reasons. Its
  one advantage, a view across every session, is out of scope and partly covered by the tab marks.
- **A tray above the message box.** Rejected. It stacks under the transcript together with the
  request cards, the queued messages and the message box, which is where vertical space is shortest;
  in a short split the transcript is left a few lines. Its always-visible bar would put changing
  text next to where the user types. What it does well, awareness while closed, is covered by the
  header button and the marker.
- **Keep subagents inline, closed by default.** Rejected. It fixes the height only until a row is
  opened, gives no overview of several parallel subagents, and still has no place for a subagent
  that outlives its turn.
- **A subagent as its own tab in the strip.** Rejected. The strip holds sessions the user starts,
  messages and closes. A subagent takes no messages and cannot be closed, and a run of them would
  churn the strip.
- **No marker; the header button alone.** Rejected. The transcript would no longer say where, or
  that, work was handed off, and a failed subagent would leave no trace in the conversation.
- **A subagent stays a row of its card and only its steps move.** Rejected. A folded card hides the
  row, so a running or failed subagent would be invisible in the transcript in the common case.
- **List and detail side by side inside the area.** Rejected for the rail and sheet, which are too
  narrow for two useful columns; the stacked list-then-detail works at every width.

## Mockups

No mockup is committed with this record, by decision (see [Decisions Taken](#decisions-taken)). The
design was explored in session-local HTML mockups (three placements compared, then the chosen one in
every state below); they hold real project data and stay out of the repository. The state names in
[Flow](#flow) are the names the mockups use.

## Design Language Usage

Existing elements, from [docs/design/ui-design-language.md](ui-design-language.md) and the agent
pane: the surface, text, edge, accent, added, removed and warn colour roles; the status glyph set
and the glyph-plus-word rule; the activity card and its fold; the pre-formatted code block; the plan
block; the header button; the standard buttons; the request card; the tab strip's needs-you badge
and running ring; `--mono-size` fractions for text sizes.

New elements, recorded in the design-language record:

- **Marker line**: a one-line button in the transcript with a 2px left rule in the strong edge
  colour, dim text, state on the right, a chevron.
- **Count button**: a header button carrying a count and a state mark.
- **In-pane side area**: a complementary region that is a rail in a wide container and a sheet over
  the content in a narrow one.
- **Status row**: a two-line list row (glyph, title, status line, right-aligned meta).
- **Type chip**: a small outlined pill; dashed outline for "background".

## Flow

```mermaid
stateDiagram-v2
  direction LR
  [*] --> Closed
  Closed --> List: button, chord, marker (several)
  Closed --> Detail: marker (one), Show its steps
  List --> Detail: open row
  Detail --> List: Back, Escape
  Detail --> Detail: nested row, parent
  List --> Closed: button, Escape, close
  Detail --> Closed: button, close
```

| State | Mockup states | What is on screen |
| --- | --- | --- |
| Closed | `closed-running`, `closed-needs-you`, `closed-finished`, `closed-split` | Transcript with markers; header button with count and mark |
| List | `rail-list`, `rail-many`, `rail-many-all`, `rail-finished`, `sheet-list`, `sheet-split` | Active and Finished sections |
| Detail | `rail-detail-running`, `rail-detail-needs-you`, `rail-detail-failed`, `rail-detail-finished`, `sheet-detail-failed` | One subagent |

Transitions: every one is caused by the user and is immediate, with no animation. Opening the rail
narrows the conversation column; opening the sheet covers the transcript and changes nothing under
it. The selection, the list's scroll position and the Finished fold persist across closing and
reopening. A subagent changing state changes only glyphs, words and counts in place; it never causes
a transition. Loading, empty and error conditions of the pane itself (starting, not attached, ended)
follow the pane's existing treatments; the area shows the last view it has.

### Journeys

No project user-journey document exists, and by decision none is created for this design (see
[Decisions Taken](#decisions-taken)), so the journeys it serves are recorded here. Each is
implemented and its steps are exercised by component tests in a simulated DOM; none has been
walked through in the running app, and no captures exist (see [Verification](#verification)).

**Follow parallel subagents without losing the conversation.** The user asks for work that the agent
splits across three subagents. (1) Transcript: a marker appears under the run's card, "3 subagents ·
3 running"; the header button shows 3 and the ring. The conversation stays in view. (2) The user
activates the header button; the list shows three Active rows, each with its latest step. (3) Rows
move to Finished as they end; the marker and the button count down. Success: the agent's next
message arrives with the conversation still readable, and the button shows the total with no mark.

**Answer a subagent's request knowing what it is doing.** (1) A request card appears above the
message box with "From subagent *title*"; the button and the marker show the needs-you badge; the
tab mark and status-bar count behave as today. (2) The user activates "Show its steps"; the area
opens on that subagent, with the notice and its steps so far. (3) The user answers on the card,
which was never covered. Success: the subagent's row returns to running and the badge clears.

**Find out why a subagent failed.** (1) A marker reads "2 subagents · 1 failed · 1 done"; the header
button shows a cross and "1 failed". (2) The user activates the marker; the list opens with focus on
that run's first row; the failed row is in the Finished section with the first line of the error.
(3) The user opens the row; the detail shows the steps and the error block. Success: the cause is
read without the conversation having moved; the cross on the button is gone.

**Check on a background subagent after its turn ended.** Claude only; it rests on the background
data above, which is mapped from the SDK's types and not yet observed on a real background run.
(1) The turn ends; the pane reads "Ready" while the header button still shows 1 and the ring, and
the marker still says running. The tab's own mark stays idle: attention is unchanged by this design.
(2) The user opens the area; the row carries "background" and its latest step.
(3) When it finishes the harness starts a turn of its own and the agent reports. Success: the user
could tell at every moment that work was still running, and where.

## State Ownership

| State | Class | Survives |
| --- | --- | --- |
| Subagents, their states, steps, prompts, results | Shared: derived from the session view (`entries`, `pending`, `plans`), which the host, main and the renderer fold identically ([src/shared/agent/fold.ts:125](../../src/shared/agent/fold.ts#L125)) | Whatever the view survives: tab switch, unmount, reattach. Dropped with entries the view's cap drops, and on a conversation reset. |
| Needs-you on the tab, status bar, notification | Shared, published by main; unchanged | Unchanged |
| Area open or closed, selected subagent, Finished fold, unseen-failure mark | Surface-local, per session (project and agent). Held in a renderer store ([src/renderer/agent/subagentsAreaStore.ts:35](../../src/renderer/agent/subagentsAreaStore.ts#L35)), like the message draft, so it survives a tab switch and an unmount. | Not an app restart. Dropped when the tab is closed or its project is removed. A selection whose subagent is gone falls back to the list. |
| List scroll position | Surface-local, in the mounted pane | A tab switch (bodies stay mounted) and closing and reopening the area; not an unmount |
| Detail scroll position | Surface-local, in the mounted detail | Not leaving the detail |
| Rail or sheet | Derived from the pane's width; not state | n/a |

Nothing here is persisted to disk, sent to main, or written to a harness.

## Responsive Behavior

The area is responsive to the **agent pane's own width** (a container query on the pane, which
already is a container), never the window's, because the pane may be a tab body or one pane of a
terminal split.

| Pane width | Shift |
| --- | --- |
| 64rem and wider | **Rail**: a second column beside the conversation, full pane height below the header, 22rem to 32rem wide (about a third of the pane). The request cards and message box stay in the conversation column. |
| Under 64rem | **Sheet**: the area takes exactly the transcript's box, above the request cards and the message box, with a shadow on its lower edge. The transcript is covered, not resized. |
| Under 40rem | The header button drops its "Subagents" label and the word in "*n* failed": icon, count, mark. |
| Under 30rem | List rows drop the right-hand type and time column. |

Height: in the sheet the area keeps a minimum height of about 11rem. When the pane is too short for
that, the request-card stack gives up height first; it already scrolls. The list and the detail are
stacked at every width.

## Decisions Taken

Each was an open point of the recommended design; the recommendation was approved in every case.

1. **Placement.** In the pane, as rail and sheet. Not a dock panel, not a tray.
2. **Transcript trace.** One marker per run. Subagents are no longer rows of an activity card.
3. **Opening.** Never by itself.
4. **Scope and name.** Subagents only, named "Subagents". Background shell commands and monitors are
   not included.
5. **Harness data.** The background flag and a truthful state for background subagents are built,
   and elapsed time and tokens are shown where the harness reports them. Stop was built later (see
   [Stopping one subagent](#stopping-one-subagent)).
6. **Chord.** primary+Shift+B.
7. **Transcript text.** Subagent steps leaving the transcript's text (copy, search) is accepted.
8. **Evidence.** No mockup is promoted and no project user-journey document is created.

## Verification

Checked by automated tests: the selector
([src/shared/agent/subagents.test.ts](../../src/shared/agent/subagents.test.ts)), the pane's
markers, button, area, focus moves, request-card line and announcements
([src/renderer/agent/subagentsArea.test.tsx](../../src/renderer/agent/subagentsArea.test.tsx)), the
chord ([src/renderer/workspace/tabShortcuts.test.ts](../../src/renderer/workspace/tabShortcuts.test.ts)),
and both harness mappers
([electron/main/agent/host/claude/adapter.test.ts](../../electron/main/agent/host/claude/adapter.test.ts),
[electron/main/agent/host/claude/history.test.ts](../../electron/main/agent/host/claude/history.test.ts),
[electron/main/agent/host/codex/adapter.test.ts](../../electron/main/agent/host/codex/adapter.test.ts)).

Not checked, and to be confirmed in the running app:

- The rail and sheet layout, the width thresholds, the sheet's minimum height and the transcript
  following its end when the rail opens. The simulated DOM applies no container queries and no
  layout.
- A real Claude background subagent. The mapping follows the SDK's message types and the stored
  form of a task's end notice; neither was observed on a live run, which would cost harness quota.
- The reattach true-up against a real binary: that the installed CLI sends the set of live tasks after a
  repeated `initialize`, that a subagent's task id equals the `agentId` of its launch result, and the
  `agentId: <id>` line of a stored launch notice. All three come from the SDK's type documentation and were
  not observed.
- A real Codex subagent. The mapping follows the app-server's generated types.
- The spinner and ring under `prefers-reduced-motion`. **Copy result** ran only against a stand-in
  clipboard.
- **Stop this subagent** against a real harness: Claude's `stopTask` and the changed Interrupt, and
  Codex's interrupt of a child turn, ran only against the fake SDK and fake app-server in
  `adapter.test.ts`; the button in [src/renderer/agent/forkAndStop.test.tsx](../../src/renderer/agent/forkAndStop.test.tsx).

## Follow-ups

- **Stop this subagent** for a Codex subagent waiting for input (no turn to interrupt), and stopping
  the subagents a stopped one started.
- Whether a running background subagent should show on the tab's mark and in the status-bar count.
  Today the session reads idle once its turn ends.

## References

- Subagent selector, sections and fold: [src/shared/agent/subagents.ts](../../src/shared/agent/subagents.ts)
- Area (list and detail): [src/renderer/agent/SubagentsArea.tsx](../../src/renderer/agent/SubagentsArea.tsx)
- Marker, header button, state marks:
  [src/renderer/agent/SubagentParts.tsx](../../src/renderer/agent/SubagentParts.tsx)
- Open, selection, fold and unseen-failure state:
  [src/renderer/agent/subagentsAreaStore.ts](../../src/renderer/agent/subagentsAreaStore.ts)
- Transcript, activity rows and groups:
  [src/renderer/agent/Transcript.tsx](../../src/renderer/agent/Transcript.tsx)
- Pane layout, rail and sheet, chord, live region, scroll following:
  [src/renderer/agent/AgentPane.tsx](../../src/renderer/agent/AgentPane.tsx)
- Header: [src/renderer/agent/SessionHeader.tsx](../../src/renderer/agent/SessionHeader.tsx)
- Request cards: [src/renderer/agent/PendingCards.tsx](../../src/renderer/agent/PendingCards.tsx)
- Shared fold and item types: [src/shared/agent/fold.ts](../../src/shared/agent/fold.ts),
  [src/shared/agent/types.ts](../../src/shared/agent/types.ts)
- Subagent mapping per harness:
  [electron/main/agent/host/claude/mapper.ts](../../electron/main/agent/host/claude/mapper.ts),
  [electron/main/agent/host/claude/history.ts](../../electron/main/agent/host/claude/history.ts),
  [electron/main/agent/host/codex/mapper.ts](../../electron/main/agent/host/codex/mapper.ts),
  [electron/main/agent/host/codex/adapter.ts](../../electron/main/agent/host/codex/adapter.ts)

## Linked Documents

- [docs/DESIGN.md](../DESIGN.md) — master design document.
- [docs/design/ui-design-language.md](ui-design-language.md) — the design-language record this design extends.
- [docs/design/unified-tabs.md](unified-tabs.md) — tab strip, tab bodies, attention and shortcuts.
- [docs/design/agent-pane-controls.md](agent-pane-controls.md) — the old-host compatibility rules the harness data follows.
