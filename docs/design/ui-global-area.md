<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=design_breakout -->

# Per-Project Area And All Projects Area (UI Design)

## Summary

**Decided; the area and its Attention and Hosts panels are built.** The thirteen decisions are
under [Decisions](#decisions) and the four packages under [Phased Packages](#phased-packages). The
outer split, the area on the right holding the attention inbox, its toggle, chord, Layout menu
section and saved value, and the Hosts list panel are in the app. Docking the Logs view in the
area is **dropped**: the Logs view stays its own window and is not offered in the area. Two parts
are **follow-ups, not built**: the Bottom and Left side switch (the saved value already carries
the side, but no control offers it) and a panel of work across projects.

Today every dock panel belongs to the layout of one project: the workbench saves one layout per
project and per view, and a project switch replaces all of it. A panel whose content is about
every project, such as the attention inbox, therefore has to be docked again in each project and
is rebuilt on every switch.

The design splits the window body once, between the top bar and the status bar, into two areas:

- The **project area** holds the workbench exactly as it is today: the same panels, the same
  saved layouts per project and per view, the same Edit and Review views.
- The **All projects area** is a second, smaller dock beside it. Its content, arrangement, size
  and keyboard focus do not change when the active project changes. It holds the attention inbox
  and a Hosts list.

The area is hidden until the user shows it. It is remembered once for the whole app, in one new
saved value; no saved project layout is read differently, rewritten or versioned.

Names, sizes and the saved value's key below are the built ones for the area, Attention and
Hosts; anything for the side switch and work across projects is still a placeholder. What was checked and how is under
[What Was Verified](#what-was-verified).

## Diagram

Where the two areas sit and what each reads and saves.

```mermaid
---
config:
  layout: elk
---
flowchart TB
  subgraph win["Window"]
    TOP["Top bar<br/>tabs, Layout, Attention, area toggle"]
    subgraph body["Window body (one split)"]
      PA["Project area<br/>(workbench dock)"]
      GA["All projects area<br/>(second dock)"]
    end
    SB["Status bar"]
  end
  NAV["Active project"]
  PL[("Project layouts<br/>per project and view")]
  GR[("Area record<br/>one per user")]
  LED["Attention items<br/>(all projects)"]

  TOP -->|"select project"| NAV
  TOP -->|"show or hide"| GA
  NAV -->|"rebuilds"| PA
  PL <-->|"load, save"| PA
  GR <-->|"load, save"| GA
  LED --> GA
  GA -->|"jump"| NAV
```

The active project feeds only the project area. The All projects area reaches the active project
in one direction and only on a jump.

## Decision

### Parts

| Part | Where | What it is |
| --- | --- | --- |
| Project area | window body | Today's workbench dock, unchanged |
| All projects area | window body, right edge by default | A second dock for panels about every project |
| Sash | between the two areas | A 3px separator that resizes the All projects area |
| Area toggle | top bar, last control | Shows or hides the All projects area |
| Layout menu section | Layout menu | "All projects area": show, its panels, reset (a dock side choice is designed, not built) |
| Area label | right end of the area's first header row | The words "All projects" |
| Here tag | a row inside an all-projects panel | Marks a row that belongs to the project on screen |

### Structure

- The shell lays out, top to bottom: top bar, window body, status bar. The window body becomes
  one split of two children. The project area is the existing workbench component with no change
  to its behaviour; the All projects area is a second dock instance of the same themed dock host.
- **One outer split, two dock instances.** The two docks do not share groups, layouts or drag
  targets. The dock library refuses a drop that comes from another instance, so a panel cannot be
  dragged from one area into the other.
- **Dock side.** Right (default), Bottom or Left, chosen in the Layout menu. Top is not offered:
  the top bar is there. As built the body docks on the side the saved record names (right, bottom
  or left), but nothing in the app changes it yet: the Layout menu's side choice is a follow-up,
  so the area stays on the right.
- **Welcome screen.** With no project, the welcome takes the project area's place as it takes the
  workbench's place today. The All projects area stays available.

### Sizing

- The All projects area has a fixed size in pixels: a width on the right or left, a height at the
  bottom. The project area takes the rest. A window resize changes only the project area.
- Defaults: 340px wide, 240px tall. Minimums: 280px wide, 160px tall. The area never leaves the
  project area less than 720px wide or 360px tall; at the minimum window size (1024 by 640px) it
  is therefore limited to about 300px wide or 220px tall.
- The sash is dragged to resize; a double-click or Enter on it restores the default size. The two
  sizes (side and bottom) are remembered separately.
- **Showing and hiding are instant.** There is no slide. To the project area, showing, hiding or
  resizing the All projects area is a resize of its container, the same thing a window resize is
  today: the workbench scales its groups in proportion and each visible terminal reports its new
  size once. An animated width would report a new size on every frame.
- **Hidden means not laid out, still mounted.** A hidden area keeps its panels mounted (a Logs
  filter or a list position survives hiding) and takes no space. While hidden its box is 0 by 0,
  which is treated as no observation: nothing is sized from it and its arrangement is not saved.

### What lives in the All projects area

| Panel | State | Notes |
| --- | --- | --- |
| Attention | built | The inbox list as built, in its panel form |
| Logs | dropped | The docked form of the Logs view exists (`LogsDockPanel`) but is not offered anywhere |
| Hosts | built | The list half of the Hosts dialog; adding and editing stay in the dialog |
| Work across projects | follow-up | Ready and in-progress items of every connected project; needs its own design record |

What must never live there: Terminal, Content, Changes, Explorer, Workgraph, Task, Run and Notes.
Each of them shows one project's (or one location's) data and follows the active project. Placed
in the All projects area it would change on every project switch, which is what the area promises
not to do.

There is **no terminal or scratch pad** in the All projects area. A terminal belongs to a
project, a host and a directory; its size, its environment and its addressing are all keyed by
that project. A terminal outside any project would need a hidden project of its own.

Rules a panel must meet to be an all-projects panel:

1. Its content is the same whichever project is active. The active project may only change a
   mark on a row (the here tag) or an optional filter the user turned on.
2. Every row that concerns a project names it and carries its identity. An action on a row
   addresses that project explicitly and never "the active project".
3. It shows what it cannot see. A project or host it has no data for is named in a coverage line
   with the action that would fix it, as the inbox does today.
4. It has its own loading, empty and error states and never borrows a project panel's.

### How a panel gets its area

- A panel's area is fixed in the code: there are two registries, one per dock, and a panel is in
  exactly one. The user cannot move a panel between areas, and no setting changes it.
- All-projects panel ids are distinct from project panel ids. The registries that route keyboard
  focus and header actions to a panel are keyed by panel id across the whole window, so the
  all-projects Attention panel must not reuse the id of the project panel of the same name.
- **The existing project Attention panel stays.** A saved project layout that holds it keeps
  showing it, in this build and in an older one, and the layout is not rewritten. It is no longer
  offered as a project panel: the Layout menu lists it under "Panels of this project" only while
  the loaded layout holds it, so it can still be closed. The popover's Dock button opens the All
  projects area instead.

### Top bar, toggle and Layout menu

- **Area toggle.** A 24px icon button, the last control of the top bar, after Preferences. Its
  icon shows the dock side. It is a pressed-state button named "All projects area"; its tooltip
  gives the chord. It carries no count.
- **Chord.** ⇧⌘G (Ctrl+Shift+G elsewhere) shows the area and moves the keyboard into it; pressed
  again it hides the area and gives the keyboard back. Like the app's other chords it is ignored
  while a text field outside a terminal has focus or a modal dialog is open, and it works from a
  terminal or agent body.
- **Layout menu.** The Panels section is renamed "Panels of this project". A new section, "All
  projects area", follows it: "Show the area" (checked when shown, with the chord), one checked
  item per all-projects panel, "Dock side" with Right, Bottom and Left, and "Reset the area".
  As built the section has no "Dock side" item (the side switch is a follow-up).
  "Reset this view's layout" keeps its meaning and does not touch the area. The All projects
  section stays enabled when no project is open.
- **Attention button.** It stays, and it stays the only place the count is shown in the top bar.
  While the area is hidden, or shown without Attention as a visible tab, the button opens the
  popover as today. While the docked Attention list is on screen, the button and ⇧⌘A move the
  keyboard into the docked list instead (and back out when pressed again); no popover opens over
  a list that is already visible.
- **Closing the last panel** of the area hides the area. Showing it again with no panel restores
  Attention.

### Project-aware content

- The inbox keeps its three sections and their order. Switching projects does not reorder, filter
  or scroll the list.
- A row whose project is the one on screen shows its project name in the strong text role and a
  small **here** tag after the host chip. The word carries the meaning; weight only reinforces it.
- "This project only" stays a toggle of the list. It is the one control whose result changes with
  the active project, and it is off by default.
- **Jump.** Activating a row selects its project and window and focuses the waiting request, as
  it does today from the docked panel. The All projects area stays open and unchanged; the
  keyboard moves to the target. The status bar says where it went.
- Go to (⇧⌘P) is an overlay and is unaffected; its project jump leaves the keyboard in the area
  when it was there, as a project tab does. "Go to window" in the Logs window is the attention
  jump's path.
- Host state stays on host chips and in the status bar. The Hosts list repeats the
  dialog's rows; it adds no second source of host state. Each row states the host's own state,
  never the active project's, so a project switch changes nothing in it.

### Focus and keyboard

- Each dock owns which of its tabs is selected. Keyboard focus is in one area at a time. **Only
  the area that holds keyboard focus draws the accent line** on its selected tabs; the other area
  draws them with the neutral edge colour, so there is one visibly active group in the window.
- **A project switch does not take the keyboard out of the All projects area.** Today a switch
  restores the keyboard to the panel that project last had focused. That restore is skipped when
  focus is inside the All projects area at the time of the switch. A jump is the exception: it
  moves the keyboard to its target.
- The remembered focus of a project never names an all-projects panel: the area's dock does not
  write project focus memory.
- Hiding the area while it holds focus returns the keyboard to the element that had it before
  the area took it; if that element is gone, to the project area's active panel.
- Showing the area with the pointer (the toggle, the Layout menu) does not move the keyboard.
  Showing it with the chord, or with Dock from the popover, does.
- Ctrl+` still focuses the terminal from anywhere, including from the All projects area.
- Inside a panel, keys are the panel's own (the inbox: Up, Down, Enter, Delete).

| Chord | Action | Status |
| --- | --- | --- |
| ⇧⌘G | Show the All projects area and focus it; hide it and return focus | new |
| ⇧⌘A | Inbox: the popover, or the docked list while it is on screen | existing, extended |
| ⇧⌘J | Next window that needs you | existing, unchanged |
| ⌘1 to ⌘9 | Select project; focus stays in the All projects area if it was there | existing, amended |
| ⌘E, ⌘R | Edit and Review views of the project area | existing, unchanged |
| Ctrl+` | Focus the terminal | existing, unchanged |

### Interplay with the project area

- **Views.** Edit and Review switch the project area only.
- **Maximise.** A panel group's maximise fills the project area only; the All projects area stays
  where it is. Panels in the All projects area have no maximise control. Terminal pane zoom is
  inside a terminal and is unaffected.
- **Showing Content without moving focus** (a terminal's open command). The checks and the
  terminal size pin all act inside the project dock and are unchanged. When focus is in the All
  projects area, the project dock's own notion of its active group is whatever it last was; the
  reveal stays as conservative as it is today.
- **Full screen** changes nothing: the top bar keeps its height and the area its size.

### Persistence

- One new renderer value, `agent-cockpit:global-area:v1`, stored where the project layouts
  are stored. It holds: shown or hidden, the dock side, the two sizes, and the dock's own
  serialized arrangement.
- **Additive only.** No existing key is read differently, renamed, rewritten or deleted. The
  layout version is not bumped. The settings file gains no key.
- **An older build** does not know the value: it neither reads nor writes it, shows the workbench
  as before, and still shows a project Attention panel wherever a layout holds one. Returning to
  the new build finds the value as it was left.
- **First launch of the new build.** No value exists: the area is hidden, on the right, at the
  default size, holding Attention. Nothing on screen differs from the previous build except the
  toggle and the Layout menu section.
- **Unreadable or unknown content.** A value that cannot be parsed gives the defaults; it is
  replaced on the next save, not deleted. A panel id this build does not know (saved by a newer
  build) is left out of the arrangement on load; this loses a placement, never data.
- The area is saved on a change of its own arrangement, size, side or visibility, and never
  while its box is 0 by 0.

### States

| Surface | Loading | Empty | Error | Partial |
| --- | --- | --- | --- | --- |
| All projects area | restored from its record before first paint | hides itself when its last panel closes | unreadable record: defaults | not applicable |
| Attention (docked) | as built: "Checking agent sessions…" | as built: "Nothing needs you." | as built: reason and Retry | as built: coverage line per host or project not seen |
| Hosts | list from the store at once; "Reading hosts…" only before the first read | "No hosts yet", with Open Hosts… | per-row reason; an unreadable list: reason and Retry; a failed re-read keeps the rows with a line and Retry | per-row state |

### Accessibility

- Landmarks: the project area is the main landmark, named "Project workspace"; the All projects
  area is a complementary landmark named "All projects". The top bar and status bar keep their
  roles.
- The sash is a focusable separator with its orientation, current size, minimum and maximum.
  Arrow keys resize in 16px steps, Home and End go to the limits, Enter restores the default.
- The toggle states pressed or not and names the region it controls. Hiding the area returns
  focus as described under [Focus and keyboard](#focus-and-keyboard).
- The here tag is text. The focused area is conveyed by focus itself; the accent line only
  mirrors it.
- The count is still announced by the one existing live region in the status bar. A jump is
  announced there as today.
- Every control in the area is reachable by Tab in reading order; tab lists take one Tab stop.

## Alternatives

- **An always-visible rail with one fixed sidebar** (an icon per all-projects panel, each with
  its count; one panel open at a time). Rejected: it spends 40px of every project's width for
  good, shows one panel at a time, and duplicates the top bar's Attention button.
- **A bottom shelf whose tabs are pills in the status bar.** Rejected as the only form: it takes
  rows from the terminal, gives a tall list a short strip, and fixes the side. The bottom dock
  side keeps its good half (width for Logs).
- **One dock with a locked group for all-projects panels.** Rejected: a project switch loads a
  whole layout into the dock, which rebuilds every panel in it, so the "global" group would be
  rebuilt and re-placed by every project's saved layout; and every project layout would have to
  be rewritten to hold it.
- **An overlay drawer over the project area.** Rejected: it is not docked, it covers what the
  user is working in, and the popover already is the overlay form.
- **A separate window for all-projects panels.** Rejected as the first form: Logs already has
  one; the request is for an area in the same window. Nothing here prevents it later.
- **Letting the user drag any panel into either area.** Rejected: a project panel in the All
  projects area changes with the project.
- **Removing the project Attention panel from saved layouts.** Rejected: it rewrites saved
  layouts, and an older build would restore a layout the new build had changed.
- **Storing the area in the settings file.** Rejected: older builds drop keys they do not know
  when they save settings.
- **Grouping the docked inbox by project.** Not chosen now: the inbox orders by urgency across
  projects on purpose. It can be added as a view choice.
- **Hiding the area while a project panel group is maximised.** Not chosen: watching for requests
  while zoomed into a terminal is a main use; the chord hides the area in one press.

## Mockups

Mockup: [13-global-area](../../design/mockups/ux-revamp/13-global-area.html), part of the UX
revamp prototype and also section 14 of its
[review page](../../design/mockups/ux-revamp/review.html). It shows the problem as it is today,
the three layouts as switchable variants (A recommended; B and C are the rejected alternatives
below), Option A in detail (live frame, Layout menu, first launch, bottom side, stacked groups,
focus across a project switch, minimum window), and the decisions under
[Decisions](#decisions) with defaults as Agree, Change or Unsure answers with notes.
Placeholder data only.

## Design Language Usage

Used as is: the top bar and its buttons, the Layout menu and its labelled sections, the panel
group header with its tabs and right-end actions, the inbox row, the count and unread marks, the
host chip, the coverage line, the state block, the focus ring, and the colour roles.

New elements. The first build folded them into
[ui-design-language.md](ui-design-language.md) "All projects area", which is the record of them as
built; the list below is what was designed.

- **Area sash:** a 3px separator in `--color-edge-strong` between the two areas, `--color-accent`
  on hover and focus.
- **Area toggle:** a 24px icon button whose glyph shows the dock side; pressed form uses the
  `--color-elev` wash and the control edge.
- **Area label:** "All projects" in 10px capitals in `--color-dim` at the right end of the
  area's first header row, dropped first when the row is narrow.
- **Here tag:** the mini-tag pill with the word "here" in `--color-dim`, plus the row's project
  name in `--color-fg-strong`.
- **Focused-area accent rule:** a selected tab draws its accent line only in the area that holds
  keyboard focus; elsewhere it draws the line in `--color-edge-strong`.

## Flow

```mermaid
stateDiagram-v2
  [*] --> Hidden
  Hidden --> AreaFocused: chord, or Dock in the popover
  Hidden --> ProjectFocused: toggle or Layout menu
  ProjectFocused --> AreaFocused: click in the area, or inbox chord
  AreaFocused --> ProjectFocused: jump, terminal chord, click in project
  AreaFocused --> AreaFocused: project switch
  ProjectFocused --> ProjectFocused: project switch
  AreaFocused --> Hidden: chord or toggle
  ProjectFocused --> Hidden: chord, toggle, or last panel closed
```

`ProjectFocused` and `AreaFocused` are the two forms of the shown area.

| Transition | Trigger | What changes | What persists |
| --- | --- | --- | --- |
| Hidden to shown | chord, toggle, Layout menu, Dock | the project area narrows (or shortens) once; terminals report one new size | the area's arrangement and size from its record |
| Shown to hidden | chord, toggle, closing the last panel | the project area takes the whole body; focus returns | the area's panels stay mounted; its record keeps size and arrangement |
| Project switch, focus in the project | project tab, project chord | the project area loads that project's layout and restores its focused panel | the All projects area, untouched |
| Project switch, focus in the area | project tab, project chord | the project area loads that project's layout; here tags move | focus, selection and position in the area |
| Jump | Enter or click on a row | project and window are selected; focus moves to the request | the area stays open and unchanged |
| Dock side change (designed; not offered) | Layout menu | the area moves to the other edge at that side's remembered size | its arrangement |

No transition is animated.

### Journeys

No project user-journey document exists; as the other UI records do, the journeys are recorded
here. The build implements journeys 1, 2, 3 and 5 for Attention. Parts of journeys 1, 3 and 5 were
walked in the built app on isolated profiles (see What Was Verified); journey 2 is covered by
component tests only, and journey 4 (an older build) has not been run.

#### Keep every project's requests in view while working in one

A user runs agents in three projects and works in the first.

1. Top bar: the Attention button shows 3. They press ⇧⌘A and, in the popover, Dock.
2. The All projects area appears on the right with the Attention list; the keyboard is in the
   list. The terminal narrows once.
3. They click in the terminal and keep working. The list updates as agents ask and finish.
4. They press ⌘2. The project area shows the second project; the list does not move, and the
   here tags move to that project's rows.
5. Success: the same list, at the same position, is on screen in every project, with no docking
   per project.

Before the area, step 2 docked the list into the layout of the current project and view only, so
step 4 showed no list.

#### Answer a request in another project from the docked list

1. The list's "Needs you" section shows an approval for a window of another project.
2. The user clicks the row (or moves to it with the arrow keys and presses Enter).
3. The project area switches to that project, selects the window and focuses the approval card.
   The status bar says where it went. The list is still open; the row's project now reads "here".
4. They answer on the card. The row leaves the list and the count drops.

Before the area, the popover closed on the jump, and the project panel was gone after the switch
unless that project also had it docked.

#### Start the new build as an existing user

1. The window opens on the last project, looking as before. The area is hidden. One new icon
   sits at the right end of the top bar.
2. A project whose saved layout holds the Attention panel still shows it.
3. The user presses the toggle. The area opens with Attention. They close the old panel in that
   project when they no longer want both.
4. Success: no layout changed by itself, and nothing was lost.

#### Go back to an older build

1. The older build starts on the same profile. It shows every project layout as it was saved,
   including any project Attention panel. It has no All projects area.
2. The user works, then starts the new build again. The area is as they left it.

#### Give the terminal the whole window for a while

1. With the area shown, the user maximises the terminal's group. It fills the project area; the
   list stays beside it.
2. They press ⇧⌘G. The area hides and the terminal takes the full width.
3. They press ⇧⌘G again. The area returns at the same size with the same list position; the
   keyboard is in it; Ctrl+` returns to the terminal.

**Gaps against the requested outcome.** The build implements journeys 1, 2, 3 and 5 for Attention;
journey 4 is designed for (the new value is ignored by an older build, no saved layout changes)
but has not been run against an older build. The Hosts list is built too. Docked Logs was dropped;
the Bottom and Left side switch and work across projects remain follow-ups.

## State Ownership

| State | Class | Survives a project switch | Survives restart |
| --- | --- | --- | --- |
| Area shown or hidden, dock side, sizes, arrangement | shared, one per user, renderer storage | yes | yes |
| Which area holds keyboard focus | surface-local (the document's focus) | yes | no |
| Element to return focus to on hide | surface-local | yes | no |
| Selected tab per group in the area | part of the arrangement | yes | yes |
| Inbox items, seen flags | unchanged: main-owned | yes | as today |
| Inbox "This project only", selected row, scroll | surface-local to the docked list | yes | no |
| Project layouts, views, project focus memory, tab order | unchanged, per project | per project, as today | yes |
| Active project | unchanged: its one existing owner | not applicable | yes |

The area adds no project-keyed state and no second owner for anything that has one. It reads the
active project through one selector, for the here tag and the optional filter only.

## Responsive Behavior

The window is resizable down to its existing minimum of 1024 by 640px. The layout is responsive:

- **Window narrower than about 1200px.** As today the Layout, Attention and Hosts buttons keep
  icon and count only. The area toggle is already an icon.
- **Project area would fall under 720px wide (or 360px tall).** The All projects area gives up
  width (or height) first, down to its minimum; below that the window is at its own minimum. The
  area never becomes an overlay and never hides itself for lack of room.
- **Area narrower than about 300px.** The docked inbox uses its existing narrow form: the age is
  dropped first, then the origin line wraps under the title. The list's toolbar wraps to a second
  line. The area label is dropped from the header row.
- **Bottom side.** Rows keep the two-line form; the list scrolls. A wide table form for the
  bottom side is not designed.
- **Wide windows.** The area keeps its pixel size; the project area takes the extra width.

A hidden or collapsed panel never reports a size to a terminal; this design relies on that rule
and adds the hidden All projects area to what it covers.

## Phased Packages

Sizes: S (a day or two), M (about a week), L (more).

| Package | Content | Size | Review | State |
| --- | --- | --- | --- | --- |
| 1, area with Attention | The outer split; the area on the right with Attention; sash, toggle, chord, Layout menu section; the area record; focus rules; Dock retargeted; the project Attention panel kept but not offered | M | complex | built |
| 2, docked Logs and sides | Logs docked in the area; Bottom and Left sides; the problems indicator opens docked Logs when it is on screen | S | standard | docked Logs dropped; the side switch is a follow-up |
| 3, Hosts panel | Hosts list panel | M | standard | built |
| 4, work across projects | Work across projects | L | complex, after its own design record | follow-up, not started |

**The area with Attention (part 1), as built.** It is the minimum shippable part. As built, it differs from the text above in four
small ways: the saved value already carries the side, the bottom height (240px, at least 160px)
and the arrangement, and the window body lays out a Left or Bottom side read from it, but no
control offers either side (the side switch is a follow-up); the area's group header shows the "All projects" label
in every group, not only the first; the arrangement is saved only on a layout change while the
area is shown (until then a show restores the default, Attention); and the "here" tag is shown in
the docked list only, not in the popover. Its acceptance checks, each against the real dock
library where one is involved:

- a project switch leaves the area's panel instances mounted (same instances, not remounted);
- focus inside the area survives a project switch; a jump moves it;
- a drop from one dock onto the other is refused;
- showing, hiding and resizing the area never writes a 0 by 0 arrangement, and never changes a
  saved layout of any project other than the loaded one;
- a saved layout holding the project Attention panel renders it and is not rewritten;
- the two Attention panels (project and all-projects) can be on screen together without sharing
  a focus handler or a header slot;
- one size report per terminal for a show or a hide.

**The Hosts panel (part 3), as built.** The panel (id `all-hosts`, titled Hosts) is one more item in the Layout
menu's "All projects area" section, opened as a tab beside Attention; the default arrangement
stays Attention alone and the saved value keeps its shape. A row, from the one host store the
dialog and the host chips read, shows the host chip (its glyph and border carry the state), the
name, the state in words with its duration or failure reason, the address (with the resolved
target), the projects on the host and, from the windows on other hosts, the projects that have
windows there. The Connect, Reconnect and Disconnect action is the dialog's own, shared code, so
its confirm, its focus moves and its per-project failure line are the same; a polite region in the
panel announces the outcome. "Manage hosts…" in the panel's toolbar opens the Hosts dialog, where
adding, renaming, editing and removing stay; Show in Logs is on each row as in the dialog. The rows
take one Tab stop (the current row; Up, Down, Home and End move between rows) while each row's
controls stay in the Tab order; moving the keyboard into the panel lands on the current row. When
the area is narrow the row's action (two buttons while Disconnect asks) wraps under the host
name, which keeps at least 6rem and truncates with its full name as a title. It differs from the
text above in two small ways: the empty state's action is "Open Hosts…" (the dialog's own empty
state then offers Add host…), and the dialog's row does not list the projects with windows on the
host while the panel's does. Its acceptance checks: rows from the store only; a host's state
change shown while another project is active; no focus taken on a show, an update or a switch; a
switch with the keyboard on a row leaving it there; no project focus memory written; nothing saved
but the one area value.

**Interactions with other features.**

- *Panels by location (follow, pin, location chip).* The active project, the active window and
  the panel location are one navigation value. The All projects area reads the active project in
  one place and holds no per-project or per-location data. It and the workbench's project-switch
  effect are the two places a change to the switch must keep consistent.
- *Windows on other hosts (host chip on tabs, offline card, non-blocking project switch).* The
  jump from the docked list uses the one existing jump path, so it inherits the non-blocking
  switch. The Hosts panel derives hosts from windows as well as projects, so it shows hosts that
  only other projects' windows use.
- *Attention inbox.* The area changes where the list docks and what the button does while it is
  docked. The ledger, the items, the popover and the jump chord are unchanged.
- *Unified terminal strip.* Untouched. The All projects area holds no terminal, so the strip's
  rules about hidden bodies apply to it only as "a hidden area never sizes".
- *Go to.* An overlay; built since, no conflict.

**Risks.**

- Two docks in one window: two selected-tab marks and two activation event streams. Mitigated by
  the focused-area accent rule and by the area's dock never writing project focus memory.
- Focus restore on a project switch stealing the keyboard from the area. This is the behaviour
  the design most depends on; it is the first acceptance check.
- An all-projects panel that reads the active project for more than a mark would show another
  project's data after a switch. Mitigated by the four panel rules and a lint rule on the
  all-projects panel modules (the lint rule is not built; the area holds only Attention, which
  reads the active project only for the "here" mark, and Hosts, which reads none).
- A terminal resize on every show and hide. One per toggle, by design; no animation.
- A hidden dock measured at 0 by 0. Avoided as built: the area's dock is not built until the
  area is first shown, and no arrangement is saved while it is hidden or 0 by 0.
- Width at the minimum window: three project columns beside a 280px area are tight. The user
  chooses the area; the clamp keeps the project area at 720px.

## Decisions

All thirteen were agreed as recommended.

1. **Layout.** The window body is split once: a second, separate dock, the All projects area,
   beside the unchanged project workbench.
2. **Side and size.** Right by default, 340px wide, at least 280px; the project area is never
   narrower than 720px or shorter than 360px.
3. **First launch.** Hidden, for new and existing users.
4. **Controls.** A toggle at the right end of the top bar, ⇧⌘G (Ctrl+Shift+G), an "All projects
   area" section in the Layout menu, and Dock in the Attention popover, which opens the area.
5. **Content.** Attention first; then docked Logs and the Bottom and Left sides, a Hosts list, and
   work across projects after its own design. As built: Attention and Hosts; docked Logs dropped;
   the sides and work across projects are follow-ups. The saved value
   already carries the side and the arrangement. No terminal in the area.
6. **Focus.** A project switch leaves the keyboard in the area; only a jump moves it into the
   project. Ctrl+` still goes to the terminal.
7. **Attention while docked.** While the docked list is on screen, the Attention button and ⇧⌘A
   move the keyboard into the list (and back) instead of opening the popover; the button keeps
   the count.
8. **Project-aware rows.** Rows of the project on screen get a "here" tag and a bolder project
   name; the list never reorders, filters or scrolls on a switch. "This project only" stays a
   toggle, off by default.
9. **No cross-area drag.** A panel cannot be dragged from one area to the other.
10. **Existing layouts.** A project layout holding Attention keeps showing it: no saved layout is
    rewritten, `LAYOUT_VERSION` is not bumped, `migrateRetiredPanels` is untouched.
11. **Persistence.** One new localStorage value, `agent-cockpit:global-area:v1`; no `config.json`
    key. Older builds ignore it.
12. **Maximise.** Maximising a panel fills the project area only; the area has no maximise.
13. **Motion and size.** Show and hide are instant; the area has a fixed size the user drags.

## What Was Verified

- Read in the source: how the workbench saves and loads a layout per project and view, how it
  restores focus on a switch, how the Attention panel docks today, that the docked Logs body
  exists and is registered nowhere, and that the focus and header-action registries are keyed by
  panel id.
- Read in the dock library's source (4.13.1): a drag from another dock instance is refused by
  the root drop target, and a group target hands it to `onUnhandledDragOverEvent`, which nothing
  accepts; the area refuses it at the group seams too, as defence in depth.
- The area with Attention, component tests against real dock instances (`src/renderer/globalArea/globalArea.test.tsx`,
  `globalAreaWorkspace.test.tsx`, `src/renderer/shell/topBar.test.tsx`): the saved value's round
  trip, defaults and kept unknown fields; the size limits with a measured window body and the
  sash; hidden on first launch; the toggle, chord (not under a modal dialog), Layout menu and
  Dock; Reset; Attention routing while docked; the "here" tags with no reorder; the refused
  cross-dock drop (on the instance's own drop emitters); an existing project Attention panel
  rendered and not rewritten; maximise. In `globalAreaWorkspace.test.tsx` the project's terminal
  panel is a stand-in, so those tests cover only the workbench's own switch-time restore.
- The area with Attention, the real terminal and agent panels on a switch with the keyboard in the area
  (`tmux/controlAreaFocus.test.tsx`, `terminal/terminalAreaFocus.test.tsx`,
  `terminal/terminalOpenFocus.test.tsx`, `agent/agentPanes.test.tsx`,
  `agent/pendingAgentBodyFocus.test.tsx`): control mode, Cockpit mux and session-per-tab panels and
  views, and an agent pane and a pending agent tab, leave it in the area, still take it otherwise,
  and Ctrl+` still moves it. A first review found the terminals took it back on every switch; the
  guard (`mayTakeFocusAutomatically`) closed that. A second review added the wterm renderer's
  late focus (`tmux/paneRenderer/wtermAdapter.test.ts`) and, with "This project only" on, the
  keyboard staying on the list when a switch removes the focused row (`globalArea.test.tsx`).
- 49 key rules mutation-checked (each reverted, a test seen failing, restored), plus one sanity
  mutation.
- The area with Attention, built app with Playwright on temporary profiles and tmux sockets. Without a terminal:
  hidden on first launch with no second dock built; shown at 340px holding Attention, the project
  area narrowing from 1400px to 1057px in one step and the terminal panel resized once; hidden
  again in one step; ⇧⌘G moving the keyboard into the area; the value restored after a restart.
  With two local projects, each with a working terminal, on control mode and on session-per-tab:
  Cmd+2 and a project tab click from the area keep the keyboard there (the same run with the guard
  disabled fails both), a switch from the project lands it in the new terminal, Ctrl+` from the
  area reaches the terminal, and a project tab still drags to reorder with the keyboard in the
  area. No renderer errors. Run again on both backends after the second review with the final
  build (14 checks each, all passed), then with a build whose guard always allowed focus: on both
  backends exactly the Cmd+2 and tab-click checks failed (the terminal took the keyboard). The
  output and screenshots are kept outside the repository, in the worktree's `tmp/live-evidence/`
  (`<backend>-guarded.log`, `<backend>-guard-disabled.log`) and `tmp/global-area-shots/`
  (`switch-<backend>.png`, `switch-<backend>-guard-disabled.png`).
- Known gaps, documented and not fixed: the focus registry keeps one pending target for a panel
  whose handler has not registered (`workspace/panelFocus.ts`); if a terminal target is pending
  when the keyboard moves into the area, the terminal's focus override fires when it registers
  and takes the keyboard (tight timing only, not seen live). A switch chosen from the top bar's
  "N more" menu returns the keyboard to that menu's button, not to the area.
- The Hosts panel, component tests against a real area dock (`globalArea/globalHostsPanel.test.tsx`, and a
  switch beside the real workbench in `globalAreaWorkspace.test.tsx`): the Layout menu item, the
  saved value, every state, the row's content, the actions, the keyboard, and no focus taken; 28
  key rules mutation-checked. Not run in the built app: no live host was connected or reconnected
  from the panel, and its layout at the area's minimum width was not looked at.
- Not verified: Cockpit mux in the built app (its artifacts could not be built: the pinned terminal
  library needs Zig 0.16, the host has 0.17), an agent tab on screen during a live switch, a live
  terminal's size reports on a show or hide, the Left and Bottom sides, a pointer drag between the
  docks, a remote project, other platforms' chrome, whether ⇧⌘G clashes with a terminal program in
  use, and an older build on a profile holding the value.

## References

- Shell and top bar: [src/renderer/shell/AppShell.tsx](../../src/renderer/shell/AppShell.tsx),
  [src/renderer/shell/ProjectTabs.tsx](../../src/renderer/shell/ProjectTabs.tsx),
  [src/renderer/shell/LayoutMenu.tsx](../../src/renderer/shell/LayoutMenu.tsx),
  [src/renderer/shell/StatusRegion.tsx](../../src/renderer/shell/StatusRegion.tsx)
- Workbench, layouts and focus:
  [src/renderer/workspace/CockpitWorkspace.tsx](../../src/renderer/workspace/CockpitWorkspace.tsx),
  [src/renderer/workspace/Workspace.tsx](../../src/renderer/workspace/Workspace.tsx),
  [src/renderer/workspace/panels.tsx](../../src/renderer/workspace/panels.tsx),
  [src/renderer/workspace/layoutKeys.ts](../../src/renderer/workspace/layoutKeys.ts),
  [src/renderer/workspace/focusMemory.ts](../../src/renderer/workspace/focusMemory.ts),
  [src/renderer/workspace/panelFocus.ts](../../src/renderer/workspace/panelFocus.ts),
  [src/renderer/workspace/panelReveal.ts](../../src/renderer/workspace/panelReveal.ts)
- Attention as built:
  [src/renderer/attention/AttentionPanel.tsx](../../src/renderer/attention/AttentionPanel.tsx),
  [src/renderer/attention/AttentionButton.tsx](../../src/renderer/attention/AttentionButton.tsx),
  [src/renderer/attention/InboxList.tsx](../../src/renderer/attention/InboxList.tsx),
  [src/renderer/workspace/attentionJump.ts](../../src/renderer/workspace/attentionJump.ts)
- Hosts as built: [src/renderer/globalArea/GlobalHostsPanel.tsx](../../src/renderer/globalArea/GlobalHostsPanel.tsx),
  [src/renderer/hosts/HostConnectAction.tsx](../../src/renderer/hosts/HostConnectAction.tsx),
  [src/renderer/hosts/HostsDialog.tsx](../../src/renderer/hosts/HostsDialog.tsx),
  [src/renderer/hosts/hostsStore.ts](../../src/renderer/hosts/hostsStore.ts)
- Docked Logs body:
  [src/renderer/diagnostics/LogsDockPanel.tsx](../../src/renderer/diagnostics/LogsDockPanel.tsx)

## Linked Documents

- [docs/DESIGN.md](../DESIGN.md) — master design document.
- [docs/design/ui-design-language.md](ui-design-language.md) — the design-language record this design extends.
- [docs/design/ui-ux-revamp.md](ui-ux-revamp.md) — the top bar, Layout menu, panel group header and Logs view as built.
- [docs/design/ui-host-project-model.md](ui-host-project-model.md) — the attention inbox, hosts, the location chip and windows on other hosts.
- [docs/design/unified-tabs.md](unified-tabs.md) — the terminal strip and its hidden-body rules.
