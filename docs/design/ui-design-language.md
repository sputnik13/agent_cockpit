<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=design_breakout -->

# UI Design Language

## Summary

The durable home for this project's concrete styling/component decisions,
linked from [docs/DESIGN.md](../DESIGN.md). This record is seeded from the
tokens and component patterns actually exercised by the rendered-markdown
diff-highlighting design
([docs/design/ui-rendered-markdown-diff.md](ui-rendered-markdown-diff.md)) and
is expected to grow as other surfaces get their own design records; it is not
yet a full audit of every existing UI surface.

Where the language is already implemented, code is the source of truth for
exact values — this record states the role each token plays and links the
implementation, it does not duplicate value tables that could drift.

## Diagram

How base Solarized tokens map to semantic roles, and which component pattern
each role backs (this record's new additions only — see [Color
Roles](#color-roles) for the complete existing+new role table).

```mermaid
---
config:
  layout: elk
---
flowchart LR
  subgraph Base["Base tokens"]
    B1["--color-added"]
    B2["--color-removed"]
    B3["--color-warn"]
  end
  subgraph Roles["Semantic roles"]
    R1["Added"]
    R2["Removed"]
    R3["Changed content"]
  end
  subgraph Components["Component patterns"]
    C1["Item: added"]
    C2["Item: removed<br/>(ghost row)"]
    C3["Item: edited<br/>(intraline / fallback)"]
  end
  B1 --> R1 --> C1
  B2 --> R2 --> C2
  B3 --> R3 --> C3
```

## Color Roles

Implementation: the values of each role are a colour scheme record in
[src/shared/schemes.ts](../../src/shared/schemes.ts); the renderer's apply step
writes the scheme in force as these variables (see
[Colour schemes](#colour-schemes)), and
[src/renderer/styles.css](../../src/renderer/styles.css) holds the default
scheme's values for a page's first paint. In every scheme except Solarized Dark
(classic) the strong, primary and secondary text (`--color-fg-strong`,
`--color-fg`, `--color-dim`) pass 4.5:1 and the focus ring 3:1 on bg, panel,
panel-2 and elev; status and accent text pass 4.5:1 and the control border 3:1
on bg, panel and panel-2 only; High Contrast's text passes 7:1;
[styles.contrast.test.ts](../../src/renderer/styles.contrast.test.ts)
computes the ratios from every record. Text on hover, selected-row and
menu-highlight washes is not covered yet and does not all pass (in Solarized
Dark: accent text on hover 4.12, secondary text on a selected row 3.98, a
checked menu item under the highlight 3.47, a danger menu item 4.04). An
accent badge writes its word in `--color-fg` on the accent wash, because
accent text on its own wash is under 4.5:1.

| Role | Token | Used for |
|---|---|---|
| Surface | `--color-bg` / `--color-panel` / `--color-panel-2` / `--color-elev` | Window/panel background, elevated surfaces (hover, popovers) |
| Text | `--color-fg-strong` / `--color-fg` / `--color-dim` / `--color-muted` | Strong (titles, selected rows, active tabs) / primary / secondary (labels, metadata, placeholders) / hint (disabled and decoration only, exempt from the text target) |
| Accent | `--color-accent` | Selection, links, primary-button fill, and the "this block changed" indicator |
| Text on accent | `--color-on-accent` | Text and icons on an accent fill |
| Focus | `--color-focus` | The one focus ring (see [Foundations](#foundations)) |
| Structural boundary | `--color-edge` / `--color-edge-strong` | Dividers, panel and card borders |
| Control boundary | `--color-control-edge` | Borders of fields and selects, and the hover border of buttons, at 3:1 on bg, panel and panel-2. On the elev hover surface it measures 2.76 (dark) and 2.78 (light), a known follow-up |
| Scrim | `--color-scrim` | The backdrop behind dialogs |
| Added | `--color-added` (green) | Diff-view added lines; reused by this design for "new list item" |
| Removed | `--color-removed` (red) | Diff-view removed lines; reused by this design for intraline deletions and ghost (removed) rows |
| Changed (content) | `--color-warn` (amber) | New in this design — a list item whose content changed, distinct from `--color-accent`'s existing "generic changed block" role |
| Info | `--color-info` | Currently aliased to the same value as `--color-accent`; reserved for structural (non-content) signals such as a future "renumbered, not edited" indicator |
| Host hues | `--color-host-1` to `--color-host-4` | Host identity (chips and marks of the host design); each passes 4.5:1 as text on bg, panel and panel-2 |
| Code | `--syn-keyword` / `--syn-string` / `--syn-number` / `--syn-comment` / `--syn-function` / `--syn-type` / `--syn-constant` | Highlighted code (Shiki and Markdown code blocks), plain code in `--color-fg`; 4.5:1 on the code surfaces and on added and removed diff lines |
| Terminal palette | `--ansi-0` to `--ansi-15` | ANSI colours drawn outside a terminal (the mux copy overlay); terminals take the same palette from the record |

**Washes** (a translucent tint of a role colour: badge fills, diff lines,
changed-item backgrounds, drag-over) are mixed from the role token with
`color-mix(in srgb, var(--color-<role>) N%, transparent)`, never written as a
fixed translucent value, so they follow the theme. Inline styles use
`roleWash()` ([src/renderer/ui/wash.ts](../../src/renderer/ui/wash.ts)).
Rationale for introducing `--color-warn` as a new semantic role: the existing
`--color-accent` "changed" treatment ([BlockView](../../src/renderer/content/markdown.tsx),
`ChangedTag`) marks an entire block with one meaning ("something in here
differs"). This design needs a *finer* distinction at the per-item level —
"this item's content changed" vs "this item is new" vs "this item was
removed" — so it borrows the diff view's already-established green/red
added/removed roles and adds amber for the one case diff-view doesn't have an
equivalent for (an edited-in-place line, as opposed to a paired del+add).

## Foundations

Introduced by [ui-ux-revamp.md](ui-ux-revamp.md) ("Readable text" and "Controls and icons"). Tokens
and utilities are in [src/renderer/styles.css](../../src/renderer/styles.css);
the shared controls that apply them are in
[src/renderer/ui](../../src/renderer/ui).
[foundations.test.ts](../../src/renderer/ui/foundations.test.ts) fails on a
font size off the scale, a retired radius, a fixed white or black colour, or
an emoji in renderer source.

- **Type scale:** five sizes, 10 (badges, key caps), 11 (section labels,
  tooltips), 12 (controls, menus, descriptions), 13 (body, rows, tabs) and 15
  (dialog and detail titles); nothing below 10px. Code and terminal text keep
  the user's font and size. The app's root font size is 13px, so Tailwind's
  rem sizes come out fractional; `--text-xs` is pinned to 12px and the shared
  controls use px sizes (`text-[12px]`).
- **Text roles:** see [Color Roles](#color-roles). Placeholders use the
  secondary colour (`--color-dim`), set once in a base rule.
- **Control heights:** 24 (`Button`/`IconButton` `sm`, toolbars), 28 (`md`:
  form fields, `Select`, dialog buttons), 32 (`lg`: the primary action of an
  empty state). Icon buttons are square at the same sizes.
- **Spacing:** steps of 4px inside the shared controls (padding 4, 8, 12, 16;
  gaps 4, 8). Elsewhere spacing still uses Tailwind's rem steps on the 13px
  root.
- **Corner radius:** `rounded-sm` 3px (chips, badges), `rounded` 5px
  (controls, cards), `rounded-lg` 8px (dialogs, menus, select lists, the
  composer); `rounded-full` only for dots, switches and count badges.
- **Elevation:** two shadows, `elevation-menu` (menus, popovers, tooltips,
  select lists, hover tips, floating panels) and `elevation-dialog`, read
  from `--elevation-menu` and `--elevation-dialog` so a theme can soften
  them; one scrim (`bg-scrim`) behind dialogs.
- **Focus ring:** one treatment, the `focus-ring` utility: a 2px
  `--color-focus` outline with a 1px offset on `:focus-visible`.
  `focus-ring-inset` (offset -2px) is used on tabs and rows, where an outer
  ring would be clipped.
- **Icons:** one 16px stroke set,
  [src/renderer/ui/icons.tsx](../../src/renderer/ui/icons.tsx), drawn with
  `currentColor` and hidden from assistive technology; the label is on the
  button (`IconButton` takes a `label` that becomes its accessible name and
  tooltip). Harness logos are brand marks, not part of the set
  ([src/renderer/agent/HarnessIcon.tsx](../../src/renderer/agent/HarnessIcon.tsx)).
  Emoji and text glyphs (⟳, ×, ▾, ★, ⛶) are not used as controls.

## Component Patterns

### Shared states, dialogs and menus

Introduced by [ui-ux-revamp.md](ui-ux-revamp.md) ("Shared states" and "Dialog and menu anatomy").

- **State block** ([ui/feedback.tsx](../../src/renderer/ui/feedback.tsx)):
  a 28px ring holding a 16px icon, one 13px strong line that says what
  happened, one 12px secondary line of detail, and its buttons (28px; the one
  the state leads with is primary), centred in the panel body. Five kinds:
  loading (busy status), empty (a check), no match (a filter mark and "Clear
  filters"), error (a removed-role mark; an `alert` with the reason and a
  recovery action) and offline (the project is disconnected: "Reconnect", and
  no old data is shown). An error that was written to the app log (by main, or
  by the renderer through `logDiagnostic`) also offers "Show in Logs", which
  opens the Logs window filtered to the project's errors and warnings, with a
  line that says what is shown and "Show everything"; an error that was not
  logged does not, because the Logs window would hold nothing about it. The
  no-project and offline blocks every panel uses are in
  [workspace/panelStates.tsx](../../src/renderer/workspace/panelStates.tsx);
  the terminal's "could not start" block is
  [terminal/TerminalFailedState.tsx](../../src/renderer/terminal/TerminalFailedState.tsx).
- **Toast** ([ui/Toast.tsx](../../src/renderer/ui/Toast.tsx)): a
  `--color-panel-2` card with a status icon, a 12px message, an optional
  secondary line, up to two small buttons and Dismiss, stacked at the bottom
  right above the status bar. A success toast is a polite status and leaves
  after five seconds, never while the pointer or focus is on it; a failure toast
  is an `alert` and stays until dismissed. At most three show at once.
- **Dialog** ([ui/Dialog.tsx](../../src/renderer/ui/Dialog.tsx)): a fixed
  45px title row (15px strong title, Close on the right), a body that scrolls
  when the dialog is taller than the window (the dialog is at most the window
  height less 32px), and a fixed footer with the main action on the right.
  Opening focuses the first field or button (Close is last in the focus
  order); closing returns focus to what had it when the dialog opened, unless
  an action already moved it.
- **Field:** a 12px label above the control, help below it in the secondary
  colour, and an error in place of the help in the removed colour (an `alert`,
  with `aria-invalid` on the control). The control is described by its help or
  error. Placeholder text is an example, never the label.
- **Destructive confirm** (`ConfirmDialog`): an `alertdialog` whose title asks
  the question with a warning mark, a body that says what will end or be lost
  (the dialog's description, so it is read with the question), the safe choice
  first with focus on it, and the action last as an outlined
  danger button that says what it does ("End its panes and close"). Both are
  off while the action runs.
- **Menu** ([ui/Menu.tsx](../../src/renderer/ui/Menu.tsx)): 26px rows with
  the highlight in `--color-elev`, section labels (11px uppercase secondary),
  separators, a 14px check column when any item can be checked, a second line
  for a description or the reason a disabled item is off, and a shortcut
  column on the right in the secondary colour. A checked item is a
  `menuitemcheckbox` with a check mark, so the current choice never rests on
  colour alone; an item may keep the menu open (a list of filters toggled in
  one pass). A note is a line of 12px secondary text that is not an item (the
  arrows and type-ahead pass over it), for what the menu's choices apply to.
- **Selected marks:** a `Select` option shows a check beside the chosen
  value, and an on filter chip carries a check and strong text as well as its
  accent wash.

### Preferences: settings rows

Introduced by [ui-ux-revamp.md](ui-ux-revamp.md) ("Preferences redesign"), in
[settings/SettingRow.tsx](../../src/renderer/settings/SettingRow.tsx).

- **Two-pane dialog:** the `wide` Dialog size, `min(92% of width, 940px)` by
  `min(86% of height, 640px)` and never taller than the window less 32px, with
  the search field in the title row, a 200px category list on the left (13px
  rows with an icon, the chosen one in strong text on `--color-elev` with a 2px
  accent bar; one Tab stop, arrows move) and the rows on the right, which
  scroll on their own. Section headings are 11px uppercase secondary text; the
  danger zone's heading is in the removed colour with a warning mark, and its
  rows sit in a box outlined in the removed colour.
- **Setting row:** a 13px name, then tag chips, then a Reset link when the
  value differs from its default (an accent dot before the name marks it too,
  with the words "changed from the default" for screen readers); a 12px
  description in the secondary colour, always shown; the control on the right;
  a refusal message under the description in the removed colour (an `alert`).
  Rows are separated by a hairline. In search results the description starts
  with the row's category and the matched words are marked.
- **Tag chip** (shown only where it holds): a fully rounded 16px-high 10px label in a
  `--color-edge-strong` outline in the secondary colour: "Applies on next
  connect", "New sessions only"; "Experimental" is in the warn colour with a warn
  outline.
- **Switch:** a 28 by 16px track with its state in words beside it ("On",
  "Off"); the role is `switch`, named by the row.
- **Number field:** right-aligned digits in a 28px field with its unit after
  it; it saves on Enter or when it loses focus, Escape puts the saved value
  back, and an out-of-range value is refused with a message that says the old
  value is still in force. The font size adds minus and plus buttons around
  the field.
- **Save footer:** a check and "All changes saved" (or how many saved changes
  apply on the next connect), "Saving…", or an error mark and "Could not save"
  with the reason and Retry, which stays until the failed changes are saved; on
  the right, the settings file's shortened path in monospace and Reveal.

### Colour schemes

Introduced by [ui-ux-revamp.md](ui-ux-revamp.md#colour-schemes) ("Colour schemes").
A scheme is a record of values for the roles above; adding one adds no CSS.

- **One scheme for the app.** The main window, the Logs window, the terminals,
  code, diagrams and the native window background all draw in the scheme in
  force. `data-theme` on the root names it and `color-scheme` gives native
  controls its kind.
- **Picker:** in Preferences, Appearance, one setting row holds a radio group of
  cards in a wrapping grid, the default first and Solarized Dark (classic) last
  with "Lower contrast" after its name (also in its accessible name). A card is
  the scheme's name over a small sample drawn in that scheme's own variables
  (surface, text, accent and status marks). The picked card has a 1px accent
  border and a check icon; the focus ring is the one focus treatment, offset
  2px from the card, so focus and choice never look alike. Arrow keys move
  between cards (native radios).
- **Match the system:** a switch row followed by two indented select rows
  ("When the system is light", "When the system is dark"), always shown, each
  offering every scheme; while it is on, the picker's description says which
  slot a card click sets, and the picker's changed mark and Reset follow that
  slot. Turning it off keeps the scheme on screen.
- **Washes** stay `color-mix` of a role token, so they follow the scheme; diff
  lines use 12% (`DIFF_LINE_WASH_PERCENT`) so code colours keep 4.5:1 on them.
- **User scheme files** ("User-made scheme files"): their cards follow the built-in ones, same
  card, with "Your scheme file" under the name (also in the accessible name).
  Under the picker, one 12px secondary block names the folder (monospace) with
  "Open folder" and "Reload" small buttons, then warn-toned lines with the
  alert icon: a chosen scheme whose file is not loaded, and each loaded scheme's
  roles under their contrast target. Refused files are one `alert` with a 1px
  warn border listing each file (monospace) and its reason, ending "The same
  list is in Logs."

### Logs: rows, chips and entry details

Introduced by [ui-ux-revamp.md](ui-ux-revamp.md) ("Logs, part 1"), in
[diagnostics/LogViewerBody.tsx](../../src/renderer/diagnostics/LogViewerBody.tsx).

- **Log row:** monospace at the terminal font one pixel smaller, in columns:
  time (`HH:MM:SS.mmm`, secondary, tabular), level as an icon and an uppercase
  word in its tone (removed, warn, info, secondary for debug), a host chip
  (the Host column exists only while some entry names a host), source
  (secondary), message (one line with the full text as its tooltip, or wrapped
  when Wrap is on), then the project tag and a `×N` count for collapsed
  repeats, both 11px outlined chips. Error rows carry a 10% removed wash, warn
  rows a 5% warn wash. The selected row is `--color-elev` with strong text and
  a 2px accent bar. Under 640px a row takes two lines: level, message, host and
  count; then time, source and project.
- **Level and filter chips:** fully rounded, 24px high, 12px text. A level chip
  is a toggle (`aria-pressed`) with the level's icon, its word and its count;
  on = `--color-control-edge` outline, `--color-elev` and strong text, with the
  icon in the level's tone; off = edge outline and secondary text. A filter
  chip (Host, Project, Source, Time) has the same shape and opens a menu of
  checked items; it shows its name, or the chosen value when narrowed.
- **Follow** is a `switch` with a 24 by 14px track (accent when on). While
  paused, a pill floats at the bottom centre of the list: fully rounded, 28px,
  `--color-panel-2` with an edge-strong outline and menu elevation, an arrow
  and "N new entries · Follow".
- **Filtered-open line:** when "Show in Logs" opened the view, a
  `--color-panel-2` strip under the toolbar says what is shown, with "Show
  everything"; it goes away as soon as the user changes a filter.
- **Entry details:** a pane under the list (up to 45% of the height) with an
  edge-strong top border: the message in 13px strong text, the actions
  ("Filter to this source", "Filter to this project", "Filter to this host",
  "Copy entry", close), then the entry's facts and fields as monospace
  name and value pairs.
- **Footer:** a 28px line with "N of M shown", why following is paused, the
  keys (from 720px), and "Load earlier entries from the log file", "Show
  cleared entries" or "Start of the log file".
- **Host strip** ("Logs, part 2"): a line under the toolbar, `--color-panel` with an
  edge bottom border, labelled "Hosts" (11px uppercase secondary). Each host is a
  toggle chip (`aria-pressed`, the filter chip's shape) holding its host chip
  (code and hue, no tooltip), its name and its state word, then its errors and
  warnings in the removed or warn tone; a disconnected or failed host's state is
  removed-toned. "Click a host to filter" sits at the right in secondary text.
  Hidden under 640px. Entries name their host with the host chip in the Host
  column; a host the hosts list does not know shows a plain outlined chip with
  its name.
- **Details actions** ("Logs, part 2") add "Go to window" (or "Go to project" when
  the entry names no window) and "Open Hosts"; the facts add the host, its
  address and the window's name.

### Run and Notes: command bar, state line and note groups

Introduced by [ui-ux-revamp.md](ui-ux-revamp.md) ("Run and Notes"), in
[run/RunPanel.tsx](../../src/renderer/run/RunPanel.tsx) and
[notes/NotesPanel.tsx](../../src/renderer/notes/NotesPanel.tsx).

- **Command bar:** a 12px secondary "Command" label, then a 28px monospace
  field whose placeholder is an example ("e.g. npm run dev"), then the recent
  commands menu (a square 28px button with a down chevron, shown once a
  command has been run), Run (primary), Stop (the outlined danger button with
  the stop icon) and the restart icon button.
- **State line:** a 24px line in 11px secondary text under the bar: "Ran",
  the command in monospace foreground, "at" and the time, then "· Stop
  (Ctrl-C) sent at" and the time. It states actions, never a running or
  finished state.
- **Note group heading:** a 24px sticky row: the file path in 11px monospace
  foreground (or "PROJECT" and other targets as an 11px uppercase secondary
  label) and a neutral count badge.
- **Note row:** a 44px column with the line reference (`L22`, 11px monospace
  secondary), the body in 13px, its time in 11px secondary under it, and the
  Resolve (check) or Reopen and Delete icon buttons. A resolved note's body is
  struck through in the secondary colour and carries a "Resolved" badge, so the
  state never rests on colour alone.
- **Open and Resolved** use the filter chip (22px, fully rounded, a count; on =
  accent border, 15% accent wash, a check and strong text); the text filter is
  a 24px search field at the right of the same toolbar.
- **Footer:** the labelled field for a note on the whole project with Add note,
  and the line "Notes are stored with this project on this computer."

### Content viewer: mode switch, View menu and file bar

Introduced by [ui-ux-revamp.md](ui-ux-revamp.md) ("Content viewer toolbar"), in
[content/modeSwitcher.tsx](../../src/renderer/content/modeSwitcher.tsx) and
[content/ViewerChrome.tsx](../../src/renderer/content/ViewerChrome.tsx).

- **Segmented control:** joined options, 24px high with 12px text, in one
  `--color-control-edge` outline with control-edge dividers; the chosen option
  is an accent fill with semibold `--color-on-accent` text, the others
  secondary text that turns `--color-fg` on an `--color-elev` hover. It never
  shrinks, so the actions beside it give way first. It is a tab list with one
  Tab stop (only the chosen option is tabbable); arrows, Home and End move the
  choice and the focus.
- **View menu:** a ghost "View" button with a chevron that opens a menu of the
  view's options: checked toggles that keep the menu open (each listed only for
  a view it acts on), then a "Zoom N%" section with Zoom in, Zoom out and Reset
  (a disabled item says why on its second line). While the zoom is not 100%
  the trigger shows the value in secondary text.
- **File bar:** a 28px `--color-panel` line under the header, 12px text: the
  path in monospace with the directory in secondary text and the name strong
  (the directory truncates first), the host chip for a remote project, the
  change state as a toned badge with its word (Added, Deleted, Renamed,
  Modified), "Compared with HEAD · +N −M" in secondary text with the counts in
  the added and removed roles, and, in Diff, a divider, "Change N of M" and
  previous/next icon buttons. Refresh sits at the right end; a file changed on
  disk adds a warn dot and the words "Changed on disk" beside it.

### Workgraph: state words, view switch and task document

Introduced by [ui-ux-revamp.md](ui-ux-revamp.md) ("Workgraph and task detail"), in
[beads/StateBadge.tsx](../../src/renderer/beads/StateBadge.tsx),
[beads/WorkgraphControls.tsx](../../src/renderer/beads/WorkgraphControls.tsx),
[beads/GraphView.tsx](../../src/renderer/beads/GraphView.tsx) and
[beads/TaskDetail.tsx](../../src/renderer/beads/TaskDetail.tsx).

- **State badge:** the badge (16px, 10px text) in the state's tone with a 10px icon and the word:
  Ready (open circle, accent), In progress (dot, added), Waiting on N (clock, warn), Blocked (ban,
  removed), N open children (tree, warn), Draft (dashed circle, neutral), Deferred (pause,
  neutral), Done (check, neutral), and "Other: value" (warning mark, warn, dashed border, a tooltip
  that says the status is not one of the standard values). A reason the word does not already say
  is a second warn badge with its icon.
- **Workgraph row:** a type tag (16px outlined pill, edge-strong border, 10px secondary text), the
  title in 13px (strong when selected), the id's last segment in 11px monospace secondary with the
  whole id as its tooltip, the priority in 11px secondary, then the state badge, any second badge
  and an epic's pin on the right.
- **View switch:** the segmented control with 14px icons (tree, graph, list, columns); the chosen
  option adds its name, every option has its name as tooltip and accessible name.
- **State chips:** a 32px bar under the toolbar with filter chips (22px, fully rounded, a check and
  strong text on an accent wash when on, the count in semibold tabular digits) and a "More" chip
  with a chevron that opens a menu of checked items with their counts; the More chip is on while
  any of its states is shown. The bar never wraps; it scrolls sideways without a scrollbar.
- **Graph:** a "blocks" edge is a 1.5px line in the secondary colour from the blocker to the bead
  that waits, with an arrowhead there and the word "blocks" (10px secondary, outlined in the page
  colour) at its middle; hierarchy edges are dashed in edge-strong, an open child's edge solid in
  warn, both pointing at the parent. A legend line (11px secondary) above the graph shows a sample
  of each. A node shows its title in 12px strong, then the short id, priority and the state's icon
  and word in its tone.
- **Task document:** a 680px column with 20px side padding: a 12px secondary line with the type
  tag, the id in monospace and "in" the parent as an accent link; the title in 15px semibold
  strong; a facts row (the state badges, then "Priority P1", "Updated Dec 19, 10:31" as secondary
  name and value pairs) and label badges; then sections under 11px semibold uppercase secondary
  headings, related beads as rows with their state badge, comments as panel cards. Lifecycle
  actions are header buttons ("Close bead…" opens a dialog with an optional reason field; "Reopen
  bead" for a closed bead) beside a More menu (Copy id, Copy as Markdown).

### Changes and Explorer: bars, groups, rows and marks

Introduced by [ui-ux-revamp.md](ui-ux-revamp.md) ("Changes and Explorer"), in
[changes/ChangesPanel.tsx](../../src/renderer/changes/ChangesPanel.tsx),
[changes/changeRows.tsx](../../src/renderer/changes/changeRows.tsx) and
[explorer/ExplorerPanel.tsx](../../src/renderer/explorer/ExplorerPanel.tsx).

- **Labelled select:** `Select` takes a `label` shown inside the control before the value, in the
  secondary colour ("Worktree main", "Compare with HEAD"); the accessible name stays the label.
  In a tight bar the value truncates first, then the label; the bar holding the selects never
  wraps, and the select whose value says the most (Compare with) does not shrink.
- **Filter bar:** the filter chips (as in Run and Notes: 22px, fully rounded, a count, a check
  when on) and a 24px search field with an icon, on one bar under the selects. Escape in the field
  clears it; the Explorer adds a Clear icon button while it holds text.
- **Group heading:** a list row in 11px semibold uppercase secondary text with a neutral count
  badge ("CHANGED 5").
- **Changed-file row:** the status letter (`StatusBadge`: monospace bold in its tone, the status
  word as name and tooltip, a dashed outline for Untracked), the path in 12px monospace with the
  directory secondary and the name in the foreground (strong on the selected row; secondary and
  italic for a generated file; the directory truncates first), then the `binary` and `staged`
  tags (16px, fully rounded, edge-strong outline, 10px secondary) and the size of the change
  (`+12 −30`, 11px monospace secondary).
- **Change marks in the tree:** a changed file carries the same status letter at the row's right
  end; a folder holding a change carries a warn dot named "Contains changes".
- **Match highlight:** the matched text of a name is marked with a 40% warn wash and strong text.
- **List footer:** a 28px `--color-panel` line with an edge top border, 11px secondary text:
  totals on the left (Changes: "6 files · +83 −233" with the counts in the added and removed
  roles; Explorer: "3 of 214 files match" or "4 files changed") and "updated just now" (then
  "N min ago", then the time) on the right.

### Panel group header and terminal strip

Introduced by [ui-ux-revamp.md](ui-ux-revamp.md) ("One header row per panel group" and "Terminal strip"), in
[ui/headerActions.tsx](../../src/renderer/ui/headerActions.tsx),
[workspace/GroupHeaderActions.tsx](../../src/renderer/workspace/GroupHeaderActions.tsx),
[workspace/dockview-theme.css](../../src/renderer/workspace/dockview-theme.css),
[workspace/UnifiedTabStrip.tsx](../../src/renderer/workspace/UnifiedTabStrip.tsx) and
[terminal/TerminalPanel.tsx](../../src/renderer/terminal/TerminalPanel.tsx).

- **Group header actions:** one header row per Dockview group, with an `--color-edge` bottom
  line. Dockview's tabs are on the left; the active panel's actions are a labelled group ("Changes
  actions") at the right end, small (`sm`) icon buttons and controls 4px apart, ending in the
  Maximize or Restore icon button. A panel has no header row of its own; a bar of selects or
  filters sits under the header only when the panel has one.
- **Header overflow:** when the actions do not fit beside the tabs, a "More … actions" icon button
  (the More glyph; `aria-haspopup="dialog"`, `aria-expanded`, `aria-controls`) replaces them and
  opens a popover holding the same controls, wrapping as needed: a non-modal dialog with the
  button's label, `--color-panel` surface, `--color-edge-strong` border, 8px radius, the menu
  elevation. Opening it focuses its first control; Escape closes it and returns focus to the
  button; a click outside it or focus moving out of it (Tab past its last control) closes it.
  Nothing in a header is clipped.
- **Terminal strip in the header:** the terminal group's header is its tab strip: it takes the
  room after Dockview's tab, scrolls its tabs, and ends in the pane actions ("Reset terminal
  (reattach session)", an icon button, and Sessions), then All tabs and New tab. Split and zoom
  are keyboard commands (Preferences, Keyboard). The pane actions collapse into "More pane
  actions" before the tabs are squeezed.
- **Tab menu:** opened from a tab by right-click, Shift+F10 or the menu key: Rename (F2), Move
  left, Move right, a separator, then Close tab (Delete) in the danger tone. A disabled item says
  why on its second line.

### Block-level change treatment (existing)

`BlockView` (`src/renderer/content/markdown.tsx`) wraps a changed top-level
rendered node in: `border-left: 2px solid var(--color-accent)`,
a 6% accent wash, `padding: 8px`, plus an absolutely
positioned `ChangedTag` pill (top-right, `changed`, bordered, panel
background). This is the precedent this design's per-item treatment follows
at finer granularity — same left-rail + wash shape, applied to an `<li>`
instead of its enclosing block.

### Item-level change treatment (new — this design)

- **Edited (intraline-diffable):** left rail in `--color-warn`, a 7% warn
  wash, no tag (the inline del/add spans already communicate "changed"
  without a label).
- **Edited (fallback, no clean intraline diff):** same rail/wash as above,
  plus a small `changed` mini-tag pill and the always-visible detail marker
  (below).
- **Added:** left rail in `--color-added`, a 10% added wash, `new` mini-tag
  pill.
- **Removed (ghost row):** dashed left rail in `--color-removed`, a 5%
  removed wash, struck-through dimmed
  (`--color-dim`) text, `removed` mini-tag pill, muted list marker. No
  detail affordance — the visible text already is the full "before" state.

### Mini-tag pill (new)

Small pill: `font-size: 10px`, `border-radius: 999px`, 1px border in the
role color at ~45-50%, background a 10-12% wash of the same role color,
text in the role color. Used inline, immediately after an item's text.
Distinct from `ChangedTag` (which is absolutely positioned and block-scoped)
— the mini-tag flows inline with item text since items vary in height and
wrap.

### Intraline diff spans (new)

- Removed span: `color: var(--color-removed)`, `text-decoration:
  line-through`, a 14% removed wash, `border-radius: 3px`.
- Added span: `color: var(--color-added)`, a 16% added wash,
  `border-radius: 3px`, `font-weight: 600`.

Both sit inline in prose (no monospace font override — unlike the raw
`DiffView.tsx`, which is monospace throughout).

### Always-visible detail marker (new)

A native `<details>`/`<summary>` disclosure, styled as a small (~16px)
rounded icon button (ⓘ), `color: var(--color-dim)` at rest, `--color-fg` on
hover/focus-visible with an `--color-elev` background. Chosen over a custom
JS popover so keyboard (Tab + Enter/Space) and screen-reader access come for
free. This reuses the interaction shape already established by
`BlockView`'s note-thread affordance (an expand-below-the-row disclosure),
not a new interaction pattern for the codebase — only the trigger's visual
form (icon button vs. hover-revealed "+") is new.

### Prose rail (new — non-list block extension)

Applied directly to `<p>`/`<h1>`-`<h6>`/a fenced code block
(`.ac-prose-changed`/`.ac-prose-added`/`pre.ac-code-changed`/
`pre.ac-code-added`, [src/renderer/styles.css](../../src/renderer/styles.css)):
the SAME rail colors as the item-level "edited"/"added" states
(`--color-warn`/`--color-added`), but a DISTINCT, deliberately lighter wash
alpha — `0.05`/`0.08` here vs. `0.07`/`0.1` for item-level — a role
distinction, not an oversight (a prior version of this record stated "same
wash colors," which the shipped values do not bear out): a standalone
top-level block (prose rail) reads as its own unit at a glance, so a lighter
wash keeps normal reading flow from feeling heavy across a whole paragraph
or code block, while an item-level row/list-item wash sits inside an
already-denser, already-inset list/table structure where a stronger wash
reads as "this row," not "this whole area." Also WITHOUT the mini-tag pill
on the clean path and without the item's inset/`margin-left` treatment — a
paragraph isn't nested inside a container the way a list item is, so it
keeps its normal block margins and gains only `border-left` + `background` +
slightly increased padding. Exact values are code-sourced (see the linked
stylesheet); this record states the role, not a value table that could
drift.

Table rows (`<tr>`) and blockquote children reuse the ITEM-level rail
colors rather than the prose rail, since they ARE contained children of a
multi-child container, structurally closer to a list item than to a
standalone paragraph — but the two do NOT share one wash-alpha story.
Blockquote children reuse the item-level states verbatim, including the
exact `0.07`/`0.1` wash alphas list items use (`blockquote >
.ac-item-edited`/`.ac-item-added` carry the identical declarations as
`li.ac-item-edited`/`.ac-item-added`). Table rows instead carry their OWN,
distinct — lighter, first-cell-scoped — wash alphas
(`tr.ac-item-edited`/`.ac-item-added` `td:first-child`/`th:first-child`);
exact values are code-sourced (see the linked stylesheet), not restated
here, per this record's own value-table-could-drift rule above.
Implementation notes not otherwise obvious from the rule shape alone:

- **Table row rail paints on the first cell, not the `<tr>` itself.**
  `border-collapse: collapse` means a table row's own box does not support a
  visible `border-left`/background the way `<li>`'s does, so the rail/wash
  live on `td:first-child`/`th:first-child` instead — see
  [ui-rendered-markdown-diff.md](ui-rendered-markdown-diff.md#decision--extension-non-list-block-types),
  "Tables".
- **Header rows decorate identically to body rows** (edited/added rail +
  wash, `th:first-child` mirroring `td:first-child`) and can never be
  ghosted/removed (a persisting table's header always pairs 1:1 against its
  old counterpart). Table added rows keep the `new` mini-tag pill (unlike
  the prose-rail "added" case, which is rail-only, no tag) — see
  [ui-rendered-markdown-diff.md](ui-rendered-markdown-diff.md#decision--extension-non-list-block-types),
  "Tables", for the full REJECT-corrected rationale.
- **Blockquote children get a legibility color override**
  (`color: var(--color-fg)`) layered on top of the reused item-level
  rail/wash: the enclosing `<blockquote>` sets `color: var(--color-dim)` for
  its own quoted text, which would otherwise dim a decorated child's own
  text and its intraline diff spans against the quote's already-muted
  styling. Blockquote children also OMIT the item-level `-10px`
  `margin-left` inset (like the prose rail, and for the same reason: a
  blockquote child isn't preceded by a list marker the way an `<li>` is).
- **Zebra restripe is a presentational-class mechanism, not a new color
  role.** A ghost `<tr>` shifts `:nth-child` parity for every following real
  row; `.ac-table-restriped`/`.ac-row-even` (computed by counting only
  non-ghost rows) keep every real row's stripe visually identical to a
  ghost-free render — no new token, no user-visible row index. See
  [ui-rendered-markdown-diff.md](ui-rendered-markdown-diff.md#decision--extension-non-list-block-types),
  "Tables", "Zebra-striping parity".

### Agent pane: subagents area

Introduced by [ui-subagents-area.md](ui-subagents-area.md) and implemented in
[src/renderer/agent/SubagentParts.tsx](../../src/renderer/agent/SubagentParts.tsx)
and [src/renderer/agent/SubagentsArea.tsx](../../src/renderer/agent/SubagentsArea.tsx).
All five reuse existing color roles; none adds a token.

- **Marker line:** a one-line button in the agent transcript that refers to
  work shown elsewhere. A 2px left rule in `--color-edge-strong`, `--color-dim`
  text, the state (glyph and word) right-aligned, a trailing chevron; hover
  uses the `--color-elev` wash, and `aria-current` adds that wash and turns the
  rule `--color-accent`. It never expands in place.
- **Count button:** the agent pane's header button shape carrying a tabular
  count and one state mark. The marks are the tab strip's own (filled `!`
  badge for needs-you, hollow ring for running), not new ones.
- **In-pane side area:** a `complementary` region owned by one pane. In a wide
  container it is a column beside the content, separated by an `--color-edge`
  rule; in a narrow one it is a layer over the content with a shadow on its
  free edge. The switch is a container query on the pane, never the window.
- **Status row:** a two-line list row: state glyph, title in `--color-fg`, a
  status line in `--color-dim` (role color for needs-you and failed), and a
  right-aligned meta column that is dropped first when space is short.
- **Type chip:** a small outlined chip with the 3px badge radius (`--color-edge`
  border, `--color-dim` text) naming a kind; a dashed `--color-edge-strong`
  border marks "background". Distinct from the mini-tag pill above, which
  carries a change role color. (It was fully rounded until the "Agent pane polish" package of the
  revamp moved it to the badge radius.)

### Agent pane: reading width, pickers, approval card and jump pill

Introduced by [ui-ux-revamp.md](ui-ux-revamp.md) ("Agent pane polish"), in
[agent/Composer.tsx](../../src/renderer/agent/Composer.tsx),
[agent/SessionPickers.tsx](../../src/renderer/agent/SessionPickers.tsx),
[agent/PendingCards.tsx](../../src/renderer/agent/PendingCards.tsx) and
[agent/AgentPane.tsx](../../src/renderer/agent/AgentPane.tsx). The pane's text
sizes stay fractions of the terminal font size; no token is added.

- **Width:** the transcript's content, the request cards, the composer and
  the banner that replaces it span the whole pane; there is no maximum width
  (`READING_WIDTH` is `w-full`). A 760px centred cap was built and removed.
- **Radius:** the composer, the user's message, menus and popovers use 8px;
  activity cards, the plan, error blocks and request cards use 5px; the
  `unsafe`/`changed` tone badges, the header's permission and experimental
  badges and key caps use 3px. Popovers and the Subagents sheet use the menu
  elevation instead of their own shadows.
- **Session picker:** a 22px quiet button in the composer's bottom bar, "Name
  value" with a chevron (the permission pickers show a shield in place of the
  name), secondary text with the value in the primary colour, an
  `--color-edge-strong` outline and `--color-elev` fill on hover and while
  open. It opens the shared menu: a section label "<Setting> for this
  session", one checked item per choice with its description as the second
  line, the dangerous choices after a separator in the danger tone with a
  second line that starts "Unsafe: runs tools without your approval or without
  a sandbox.", then the
  notes (the setting's own note on when a change takes effect, and "Applies to
  this session only", plus "New sessions start with the default in
  Preferences" for the Claude and Codex permission pickers).
- **Composer:** a `--color-control-edge` outline that turns accent while it
  holds focus; Send is the shared primary button (24px, arrow and word) and
  Interrupt the shared default button. The hint is a right-aligned line of its
  own under the box, naming the keys as key caps ("Enter send · Shift+Enter
  new line · / commands"); a narrow pane drops it. The box is its own
  container, so the bar's parts (the limits' reset times and quota text) give
  way by its width, not the pane's.
- **Approval card:** a 5px card with a `--color-warn` outline at 55% and a 3px
  warn bar on the left, no shadow. Its first line is the warn-toned "Approval
  needed" with a shield, then in secondary text what it is for and where:
  "Run a command on this computer in /repo", the host as a host chip for a
  remote project, and the request's own directory when it reports one. Then the harness's title, the full input, and the choices
  as the harness names them; "Deny and say why…" is a ghost button that
  shows a labelled reason field, sent with whichever deny the user then picks.
- **Jump pill:** a 28px fully rounded button with the menu elevation, centred
  at the bottom of the transcript while the reader is away from the end:
  "Jump to latest", then "· N new" in secondary text once main-thread entries
  arrived after they left.

### Top bar, Layout menu, problems indicator and first run

Introduced by [ui-ux-revamp.md](ui-ux-revamp.md) ("Top bar and Layout menu" and "First run"), in
[shell/ProjectTabs.tsx](../../src/renderer/shell/ProjectTabs.tsx),
[shell/LayoutMenu.tsx](../../src/renderer/shell/LayoutMenu.tsx),
[shell/StatusRegion.tsx](../../src/renderer/shell/StatusRegion.tsx) and
[shell/Welcome.tsx](../../src/renderer/shell/Welcome.tsx). No token is added.

- **Top bar:** one 36px row on `--color-panel` with an `--color-edge` bottom
  border and 8px side padding; it is the window's drag region and every
  control in it is not. On macOS it starts after an 80px reserve for the
  traffic lights. Left to right: the project tabs, a 1px `--color-edge`
  divider, Add project, Layout, Attention, Hosts, Manage projects, Logs,
  Preferences and the All projects area toggle. Below 1200px the Layout, Attention and Hosts buttons keep only
  their icons (the words stay in their accessible names).
- **Project tab:** 28px, 5px radius, 13px; the position number in 10px
  monospace `--color-dim`, the connection dot, the name (truncated at 180px)
  and the attention marks. No host chip, host code or `user@host`: the
  tooltip holds the full connection. Active: `--color-edge-strong`
  outline, `--color-bg` fill, semibold `--color-fg-strong` text; inactive:
  `--color-dim`, the `--color-elev` wash on hover. Tabs that do not fit leave
  the row (the active one and those that need the user stay) and are listed in
  a ghost "N more" menu with their chords.
- **Layout menu:** the shared menu, in labelled sections: View (Edit and
  Review as checked items with their chords), "Panels of this project" (one
  checked item per open panel), "Reset this view's layout" (the column
  ratios), and last "All projects area" (show the area with its chord, its
  panels, reset the area). The button
  reads "Layout: <view>" with the panels icon and a chevron.
- **Problems indicator:** a ghost button at the status bar's right end,
  present only while there are warnings or errors: an alert glyph and
  "N warnings" in `--color-warn`, an error glyph and "N errors" in
  `--color-removed`.
- **Welcome:** a single column at most 680px wide on `--color-bg`, 48px from
  the top: a 15px semibold title, one line of `--color-dim` text, two
  first-action cards side by side (`--color-panel`, `--color-edge-strong`
  outline, 16px padding, a 13px semibold heading with an icon, one line of
  `--color-dim` text and a 32px button; the local folder's is primary), a line
  of key caps, then the setup check.
- **Setup check row:** 34px rows in one `--color-edge-strong` outlined list on
  `--color-bg`, separated by `--color-edge`: a glyph (a check in
  `--color-added` when found; an alert in `--color-warn` when a needed tool is
  missing; a dash in `--color-dim` when an optional one is), the tool in 12px
  semibold monospace, what it means in words, and the path in 11px monospace
  `--color-dim`. The section heading is 11px capitals in `--color-dim` with a
  "Check again" button at its right.

### All projects area

Introduced by [ui-global-area.md](ui-global-area.md) (the area with Attention), in
[globalArea/WindowBody.tsx](../../src/renderer/globalArea/WindowBody.tsx),
[globalArea/AreaToggle.tsx](../../src/renderer/globalArea/AreaToggle.tsx),
[workspace/GroupHeaderActions.tsx](../../src/renderer/workspace/GroupHeaderActions.tsx),
[attention/InboxList.tsx](../../src/renderer/attention/InboxList.tsx) and
[workspace/dockview-theme.css](../../src/renderer/workspace/dockview-theme.css).
No token is added.

- **Area sash:** a 3px separator in `--color-edge-strong` between the two
  areas, `--color-accent` on hover and keyboard focus.
- **Area toggle:** an icon button whose glyph shows the dock side; the pressed
  form has the `--color-edge-strong` outline, the `--color-elev` wash and
  `--color-fg-strong`.
- **Area label:** "All projects" in 10px semibold capitals in `--color-dim`
  at the right end of every area group header, after the panel's own header
  actions; it truncates first when the row is narrow.
- **Here tag:** a 14px pill with an `--color-edge-strong` border and the word
  "here" in 10px `--color-dim`, on rows of the project on screen in the docked
  list only; the row's project name is then semibold `--color-fg-strong`.
- **Focused-area accent rule:** a selected tab draws its accent line only in
  the area that holds keyboard focus; the other area draws it in
  `--color-edge-strong`. With the keyboard in neither, the project area keeps
  the accent.

### Hosts, locations and the attention inbox

Introduced by [ui-host-project-model.md](ui-host-project-model.md). The inbox
row and the count and unread marks are built with the attention inbox
([InboxList.tsx](../../src/renderer/attention/InboxList.tsx),
[AttentionButton.tsx](../../src/renderer/attention/AttentionButton.tsx), the
project tabs in [ProjectTabs.tsx](../../src/renderer/shell/ProjectTabs.tsx));
the host chip and the host identity hues are built for the status bar (project
tabs and Manage projects rows no longer show it)
([HostChip.tsx](../../src/renderer/hosts/HostChip.tsx)); the inbox row still
shows the interim chip (below); the location chip is built for the panels
([LocationChip.tsx](../../src/renderer/locations/LocationChip.tsx)); the offline
card is built for a window whose host is down
([OfflineCard.tsx](../../src/renderer/windows/OfflineCard.tsx)). They reuse existing roles.

As built:

- **Inbox row:** one button per row (harness icon, the reason word in 10px
  semibold capitals in its role color, the title in `--color-fg-strong`; a
  second line in `--color-dim` with the project in `--color-fg`, `›`, the
  window name and the host chip), the unseen dot, a ghost Dismiss for a
  problem or finished item, and the age at the right. Hover and focus give
  the row the `--color-elev` wash and a 2px accent left edge. Sections are
  10px capitals in `--color-dim` with a count badge (warn for Needs you,
  removed for Problems, neutral for Finished) and the order in plain words.
- **Interim host chip (inbox row only):** the host's name (`local` for this
  computer), 10px monospace, a 1px `currentColor` outline in `--color-dim`, the
  height of the mini-tag pill, named "host <name>". It has no short code, hue
  or state yet.
- **Host identity hues:** `--color-host-1` to `--color-host-4`, assigned to
  remote hosts in the order they were first seen, repeating after four; this
  computer uses `--color-dim`. Identity only, never a status.
- **Host chip:** a host's short code (up to three characters; `loc` for this
  computer) in a 1px outlined pill, text in the host's hue, 10px monospace, the
  height of the mini-tag pill. The border carries the state: solid
  `currentColor` when connected; dotted `--color-warn` while connecting or
  reconnecting; dashed `--color-removed` with a leading `!` in the removed role
  when offline or failed. Named "host <name>, <state word>"; its tooltip gives
  the name, the address and the state in words. In the status bar it is a
  button that opens the Hosts dialog (with the focus ring); elsewhere an image.
  The code is never shortened.
- **Count and unread marks:** a filled warn circle with the count in 10px bold
  `--color-bg` (the tab strip's needs-you mark), and a 6px `--color-accent`
  dot, on the Attention button and on a project tab, as specified below.
- **Popover:** the Menu surface (`--color-panel`, `--color-edge-strong`
  border, `rounded-lg`, `elevation-menu`), 520px wide and never wider than the
  window less 8px each side, under the button and kept inside the window.
- **Coverage line:** under the list, a removed-role 8px dot, one sentence in
  11px `--color-dim` and a ghost button (Connect or Open).
- **Location chip:** a 22px-high button at the left of the first toolbar row
  of Changes, Explorer and Workgraph: the host chip, the directory
  middle-truncated to 32 characters in 11px monospace, and the mode word with
  its glyph (`⇄ following`, `⊙ pinned`) in `--color-dim`; at most 260px wide,
  the directory shrinking first. A 1px `--color-control-edge` border, `rounded-sm`;
  transparent with `--color-fg` text when following, filled with the
  `--color-elev` wash and `--color-fg-strong` text when pinned, so the mode is
  carried by fill and word, never by colour alone. Named "Panels show
  <directory> on <host>, following the active window" (or ", pinned"); its
  native tooltip gives the full directory and host. A shown location that
  nothing watches adds the words "not live" in `--color-warn` after the mode
  word (never colour alone: the words carry it), ", not updated live" to the
  name, and a note line at the top of the menu and in the tooltip saying why
  and what updates the panels. Enter or a click opens the
  shared Menu: the two modes as checked items, then a separator, a "Pin to"
  label and the project's other locations on every host (a description says
  "The project directory" or "A window of this project", followed by "on <host>"
  when the location is on another host than the shown one). The focus ring is the
  standard one. One `aria-live="polite"` region (no status role), placed outside
  every panel, announces "Panels now show <directory> on <host>" when the
  location changes within a project.

As designed:

- **Inbox row:** the status row with a reason word in its role color
  (warn for approval and question, removed for stopped and failed, accent for
  finished) before the title, and a second line of origin (project, window,
  host chip). The right-aligned meta column holds the age and an optional
  ghost Dismiss button; the age is dropped first when space is short.
- **Count and unread marks:** on a top-bar button or a project tab, the tab
  strip's filled count badge in the warn role means "this many need you"; a
  6px dot in `--color-accent` means "something unseen". The two never merge
  into one number.
- **Offline card:** a centered card on `--color-panel-2` with a
  `--color-edge-strong` border inside a window body: heading, one sentence of
  consequence in `--color-dim`, a removed-role badge with the reason in
  monospace, then Reconnect (primary) and Open Hosts and Show in Logs
  (secondary).

### UX revamp patterns (proposed, not implemented)

Introduced by [ui-ux-revamp.md](ui-ux-revamp.md). The revamp's foundations
are implemented (see [Foundations](#foundations)); the items below are
proposed extensions: no code implements them yet, and each is removed from
this record if its package is not taken up. Values per colour scheme are in
[schemes.json](../../design/mockups/ux-revamp/schemes.json).

- **Spacing app-wide:** steps of 4px outside the shared controls too, which
  needs a decision on the spacing base (see Foundations).
- **Motion and layers:** 120ms for hover and press, 160ms for overlays, none
  under reduced motion; layer order panels, sticky bars, popovers and menus,
  dialogs, toasts.
- **Colour tokens still to add:** `--color-host-1` to `--color-host-4`, seven
  `--syn-*` code colours, and the terminal palette.
- **Colour scheme:** one record of values for every token (interface,
  syntax, terminal), applied at runtime, with a picker. Text roles meet 4.5:1
  and interface parts 3:1 on every surface they are drawn on; status always
  has a word, letter or shape.
- **Filter chip:** a fully rounded toggle, 22px high, with a label and a
  count; on = accent border, accent wash and strong text.

### Mixed windows and vendor panes (proposed, not implemented)

Introduced by [ui-mixed-windows-and-vendor-panes.md](ui-mixed-windows-and-vendor-panes.md). No code
implements these; each is removed from this record if its design is not taken up. They add no colour
role: every one uses the existing text, accent, warning and danger roles, and each state has a word or
a shape beside its colour.

- **Roster:** a row of 12px pane glyphs at the start of a tab whose window has more than one pane, at
  most three, then "+n"; the active pane's glyph at full strength, the others dimmed.
- **Framed harness glyph:** a harness mark inside a terminal frame, for a pane that runs the vendor's
  own terminal program.
- **Kind chip:** the word "TUI" in the small chip shape; a label in a tab, a button in a pane bar.
- **Terminal UI pane bar:** one row over a terminal pane, the agent header's height, type size and
  tones, with the kind, the session id and an approvals chip.
- **Session id chip:** the first four and last four characters in the monospace face, the whole id in
  the tooltip, click to copy.
- **Background ring:** the running ring drawn dashed and still, for "idle with background work".
- **Permission shields:** the shield glyph with a question mark (unverified, warning tone), struck
  through (acts without asking, danger tone, with the `unsafe` badge) or with a check (verified).
- **Turn divider:** a hairline across the transcript with a short centred caption in the muted text
  role, saying who started a turn.
- **Speaker label on a notice row:** a small label in the muted text role ("Cockpit", or the harness
  and "notice") at the start of the existing notice row.
- **About this pane:** a popover of the shared anatomy with two short lists and one closing sentence.
- **Row Stop:** a quiet 22px button at the end of an active row of the subagents area, reading
  "Stopping…" while it waits; the Stop all confirm replaces the area's header in place.

## Typography & Spacing (existing, reused as-is)

Implementation: the `.agent-cockpit-markdown` rules in
[src/renderer/styles.css](../../src/renderer/styles.css). List
items (`li { margin: 0.2em 0; }`) and list containers
(`ul, ol { margin: 0.6em 0; padding-left: 1.6em; }`) are unchanged by this
design; the new per-item treatments apply padding/border to the `<li>`
without altering these base rules.

## Linked Documents

- [docs/design/ui-rendered-markdown-diff.md](ui-rendered-markdown-diff.md) — the design record that introduced the diff roles/patterns above.
- [docs/design/ui-subagents-area.md](ui-subagents-area.md) — the design record that introduced the agent-pane subagents-area patterns.
- [docs/design/ui-host-project-model.md](ui-host-project-model.md) — the design record that introduces the host, location and inbox patterns (the inbox is built; the rest is proposed).
- [docs/design/ui-mixed-windows-and-vendor-panes.md](ui-mixed-windows-and-vendor-panes.md) — the design record that proposes the mixed-window and vendor-pane patterns (not implemented).
- [docs/design/ui-ux-revamp.md](ui-ux-revamp.md) — the design record that introduced the revamp foundations, the shared states and the dialog and menu anatomy (implemented) and proposes the colour schemes and remaining patterns.
