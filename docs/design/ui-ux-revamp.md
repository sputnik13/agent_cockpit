<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=design_breakout -->

# UX And Styling Revamp (UI Design)

## Summary

**Implemented, with the differences listed under [Phased Packages](#phased-packages).** All
eighteen packages listed there are built; each "as built" list there names what was left out.
Where this record says "today", that is the app as it was audited, before the revamp. It is a
review of every screen with a concrete proposal for each. Later work changed some of the screens
again (the host and project model added Go to, the location chip, moving windows between projects
and the Hosts dialog's address edit; the All projects area added a second dock); where that
touches a list below it says so, and the records of that work are
[ui-host-project-model.md](ui-host-project-model.md) and [ui-global-area.md](ui-global-area.md).

The revamp keeps the app's identity: the same workbench layout, the same Solarized-based colour
roles, the same components. It changes four things:

1. **Foundations.** One type scale, three control heights, three corner radii, one focus ring,
   one icon set, and text colours that pass contrast checks.
2. **Less chrome, clearer labels.** One top bar, one header row per panel group, labelled
   controls, and the same loading, empty and error blocks in every panel.
3. **Preferences and Logs rebuilt.** Both are redesigned as their own packages.
4. **Colour schemes as data.** A scheme is one set of values for the same tokens. Seven schemes
   sit next to today's values (built in the "Colour schemes" package).

It is written to fit the approved host and project design
([ui-host-project-model.md](ui-host-project-model.md)): host chips, location chips, the Attention
button, the Hosts dialog and Go to are used as designed there, and each package below says whether
it should ship before, with or after that refactor.

Start with the review page: [review.html](../../design/mockups/ux-revamp/review.html). It shows
every screen in reading order with a feedback box under each.

**What was checked and how.** The audit read the renderer source and ran the built app from an
isolated worktree with a temporary profile and a local fixture project. The native agent pane,
remote hosts and the mux backend were audited from source only, not seen running. The mockups were
checked in one browser engine (Chromium).

## Diagram

How a colour scheme reaches every part of the app once schemes are data. Today the same colours
are written in seven places; the proposal has one record feed all of them.

```mermaid
flowchart LR
  REC["Scheme record<br/>(interface, syntax, terminal)"]
  SET["Preferences<br/>scheme + match system"]
  APPLY["Apply step<br/>(sets CSS variables)"]
  UI["Interface<br/>(Tailwind tokens, Dockview theme)"]
  SYN["Code colours<br/>(diff, raw, Markdown code)"]
  DIA["Diagrams<br/>(Mermaid, Graphviz)"]
  TERM["Terminals<br/>(xterm theme, copy overlay)"]
  WIN["Window background<br/>(main process)"]
  LOGS["Logs window"]

  SET --> APPLY
  REC --> APPLY
  APPLY --> UI
  APPLY --> SYN
  APPLY --> DIA
  REC --> TERM
  REC --> WIN
  APPLY --> LOGS
```

## Decision

### What is wrong today

Found in the audit; each item is addressed below.

- **Contrast.** At their lowest, body text measures 4.1:1, secondary labels 2.0:1,
  removed/error text 2.6:1 and field borders 1.2:1 against the surfaces they sit on. Placeholder text is the
  only label on several fields.
- **Drift.** Seven font sizes (9 to 14px), six corner radii, five control heights and three focus
  styles are in use. The agent pane uses rounder shapes than the rest of the app. Top-bar icons
  are emoji; pane and panel buttons are text glyphs.
- **Stacked chrome.** On macOS an empty 32px strip sits above the 36px project row. Each panel
  has a Dockview tab row, a header row that repeats the panel name, and a toolbar. The terminal
  has a panel tab, the window strip and a pane toolbar.
- **Clipped toolbars at the default width.** The Content mode switch cuts off "Rendered" and
  hides "Raw". The Workgraph state filter wraps and its search field collapses to a sliver. The
  Changes panel's Worktree and Diff target selects render as small empty boxes.
- **Ambiguous labels.** Content has two controls labelled "Diff" (a highlight checkbox and a
  mode). Workgraph shows raw status values such as `in_progress`.
- **Missing states.** A terminal whose backend cannot start is a blank panel. Run shows
  "Starting run window…" and little else. First run is a one-line hint in the tab row.
- **Preferences** and **Logs**: see their sections.

### Foundations

These are extensions to the design language. Each is the smallest set that removes observed
drift; nothing is added for a case that does not occur. All are shown on
[00-foundations](../../design/mockups/ux-revamp/00-foundations.html).

| Element | Decision | Why |
| --- | --- | --- |
| Type scale | Five sizes: 10 (badges, key caps), 11 (section labels, status bar), 12 (controls, descriptions), 13 (body, rows, tabs), 15 (dialog titles). Nothing below 10px. Code and terminal text keep the user's font and size. | Replaces seven ad hoc sizes, two of them under 10px. |
| Text roles | Four: strong (titles, selected rows), primary, secondary (labels, metadata, placeholders), hint (disabled and decoration only). | Today one grey does three jobs and placeholders use the hint colour. |
| Spacing | Steps of 4px (4, 8, 12, 16, 24). A rule, not new tokens. | Removes off-grid paddings. |
| Control heights | 24 (toolbar), 28 (form fields, dialog buttons), 32 (primary action in an empty state or welcome). | Replaces five heights. |
| Corner radius | 3 (chips, badges), 5 (controls, cards; today's value), 8 (dialogs, menus, composer). Full round only for dots, switches and count badges. | Replaces six radii; brings the agent pane in line. |
| Elevation | Two shadows: menus and popovers; dialogs. One scrim colour behind dialogs. | Today each overlay sets its own. |
| Focus ring | One: 2px outline in a dedicated focus colour, 1px offset (inset on rows and tabs). | Replaces three treatments and controls with none. |
| Icons | One 16px stroke set. The agent pane's set moved to the shared UI folder ([src/renderer/ui/icons.tsx](../../src/renderer/ui/icons.tsx)), gained the missing glyphs, and replaces emoji and text glyphs everywhere. Every icon-only button has a tooltip and an accessible name. | No new dependency; one look. |
| Motion | 120ms for hover and press, 160ms for menus and dialogs opening; none when the system asks for reduced motion. | Today transitions are set per component. |
| Layers | Panels 0, sticky bars 10, popovers and menus 30, dialogs 40, toasts 50. | Names the order that already exists. |
| Density | No compact/comfortable switch. | Rows are already compact (26px); no observed need. See [Alternatives](#alternatives). |

New colour tokens (values per scheme are in
[schemes.json](../../design/mockups/ux-revamp/schemes.json)):

- `--color-fg-strong`: titles, selected rows, the value being read.
- `--color-on-accent`: text on an accent fill. Today it is hard-coded white, which fails on a
  light accent.
- `--color-control-edge`: borders of fields, switches and segmented controls, at 3:1.
- `--color-focus`: the focus ring, at 3:1 against every surface.
- `--color-host-1` to `--color-host-4`: the host identity hues the host design introduced, now
  per scheme.
- `--color-scrim`: the dialog backdrop.
- `--syn-keyword`, `--syn-string`, `--syn-number`, `--syn-comment`, `--syn-function`,
  `--syn-type`, `--syn-constant`: code colours.
- The terminal palette (16 ANSI colours, foreground, background, cursor, selection, selected
  text) as part of the scheme record.

Washes (selected row, badge fill, diff line) are computed from a role colour with `color-mix`
instead of 23 hard-coded translucent values, so they follow the scheme.

### Top bar, project tabs and status bar

Mockup: [01-main-window](../../design/mockups/ux-revamp/01-main-window.html) (with a re-creation
of today for comparison).

- The empty title strip and the project row become **one 36px top bar**. Project tabs sit in the
  window's drag area beside the window buttons; the bar's empty space still drags the window.
- "View", "Panels" and "Reset" become one **Layout menu**: view presets as a checked group with
  their existing shortcuts, column widths, panel toggles as checkboxes, and "Reset this view's
  layout…" last.
- Buttons use the shared icons. Attention, Hosts and Go to are as the host design defines them.
- The **status bar** keeps host, branch and directory on the left. On the right it gains a
  **problems indicator**: a count of warnings and errors since the window opened; clicking it
  opens Logs filtered to those levels. The app name is removed from the bar.
- Project tabs that do not fit move into an overflow menu. A project that needs the user is kept
  visible in preference to a quiet one.

### Panel groups

- **One header row per group, 32px.** Dockview's tabs stay on the left; the active panel's
  actions render at the right end of the same row. The header row that repeats the panel name is
  removed.
- A panel that needs a location or filters gets **one slim bar** under the header, and only then.
- When a group is narrower than its tabs plus actions, the actions collapse into the overflow
  menu and a segmented control becomes a select showing the current value. Nothing is clipped.

### Window strip and terminal

Mockup: [02-terminal](../../design/mockups/ux-revamp/02-terminal.html).

- Pane actions (split right, split down, zoom, refresh) move to the right end of the window
  strip. The separate pane toolbar is removed.
- **Refresh** keeps click and shift-click and gains a menu that names the two actions: "Redraw
  this tab" and "Reload from tmux", each with one line on what it does.
- The active pane of a split is marked by a line along its top edge and a small floating label
  (pane number, program, size). The label is an overlay: it takes no rows, so the size reported to
  tmux is unchanged. The status bar also names the active pane.
- **Backend cannot start:** an error block with the reason and three actions (use the other
  backend, open Logs, open Terminal settings) replaces the blank panel.
- **Host offline:** the tab stays; the last screen is kept and dimmed under the host design's
  offline card.
- Tabs: rename in place (double-click), a tab menu with labelled items and a separated "Close
  window", and an overflow list that puts windows needing the user first.

### Native agent pane

Mockup: [03-agent-pane](../../design/mockups/ux-revamp/03-agent-pane.html).

- Transcript and composer use the **whole pane width**. A reading-width cap of about 760px was planned and built in the "Agent pane polish" package, then removed on request: there is no maximum width.
- The header states harness, title, host chip, directory, state in words, and context use.
- Tool calls are single collapsed rows with a result word. The Subagents area keeps its approved
  design ([ui-subagents-area.md](ui-subagents-area.md)) and takes the shared row, badge and icon
  styles.
- The **approval card** names what will run, on which host and in which directory, and spells
  out each choice ("Allow once", "Always allow for this session", "Deny", "Deny and say why…").
- **Model, effort and permission pickers** become menus with one line of description per choice
  and a note that the choice applies to this session only. They stay controls for the running
  session and write nothing to the harness's own configuration
  ([agent-pane-controls.md](agent-pane-controls.md)).
- "Skip all approvals" is set apart in the menu and asks for confirmation.
- A **"Jump to latest"** pill appears when the reader has scrolled up and new output arrives.
- The composer uses the 8px radius and the shared button; its hint line names the send, new-line
  and command keys.
- States (starting, restoring, ended, approval to start in a directory) use the shared state
  block with one next action each.

### Changes and Explorer

Mockup: [04-changes-explorer](../../design/mockups/ux-revamp/04-changes-explorer.html).

- The Worktree and Compare selects carry their label inside the control ("Worktree main",
  "Compare with HEAD").
- The existing status filter (all, changed, untracked) becomes chips with counts; the list is
  grouped under the same headings; staged files keep a "staged" tag.
- File names are brighter than their directories. Each row shows the size of its change.
- Explorer gains a filter field with match highlighting and change marks on files and folders.
- Both panels get a footer line with totals and "updated just now".
- Row menus keep today's items with section separators.

### Content viewer

Mockup: [05-content](../../design/mockups/ux-revamp/05-content.html).

- The **Diff / Rendered / Raw** switch moves into the group header and is never clipped.
- The highlight checkbox is renamed **"Highlight changes"**. Wrap, Fold and Highlight move into
  one **View menu**; Download stays a button.
- One bar under the header: file, host chip, change state, what it is compared with, and
  **previous / next change** with a "Change 1 of 3" count.
- Rendered Markdown marks changed blocks with a bar and a word ("Changed", "Added"), as the
  rendered-diff design already defines.
- **Diagrams take their colours from the scheme.** Today Graphviz draws a white box and Mermaid
  black fills on the dark theme.
- A file that cannot be shown gets the shared state block naming Download.

### Workgraph and task detail

Mockup: [06-workgraph](../../design/mockups/ux-revamp/06-workgraph.html).

- The view switch (Tree, Graph, List, Columns) becomes icons with tooltips; the active one shows
  its name.
- State filters are chips with counts in one row; less common states sit under "More". Search is
  a field of fixed width.
- **Statuses are words with an icon:** Ready, In progress, Waiting on 1, Blocked, Done, 2 open
  children. A status the tracker does not know stays visible as "Other: value" with a warning
  mark. The mapping from stored status to state is unchanged.
- In the graph an arrow reads "blocks" and points at the bead that waits; the legend says so.
- **Task detail** reads as a document with a 680px reading width: type and id, title, a row of
  state and metadata, then Description, Depends on, Blocks, Comments. "Close bead…" is a normal
  button in the group header; other lifecycle actions are in its menu.

### Run and Notes

Mockup: [07-run-notes](../../design/mockups/ux-revamp/07-run-notes.html).

- **Run:** a labelled command field with recent commands, Run/Stop, and a state line (running or
  finished, exit code, duration, last run).
- **Notes:** grouped by file, with an Open/Resolved filter, a text filter, and line references.
- Both get empty states that say what the panel is for.

### Dialogs, menus and shared states

Mockup: [08-dialogs-menus-states](../../design/mockups/ux-revamp/08-dialogs-menus-states.html).

- **Dialog anatomy:** fixed title row with a close button, scrolling body, fixed footer with the
  main action on the right. Today the dialog has no maximum height and does not scroll.
- **Fields:** a visible label above, help below, an error in place of the help. Placeholder text
  is an example, never the label. Shown on "Add a host", which today is four unlabelled boxes.
- **Destructive confirm:** a title that asks the question, a list of what will end or be lost, a
  button that says what it does ("End 5 windows and switch"), and focus on the safe choice.
- **Menu anatomy:** section labels, check marks, shortcuts, submenus, two-line items, disabled
  items with a reason, and a separated destructive item.
- **State blocks:** one component for loading, empty, filtered with no match, error and host
  offline, with the same layout everywhere: icon, one line that says what happened, one line of
  detail, one or two actions. An error offers "Show in Logs" when the Logs window holds an entry
  for it.
- **Toasts** confirm a saved change and offer Undo where the action can be undone.

### First run

Mockup: [09-first-run](../../design/mockups/ux-revamp/09-first-run.html).

A new profile opens on a welcome with two first actions (open a local folder, add a host) and a
**setup check** listing the tools the app starts by name, whether each was found, and what a
missing one affects. The same screen is the empty state of a window with no project. The host
design's one-time upgrade screen is separate and unchanged.

### Preferences redesign

Mockup: [10-settings](../../design/mockups/ux-revamp/10-settings.html).

**Problems today**
([src/renderer/settings/SettingsDialog.tsx](../../src/renderer/settings/SettingsDialog.tsx)):

1. One flat list of about 27 controls with no grouping, search or navigation.
2. The dialog is taller than the window and does not scroll; its title and last section are cut
   off at the default window size.
3. Help exists only as a hover tooltip on dotted-underlined labels.
4. Raw checkboxes, number inputs of three widths and selects are mixed without alignment.
5. Number fields save on every keystroke, so typing a new memory limit saves each intermediate
   value on the way (the first digit alone is saved as the limit).
6. Destructive items (the backend switch that ends terminals, "Shut down Cockpit mux") sit
   between font and scrollback.
7. Nothing says which changes apply now, on the next connect, or only to new sessions.
8. A failed save is swallowed; the control keeps showing the unsaved value.
9. No way to see what differs from the defaults, and no reset.
10. Everything is global, though the memory and process limits are per host in effect.

**Design**

- **Two-pane dialog**, about 940 by 640px, scrolling body. Categories on the left: Appearance,
  Terminal, Agents, Panels, Hosts and limits, Keyboard, Maintenance.
- **Search** at the top finds settings by name, description and former name, across categories.
  Results list the category of each hit; the category list shows hit counts; no match has its
  own state with "Clear search".
- **Row anatomy:** name, description always visible, control on the right. Switches show "On" or
  "Off" in words.
- **Tags** on the name say when a change applies: "Applies on next connect", "New sessions
  only", "Rebuilds terminals now", "Experimental".
- **Changed from default:** a dot before the name and a "Reset" link.
- **Number fields** save on Enter or on leaving the field, show their unit, and refuse
  out-of-range values with a message that says the old value is still in force.
- **Font size** is a stepper: a number field with minus and plus buttons in 1 px steps, from 10 to 24 px,
  with Reset to the default. It replaces today's fixed list (10 to 16, 18, 20), which has no step between
  16 and 18 and nothing above 20. The stored value keeps its 8 to 32 range, so a value set earlier or by
  editing the settings file still works; the field shows it and the buttons step from there.
- **Footer status:** "All changes saved", or "Could not save" with Retry; the path of the
  settings file with "Reveal".
- **Scope:** one global default, plus per-host overrides for the limits that are per host in
  effect (memory, processes, idle disconnect). The override table says which value is in force.
  There is no per-project layer: nothing today varies by project, and the host design moves the
  remaining per-project facts to windows and hosts.
- **Dangerous settings:** the terminal backend is changed with a button that opens a confirm
  listing the windows that will end (switching to Cockpit mux also lists the tmux control session of
  each connected remote project, which main ends at once; the rest of each host's other backend still
  ends at that host's next connect, after its own confirm). Shut down, "Forget approved directories" and "Reset all
  preferences" live in a danger zone under Maintenance, each behind a confirm.
- **Approved directories** are a readable list (host chip, directory, harness) with Remove. They
  are still changed only through the main-process consent channel.
- **Keyboard** is a read-only list of the app's shortcuts.

| Category | Settings |
| --- | --- |
| Appearance | Colour scheme, match the system, font, font size, diagram width |
| Terminal | Panels follow the terminal's directory, Byobu-style keys, scrollback, keep scrollback, backend, renderer; Advanced: pause mode, format subscriptions, predictable session names |
| Agents | Notify when an agent needs me, end idle sessions after, default permissions, approved directories |
| Panels | Show Run panel, show hidden files in Changes, wrap long lines, highlight changes in rendered view, default Content mode, largest file to fold, Workgraph columns |
| Hosts and limits | Disconnect an idle host after, memory limit, process limit, per-host overrides |
| Keyboard | Shortcut list |
| Maintenance | Settings file, log files, danger zone |

### Logs redesign

Mockup: [11-logs](../../design/mockups/ux-revamp/11-logs.html).

**Problems today**
([src/renderer/diagnostics/LogViewerBody.tsx](../../src/renderer/diagnostics/LogViewerBody.tsx),
[electron/main/logger.ts](../../electron/main/logger.ts)):

1. A flat list with no search, no filter and no way to pick levels.
2. Three levels only; an entry is a time, a level, a free-form context and a message.
3. Ids instead of names; the message repeats its context; long lines break mid-word.
4. The window holds the newest 1000 entries, although a rotating log file is kept on disk.
5. Entries logged by the main window never reach it.
6. The window ignores the theme and font settings, and colours two levels with fixed values.
7. "Clear" has no undo; "Copy all" gives no feedback.
8. Nothing links an entry to the host, project or window it is about.

**Design**

- **Name:** "Logs" everywhere (button, window title, panel, shortcut text).
- **One view, two homes:** its own window (as today), or docked as a panel. Same component.
- **Entry shape:** time, level (error, warn, info, debug), a stable source name (connection,
  terminal, helper, agent, watch, settings, renderer), an optional scope (host, project, window,
  session), an event name, a message, and named fields. Entries from the main window are sent to
  the main process and join the same stream.
- **Rows are columns:** time, level as word and icon, host chip, source, message, and a project
  tag. Identical consecutive entries collapse into one row with a count.
- **Toolbar:** search, level chips with counts (Debug off by default), filter chips for Host,
  Project, Source and Time, Follow, Wrap, Copy, Export, and a menu with "Reveal log file" and
  "Clear view" (with Undo).
- **Host strip:** each host with its state and its count of problems; clicking one filters to it.
- **Details:** selecting a row opens its fields and actions: "Filter to this host", "Go to
  window", "Open Hosts", "Copy entry". Selecting pauses Follow; a pill shows the number of new
  entries and resumes it.
- **History:** the view keeps more entries in memory and offers "Load earlier entries from the
  log file".
- **Copy and Export** replace the home directory with `~` by default; a checked menu item turns
  that off.
- **Entry points:** the status bar's problems indicator, "Show in Logs" on every error block and
  toast, the host design's offline card and Hosts dialog. Each opens Logs already filtered, with
  a line that says what is shown and "Show everything".
- **Keys inside the view:** `/` search, arrows move, Enter opens details, Escape closes them.
- **States:** loading earlier entries, no entries yet, filter matches nothing (with "Clear
  search" and "Search the whole log file"), log file unreadable.
- The Logs window applies the scheme and font like the main window.

### Colour schemes

Mockup: [12-schemes](../../design/mockups/ux-revamp/12-schemes.html); the review page has a
switcher that re-themes every frame.

A scheme is **data**: one record of values for the tokens above. Adding a scheme adds no CSS.

| Scheme | Kind | Source | Who it suits |
| --- | --- | --- | --- |
| Solarized Dark | dark, proposed default | Solarized, tuned | Today's look with text, borders and status raised until they pass contrast. |
| Solarized Light | light | Solarized, tuned | Bright rooms and daytime. |
| Graphite | low-saturation dark | original | Long sessions; people who find a tinted background tiring. |
| Nord | cool dark | Nord (public palette) | People who use Nord in their editor and terminal. |
| Gruvbox Dark | warm dark | Gruvbox (public palette) | Evening work; people who prefer warm tones. |
| GitHub Light | light | GitHub's public light colours | Reading diffs; bright rooms. |
| High Contrast | high contrast | original | Low vision, sunlight, projectors. Text at 7:1 or better. |
| Solarized Dark (classic) | dark | Solarized, today's exact values | People who prefer the original soft palette. Does not pass text contrast. |

Core values (the full records, with syntax and terminal colours, are in
[schemes.json](../../design/mockups/ux-revamp/schemes.json)):

| Token | Sol. Dark | Sol. Light | Graphite | Nord | Gruvbox | GitHub Light | High Contrast | Classic (today) |
|---|---|---|---|---|---|---|---|---|
| `bg` | `#002b36` | `#fdf6e3` | `#1b1d20` | `#2e3440` | `#282828` | `#ffffff` | `#000000` | `#002b36` |
| `panel` | `#073642` | `#eee8d5` | `#222528` | `#343b48` | `#32302f` | `#f6f8fa` | `#0b0b0b` | `#073642` |
| `elev` | `#0d4150` | `#ddd6c1` | `#31353b` | `#434c5e` | `#504945` | `#e6eaef` | `#262626` | `#0d4150` |
| `fg-strong` | `#eee8d5` | `#073642` | `#eceef1` | `#eceff4` | `#fbf1c7` | `#010409` | `#ffffff` | `#93a1a1` |
| `fg` | `#c3cdcb` | `#2f444b` | `#c5c9cf` | `#d8dee9` | `#ebdbb2` | `#1f2328` | `#ffffff` | `#93a1a1` |
| `dim` | `#9ba9a9` | `#4a6067` | `#969ea8` | `#b3bccd` | `#c8b8a3` | `#59636e` | `#d0d0d0` | `#586e75` |
| `muted` | `#586e75` | `#93a1a1` | `#666d76` | `#6d7a94` | `#7c6f64` | `#818b98` | `#a6a6a6` | `#43585f` |
| `accent` | `#45a4ed` | `#0068a5` | `#7aa2d6` | `#88c0d0` | `#88aa9d` | `#0969da` | `#6cb6ff` | `#268bd2` |
| `on-accent` | `#002b36` | `#fdf6e3` | `#1b1d20` | `#2e3440` | `#282828` | `#ffffff` | `#000000` | `#ffffff` |
| `edge-strong` | `#1c5565` | `#cabf9f` | `#3a3f46` | `#4c566a` | `#504945` | `#d0d7de` | `#9a9a9a` | `#164b5a` |
| `control-edge` | `#538696` | `#748181` | `#717985` | `#7f8da6` | `#928374` | `#818b98` | `#c8c8c8` | `#164b5a` |
| `added` | `#a3b83a` | `#525e02` | `#8fb573` | `#b1cd9a` | `#babd29` | `#00732c` | `#56d364` | `#859900` |
| `removed` | `#fe897c` | `#af0010` | `#eb857e` | `#ffafb4` | `#ff9a88` | `#c20a23` | `#ff7b72` | `#dc322f` |
| `warn` | `#d3a738` | `#715500` | `#d6a85c` | `#ebcb8b` | `#fabd2f` | `#875a03` | `#ffab45` | `#b58900` |

Public palettes were adjusted only where a role failed its target: the hue is kept and the
lightness moved until the role passes. Terminal ANSI colours keep each palette's canonical values
except where a colour fell under 3:1 on the terminal background.

**Contrast check.** Lowest measured ratio per role, against every background the role is drawn
on. Text targets WCAG AA (4.5:1); interface parts and the focus ring target 3:1. Bold marks a
failure. Only today's values fail.

| Role (lowest ratio found) | Sol. Dark | Sol. Light | Graphite | Nord | Gruvbox | GitHub Light | High Contrast | Classic (today) | Target |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| Primary text | 6.8 | 7.0 | 7.4 | 6.3 | 6.4 | 13.0 | 15.1 | **4.1** | 4.5:1 |
| Strong text | 9.0 | 8.9 | 10.6 | 7.4 | 7.7 | 16.9 | 15.1 | **4.1** | 4.5:1 |
| Secondary text | 4.5 | 4.5 | 4.5 | 4.5 | 4.5 | 5.0 | 9.8 | **2.0** | 4.5:1 |
| Accent as text | 4.5 | 4.5 | 5.3 | 5.0 | 4.5 | 4.6 | 8.4 | **3.3** | 4.5:1 |
| Text on accent fill | 5.5 | 5.5 | 6.4 | 6.2 | 5.8 | 5.1 | 9.7 | **3.6** | 4.5:1 |
| Added | 5.5 | 5.3 | 6.1 | 5.7 | 5.7 | 5.3 | 9.3 | **3.8** | 4.5:1 |
| Removed | 5.3 | 5.6 | 5.5 | 5.7 | 5.6 | 5.5 | 7.1 | **2.6** | 4.5:1 |
| Warn | 5.4 | 5.3 | 6.5 | 6.4 | 6.8 | 5.3 | 9.6 | **3.8** | 4.5:1 |
| Status word on its badge wash | 4.5 | 4.5 | 4.5 | 4.5 | 4.5 | 4.5 | 6.0 | **2.6** | 4.5:1 |
| Count badge text | 6.6 | 6.4 | 7.7 | 7.9 | 8.6 | 6.0 | 11.1 | 4.6 | 4.5:1 |
| Host hues as text | 4.5 | 4.5 | 5.4 | 4.5 | 4.5 | 4.5 | 9.2 | **2.6** | 4.5:1 |
| Syntax colours | 5.0 | 5.1 | 5.2 | 5.5 | 5.3 | 5.4 | 9.0 | **2.4** | 4.5:1 |
| Primary text on diff lines | 7.1 | 7.3 | 7.9 | 6.8 | 8.0 | 12.2 | 17.3 | 4.6 | 4.5:1 |
| Syntax on diff lines | 4.5 | 4.5 | 4.5 | 4.5 | 4.5 | 4.5 | 8.0 | **2.3** | 4.5:1 |
| Terminal text | 5.6 | 4.9 | 10.1 | 9.2 | 10.7 | 15.7 | 21.0 | 5.6 | 4.5:1 |
| Terminal selected text | 9.0 | 10.6 | 8.5 | 7.4 | 7.7 | 15.6 | 8.4 | **4.1** | 4.5:1 |
| Control border | 3.0 | 3.0 | 3.2 | 3.0 | 3.1 | 3.0 | 10.8 | **1.2** | 3:1 |
| Focus ring | 4.1 | 4.1 | 4.6 | 4.3 | 3.4 | 4.2 | 10.5 | 3.0 | 3:1 |
| Accent indicator | 4.1 | 4.1 | 4.6 | 4.3 | 3.4 | 4.2 | 7.0 | 3.0 | 3:1 |
| ANSI colours, 14 of 16 | 3.0 | 3.0 | 5.8 | 3.0 | 3.0 | 3.2 | 8.3 | **2.7** | 3:1 |
| Hint and disabled | 2.2 | 2.0 | 2.7 | 2.3 | 2.3 | 3.0 | 7.4 | 1.6 | none |

Notes on the table: ratios are rounded down. "ANSI colours, 14 of 16" leaves out the two
colours that are near the background by definition (black and bright black on dark schemes,
white and bright white on light ones). Hint and disabled text is exempt from the text target and
is never the only carrier of information. Programs running in a terminal choose their own colour
pairs; the check covers each ANSI colour on the scheme's terminal background only.

**Status never depends on colour alone** in any scheme: every state has a word, a letter or a
shape (change letters, state words, dashed and dotted host chips, plus and minus signs in diffs).

**How it works in the app**

- **Where it is chosen:** Preferences, Appearance. Scheme cards show a small live sample.
- **Following the system:** a "Match the system" switch with one light and one dark scheme to use.
- **Global, not per window.** The Logs window follows the same scheme. One setting keeps the app
  coherent and avoids a second place to look when colours seem wrong.
- **Interface:** an apply step sets the scheme's values as CSS variables on the document root.
  Tailwind's tokens and the Dockview theme already read those variables, so they follow. The
  Dockview drag-over tint, today a fixed translucent value, becomes a wash of the accent.
- **Terminals:** the xterm theme is built from the same record, including selected-text colour;
  High Contrast also sets xterm's minimum contrast ratio. The mux copy overlay reads the record
  instead of its own 16 fixed colours.
- **Code:** the diff and raw views use a variables-based highlighter theme that reads the
  `--syn-*` tokens; Markdown code blocks get token-class rules on the same tokens in place of
  the imported fixed stylesheet.
- **Agent transcript:** it is ordinary interface plus code blocks, so it follows through the two
  items above.
- **Diagrams:** Mermaid and Graphviz are given theme variables from the record.
- **Window background:** the main process reads the scheme's background for the window's
  first paint and the title-bar overlay, so there is no flash of another colour at startup.
- **User-made schemes ("User-made scheme files"):** a JSON file in the profile's `themes` folder with the
  same shape as a built-in record. On load it is validated, missing values are filled from the
  built-in scheme it names (else the default of its kind), and Preferences shows a contrast
  warning for any role under target. The format is in
  [colour-scheme-files.md](../reference/colour-scheme-files.md).

**Tokens.** The "Colour schemes" package added the last ones the schemes needed: the four host hues
(`--color-host-1` to `--color-host-4`), the seven `--syn-*` code colours and the terminal palette
(`--ansi-0` to `--ansi-15`, for the mux copy overlay). The "Readable text" package added `--color-fg-strong`,
`--color-on-accent`, `--color-control-edge`, `--color-focus` and `--color-scrim`, and gave the
light theme its own tuned status and accent values (before, it overrode ten surface values and
inherited every status and accent colour from the dark one).

### Accessibility

- **Keyboard:** every new control is reachable by Tab in reading order. Tab lists (project tabs,
  window strip, Preferences categories, segmented controls) take one Tab stop and move with
  arrow keys. Menus, dialogs, selects and tooltips keep the maintained primitives they use today.
- **Focus:** opening a dialog or menu moves focus into it and closing returns it, except where
  the chosen action moved focus into a panel (the existing rule). Showing the Logs panel from an
  error does not take keyboard focus from a terminal.
- **Contrast:** see the table above. The proposed default passes; today's values do not.
- **Not colour alone:** see above; also the active pane (line plus label), the selected row
  (bar plus strong text), a changed setting (dot plus "Reset"), and log levels (icon plus word).
- **Targets:** the app is pointer and keyboard only; the smallest target is 24 by 24px.
- **Reduced motion** is honoured.

### Keyboard

No existing shortcut changes. The Logs view adds keys that work only inside it (`/`, arrows,
Enter, Escape). Menus show the shortcuts that already exist next to their items.

## Alternatives

- **A new visual identity.** Rejected: the request is consistency and usability, and the
  workbench look is established. Every change here reuses the current roles and components.
- **A density switch (compact / comfortable).** Rejected for now: rows are already compact, no
  user-reported need was found, and a second density doubles the states every component must be
  checked in. It stays an open decision.
- **Preferences as a full dock panel or a separate window.** Rejected: settings are visited
  briefly; a dialog keeps the workspace in view and returns focus where it was. A two-pane dialog
  gives the room a panel would.
- **Preferences as one long scrolling page with section headings.** Rejected: it fixes the
  clipping but not finding a setting among 27, and gives destructive actions no place apart.
- **Per-project settings.** Rejected: no current setting varies by project, and the host design
  moves per-project facts to windows and hosts. Per-host overrides cover the real case (limits).
- **Logs only as a dock panel.** Rejected: a separate window is useful beside the app on a second
  screen while reproducing a problem. The same view serves both.
- **Logs as a terminal tail of the log file.** Rejected: no filters by host or project, no links
  back to windows, and raw JSON lines.
- **Keeping three stacked header rows and only restyling them.** Rejected: the rows are the
  problem; at the default width they clip their own controls.
- **A title bar on every terminal pane.** Rejected: it takes a row from every pane and adds one
  more participant to the size calculation between the layout, the terminal and tmux, which is
  already sensitive to one-cell differences. An overlay label costs nothing.
- **An icon library dependency.** Rejected: the agent pane's own stroke set covers the need.
- **Schemes as separate stylesheets.** Rejected: today's two themes already drifted (the light
  one overrides ten values). One record per scheme, applied by one step, cannot drift that way.
- **Shipping public palettes untouched.** Rejected: each fails at least one text role on its own
  panel or badge backgrounds. Hue is kept; lightness is adjusted.
- **Replacing today's Solarized Dark values in place with no way back.** Not chosen: the classic
  values stay available as their own scheme (open decision 2).
- **A scheme per window.** Rejected: no observed need, and it makes "which colours am I looking
  at" a question.

## Mockups

Committed, placeholder-only, self-contained HTML. No scripts in the screen files; the review page
has a small script for the scheme switcher and for saving feedback in the browser.

- [review](../../design/mockups/ux-revamp/review.html): every screen on one page with a note on
  what changed, feedback options per proposal, and a scheme switcher for all frames
- [index](../../design/mockups/ux-revamp/index.html)
- [00-foundations](../../design/mockups/ux-revamp/00-foundations.html): type, controls, focus,
  status marks, radius, elevation, tokens, icons
- [01-main-window](../../design/mockups/ux-revamp/01-main-window.html): today; proposed window;
  Layout menu and the minimum width
- [02-terminal](../../design/mockups/ux-revamp/02-terminal.html): strip and split terminal with
  the refresh menu; backend-failed and host-offline states; tab rename, tab menu, overflow
- [03-agent-pane](../../design/mockups/ux-revamp/03-agent-pane.html): agent window with the
  Subagents area; model and permission menus; starting, ended and approval states
- [04-changes-explorer](../../design/mockups/ux-revamp/04-changes-explorer.html): Changes,
  Explorer with a filter and row menu, and the five list states
- [05-content](../../design/mockups/ux-revamp/05-content.html): Diff with the View menu;
  Rendered with a themed diagram; Raw and the cannot-show state
- [06-workgraph](../../design/mockups/ux-revamp/06-workgraph.html): Tree with Task detail;
  Columns; Graph
- [07-run-notes](../../design/mockups/ux-revamp/07-run-notes.html): Run, Notes, and their empty
  states
- [08-dialogs-menus-states](../../design/mockups/ux-revamp/08-dialogs-menus-states.html): Add a
  host today and proposed; destructive confirm, menu anatomy, toasts; the shared state blocks
- [09-first-run](../../design/mockups/ux-revamp/09-first-run.html): welcome and setup check
- [10-settings](../../design/mockups/ux-revamp/10-settings.html): today; Appearance; Terminal;
  search and Agents; Hosts and limits and Maintenance
- [11-logs](../../design/mockups/ux-revamp/11-logs.html): today; the Logs window with an open
  entry; opened from a problem, no match, and docked
- [12-schemes](../../design/mockups/ux-revamp/12-schemes.html): eight scheme sheets
- [schemes.json](../../design/mockups/ux-revamp/schemes.json): the scheme records

The mockups are static: each state is a separate frame and transitions are described under
[Flow](#flow). Frames tagged "Today" re-create the current app with placeholder values and stay
in today's colours when the scheme is switched. Exploration variants were not committed.

## Design Language Usage

Used as is: the colour roles and status tones, Button and Badge variants, the project tab and
window strip tab shapes, the attention marks, the Menu, Select, Dialog and Tooltip primitives, the
status row and type chip from the Subagents area, the host chip, location chip, count and unread
marks and offline card from the host design, and the block-level change treatments of the
rendered diff.

New elements, folded into [ui-design-language.md](ui-design-language.md) in the same change as
proposed extensions:

- The type scale, text roles, control heights, radius set, elevation, focus ring, motion and
  layer order listed under [Foundations](#foundations).
- The new colour tokens listed there, and scheme records.
- **Group header actions** (a panel's actions in its Dockview group header).
- **Filter chip** (a rounded toggle with a count).
- **Segmented control.**
- **Switch** with its state in words.
- **Setting row** with tags and the changed-from-default dot.
- **State block.**
- **Log row** and **entry detail**.
- **Pane label** (the floating label on the active terminal pane).
- **Toast.**

## Flow

Most surfaces here are single-state restyles and follow the shared state blocks. Two have flows
worth stating.

**Changing a setting**

```mermaid
stateDiagram-v2
  [*] --> Shown
  Shown --> Editing: type in a number field
  Editing --> Shown: Escape (old value back)
  Editing --> Invalid: Enter or leave, out of range
  Invalid --> Editing: keep typing
  Editing --> Saving: Enter or leave, valid
  Shown --> Saving: flip a switch, pick from a select
  Shown --> Confirming: press a button in the danger zone or Change backend
  Confirming --> Shown: keep
  Confirming --> Saving: confirm
  Saving --> Saved: written
  Saving --> Failed: write error
  Failed --> Saving: Retry
  Saved --> Shown
```

| State | Mockup |
| --- | --- |
| Shown, Saved | 10-settings, "Proposed: Appearance" (footer "All changes saved") |
| Saved with a pending effect | 10-settings, "Proposed: Terminal" (tags, footer "1 change applies when hosts next connect") |
| Invalid | 10-settings, "Hosts and limits" (memory limit) |
| Confirming | 08-dialogs-menus-states, the destructive confirm |
| Failed | 08-dialogs-menus-states, the "Could not save preferences" toast; the dialog footer shows the same |

Transitions: a valid change saves at once and the footer changes to "Saved" for a moment (no
motion beyond the text change). What persists: the value, in the settings file. An invalid value
is never written; the field keeps the typed text and the message names the value still in force.
A confirm lists consequences before anything changes.

**Reading logs**

```mermaid
stateDiagram-v2
  [*] --> Following
  Following --> Paused: select a row, or scroll up
  Paused --> Following: press the "N new entries" pill, or Escape with nothing selected
  Paused --> Detail: Enter on a row
  Detail --> Paused: Escape
  Following --> Filtered: type a search, toggle a level, pick a host
  Paused --> Filtered: the same
  Filtered --> NoMatch: nothing matches
  NoMatch --> Filtered: change the filter
  NoMatch --> Following: Clear search
  Detail --> [*]: Go to window (focus moves to the main window)
```

| State | Mockup |
| --- | --- |
| Paused with Detail | 11-logs, "Proposed: Logs window" |
| Filtered (opened from a problem) | 11-logs, third row, left |
| NoMatch | 11-logs, third row, middle |
| Following, docked | 11-logs, third row, right |

Transitions: new entries append at the bottom while following; when paused the list does not
move and the pill counts what arrived. Filters apply as typed. "Go to window" activates the
project and window in the main window and leaves the Logs view as it was.

### Journeys

There is no project-wide journey document yet; these are recorded here, as the host design did.
All are design-only until built.

**1. Find and change a setting.** A user wants terminals to keep more scrollback. They press the
Preferences shortcut, type "scroll" in the search field, and see "Scrollback" under Terminal.
They type a number and press Enter. The footer says "All changes saved", the row's description
says the project on screen gets the new count within a moment and other hosts when they next
connect, and the dot beside the name shows it differs from the default. (The mockup shows the tag
"Applies on next connect" here; the built row has no tag, because Cockpit mux applies the count as
soon as a project receives it.) Screens: 10-settings (search, Terminal).

**2. Work out why a host dropped.** A terminal dims under an offline card. The user presses
"Show in Logs". Logs opens filtered to that host's warnings and errors. They select the error row
and read the event, the attempt number and the error code, press "Copy entry" to share it, then
"Go to window" to return. They know the host is back when its chip in the host strip turns solid
and the status bar's count stops rising. Screens: 02-terminal (host offline), 11-logs (opened
from a problem, Logs window).

**3. Pick a colour scheme.** A user finds the text hard to read in a bright room. In Preferences,
Appearance, they turn on "Match the system" and leave Solarized Light as the light choice. The
whole app, the terminals and the Logs window change together. Screens: 10-settings (Appearance),
12-schemes.

**4. Start on a new machine.** A new profile opens on the welcome. The setup check shows one
tool missing and what that affects. The user presses "Choose folder…", picks a directory, and the
window opens with a terminal. Screens: 09-first-run.

**5. Review a change.** With a file selected in Changes, the user reads the diff, steps through
changes with the previous/next buttons, switches to Rendered from the header to see the result,
and leaves a note on a line. The note appears in Notes under its file. Screens: 04, 05, 07.

Gaps against today, stated once: none of these exist; journeys 1 and 2 are blocked first at the
search field and at the "Show in Logs" action respectively.

## State Ownership

| State | Owner | Survives |
| --- | --- | --- |
| Settings values, including scheme, match-system and the two scheme choices | Main process settings file (global) | Restart |
| Per-host limit overrides | With the host record the host design introduces (global) | Restart |
| Approved directories | Main process, through its consent channel only | Restart |
| Preferences: open category, search text, a field being edited | Dialog-local | Nothing; reopening starts at Appearance |
| Log entries | Main process buffer and the log file | Buffer: until quit. File: across restarts |
| Logs: search, level and filter chips, Follow, selected row, wrap | Local to each Logs view (window or panel) | Until that view closes |
| Problems count in the status bar | Derived in the renderer from the log stream | Until the window closes |
| Panel header actions, filter chips, view switches | Unchanged from today (each panel's existing local state or setting) | As today |
| Layout menu choices | Unchanged (the existing layout and view state) | As today |
| "Jump to latest", pane label visibility | Component-local | Nothing |
| Toasts on screen | A renderer store shared by the toast region and the actions that raise them | Nothing; held in memory only |

Connection state, per-project data and worktree selection keep their existing single owners; no
new source of truth is added for any of them.

## Responsive Behavior

The app is a resizable desktop window with a 1024 by 640px minimum. Shifts:

- **Top bar, under about 1200px:** "Go to" drops its label, then Layout, Attention and Hosts keep
  icon and count only. Project tabs that do not fit move into an overflow menu.
- **Panel group narrower than its tabs plus actions:** actions move into the overflow menu;
  segmented controls become selects. Tab titles never truncate below their full word.
- **Window strip:** as the host design defines (names shorten, tabs overflow, host codes never
  shorten). Pane actions collapse into one menu before any tab is hidden.
- **Agent pane:** text uses the whole pane width (the 760px cap was removed); the Subagents area follows its own
  record (rail when wide, sheet when narrow).
- **Task detail:** capped at 680px; below that it fills the panel.
- **Preferences:** `min(92% of width, 940px)` by `min(86% of height, 640px)`. The app's minimum
  window always fits the two-pane layout, so there is no one-column variant.
- **Logs:** the window's minimum is 600 by 400px. Under about 640px wide, and whenever docked in
  a narrow group, rows become two lines (message, then time and source), filter chips collapse
  into one "Filters" button, and the host strip is hidden behind that button.
- **Wide windows:** panels gain width; reading surfaces (transcript, task detail, rendered
  Markdown) keep their caps instead of stretching.

A hidden or collapsed panel never reports a size to a terminal; nothing here changes that rule.

## Phased Packages

Each package is independently shippable. Size is S (a day or two), M (about a week), L (more).
"Host refactor" is the host and project model work. Ranked by user impact for the effort.

**Status:** all eighteen packages are implemented. What the "Readable text" and "Controls and
icons" packages built, and where it differs from the plan below:

- The tuned Solarized Dark is the default and the tuned Solarized Light replaces the old light
  theme. Today's values are kept as the named set "Solarized Dark (classic)" (a
  `data-theme="solarized-dark-classic"` block in [styles.css](../../src/renderer/styles.css));
  nothing selects it until the "Colour schemes" package adds the scheme picker. The "Colour schemes" package moved it, and Solarized
  Light, into scheme records; styles.css now holds only the default's values.
- Washes that live in CSS and in inline styles are mixed from a role colour with `color-mix`.
  The agent pane's fixed shadows, the host hues, the `--syn-*` tokens, the terminal palette and
  the highlighter theme stay with the "Colour schemes" and "Agent pane polish" packages.
- Motion and layers are not implemented yet.
- Spacing of 4px is applied to the shared controls only. The app's root font size is 13px, so
  Tailwind's rem-based spacing steps are not multiples of 4px; making them so app-wide needs a
  decision on the spacing base, which would move every padding in the app.
- The font-size stepper belongs to the "Preferences redesign" package; it is not part of the shared controls built here.
- An accent badge writes its word in the foreground colour on an accent wash, not in the accent
  colour as the mockups show: accent text on its own 12% wash measures 3.75:1 on panel-2.

What the attention inbox (
[ui-host-project-model.md](ui-host-project-model.md#attention-inbox)) added to screens this record
covers, for the "Top bar and Layout menu" package to keep when it rebuilds the top bar and status bar:

- The top bar has an Attention button (count of windows that need you, unseen dot, ⇧⌘A) between the
  workbench menus and Add project; project tabs show a needs count and an unseen dot.
- The status bar's count reads "N need you (M in this project)" and a jump to another project says
  where it went; the Panels menu lists an Attention panel (since the All projects area, only while
  the loaded layout holds it; the area's own section offers its Attention panel).

What the "Shared states" and "Dialog and menu anatomy" packages built, and where they differ from the plan (the implemented language is in
[ui-design-language.md](ui-design-language.md#shared-states-dialogs-and-menus)):

- Every panel body uses the one state block for loading, empty, no match (with "Clear filters"),
  error (reason and Retry) and offline (Reconnect). Changes now tells an empty working tree from a
  filter that hides every file.
- "Show in Logs" is offered only on an error that main wrote to its log: a terminal or run window
  that main refused to open (a guard that refuses it included), a local tmux control session that
  ended, and a cockpit mux backend that cannot be read while the project is connected (logged once
  per distinct reason). An error only the renderer knows about (a terminal that failed before its
  open reached main, a refused mux window close, a Changes, Explorer or Workgraph read, a CSV or
  Markdown render, a failed download) did not offer it; the "Logs, part 1" package changed this (see below).
- The terminal's "could not start" block offers Retry, "Terminal settings" (opens Preferences)
  and Show in Logs. "Use the other backend" is not offered: switching backend ends every pane on
  that host and needs its own confirm, so it stays in Preferences.
- A local tmux control session that ends now shows that error with Retry instead of connecting
  for ever. A remote one never does: main does not pass a remote session's end to the panel,
  because the link reattaches on its own (tmux reports the end before the reattach) and a
  Disconnect ends it on purpose. The connection status reports the outcome instead: reconnecting,
  then connected after a reattach; failed (the offline state with Reconnect) when the reattach
  gives up, also for a channel that keeps opening and dropping; disconnected after a Disconnect.
  An open that fails while the link is reconnecting shows "Reconnecting" in the terminal and Run
  panels, not the failure.
- A cockpit mux read that fails while the project is not connected is the link, not the mux: the
  terminal keeps its offline state and last screen, nothing is logged, and a disconnect forgets a
  recorded failure.
- Toasts confirm the row menus' copy and download (replacing their inline line). Nothing offers
  Undo yet, since no current toast follows an action that can be undone. They sit at the toast
  layer's 50 with a fixed class; the layer tokens are still not implemented.
- The destructive confirm uses the outlined danger button, not the solid red the mockup shows.
- Menus have sections, checks, a shortcut column and two-line items; submenus are not built
  because no menu needs one yet.

What the "Preferences redesign" package built, and where it differs from the plan (the row, tag, switch, number field
and footer patterns are in
[ui-design-language.md](ui-design-language.md#preferences-settings-rows); the code is
[settings/SettingsDialog.tsx](../../src/renderer/settings/SettingsDialog.tsx), the row catalog
[settings/settingsCatalog.ts](../../src/renderer/settings/settingsCatalog.ts) and one module per
category in [settings/pages](../../src/renderer/settings/pages)):

- Every stored setting has one row in one category. The category table above holds with these
  differences: "How terminals start on a host" (the dev-environment mode, systemd scope or
  plain tmux) is not in the table and sits in Hosts and limits with the two limits; "Disconnect an
  idle host after" is named "Disconnect an idle remote project after", because the timer runs per
  project session today, not per host; "Panels follow the terminal's directory" is "Changes
  follows the terminal's directory" (only Changes and Explorer follow it); "show hidden files in
  Changes" is "Show .git and .beads in Changes"; Maintenance's "log files" is "Logs", which opens
  the Logs window (the "Logs, part 1" package added "Reveal log file" beside it).
- Tags follow where the code reads each value: "Applies on next connect" on the host limits and
  mode, tmux pause mode, format subscriptions and predictable session names (their descriptions
  say exactly when each takes effect); "New sessions only" on the agent idle period and permission
  defaults; "Rebuilds terminals now" on the renderer, shown only while the backend is tmux control
  mode (Cockpit mux uses the renderer for terminals opened afterwards, and session per tab always
  draws with DOM); "Experimental" on the two tmux switches. The Cockpit mux scrollback pair and
  the idle remote-project timer have no tag: main sends the scrollback pair to the daemon before
  every topology read (polled for the project on screen), create and reattach, and the daemon
  applies it at once; the timer is read on every check. The Advanced tmux switches are a section
  with a heading, not a collapsed group.
- Turning "Keep scrollback across restarts" off asks first with the destructive confirm: the
  daemon erases its stored terminal content as soon as it receives the setting (within a moment
  on the host of the project on screen, on other hosts when a project there next receives it).
  Declining changes nothing; turning it on does not ask. "Reset all" says when it changes the
  Cockpit mux scrollback count of open panes.
- The changed-from-default dot and Reset are not offered for the terminal backend and renderer:
  their default depends on when the profile was made (a new profile starts on Cockpit mux and
  wterm, an older one stayed on tmux control mode and DOM). "Reset all preferences" keeps them,
  and keeps approved directories; it resets the agent permission defaults through their own
  channel.
- A failed save shows the value the main process holds (before, the control kept the unsaved
  value), and the main process keeps a value only once the file is written. Inside Preferences the
  footer says it with Retry until those changes are saved; another setting saving meanwhile does
  not clear it. Elsewhere (a Content toggle) a toast does. "Forget all…" is off while nothing is
  approved.
- The backend confirm lists every tmux session the app runs on this computer, with counts, and
  the terminals open in this project; remote hosts end the other backend on their next connect,
  where the existing per-host confirm still asks first.
- "Shut down Cockpit mux" says what the shutdown does: a daemon that still holds live sessions
  refuses and keeps running, and a stopped one does not start again until its project
  reconnects.
- Per-host overrides are not built: every value is global and the category list says so. Host
  records now exist (`agent_cockpit_hosts`, see [ARCHITECTURE.md](../ARCHITECTURE.md) "Hosts
  (first-class, derived from projects)"), but no override is stored with them, and approved
  directories carry no host chip (each shows its harness and path).
- The colour scheme row is today's two-scheme select; the "Colour schemes" package replaced it with the picker and
  "match the system" (see below). No shortcut was added: Preferences has no Ctrl/Cmd+F, and its search field
  has focus when it opens.

What the "Logs, part 1" package built, and where it differs from the plan (the row, chip, pill and details
patterns are in [ui-design-language.md](ui-design-language.md#logs-rows-chips-and-entry-details);
the pipeline is in [ARCHITECTURE.md](../ARCHITECTURE.md#logs-pipeline)):

- Entries carry the planned shape. The sources are the seven planned plus `app`, for entries about
  the process itself (startup, an uncaught exception, a crashed child process, sleep and wake). Old
  calls that name only a free-form context keep working: the source is derived from it. Scope is
  filled where main knows the project (terminal and control-mode opens and ends, the mux topology
  read, connect and reconnect failures, connection-state changes); host and window were filled
  later by the "Logs, part 2" package (below); session is in the shape but nothing fills it.
- The log file stays readable by older builds: the new parts are added JSON keys and the old keys
  keep their meaning. This build reads old lines, giving them a source from their context.
- Entries the main window logs go to main, which admits at most 10 a second per window (a burst
  of 50, counting and reporting what it drops) before any other work, then cuts every part near
  its cap, redacts what looks like a secret (in the message, context, scope and fields) and cuts
  it to its cap.
- Export writes a temp file and renames it into place, so a failed export leaves no partial file
  and keeps an existing one; the suggested name is a bounded base name. Text over 256 MiB (a
  runaway-payload guard) is refused before the save dialog opens.
- The main buffer and the view hold 5000 entries. "Load earlier entries from the log file" reads
  1000 at a time, up to 20,000 in the view; "Search the whole log file" loads as many as fit.
- The host chip comes from a remote project's host, so it shows only for entries about a remote
  project; the Host filter and column appear only when some entry has a host.
- "Show in Logs" is now offered on every error that is logged: besides those above, a Changes,
  Explorer or Workgraph read (logged once per distinct reason), a terminal that failed before its
  open reached main, a refused mux window action, and a failed download (its toast). Every Show in
  Logs, these and the earlier ones, opens Logs filtered to that project's errors and warnings, with the line saying
  what is shown and "Show everything"; a window already open switches to that filter. A CSV or
  Markdown render error is still not logged and does not offer it. Opening Logs from the button,
  the shortcut or Preferences never changes the filter a window has.
- The view keeps its filters, Follow, Wrap, selection and the home-directory choice in memory only;
  nothing new is saved and no setting changed.
- "Clear view" hides what is shown and keeps it: Undo, or "Show cleared entries", brings it back;
  new entries still appear.
- The details are a pane under the list rather than a side card, and repeats of a collapsed row
  show their count and the first time.
- Left to the "Logs, part 2" package (built, below): the host strip, "Go to window", "Open
  Hosts", and opening Logs from the offline card and Hosts. The docked panel was later dropped
  (the Logs view is not offered in the All projects area, see
  [ui-global-area.md](ui-global-area.md)); the status bar's problems indicator opens the Logs
  window.
- The view takes keyboard focus when it opens and gets it back after its menus, Clear view and
  Clear search. Its keys (`/`, arrows, Enter, Escape, Copy) are listened for on the window's
  document, so they also work when focus falls to the page after a control that removes itself
  (Show cleared entries, a toast's Undo, the new-entries pill, Load earlier, Retry); keys in a
  menu or a field stay theirs. Only a plain arrow or Enter, `/` without Ctrl, Cmd or Alt, and
  exactly Cmd+C or Ctrl+C are taken; any other combination keeps its own meaning and is not
  prevented. This assumes the view owns its window; the unregistered docked body
  (`LogsDockPanel`) scopes the listener to the panel.
- Under 640px rows take two lines, but the filter chips do not yet collapse into one "Filters"
  button; they wrap onto further toolbar lines (at the default 1040px width the toolbar takes two
  lines).
- The Logs window applies the colour scheme and font, and settings changes reach it live. Its
  native window background before the page paints was the fixed dark value until the "Colour schemes" package.
- Internal names keep the old word: `diagnostics.html`, the `diagnostics/` folder and the
  `window:open-diagnostics` channel. Everything the user sees says Logs.

What the "Run and Notes" package built, and where it differs from the plan (the bar, state line, group and row
patterns are in
[ui-design-language.md](ui-design-language.md#run-and-notes-command-bar-state-line-and-note-groups);
the behaviour is in [DESIGN.md](../DESIGN.md#content-panel-line-notes) and the Run panel entries
there):

- **The state line states what the panel did, not the command's state.** Run types the command
  into a shell, and no terminal backend (tmux control mode, session per tab, Cockpit mux) tells
  the renderer when a command ends or its exit code. The line therefore says "Ran `npm test` at
  10:42:07" and, after Stop, "Stop (Ctrl-C) sent at 10:43:01". "Running" or "finished", the exit
  code and the duration are not built: each needs either a marker typed into the user's shell
  after the command (shell-specific, and it shows in the terminal and the shell's history) or
  each backend reporting the run terminal's foreground process to the renderer (main, the remote
  helper and the mux daemon). That decision is still open. Nothing is recorded when
  control mode has no run window to type into yet.
- **Recent commands** are the last 10 distinct commands run, per project, in renderer storage
  (`agent-cockpit:run-recent:<projectId>`), offered from a menu beside the field; choosing one
  fills the field and does not run it. The saved run command is unchanged.
- **Run's empty state** sits above the run terminal, not in place of it: the run terminal must
  already be open when Run types into it, and its own "could not start" state must stay
  visible. It shows until the project has a saved
  command, a recent command or a run, and not while the body is the run window's starting or
  failed state. Stop is always offered (the panel cannot tell whether something is running).
- **Resolved notes** are a new nullable `resolved_at` column (migration `0013`); every existing
  note reads as open, and an older build ignores the column. Resolving keeps the note's text and
  time; the Markdown export keeps resolved notes and marks them "(resolved)".
- **Notes** keeps the field for a note on the whole project (the mockup has none; removing it
  would remove the only way to write one) at the bottom, with the storage line. Project notes are
  grouped first under "Project"; notes on other targets under their kind and id. "Send open notes
  to an agent…", the Run location bar, "Clear output", the panels' Options menus and opening a
  note's line in Content are not built (the first and last are new features; the location chip
  of the host design was built for Changes, Explorer and Workgraph only, not for Run; Clear output
  and Options would be group header actions, which the "One header row per panel group" package
  added for the existing actions only).
- Copy as Markdown confirms with a toast instead of the button's "Copied ✓".

What the "Content viewer toolbar" package built, and where it differs from the plan (the segmented control, View menu and
file bar are in [ui-design-language.md](ui-design-language.md#content-viewer-mode-switch-view-menu-and-file-bar);
the code is [content/ViewerChrome.tsx](../../src/renderer/content/ViewerChrome.tsx),
[content/changeNav.ts](../../src/renderer/content/changeNav.ts) and
[content/modeSwitcher.tsx](../../src/renderer/content/modeSwitcher.tsx)):

- The viewer's own header row holds the Diff / Rendered / Raw switch, the View menu and Download;
  the file bar sits under it. As first built, that header was a row of its own, so the viewer showed one row more than
  before (file tabs, header, bar); the "One header row per panel group" package then moved the
  panel actions into the Dockview group header (below).
- There is no Fold item. No fold control existed to move: Diff already shows only the changed
  hunks with git's context lines, and JSON and YAML fold region by region in Rendered. "Fold
  unchanged regions" would need a whole-file diff and is not built.
- "Highlight changes" acts on rendered Markdown only, as the old second "Diff" checkbox did, and is
  listed only there. Raw has no change marks, so the mockup's "Rendered, Raw" note is not built.
- Zoom moved into the View menu (the plan did not place it): Zoom in, Zoom out and Reset under a
  "Zoom N%" heading; the View button shows the value while it is not 100%.
- Refresh moved to the right end of the file bar. A file changed on disk now says "Changed on
  disk" in words beside the warn dot (before, the dot alone).
- Download is a new header button (the plan says it "stays"; before, only the Changes and Explorer
  row menus had it). It runs the row menus' action, with the same toasts, and is off for a file
  the diff shows as deleted.
- The change state and counts come from the patch Diff shows: Added, Deleted, Renamed or
  Modified. An empty patch says nothing: git prints nothing for an untracked file as for an
  unchanged one, so the bar does not guess "Untracked". The host chip shows for a remote project.
- Previous / next change works in Diff only, one stop per hunk. Scrolling by hand moves the count
  once the named change leaves the screen. No shortcut was added for it.
- Not built from the Content viewer section: the "Changed" and "Added" words on rendered blocks
  (the existing treatments are unchanged), diagram colours (built in the "Colour schemes" package), and a Download action in
  the cannot-show state (it still points at the row menus). The mockup's "Copy path" and "Ask an
  agent about this file" items are not built.
- No setting was added or changed: `wrapLines`, `renderedDiffHighlighting` and `contentMode` keep
  their keys and defaults, and the zoom stays per viewer in memory.

What the "Colour schemes" package built, and where it differs from the plan (the picker and the scheme roles are in
[ui-design-language.md](ui-design-language.md#colour-schemes); the pipeline is in
[ARCHITECTURE.md](../ARCHITECTURE.md#colour-schemes)):

- The eight records are [shared/schemes.ts](../../src/shared/schemes.ts), equal to
  [schemes.json](../../design/mockups/ux-revamp/schemes.json) (a test keeps them equal); the only
  value added is High Contrast's terminal minimum contrast ratio of 7. The apply step
  ([settings/appearance.ts](../../src/renderer/settings/appearance.ts)) writes the scheme in force
  as CSS variables on the document root, sets `data-theme` to its id and `color-scheme` to its
  kind, and runs again on a system switch while "Match the system" is on. The main window and the
  Logs window use it.
- **Saved settings.** The old `theme` key stays and keeps its two values: every build writes it as
  the light or dark kind of the scheme (`solarized-light` for a light scheme, `solarized-dark` for
  a dark one), so an older build reads the nearest of its two themes. The scheme itself is the
  added key `colorScheme`; "Match the system" adds `matchSystemScheme`, `lightScheme` and
  `darkScheme`. A file without a known `colorScheme` (one an older build wrote, which drops keys it
  does not know when it saves) takes the scheme of the same name as its `theme`. So a user who
  picks Nord, opens an older build and saves there comes back to Solarized Dark; nothing is lost
  that the older build could show. With "Match the system" on, `theme` still follows the kind of
  `colorScheme`, not the scheme on screen: an older build ignores the system and shows the scheme
  this build shows with "Match the system" off.
- **Picker.** One row holds every scheme as a card (a radio group): the default first, Classic
  last with "Lower contrast" beside its name. Each card's sample is drawn in its own scheme's
  values. The picked card has an accent border and a check; the focus ring stays the focus token,
  offset from the card, so the two never look alike. "When the system is light" and "When the
  system is dark" are two rows of their own (each setting is one row), indented under "Match the
  system" and always shown (search finds them, and they can be set before turning it on); any
  scheme may be chosen for either. With it on, a card click
  sets the scheme for what the system shows now, the picker's changed mark and Reset follow that
  choice (the stored `colorScheme` is not on screen then), and turning it off keeps the scheme on
  screen.
- **Diff line washes** are now 12% of the status colour, not 15%: at 15% the syntax colours on
  added and removed lines measured 4.38 to 4.45:1 in six schemes; at 12% the lowest is 4.66:1.
- **Code.** The Shiki theme is one theme whose colours are the `--syn-*` and text variables, so
  highlighted lines no longer depend on the scheme (the theme left the tokenizer, its worker
  messages and its cache key) and a scheme change re-colours them without highlighting again.
  Markdown code blocks colour highlight.js classes from the same variables.
- **Diagrams.** Mermaid uses its `base` theme with variables from the record (plain colours, since
  Mermaid derives shades from them) and draws again on a scheme change. Graphviz has no theme
  input, so the colours it writes by default (black lines and text, the white page) are re-coloured
  by CSS rules on the diagram; a colour a diagram sets itself is kept, and the text of a node or
  cluster the source filled stays black. Known limit: an unfilled node inside a filled cluster is
  a sibling of the cluster in the SVG, so CSS cannot see the fill behind it and its text takes the
  scheme's text colour (on a light fill in a dark scheme, low contrast).
- **Terminals.** xterm takes its theme, selected-text colour included, from the record, and High
  Contrast sets its minimum contrast ratio. wterm takes the same theme but has no selected-text
  colour. The mux copy overlay draws ANSI 0 to 15 with `--ansi-*` variables; colours 16 to 255 are
  fixed by their definition.
- **Window background.** Both windows open with the scheme's background, the main window's
  Windows title-bar overlay uses its panel and text colours, and both repaint after a settings
  save and a system switch. The scheme in force is passed to each page on its command line, and
  the page applies it before its first render, so neither paints the default first. The argument
  is fixed when the window is created: a page reload after a scheme change paints the scheme the
  window was created with until the settings arrive (a moment), then the scheme in force.
- User-made scheme files came later (the "User-made scheme files" package, below). Hover and selected-row washes are not part of
  the contrast check.

What the "Workgraph and task detail" package built, and where it differs from the plan (the state badge, view switch, state
chips, graph legend and task document are in
[ui-design-language.md](ui-design-language.md#workgraph-state-words-view-switch-and-task-document);
the code is [beads/StateBadge.tsx](../../src/renderer/beads/StateBadge.tsx),
[beads/WorkgraphControls.tsx](../../src/renderer/beads/WorkgraphControls.tsx),
[beads/GraphView.tsx](../../src/renderer/beads/GraphView.tsx) and
[beads/TaskDetail.tsx](../../src/renderer/beads/TaskDetail.tsx)):

- **State words come from `deriveState`**, unchanged: Ready, In progress, Waiting on N, Blocked,
  N open children, Draft, Deferred, Done, and "Other: value" (a dashed warn badge whose tooltip
  says the status is not one of the standard values). Every List, Tree, Columns and Task detail
  row shows the word with an icon; a reason the word does not say (a flagged bead with open
  dependencies, an in-progress epic with open children) is a second warn badge. The state colours
  are today's: Ready stays blue (accent) and In progress green (added); the mockup swaps them.
- **Rows** read type tag, title, short id and priority, then the state. The priority stays in the
  row (the mockup drops it).
- **View switch:** Tree, Graph, List, Columns in that order, as the segmented control with one Tab
  stop and arrow keys; icons with their names as tooltips, the chosen one shows its name.
- **State chips:** one row: Ready, In progress, Waiting, Blocked and Done as chips with counts
  (every bead, before the search); Open children, Draft, Deferred and Other status under "More"
  as checked items with counts. The row scrolls sideways rather than
  wrap when the panel is narrow. The saved filter (`wg-filter`) keeps its key, values and default.
  The group headings in List use the same names ("Waiting", "Open children").
- **Search** is a 180px field with a search icon in the toolbar (it gives way below that at very
  narrow widths). The host design's location chip sits at the left of that search row (see
  [ARCHITECTURE.md](../ARCHITECTURE.md) "Panels by Location"), not in a location bar.
- **Graph:** a "blocks" arrow now runs from the blocker to the bead that waits and carries the
  word "blocks"; before, it pointed at the blocker. Hierarchy arrows still run child to parent (an
  epic waits on its open children). A legend above the graph says what each line means. Arrow
  ends sit just off a side's middle so an arriving head is not hidden under a leaving line. Nodes
  show their state word. Rendering only: the dependency direction and every derivation are
  unchanged.
- **Task detail** reads as a document with a 680px reading width: type tag, id and "in" the
  parent (a link that selects it), the title, the state and facts (priority, updated, external
  ref) and labels, then Description, Depends on (was "Blocked by"), Blocks, Children, Comments and
  Add child. Related rows carry their state badge. The separate Parent list is gone (the parent is
  in the first line).
- **Close bead…** is a normal button in the panel's own header (the "One header row per panel group" package moves it into the group
  header) and opens a dialog with an optional Reason field; br's refusal shows in place of the
  field's help and the dialog stays open. A closed bead shows "Reopen bead" there instead; a
  failed reopen is a failure toast. The header menu has Copy id and Copy as Markdown (title, facts
  line, description). Defer is not built: there is no defer action in the write surface yet.
- Not built from the mockup: the Options menu (expand all, collapse all, show closed: collapse is
  each row's own state today), the footer with "N of M beads shown" and "updated just now", and
  Columns grouped by state (Columns stays the pinned-epic columns it is; the
  mockup draws a different feature). The chip and segmented-control code is local to the
  Workgraph; moving it, Notes' chip and Content's switch into one shared component is left for
  later.

What the "Agent pane polish" package built, and where it differs from the plan (the patterns are in
[ui-design-language.md](ui-design-language.md#agent-pane-reading-width-pickers-approval-card-and-jump-pill);
the code is [agent/SessionPickers.tsx](../../src/renderer/agent/SessionPickers.tsx),
[agent/Composer.tsx](../../src/renderer/agent/Composer.tsx),
[agent/PendingCards.tsx](../../src/renderer/agent/PendingCards.tsx) and
[agent/AgentPane.tsx](../../src/renderer/agent/AgentPane.tsx)):

- **Reading width:** built as a 760px centred cap, then **removed on request** (the pane regressed in how much of
  the window it used). The transcript's content, the request cards, the composer and the banner that replaces it
  now span the pane; `READING_WIDTH` is `w-full`, kept as the one place that sets the width.
- **Pickers** are the shared menu instead of native selects, for every setting a harness offers (model,
  effort, speed, Claude's and Codex's permissions, Pi's tools), with one line of description per
  choice where the harness gives one and a note that the choice applies to this session only. They
  send the same commands as before and write nothing to the harness's own configuration. The menu
  primitive gained a note entry (plain text, not an item) for that line. Picking the choice already
  in force sends nothing (a resent Pi level would restart Pi).
- **"Skip all approvals" does not ask for confirmation.** The dangerous choices are set apart after a
  separator, in the danger tone, and their second line starts "Unsafe: runs tools without your
  approval or without a sandbox." so the warning is in words too, but choosing one applies it at once: the user decided on 2026-12-18
  that the selection is the confirmation ([agent-pane-controls.md](agent-pane-controls.md), "The
  selection is the confirm"), the day before this record asked for a confirm. That earlier recorded
  decision is kept; main still refuses a dangerous value that is not the user's pick. Which of the two
  should hold is left for the user. Their labels are the harness's own ("Bypass permissions", "Full
  Access", "Pi's configured tools"), without a trailing "…", since nothing follows the click.
- **Approval card:** "Approval needed", then what it is for and where ("Run a command on this computer
  in /repo"; a remote project's host as a host chip), the harness's title and full input, and its
  choices. The choice labels stay the adapters' own ("Allow for this session: Bash(npm test)", "Deny
  and stop the turn"): they already say what each does and name the rule, and the adapters are out of
  scope here. "Deny and say why…" replaces the always-visible feedback field: it shows a labelled
  reason field, sent with whichever deny the user then picks. The directory is the one the request
  reports, else the session's: approval events gained an optional `cwd`, which the Codex adapter fills
  from a command or permissions approval's own directory (an older host sends none, and the card falls
  back). The "Tab moves between choices" hint is not built.
- **Jump to latest** shows whenever the reader is away from the end (as the old "Latest" button did),
  not only once new output arrives, so the way back is always there; it adds "· N new" once
  main-thread entries arrived after the reader left (a subagent's own steps and a message growing in
  place are not counted). Scroll anchoring is still off only while the transcript follows the end.
- **Composer:** the 8px radius with the 3:1 control edge, Send and Interrupt as the shared buttons, and a
  hint naming the send, new-line and command keys. The hint is a line under the box, not in its bar as
  the mockup shows: in a narrow pane the bar is full with the pickers, the usage meter and the
  buttons. The box is its own container, so the plan limits give way by its width: when it is narrow
  their reset times are in the details only.
- **Radius:** cards 5px, menus, popovers, the composer and the user's message 8px, badges and chips 3px;
  the fixed shadows of the pane's popovers, command list, Subagents sheet and request cards are the menu
  elevation or none.
- **Not built from this section:** the header (host chip, state in words beside a context meter, the
  session menu), tool calls as single rows with a result word, the shared state block for starting,
  restoring, ended and the directory approval, and an attach button. The header waits for the host
  design's chip; the others change components outside this package's scope.
- No setting or stored value changed. The one protocol change is the additive `cwd` on approval events.

What the "Changes and Explorer" package built, and where it differs from the plan (the bars, chips, rows, marks and footer
are in [ui-design-language.md](ui-design-language.md#changes-and-explorer-bars-groups-rows-and-marks);
the behaviour is in [DESIGN.md](../DESIGN.md) under "Changes panel" and "Explorer"; the code is
[changes/ChangesPanel.tsx](../../src/renderer/changes/ChangesPanel.tsx),
[changes/changeRows.tsx](../../src/renderer/changes/changeRows.tsx),
[explorer/ExplorerPanel.tsx](../../src/renderer/explorer/ExplorerPanel.tsx) and
[explorer/treeWalk.ts](../../src/renderer/explorer/treeWalk.ts)):

- **Change sizes needed data the panels did not have.** A changed file carried no line counts, so
  each `FileChange` now may carry `linesAdded`/`linesRemoved` (optional): local takes them from
  the `git diff --stat` it already ran, and the remote helper's `gitStatus` adds them from
  `git diff --numstat` against the same baseline (HEAD when none). An older helper sends none and
  its rows show no size. This touched main and the helper, not only the two panels the plan
  names.
- **The Explorer filter searches the whole tree, by walking it.** No read lists every file, and the
  Explorer lists folders only when opened, so while a filter is typed the panel lists the tree once
  with the read the tree already uses, skipping the same names (`.git`, `node_modules`), at most
  2,000 folders, six at a time; the footer says when the cap cut it short. It matches file names,
  not paths, and does not follow `.gitignore` (the tree does not either). A file created after
  the walk shows after Refresh or a new filter. A new read that lists a whole tree (for example
  `git ls-files` with ignore rules, on both transports) would be faster on a large remote tree; it
  was not added here because it is a new read path in main and the helper.
- The selects read "Worktree service-two - main" and "Compare with HEAD"; "Working tree vs HEAD"
  is now "HEAD" and the branch point "Branch point (origin/main)". The Explorer's select is labelled
  the same way and keeps "Root (/)".
- The chips are single-choice (one filter shown at a time, as before) and count what each would
  show with the text filter as typed. They sit on a second bar with the text filter, as in the
  mockup; the old "4/6" count is replaced by the footer.
- Group headings are rows of the same height as file rows (28px, not the mockup's 24), so the list
  keeps its fixed-height virtual scrolling; they have no collapse chevron, since nothing collapses.
  An "Ignored" group shows only if a provider reports ignored files (none does today).
- An untracked file's letter is `U` (was `?`), with a dashed outline. A folder holding a change has
  a dot named "Contains changes", not the mockup's `M`, since its files may be of any status.
- The Explorer's footer gives the number of changed files (or what the filter found) and when the
  top level was last listed: the tree is not watched, so "updated" says how fresh it is.
- The row menus keep their three items with a separator before Download. The mockup's "Open",
  "Open changes" and "Ask an agent about this file" items and the per-row Open and More buttons are
  not built (new actions, not today's items).
- Not built: the tab's count badge and an Options menu in the group header. The location bar is
  the host design's location chip (host, directory, following or pinned) at the left of the first
  toolbar row of each panel, built with that design.
- No setting or stored key was added or changed.
- Follow-up, not fixed here: the helper's `git status --porcelain -z` parsing reads a rename's
  second (old-path) record as an entry of its own, and local and remote key a rename
  differently (local by `git diff --stat`'s "old => new" form, remote by the new path), so a
  renamed file can lack its size on either side.

What the "Top bar and Layout menu" and "First run" packages built, and where they differ from the plan (the bar, tab, menu, indicator,
welcome and setup-check row are in
[ui-design-language.md](ui-design-language.md#top-bar-layout-menu-problems-indicator-and-first-run);
the behaviour is in [DESIGN.md](../DESIGN.md) under "Top bar and status bar" and "First run"; the
structure is in [ARCHITECTURE.md](../ARCHITECTURE.md#top-bar-and-first-run); the code is
[shell/ProjectTabs.tsx](../../src/renderer/shell/ProjectTabs.tsx),
[shell/LayoutMenu.tsx](../../src/renderer/shell/LayoutMenu.tsx),
[shell/StatusRegion.tsx](../../src/renderer/shell/StatusRegion.tsx),
[shell/Welcome.tsx](../../src/renderer/shell/Welcome.tsx) and
[electron/main/setupCheck.ts](../../electron/main/setupCheck.ts)):

- **One 36px bar.** The title strip is gone; the project row is the bar and the window's drag
  region, and the native title bar height in main is 36 to match (the macOS traffic lights moved
  down 2px to stay centred). macOS reserves 80px on the left, also in full screen, where the lights
  are hidden; Windows reserves the Window Controls Overlay's width from its CSS values (not seen
  running); Linux keeps its native frame.
- **The bar keeps every earlier button and chord**: Add project (still a `+` menu with Local
  folder and Remote (SSH)), Attention (⇧⌘A, now with a bell icon), Hosts (⇧⌘H), Manage projects,
  Logs and Preferences, and ⌘/Ctrl+1..9 for the tabs. The order is tabs, Add project, a divider,
  Layout, Attention, Hosts, then the icon buttons, so Attention sits after the workbench menu as
  the host design asks. The host design later added Go to (an icon button after Add project,
  ⇧⌘P), "New project…" in the Add project menu, and, last, the All projects area toggle after
  Preferences.
- **Project tabs are one tab list**: one Tab stop, arrows, Home and End move, Enter or Space
  switch. Tabs that do not fit leave the row; the active tab and tabs that need the user stay, and
  the rest are listed in "N more" with their chords. Below 1200px the Layout, Attention and Hosts
  buttons show only their icons.
- **Project tabs and Manage projects name no host.** A project is a named group whose home host is
  only a default, so a tab shows its position, the project's own connection dot, its name and its
  attention marks: no host chip, three-letter host code or `user@host` (the tab's tooltip keeps
  the full `user@host:path`). Manage projects rows look the same for every project; Edit is offered
  only where there is an SSH connection to edit, and the agent-session listing before Close is
  still local-only. A new remote project whose folder name is taken is labelled `name (2)`,
  `name (3)`, … instead of `name (user@host)`; labels already saved are not changed. The host chip
  stays in the status bar and the Hosts dialog.
- **Layout menu.** View (Edit, Review with ⌘E/⌘R), Panels (a checked item per open panel: picking
  a checked one closes it, an unchecked one opens it) and one "Reset this view's layout" section
  that holds the column ratios. The plan's separate "Column widths" and "Reset this view's
  layout…" are one section, and a reset asks no confirmation, as before. As built first,
  the menu was disabled with no active project; the All projects area later renamed Panels to
  "Panels of this project" and added its own section, so the menu now stays enabled with the
  project entries disabled while no project is open. The panels' open state reaches the menu
  through `workspaceControlsStore`, which now also carries `openPanels` and `closePanel`.
- **Problems indicator.** Counts the warnings and errors the Logs stream brought to this window
  since it opened, and opens Logs filtered to those two levels. It is hidden at zero, it is not
  reset by a click (the count is "since the window opened", as planned), and it does not announce
  itself: a new warning is not read out. The app name left the status bar. The status bar does
  not gain branch and directory: it keeps what it had (project, host chip, connection state).
- **First run.** The welcome takes the workbench's place while main's project list has loaded
  (`projectsStore.loaded`, new) and holds no project, until "Hide this welcome". Hiding is stored
  under the additive localStorage key `agent-cockpit:welcome-dismissed`; older builds ignore it,
  and "Show welcome" in the empty bar removes it. A window with no project after hiding shows the
  empty workbench, not the welcome, so the welcome is not the permanent empty state the plan
  describes. The title is 15px, the largest size on the type scale (the mockup's 22px is off the scale).
- **Setup check.** Main looks up `git`, `tmux`, `br`, `claude`, `codex` and `pi` on the login-shell
  PATH the app already imports, and reports each path or "not found"; it runs and installs
  nothing. A missing tool is marked needed only when the app cannot start terminals without it
  (`git`, and `tmux` under a tmux backend); everything else, `codex` included (the mockup marked it
  as a warning), is optional, and each says what it is used for. `claude` is optional because the
  agent pane runs its own copy; only Claude terminal windows use the one on the PATH. The mockup's
  "How to install" and "What is this?" links are not built (there is no install page to link to);
  once the check has run, the status bar says "Setup check: N of M tools found" while there is no
  project.
- No setting or SQLite value was added or changed; the new IPC is `setup:check`.
What the "Logs, part 2" package built, and where it differs from the plan (the host strip and entry host cell
are in [ui-design-language.md](ui-design-language.md#logs-rows-chips-and-entry-details); the
pipeline is in [ARCHITECTURE.md](../ARCHITECTURE.md#logs-pipeline)):

- Entries carry the host as added scope keys, `hostId` and `hostName`, and the window as
  `window`, `windowKind` (`terminal` or `agent`) and `windowName`. Main fills the host from the
  last hosts listing (`local` for a local project); the renderer from its hosts store. Old
  entries, and entries main wrote before the hosts were first listed, have none of them and
  render as before: their host is found from the project, else from the SSH host name.
- The window is filled where it is known: a terminal that fails to open (main), a terminal that
  failed to start (renderer) and an agent session start. Other entries name the project only.
- The host strip lists every host from the hosts store with its state and its count of errors
  and warnings among the entries shown; clicking one filters to it and clicking it again clears
  the filter. It is hidden under 640px (the Host filter chip still works there).
- The details pane offers "Go to window" when an entry names a window, else "Go to project", and
  "Open Hosts". Both ask the main window (`logs:go-to`) to activate the project, select the tab
  and say so; a window that is gone, a project removed, or a switch that fails is said instead.
  The Logs window itself does not change.
- The offline card's "Show in Logs" opens the host's errors and warnings for a remote project
  whose host is known, else the project's; each row of the Hosts dialog has "Show in Logs" for
  its host. The dialog stays open.
- The docked panel body (`LogsDockPanel`, the same view with its keys scoped to the panel and no
  Show in Logs filter taken) is built but registered in no panel list. Docking Logs in the All
  projects area was later dropped ([ui-global-area.md](ui-global-area.md)), so it stays
  unregistered.
- The status bar's problems indicator is the "Top bar and Layout menu" package's. The filter chips still do not collapse
  into one "Filters" button under 640px.
- No setting or stored key was added; the hosts-changed event now also reaches the Logs window.

What the "User-made scheme files" package built, and where it differs from the plan (the format is in
[colour-scheme-files.md](../reference/colour-scheme-files.md); the loading path is in
[ARCHITECTURE.md](../ARCHITECTURE.md#colour-schemes)):

- Main reads `<profile>/themes/*.json` at startup, before the settings, and again when
  Preferences opens or Reload is pressed. There is no file watcher. The files are only read:
  the one write is the empty folder, created by "Open folder".
- A file is refused, with one line saying why, when it is over 32 KiB, not UTF-8, nested more
  than 3 levels, not one JSON object, has a key outside the format (`__proto__` and
  `constructor` included), a colour not written `#rrggbb`, a label with control or formatting
  characters, a built-in or malformed id, or the id of an earlier file. A link is not followed.
  At most 24 files are read. Refusals are listed in Preferences (an alert in the colour scheme
  row) and logged once per file and reason.
- A user scheme's id is `user:<id>`. Settings keep it while the file is missing or refused, and
  the scheme in force falls back to the built-in default until it loads again. The legacy
  `theme` mirror is written from the user scheme's kind, so older builds show the built-in of
  that kind. No setting key was added.
- User schemes appear as cards after the built-in ones, marked "Your scheme file", and in the
  light and dark choices of "Match the system". A role under its contrast target is named under
  the picker; the scheme still loads.
- A window's first paint uses the user scheme's background, but the page's command-line scheme
  argument names built-in schemes only, so a page with a user scheme first paints in the
  stylesheet default until the settings arrive (a moment).

What the "One header row per panel group" and "Terminal strip" packages built, and where they differ from the plan (the header and strip patterns
are in [ui-design-language.md](ui-design-language.md#panel-group-header-and-terminal-strip); the
structure is in [ARCHITECTURE.md](../ARCHITECTURE.md) under "Panel group header actions"; the code
is [workspace/GroupHeaderActions.tsx](../../src/renderer/workspace/GroupHeaderActions.tsx),
[workspace/panelHeaderSlots.ts](../../src/renderer/workspace/panelHeaderSlots.ts),
[ui/headerActions.tsx](../../src/renderer/ui/headerActions.tsx),
[workspace/stripActionsSlot.tsx](../../src/renderer/workspace/stripActionsSlot.tsx),
[workspace/UnifiedTabStrip.tsx](../../src/renderer/workspace/UnifiedTabStrip.tsx) and
[tmux/ControlTerminalPanel.tsx](../../src/renderer/tmux/ControlTerminalPanel.tsx)):

- **Every panel's actions sit at the right end of its group header**, with the same handlers as
  before: each panel host owns a header slot element, the panel renders its actions into it
  through a React portal (same tree, context and handlers), and the group header shows the active
  panel's slot. Changes, Explorer, Workgraph, Task, Notes, Content and Run lost their own header
  row; the Task, Notes and Attention rows that only repeated the panel name are gone. Bars that
  hold selects or filters (Changes, Explorer, Workgraph search, Content's file tabs and file bar)
  stay under the header.
- **Collapse:** when the actions do not fit beside the tabs, they move, as the same live
  controls, into a popover behind a "More … actions" button; nothing is clipped. The plan's
  "overflow menu" is this popover rather than a menu, so a segmented control, a select or a menu
  trigger keeps working as itself. The plan's "a segmented control becomes a select" is not built:
  in the popover the control keeps its full width and wraps instead. In a group too narrow even
  for "More" and Maximize, Dockview's tabs give way into Dockview's own list of hidden tabs.
- **Maximize** is in every group header (it was the last control of each panel's own header),
  so it is reachable for every panel, including those whose header row was removed.
- **Focus:** the header slot belongs to the panel. Focus inside it counts as inside the panel
  (the default focus handler leaves it there), and focus entering it makes its group the active
  one, as focus entering the panel body already did. The focus seam, the re-emitted activation
  guard and `panelReveal` are unchanged.
- **The terminal's strip is the terminal group's header**, beside Dockview's "Terminal" tab,
  which stays (it is what docks, drags and closes the panel). Its pane actions are at the strip's
  right end and collapse into "More pane actions" before the tabs are squeezed. Control mode puts
  Split right, Split down, Zoom, Refresh (with its menu) and Kill pane there; session-per-tab and
  the mux put their own actions (Reset terminal, Sessions) there. An agent tab shows none.
- **Refresh** keeps click and shift-click unchanged and adds a "Refresh options" menu with
  "Redraw this tab" and "Reload from tmux", which call the same function with the same flag. The
  tiers, the lazy queue and the zoom rules are untouched; Zoom is still `resize-pane -Z` with no
  client-size push.
- **Active pane:** a 2px accent line along the top of the active pane and a monospace label in
  its lower-right corner, "pane 2 of 3 · 80×24" (size from tmux's layout), both overlays that take
  no rows. They show only in a split; the accent ring a single pane used to get is gone. The
  label has no program name (no data source gives one) and the status bar does not name the
  active pane: the status bar belongs to the "Top bar and Layout menu" package.
- **Tab menu:** right-click, Shift+F10 or the menu key on a tab opens Rename (F2), Move left,
  Move right, then a separated Close tab (Delete). Disabled items say why. The menu held the
  tab's existing actions only; the host design later added "Move to project…" (agent and Cockpit
  mux tabs, see [ui-host-project-model.md](ui-host-project-model.md)); Duplicate and Pin are not
  built. The All tabs
  list puts tabs that need the user first.
- No shortcut was added (the plan's zoom chord was not claimed), and no setting or stored key was
  added or changed.

| Rank | Package | What changes | Where | Size | Host refactor |
| ---: | --- | --- | --- | --- | --- |
| 1 | Readable text | Tuned default values; new text, on-accent, control-edge and focus tokens; placeholders use the secondary colour; fixed colours replaced by tokens | [styles.css](../../src/renderer/styles.css), [ui/Button.tsx](../../src/renderer/ui/Button.tsx), [ui/Dialog.tsx](../../src/renderer/ui/Dialog.tsx) | S | Before |
| 2 | Preferences redesign | Two-pane dialog, categories, search, descriptions, tags, reset, validated number fields, save status, danger zone | [settings/SettingsDialog.tsx](../../src/renderer/settings/SettingsDialog.tsx) (split into pages and a settings list), [settings/settingsStore.ts](../../src/renderer/settings/settingsStore.ts) | M to L | Before; per-host overrides with |
| 3 | Logs, part 1: structure and view | Entry shape, renderer entries forwarded, larger buffer, scheme and font in the window, rename to Logs; columns, levels, search, source and time filters, follow, details, copy and export | [electron/main/logger.ts](../../electron/main/logger.ts), [providerClient/logsStore.ts](../../src/renderer/providerClient/logsStore.ts), [diagnostics/LogViewerBody.tsx](../../src/renderer/diagnostics/LogViewerBody.tsx), [diagnosticsMain.tsx](../../src/renderer/diagnosticsMain.tsx) | M | Before |
| 4 | Shared states | State block component; terminal backend-failed state; "Show in Logs" on errors; toasts | [ui/feedback.tsx](../../src/renderer/ui/feedback.tsx), [tmux/ControlTerminalPanel.tsx](../../src/renderer/tmux/ControlTerminalPanel.tsx), panel bodies | S | Before |
| 5 | Controls and icons | Type scale, control heights, radius, focus ring applied to the shared controls; icon set moved and extended; emoji and glyph buttons replaced | [src/renderer/ui](../../src/renderer/ui), [ui/icons.tsx](../../src/renderer/ui/icons.tsx) (moved from the agent pane), [shell/ProjectTabs.tsx](../../src/renderer/shell/ProjectTabs.tsx) | S to M | Before |
| 6 | One header row per panel group | Panel actions in the Dockview group header; name-repeating header removed; collapse rule | [workspace/panels.tsx](../../src/renderer/workspace/panels.tsx), [ui/Panel.tsx](../../src/renderer/ui/Panel.tsx), [workspace/dockview-theme.css](../../src/renderer/workspace/dockview-theme.css) | M | With (location chips land in the same headers) |
| 7 | Colour schemes | Scheme records and apply step; terminal, code, diagram and window-background consumers; five added schemes; Appearance picker; match the system | [shared/settings.ts](../../src/shared/settings.ts), [terminal/xtermThemes.ts](../../src/renderer/terminal/xtermThemes.ts), [content/highlight/themeForApp.ts](../../src/renderer/content/highlight/themeForApp.ts), [content/markdown.tsx](../../src/renderer/content/markdown.tsx), [content/mermaid.tsx](../../src/renderer/content/mermaid.tsx), [content/graphviz.tsx](../../src/renderer/content/graphviz.tsx), [electron/main/window.ts](../../electron/main/window.ts) | M to L | Before; after the "Readable text" package |
| 8 | Content viewer toolbar | Mode switch in the header, View menu, "Highlight changes", previous/next change | [content/ContentViewer.tsx](../../src/renderer/content/ContentViewer.tsx), [content/modeSwitcher.tsx](../../src/renderer/content/modeSwitcher.tsx) | M | Before |
| 9 | Top bar and Layout menu | One 36px bar; Layout menu; status-bar problems indicator | [shell/AppShell.tsx](../../src/renderer/shell/AppShell.tsx), [shell/ProjectTabs.tsx](../../src/renderer/shell/ProjectTabs.tsx), [shell/StatusRegion.tsx](../../src/renderer/shell/StatusRegion.tsx), [electron/main/window.ts](../../electron/main/window.ts) | M | With (the host design rebuilds this bar) |
| 10 | Agent pane polish | Reading width, picker menus, approval card wording, jump to latest, radius | [agent/Composer.tsx](../../src/renderer/agent/Composer.tsx), [agent/Transcript.tsx](../../src/renderer/agent/Transcript.tsx), [agent/SessionHeader.tsx](../../src/renderer/agent/SessionHeader.tsx) | M | Before |
| 11 | Workgraph and task detail | View icons, filter chips, state words, task reading layout | [beads/BeadsPanel.tsx](../../src/renderer/beads/BeadsPanel.tsx), [beads/TaskDetail.tsx](../../src/renderer/beads/TaskDetail.tsx) | M | Before |
| 12 | Dialog and menu anatomy | Scrolling dialog body, labelled fields, destructive confirm pattern, menu sections and checks | [ui/Dialog.tsx](../../src/renderer/ui/Dialog.tsx), [ui/Menu.tsx](../../src/renderer/ui/Menu.tsx) | S to M | Before |
| 13 | Changes and Explorer | Labelled selects, chips with counts, name emphasis, change sizes, Explorer filter and marks | [changes/ChangesPanel.tsx](../../src/renderer/changes/ChangesPanel.tsx), [explorer/ExplorerPanel.tsx](../../src/renderer/explorer/ExplorerPanel.tsx) | S to M | Before; location bar with |
| 14 | Terminal strip | Pane actions in the strip, refresh menu, active-pane line and label, tab menu | [workspace/UnifiedTabStrip.tsx](../../src/renderer/workspace/UnifiedTabStrip.tsx), [tmux/ControlTerminalPanel.tsx](../../src/renderer/tmux/ControlTerminalPanel.tsx) | M | With (the strip gains host chips then) |
| 15 | Logs, part 2: hosts and windows | Host, project and window on entries; host strip; "Go to window"; opened pre-filtered from the offline card and Hosts; docked panel | Same files as the "Logs, part 1" package, plus the host records | M | With or after |
| 16 | Run and Notes | State line, recent commands, grouped notes, empty states | [run/RunPanel.tsx](../../src/renderer/run/RunPanel.tsx), [notes/NotesPanel.tsx](../../src/renderer/notes/NotesPanel.tsx) | S | Before |
| 17 | First run | Welcome and setup check | [shell/AppShell.tsx](../../src/renderer/shell/AppShell.tsx), a main-process tool lookup | M | With (first actions include "Add a host") |
| 18 | User-made scheme files | Load, validate, warn | Settings and the scheme module | M | After |

The recommended order was Readable text, Controls and icons, Shared states and Dialog and menu
anatomy first (they are small and everything else builds on them), then the Preferences redesign
and Logs part 1 as their own packages, then Colour schemes and the Content viewer toolbar, and the
"With" packages inside the host refactor. Every package is built; the docked panel of "Logs, part
2" was dropped.

## Open Decisions

Each has a recommendation, which the design above already follows.

**Decided:** every recommendation below is accepted, with one change: font size is a 1 px stepper
over 10 to 24 px, so any preferred size has room below and above (see Preferences, Row anatomy and
fields).

1. **Default scheme.** Make the tuned Solarized Dark the default (recommended), or keep today's
   values as the default and offer the tuned one as a choice.
2. **Keep today's values as "Solarized Dark (classic)"** (recommended), or drop them.
3. **Which added schemes ship.** All five (recommended: Graphite, Nord, Gruvbox Dark, GitHub
   Light, High Contrast), or a subset.
4. **Density switch.** None for now (recommended), or add compact and comfortable.
5. **Logs home.** Window plus optional dock panel (recommended), or window only.
6. **Rename "Diagnostics" to "Logs"** (recommended), or keep the name.
7. **Per-host overrides only for limits** (recommended), or a wider per-host settings layer.
8. **Pane marking.** Top line plus floating label (recommended), or a title bar per pane, which
   costs a row per pane.
9. **Home directory hidden in copied and exported logs by default** (recommended), or shown.
10. **One top bar with project tabs in the drag area** (recommended), or keep a separate title
    strip.
11. **Build order.** Preferences before Logs (recommended, it is the more visited surface), or
    Logs first.

## References

- Tokens and themes today: [src/renderer/styles.css](../../src/renderer/styles.css),
  [src/shared/settings.ts](../../src/shared/settings.ts),
  [src/renderer/terminal/xtermThemes.ts](../../src/renderer/terminal/xtermThemes.ts),
  [src/renderer/workspace/dockview-theme.css](../../src/renderer/workspace/dockview-theme.css),
  [src/renderer/content/highlight/themeForApp.ts](../../src/renderer/content/highlight/themeForApp.ts),
  [src/renderer/terminal/MuxCopyOverlay.tsx](../../src/renderer/terminal/MuxCopyOverlay.tsx)
- Shared controls today: [src/renderer/ui](../../src/renderer/ui)
- Shell today: [src/renderer/shell/AppShell.tsx](../../src/renderer/shell/AppShell.tsx),
  [src/renderer/shell/ProjectTabs.tsx](../../src/renderer/shell/ProjectTabs.tsx),
  [src/renderer/shell/StatusRegion.tsx](../../src/renderer/shell/StatusRegion.tsx)
- Preferences today: [src/renderer/settings/SettingsDialog.tsx](../../src/renderer/settings/SettingsDialog.tsx)
- Logs today: [electron/main/logger.ts](../../electron/main/logger.ts),
  [electron/main/logFileSink.ts](../../electron/main/logFileSink.ts),
  [src/renderer/diagnostics/LogViewerBody.tsx](../../src/renderer/diagnostics/LogViewerBody.tsx)
- Existing shortcuts: [src/renderer/workspace/tabShortcuts.ts](../../src/renderer/workspace/tabShortcuts.ts)
- Contrast method: WCAG 2.x relative luminance and contrast ratio.

## Linked Documents

- [docs/DESIGN.md](../DESIGN.md) — master design document.
- [docs/design/ui-design-language.md](ui-design-language.md) — the design-language record this design extends.
- [docs/design/ui-host-project-model.md](ui-host-project-model.md) — the host and project design this revamp is written to fit.
- [docs/design/ui-subagents-area.md](ui-subagents-area.md) — the Subagents area, kept as designed.
- [docs/design/agent-pane-controls.md](agent-pane-controls.md) — the rule that harness settings are session controls.
- [docs/design/unified-tabs.md](unified-tabs.md) — the window strip and tab bodies as built.
- [docs/design/ui-rendered-markdown-diff.md](ui-rendered-markdown-diff.md) — the rendered-diff change treatments reused in the Content viewer.
