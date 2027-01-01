<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=design_breakout -->

# Command-Line Keys In The Agent Pane

## Summary

**Status: partly built.** This is the interaction design for the native-pane-readline proposal (kept
outside the published tree); the proposal owns scope, architecture, tests and phasing, and this record
owns what the user sees and presses. [What is built](#what-is-built) says which parts exist; everything
else here is still a design.

The message box of a native agent pane (Claude, Codex, and any later harness) gains the editing keys
of a Unix command line: readline line editing with a kill ring, recall of sent messages with Up/Down,
a reverse search on `C-r`, and a keyboard interrupt on `C-c`. The keys act only while the message box
has focus. They are on by default, the active key set is named in the composer, a cheat sheet is one
key away, and each key can be switched off.

Two rules frame everything else. The keys never act in a terminal pane, so vim, a shell, byobu, screen
or any other multiplexer running there receive exactly what they do today, and the app's Byobu prefix is untouched.
And the reverse is put right first: where the app's own chords take a key from a program in a
terminal pane today, the key is returned to the program. The [conflict matrix](#conflict-matrix) shows
every key against every place focus can be.

Notation: `C-x` is Control+x. `M-x` is Meta+x: Alt on Linux, Option on macOS. "Primary" is
Command on macOS and Control elsewhere.

### What is built

Built (phase 2, and the search and history controls of phase 3), the same for every native harness:

- Every phase 2 key in the [key table](#key-table), with the platform defaults it gives, and the
  differences below. Source: `src/renderer/agent/composerKeys/` (`bindings.ts` is the table).
- Recall with Up/Down and `C-p`/`C-n`, kept per project across restarts; reverse search with `C-r` and
  `C-s` ([Reverse search](#reverse-search)); the "Keys" label, the cheat sheet (F1, and Command+/ on
  macOS); in Preferences > Keyboard, "Agent message box": the key set (Readline or System),
  "Remember sent messages" and "Clear history" for this project or all projects.
- The window-level chords (the view switch, the create chords, the app chords) stand down for a key the
  message box takes.

Differences from this design, where the app's existing behaviour won:

- Off macOS `C-w` is off: Control+W already closes the agent tab there. The cheat sheet lists it as off,
  with the reason.
- Up in an empty box with queued messages takes back the newest queued message, as before; history is
  recalled only when nothing is queued.
- Off macOS, Control+E and Control+R pressed in a message box are the box's; there is no replacement
  chord for the Edit and Review views from there yet (that is phase 1). Preferences says so on both rows.
  There are no first-use notices.
- On macOS `M-b`, `M-f` and `M-y` are not offered: Option+letter types a character until Option as Meta
  exists (phase 4). Option+Left/Right, Option+Backspace and Option+Delete work.
- The System key set claims nothing: no line keys, no recall, no search and no F1. The "Keys" label
  stays, so the cheat sheet can still be opened.
- With "Remember sent messages" off, what is already stored stays until Clear history, and new messages
  are recalled only until the app quits.
- The draft set aside by Up or by an accepted search match is kept beside the draft, so it survives a
  project switch. Primary+Enter in the search sends the match and then puts the set-aside draft back in
  the box. A hand-off that arrives while the box holds an unedited recalled message is added to the
  user's own draft, not to the recalled message.
- While the search previews a match, the box is read-only: the Send button is off, no key in the box
  sends or picks from the `/` or `@` list, and that list is hidden. In the search field `C-e` (and on
  macOS `C-a`) move to the end (start) of the search text, so the view chords stand down there too.
- The cheat sheet is one column at every width.

Not built: phase 1 (terminal pass-through; what a terminal pane receives is unchanged), the `C-c` rule
and the [Interrupt](#interrupt) state, the first-use notices, the per-key table in Preferences, and
phase 4 (Option as Meta, case commands, transcript pager keys, `C-n`/`C-p` in the command list). The
diagram's Armed and Interrupted states are therefore not built.

## Diagram

The composer's modes and what moves between them. Every transition is caused by a key or a click and
is immediate.

```mermaid
stateDiagram-v2
  direction LR
  [*] --> Editing
  Editing --> Browsing: Up or C-p at the top edge
  Browsing --> Browsing: Up, Down
  Browsing --> Editing: type or edit
  Browsing --> Editing: Down past newest (draft restored)
  Editing --> Searching: C-r
  Browsing --> Searching: C-r
  Searching --> Searching: type, C-r, C-s
  Searching --> Editing: Enter, C-j, Tab (accept)
  Searching --> Editing: Escape, C-g (cancel)
  Searching --> Sent: primary+Enter
  Editing --> Armed: C-c, empty draft, turn running
  Armed --> Editing: 2 s pass, C-g, any other key
  Armed --> Interrupted: C-c
  Editing --> Sent: Enter
  Sent --> Editing
  Interrupted --> Editing
```

## Decision

### Where the keys act

Only in the message box of an agent pane, and only while it has keyboard focus. The search field
described below is part of the composer and has its own short key list. Nothing here acts in a
terminal pane, in the harness's own terminal UI, in dialogs, or in any other text field.

This is an invariant, not a default: the layer listens on the message box and the search field and
nowhere else. It cannot see a key pressed in a terminal pane; it has no access to the Byobu prefix and
can neither use up nor cancel an armed prefix; and Control+A in a message box has no bearing on
Control+A in a terminal pane. An agent pane placed in a split beside terminal panes is still a message
box, not a terminal: the Byobu prefix and the terminal chords do not act in it, which is how the app
already behaves.

Three rules hold for every key:

1. **A plain character always types.** Only Control chords, Meta chords (see
   [Meta](#meta-on-macos-and-other-layouts)) and a few non-character keys are claimed.
2. **Never during composition.** While an input method is composing, with AltGr held, or with Control
   and Alt held together, every key is left alone.
3. **Nothing destructive by surprise.** No key here ends a session, closes a tab or window, or sends
   text that is not visible in the message box.

### Key table

"Before" is what the key does in the message box today. "On" means claimed by default; "off" means
present in Preferences but not claimed unless switched on. Phase refers to the proposal's delivery
order; phase 1 is the terminal pass-through and binds no composer key.

**Moving**

| Key | Command | macOS | Linux | Before, and how a conflict is resolved | Phase |
| --- | --- | --- | --- | --- | --- |
| `C-a` | Start of line | on | **off** | macOS: same as native. Elsewhere it is Select All and stays so; Home does the job | 2 |
| `C-e` | End of line | on | on | macOS: same as native. Elsewhere it switched to the Edit view; from the message box it no longer does (notice shown once) | 2 |
| `C-b`, `C-f` | Back, forward one character | on | on | macOS: same as native. Elsewhere unused | 2 |
| `M-b`, `M-f` | Back, forward one word | Option+Left/Right always; the letters need Option as Meta | on (Alt+B, Alt+F) | macOS: the letters type a symbol unless the setting is on. Elsewhere unused | 2 (arrows), 4 (letters on macOS) |
| Up, `C-p` | Up a line; at the top edge, previous sent message | on | on | Caret movement only | 2 |
| Down, `C-n` | Down a line; at the bottom edge, next sent message or the set-aside draft | on | on | Caret movement only | 2 |
| `M-<`, `M->` | Start, end of the draft | with Option as Meta | on | The platform's own keys keep working | 4 |

**Deleting, killing and yanking**

| Key | Command | macOS | Linux | Before, and how a conflict is resolved | Phase |
| --- | --- | --- | --- | --- | --- |
| `C-k` | Kill to end of line (at the end: the newline) | on | on | macOS: native kill, now into the shared kill ring. Elsewhere unused | 2 |
| `C-u` | Kill to start of line (at the start: the newline before) | on | on | Unused | 2 |
| `C-w` | Kill back to whitespace | on | on, subject to the spike | macOS: unused. Elsewhere the menu's Close accelerator, which closes the window; from the message box it must not (proposal, spike) | 2 |
| `M-Backspace` | Kill back one word (letters and digits) | on (Option+Backspace) | on (Alt+Backspace) | macOS: native word delete, now into the kill ring. Control+Backspace elsewhere is left native | 2 |
| `M-d` | Kill forward one word | Option+Delete always; the letter needs Option as Meta | on (Alt+D) | As `M-b` | 2, 4 |
| `C-d` | Delete the character after the caret; nothing on an empty draft | on | on | macOS: same as native. Never an end-of-input | 2 |
| `C-h` | Delete the character before the caret | on | on | macOS: same as native | 2 |
| `C-t` | Swap the two characters around the caret | on | **off** | Elsewhere it opens a terminal tab and keeps doing so | 2 |
| `C-y` | Yank the newest kill | on | on | macOS: native yank, now from the kill ring | 2 |
| `M-y` | Right after a yank, replace it with the next older kill | with Option as Meta | on (Alt+Y) | Unused | 2, 4 |
| `C-/`, `C-_` | Undo | on | on (`C-/` is the reliable one) | Unused. The platform's undo and redo keys are unchanged | 2 |
| `C-j` | New line | on | on | Unused. Shift+Enter is unchanged | 2 |
| `M-u`, `M-l`, `M-c` | Upper-case, lower-case, capitalise the word | with Option as Meta | on | Unused | 4 |

**History and search**

| Key | Command | All platforms | Before, and how a conflict is resolved | Phase |
| --- | --- | --- | --- | --- |
| `C-r` | Open reverse search; in the search, next older match | on | macOS: unused. Elsewhere it switched to the Review view; from the message box it no longer does (notice shown once) | 3 |
| `C-s` | In the search only: next newer match | on | Not claimed outside the search | 3 |
| Up, Down | In the search: older, newer match | on | | 3 |
| Enter, `C-j`, Tab | In the search: put the match in the message box, do not send | on | Differs from a shell, where Enter runs the line | 3 |
| Primary+Enter | In the search: accept and send | on | Unused in the message box today | 3 |
| Escape, `C-g` | In the search: cancel and restore the draft | on | Escape elsewhere is unchanged | 3 |

**Flow**

| Key | Command | All platforms | Before, and how a conflict is resolved | Phase |
| --- | --- | --- | --- | --- |
| `C-c` | With a selection: the platform's key (copies off macOS). Otherwise: clear a non-empty draft; on an empty draft with a turn running, first press arms and the second within 2 s interrupts | on | macOS: unused. Elsewhere copy, which is kept whenever there is something to copy | 3 |
| `C-l` | Scroll the transcript to the latest output and follow it | on | Deletes nothing; not the harness's `/clear` | 2 |
| Shift+PageUp, Shift+PageDown | Scroll the transcript one page; focus stays in the message box | on | Unused | 2 |
| `C-g` | Cancel the search or an armed interrupt; close the cheat sheet | on | Unused | 3 |
| F1; Command+/ on macOS | Open the cheat sheet | on | Unused | 2 |

**Left alone, on purpose**

| Key | Why |
| --- | --- |
| `C-v`, `C-x`, `C-z` off macOS | Paste, Cut, Undo. Present in Preferences, off |
| `C-z` everywhere as "suspend" | No job control here |
| `C-m` | Off macOS it is the menu's Minimize; Enter is adjacent |
| `C-o`, `C-v` on macOS | Whatever the platform does |
| `C-q`, `C-s` outside search | No flow control here |
| Tab | Moves focus unless a list is open |
| Escape outside search | Its existing meanings (close the command list, close pane areas) |
| Every Command chord, every Control+Shift chord, Control+backquote, Control+digit, Control+comma | The app's own shortcuts, unchanged |

### Conflict matrix

Every key this design binds, and every chord the app owns, against every place keyboard focus can be.
"Program" means the key is delivered to whatever runs in the pane. The "vim uses it for" column is why
it must be. † marks a cell that differs from today: in some configuration (mostly off macOS; the
proposal lists which) the app currently takes that key from the program, and phase 1 returns it. "Armed" is a terminal pane within two seconds of the
Byobu prefix (Control+A, when that setting is on): the prefix handler consumes the next key whatever
it is.

**Control keys the composer binds**

| Key | Composer | Terminal pane | Armed | vim uses it for | Transcript, elsewhere |
| --- | --- | --- | --- | --- | --- |
| `C-a` | start of line (macOS); Select All (elsewhere, binding off) | Byobu prefix if on, else program | sends a literal Control+A to the program | increment a number | Select All off macOS |
| `C-b` | back a character | program | swallowed | page up | nothing |
| `C-c` | copy if selected; else clear draft; twice on empty: interrupt the agent | program, always | swallowed | interrupt, leave insert mode | copy off macOS |
| `C-d` | delete a character; nothing when empty | program † | swallowed | half page down | nothing |
| `C-e` | end of line | program † | swallowed | scroll down a line | Edit view off macOS |
| `C-f` | forward a character | program | swallowed | page down | nothing |
| `C-g` | cancel search, armed interrupt, cheat sheet | program | swallowed | show file position | nothing |
| `C-h` | delete back a character | program | swallowed | backspace | nothing |
| `C-j` | new line | program | swallowed | line feed | nothing |
| `C-k` | kill to end of line | program | swallowed | digraph (insert mode) | nothing |
| `C-l` | transcript to the latest output | program | swallowed | redraw | nothing |
| `C-n` | down a line, then next sent message | program | next tab | next line, completion | nothing |
| `C-p` | up a line, then previous sent message | program | previous tab | previous line, completion | nothing |
| `C-r` | search sent messages | program † | swallowed | redo | Review view off macOS |
| `C-s` | in the search only: newer match | program | swallowed | (terminal flow control) | nothing |
| `C-t` | swap characters (macOS); new terminal tab (elsewhere, binding off) | program † | swallowed | tag pop; indent | new terminal tab off macOS |
| `C-u` | kill to start of line | program | swallowed | half page up | nothing |
| `C-w` | kill back to whitespace | program † | swallowed | window commands; delete word | closes the window off macOS (menu) |
| `C-y` | yank | program | swallowed | scroll up a line | |
| `C-/`, `C-_` | undo | program | swallowed | none | nothing |

Control keys the composer does **not** bind and vim needs all pass in a terminal pane and do nothing
new in a composer: `C-v` (visual block), `C-o` and `C-i` (jumps), `C-[` (Escape), `C-x` (decrement),
`C-]` (tag jump), `C-6` (alternate file), and Control+B for a multiplexer running in the pane
that uses it as its prefix.

**Meta and non-character keys**

| Key | Composer | Terminal pane | Armed | Transcript | Elsewhere |
| --- | --- | --- | --- | --- | --- |
| `M-b` `M-f` `M-d` `M-y` `M-u` `M-l` `M-c` `M-<` `M->` | the Meta command (macOS: only with the composer's Option as Meta) | program, as today (macOS: Option still types its character) | swallowed | nothing | nothing |
| `M-Backspace`, Option+Delete | kill a word | program | swallowed | nothing | nothing |
| Up, Down | move; at the edge, sent messages | program | swallowed | scroll | platform |
| Shift+Arrow | extend the selection | Byobu pane move if on, else program | pane move | nothing | platform |
| Shift+PageUp, Shift+PageDown | scroll the transcript | the terminal's own scrollback, as today | swallowed | scroll | platform |
| Enter | send; in the search: use the match | program | swallowed | activates the focused control | platform |
| Primary+Enter | in the search: use and send | reserved-modifier chord, unused | swallowed | nothing | nothing |
| Tab | move focus; in the search or command list: accept | program | swallowed | move focus | move focus |
| Escape | cancel the search; else as today | program † (today a workgraph focus elsewhere also reacts) | swallowed | back to the message box (phase 4) | closes overlays |
| F1 | cheat sheet | program (byobu and others use it) | swallowed | cheat sheet | nothing |
| Command+/ (macOS) | cheat sheet | app chord, unused in terminals | n/a | cheat sheet | nothing |
| F2 to F10, F12, with any modifier | nothing | program | swallowed | nothing | F2 renames a focused tab in the strip |
| F11 | nothing | macOS: program. Elsewhere: full screen (the window's) | swallowed | as elsewhere | full screen off macOS |

**Keys on the transcript (phase 4)**

| Key | Composer | Terminal pane | Transcript region focused | Elsewhere |
| --- | --- | --- | --- | --- |
| `j` `k` | type the letter | program (vim: down, up) | scroll a line | nothing |
| `g` `G` | type the letter | program (vim: top with `gg`, bottom) | top; latest output | nothing |
| Space, `b` | type | program | page down, page up | platform |
| `i` | type the letter | program (vim: insert) | focus the message box | nothing |
| `/` | type; alone it opens the command list | program (vim: search) | not bound | nothing |

`g` once goes to the top, so a vim user's `gg` lands in the same place.

**Chords the app owns, and where they are allowed to act**

| Chord | macOS | Linux | Composer | Terminal pane |
| --- | --- | --- | --- | --- |
| Switch view | Command+E, Command+R | Control+E, Control+R; and Control+Shift+E, Control+Shift+R (new) | plain form yields to the composer; shifted form acts | plain form yields to the program †; shifted form acts |
| New terminal tab | Command+T | Control+T; and Control+Shift+N (new) | acts (transpose is off there by default) | plain form yields to the program †; shifted form acts |
| New Claude, Codex session | Command+Shift+T, X | Control+Shift+T, X | acts | acts |
| Split, close, zoom (mux) | Command+D, Shift+D, W, Shift+Z | Control+Shift+D, S, W, Z (the plain forms are given up) | does not act (terminal chords never act in an agent pane) | acts |
| Next, previous tab | Command+Shift+] and [ | Control+Shift+] and [ | acts | acts |
| Move between panes | Command+Option+Arrow | Control+Alt+Arrow | does not act today (proposal, open question 7) | acts |
| Jump to attention; subagents; ask agent | Command+Shift+J; B; K | Control+Shift+J; B; K | J and B act; K does not (it is a terminal chord) | J acts; K acts with a selection; B does not |
| Project 1 to 9; Preferences; Logs | Command+digit; Command+comma; Command+Shift+L | Control+digit; Control+comma; Control+Shift+L | acts | macOS: the Command forms act; the Control forms, accepted today, are given up †. Elsewhere: Control+digit yields to the program † (vim's alternate-file key is Control+6); comma and Shift+L act |
| Focus the terminal | Control+backquote | Control+backquote | acts | acts (reserved) |
| Byobu prefix and Shift+Arrow | Control+A then `z` `n` `p` `a` | the same | never | acts when the setting is on |

**Contested cells, and the decision for each**

1. **Control+A.** Three meanings: start of line in a composer, the Byobu prefix in a terminal, increment
   in vim. Focus decides, and nothing is shared: a composer never arms the prefix, and the prefix
   handler never sees a composer key. vim and a byobu or screen inside a pane reach their Control+A with
   Control+A then `a`, as today.
2. **Control+E, Control+R off macOS.** End of line and search in a composer, the program in a terminal,
   the view switch elsewhere. The view switch moves to Control+Shift+E and Control+Shift+R for use from
   a composer or a terminal.
3. **Control+T off macOS.** Left as "new terminal tab" in a composer by default; returned to the
   program in a terminal, where the new chord is Control+Shift+N.
4. **Control+W off macOS.** Kill a word in a composer, the program in a terminal (vim's window
   commands), and never "close the window" from either.
5. **Control+D.** Delete a character in a composer and never an end of input; the program in a
   terminal, where the mux's split moves to a shifted chord off macOS.
6. **Control+C.** The clear-and-interrupt rule in a composer. In a terminal it always goes to the
   program: an agent's turn can never be interrupted by a Control+C meant for a shell or vim.
7. **Escape.** Only ever "cancel the search" in a composer; always the program in a terminal. The
   workgraph focus stops reacting to an Escape that is not its own (the mux copy overlay that once did the same was deleted as dead code).
8. **Shift+Arrow.** Text selection in a composer, the Byobu pane move in a terminal. Already so.
9. **F1.** The cheat sheet only from a composer or the transcript; in a terminal it is the program's.
10. **Single letters.** Pager keys only when the transcript region itself has focus. In a message box
    they type; in a terminal they are vim's.
11. **Option on macOS.** The composer's "Option as Meta" changes nothing in terminal panes.

### Line and word semantics

A line is a logical line: it ends at a newline the user entered, not where the text wraps. `C-a`,
`C-e`, `C-k` and `C-u` work on that line. At a line boundary a kill takes the newline, so holding
`C-u` or `C-k` clears a multi-line draft a line at a time; consecutive kills join into one kill-ring
entry, so one `C-y` restores the lot.

`C-w` and `M-Backspace` are different on purpose, as in bash. With the caret after
`see src/app/main.ts`, `C-w` removes `src/app/main.ts` and `M-Backspace` removes `ts`.

The kill ring holds ten entries, is shared by every agent composer in the window, and is forgotten
when the app closes. It is separate from the clipboard: copy, cut and paste are untouched.

Every claimed edit is an ordinary step in the message box's undo history, so the platform's undo
(and `C-/`) steps back through kills, yanks and recalls alike.

### History

- **What is remembered:** each message sent from an agent composer, as sent, including slash
  commands. A message starting with a space is not remembered. A repeat moves the earlier entry to the
  newest position.
- **Scope:** the project. Every agent tab of the project, whichever harness, sees the same list.
- **Lifetime:** kept across restarts in the app's own profile, 500 per project, never on the project's
  host. Preferences can turn remembering off and clear what is kept.
- **Up at the top edge** recalls the previous entry: when the caret is on the first line and the draft
  is empty, or is an unedited recalled entry, or the caret cannot move up further. Anywhere else Up is
  an ordinary caret move. Down mirrors it at the bottom edge.
- **The draft is set aside, not lost.** On the first recall a quiet line under the message box reads
  "Draft set aside · Down to restore". Down past the newest entry brings it back; so does undo.
- **Editing a recalled message** makes it the draft. The remembered entry is unchanged.
- **A recalled slash command does not open the command list.** Typing does.
- While the command list is open, its keys win as today. In phase 4, `C-n` and `C-p` also move its
  selection.

### Reverse search

`C-r` opens a search row at the top of the composer card, in the place the queued-messages list uses
(above it when both show).

- The row holds a label that states the scope ("Search sent messages in this project"), a text field
  that takes focus, and a position ("3 of 12"). Under them is a one-line excerpt of the match with the
  matched text emphasised (weight and underline, not colour alone).
- The message box shows the current match in full, at normal text contrast on a recessed surface, and
  is read-only, so a long prompt can be read before it is accepted.
- The composer's hint line, which normally reads "Enter send · Shift+Enter new line · /
  commands", reads "Ctrl+R older · Ctrl+S newer · Enter to use · Esc to cancel" while the search
  is open. Key hints live there, not in the row.
- Typing narrows; `C-r` or Up goes older; `C-s` or Down goes newer. Matching is by substring,
  ignoring case unless the query contains a capital. An empty query shows the newest entry.
- **Enter puts the match in the message box and returns focus there. It does not send.** Enter again
  sends as usual. Primary+Enter accepts and sends in one step.
- Escape or `C-g` closes the row and restores the draft exactly as it was.
- **No match:** the row says "No match" with a warning glyph, the field stays editable, and the last
  match stays visible.
- **Nothing remembered yet:** the row says "No sent messages in this project yet" and Escape closes
  it.

### Interrupt

`C-c` has one rule, checked in order:

1. Something is selected: leave the key to the platform.
2. The draft is not empty: clear it. The line under the message box reads "Draft cleared · Ctrl+Y to
   bring it back".
3. The draft is empty and a turn is running: the first press shows "Ctrl+C again to interrupt" beside
   the Interrupt button for two seconds and gives that button its focus-ring treatment; a second press
   in that time interrupts.
4. Otherwise nothing.

The Interrupt button is unchanged and remains the pointer path. `C-c` never ends the session.

### Showing what is active

- **The hint line** under the message box, which today reads "Enter send · Shift+Enter new line ·
  / commands", gains one more item: a quiet button "Keys: readline" (or "Keys: system"). It opens the cheat
  sheet. When the pane is too narrow for the hint text, the button shortens to "Keys" with the same
  accessible name.
- **The cheat sheet** is a dialog titled "Composer keys", grouped as the tables above (Moving,
  Deleting and yanking, History and search, Flow), showing this platform's key labels as key caps.
  A key that is off is listed dimmed with the word "off". Under the title it says where the keys act:
  "In a message box only. Terminal panes are unchanged." A last group, "In terminal panes", lists the
  few chords the app keeps there on this platform (its own modifier's chords, the Byobu prefix when
  that setting is on, Control+backquote) and says every other key goes to the program. The footer links
  to Preferences. F1 opens it,
  as does Command+/ on macOS; Escape, `C-g` or F1 closes it and focus returns to the message box.
- **Notices.** The first time a key does something the platform or the app would not have done from
  this spot, one line appears above the message box, says what happened and what the key used to do,
  and offers "Keep" and the opposite choice. Two kinds: an app chord the composer took (off macOS:
  `C-e`, `C-r`, `C-w`, `C-y`; the notice for the first two names the shifted chord that now switches
  views), and Option typing a symbol where a word command was probably meant
  (macOS, Option+B, F or D). Each notice appears once per key and never again after either choice.
- **Kills are silent**, as in a shell. A yank-pop shows "Kill 2 of 5" in the line under the message box
  until the next key.

### Transcript keys (phase 4)

While the conversation region itself has focus (not a button, link or field inside it), and with no
modifier held: `j`/`k` scroll a line, Space/`b` a page, `g` goes to the top, `G` to the latest output
and resumes following it, and `i` or Escape returns focus to the message box. These are single-letter
keys, so they are active only on that focus, are listed in the cheat sheet, and have their own switch
in Preferences. Searching the conversation with `/` is not part of this design.

### Preferences

A new section, "Agent composer keys":

- **Key set:** Readline or System. System claims nothing; the message box behaves as it does today.
- **Keys:** the commands of the tables above, one row each, with this platform's key and an on/off
  switch. Rows that are off by default on this platform say why ("Select All on this platform").
- **Use Option as Meta** (macOS only), off by default.
- **Remember sent messages**, on by default, and **Clear history** (this project, or all).

There is no rebinding: a command's key is fixed; it is on or off.

### Meta on macOS and other layouts

On macOS, Option+letter types a character, and on several keyboard layouts Option is the only way to
type `@`, brackets or braces. So Option+letter is not claimed unless "Use Option as Meta" is on. With
it off the word commands still exist on keys that type nothing: Option+Left, Option+Right,
Option+Backspace and Option+Delete. With it on, Option plus a bound letter is the Meta command and no
longer types its character; the cheat sheet says so.

On Linux Alt+letter is Meta. AltGr, and Control and Alt together, are never claimed, which
keeps third-level characters and a screen reader's own modifier working.

### Keyboard and assistive technology

- The message box remains a native multi-line text field, so screen readers, input methods, dictation
  and spell check are unchanged.
- Tab and Shift+Tab always move focus. No key traps focus in the composer.
- The search field is a labelled search box. Each change of match is announced through the pane's
  polite status region as "Match 3 of 12" followed by the excerpt, and "No match" likewise.
- "Draft cleared", "Draft set aside" and "Ctrl+C again to interrupt" are status messages, announced
  and visible, never colour alone.
- The cheat sheet is a modal dialog: focus moves into it, Escape closes it, focus returns. Its content
  is real tables with header cells; keys are key-cap elements with text.
- No key depends on timing except the interrupt window, which fails safe (a late second press simply
  arms again). There are no prefix keys, so sticky keys work unchanged.
- Pager keys on the transcript (phase 4) are single letters; they act only while the transcript region
  itself has focus and can be switched off.

## Alternatives

| Alternative | Why it lost |
| --- | --- |
| Reverse search as a centred palette or modal dialog | It covers the transcript the user is usually reading while choosing, and breaks the readline shape of "search where I type". The inline row keeps the conversation in view |
| Reverse search that captures typing in the message box itself, as a terminal does | A text field cannot show a prompt, a query and a match at once; faking it needs composition and selection handling the browser already does for a real field, and a screen reader could not tell search from text |
| Enter in the search sends, as in a shell | A sent message costs money and cannot be withdrawn; recall-then-adjust is the usual path. One extra Enter is the price; primary+Enter covers the direct re-run |
| Escape keeps the match, as readline does | Everywhere else in the app Escape backs out with no change |
| One `C-c` interrupts at once | A habitual press would discard work in progress. With a draft present the first press already has a meaning (clear), so two presses is the only consistent sequence |
| `C-c` or `C-d` on an empty box ends the session, as a shell exits | Closing has its own confirmed path; a key that sometimes deletes a character and sometimes ends a session is the surprise rule 3 forbids |
| Escape as a Meta prefix (Escape then `b`) | Escape is already "close" throughout the pane, and a timed prefix fails with sticky keys |
| Option as Meta on by default on macOS | Breaks typing accented letters everywhere and `@`, brackets and braces on several layouts |
| Letting the Byobu prefix act from a message box, so Control+A then `n` works everywhere | Control+A is start of line in a composer on macOS and Select All elsewhere; a two-second prefix there would swallow the next character typed. Tab cycling already has chords that work from a composer |
| One "Option as Meta" switch for message boxes and terminal panes | It would change what vim and shells receive, which this design must not do |
| A vi key set for the message box now | Not a conflict with Byobu or with vim in a pane, since the message box is its own focus domain; deferred for size. The proposal records what it would need |
| Keeping the plain Control chords for the app off macOS and telling terminal users to remap vim | The app would keep overriding vim's window, redo and scroll keys and a shell's word delete and reverse search |
| System key set by default, Readline opt-in | Safest for a user who never uses a shell, but the request is for the pane to feel natural to one, and on macOS the layer only adds to native behaviour. Kept as an open question for Linux |
| Claim `C-a`, `C-v`, `C-x`, `C-z` off macOS by default | They are the keys every text box on those platforms shares; taking them breaks select-all, paste, cut and undo for everyone to serve start-of-line, which Home already does |
| History per session | Empties when a tab closes and after `/clear`; a prompt sent to one agent could not be recalled for another |
| History across all projects | Mixes unrelated codebases into every search and widens what one keypress can paste into the wrong project |
| History on the project's host for remote projects | Writes typed text, possibly a secret, to a possibly shared machine without being asked; adds a helper protocol and an old-helper case |
| A `/keys` slash command for the cheat sheet | The `/` list is for actions sent to or handled as session commands; help for the app's own keys belongs to the composer chrome. A button is also discoverable without knowing the command |
| A toast for every kill | A shell is silent on kill; noise on the most frequent keys |
| A full rebinding editor | Not asked for; on/off per key meets the need to resolve a conflict |
| Replacing the message box with an editor component | See the proposal's implementation options: it changes a control many seams rely on and still does not provide history or search |

## Mockups

No mockup is committed. Session-local HTML mockups were built and screenshot-checked while designing,
using the app's own tokens, with placeholder text only. They are scratch and are not linked from this
record. Their states, for anyone rebuilding them, are named in the [Flow](#flow) table. Promoting one
to `design/mockups/` is a decision for the user.

## Design Language Usage

Existing elements used, from [ui-design-language.md](ui-design-language.md) and the composer as built:

- The composer card (panel surface, edge border, accent border on focus) and its bottom control bar.
- The hint text style in the control bar (muted, small) for the "Keys" button.
- The line under and above the message box that carries notes and errors (dim text; alert role for
  errors).
- The popover list above the composer (the command list's surface, shadow and selected-row wash).
- The confirm row above the message box (bordered, tinted, two buttons), in its neutral form.
- The app's dialog, button, switch and select components for the cheat sheet and Preferences.
- Color roles: Text (fg, dim, muted), Focus/selection (accent), Structural boundary (edge), Changed
  (warn) for "no match" and the armed interrupt, paired with a glyph and words.

New elements this design introduces. They are extensions of the language and are to be added to the
design-language record in the change that builds them:

1. **Search row.** A strip inside the composer card, above the message box, separated by an edge
   rule: label, text field and position on one line, an excerpt on the next. Same inset and type size
   as the queued-messages header. While it is open the message box below it is drawn on a recessed
   surface (between the window background and the panel) to show it is a read-only preview.
2. **Key cap.** A small bordered chip in the monospace font (edge-strong border, panel-2 background,
   fg text) for a key name. Used in the cheat sheet, notices and status lines. Not a mini-tag
   pill (no role colour) and not a type chip (not a kind).
3. **Inline notice.** The existing confirm row in a neutral tone (edge border, panel-2 background,
   accent info glyph), with a "Keep" button and one alternative. Distinct from the warn-tone confirm
   row, which asks before a dangerous change.
4. **Key table.** In the cheat sheet and Preferences: rows of command name, key caps, and state; group
   headings in the dim small-caps style used by section headers.

## Flow

The diagram at the top shows the modes. Each maps to a mockup state.

| State | Mockup state | What is on screen |
| --- | --- | --- |
| Editing | `normal` | Composer with the "Keys: readline" button in the hint line |
| Editing, after a yank-pop | `yank` | Note line "Kill 2 of 5" |
| Editing, after `C-c` on a draft | `cleared` | Empty message box; note "Draft cleared · Ctrl+Y to bring it back" |
| Browsing | `recall` | A recalled message in the box; note "Draft set aside · Down to restore" |
| Searching, match | `search` | Search row with query, excerpt and "3 of 12"; the match on a recessed surface in the box |
| Searching, no match | `search-none` | Search row with "No match"; last match still in the box |
| Narrow pane | `narrow` | Editing and Searching at a narrow pane width |
| Armed | `armed` | "Ctrl+C again to interrupt" beside a ringed Interrupt button |
| Cheat sheet | `cheatsheet` | Dialog over the pane, with the scope line and the "In terminal panes" group |
| Notice, app chord | `notice-chord` | Notice row above the message box, Linux labels |
| Notice, Option | `notice-option` | Notice row above the message box, macOS labels |
| Preferences | `prefs` | The "Agent composer keys" section |

Transitions are immediate and unanimated. What persists: the draft and the set-aside draft persist
across Browsing and Searching and across a tab switch; the search query does not persist after the row
closes; the kill ring persists for the life of the window; history persists across restarts. Leaving
the pane (switching tab or project) while Searching cancels the search and restores the draft. An
Armed state ends on any key other than `C-c`.

Loading, disconnected and ended states of the pane follow its existing treatments. When the composer
is not shown (session ended or not attached) none of this is reachable. History can be browsed and
searched while a turn is running, since sending then queues.

### Journeys

No project user-journey document exists; an earlier design record kept its journeys in the record, and
this one does the same (the proposal lists creating one as an open question). All five are
**design-only**: no step has been built or walked in the running app, and there are no captures. Each
names the mockup state for the step.

#### Editing a long prompt

A user is writing a three-paragraph request and wants to rework the middle of it without the mouse.

1. Message box, state `normal`. They type; Shift+Enter or `C-j` starts each paragraph. Carried: the
   draft.
2. `C-p` twice moves up two lines; `C-a` goes to the start of that line; `M-f` (Alt+F, or Option+Right
   on macOS) steps over words.
3. `C-k` removes the rest of the line. They decide the sentence belongs at the end: `C-n` to the last
   line, `C-e`, `C-y`. The killed text appears there. Carried: the kill ring.
4. A path was typed wrong: `C-w` removes it in one press.
5. One edit too many: `C-/` steps back.
6. Enter sends. Success: the message appears in the transcript as written and the box is empty.

#### Recalling and adjusting an earlier prompt

A user wants to run yesterday's request again with one word changed.

1. Message box, empty. Up. State `recall`: the last sent message is in the box, caret at its end.
2. Up again, twice: older messages replace it. Carried: position in history.
3. `M-b` back to the word, `M-d` to remove it, type the new one. The message is now the draft; the
   remembered entry is untouched.
4. Enter sends. Success: the new message is in the transcript, and Up now shows it first.

Variant, with a draft in progress: at step 1 the half-typed draft is set aside and the note says so;
pressing Down past the newest entry at any point restores it exactly.

#### Reverse search

A user remembers asking about a migration some days ago but not the wording.

1. Message box. `C-r`. State `search`: the search row opens with focus in its field; the newest
   message shows in the box, read-only.
2. They type `migr`. The box shows the newest message containing it; the row shows the excerpt and
   "1 of 4".
3. Not that one: `C-r` twice. "3 of 4".
4. Enter. The row closes, the match is in the box as the draft, focus is back in the box. Nothing has
   been sent. Carried: the accepted text.
5. They change a filename and press Enter. Success: the adjusted message is sent.

Dead end handled: at step 2, a query with no match shows `search-none`; Backspace widens it again, or
Escape returns the draft they had before step 1.

#### Interrupt

An agent has gone down the wrong path mid-turn; the user's hands are on the keyboard.

1. Message box, empty, turn running. `C-c`. State `armed`: "Ctrl+C again to interrupt" beside the
   Interrupt button.
2. `C-c` again within two seconds. Success: the turn stops, as if the button had been pressed, and the
   pane shows its usual stopped state.

Variant, with text typed: the first `C-c` clears the draft (state `cleared`); `C-y` brings it back. A
turn is interrupted only by two presses on an empty box.

#### The same work on macOS and on Linux

The user of the journeys above moves from a macOS laptop to a Linux desktop.

1. On macOS every key in the journeys works as written, except that `M-f`, `M-b` and `M-d` are
   Option+Right, Option+Left and Option+Delete until "Use Option as Meta" is turned on. Pressing
   Option+F shows state `notice-option` once, offering the setting.
2. On Linux, `C-a` selects everything, as in every other text box there; Home goes to the start of the
   line. The cheat sheet shows `C-a` as "off" and Preferences can turn it on.
3. On Linux, the first `C-r` from the message box opens the search and shows state `notice-chord`:
   "Ctrl+R searches your sent messages here. The Review view is on Ctrl+Shift+R." with "Keep" and
   "Use Ctrl+R for Review view". Outside message boxes and terminal panes Ctrl+R still switches the
   view.
4. On Linux, Alt+F, Alt+B, Alt+D and Alt+Y work with no setting.

Success: the user can tell from the "Keys" button and the cheat sheet which keys are active on the
machine in front of them, and nothing they pressed closed a window or lost a draft.

#### vim and byobu beside an agent pane

A user has vim in one terminal pane, a shell in another, and an agent tab, and moves between them all
day. This journey is about nothing changing where it must not.

1. Terminal pane, vim. Control+W then `v` splits vim's window; Control+R redoes; Control+E and
   Control+Y scroll. The app does not react to any of them. (Off macOS two of these switched the app's
   view before; that is what phase 1 removes.)
2. Same pane. Control+A then `n` goes to the next tab through the Byobu prefix, as today. Control+A
   then `a` increments the number under vim's cursor.
3. The next tab is the agent tab; focus is in its message box. Control+A goes to the start of the
   line (macOS). Nothing is armed: the next key typed is typed.
4. Control+W removes the last word of the draft. Command+Shift+[ (Control+Shift+[ elsewhere) returns
   to the terminal tab; vim is exactly as it was left.
5. A byobu session running inside the shell pane: its function keys work, and its own prefix is
   reached with Control+A then `a`.

Success: at no step did a key meant for vim, the shell or byobu do something in the app, and at no
step did a key meant for the message box reach a terminal.

## State Ownership

| State | Owner | Survives |
| --- | --- | --- |
| Draft | Shared, in memory, per project and agent (as today) | Tab switch, unmount; not a restart |
| Set-aside draft and history position | Shared, in memory, per project and agent, beside the draft (`draftStore`) | Tab and project switches, an unmount; not a restart. Kept only while the box holds the recalled or accepted message unedited: typing, a send, a tab close or the project's removal ends it, so it never comes back over newer text. Clear history leaves it (Down still restores the draft) |
| Search query and current match | Surface-local, per composer | Nothing: closing the row discards them |
| Armed interrupt | Surface-local, per composer | Two seconds |
| Kill ring | Shared, in memory, per window | Tab and project switches; not a restart |
| Sent-message history | Shared, persisted by the main process in the app profile, per project | Restart; removed with the project or by Clear history |
| Key set, remember-history | Shared, persisted by the main process in the profile's database (not the settings file, which an older build's save would drop) | Restart |
| Per-key switches, Option as Meta (not built) | Shared, persisted app settings | Restart |
| Which notices have been shown | Shared, persisted app settings | Restart |

## Responsive Behavior

The composer is fluid inside a pane that can be any width; its own container, not the window, decides.
The thresholds follow the pane font, like the existing hint line.

- **Hint line.** When there is no room for the hint text (the existing threshold), the hint text is
  dropped, including the search key hints, and the button shortens from "Keys: readline" to "Keys". It
  is never removed, and the cheat sheet it opens carries every hint.
- **Search row.** Wide: label, field and position on one line, the excerpt on the next. Narrow: the
  label collapses to a magnifier glyph with the same accessible name; the field and the position always
  stay; the excerpt truncates with an ellipsis.
- **Notice.** The text wraps; the two buttons move under it when they no longer fit beside it.
- **Cheat sheet.** Two columns of groups in a wide window, one column in a narrow one; the dialog
  scrolls inside itself and never exceeds the window.
- **Preferences section.** The key table's "why off" text wraps under the row.

## Verification

The built parts are covered by unit and component tests under `src/renderer/agent/composerKeys/`
(the conflict matrix among them, in `bindings.test.ts`), the history store and IPC tests
(`electron/main/store/promptHistory.test.ts`, `electron/main/ipc/promptHistoryIpc.test.ts`) and a
built-app check with real keys on macOS, `scripts/screenshots/verify-composer-keys.mjs` (isolated
profile, faked agent IPC; it relaunches the app to check that history is kept). Not checked in a
built app: Linux and Windows, and the menu accelerators there. The journeys for phase 1, interrupt and
phase 4 cannot be walked yet.

## References

- Proposal: native-pane-readline (kept outside the published tree).
- The composer as built: `src/renderer/agent/Composer.tsx`; its key handling: the composer's
  `onKeyDown` in `src/renderer/agent/AgentPane.tsx` and `src/renderer/agent/composerKeys/useComposerKeys.ts`.
- The app's existing shortcuts: `src/renderer/workspace/tabShortcuts.ts:1-22`,
  `src/renderer/workspace/CockpitWorkspace.tsx:150-205`, `electron/main/menu.ts:14-118`.

## Linked Documents

- [docs/DESIGN.md](../DESIGN.md) — core design; links here.
- [docs/design/ui-design-language.md](ui-design-language.md) — the design language this record uses
  and extends.
- [docs/design/agent-pane-controls.md](agent-pane-controls.md) — the rules for commands and controls
  in the agent pane.
- [docs/design/unified-tabs.md](unified-tabs.md) — drafts, hand-offs and what the app remembers.
- The native-pane-readline proposal (kept outside the published tree) — the proposal this
  record belongs to.
