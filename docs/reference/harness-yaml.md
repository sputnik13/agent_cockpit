<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=reference -->

# harness.yaml

## Summary

`harness.yaml` chooses what the native agent pane's control bar (the row under the message box)
shows for each harness: Claude, Codex, Pi and Antigravity (agy). It can turn on the plan usage limits, and choose
whether the usage meter shows the context fill and the cost. It changes nothing else: every other
item it can name is already on screen, and the file is optional. This page is the complete
reference, written so that a person or an agent can write the file without reading the code.
Design and the rest of the pane: [agent-pane-controls.md](../design/agent-pane-controls.md)
("Current inventory", the harness status row).

Every fact here is taken from the code: the file is read by the helper's `agent-harness-config`
command ([agent_harness_config.go](../../remote-helper/agent_harness_config.go)), parsed by
`parseHarnessStatus` ([harnessStatus.ts](../../src/shared/agent/harnessStatus.ts)), and turned into
what the bar draws by `configuredLimits`, `configuredUsage` and `usageShownFor`
([limitItems.ts](../../src/shared/agent/limitItems.ts)). The examples at the end are parsed by the
real parser in [harnessYamlReference.test.ts](../../src/shared/agent/harnessYamlReference.test.ts),
which reads them from this page.

## Where the file lives

One file per host, at one fixed path, on the host the session runs on:

- `$XDG_CONFIG_HOME/agent-cockpit/harness.yaml` when `XDG_CONFIG_HOME` is set to an absolute path
  in the helper's environment;
- otherwise `~/.config/agent-cockpit/harness.yaml` (the home directory of the user the helper runs
  as). This is also the path on macOS: `~/Library/Application Support` is not used.

The helper's environment is the app's own for a local project (`LocalBrokerSpawn` passes the app's
`process.env`), and the SSH command channel's for a remote host. On a remote host the app runs this
command as `exec /bin/sh -c 'exec "$0" "$@"' <helper> agent-harness-config` over an SSH exec channel,
without a login shell (`remoteCommand` in `electron/main/agent/host/broker/spawn.ts`; only
`agent-start`, `agent-trust`, `agent-threads`, `agent-thread-action`, `agent-fork` and `agent-usage` use `-lc`), so the app itself reads no login profile
there. Which of the account's own files the shell that sshd starts for the command reads (for example
`~/.zshenv`, or `~/.bashrc` on some systems), and whether sshd adds variables, depends on that
host's shell and sshd configuration and is not verified here. So whether an `XDG_CONFIG_HOME` is seen
on a remote host is uncertain: put the file at `~/.config/agent-cockpit/harness.yaml` there, which
applies whenever the variable is not set.

Which host's file applies:

- A **local** project's sessions read the file on this computer.
- A **remote** project's sessions read the file on that remote host. Each remote host has its own
  file; nothing is copied between hosts. Two projects on the same host share that host's file.
- One file serves every project on its host. There is no per-project file.

The file rules (checked by the helper before the app sees the text):

- It must be a regular file of at most 64 KiB. A symbolic link is followed: a link to a regular file
  is read; a link to a directory or to anything else is treated like an unusable file.
- A missing file, a file that cannot be opened (permissions), a directory or other non-regular file,
  and a file over 64 KiB all mean **no config**. None of these logs a notice.

When it is read: when a session pane attaches to a live session of the project, and again every
time the app window gets focus back while such a pane is shown. It is not watched. To apply an
edit, switch back to the app window (or open the session's tab). A read that fails (the host
cannot be reached, an older helper that does not know the command) also means no config, and
replaces a config read earlier until the next successful read.

## Format

```yaml
version: 1
claude:
  colors: true
  separator: " | "
  lines:
    - [five-hour-limit, weekly-limit]
    - [context-used, cost]
```

| Key | Where | Type | Default | Meaning |
| --- | --- | --- | --- | --- |
| `version` | top level | the number `1` | none: required | Any other value (`2`, the string `"1"`) or a missing `version` makes the whole file unusable. |
| `claude`, `codex`, `pi`, `agy` | top level | mapping | absent | One section per harness. Each is optional and independent: a section affects only sessions of its harness. |
| `colors` | section | boolean | `true` | `false` turns off the warning colours of the limits button. The warning glyph and words stay. Any value that is not a boolean means `true`. |
| `separator` | section | string, 1 to 8 characters | `" \| "` | Accepted for a future multi-item row; this version draws nothing with it. A value that is not a 1 to 8 character string means the default. |
| `lines` | section | list of lists of item names | none | Which items the section asks for. At most 6 lines and 12 items per line are read (the rest is ignored silently). The grouping into lines and the order inside a line do not change what is drawn, except that the limits appear in the order first named. |

Rules of the YAML itself:

- Keys and item names are case-sensitive and lower-case: `Pi:` or `Cost` is not recognised.
- Plain YAML only: anchors and aliases (`&a`, `*a`) make the file unusable; a custom tag such as
  `!!js/function` is ignored and the value is read as plain text.
- Other YAML syntax errors are not refused: the parser keeps what it can read. An unclosed bracket
  (`claude: {lines: [[cost]`) can still give a section, and a mis-indented key can turn a section
  into a value that is not a mapping (`<harness>: expected a mapping, ignored`). Check the file with
  a YAML linter before saving it.
- A key written twice: the last one counts (no notice).
- Unknown top-level keys are ignored silently (this is what keeps a newer file harmless to an older
  app, see [Compatibility](#compatibility)).
- A section written as `pi:` with nothing after it (YAML null) is the same as no section, with no
  notice. A mis-indented section reads the same way: `pi:` followed by an unindented `lines:` gives
  `pi` the value null (no section, so Pi's defaults apply) and a top-level `lines` key, which is
  ignored silently. Indent a section's keys under it.

## Items

| Item | Meaning | Drawn by this file |
| --- | --- | --- |
| `five-hour-limit` | the plan's five-hour usage window: quota left, and the reset time when known | yes: adds the limits button after the usage meter |
| `weekly-limit` | the plan's weekly window, as above | yes: same button |
| `context-used` | the usage meter's context part: a fill bar with a percentage when the context window is known, else the context tokens, else the input and output token counts | yes: chooses the meter's context part |
| `cost` | the usage meter's cost (`$0.03`), when the harness reports one | yes: chooses the meter's cost part |
| `project-name` | the project directory | accepted, not drawn again: already in the pane header |
| `git-branch` | the branch | accepted, not drawn again: already in the pane header |
| `model` | the model | accepted, not drawn again: the model picker |
| `model-with-reasoning` | the model and its effort or thinking level | accepted, not drawn again: the model and effort or thinking pickers |
| `permission-mode` | the permission mode, preset or tool level | accepted, not drawn again: the permissions picker |
| `approval-mode` | alias of `permission-mode` (Codex's own name) | read as `permission-mode` |
| `task-progress` | the plan's tasks | accepted, not drawn again: the plan in the transcript |

Each item is drawn at most once, however often a section names it. The pickers and header do not
depend on the file: removing an item from the file never hides a picker.

## What each harness shows

The usage meter's two parts depend on whether the file has a section for the session's harness:

| Session harness | Section for it | Context part | Cost |
| --- | --- | --- | --- |
| Claude, Codex | none (no file, an unusable file, no section for it) | shown | shown when reported |
| Claude, Codex | present | only if the section names `context-used` | only if it names `cost` |
| Pi | none | shown | **not shown** |
| Pi | present | only if the section names `context-used` | only if it names `cost` |
| Antigravity | none | shown | **not shown** |
| Antigravity | present | only if the section names `context-used` | nothing to show: agy reports no cost |

Pi's cost is drawn only when a `pi` section asks for it with `cost`. A section that names neither
`context-used` nor `cost` (including a section with no `lines`, or `lines: []`) draws no usage
meter at all. The meter's tooltip and its spoken text hold only the parts shown.

What each harness can report:

| Data | Claude | Codex | Pi | Antigravity (agy) |
| --- | --- | --- | --- | --- |
| `five-hour-limit`, `weekly-limit` | yes, from the SDK's usage call after the start and after each turn | yes, `account/rateLimits/read` at the start and its updates | no: Pi has no plan limits, so nothing is drawn | yes, see below |
| `context-used` | yes | yes | yes, read with `get_session_stats` after each run | yes, from `usage_update` |
| `cost` | yes | no: Codex reports no cost, so nothing is drawn | yes, from `get_session_stats` | no: agy reports no cost, so nothing is drawn |

Antigravity's plan limits come from `agy usage --json`, which the host's helper runs outside the conversation
(`agent-usage agy`: no model call, and never a `/usage` message) ONLY while this file's `agy` section names
`five-hour-limit` or `weekly-limit`: with no such section, `agy usage` never runs. It is read once a session's view runs
and again after a turn, at most once a minute per host (every agy session on the host shares one read, which also
reads this file again), and in a fresh temporary directory. agy reports a five-hour and a weekly window per model
group; the bar shows the group of the model in use only when that is certain (the one group that lists that model;
else, for a Gemini, Claude or GPT model, the one group named for its family among the groups that list no models;
else, for a model of another family, the only group when it lists no models), and none otherwise. The shape of
`agy usage --json` has not been checked against a real agy by this app's tests (only a stand-in), so a field this
reader does not know leaves the limits out rather than guessing. An app from before the `agy` section ignores it
(see [Compatibility](#compatibility)).

A limit item is drawn only when the session reported that window. With no limits named, or none
reported, there is no limits button.

## How the bar draws the items

- **Tone.** A window with 80 % or more used is "running low" (warning colour), 95 % or more is
  "almost used up" (danger colour). The colour is always backed by a warning glyph and those words,
  so `colors: false` loses nothing but the colour. The usage meter's own context bar turns to the
  warning colour from 85 % full; `colors` does not change it.
- **Width.** The bar gives way in this order as the pane narrows (measured on the message box, in
  `em` of the pane font): below 88em the reset times are left out of the button (they stay in the
  details); below 48em the quota text is left out and only the glyph remains (warning-shaped when a
  window is low).
- **Details.** The limits button's accessible name, its tooltip and the details it opens (Enter or
  Space opens, Escape closes) always list every window with its reset time.

## Notices

What the parser cannot use it drops, and reports one line for it:

| Line | When |
| --- | --- |
| `harness.yaml is over 64 KiB, ignored` | the text is over 64 KiB (normally refused by the helper first, with no line) |
| `harness.yaml is not valid YAML, ignored` | an anchor or alias (other syntax errors are read as far as possible, see [Format](#format)) |
| `harness.yaml: only version 1 is understood, ignored` | `version` is missing or not the number 1, or the file is not a mapping (an empty file, a list) |
| `<harness>: expected a mapping, ignored` | a section that is not a mapping (`pi: [cost]`) |
| `<harness>.lines: expected a list of lines, none shown` | a section without `lines`, or `lines` not a list: the section stays, with no items |
| `<harness>.lines[<n>]: expected a list of item names, ignored` | line `<n>` (from 0) is not a list, for example `lines: [cost]` instead of `lines: [[cost]]` |
| `<harness>: unknown item "<name>" ignored` | an item name not in [Items](#items) (shown quoted, at most 40 characters; a value that is not text is shown as it is, for example `7`) |

The first three make the whole file unusable (no config). The others drop only the part named.

Where the lines go: main writes each to its console output as
`[agent] harness status config: <line>`, once per project and line for as long as the app runs.
They are not shown in the pane or in the Logs window. To see them, start the app from a terminal
(the development build, `npm run dev`, prints them there).

## What the file cannot do

- It runs nothing: no item is a command, and the pane draws every item from the session's own data.
- It writes nothing: neither the app nor the helper writes this file or any harness configuration
  (Claude settings, Codex `config.toml`, Pi `settings.json`).
- It does not add a status line of its own, change the pickers, or hide anything but the meter parts
  and limits above.
- It has no per-project or per-session form, and no setting for the path.

## Compatibility

Additive. The app reads only the sections it knows and ignores every other top-level key, so a
file with a `pi` or `agy` section is harmless to an app from before that section: that app ignores the
section, and its other sections work there as here. An unknown item inside a known section is
dropped with a notice, never fatal. A future `version: 2` will be refused by this app as a whole,
with the version notice.

## Examples

Each example is parsed by the real parser in
[harnessYamlReference.test.ts](../../src/shared/agent/harnessYamlReference.test.ts), with no notices,
and the bar it gives is checked there. All values are placeholders.

### Example 1: minimal

A valid file with no sections. Every harness behaves as with no file: Claude and Codex show the
context and the cost, Pi shows the context only, and nobody shows limits.

```yaml
version: 1
```

### Example 2: Claude only

Claude shows both plan limits, the context and the cost. Codex and Pi have no section, so they keep
their defaults (Pi: no cost).

```yaml
version: 1
claude:
  lines:
    - [five-hour-limit, weekly-limit]
    - [context-used, cost]
```

### Example 3: all three harnesses

Claude and Codex show their limits and the context; Claude its cost too. Pi asks for its cost, so
Pi shows the context and the cost. `colors: false` turns off the limits button's colours for Codex.
The items already on screen (`model`, `approval-mode`, `git-branch`) are accepted and draw nothing
more.

```yaml
version: 1
claude:
  lines:
    - [project-name, git-branch, model]
    - [five-hour-limit, weekly-limit, context-used, cost]
codex:
  colors: false
  lines:
    - [model-with-reasoning, approval-mode]
    - [weekly-limit, five-hour-limit, context-used]
pi:
  lines:
    - [context-used, cost]
```

### Example 4: hiding the cost

The context meter without the cost for every harness. Pi needs a section only to keep its context
part named; without one it already hides its cost.

```yaml
version: 1
claude:
  lines:
    - [context-used]
codex:
  lines:
    - [context-used]
pi:
  lines:
    - [context-used]
```

### Example 5: Antigravity's plan limits

agy shows its five-hour and weekly limits and the context. Naming a limit here is what makes the helper run
`agy usage --json` at all. Its section names no `cost`: agy reports none, so naming it would draw nothing.

```yaml
version: 1
agy:
  lines:
    - [five-hour-limit, weekly-limit, context-used]
```

### A file with mistakes

```yaml
version: 1
claude:
  lines:
    - [Cost, five-hour-limit]
    - weekly-limit
pi: [cost]
```

It is still usable: Claude shows only the five-hour limit (and no usage meter, since its section
names neither `context-used` nor `cost`), and Pi has no section. These lines are logged:

```text
claude: unknown item "Cost" ignored
claude.lines[1]: expected a list of item names, ignored
pi: expected a mapping, ignored
```

## Agent checklist

1. Decide which host the sessions run on: a local project reads this computer's file, a remote
   project reads the file on its host. Write the file on each host that needs it.
2. Use the path `~/.config/agent-cockpit/harness.yaml` (or `$XDG_CONFIG_HOME/agent-cockpit/`
   when that variable is set, absolute, in the helper's environment; on a remote host prefer
   `~/.config`). Create the `agent-cockpit` directory if needed. Make it a regular file under 64
   KiB.
3. Start with `version: 1` (the number). Add only the sections you need: `claude`, `codex`, `pi`,
   `agy`, lower-case. A harness without a section keeps its defaults.
4. Write `lines` as a list of lists: `lines: [[context-used, cost]]`, never `lines: [cost]`. Use only
   the item names in [Items](#items), lower-case.
5. Remember that a section replaces the defaults for its harness: name `context-used` to keep the
   context meter, and `cost` to keep (or, for Pi, to get) the cost.
6. Use plain YAML: no anchors, aliases or tags; do not repeat a key. Lint the file as YAML before
   saving: a syntax error is not always reported, the parser reads what it can.
7. Do not expect the file to run anything or change any harness's own configuration; it only chooses
   what the bar shows.
8. Check the result: switch to the app window (the file is read again on focus) and look at the
   control bar of a session of that harness. If something is missing, read the notices in the app's
   console output (`[agent] harness status config: ...`) and compare with [Notices](#notices).
9. When editing an existing file, keep the other sections as they are: they belong to other
   harnesses and may be read by an older app on the same host.

## References

- [agent-pane-controls.md](../design/agent-pane-controls.md) "Current inventory" (the harness status
  row and the Pi row).
- [agent-harness-inventory.md](../design/agent-harness-inventory.md) "Gaps worth building", rank 18.
- [agent-pane-controls.md](../design/agent-pane-controls.md) "Pi usage, session name and extension status" (Pi's
  cost drawn only when a `pi` section names `cost`) and "Antigravity (agy) levels" (the plan limits read).
