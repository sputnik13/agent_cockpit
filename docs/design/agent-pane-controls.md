<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=design_breakout -->

# Agent Pane Controls And Harness Capabilities

How the native agent pane (Claude and Codex sessions) exposes what a harness can do, and how to find
and wire up the next capability without re-deciding the rules. Read this before adding or hiding any
slash command, setting, or control in `src/renderer/agent/`.

## Key Design Rationale

These are the product decisions behind every control. They are not open for re-discussion per feature.

1. **A command the pane cannot run properly is not listed, and what it set gets a native control.**
   Never hide a setting and leave no way to change it. Never offer a command that needs a terminal
   dialog the pane does not have.
2. **Do not mix.** A harness setting is changed with a control (a picker, a toggle, a panel row), not by
   typing a slash command. The `/` list holds actions and skills only.
3. **Parity.** Claude and Codex offer the same kind of control for the same kind of setting. Where one
   harness lacks the capability the control is absent for it, never faked.
4. **Native, not a terminal.** The pane renders structured data from the harness. It does not embed or
   scrape a terminal UI. A real harness TUI in a terminal pane remains a separate pane type.
5. **Nothing written behind the user's back.** A control changes the running session only. It does not
   write the harness's own config files (Claude settings files, Codex `config.toml`) unless the user
   explicitly asked for a persistent change.
6. **The user decides.** Approvals and questions are answered only by the user, or by a permission mode
   the user chose for that session (see [Permission modes](#permission-modes)). No control approves
   anything by itself. The default for new sessions is the profile's own stored choice; the shipped one is
   an auto mode by the owner's decision (the harness's classifier or reviewer decides each call and asks
   when it cannot), and a profile that stores none asks.
7. **Everything the user has configured stays available** (plugins, MCP servers, skills, hooks). Whether
   they are used is the user's business; the pane must not drop them.
8. **Minimal first, iterate.** Add the smallest control that makes the capability usable. Do not build
   a settings system ahead of need.

## What is a command and what is a control

| Kind | Goes in | Examples |
| --- | --- | --- |
| Action that does something when sent as text | the `/` list | `/compact`, `/clear`, `/context`, `/usage`, `/init`, `/rename`, bundled and user skills, plugin and project commands |
| Preference or mode the session keeps | a control | model, effort, fast mode, speed tier, output style, advisor and auto-compact window (Claude), permission mode (Claude), permissions preset (Codex), tool access (Pi), MCP server state |
| Opens a terminal dialog or edits files | neither until a native equivalent exists; once it exists, the typed command stays hidden | `/config`, `/color`, `/focus`, `/import`; `/output-style` and `/autocompact` (which write a settings file; their controls write none) |
| Internal plumbing | nowhere | `__remote-workflow`, `workflow-launch-exec` |

The Claude list is filtered by name in `SETTINGS_COMMANDS` (`electron/main/agent/host/claude/mapper.ts`).
The SDK marks Claude Code's own commands `builtin: true`, but that flag also covers bundled skills such as
`/code-review`, `/simplify` and `/loop`, which work. Do not hide by `builtin`; hide by name.

## Current inventory

The complete inventory of every harness (every Claude SDK method, option and message, every Codex
protocol method, request and notification, Pi's RPC commands and events, agy's ACP surface, the CLIs' slash
commands) with the cockpit's state for
each, the cross-harness comparison and the ranked gaps is
[agent-harness-inventory.md](agent-harness-inventory.md). The tables below keep only the commands
and controls the pane has made a decision about.

Claude commands (names from the SDK's initialization result):

| Command | State | How the user does it now |
| --- | --- | --- |
| (queued messages) | control | "Queued (N)" list in the composer: Edit takes one back into the message box, Cancel drops it, Send now adds it to the running turn without interrupting it (Claude `priority: next`, Codex `turn/steer`, Pi `steer`); shown only when the session reports `capabilities.steer`. Keys in the message box: Enter in an empty box sends every queued message now, primary+Enter with text queues it last and does the same, Up in an empty box edits the newest (see [Queue keys in the message box](#queue-keys-in-the-message-box)) |
| `/model` | control | model picker under the message box |
| `/effort` | control | Effort picker (only for models that list effort levels) |
| `/fast` | control | Fast mode picker (only for models that support it) |
| `/mcp` | control | Reconnect, Disable, Enable per server in the setup panel; a server that asks for input or for a page to be opened gets a card (see [MCP sign-in and input](#mcp-sign-in-and-input)); no Sign in button (the SDK has no sign-in call) |
| `@` file mention | control | `@` in the message box lists the session directory's files; the chosen one goes into the message as `@path` (see [File mentions](#file-mentions)) |
| permission mode (Shift+Tab in the terminal UI, `--permission-mode`) | control | Permissions picker under the message box (Ask, Don't ask, Accept edits, Auto, Plan, Bypass permissions); default for new sessions in Preferences |
| `/compact` `/clear` `/context` `/usage` `/init` | listed as commands | type them |
| `/cd <directory>` | handled by the pane (Claude and Codex) | moves the session to another directory: Claude moves its own session there, then main restarts it there resuming the conversation; the binary's own `/cd` (a terminal dialog) is hidden (see [Change directory](#change-directory)) |
| `/restart` | handled by the pane, every harness | stops the running harness and starts it again in the same tab, resuming this conversation, so new config, MCP servers, plugins and an updated binary take effect; refused while anything is under way; the binary's own `/restart` (a terminal-UI reload) is never listed or sent (see [Restart in place](#restart-in-place)) |
| `/rename <name>` | handled by the pane, every harness; the same call as a rename from the tab strip (`renameAgentTab`) | renames the tab and the harness's own session (Claude: session title, shown in earlier sessions, written where the transcript is: the SDK locally, the helper's `agent-rename` on a remote host; a session before its first saved turn takes the title when a turn ends; Codex: `thread/name/set`; Pi: `set_session_name`); never sent as a message. One title rule (`src/shared/agent/sessionTitle.ts`, replayed by the helper from one fixture) cleans the name for the tab and the session, locally and on a remote host: control and format characters become spaces, white space collapses, at most 200 UTF-16 units, an empty or over-long name is refused. Needs a name. A host that cannot rename leaves the tab renamed and says so |
| harness status items (the host's `harness.yaml`; full reference for people and agents writing it: [harness-yaml.md](../reference/harness-yaml.md)) | plan limits, the context meter and the cost drawn in the control bar under the message box (Claude, Codex, Pi and agy); no separate row | the host's helper (`agent-harness-config`) reads `~/.config/agent-cockpit/harness.yaml` (`$XDG_CONFIG_HOME` honoured; one fixed path, a regular file under 64 KiB) and the app validates it (`version: 1`; per harness (`claude`, `codex`, `pi`, `agy`) `colors`, `separator`, `lines` of item names; unknown items are dropped with a notice logged once, an unusable file means no config; an app older than a section ignores it). Items: `project-name`, `git-branch`, `model`, `model-with-reasoning`, `permission-mode` (alias `approval-mode`), `context-used`, `five-hour-limit`, `weekly-limit`, `task-progress`, `cost`. Each item is shown once. `five-hour-limit` and `weekly-limit` add a limits button after the usage meter (`UsageLimits`, from `configuredLimits` in `limitItems.ts`) showing the quota left per window and, when known, its reset time. `context-used` and `cost` choose the usage meter's parts (`configuredUsage` in `limitItems.ts`): when the file has a section for the session's harness, the context meter (with the in/out token counts it falls back to when the context window is unknown) shows only if that section names `context-used`, and the cost only if it names `cost`; a section naming neither draws no usage meter, and the meter's tooltip and spoken text hold only the parts shown. With no section for the harness (no file, an unusable file, a file for another harness only, an old helper or an unreachable host) Claude and Codex show both, the bar exactly as without a config, and Pi shows the context meter but not the cost: Pi's cost is drawn only when a `pi` section names `cost` (`usageShownFor` in `limitItems.ts`); agy shows the context but never a cost (it reports none). Pi reports no plan limits, so its limit items draw nothing; agy's are read with `agy usage --json` only while an `agy` section names a limit ([Antigravity (agy) levels](#antigravity-agy-levels)). Every other item is already on screen (directory and branch in the pane header; model, effort and permissions as pickers; tasks in the plan), so it is accepted and not drawn again; the pickers do not depend on the file. An item the file does not name, a window the session has no data for, no file, an old helper, an unreachable host or a view without `limits` (an old host) all mean no limits. Tone: 80 % used warns, 95 % is danger; the colour (off with `colors: false`) is backed by a warning glyph and the words "running low" or "almost used up". Width, lowest priority first (thresholds in `em` of the pane font, so they follow the font size, measured on the message box, which spans the pane with no maximum width): the reset times give way below 88em (so in a narrow pane they are in the details only), the quota text below 48em (a glyph remains, warning-shaped when a window is low). The key hint is a line of its own under the message box and does not compete. The button's accessible name, its tooltip and the details it opens (keyboard: Enter or Space opens, Escape closes) always hold every window with its reset, so nothing depends on hover. Nothing is executed: the pane draws each item from the session's own state. Plan windows: Claude reads the SDK's experimental usage call after start and each turn, and again (at most every 15 s) when the binary sends a `rate_limit_event` (a failure leaves them out); that event raises no transcript notice for a warning, only a refused request says "Rate limit reached" in the transcript; Codex reads `account/rateLimits/read` at start and follows `account/rateLimits/updated`; agy as above. The file is re-read when a session attaches and when the window is focused again |
| `/output-style` `/advisor` `/autocompact` | control (command hidden) | Style, Advisor and Compact at pickers under the message box, session flag layer only (see [Claude output style, advisor and auto-compact](#claude-output-style-advisor-and-auto-compact)) |
| model refusals, lost transcript writes | handled by the pane | a warning notice says why a turn stopped or was answered by a fallback model, and when the transcript is incomplete (agent-harness-inventory.md rank 8) |
| images in a message | control (attach, paste, drop in the composer) | `image` content blocks before the text; see [Images in a prompt](#images-in-a-prompt) |
| fork into a new tab | control | **Fork** in the pane header (see [Fork and stopping one subagent](#fork-and-stopping-one-subagent)) |
| stop one subagent | control | **Stop this subagent** in the Subagents area |
| `/color` `/focus` | hidden, no control | terminal display settings; no equivalent in this pane |
| `!` at the start of a message | sent as typed | Claude's SDK has no shell escape of the user's own, so the pane does not run one (see [Shell escape](#shell-escape)) |
| `/config` `/import` `/agents` `/auto-mode-setup` `/heapdump` `/usage-credits` `/extra-usage` `/design-consent` `/design-revoke` | hidden, no control | each needs its own decision |

Codex (`codex app-server`): the `/` list holds `/restart`, `/rename`, `/cd` (over a helper), `/compact`, `/goal` and
`/review` (all handled by the pane, see [Restart in place](#restart-in-place), [Change directory](#change-directory),
[Thread actions: compact and goal](#thread-actions-compact-and-goal) and
[Codex review, turn diff and reasoning summary](#codex-review-turn-diff-and-reasoning-summary)) and the enabled
skills; none of Codex's other built-in slash commands are offered, and any other `/text` reaches the model as plain
text.
The same settings are controls where the protocol supports them:

| Codex capability | State | Protocol |
| --- | --- | --- |
| Model | control | `model/list`, `model` on `turn/start` |
| Reasoning effort | control | `supportedReasoningEfforts` of the model, `effort` on `turn/start` |
| Speed tier | control | `serviceTiers` of the model, `serviceTier` on `turn/start` |
| Reasoning summary | control (only for a model with reasoning efforts) | `summary` on `turn/start`; `model_reasoning_summary` from `config/read`, `summary` of `thread/settings/updated` |
| Personality | not offered (decided): deprecated in 0.178, `supportsPersonality` always false and "no longer select a style" | `personality` on `turn/start` |
| Permissions: Codex's presets Ask for approval, Auto-review ("Approve for me"), Full Access, Read Only; values matching none show as `Custom (...)` | control (one Permissions picker; default for new sessions in Preferences, every preset including Auto-review) | each preset is an approval policy, sandbox and reviewer applied together: `approvalPolicy`, `sandbox` (mode string), `approvalsReviewer` on `thread/start`/`thread/resume`; `approvalPolicy`, `sandboxPolicy` (object), `approvalsReviewer` on `turn/start` |
| Named permission profiles (`:read-only`, `:workspace`, `:danger-full-access`, user `[permissions.*]`) | not used | selecting one (`permissions` on `thread/start`/`thread/resume`/`turn/start`) is experimental API; `permissionProfile/list` and `activePermissionProfile` in responses are stable in 0.178 |
| Rename thread | handled by the pane (`/rename`) | `thread/name/set` |
| Change directory | handled by the pane (`/cd <directory>`, a session over a helper; refused unless idle) | a restart of the app-server in the new directory under the same agent id, `thread/resume` with the new `cwd` (see [Change directory](#change-directory)) |
| Restart in place | handled by the pane (`/restart`; refused unless nothing is under way) | the app-server stopped and started again under the same agent id, `thread/resume` of the same thread (see [Restart in place](#restart-in-place)) |
| Compact now | handled by the pane (`/compact`; refused while a turn runs) | `thread/compact/start`; the compaction's own `turn/*` and `contextCompaction` item |
| Goal | handled by the pane (`/goal <objective>`, `/goal clear`, `/goal resume`, `/goal`) and a goal row with Clear and, for a stopped goal, Resume | `thread/goal/set` (`origin: user`; a resume: `status: active` and no objective), `thread/goal/clear`, `thread/goal/get`; `thread/goal/updated`, `thread/goal/cleared` |
| Review | handled by the adapter (`/review [uncommitted \| base <branch> \| commit <sha> \| <instructions>]`), a turn of its own | `review/start` (`delivery: inline`); items `enteredReviewMode`, `exitedReviewMode` |
| Turn diff | shown (display only): one "Changed in this turn" row when a turn ends | `turn/diff/updated` |
| MCP server control | not offered | enable/disable only by `config/value/write`; writing config conflicts with rule 5 |
| MCP sign-in | control (**Sign in** in the setup panel for a server listed `notLoggedIn`; a session on this computer only) | `mcpServer/oauth/login`, `mcpServer/oauthLogin/completed`; codex stores the token (see [MCP sign-in and input](#mcp-sign-in-and-input)) |
| MCP input from a server | question card (form), open-in-browser card (URL); the `openai/form` modes are offered for Decline only | `mcpServer/elicitation/request` |
| `@` file mention | control (`@` in the message box) | `@path` in the message text; `fuzzyFileSearch` and the `mention` input are not used (see [File mentions](#file-mentions)) |
| Images in a message | control (attach, paste, drop in the composer) | `image` input with a `data:` URL on `turn/start` and `turn/steer`; see [Images in a prompt](#images-in-a-prompt) |
| Fork into a new tab | control (**Fork** in the pane header) | `thread/fork` of the whole thread (see [Fork and stopping one subagent](#fork-and-stopping-one-subagent)) |
| Stop one subagent | control (**Stop this subagent** in the Subagents area) | `turn/interrupt` of the child thread's current turn |
| Shell escape (`!command`) | handled by the pane after a confirm, a turn of its own; refused while a turn runs | `thread/shellCommand` with `timeoutMs`; its `commandExecution` item with `source: userShell` (see [Shell escape](#shell-escape)) |
| Archive, unarchive, delete an earlier thread | control (the launcher's earlier-sessions list; refused for a thread held anywhere; main confirms a delete) | `thread/archive`, `thread/unarchive`, `thread/delete` (see [Earlier sessions: archive, delete and Pi's list](#earlier-sessions-archive-delete-and-pis-list)) |
| Everything else | see [agent-harness-inventory.md](agent-harness-inventory.md) | its Codex tables and "Gaps worth building" |

Pi (`pi --mode rpc`): the pane sends fifteen RPC command types and no others
(`PI_COMMANDS` in `electron/main/agent/host/pi/rpc.ts`, checked in the one place a line is written). The
controls are the tool level, the model and the thinking level; `/restart`, `/rename`, `/compact`, `/model` and
`/thinking` are handled by the pane, and so is a typed `!command` ([Shell escape](#shell-escape)); the full Pi inventory, with what each excluded command would need, is
[agent-harness-inventory.md](agent-harness-inventory.md#pi-pi---mode-rpc):

| Pi capability | State | How |
| --- | --- | --- |
| Tool access: Pi's configured tools (default), Read-only tools | control (one Tools picker; no Preferences default) | launch flags chosen by main from the session's record; a change is a manager restart of Pi on the same session (see [Pi tool access](#pi-tool-access)) |
| Model | control (model picker; a typed `/model` is handled by the pane) | `get_available_models` once per view (the models Pi can use: a provider with a key), each projected to id, provider, name and context window (and whether its `input` lists `image`, for [Images in a prompt](#images-in-a-prompt)); `set_model` with the provider and id of a listed model (see [Pi model](#pi-model)) |
| Approvals | none | Pi has no approval step and no sandbox; the setup panel says so |
| Extension dialogs (`select`, `confirm`, `input`, `editor`) | question cards | `extension_ui_response`; `notify` is a notice; a timed dialog is withdrawn when its time runs out; other UI methods are ignored |
| Thinking level | control (Thinking picker, only for a model with reasoning; a typed `/thinking` is handled by the pane) | levels computed from the model object as Pi computes them; `set_thinking_level`, read back with `get_state`; `thinking_level_changed` keeps it current (see [Pi thinking, commands, compact and Send now](#pi-thinking-commands-compact-and-send-now)) |
| Compact now | handled by the pane (`/compact [instructions]`; refused while a turn runs) | `compact` with `customInstructions`; a turn of its own until `compaction_end` |
| `/` list | the pane's `/restart`, `/rename` and `/compact`, then Pi's extension commands, prompt templates and skills | `get_commands` once per view; a listed command is sent as a `prompt`, which is how Pi runs it |
| Send now (queued messages) | control (the queue's Send now) | `steer` |
| Shell escape (`!command`, `!!command`) | handled by the pane after a confirm, a turn of its own; refused at the read-only tool level and while a run or a compaction goes | `bash` (with `excludeFromContext` for `!!`), `bash_execution_update`, `abort_bash` (see [Shell escape](#shell-escape)) |
| Images in a message | control (attach, paste, drop; only for a model whose `input` lists `image`) | `images` (base64 `ImageContent`) on `prompt` and `steer`; no new command (see [Images in a prompt](#images-in-a-prompt)) |
| Earlier-sessions list | control (the launcher's resume list, for a directory already approved for Pi) | the helper reads Pi's session directory for that directory (`agent-threads pi`); a resume starts Pi with `--session-id` through the normal start (see [Earlier sessions: archive, delete and Pi's list](#earlier-sessions-archive-delete-and-pis-list)) |
| Context meter, cost | the usage meter in the control bar; the cost only when the host's `harness.yaml` has a `pi` section naming `cost` | `get_session_stats` after each settled run, at an attach to a session with messages and after a model change (see [Pi usage, session name and extension status](#pi-usage-session-name-and-extension-status)) |
| Plan limits | not available | Pi has none |
| Session name | names the tab | `get_state.sessionName` at attach, `session_info_changed` |
| Model changed outside the pane | the picker follows, with a notice | `get_state` read again after a run settles and after `thinking_level_changed` |
| Extension title, status, widgets | a plain-text "Extensions" row at the top of the composer card | `extension_ui_request` `setTitle`, `setStatus`, `setWidget` |
| MCP server control, subagents | not offered | Pi's RPC has neither |
| Change directory (`/cd`) | not offered; a typed `/cd` is refused in the pane with why (unless an extension lists a `cd` of its own, which is sent as typed) | Pi keeps sessions per directory, and a resume by `--session-id` in another directory starts a new, empty session; see [Change directory](#change-directory) |
| Restart in place (`/restart`) | handled by the pane; refused while a run, a compaction or a dialog goes | Pi stopped and started again with `--session-id` of the same session at its recorded tool level (see [Restart in place](#restart-in-place)) |

## How a control is built

One mechanism per kind, both harness-agnostic. Reuse it; do not add a parallel path.

Settings (a choice among values; effort, fast mode and speed always name the value in use, see
[Effort in use](#effort-in-use)):

- The adapter reports `{ type: 'settings', settings: AgentSetting[] }` (full replacement) whenever the set
  of settings or a current value changes. It is computed from the model in use, so changing the model
  can add or remove a setting. A choice the new model does not offer is dropped, and the setting shows what
  is in use on the new model.
- The renderer sends `agentCockpit.agent.setSetting(ref, id, value)`, which becomes host command
  `{ op: 'setting', setting, value }`, then `HarnessAdapter.setSetting(id, value)`.
- The adapter validates `id` and `value` against what it last offered and throws otherwise. The host turns
  a throw into a refusal that reaches only the sender.
- Claude applies a setting with `applyFlagSettings` (session layer only). Codex stores
  the choice and sends it with the next `turn/start`, so it takes effect from the next message.
- The permission settings use the same mechanism with four additions: Claude applies the mode with
  `setPermissionMode` instead of `applyFlagSettings`; Codex offers one setting (`permissions`) whose value
  is a preset id or a custom id (`custom:<policy>:<sandbox>:<reviewer>`) standing for all three values,
  which the adapter applies together; a choice may carry `tone` (`changed` or `danger`) and a setting a
  `note`, which the pane shows as a word plus a glyph and as the picker's title; and a `danger` choice the
  user selects in the picker is sent at once with `confirmed: true` (the selection is the confirm). See
  [Permission modes](#permission-modes).
- Every picker, the model's included, is a menu (`agent/SessionPickers.tsx`): a choice's `description` is
  its second line, `danger` choices are set apart at the end in the danger tone, and the menu ends with
  the setting's `note` and "Applies to this session only" (plus the Preferences default for Claude's,
  Codex's and agy's permissions). The menu changes how a choice is offered, not what is sent, and picking the
  choice already in force sends nothing ([ui-ux-revamp.md](ui-ux-revamp.md) "Native agent pane").
- An approval event may carry `cwd`, the directory the request applies in; the Codex adapter sets it from
  a command or permissions approval's own `cwd`, and the request card names it in place of the session's
  directory. Optional: an older host omits it.

Actions on a thing the session has (today only MCP servers):

- `agentCockpit.agent.mcpAction(ref, server, action)` becomes `{ op: 'mcp', server, action }` and
  `HarnessAdapter.mcpAction`. The capability flag `HarnessCapabilities.mcpControl` says whether the
  harness can do it; the setup panel shows buttons only when it is true.
- The adapter checks the server is one the session reported, then calls the SDK and refreshes status.

The model picker predates these and has its own event (`models`) and command (`model`). Effort, speed and
anything similar belong to the settings mechanism, not a new event.

Queued messages (the session engine's own state, the same for every harness):

- A message sent while a turn runs (or before the harness is ready) waits in `HostSession`'s queue
  (at most `QUEUE_LIMIT`, more are refused). Each gets an id (`q1`, `q2`, ...) that stays the same while it
  waits. Every change to who is waiting (a queued send, messages leaving as the next turn, a cancel) is
  published as `{ type: 'queue', items: [{ id, text }] }` (full replacement, oldest first); a send that
  starts at once publishes nothing. `text` is clipped with `clipAgentText`; the engine keeps the full text.
  The fold keeps the latest list as `AgentView.queue` (default `[]`, cleared when the session ends), so the
  log's snapshot, its replay and main's per-pane cache all show the current queue to a view that attaches
  mid-queue.
- `agentCockpit.agent.cancelQueued(ref, queueId)` becomes `{ op: 'queue-cancel', queueId }` (`queueId`,
  because `id` is the frame's own command id). The engine removes the message if it is still waiting,
  republishes the queue and replies with the full text. A message that already started is refused with
  "That message was already sent" (one already taken back, or an unknown id, gets its own refusal); never a
  silent success.
- The pane shows a "Queued (N)" region at the top of the composer card while the list is non-empty: one
  clipped plain-text line per message with the full text as its tooltip, Edit and Cancel per row. Edit is
  cancel plus putting the returned text into the draft (`draftStore.append`, after a non-empty draft, never
  over it); sending it again queues it at the end. There is no edit-in-place command. While the list shows,
  the send reply's "Message queued..." note is not shown, so the list is the one statement of what waits.
- The queue lives in the session engine, which in broker mode is main's view of the session: a view
  that is rebuilt (the helper channel was lost) starts with an empty queue, as before this list existed.
- **Sent together.** When the turn ends, the engine sends what waits as ONE message (`HostSession.drain`,
  `takeBatch`): every queued message from the head up to the next command, texts joined with one line break
  (`QUEUE_BATCH_SEPARATOR`) in queue order, images in order. It is one `send` to the adapter, so one turn, one `user`
  row (the joined text and images), one `at` token and so one rewind point (Claude's uuid, the Codex turn id), one Pi
  prompt and one Pi echo matched by order, one stored message for history replay. Every message of the batch leaves
  the queue as sent and the queue is published once, after the row. Boundaries:
  - **A command goes alone.** A message whose text starts, after spaces, with `/` (a slash command, skill, prompt
    template, typed `/review`, `/compact` or `/goal` sent as text, an agy command) or `!` (a shell escape sent as text
    where the harness has no shell op) is a command (`isQueuedCommand`): each harness reads a command only at the
    start of a message and the rest of the message as its arguments. It is a turn of its own, in order, so `a`, `b`,
    `/review`, `c` go as three turns: `a\nb`, `/review`, `c`. Pane-run actions (`/rename`, Codex `/compact` and `/goal`, the shell
    escape op, pickers) are never queued.
  - **Images** are concatenated within one message's limits (`AGENT_IMAGES_MAX` images, `AGENT_IMAGES_TOTAL_MAX_BYTES`):
    the message that would pass either starts the next batch (the first message always goes; each was checked alone
    when queued). A message whose images the model in use no longer takes is dropped with an error that keeps its
    text, as before; the others still go together.
  - **Unchanged:** `QUEUE_LIMIT`, the ids, Edit and Cancel (a message that already left the queue, alone or in a
    batch, is "already sent"), Send now of one message (it steers only that one; the rest keep waiting and go
    together), the rewind hold ("Message queued until the rewind ends"; the batch goes once the apply ends), and the
    drain batches whether or not the harness can steer.
- **Send all now** (`agentCockpit.agent.sendAllQueuedNow(ref)` becomes `{ op: 'queue-send-all-now' }`, channel
  `agent:queue-send-all-now`) adds the queued messages to the running turn as ONE steered message, joined the same
  way, never interrupting it: the plain messages before the first command, within the image limits; a command and
  everything after it stay queued. It resolves `{ sent }` (how many went); a steered message has no rewind point,
  as for Send now. It is refused with the queue untouched for an empty queue, a session not ready, a rewind running,
  a harness without `steer`, a compaction or goal change the adapter has not answered yet, a command next, or a first
  message whose images the model cannot take; a refused steer puts every message back where it was, not shown and
  still cancellable. With no turn running (the turn ended while a steer was on its way, or a send the harness refused
  put messages back) it sends what can go together as the next turn, as above: `sent` counts only the messages handed
  the harness (never one dropped for its images), and it is refused when it handed none while messages wait. The
  per-message Send now, Edit and Cancel are unchanged.
- **A steer on its way holds the session** (`steering`). From the moment Send now or Send all now hands messages to
  the adapter's `steer` until it answers, nothing else is sent (a turn that ends meanwhile does not drain), steered
  (a second Send now or Send all now is refused "already being added"), rewound, compacted or run as a shell command;
  a message sent meanwhile is queued with the usual note. Taken: the one row is published, then the queue drains (the
  turn may have ended meanwhile). Refused (Codex refuses a `turn/steer` for a turn that already completed, Claude's
  adapter one with no turn running): the messages go back where they were, after the ones that were before them and
  ahead of any queued meanwhile, unmarked, then the queue drains, so they go as the next turn in order.
- **A send the harness refuses before it starts** (the adapter's `send` throws: agy still starting or refusing one of
  its own commands, a Codex review with images) puts the batch back at the front, unmarked (Edit and Cancel work),
  with an error saying so; the session is idle and the batch is tried again with the next message sent (joined with
  it) or the next Send all now, never at once (the same refusal would repeat).
- **Known limits.** The row of a refused send stays in the transcript (there is no event that takes a row back), so a
  retry shows those words a second time. While a steer is on its way its messages are in neither the queue nor the
  transcript (out of the queue at once, the row only once the harness took them). Pi takes a steer that arrives after
  its run ended (it answers `queued`) and holds it until its next run, so such a message is shown as sent but reaches
  the model only with Pi's next run. The per-message Send now keeps its own, smaller set of checks: it does not refuse a
  command (Codex refuses a `/review`, Pi an extension command, while Claude takes a `/` text into the turn as words)
  nor a compaction or goal change on its way (Pi refuses a steer during its compaction itself); Send all now refuses
  all of these.

### Queue keys in the message box

The keys act on the queue from the message box, the convention the Claude and Codex terminal UIs follow (acting on
what is queued from an empty input box). Neither harness's own bindings are recorded in this repository and none
were probed, so the keys below are the cockpit's own rule, not a copy of either. All of them are in `queueKey` in
`AgentPane.tsx`, which runs after the `@` list, the `/` list and the shell confirm's Escape (each takes its keys
first), and never during IME composition or with Alt or Shift. The primary key is Cmd on macOS and Ctrl elsewhere;
the other one of the two makes the key do nothing here.

- **Enter (or primary+Enter) in an empty box** (no text, no images) while a turn runs, in a session that reports
  `capabilities.steer`, with messages queued: the queued messages go into the running turn now, in one call
  (`agentCockpit.agent.sendAllQueuedNow(ref)`, Send all now in the queue section above: one steered message, the
  plain messages before the first command). The rows' own Send now, Edit and Cancel stay per message. Ignored while
  any row's own action is in flight; each row is busy until the session answers. When the answer's `sent` is fewer
  than wait in the session's queue when the call is made (a command was queued among them), a note says "Sent N queued messages now; the rest wait for this
  turn to end"; the list follows the session's queue event, never the answer. A refusal (the session's reason,
  `cancelRefusal`) shows in the composer's error line and the messages stay queued. No turn running, no steer, or
  nothing queued: Enter in an empty box does nothing, as before.
- **primary+Enter with text**, same conditions: the text is sent as a plain message (queued at the end, since a
  turn runs) and, once the session's reply says it was queued, the queue goes into the turn as above (the typed
  message counted among what waits for the note while its queue echo has not arrived, so a drain between the
  keypress and the reply cannot read as "the rest wait").
  A reply with no note (the turn had ended, so it went as a message of its own) sends nothing more. A refused send
  puts the text and its images back in the box with the reason. While a row's own action is in flight the queue is
  left as it is, with a note naming which: "A queued message is being changed" (an Edit or Cancel) or "Queued
  messages are being sent now" (a Send now or a send-all). A command the pane runs itself (`!`, `/compact`, `/goal`, `/model`,
  `/thinking`, `/rename`) and a Codex `/review` (a turn of its own) are handled as with Enter. Where nothing can
  be steered (no steer, no turn running) primary+Enter is a plain send. With the `/` or `@` list open it does
  nothing (Enter belongs to the list).
- **Up in an empty box** (no text, no modifier) with messages queued: the newest comes back into the box, the
  same take-back as its Edit (sending it again puts it last). While that message's own action is in flight, or
  with text in the box, Up is the box's (the caret moves). A refusal shows and the message stays queued.
- **Plain Enter with text** queues or sends as before; Shift+Enter is a new line.

Where they are named: the queue line ("Enter in an empty message box sends all N now, up to a command (⌘Enter with
text: after it)", only while a turn runs in a session that steers, when Enter would act; "↑ in an empty message box
edits the newest." always), the newest row's Edit (`aria-keyshortcuts="ArrowUp"` and its
title), and, while a turn runs in a session that steers, the key hint line ("⌘Enter send now") and the Send
button's title and `aria-keyshortcuts`. The keys need no new capability: they use the queue, `steer` and the
send-all op. An older host without `queue-send-all-now` refuses it as an unknown command, shown as the refusal.

Cmd/Ctrl+W with focus in an agent tab's own body closes that tab through the strip's close, which asks first while
a turn or an approval is pending (`closeAgentTabKey` in `TerminalWorkspace.tsx`). It never closes the window: the
application menu's Close Window closes only a secondary window (see docs/ARCHITECTURE.md "Application Menu").

Known limits of these keys:

- **Ctrl+W on Linux** closes an idle agent tab at once with no confirmation, as the strip's × does (it
  asks only while a turn or an approval is pending). Ctrl+W is also a common "delete the previous word" habit there;
  in an agent tab it closes the tab instead.
- **Up with images attached** and no text takes the newest message back and adds its images to the ones already
  attached (the take-back merges, as Edit does), rather than leaving the attachments alone.
- **`aria-keyshortcuts`** on the newest Edit (ArrowUp) and the Send button (Meta/Control+Enter) name keys that act
  only from the message box, not from the button itself.
- **Neither harness's own bindings were checked** (no copy in the repository, no network): the keys are the
  cockpit's rule following the user's description of the Claude and Codex convention.

Plumbing a new command op touches, in order: `src/shared/agent/types.ts`, `hostProtocol.ts` (op and
`parseCommand`), `fold.ts` (view field with an empty default), `electron/main/agent/host/adapter.ts`
(only when the harness does the work; the queue is the engine's own), `host/session.ts`, `brokerManager.ts`, `ipc.ts`, `src/shared/ipc/{channels,api}.ts`, `electron/preload/index.ts`,
the two adapters, then the renderer.

## Thread actions: compact and goal

`/compact` and `/goal` are actions on the thread, not settings (rule 2 is unaffected): the pane runs them
itself, as it does `/rename`, through two host ops (`{ op: 'compact' }`, `{ op: 'goal', action, objective? }` with
`action` one of `set`, `clear`, `get`, `resume`;
`agentCockpit.agent.compact` and `agentCockpit.agent.goal`). Codex offers both; Pi offers `/compact`, with
instructions (see [Pi thinking, commands, compact and Send now](#pi-thinking-commands-compact-and-send-now)).
Claude's typed `/compact` and `/goal` are unchanged: they reach the SDK as text.

- **Capability-gated, per session.** The session reports `capabilities.compact` and `capabilities.goal`; the pane
  intercepts the text only when the flag is `true` (`parseThreadCommand` in
  `src/renderer/agent/threadCommands.ts`). Anywhere else (Claude, Pi, an older host whose capabilities lack the
  flags) the text is sent as it always was, and the adapter's `/` list is the only place the commands appear.
- **Compact.** `/compact` alone sends `thread/compact/start`; codex answers with an empty object and is expected
  to report the compaction as a turn of its own (`turn/started`, a `contextCompaction` item, `turn/completed`;
  not seen live, see [Open items](#open-items)), so the run status, the
  Interrupt button and the transcript's "Conversation compacted" notice come from the existing turn and item
  handling, with no state of the pane's own. It is refused while a turn runs or starts, in three places (the pane
  before the message box is cleared, the host session, the adapter): whether codex would refuse, queue or cut
  into a running turn was not probed (it needs a model call). `/compact <text>` is refused with "Codex compacts
  without instructions" (the method takes none), the text kept in the message box. A codex that refuses the
  method as unknown withdraws `/compact` for the session (`capabilities.compact: false`, command unlisted) with a
  notice; any other refusal is shown as codex said it.
- **Goal.** `/goal <objective>` sets the goal with `origin: user`; `/goal clear` clears it (`origin: user`; codex
  answers whether there was one); `/goal resume` resumes it (below); `/goal` alone reads it. `resume`, like `clear`,
  is a word of the command: an objective that is only that word cannot be set (one with more text after it can).
  Each reply carries one sentence
  (`goalSentence` in `src/shared/agent/goal.ts`) that the composer shows until the next send. The view's `goal`
  (event `{ type: 'goal', goal }`, full replacement, null when none) follows every answer and
  `thread/goal/updated` / `thread/goal/cleared` of the session's own thread (a subagent thread's goal is ignored).
  A goal keeps codex working across turns: setting an active goal makes codex start a turn on its own (probed),
  which the pane shows like any turn.
- **The goal row.** While the thread has a goal, the top of the composer card shows it (`GoalRow`): "Goal", the
  status as a glyph and a word (active, paused, blocked, stopped at the usage limit, token budget used up,
  complete; an unknown status as reported), the objective on one clipped line with the full text as its tooltip,
  tokens spent against the budget when one was set, a one-click **Clear** (no confirm: setting it again is
  one command) and, for a goal that stopped before it was done, a one-click **Resume**. Clear is offered only while
  the session reports `capabilities.goal`; Resume only while it also reports `capabilities.goalResume` and the goal's
  status is one of `RESUMABLE_GOAL_STATUSES` (`src/shared/agent/goal.ts`). The two buttons are disabled while either
  runs.
- **Resume.** The Resume button and `/goal resume` send `{ op: 'goal', action: 'resume' }`. The adapter reads the goal
  from codex first (`thread/goal/get`, so a view that is behind never decides) and resumes only a goal that is
  paused, blocked, stopped at the usage limit or out of token budget (`goalResumeRefusal`): an active goal answers
  "The goal is already active.", a complete one says to set a new one, and a status this build does not know is not
  resumed. It then sends `thread/goal/set` with `status: active`, `origin: user` and no objective (the goal keeps its
  own objective and budget) and replies "Goal resumed." with the goal's sentence; an answer that is not `active` (a
  codex that dropped the field) is reported as "Codex did not resume the goal", never as resumed. The pane refuses
  `/goal resume` before the message box is cleared when its view already shows a goal that cannot be resumed; the
  host refuses the op without `capabilities.goalResume` ("This session cannot resume a goal") and, like every goal
  change, while a rewind applies (a resume starts a turn of its own); a rewind apply asked while a goal change is
  still in flight is refused too (see [Rewind](#rewind)). The adapter's resume is single-flight: a second resume
  asked while one runs (the Resume button and a typed `/goal resume` both reach it) shares that one's outcome and
  sends no second `thread/goal/set`; the next one after it settles reads the goal from codex again. No confirm: the objective is the user's own,
  and Clear or Interrupt stop it again. Probed on 0.178 (throwaway `CODEX_HOME`, a model provider on a closed local
  port, every turn interrupted): the schema's `ThreadGoalSetParams` has `objective`, `status` and `tokenBudget`
  all optional; `status: active` alone resumes a paused, blocked, `usageLimited`, `budgetLimited` and `complete`
  goal alike and starts a turn, and does the same to a goal already active (another turn); with no goal codex
  answers -32600 "cannot update goal ... no goal exists"; `origin` was not enforced (a resume without it, or with
  `automatic`, was accepted too); a budget must be positive. The list of statuses resumed is therefore the
  cockpit's choice, not codex's rule. Not seen (each needs a model call): whether a goal whose budget is used up, or
  whose usage limit still holds, stops again at once after a resume.
- **Whether a thread keeps goals is asked, not assumed.** The adapter reads the goal (`thread/goal/get`) once the
  thread exists, not awaited. An answer lists `/goal`, reports `capabilities.goal: true` and puts back a goal a
  resumed thread or a reattached view already has. A refusal meaning the thread keeps no goals (codex does not
  know the method, `features.goals` is off: "goals feature is disabled", or an ephemeral thread) leaves `/goal`
  unlisted, silently; any other failure leaves it unlisted too, with the reason in the debug log. The same
  refusal to a later `/goal` withdraws it with a notice; any other refusal (for example "goal objective must not
  be empty") is shown as codex said it and keeps it. Probed on 0.178 with a throwaway `CODEX_HOME` and a model
  provider on a closed local port: the methods are in the stable schema; with `features.goals` unset goals work;
  an unknown method is refused as -32600 "unknown variant `<method>`" (not method-not-found).

## Codex review, turn diff and reasoning summary

Built from the Codex gaps 3, 12 and 14 of [agent-harness-inventory.md](agent-harness-inventory.md#gaps-worth-building),
entirely in the Codex adapter (`electron/main/agent/host/codex/`): no host op, IPC channel or renderer code was added,
so `HOST_PROTOCOL` is unchanged and the renderer shows them through the generic item rows and setting pickers.

- **Review is a turn, so it travels as a message.** A typed `/review ...` reaches the host's send queue like any
  message (queued while a turn runs, shown as typed) and the adapter's `send` starts `review/start` instead of
  `turn/start`; `parseReviewCommand` (`review.ts`) reads the target. Targets (the CLI's review picker as text):
  `/review` or `/review uncommitted` (the working tree's uncommitted changes), `/review base <branch>`,
  `/review commit <sha>`, and anything else as custom instructions. Every target only names what codex reads.
  Codex accepts any branch text (probed: `-x` was accepted and reviewed as "changes against '-x'"), so a branch that
  starts with `-` or is not a ref name, and a commit that is not 4 to 64 hex digits, are refused before anything is
  sent, with the line shown as a failed turn ("Not a branch name: ...").
- **The review's own turn.** Probed on 0.178 (no model call: the model provider was a closed local port): the reply
  names the review's turn; codex then runs an inner turn (`turn/started` with `rootTurnId` = the review's turn), the
  items name the review's turn, and `turn/completed` comes for the review's turn only. The adapter keeps one run
  under the review's turn id and interrupts the inner turn (codex refuses to interrupt the outer one: "expected
  active turn id ... but found ..."). Before the inner turn runs (codex reads git first, a few hundred ms after the
  reply) codex refuses every interrupt ("no active turn to interrupt"), so a Stop pressed then is held and sent to
  the inner turn the moment its `turn/started` arrives. Only a `turn/started` whose `rootTurnId` is the review that
  runs (or is starting) counts as its inner turn. An approval of the inner turn counts as the running turn's, so
  Stop declines it. Codex refuses any input into a running review (`turn/start` and steer:
  "ActiveTurnNotSteerable { turn_kind: Review }"), so Send now is refused with "Codex takes no message into a running
  review", and a queued `/review` is never steered into another turn.
- **What the transcript shows.** `enteredReviewMode` is a step "Code review: <what>" (codex's words, e.g. "current
  changes"); `exitedReviewMode` is a step "Code review finished" with the review's text as plain-text detail, because
  codex follows it with an assistant message of its own (seen for a review that produced no findings), which is shown
  as prose. A resumed thread replays both steps.
- **Permissions.** A review runs under the permissions the thread runs with; `review/start` takes none. A
  Permissions change waiting for the next message that is stricter in any of its three values (policy, sandbox,
  reviewer) therefore refuses the review ("send a message first, so the review runs with it"); a looser one does
  not hold it (the review then runs stricter than chosen). Every other rule of [Permission modes](#permission-modes)
  applies unchanged: a looser report during a review ends the session.
- **Old codex.** A codex that does not know `review/start` (-32600 "unknown variant" or method-not-found) withdraws
  `/review` for the session with a notice (`capabilities.review: false`, unlisted), and a later `/review` is plain text.
  `capabilities.review` is informational: the pane sends the text as typed either way.
- **Turn diff (display only).** The latest `turn/diff/updated` of the session's own turn (a subagent's, or another
  turn's, is ignored) becomes one completed file-change item `turn-diff:<turn id>` when the turn ends, whatever its
  outcome, placed after the turn's own steps: "Changed in this turn: +added -removed" (one file is named there; the
  row shows "N files" itself, and a list cut at 200 files says so), the files, and the
  diff (clipped with `clipAgentText`) as plain text. Nothing is applied or written.
- **Reasoning summary (setting `summary`).** Offered for a model with reasoning efforts. Choices `auto`, `concise`,
  `detailed`, `none`; the value in use is the one chosen here, else what `thread/settings/updated` reported, else, on a
  brand-new thread only, `model_reasoning_summary` from `config/read` (codex applies its own configuration to a new
  thread; a resumed or reattached thread keeps what it recorded, which is not claimed), else `Auto (not reported)`; an unknown reported value is named as it is. A choice is sent with the next `turn/start`
  only while the thread runs another (codex keeps it for later turns). Codex refuses any other value while parsing
  (probed: "unknown variant `verbose`"); the adapter offers and accepts only the four. Note: "Applies from the next
  message".
- **No personality (decided).** Codex 0.178 deprecated it ("`friendly` and `pragmatic` no longer select a style";
  `supportsPersonality` "always false", and every listed model said false in the probe), so a picker would change
  nothing; none is offered and `personality` is never sent.

## Codex history on resume and Show earlier items

A resumed Codex thread's earlier conversation is put back by the adapter (`start` and `readHistory` in
`electron/main/agent/host/codex/adapter.ts`, rows in `codex/history.ts`). Claude's and Pi's history paths are
separate and unchanged.

**When it runs.** On every adapter start with a resume. In broker mode that is more than a Resume from the
picker: every view of a session is a new `BrokerHost` with a new log epoch, and main rebuilds the transcript from
it (`openView` passes the listed thread id as `resume`). So the history is read again, and the transcript
rebuilt from it, whenever a view attaches again to a running app-server: the app relaunched, the project
reconnected (host link loss, sleep and wake), the helper channel was lost and the view reattached, or main
restored a session after its broker was reaped. A session the user watched "the whole time" still loses its
in-memory transcript at any of these. A view that stays attached never reads history again; its live rows
accumulate up to the view cap.

**Why the notice showed with few rows (diagnosis).** The read was one `thread/items/list` page of 200 raw
items, newest first, with the notice whenever the page had a `nextCursor`. Items count toward the 200 whether
or not they render: `functionCallOutput`, `plan`, `contextCompaction`, `hookPrompt`, `imageView`,
`imageGeneration`, `sleep` (all `mapItem` null; before the review steps were mapped, `enteredReviewMode` and
`exitedReviewMode` too) and a user message with neither text nor an image render nothing (the item types are from
`codex app-server generate-ts` of 0.178, a no-quota probe). The rows that do render are further folded: three or more consecutive activity steps (commands, tools,
agent calls, thinking) are one card in the transcript (`GROUP_MIN`). A long agentic thread therefore showed
"Earlier items are not shown" above far fewer than 200 visible blocks. The item-type mix of one real local
thread (counted from its rollout file, nothing else read) had 200 newest items making about 195 rows but only
about 90 visible blocks, most of them cards of agent calls; a thread heavy in hidden items shows fewer rows
still. The fake-app-server tests in `codex/adapter.test.ts` ("history paging") reproduce the hidden-item case.

**What the read does now.**

- Pages of `HISTORY_LIMIT` (200) items, newest first, each continuing from the previous page's `nextCursor`,
  until they make `HISTORY_ROWS` (200) rows, the thread's start, or `HISTORY_PAGES` (5) pages. A row is a
  transcript entry: a user message with text or an item `mapItem` maps; the activity-card folding is the
  renderer's and is not counted. The 5-page cap bounds a resume of a thread dominated by hidden items to five
  requests and 1000 items; the rest is one click away. The requests go to the session's app-server, for a
  remote project over the link through the helper's broker. Each waits at most the codex request timeout
  (`REQUEST_TIMEOUT_MS`, 60 s, `codex/rpc.ts`) and the read ends at the first page that fails, so a page that
  stalls delays the start by that timeout once (a first page then gives the warning notice, a later one keeps
  what was read). The notice ("Earlier items are not shown", code
  `earlier-history`) is shown only when older items genuinely remain, that is when the last page read had a
  `nextCursor`.
- Ordering. From the top of a start with a resume until the history is published, everything the adapter would
  publish is held: what the running thread reports while `initialize`, `config/read`, `thread/resume` and the
  history read are pending (a view attaching again to an app-server that streams), and the start's own notices.
  It is published right after the history, in its order, so no live row is put above the history it follows. A
  start that throws or is stopped publishes what it held all the same (in a `finally`). A start without a resume
  holds nothing.
- A first page that fails is reported as before (a warning notice; a codex without the method falls back to
  `thread/read`, which now also takes the newest items that make 200 rows, at most 1000, text-only notice). A
  later page that fails ends the read with what was read: the rows are shown, the notice stays and the next
  read asks for the failed page again. The failure is logged, never shown as an error.
- Item ids already shown are remembered: every item a history read returned and every item of the session's
  thread the running thread reported, a user message included (the transcript shows a user row without its id,
  so the fold cannot skip it itself). A page that overlaps them (a stale cursor, a late "Show earlier items")
  adds none of them again. The newest `HISTORY_IDS` (20 000, twenty reads' worth) are kept; an overlap is only
  ever at the edge of what was read last.

**Show earlier items.** Where the session reports `capabilities.earlierHistory` (the paged read answered), the
notice carries a "Show earlier items" button. It sends `agentCockpit.agent.earlierHistory(ref)`, which becomes
`Channels.agentEarlierHistory`, `BrokerAgentManager.earlierHistory`, host op `{ op: 'earlier-history' }` and
`CodexAdapter.earlierHistory()`. The adapter reads the next older pages by the same rules and emits
`{ type: 'earlier-history', rows, more }` (rows oldest first). The fold puts the rows right after the notice,
before every row shown so far, skips an item id already in the view, and removes the notice when `more` is
false. A view without the notice (it was cut by the view cap) adds nothing rather than rows out of order. A
second request while a read runs shares it. A read whose first page fails changes nothing: the reply's error is
shown under the notice ("Could not show earlier items: ...") and the button stays. A read is allowed while a
turn runs (it only reads). Rows loaded into a view at its cap are cut from the top like any other (the
transcript's "Earlier history not shown (N entries)" then replaces the notice).

## Fork and stopping one subagent

**Fork** (Claude, Codex and agy) starts a new tab whose session begins with the source's conversation. It is a header
button, shown only where the session reports `capabilities.fork` and the harness is Claude, Codex or agy. It is held,
with the reason as its tooltip, until the session runs, while a turn runs, and before the first message. A click
calls `agent:fork` with the source tab's name only. Main does the rest (`BrokerAgentManager.fork`,
`electron/main/agent/fork.ts`):

- **The source is never changed.** Its agent id, its harness session and its tab stay as they are. The fork gets a
  new agent id, a new broker and its own pane (window), named "<source name> (fork)". It is added after the other
  tabs and selected.
- **The same directory, under the same consent.** Main takes the harness, directory and session from the source's
  own record, never from the renderer. `consentedRoot` checks consent again for the source's harness, and a
  directory that now resolves to another path is refused. A fork never runs in another directory.
- **The same permissions.** The new tab's permission record is the source's permissions, read from its view
  (or its record), exactly as a restart reads them. A source in bypass or full access forks in that mode without a
  new confirm.
- **Only an idle session with a conversation.** Main refuses a session that is restoring, not attached, running a
  turn, or that has no user message or item yet (a Codex thread that does not exist yet). It checks again after
  consent and the directory check, since a turn may start meanwhile, and the IPC checks again that the project is
  still live before the tab opens. A running turn would copy a half-written one.
- **A fork that does not run leaves no tab.** `agent:fork` answers only once the new session runs (its view is up
  with a real session id). If it ends first (Codex refused `thread/fork`, Claude could not load the source) or does
  not run within 60 s, main stops it, drops its record and resume facts, and the source pane shows "Could not fork
  the session: <why>". Until the fork has run, every view of it starts it as the fork again (showing the source's
  history), never as a new session: a Codex view that attached again after a failed `thread/fork` would otherwise
  start an empty thread under the "(fork)" tab. That intent goes only once the close completed; a close that fails
  keeps it.
- **Claude** forks by argument: the spec field `forkFrom` reaches the helper (`BrokerClient.start` passes it), which
  starts `claude ... --resume=<source> ... --fork-session --session-id=<new>`. The SDK builds the same argv
  (`brokerArgv.test.ts`), and `brokerManager.test.ts` checks it on the real helper with a stand-in `claude`. The
  pane shows the source's history. Probed without a turn (no quota): the new session's transcript file is written
  only by its first turn. So the fork counts as a conversation of its own (what restart and restore resume) from
  its own first turn, not because its view shows the source's history. That turn counts from its start (Claude
  starts it as it accepts the message), so a view lost while it runs (a quit, a link drop, a disconnect) still
  leaves the fork resumable as itself. A view opened on the fork's own session id that shows a conversation counts
  too (a turn this run did not see). Before any of that, a restart in the same app run forks it again from the
  source, which must then be idle (or not running at all), and after an app restart it is a tab with nothing to
  resume, like a new tab that never had a turn.
- **Codex** forks with `thread/fork` (`threadId` of the source, `excludeTurns: true`, the start fields
  `cwd`, `approvalPolicy`, `approvalsReviewer`, `sandbox`), then reads the new thread's items back. A fork keeps
  the levels its turns recorded, as a resume does. An answer naming the source thread is refused.
- **agy** forks with the helper's own short `agy acp` (`session/fork`), and the new tab loads agy's answer by id;
  see [Antigravity (agy) levels](#antigravity-agy-levels).
- **The whole conversation only.** A fork point (Claude `resumeSessionAt`, Codex `lastTurnId`) is not offered.
  The pane's Claude message ids are not transcript uuids, so a point would need its own mapping.
- **Single writer.** The fork is a new session, so the live-holder lookup of a resume does not apply; the source
  keeps its one writer.
- **Pi** is not forked: Pi's own `fork`/`clone` move the running process to another session behind the same agent
  id (see [agent-harness-inventory.md](agent-harness-inventory.md#pi-vs-the-cockpit-invariants)).
- **Known gaps.** The fork intent lives in main's memory for the app run only. A Codex fork whose app quits between
  its launch and `thread/fork` is attached by the next run as a session with no thread: it starts an empty thread
  under the "(fork)" tab. A Claude fork with no turn of its own that is restarted after an app restart starts as a
  plain new session under its "(fork)" name (its own session has no transcript, and the source is no longer named).

**Stop this subagent** (Claude and Codex) is an action in the Subagents area, through the host op
`{ op: 'subagent-stop', itemId }` (`agent:subagent-stop`), gated by `capabilities.stopSubagent`. What each harness
does, and how declaring Claude's per-task stop changes Interrupt, is in
[ui-subagents-area.md](ui-subagents-area.md#stopping-one-subagent).

## Effort in use

Effort, Claude's fast mode and Codex's speed have no "Default" choice. The picker lists only the real values
and always preselects, by name, the one the session runs with; "default" is never shown as a label or a
value. The adapter computes it (`effortShown` in `electron/main/agent/host/levelShown.ts`, Codex's
`tierShown`), in this order:

1. A value chosen in this session.
2. The value the harness's own configuration names, when the model offers it. The adapter makes the session
   run it (below).
3. What the harness reports it runs with.
4. The model's own default when it declares one (Codex `defaultReasoningEffort`, `defaultServiceTier`).
5. Nothing says: `medium` when offered, else the middle level, labelled `<level> (not reported)`.

A view that attaches again to a session already running (`fresh: false`), and a resumed Codex thread (Resume,
or a remembered session started again on connect), put 3 before 2 and apply nothing, so a choice made in an
earlier view (a session-only `max` leaves no flag layer) or the level a thread recorded is not overridden; a
reported level the model does not list is named as it is, never replaced by the configured one.
A value the harness applies differently shows as `<level> (applied: <value>)`; a level it runs that the
model does not list is named on the trigger with no choice checked. Picking the value shown sends nothing
(the shared menu rule); picking another sends it. Nothing is written to a harness's configuration.

The configuration is read where the harness runs (the remote host for a remote project), by the harness
itself, so its own rules apply (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, project layers, profiles) and an old
helper needs nothing new:

- **Claude.** The runtime `Query.getSettings()` (absent from `sdk.d.ts`, read behind a `typeof` guard)
  answers `applied.effort` and `applied.model` and the settings layers it loaded (`sources`). The adapter
  reads `policySettings`, `localSettings`, `projectSettings`, `userSettings` in that precedence (never the
  session's `flagSettings`): a `modelSettings.<model>.effortLevel` for the model (keyed by canonical name,
  which also matches dated, `[1m]`, Bedrock and Vertex spellings), else the top-level `effortLevel`; fast
  mode is on when `fastMode` is true and `fastModePerSessionOptIn` is not. Probed against the real binary
  (no turn, a temporary `CLAUDE_CONFIG_DIR`): the binary honours a `modelSettings` entry but not the
  top-level `effortLevel` (`applied.effort` stayed `medium` with `effortLevel: high`), so the SDK pane would
  run at the model default. The adapter therefore sends the configured level (and `fastMode: true`) with
  `applyFlagSettings` once per model, on a binary it started and only when nothing was chosen here and the
  binary does not already run it, then reads `applied` again. Asked after start, after a model change (the
  configured level is per model) and after an effort change. A pick is recorded as chosen before it is sent
  (and taken back if the send fails), so a read answering meanwhile never applies the configured level over
  it; an answer to a read made before a newer one is ignored. A model change to a model with no configured
  level takes back (`effortLevel: null`) a level the adapter sent for the previous model, never one the user
  chose, so the new model runs its own default. Resume and a restart send the configured level too: the
  binary does not apply it by itself. On reattach a `flagSettings` layer's `effortLevel` and `fastMode` are
  adopted as chosen. Fast mode has no applied value in the answer: the picker shows the choice, else the
  configured value, with no `(applied: …)` check.
- **Codex.** `config/read` (already made at start, with the session's `cwd`) gives `model_reasoning_effort`
  and `service_tier`. `thread/start`/`thread/resume` report `reasoningEffort` and `serviceTier`, and
  `thread/settings/updated` reports `effort`/`serviceTier`; a null report means the model's own default.
  On a brand-new thread, when the configured value is offered and the thread runs another, the next
  `turn/start` sends it; an accepted `turn/start` updates what the thread runs, so it is sent once. A resumed
  thread (Resume, or a remembered session started again) keeps the level it recorded: the configured value
  is not sent over it, and the picker shows the reported value. Speed lists **Standard** first (Codex's tier
  id `default`, "standard speed" in the `serviceTierForTurn` schema), then the model's tiers;
  `service_tier = "fast"` names the tier listed as `priority`/"Fast" (matched by id or name). Standard is
  sent only to leave another tier. Schema-verified and probed with `config/read` and `model/list` against a
  temporary `CODEX_HOME`; no turn was run, so `serviceTier: "default"` on `turn/start` is not confirmed live,
  nor that a resumed thread runs the level it reports rather than the configured one.

When the harness cannot answer (no `getSettings`, a failing or malformed answer, a Codex without
`config/read` fields) the order simply skips that source; a start never fails over it.

## Diagram

How one control change travels, and where each harness differs.

```mermaid
flowchart LR
  UI["Pane control<br/>(picker or button)"] --> PRE["preload + IPC<br/>setSetting / mcpAction"]
  PRE --> MGR["main: BrokerAgentManager<br/>issue(op)"]
  MGR -->|"in-process frame"| HOST["BrokerHost view<br/>HostSession.handle"]
  HOST --> AD["HarnessAdapter<br/>validate against last offer"]
  AD -->|Claude| SDK["SDK: applyFlagSettings,<br/>setPermissionMode, toggleMcpServer"]
  AD -->|Codex| TURN["store choice,<br/>send on next turn/start"]
  AD -->|"settings / models event"| LOG["view event log"]
  LOG --> MGR
  MGR -->|"evt:agent"| FOLD["fold into AgentView"]
  FOLD --> UI
```

## Permission modes

Earlier builds pinned Claude to `default` and Codex to `on-request` + `workspace-write`, ended the session
on any other report, and this document said not to expose the mode. That made long unattended runs
impossible: every tool call stopped for an approval. The pin is now the mode the user chose. The safety
property it gave is kept as "the harness runs in the mode we asked for, or the session ends".

| Harness | Values | Start | Mid-session change |
| --- | --- | --- | --- |
| Claude | `default` (Ask), `dontAsk` (Don't ask), `acceptEdits`, `auto`, `plan`, `bypassPermissions` | binary starts in `default`, then `setPermissionMode(wanted)` | `setPermissionMode`, applied at once |
| Codex | one preset (below), or `Custom (...)` | `approvalPolicy`, `sandbox`, `approvalsReviewer` on `thread/start`/`thread/resume` | the values that differ, on the next `turn/start` (`sandboxPolicy` `workspaceWrite` with no extra roots and no network) |
| Pi | `tools-configured` (Pi's configured tools), `tools-read-only` (Read-only tools) | launch flags from the session's record | a restart of Pi on the same session, only while idle ([Pi tool access](#pi-tool-access)) |

Codex is one picker, as in Codex's own CLI and as Claude's mode. Codex 0.178's `/permissions` picker
("Update Model Permissions") offers four presets; the values each sets were read from the `turn_context` a
session records after choosing it (a throwaway `CODEX_HOME`, a stand-in model provider on a closed local port,
so no request left the machine):

| Preset (pane label, Codex's label) | Id | `approvalPolicy` | sandbox (profile) | `approvalsReviewer` | Tone |
| --- | --- | --- | --- | --- | --- |
| Ask for approval (Codex's default) | `ask` | `on-request` | `workspace-write` (`:workspace`) | `user` | none |
| Auto-review ("Approve for me") | `auto-review` | `on-request` | `workspace-write` (`:workspace`) | `auto_review` | `danger` |
| Full Access | `full-access` | `never` | `danger-full-access` (`:danger-full-access`) | `user` | `danger` |
| Read Only | `read-only` | `on-request` | `read-only` (`:read-only`) | `user` | `changed` |

The ids are the app's: Codex's internal id of its default preset is `auto`, which would read as the auto
reviewer. With `auto_review`, Codex's reviewer subagent approves or denies each approval request (sandbox
escapes, network, MCP approvals) instead of the user. Codex's CLI confirms Full Access ("Enable full
access?") but not Approve for me; the pane asks for neither (see "The selection is the confirm" below). Values that match no preset (a Preferences pair
from before the presets, the strict fallback `untrusted` + `read-only`, or a value Codex narrowed to on its
own) are listed once as `Custom (<policy>, <sandbox>, <reviewer>)` with the values as they are, never under a
preset's name; choosing it changes nothing, and once left it is no longer offered. There is no Advanced
picker for the three values one by one: Codex's CLI has none either (they are set by flags or config there),
and every value the pane could reach before is still kept and shown honestly. `untrusted` is in no preset
and Codex's `-a` help no longer lists it; it stays accepted from a stored default or record.

Codex `on-failure` is not offered: the 0.177 config error lists only `untrusted`, `on-request`, `never` or a
granular policy. Selecting a named permission profile (`permissions` on `thread/start`, `thread/resume`,
`thread/fork`, `turn/start`) is experimental API in 0.178 (only `generate-ts --experimental` lists the
field; `permissionProfile/list` and `activePermissionProfile` are in the stable schema), so the pane keeps
the stable approval policy, sandbox and reviewer fields. Evidence: the 0.178 protocol
(`ApprovalsReviewer = "user" | "auto_review" | "guardian_subagent"`, the last a legacy alias read as
`auto_review`), the labels in the 0.178 binary, and the `/permissions` probe above. The reviewer is part of
the Preferences default (`agentPermissions.codex.approvalsReviewer`, below): the shipped default names
`auto_review`, and a stored Codex value without it means `user`. A codex whose protocol lacks `auto_review` refuses
it while parsing the request; the adapter then withdraws the Auto-review preset for that session, says why,
the picker shows the values with the user answering, and a resume that carried it resumes with `user` (the
exact refusal text is matched as `unknown variant ... auto_review` and was not seen live).

Rules:

- **Preferences default, session override.** `AppSettings.agentPermissions` holds the mode a new session
  starts with. The shipped default (`DEFAULT_AGENT_PERMISSIONS`, the owner's decision) is Auto on every harness:
  Claude `auto`, Codex Auto-review (`on-request` + `workspace-write` + `auto_review`) and agy Auto
  ([Antigravity (agy) levels](#antigravity-agy-levels)). Ask (`ASK_PERMISSIONS`: Claude `default`, Codex
  `on-request` + `workspace-write`, agy `default`) was the default before, and stays the baseline for tone and
  the value of every fallback. The picker by the
  message box changes the running session only. Neither writes the harness's own config (rule 5).
  Preferences shows Codex as one picker of all four presets, Auto-review included, and Claude as all five
  modes, `auto` included. A Codex preset writes `{ approvalPolicy, sandbox }` and, only when it is not
  `user`, `approvalsReviewer` (so Auto-review writes `approvalsReviewer: "auto_review"`; Ask for approval,
  Full Access and Read Only write the pair alone). In a stored Codex value an absent reviewer means `user`, so a
  profile that stored Ask for approval keeps it. The stored values are matched to a preset on all three
  (an absent reviewer read as `user`); values that are no preset show as `Custom (<policy>, <sandbox>)`, with
  `, auto_review` added when the reviewer is set, and are kept until another preset is chosen. Reading a
  config (`normalizeAgentPermissions`) decides per field: a stored valid value is kept exactly, and everything
  else (nothing stored, a value of another shape, an unknown mode) reads as Ask, never the shipped Auto; an
  absent or invalid Codex reviewer is `user`; a patch from the renderer (`parseAgentPermissions`) is strict: an unknown key or a reviewer that is
  not `user` or `auto_review` (the legacy alias `guardian_subagent` included) refuses the whole patch. Both
  store an explicit `user` as absent. A stored value is rewritten only by the one-time conversion below.
  - Older builds (before the reviewer default) read the key through their own per-field normalizer, which
    drops it: they start new Codex sessions with the pair and the user answering, and their next settings
    save rewrites `config.json` without the key, so this build then reads Ask for approval again (the safe
    direction). The Claude mode and the Codex pair are kept by both; nothing else in `agentPermissions` is
    lost. An older build's strict patch check never sees the key, since its renderer cannot produce it.
    Checked by running the previous commit's own `normalizeSettings`, `parseAgentPermissions` and
    `ConfigStore.save` on a config carrying the key.
  - **Auto is in force only where it was written.** A value that is not stored is Ask, because an older
    build's settings save can drop the key (or one harness of it) at any time, and that must never loosen a
    profile. The shipped Auto is written in three places: a new profile's first file, the user's choice or Reset
    in Preferences, and a one-time conversion at startup that turns a STORED earlier default (Ask) into Auto,
    per harness, after copying the settings file to `config.json.pre-auto-default.bak`. Any other stored choice
    is kept exactly, the conversion runs once per profile (its marker is in the database), and an Ask chosen
    afterwards stays Ask. A config file that cannot be read starts sessions at Ask and is never converted. The
    persisted-data rule, the conversion's steps and what each older build does:
    [DESIGN.md](../DESIGN.md) "Agent permission defaults (persisted data)".
  - **The conversion is told once.** A profile whose stored default was converted shows one line under the top
    bar (`PermissionDefaultsNotice`, beside the notice of windows from deleted projects): new sessions now start
    at Auto; each converted agent with the level it had and the one it has, by the names of its own picker
    ("Codex from Ask for approval to Auto-review"); that sessions which already exist keep their own level; the
    backup's file name and the folder it is in; and where to change the default (Preferences, Agents, Default
    permissions). Its buttons are **Preferences…** (opens Preferences on the Agents page) and **Dismiss**; either
    ends it. It is shown only after a conversion that changed something (never on a new profile, one with nothing
    to convert, or one whose settings file could not be read), in one run of the app: main records it as shown
    before handing it to the window, keeps it for that run until it is dismissed (so a window that reloads still
    shows it), and never hands it out in a later run. If that record cannot be written the notice is not shown
    at all and its content is logged as a WARN instead, so it can neither hold up the start nor come back at
    every start. A profile an earlier build converted, before the notice existed, is told at its first start
    with a build that has it.
  - **The shipped default and the confirm.** What is dangerous did not change: Codex Auto-review still is
    (`unsafe` in Preferences and in the pane, `confirmed: true` for a pick). The Preferences confirm asks about
    a dangerous value the profile does not hold now (`newlyDangerous(next, current)`), so the shipped
    Auto-review of a profile that never changed it is in force with no confirm row, Preferences opens saved,
    and another harness's default can be changed without confirming it. Once the user moved off Auto-review,
    going back asks again, through a Reset too: the row's Reset shows the confirm in the row
    (`requestPermissionDefaultsReset`), and Reset all names it in its own dialog and sends the reset confirmed
    only then. `settings:set` refuses every dangerous default (`dangerousDefaults`), the shipped one included;
    `agent:set-permission-defaults` stays the only writer of one. Per-directory consent (`consentedRoot`) is
    asked as before, whatever the default.
  - **A harness that cannot run the default starts at Ask and says so.** Claude: a `setPermissionMode` the
    binary rejects at start, or answers with `default`, leaves the session in the launch mode `default` with a
    warning notice (a rejected PICK is still thrown). Codex: a codex that does not know `auto_review` gets the
    retry with `user`, the notice and the withdrawn preset (above); any other refusal of the start is codex's
    own error, and a stricter value it reports is adopted with a notice. agy: Auto not listed, refused, or not
    forwarded by an older helper is Ask with a notice ([Antigravity (agy) levels](#antigravity-agy-levels)).
    A start that names no values (`DEFAULT_CODEX_PERMISSIONS`, a Claude start with no known mode) is Ask.
  - Pi has no Preferences default and no auto mode: it asks before nothing ([Pi tool access](#pi-tool-access)),
    so there is no reviewer or classifier to choose; its level stays a per-session choice. Its full level is
    already what Auto gives the others, so no mode is added for it; Preferences says so in one line under the
    pickers (`PI_DEFAULT_LINE`: "Pi never asks ...").
- **Which mode a start uses.** A new session uses the Preferences default. A Claude or Codex **resume** of an
  earlier conversation (chosen in the session picker, or the Resume button of an ended pane) gets a new agent
  id, but it is not a new session: it starts at the level that harness session last ran with, from main's own
  record of the session (the owner's decision; see "The record by harness session" below), and never at the
  Preferences default in its place. So a conversation held at Ask or Plan continues at Ask or Plan when the
  Preferences default is Auto.
  - The level is main's. The start names no level for it: the ended pane's Resume names no approval at all, and
    the dialog names one only when the user chose one there. Nothing the renderer sends is read as the
    session's level.
  - **An approval chosen in the dialog wins.** With an earlier Claude or Codex session selected, the Approval
    picker opens on "As this session had it" and says what that means under it; every other choice, the
    Preferences default included, is the user's choice over the session's own level and is named in the start
    (`checkStartApproval` hands the manager the default's values explicitly on a resume; for a new session a
    named default stays "nothing named"). The dangerous-approval rule is unchanged: one that is not the
    Preferences default needs the confirm.
  - **A dangerous level is never restored silently.** The resume has no confirm of its own, so a recorded
    level that runs tools with no approval by the user or with no sandbox (Claude bypass; a Codex value holding
    `never`, `danger-full-access` or the reviewer `auto_review`) is restored only when it IS the Preferences
    default now, which is what the resume started with before this rule and what a new session starts with
    unconfirmed. Otherwise the session starts with each dangerous value replaced by Ask's and every other value
    kept (`resumePermissionsOf`: Full Access and Auto-review become Ask for approval; a custom `never` +
    `read-only` becomes Read Only, never the wider Ask sandbox), and a warning notice in the pane names the
    level it had and the one it runs at ("This conversation last ran at Full Access. ... it runs at Ask for
    approval. Choose Full Access again with the Permissions picker below."). Choosing it again in the pane is
    the confirm, as for every pick. This was chosen over refusing the start until a confirm is sent: the ended
    pane has no approval control, a refusal there would leave a conversation that cannot be resumed from its
    own pane, and starting stricter with a notice is the safer of the two. What the session then runs at is
    recorded like any start, so a later resume restores that and says nothing.
  - **No record: the Preferences default, as before.** Main has a record only for a harness session a view of
    this build has shown on that host (below). A conversation it has none for (one from before this record
    existed, one started outside the app, one whose entry left the bounded record, or one recorded under
    another host entry) resumes at the Preferences default. A record that cannot be read (the file, or an
    entry that holds no values of that harness) is Ask with a notice, never the Preferences default.
  - A resume that only joined the session already running it (`attached`) starts nothing and reads no record:
    that session keeps what it runs with.
  - An agy resume under a new agent id is Ask, always, and Pi has no level
    ([Antigravity (agy) levels](#antigravity-agy-levels), [Pi tool access](#pi-tool-access)). A harness that
    cannot run the restored level starts at Ask with a notice, as for any start (above).

  A restart, like a reattach,
  uses the mode the view showed, else the session's record, else the strict fallback below; never the
  Preferences default. A remembered session started again on a project's connect has no view, so it uses
  the session's record, else the strict fallback. A restore, reattach or restart enters a dangerous value only
  from the session's own record or view, never from the Preferences default. That record holds what the session
  was created or last set with: a session created under an Auto-review default (the shipped one, a converted
  one, or one the user confirmed in Preferences) recorded Auto-review at its start and re-enters it from that
  record on a restart, a restore and a reattach, with no confirm of its own for that session; a session
  created otherwise holds a dangerous value only when the user confirmed it in its pane. A session started
  before the Preferences default changed keeps its own record, including its reviewer: a two-key Codex record
  means `user` on a reattach, a restart and a start-again, and is never filled in from an Auto-review default:
  - Claude, a view attaching to a binary it did not launch (the manager passes `broker.fresh: false`;
    absent or `true` means the first view of a launch, held to the launch mode): keeps the mode the binary
    reports (it must be one the pane offers; bypass only from a binary started for it) and applies nothing.
  - Codex, the same case: the `thread/resume` it sends carries the view's values, else the session's
    record, else the strictest values (`untrusted`, `read-only`; `broker.strictFallback`), with a notice
    that says so. Omitting the fields from `thread/resume` was not chosen: what Codex then applies is not
    documented. A stricter report is adopted with a notice; a looser one ends the session.
  - The record (`electron/main/agent/permissionRecord.ts`, `agent-permissions.json` in the app profile,
    keyed by agent id; for Codex the reviewer too, a record without it meaning `user`) is written only by main: at a launch, and whenever the view's permission settings
    change (a change that passed the confirm and consent gate, or Codex narrowing a value on its own).
    Closing the tab removes it. A record that cannot be written leaves only the strict fallback.
  - **The record by harness session** (`agent-session-permissions.json` in the app profile, the same module and
    the same value shapes; keyed by harness, the harness's own session id and the host the session is on,
    `sessionRecordKey`) holds the same values for Claude and Codex under the conversation's own id, so that
    they outlive the tab: `BrokerAgentManager.keepRecord` writes it whenever a view's permission values are
    known and the harness has named its session (at the attach, on every settings change, and when a Codex
    thread id first arrives). Only main writes it, only from a session's own view or tab record, and only a
    resume under a new agent id reads it (`resumePermissions`); a new session, a restart, a restore and a
    reattach never do. It is bounded (`SESSION_RECORD_LIMIT`, 10 000 sessions): past that the entry written
    longest ago leaves, and that conversation then resumes as one main has no record of. Closing a tab and
    deleting or archiving an earlier session leave its entry (a deleted session cannot be resumed, so its entry
    is never read). An older build does not know the file. Not kept for Pi (its level is its tab's record) or
    agy (a resume is Ask).
- **Fail closed on the current request.** Claude: an `init`/`status` mode other than the current or
  in-flight one ends the session; a fall back to `default` (stricter) is adopted with a notice;
  `setPermissionMode` answering anything but the target or `default` ends the session. Codex: a reported
  policy or sandbox looser than what is applied ends the session (at start: refuses it), including a stale
  report of a kind the session has since been tightened from; a stricter one is adopted. A value the
  adapter asked for never overwrites a newer choice the user made while it was in flight. A child thread
  looser than the session's applied mode is interrupted, as before.
- **Plan mode.** Approving a plan (`ExitPlanMode`) may return Claude to the mode chosen before plan mode;
  that report is adopted with a notice. Any other mode is a violation. Not verified against the real CLI:
  if it reports `acceptEdits` after a plan approval the session ends, which is the safe failure.
- **The selection is the confirm (pane); dangerous values still need it.** `bypassPermissions`, `never`,
  `danger-full-access` and the Codex reviewer `auto_review` (nobody asks the user) are dangerous; a Codex
  preset or custom value is `tone: 'danger'` when any of its three values is (Auto-review, Full Access,
  `Custom (never, ...)`, ...). The user decided that choosing a mode in the pane's picker is itself the
  confirmation, for both harnesses: there is no confirm row, and the pane sends the pick with
  `confirmed: true`. Claude `auto` keeps its `changed` badge and is not dangerous (the open question whether
  it should be confirmed like Codex Auto-review is settled by the same decision: neither asks). Preferences
  keeps its inline confirm for a dangerous default the profile does not hold already (so not for the shipped
  Auto-review while it is in force), which applies to every new session: Claude bypass,
  Codex Full Access and Codex Auto-review (the reviewer `auto_review` is a dangerous value of its own in
  `newlyDangerous`, so a default whose policy and sandbox are unchanged still asks). Main refuses
  `agent:set-setting` for a dangerous value without `confirmed: true` (so a call that is not the user's pick
  is refused), and only in a directory the user approved for that harness (`consentedRoot`, the same
  approval a session needs to start at all); for Codex
  main reads the three values from the choice id itself (`isDangerousPermissionChoice`), and a value that is
  neither a preset nor a valid custom id is held to the same gate. Preferences saves the defaults through
  `agent:set-permission-defaults`, which refuses a dangerous value that is new without `confirmed: true`
  (the reviewer included);
  `settings:set` refuses any dangerous permission default and any unknown value. A picked Auto-review or
  Full Access is recorded like the others (all three values), so a restart, reattach or restore of that
  session keeps it; a Preferences default (Auto-review included) is recorded the same way at the session's launch;
  nothing else enters it. Paths that set a dangerous value: the pane picker (the
  selection), a Preferences default (its confirm row, then the directory approval at start), a restart or
  reattach (the view's values, which only a pick or a start set), a restore (the session's record,
  written only at a launch or after a gated change), a resume under a new agent id (only a dangerous value that
  is the Preferences default now; any other recorded one is replaced by Ask's, above), a Fork (the source's own values, which only a pick or a start
  set, copied to the new tab's record: see [Fork and stopping one subagent](#fork-and-stopping-one-subagent)),
  Codex narrowing (stricter only) and a subagent thread (never adopted: interrupted when looser).
- **Codex reviewer, fail closed.** A reported reviewer other than the one applied (or in flight) ends the
  session, `user` when `auto_review` was applied is adopted with the picker following (Auto-review becomes
  Ask for approval), and a child thread reviewed by `auto_review` while the session asks the user is
  interrupted.
- **Claude Don't ask is stricter, not dangerous.** `dontAsk` never asks: a tool not already allowed (by a rule,
  the session's allow-for-session rules or the mode) is denied by the binary itself, before `canUseTool`, so no
  approval card appears. It is `changed` (a badge), never `danger`, needs no confirm and may be the Preferences
  default. A fall back to `default` is adopted with a notice, as for every mode (asking still leaves the decision
  to the user). Probed: `setPermissionMode('dontAsk')` answers `{ mode: 'dontAsk' }` and `status` reports it. An
  older build that reads a stored `dontAsk` does not know it and falls back as for any unknown value.
- **Claude bypass needs the binary started for it.** The SDK refuses `bypassPermissions` unless the process
  was launched with `--allow-dangerously-skip-permissions`. The helper builds the argv, so its spec has an
  optional `allowBypass` (Claude only), set only when the session starts in bypass. A session started in
  another mode cannot switch to bypass; the picker says so in its note and the adapter refuses it.
- **Indicator.** A mode other than Ask shows a `changed` badge (Ask is the baseline, not the shipped default: a
  new session at Auto shows its badge), a dangerous one an `unsafe` badge with a
  warning glyph, never colour alone. The session header shows the mode the harness reports. For Codex the
  picker shows the choice and the header the applied values as one name (the preset, else
  `Custom (<policy>, <sandbox>, <reviewer>)`), so they differ until the next message takes the choice; the
  setup panel names the preset and all three applied values.

### Pi tool access

Pi asks before nothing and has no sandbox, so its "mode" is which tools it starts with, a launch argument.

- **Two levels, the full one is the default.** A new session starts at `tools-configured` (whatever the
  user's Pi setup selects, extension and MCP tools included; `tone: 'danger'`, the `unsafe` badge). There is
  no Preferences default for Pi: main chooses the level, the renderer never names one at start. Pi never
  asks, so "Auto by default" changes nothing for it: Preferences states that in one line and offers no picker,
  and the read-only fail-safes below are as before.
  `tools-read-only` starts Pi with `--tools read,grep,find,ls --no-mcp --exclude-tools bash,edit,write`
  (`PI_READ_ONLY_ARGS` in `src/shared/agent/pi.ts`, checked against the Go helper's `piArgv` through
  `src/shared/agent/fixtures/pi-broker-argv.json`).
- **The record decides every start.** The session's entry in `agent-permissions.json` holds `{ toolAccess }`,
  written only when the user picks a level. Restart, restore, the terminal view and a reattach all read it
  through `BrokerAgentManager.piPermissions` (`PermissionRecord.inspect`): no entry means full; an entry that
  is not one of the two values, or a record file that cannot be read, means read-only with a notice
  (`broker.strictFallback`). A file that cannot be read is never written over in that run, and entries this
  build cannot parse are written back unchanged, so a session set read-only never comes back as a writer.
- **A change is a restart, only while idle** (nothing pending or queued, not restoring: the shared rule in
  [Antigravity (agy) levels](#antigravity-agy-levels), "When a restart can run"; the pane disables the other level
  meanwhile, with the reason). `agent:set-setting` for `toolAccess` goes to
  `BrokerAgentManager.setToolAccess`: (1) the directory is approved again (`consentedRoot`); (2) the session
  is stopped in the helper and main waits until the helper no longer lists it; (3) the record is written;
  (4) Pi starts under the same agent id with `--session-id <same uuid>` and the new level. A failure after
  (2) leaves the session ended, and its next start uses the record, so the process and the record never
  disagree. The selection is the confirm, as for the other harnesses: the full level is sent with
  `confirmed: true` and held to main's gate for a dangerous value.
- **The tool watch.** In a read-only session the adapter watches the tools a system message declares
  (`toolsAdded`) and the tool of every `tool_execution_start`. A tool outside `read`, `grep`, `find`, `ls`
  ends the session at once (abort, then a stop in the helper) and the pane shows "Pi was started with
  read-only tools, but the tool `<name>` was enabled, most likely by an extension. The session was
  stopped." This is detection, not prevention; a view that attaches to a running session sees only what is
  declared or run from then on.

### Antigravity (agy) levels

The adapter (`electron/main/agent/host/agy/`) and its wiring in main (`BrokerAgentManager`, the IPC layer, the
launcher). `agy` is a harness id: the launcher offers a new Antigravity session and its earlier sessions, with no
terminal path and its own consent text (`AGY_CONSENT_TEXT`). Evidence marks follow the inventory's legend
([agent-harness-inventory.md](agent-harness-inventory.md)): (P) probed, (U) unverified; "fake" means the rule was
checked against the fake agy only. What main decides:

- **Which level a start uses.** A new session: the Preferences default (`agentPermissions.agy`; the shipped one
  is Auto, `DEFAULT_AGY_LEVEL`, and a profile that stores none reads Ask; Plan, Ask, Accept edits, Auto or Skip permissions can be stored, Skip
  only through `agent:set-permission-defaults` with its confirm row; a stored value that is none of them reads as
  Ask). A resume through `agent:start` (the picker, or Resume on an ended pane: a NEW agent id
  naming an existing agy session) is not a new session: it starts at Ask, never the Preferences default, and Ask is
  recorded for the new agent id, so a later reattach or restart of it reads Ask too (the old tab's record is not
  carried over; the user picks a level again). A restart, a restore, a reattach and a level change: the agent id's
  own permission record (`BrokerAgentManager.agyPermissions`). No record is Ask, never the Preferences default; a
  record that cannot be read, or holds anything but an agy level, is Ask with the notice "This session's recorded
  level could not be read". The record is written when the agent id is new (`newAgent`: a new session or a resume
  from `agent:start`) and by the user's picks only: a restart or a restore reads it and never writes it, so an
  unreadable entry stays unreadable until the user picks a level. Nothing a view shows is written back
  (`viewPermissions('agy')` is null): neither Skip from the helper's flag nor a mode agy reported.
- **Skip permissions of a live process is the helper's `allowBypass`** (what the broker was launched with), read
  from the listing on every attach, never from the record.
- **Changing to or from Skip permissions** is `setAgyLevel`, Pi's `setToolAccess` sequence: only while nothing is
  under way that the stop would cut (below); the directory checked again (`consentedRoot`); the broker stopped and
  main waiting until the helper no longer lists it; the record written; agy started again under the same agent id,
  naming the same session id, with `allowBypass` set or cleared; the adapter then loads the session and sets the
  mode. Leaving Skip permissions takes only an offered mode (Auto included). Plan, Ask, Accept edits and Auto between
  themselves are a plain `session/set_mode`. `agent:set-setting` sends every agy level through `setAgyLevel` with
  the consent check; Skip permissions and any unknown value need `confirmed: true` and the agy consent first (Auto
  does not: its tone is `AGY_AUTO_TONE`, below).
- **When a restart can run, one rule for main and the pane** (`src/shared/agent/restartGate.ts`, also Pi's tools):
  `restartBlocker` refuses while the session is being restored, has no attached view, has ended, has a request
  waiting (an approval or a question: the stop would cancel the prompt it belongs to), is still starting, runs a
  turn (or holds one: an agy mode, model or thinking change in flight reads as `running`), runs background work it
  shows (a grok background row; a Claude background subagent, which a new binary does not run on), or has messages
  queued. The typed `/restart` goes by the same rule ([Restart in place](#restart-in-place)).
  `starting` is never idle here, although the attention feed counts it as idle: on every start, restart, reattach
  and restore the adapter publishes the Permissions picker when its own `set_mode` settles, before its start ends
  (and, after a load, before the model and thinking are set again), so the picker shows while the view is still
  `starting`; a restart then would cut that start (fake). Main checks before consent and again right before the stop
  (`beforeKill`: a turn or request that began during the awaits refuses it, nothing stopped or written). Its refusal
  says what blocks the change and what to do (`restartBlockedText`, e.g. "Switching to Skip permissions restarts agy
  on this session: answer or stop the pending request first."). The pane shows each restarting choice (Skip
  permissions, and every mode while at Skip) disabled with the same words while a blocker holds; the modes stay
  offered. A refusal that still comes (a race) shows as main's words in the composer's notice line, without
  Electron's "Error invoking remote method" wrapper (`ipcErrorText`). The selection is still the confirm.
- **One writer per session, per host.** A resume, a restart and a restore of an agy session decide the same way
  (`agyStartDecision`): the holders are the live, not exited agy brokers of the same session id in the HOST's
  listing, of every project and in ANY directory (agy's session id names the conversation; a root compared as text
  would miss a symlink retargeted since). The oldest holder is attached to when it runs in the directory the start
  resolved to; in another directory the start is refused ("running in another directory on this host"). A start
  held by another project's tab is refused (`HELD_ELSEWHERE`); a restart held by another tab is refused
  (`HELD_ELSEWHERE_TAB`); a restore held by another tab in its directory is not started and its tab is forgotten
  (`elsewhere`), and one held in another directory is refused (the tab is halted with the reason). A listing that
  cannot be read refuses the resume or restart, retryable, and a restore's pass (fail closed; a new session names
  no conversation and starts). Starts of one agy session id are serialized (`oneStart`, as for Pi).
- **Restore** starts a remembered tab whose broker is gone under its own agent id, naming its session id at launch,
  at its recorded level, and sends no prompt. agy's -32002 on that load ("agy no longer has this conversation on
  this host") halts the tab: it is not started again by itself. The halt is the adapter's typed signal
  (`HarnessAdapter.sessionGone()`, set only by agy's -32002 answer to that view's own `session/load`), never an
  error's text, and counts only when the helper answered the listing when the view ended.
- **A stop that had to kill agy is told.** After every stop main asks for (a level change, a restart, a close), main
  reads the helper's stop records (`BrokerClient.listing`, `stopRecords`) and tells each new one for that agent id
  once per app run, keyed by `id` and `stoppedAt`: a notice on the tab's next view ("agy did not stop in time and was
  killed …: a command it was running may still be running on this host"), or only a main-log line when the tab was
  closed. Records of stops main did not ask for in this run (an earlier run's, or a stop by another app) are not
  shown.
- **No terminal view**: `harnessHasTerminalView('agy')` is false, and the terminal window guard
  (`guardHarnessSpec`, before consent), the resume of a recorded window, the window store, the terminal command
  builder and the native-to-terminal switch all refuse it.
- **Not offered for agy:** archive and delete of earlier sessions (agy's protocol has no such call; the launcher
  says so), rename, cost, MCP controls, subagents, audio in a message. The `/` list, the model and thinking pickers,
  the context meter, the plan, Send now, images, `@` file mentions, the earlier-sessions list, plan limits and Fork
  are offered (below). Which of the rest agy can support, from a no-quota probe, and how they rank: agent-harness-inventory.md
  [agy gaps](agent-harness-inventory.md#agy-gaps-ranks-28-to-42). A helper older than the agy harness refuses the spec by name; main says "This host's helper
  is older than this app and cannot run Antigravity. Reconnect the project to update it."

The rules below are what the adapter does and its tests pin.

- **The levels.** Plan, Ask, Accept edits and Auto are agy's ACP modes (`plan`, `default`, `accept-edits`, `auto`),
  applied at once with `session/set_mode`; Skip permissions is the launch flag `--dangerously-skip-permissions`,
  changed only by a restart in main (the adapter refuses it with "agy is restarted on this session to change it"). A
  mode is listed only when the session reports it (Ask always). The setting id and the record key are `agyLevel`
  (`src/shared/agent/agy.ts`), no other harness's.
- **Auto.** agy's own mode `auto` ("Approve edits and safe commands; ask before irreversible actions"), the level a
  new session starts at by default. Probed on agy 1.6.4 (2026-12-25, a real session; P): `session/new` lists
  `default`, `accept-edits`, `auto` and `plan`, the same in `modes.availableModes` and in the `mode` config option,
  and always starts at `default`; `session/set_mode auto` answers `{}` and agy then reports
  `current_mode_update(auto)` and `config_option_update(auto)`, which the unrequested-mode rule reads as the mode
  it set. What the cockpit does:
  - It is offered only in a session whose agy lists it, and set only by `session/set_mode`, after `session/new`,
    `session/load` and on every attach like every level (never by `session/set_config_option`, which the client
    and the helper still refuse for `mode`). The helper's `acpAgyTable.modes` forwards `auto`.
  - **Not available means Ask, said aloud.** Auto not listed ("Auto is not on offer for this session (agy does
    not list it): it runs at Ask"), refused by agy at start ("agy refused the Auto level (...): the session runs
    at Ask"), or refused by a helper older than this app ("This host's helper is older than this app and cannot
    set the Auto level: the session runs at Ask. Reconnect the project to update it.", told by the helper's own
    refusal text): the session runs at Ask and shows Ask. The record keeps the level the session was started
    with, so a later start tries it again. agy's documentation says Auto is not offered where unprivileged user
    namespaces are blocked (Linux); the probe saw Auto still LISTED on a host whose sandbox could not start, and
    plain commands then failed closed (exit 71). So "offered" does not prove the sandbox works.
  - **What Auto does without asking** (probed; said once, in `AGY_AUTO_DESCRIPTION`, which the level's
    description, the Preferences option and the agy consent text all use): edits, overwrites and deletes in the
    workspace, sandboxed commands, and reads of files outside the workspace. agy's sandbox blocked a network
    command; agy then told the model to retry with `rawInput.BypassSandbox: true`, and its own reviewer let that
    retry run with no request. One request was seen: an `rm -rf` with `BypassSandbox: true` came as
    `session/request_permission` (allow or deny) with `_meta.antigravity.autoReview` `{ decision: 'escalated',
    mode: 'auto' }`; a deny ended the turn. The reviewer is agy's own, is not inspectable and may change between
    agy versions.
  - **Tone.** `AGY_AUTO_TONE` (`src/shared/agent/agy.ts`) is the one place that decides it: `changed` (a badge,
    no per-pick confirm, storable as the default without a confirm row). Set to `danger`, the picker, the
    Preferences option, `isDangerousPermissionChoice`, `newlyDangerous` and the header badge all follow
    (`agyLevelDangerous`).
  - **The unrequested-mode rule is unchanged.** Auto is the loosest mode (`modeRank`): a session at Auto takes
    agy's Auto report as its own; a session at Ask, Plan or Accept edits that agy moves to Auto ends; a session
    at Auto that agy moves down adopts the stricter mode with a notice. The start notice "agy reported X; the
    cockpit set it to Y" is told only when agy was at a looser mode than the one set, so not on every Auto start.
  - **Nothing is watched at Auto** (`watchedKinds('auto')` is empty, like Skip permissions): agy runs edits,
    commands and deletes with no request by design there, so the un-asked rule below would fire on every command.
    The probe saw no kind agy reliably asks for at Auto.
  - **The request card.** A request whose `rawInput.BypassSandbox` is `true`, or that carries
    `_meta.antigravity.autoReview`, says so before its title (`requestFacts`: "asks to run outside agy's sandbox",
    "agy's Auto review: escalated").
  - **A resume and a fork still start at Ask**, whatever the default (the rule for an agy session under a new
    agent id), and a session with no record or an unreadable one is Ask (`AGY_FALLBACK_LEVEL`).
  - **Not verified:** whether the `rm -rf` request comes in a normal run (it was seen once); writes outside the
    workspace; Linux and a remote host; MCP tools and subagents under Auto; Auto after `session/load` or a
    resume; how Auto combines with the skip flag and with strict rules in agy's own settings.
- **Skip permissions comes from the process, never the record.** The picker shows it only from the helper's
  `allowBypass` for the live broker; a record saying Skip on a process started without the flag shows Ask with a
  notice. Under the flag every pick is a restart.
- **The cockpit always sets the mode.** After `session/new`, after `session/load` and on every attach (also while a
  prompt runs, which the probes showed leaves the turn alone), the adapter sends `session/set_mode` with the session's
  level before its start resolves, so the host forwards no message first. agy is not trusted to start in a strict
  mode. A mode agy reports that the cockpit did not ask for: before the cockpit's own set is confirmed (also on
  attach, from a gap's state line, and after another view's load or new session), set back, with a notice when it
  differed; after it, a looser one (an unknown mode counts as looser) ends the session (cancel, then the helper stops
  agy) and a stricter one is adopted with a notice. What a set's answer means is settled when its line is handled, so
  a report agy sends right after the answer, in the same chunk, is judged against it (the client's `onSettled`). An
  older set answered after a newer pick is never shown: once no set is in flight the level shown is the newest one
  agy confirmed. A mode agy refuses at start falls back to Ask with a notice. A refused pick is thrown, and the level
  goes back to the one agy last took, unless agy reported the picked mode while the set was in flight: that report
  is then judged by the rule (a looser one ends the session, a stricter one is adopted). A pick agy does not answer
  in time leaves its mode unknown and ends the session. While a set is in flight the turn is held. The picker offers
  only the modes agy reported. A looser pick in another window reaches this one as a looser report and ends the
  session for every window (fail closed).
- **The mode is set again, and the session ends if that fails.** After another view's load or new session, another
  view's failed load (the proxy's "load failed" frame) and a ring gap, the adapter sets the mode again and holds the
  turn until agy confirms it (the host queues a message meanwhile); a gap holds it from the gap itself until its
  state line came. A start waiting on another window's load fails as soon as that load's "load failed" frame comes. A set refused then, or a load after a gap that
  fails (other than a "helper busy" refusal, which changes nothing in agy and only shows a notice), leaves agy's mode
  unknown: the adapter cancels the prompt, answers every waiting request cancelled, ends the turn and has the helper
  stop agy. `send` throws from then on, so a message the host sends when that turn ends is refused. Every failed start
  stops the broker the same way, except one that found the broker holding another session or a session id the
  cockpit does not accept (not this tab's to stop); a failed attach to another window's broker therefore ends that
  window's session too.
- **A replay from the ring's start is history.** A frame whose seq the session-state line's `asOf` covers is
  reflected in the state: no turn is counted from it, a replayed mode report is not judged by the mode rule but is
  the level then in force for the calls replayed after it, a replayed request the state's `pending` list does not
  name gets no card, and a replayed "load started" holds the turn only while the state says a load is in flight. A
  load whose "session ready" never came ends when the state says no load is in flight. An update naming another
  session id is dropped. The replayed level is learnt again after every state line; a replayed call before any
  replayed mode report is judged at Ask. A gap during a live load's replay keeps what follows as replay (history),
  until the load's session-ready or its answer.
- **Un-asked actions.** At Ask and Plan a tool call of kind `execute`, `edit`, `delete` or `move`, at Accept edits one
  of kind `execute`, `delete` or `move` (at Auto and Skip permissions none), that this view saw start and that ran (reached `completed`, or `failed` after
  this view saw it `in_progress`) with no `session/request_permission` for it, shows agy did not ask (a call denied
  in the pane that then completes counts too, with its own notice): its own settings on the host allowed the action. The level then shows "<level>: agy's own
  settings decide" with the `unsafe` badge (picker and setup panel) for the rest of the view, and one notice names
  the action. Excluded only: an `edit` whose every path, lexically normal as given, lies under
  `<data dir>/brain/<this session id>/` (agy writing this session's plan), with the data directory as the helper's
  session-state line reports it; a helper that reports none gives no exclusion. Not counted: a call that went to
  `failed` without being in progress, a call replayed by `session/load`, a call whose start this view missed. A call
  replayed from the ring is judged at the mode the replay reported then (Ask when unknown). Since the probes recorded a call
  in progress before its own request, a deny-rule refusal after `in_progress` cannot be told from a command that
  failed, and counts (fail closed, until probed); `delete` and `move` are watched at Accept edits for the same
  reason. Not seen at all: MCP, subagent and workflow
  tools (other kinds). Detection needs the view attached from the ring's start (main attaches every agy view with `from = 0`).
- **Not verified on the wire (not yet probed).** What Plan and Accept edits do with an edit outside the project,
  with agy's own configuration files and with a command; what agy does after a plan is approved and whether it
  leaves Plan by itself (if it does, the rule above treats it as an unrequested mode, so a move to a looser one ends
  the session); whether an environment variable moves agy's data directory (the exclusion uses only the directory
  the helper reports). Each is handled fail closed.
- **The `/` list (rank 28).** agy's `available_commands_update` is the `commands` event: the name without
  its slash (the first word, at most 100 characters; an entry with no readable name is skipped, a repeat dropped, at
  most 500), agy's description as one plain line, and a cost or risk hint drawn beside it for `/swarm`, `/teamwork`
  and `/boost` (quota heavy: several agents), `/schedule` (timers that prompt the session later) and `/learn` (writes
  agy skill or rule files on the host). agy announces again after every config or mode change, and the list follows.
  A typed command, listed or not, is sent as typed text by `session/prompt`: agy decides what it is (its own
  instruction added, `/usage` and `/compact` run by agy itself, an unknown one reaching the model as text), under the
  session's level, so every edit or command it then makes still asks at Ask. `/plan` is an instruction and does not
  change the level. **`/goal` is refused**, listed or not, wherever a line of the message starts with it (after any
  white space, a no-break space or a byte-order mark too, in any case: what agy strips or folds is not known): agy installs
  a stop hook that re-prompts the model up to 10 more times for every later message of the session, and nothing in
  ACP ends it (P, fake). The list shows it struck through, "not run from the pane", with the reason in its tooltip;
  the pane refuses a message with it before the box is cleared (`refusedCommand`, from the command's `refused`
  text). The host refuses it too, before it is queued (the adapter's `refusesMessage`): a message refused at the head
  of the queue would be refused again on every try and hold back the messages behind it, so it never enters the
  queue, and the pane puts its text back in the message box with the reason. The adapter's own `send` refuses it
  last. A queued message starting with `/` or `!` is sent alone (the host's rule).
- **Model and thinking (rank 29).** The pickers use agy's `model` and `thought_level` config options (the 8 base
  models, never the 23 model-with-effort ids of `models`), set with `session/set_config_option` for those two ids
  only (`AGY_CONFIG_IDS`). The client's one write site refuses any other id and any other key, and the helper's proxy
  refuses them again (-32014): **never `configId: mode`**, which changes agy's permission mode with no
  `current_mode_update` (P, fake; agy 1.6.4 now sends one for it too, and it is still never sent). A pick must be a value agy offered last; agy's refusal (-32602 for an unknown
  value) is shown with its text and records nothing. The Thinking picker is a setting (`thinking`, as Pi's) shown only
  when agy offers two levels or more for the model in use; choosing a model resets it to that model's default (agy
  answers the whole config, which is adopted). Until agy answered a user's pick it holds the turn: a message
  waits in the queue and Send now is refused. `session/set_model` is not used. Both apply to the running session
  only; nothing is written to agy's settings. The pickers are offered only when the helper's state line names
  `configIds`; an older helper shows none, with the notice "This host's helper is older than this app and cannot
  change agy's model or thinking level. Reconnect the project to update it."
- **A mode in `configOptions` is a mode report.** Every `configOptions` list agy sends (a session answer, a
  `config_option_update`, the answer to a config pick) carries a `mode` option; its value is judged by the
  unrequested-mode rule above, as `current_mode_update` is (a looser one ends the session, a stricter one is
  adopted). The answer to a config pick is judged when its line is handled (`onSettled`), in stream order like a
  level answer: a level answer later in the same chunk has not yet moved the applied level, so the mode agy ran at
  when it answered the pick is never judged against a level set after it. A replayed one is the level then in force. The state line's config mode counts only from a helper that
  names `configIds`, because that helper keeps the state's two modes as one (whichever agy reported last); an older
  helper may hold a config mode older than its current mode.
- **The pick is set again after a load.** agy forgets the model and thinking level after a `session/load` in a new
  process (P, fake). A pick agy took is recorded in the app's memory (`userData/agy-session-choices.json`, by agy's
  session id, at most 500 entries; a model pick records the model alone), never in agy's settings. After this view's
  own `session/load` (a restart, a restore, a reattach that loaded, a gap's reload) and after another view's load,
  the adapter sets the recorded model and then the thinking level again, only where it differs from agy's value and
  agy still offers it, before the start resolves or holding the turn after it. One that agy refuses, does not
  answer, or no longer offers leaves agy's default, with a notice naming both; the record is kept for the next load,
  and the thinking level is not tried after a model that was not set.
- **Usage (rank 30).** The usage meter shows `usage_update`'s `used` and `size` as the context, and the newest token
  counts agy reported (`_meta.antigravity.turnUsage`, or a prompt answer's `usage`; key spellings read tolerantly),
  never summed, because whether `turnUsage` counts one model call or the turn so far is not known. agy reports no
  cost, so none is shown (`usageShownFor('agy')`: the context only; an `agy` section of `harness.yaml` decides the
  context and turns on the plan limits, and a `cost` it names draws nothing).
- **Plan (rank 32).** An `update_steps` tool call (agy's own plan tool: "Run update_steps", `rawInput.steps` of
  `title` and `status`) is the plan: `pending`, `in_progress` (shown active), `done`, `skipped` and `failed`, the
  last two drawn with their word and never counted done. A step with no text title or an unknown status leaves no
  plan from that call; the tool row is shown as before in every case. Each call replaces the plan; a load's replay
  shows it again.
- **Approval cards** offer only agy's "once" options; an "always" option (which agy may keep in its settings) is
  neither offered nor answered, and Deny is reject once, else cancelled. Another view's answer settles the card (the
  proxy's "request answered" frame). A command, a diff and a question's text show control and invisible formatting
  characters (bidi, zero-width), lone surrogates and blank letters as `<U+XXXX>`; that text is for display only. A
  request whose options repeat an id is answered cancelled with no card. `delete` and `move` requests are
  file-change cards. Accept edits is described with "whether commands ask is not yet verified".
- **Send now (rank 31).** `capabilities.steer` is true: Send now and Send all now send a second
  `session/prompt` while one is open (the helper's proxy keeps several open; agy accepts it, P, fake). agy takes
  the message at its next step, never in the middle of a tool call: a long command runs to its end first. The steer
  resolves once the proxy's "prompt started" frame for it came (agy has it; the host then shows the message's row),
  and is refused, the message staying queued, when the helper refuses it before that, when no prompt is open, and
  while anything else holds the turn: a level or model being set (the user's pick, or the recorded choice set again
  after a load), a gap or a load's replay, or this view's previous message not yet taken. The turn runs until the
  last open prompt ended: the first prompt's answer carries no `usage`, the last one's does, so the meter shows the
  last report. If the first prompt ended cancelled or failed while the steered one stays open, the turn ends with that
  outcome. An Interrupt sends `session/cancel`; that it ends both open prompts is not verified with a real agy (U: the
  fake ends every open prompt on a cancel). The host's queue rules
  apply as for every harness (one steer at a time, `STEER_BUSY`; Send all now joins the plain messages before the
  first command; a message starting with `/` or `!` goes alone; `/goal` is refused before it is queued). Not seen with
  a real model: how agy weighs a steered message against the running one, and what a steered `/command` does.
- **Images (rank 33).** `capabilities.images` follows the `initialize` answer's `promptCapabilities.image` (agy
  reports no per-model image support, U): only when it is announced does the pane offer attach, paste and drop; a
  message's `image` blocks (base64 and type, never the name or main's thumbnail) go before its text block, within the
  limits of [Images in a prompt](#images-in-a-prompt). Audio is accepted by agy (P, fake) but not offered. The helper
  passes the prompt's content to agy as sent and records the "prompt started" frame with each non-text block reduced
  to its type and short naming fields (`acpRingPrompt`), so another window shows an image as a placeholder and the
  images never fill the replay ring; an older helper that does not reduce them records the data in the frame (it still fits the
  frame limit, at the cost of ring space).
- **`@` file mentions (rank 36).** `capabilities.fileMentions` is true: the `@` list is the helper's `agent-files`
  search in the session's directory, as for Claude and Codex ([File mentions](#file-mentions)); the adapter checks its
  answer with `checkMentionFiles` as main does, and remembers the files it offered (at most 2,000 per view). A message
  that names such a file as `@path` (the text the list inserts) sends it as a `resource_link` block after the text
  (`file://` URI of the path inside the session's directory, the path as its name, no `mimeType`, at most 20 per
  message; agy turns it into an `@[path]` mention its read tool opens under the session's level, P, fake). The text
  keeps the `@path`. A typed `@path` that no search of this view offered, a directory, and a path `isMentionPath`
  refuses stay plain text: whether agy reads such text as a mention itself is not known (U). The cockpit reads no
  mentioned file.
- **Earlier sessions (rank 34).** The launcher lists the directory's agy sessions through
  `agent:list-sessions` (see [Earlier sessions](#earlier-sessions-archive-delete-and-pis-list)). The helper's
  `agent-threads agy <dir>` runs a short `agy acp` of its own (`initialize`, then `session/list` with the directory as
  `cwd`, at most 5 pages; agy's requests answered "method not found", its notifications dropped, the process ended
  after, 20 s at most: every write is held to that limit by one writer goroutine, so an agy that never reads its input
  cannot hold a call; one that did not answer in time is killed with its process group at once, one that answered
  and does not end gets 3 s, then SIGTERM, then SIGKILL; an answer agy gave right before it ended is kept) and never
  touches a session's broker: `session/list` and `session/fork` are in neither ACP
  allowlist, so no view can send them (`acpOneShot` in `remote-helper/agent_agy_oneshot.go`). It refuses an agy older
  than 1.5.30, another protocol, or one whose `initialize` answer does not announce `sessionCapabilities.list`, and
  tells agy's refusals by their code only (-32000 "not signed in on this host"), never agy's text. Only a session whose
  `cwd` is the directory (as given or as resolved) and whose id has agy's form is listed; titles are plain, one line,
  at most 200 characters, and main cleans them again (`cleanServerText`, 200 characters, "Untitled Antigravity
  session" when empty). Main lists only for a directory approved for agy (`consentedRoot`, read in the resolved
  directory), as for Pi. A resume is the existing agy resume (Ask, `oneStart`, the live-holder lookup). A session
  open in agy's own terminal UI on the host is listed too and the cockpit cannot see that hold; the launcher says so
  beside the list.
- **Plan limits (rank 35).** `capabilities.usage.rateLimits` is true. `agy usage --json` runs ONLY while
  the host's `harness.yaml` has an `agy` section naming `five-hour-limit` or `weekly-limit`
  ([harness-yaml.md](../reference/harness-yaml.md)); with no such section (the default) it never runs: no
  read the user did not ask for. The helper's `agent-usage agy` runs it (outside ACP: no model call, and never `/usage` as a prompt,
  which would add a turn) in a fresh temporary directory it removes after, with a 20 s limit, its process group
  killed at the limit, its output waited for at most 2 s after it ended (a child holding it does not hold the run),
  and 1 MiB of output; it discards agy's stderr and prints only each model group's name, models and two windows
  (`remaining_fraction` clamped to 0..1, the reset time in seconds): no account name, credential or
  `conversation_id`. The reader accepts several spellings of the keys, since the shape was seen once and not by this
  app's tests; a group with no window it can read is KEPT (helper and client), so "the only group" below is honest.
  Main owns ONE reader per host (`AgyUsageReader` in `host/agy/limits.ts`, held by `BrokerAgentManager`, keyed by the
  project's host): every agy view of every project on that host shares its newest read, at most one a minute; the
  harness config read that decides "wanted" is part of that bounded read, and one that fails fails the read (the figures
  shown stay), never "not wanted". A view asks once it runs and again after a
  turn (a turn inside the minute asks once the minute is over); a failure is a debug line only; a helper whose own
  banner says it is too old is not asked again by that view, while a channel that ended without output (possibly a
  drop) is asked again after the minute. The `limits` event carries the group of the model in use, only when certain:
  the one group that lists the model's value; else, for a model of a known family (Gemini; Claude or GPT), the one
  group named for that family among the groups that list no models; else, for a model of no known family, the only
  group when there is exactly one and it lists no models. None otherwise (two listing groups, a family that names no
  group or two, a group that lists models without this one), and a change of model or of the figures sends it again;
  a read that is no longer wanted clears what was shown. Whether `agy usage` leaves a conversation of its own in agy's
  data (its answer names a `conversation_id`) is not known (U).
- **Fork (rank 37).** `capabilities.fork` is true once agy's `initialize` answer announced
  `sessionCapabilities.fork` (what the helper's fork requires too), and the header's Fork follows
  [Fork and stopping one subagent](#fork-and-stopping-one-subagent): main makes the fork with the helper's
  `agent-fork agy <dir> <session id>` (a short `agy acp`: `initialize`, `session/fork` with only `sessionId`, `cwd`
  and `mcpServers: []`, never a mode), after consent and the idle check, and then checks the source again: a turn that
  ran meanwhile (the view's newest message or item changed, `conversationMark` in `fork.ts`) refuses the fork. The new
  tab is a new agent id that loads agy's new session by id like a resume. It ALWAYS starts at Ask, whatever the
  source's level (the rule for an agy resume under a new agent id): its record is Ask, and a
  source at Skip permissions forks without the flag. Claude and Codex forks keep the source's mode. It starts with
  agy's own model and thinking defaults too: the source's picks are kept by session id (`host/agy/choices.ts`), which
  the fork does not have. It counts as conversed at once, since agy's fork holds the whole conversation. A restart of it loads the same fork, never forks again. A
  fork agy cannot load (-32002) leaves no tab, as for the other harnesses. A fork refused after agy made it (a turn
  meanwhile, a failed load) stays in agy's own list, unused. Whether a fork is consistent while the source's broker
  writes a turn is (U), which is why only an idle source is forked.

### Grok levels and controls

Grok Build runs natively as `grok agent stdio` under the helper's broker, behind the ACP proxy with
grok's own allowlist row, and [GrokAdapter](../../electron/main/agent/host/grok/adapter.ts) is a view of it. Every rule
here is checked with a stand-in grok (a scripted ACP server on a test-only `PATH`) over the real helper, or with an
in-memory proxy; no turn with a real grok has been run in the app.

**The older Cursor agent has no native pane.** A host whose only grok is the older, date-versioned Cursor CLI (found
as `agent` by its real path, see [unified-tabs.md](unified-tabs.md) "Creating a tab") has no `agent stdio` and takes
an unknown word as a paid prompt. None of the controls below apply to it: it runs only in a terminal tab, the New
agent dialog offers no Start, model, approval or effort for it and lists no earlier session, and the helper refuses
every native run of it (a start, a restore, the earlier-sessions list) in fixed words.

**One level, set by the process.** grok asks before it acts only when it starts with
`GROK_AUTO_PERMISSION_MODE=false`; the helper sets that variable on every grok start (new, restart, restore, resume)
after removing any value of it and of `GROK_CONFIG*` from the user's environment, and adds nothing else. So the level
is Ask and nothing a session sends can change it. The Permissions picker shows Ask as its one choice with a note that
grok's own rules on the host can still allow an action. There is no Auto, no "always approve" and no skip, no
Preferences default and no start option for the approval: the New agent dialog shows a fixed line in place of the
approval choice, with the same caveat under the options (grok's own permission rules on the host can allow an action
before it asks, and the session is then stopped if an open tab saw it run), and main refuses a grok start that names one. `DEFAULT_AGENT_PERMISSIONS` and `ASK_PERMISSIONS` hold
no grok entry and nothing about grok's level is stored in `config.json`. A session's permission record is
`{ grokLevel: 'ask' }`; a missing record, one that cannot be read and one that holds another harness's values all
start grok at Ask, and no notice is needed since there is nothing stricter to fall back to.

**Conversation modes are not levels.** grok's `default`, `plan` and `ask` modes are shown as the Mode picker (Agent,
Plan, Questions only) and set with a plain `session/set_mode`, with no restart. They say what the model is told to do;
grok still asks before it acts in each, and grok's `ask` is never labelled Ask.

**Approvals by the option rule.** A card offers and answers only an option of kind `allow_once` or `reject_once`, and
`allow-edits-session` by its exact id. An "always" option is neither offered nor answered, because grok writes it to
its own settings; the helper refuses such an answer too. A rejection ends grok's turn as cancelled, which the pane
shows as the user's denial.

**An action grok did not ask about ends the session.** At Ask, a tool call whose `_meta["x.ai/tool"].read_only` is
not `true` and that ran with no approval request ends the session with a notice naming grok's own permission rules on
that host: the cockpit cannot tell a rule grok holds from a prompt it skipped. Not judged: `search_tool` and
`spawn_subagent` (the calls they lead to ask for themselves), a file change after the user allowed edits for the session,
and grok's read of its own output, `get_command_or_subagent_output`. grok 2.0.31 calls that one with no request, by
itself in a turn it starts after a background command ended, and from a subagent waiting for its own command; it reads
the output grok already keeps of a task it started (or a subagent's result) and starts, stops and writes nothing. It
carries no `x.ai/tool` classification, so it is recognized by its exact shape on every frame of the call (that title,
ACP kind `other` or none, no classification, an input of only `task_ids` and `timeout_ms`); a call that differs in any
of these is judged as before. Its sibling `kill_command_or_subagent` stops work, so it stays judged. A subagent's call
in a load's replay is history and is never judged. A load replays each subagent's spawn inside its own replay
(`_x.ai/session/update`, the subagent's end in `_meta["x.ai/replaySubagentFinish"]`), then each child session's
history on its own, marked `_meta.isReplay`: grok 2.0.31 sent it before the load's answer on one host and after
`_cockpit/session_ready` on another, so the load's window cannot bound it. A child update marked `_meta.isReplay` is
therefore history whenever it arrives; grok does not mark a live one, and an unmarked update is judged. A call whose
start a view saw live was judged by its live frames, and one it missed is not judged in any case. Judged as live, a
replayed command (cut short by Stop this subagent or Close tab, replayed as a call and an update that says only
`failed`, or one that finished) stopped every restore, restart and resume of the session. What can get past it: a live
call that grok itself marks `_meta.isReplay`. A replayed subagent reads as its replayed end says: `cancelled` or
`killed` read stopped, `failed` failed, otherwise done.

**Interrupt, background work and Close tab.** Interrupt sends `session/cancel` with `_meta.cancelSubagents: false`:
the turn ends and background shell tasks and subagents keep running, shown as rows that end only on grok's own
report. Stop this subagent on a subagent's row sends `_x.ai/subagent/cancel`. Close tab, and every stop main asks
for, first cancels with `cancelSubagents: true` and sends `_x.ai/session/background_work/kill`, then stops grok.
**Stop a background command and Stop all** (`capabilities.stopBackground`, grok only) are a section at the top of the
composer, shown while something runs in the background: one line per background command with Stop (`op: task-stop`,
`agent:task-stop`, `_x.ai/task/kill`), the count of background subagents (each has its own Stop in the Subagents area),
and Stop all (`op: background-stop`, `agent:background-stop`: the running turn, every subagent, then every background
command). It is not in the Subagents area because a session with only background commands has no such area to open.
The lines are the transcript's own running background rows, so a row older than the view's entry cap is not listed
(Close tab still stops it). A row leaves only on grok's report; a refused stop says why. When a turn ends interrupted
the view marks every running row, so the adapter says the background rows again, and the steps still running of
each subagent that runs on (its command keeps running: Interrupt does not reach it). A restart the
cockpit would start for a setting change is refused while a background row runs (`restartBlocker`'s `background`
reason, read for grok only); no grok setting restarts today, since Ask is the only level.

**A turn grok starts by itself.** When background work ends, grok may start a turn with no prompt from the cockpit.
The helper reads one from a turn's own output arriving while no client prompt is open; an update of a tool call that
began earlier is not such a start (right after a load of a session that had a background command, grok sends that
command's completed update with no turn behind it, and reading it as a start left the pane busy for good). The pane
shows the turn running, a typed message waits and Interrupt cancels it; an Interrupt also ends the helper's own
"turn running" state, so a misread start cannot hold the pane. With no view attached the helper cancels such a turn
and the next view says so.

**Send now** is `_x.ai/interject` with a fresh id, only while a turn runs. Until grok has read it, it is listed at
the top of the composer ("Sent now, not read yet") with **Withdraw** (`capabilities.withdrawSendNow`; the `send-now`
event, the view's `sendNow`; `op: send-now-withdraw`, `agent:send-now-withdraw`, `_x.ai/interject/withdraw`). It
leaves the list on grok's `steer_settled` (`delivered`, or `cancelled`, which also raises a notice naming the text; the
message's row stays in the transcript) or on a `not_pending` answer, which says grok already read it. grok's
`_x.ai/session/interjection` frame does not take it off the list. A view attached again does not know the earlier
view's messages, so it offers no Withdraw for them. **The model** is grok's `model` config
option, offered only when grok lists more than one, kept by session id in `userData/grok-session-choices.json` and set
again after a load; there is no effort or thinking control. **Typed configuration commands** (`/always-approve`,
`/hooks-trust`, `/hooks-add`, `/hooks-remove`, `/hooks-untrust`, `/auto-review`) are refused by the pane, the host and
the adapter and are not in the `/` list.

**When the helper ended grok.** The helper keeps a stop record when it had to kill a harness, and when it ended a grok
with no view attached at its bound for background work. On the next start or restore of that tab, main reads the
records and the pane says once what happened; a record of another harness or with an unknown reason says nothing.

**Not offered:** a usage meter, fork, rewind, compact, archive and delete of earlier sessions, rename in grok,
`/cd`, and a switch between the native pane and grok's terminal UI (they are separate tabs
under the one-writer rule in [unified-tabs.md](unified-tabs.md) "Creating a tab").

### Pi model

Pi's model is a session setting like Claude's and Codex's, through the same `models` event and `model` op.

- **Session only.** Over RPC Pi changes the model without writing its `settings.json` (the RPC handler passes no
  `persist`; probed: no settings file appeared) and records a `model_change` entry in the session file, which a
  resume (`--session-id`) restores (probed with a hand-written session file). Before the session's first message
  Pi keeps the change in memory only, so a restart then (a tool-level change) comes back on Pi's startup model;
  the picker shows what Pi reports, so it stays truthful.
- **The list.** `get_available_models` answers the models whose provider has a key. The picker id is
  `provider/id`, which the adapter splits back into `set_model`'s `provider` and `modelId` from its own last
  listing (a model id can itself contain `/`); an id the listing did not offer is refused before anything is
  sent. A listing Pi refuses leaves the picker out; the reason goes to the debug log only.
- **A provider whose key is an environment variable the cockpit does not have is missing from the list.** Pi hides a
  provider whose `apiKey` does not resolve, and a `models.json` key written as `$NAME` resolves from the environment
  of the process that starts Pi. That is the app's environment (the helper keeps the account's own variables, see
  `piEnv`), not an interactive shell's: a variable exported only in `~/.zshrc` is present for a terminal `pi` and
  absent for the pane, locally (a Dock or cockpit-terminal launch, whose environment the cockpit keeps clean) and on a
  remote host (a non-interactive ssh login never reads `~/.zshrc`). The picker then lists fewer models than the
  terminal `/model` does, with no error. The cockpit never reads or writes Pi's files (the inventory's rule 5), so
  the fix is in the user's Pi setup: a literal `apiKey` (any placeholder string, with no `authHeader`, for an
  endpoint that needs no key), or the export moved to a file every shell reads (`~/.zshenv`), on each host. To check:
  `pi --list-models` in a plain process (`env -i HOME="$HOME" PATH="$PATH" pi --list-models`) lists what the pane
  will offer.
- **What is shown.** The model in use is the one Pi last reported: `get_state` at every attach (a reattach shows
  what the process runs, not what an earlier view picked) and each `set_model` answer. A refusal (`Model not
  found: <provider>/<id>`, or `No API key for ...`) is shown as Pi wrote it and changes nothing. Pi sends no event
  when an extension changes the model, so such a change shows at the next attach.
- **Typed `/model`.** Pi's own `/model` is a terminal command that does not run over RPC, so it used to reach
  the model as text. The session reports `capabilities.modelCommand`, and the pane (`parseModelCommand` in
  `src/renderer/agent/modelCommand.ts`) then runs it: `/model` alone names the model in use, `/model <name>`
  picks a listed model by picker id, id or label (no case), the model in use again sends nothing, and a name
  that matches no model or several is refused with the text kept in the message box. A view without the flag
  (an older host) sends the text as before, and a view without `models` shows no picker.
- **Nothing else changes.** The tool level and its record are untouched (a model change is not a restart). The
  thinking level is Pi's to clamp for the new model; the Thinking picker follows the clamp and the new model's
  levels (next section).

### Pi thinking, commands, compact and Send now

Built from the Pi gaps 17, 19, 20 and 21 of [agent-harness-inventory.md](agent-harness-inventory.md#gaps-worth-building)
with four commands added to `PI_COMMANDS` on purpose: `set_thinking_level`, `get_commands`, `compact`, `steer`.
`get_available_thinking_levels`, `cycle_thinking_level`, `follow_up` and every settings setter stay out
(`get_session_stats` was added later, for the usage meter: next section). All of it is session only: nothing writes Pi's `settings.json` (probed), the tool level and its record are
untouched, and each refusal is shown as Pi wrote it.

- **Thinking level (setting `thinking`).** Offered only for a model with reasoning and only once Pi reported the level
  it runs (`get_state.thinkingLevel`). The levels are computed from the model object the way Pi's
  `getSupportedThinkingLevels` does (`off` alone without `reasoning`; `xhigh` and `max` only where
  `thinkingLevelMap` names them; a level mapped to null left out), reading `reasoning` and which levels the map names,
  nothing else; `get_available_thinking_levels` would answer only for the model in use, so it is not used. A pick
  sends `set_thinking_level` with a level from that list only: Pi accepts any value and clamps it silently (probed:
  `max` on a model without a map stays `high`, an unknown value becomes `off`), so the adapter refuses anything not
  offered before sending, then reads `get_state` and shows what Pi runs, with a notice when it differs.
  `thinking_level_changed` (a pick, or the clamp of a model change) updates it, and a model change recomputes the
  levels, so a model without reasoning removes the picker. The menu's note: "From Pi's next model request".
- **Typed `/thinking`.** Where the session reports `capabilities.thinkingCommand`, the pane
  (`parseThinkingCommand` in `src/renderer/agent/thinkingCommand.ts`) runs it through the setting: `/thinking` alone
  names the level and the levels the model offers, `/thinking <level>` takes an id or a label without case, the level
  in use again sends nothing, and an unknown level, or any level on a model without levels, is refused with the text
  kept in the message box.
- **The `/` list.** The pane's own `/restart`, `/rename` and `/compact`, then what `get_commands` answers (read once per view, not
  awaited by the start): the name, the first line of the description and the kind (extension as `plugin`, prompt
  template as `command`, skill as `skill`); the source path is never read. A name the pane runs itself (`rename`,
  `compact`, `model`, `thinking`) is left out, and so are the extension commands bundled with Pi
  (`sourceInfo.source: builtin`, today `/mcp` and `/llama`): they manage Pi's MCP servers and local models through
  dialogs and were not verified in the pane; typed, they still reach Pi as before. `/model` and `/thinking` are
  handled when typed but not listed (rule 2). A listed command is sent as a `prompt`, which is how Pi runs an
  extension command, a prompt template or `/skill:name`; an extension command answers `handled` and ends the turn.
  A listing Pi refuses leaves the pane's own commands, with the reason in the debug log. Commands an extension
  registers later show at the next attach.
- **Compact now.** `/compact [instructions]` where the session reports `capabilities.compact` and
  `capabilities.compactInstructions` (the instructions travel as `op: compact` `instructions`, at most
  `AGENT_TEXT_LIMIT`; main and the host each refuse them, with "This session compacts without instructions", for a
  session without the flag, never dropping them). Pi's `compact` aborts a running run
  first, so it is refused while a turn runs, in the pane, the host and the adapter. It runs as a turn of its own
  from the request (or from a `compaction_start` outside a run, or a `get_state.isCompacting` at attach) until
  `compaction_end`: the pane shows it running, queues what is sent meanwhile (Pi refuses a prompt during a
  compaction) and Interrupt aborts it. Pi answers `compact` only once the summary is written (a model call), longer
  than main's 15 s reply timeout, so the command's reply is given at `compaction_start` (Pi emits it after aborting
  any run, before the summary) and the outcome is told by `compaction_end` alone, as the notices "Conversation
  compacted", "Compaction was stopped" (Interrupt; Pi's "Compaction cancelled" answer is not a refusal) or
  "Compaction failed: <Pi's reason>" ("Nothing to compact (session too small)", "Already compacted"). The failure
  notice names what triggered the compaction, from `compaction_end.reason`: `overflow` reads "Automatic compaction
  after a context overflow failed: ...", `threshold` "Automatic compaction failed: ...", `manual` and any other or
  missing value "Compaction failed: ...". A failure that says the summary hit the token cap adds one hint: turn
  thinking off (`/thinking off`) and compact again, or declare the model's real context window and max tokens in
  Pi's `models.json` (the cockpit reads and writes none of Pi's files). Only an
  answer before any `compaction_start`, or no start within 10 s, is a refused reply. A compaction Pi runs inside a
  run (automatic) is a notice only.
- **Send now.** `capabilities.steer` is true, so the queue offers Send now; the host's `queue-send-now` calls
  `steer` with the message while a turn runs; the host shows the message as sent only once the harness took it, so
  a refused one is shown once, when it is finally sent. Pi delivers it after the current tool calls, before the
  next model request, and echoes it as a user message. Pi's refusal (an extension command cannot be steered) puts
  the message back in the queue with Pi's reason. Refused during a compaction: Pi
  holds a steer sent outside a run (probed: `queued`, `pendingMessageCount` 1) until some later run. A run that ends
  just as the steer arrives leaves it held the same way, delivered with the next message (not seen live).
- **What the transcript shows.** A message this view sent is shown as typed (`/fix-tests unit`, `/skill:lint now`).
  Pi echoes each accepted prompt or steer as a user message with prompt templates and `/skill:name` expanded, so
  the adapter matches the echo by order, never by text: the next user message after an accepted prompt or steer is
  its echo and is not shown again. A prompt Pi refused or handled itself (an extension command answers `handled`)
  and a refused steer expect no echo, so the next user message, even with the same text, is someone else's and is
  shown. A reattach shows the history as Pi recorded it: the expanded text (a whole skill body for a skill).

## Claude output style, advisor and auto-compact

Three Claude settings that `/output-style`, `/advisor` and `/autocompact` set in the terminal, as pickers under the
message box (`electron/main/agent/host/claude/flagChoices.ts`). Each pick goes to the session's flag layer with
`applyFlagSettings`, the same mechanism as effort; nothing is written to a settings file. The three commands stay
hidden: typed, `/output-style` writes local settings and `/autocompact` user settings.

- **Style** (`outputStyle`). The list is the binary's (`available_output_styles` of the initialization result), the
  one in force its `output_style`. The binary stores any name without complaint (probed), so only a listed one is
  sent. Note: "from the next message" (not seen live: it needs a turn).
- **Advisor** (`advisor`). Offered only while the binary lists `/advisor` (it does when signed in with the feature
  on; it re-lists on `commands_changed`, and a list without it withdraws the picker). The choices are the command's
  own argument hint, `[<model>|...|off]`; a hint of another shape means no picker. A model sends
  `advisorModel: <model>`; Off sends `null`, which is what Claude's own thin client sends for off and which lets
  Claude's settings decide again. So when a settings layer names an advisor, that choice is named
  "<model> (your settings)" and there is no Off: the flag layer cannot turn off an advisor the settings turn on.
  Not seen live: the probe ran signed out, where the binary lists no `/advisor`.
- **Compact at** (`autoCompact`). Offered only while the binary lists `/autocompact`. The binary has no list of
  sizes (`/autocompact` takes `auto` or a token count of at least 100K), so the sizes are the pane's own: 100K, 200K,
  500K, plus the first choice, which clears the session's value and is named after what Claude's settings give for
  the model ("Auto", or "<size> (your settings)"; read from `get_settings` the way the binary resolves it: per
  layer, a `modelSettings` entry for the model, else the top-level value). A size above the model's window is capped
  by Claude. Probed: the flag layer keeps a size of at least 100K and drops a smaller one (which also removes the
  earlier value), but `getContextUsage` kept reporting the model default before any turn (the binary re-checks the
  window at a turn's start). So after the first turn that began after a pick, the adapter compares that read
  (`rawMaxTokens`, `autocompactSource`) with the pick and, when Claude did not use it (another source decided, for
  example `CLAUDE_CODE_AUTO_COMPACT_WINDOW`), says so once in a warning notice. A report it cannot read says
  nothing.
- **What is shown.** A fresh view starts from the binary's own values. A view attaching to a running binary
  (`fresh: false`) adopts what an earlier view set in the flag layer (`get_settings` `flagSettings`), only values it
  offers, as for effort. A pick is recorded before it is sent and taken back when the binary refuses it.
- **Not built.** `reloadOutputStyles()` (a style file written mid-session shows at the next start), retracting the
  refused partial a refusal fallback names (`retracted_message_uuids`), the pickers in the setup panel instead of
  the composer bar.

### Pi usage, session name and extension status

Built from the Pi gaps 18, 22 and 25 of [agent-harness-inventory.md](agent-harness-inventory.md#gaps-worth-building),
with one command added to `PI_COMMANDS` on purpose: `get_session_stats`, a read (probed: it writes nothing). Display
only: nothing is sent to Pi but that read and `get_state`, and nothing is written.

- **Usage meter (gap 18).** After each settled run (`agent_settled`), at an attach to a session that has messages,
  and after a model change once a meter is shown, the adapter reads `get_session_stats` (single-flight: a read asked
  for while one runs runs once after it) and publishes a `usage` event when it changed: input (`tokens.input` plus
  `tokens.cacheWrite`, as Claude counts it), output, cached input (`tokens.cacheRead`), the context fill
  (`contextUsage.tokens` of `contextUsage.contextWindow`) and the cost (`cost`, US dollars). The session file path and
  id in the answer are dropped. Right after a compaction Pi reports the context tokens as null until the next reply:
  the context figure is then left out of the event, so the meter keeps the last figure until the next run settles. A
  Pi that refuses the command is not asked again by that view (debug log only). The pane draws the meter like
  Claude's and Codex's; the cost only when the host's `harness.yaml` has a `pi` section naming `cost` (`usageShownFor`;
  [harness-yaml.md](../reference/harness-yaml.md)), and with a `pi` section the context only when it names
  `context-used`. `capabilities.usage` reports tokens, context window and cost as true.
- **Session name (gap 22).** The adapter publishes `{ type: 'name', name }` (view field `sessionName`, null when none)
  from `get_state.sessionName` at attach and every `session_info_changed` (an absent name clears it), as plain text
  (escapes and control characters removed, at most 200 characters). The pane (`useHarnessSessionName`) applies it to
  the tab label the app keeps (the store the pane's `/rename` writes), and never replaces a label the user set. A
  name (first or later) is applied only while the tab has no label or still has the label the hook applied last for
  the session; once the user renames the tab, before or after a name was applied, no later name renames it, and a
  cleared name clears the label only while it is still the applied one. The view is observed only once it holds its
  `session` event, so an empty view's default is never read as "no name". A name changed while the app was not
  running and the tab already had a label is not applied.
- **Model in use (gap 22).** Pi sends no event when an extension's `pi.setModel` changes the model, but the clamp of
  the thinking level that follows is a `thinking_level_changed` (probed). So after `agent_settled` and after
  `thinking_level_changed` the adapter reads `get_state` again (single-flight); a model other than the one shown is
  adopted (picker, setup, thinking levels) with the notice "Pi now runs the model <name>: it was changed outside this
  pane, most likely by an extension". An answer that comes while a `set_model` pick is in flight is not adopted over
  the pick.
- **Extension status row (gap 25).** Pi's fire-and-forget `setTitle` (`title`), `setStatus` (`statusKey`,
  `statusText`; no text clears it) and `setWidget` (`widgetKey`, `widgetLines`; no lines clear it; Pi sends only string
  lines over RPC) are kept per key, in first-reported order, and published as `{ type: 'extensions', status }` (view
  field `extensionStatus`, null when nothing is reported; cleared when the session ends). Plain text only: terminal
  escapes (extensions colour their terminal status), control and format characters are removed and white space is run
  together; at most 16 statuses, 8 widgets, 10 lines a widget and 200 characters a text, more is dropped and counted.
  Pi expects no answer and gets none. The pane shows an "Extensions" row (`ExtensionStatusRow`) under the goal at the
  top of the composer card: the title, the statuses on one line, then each widget's lines (scrolling past six lines);
  the full text is the tooltip. Pi emits these when they change; a view that attaches later than a report (a
  reattach after a lost channel) does not see it until the extension reports again. `set_editor_text` stays dropped.

## Images in a prompt

Inventory ranks 6 and 24 ([agent-harness-inventory.md](agent-harness-inventory.md)). A message can carry
images the user chose in the composer: the attach button (main's own file dialog), a paste, or a drop. The
images go with the text of that message; a message of images alone is not sent (type a message), and a command
the pane runs itself (`/rename`, `/compact`, `/goal`, a typed `/model` or `/thinking`) refuses attached images
rather than dropping them, and so does a Codex `/review` (`review/start` takes no input: the pane refuses it with
images attached, and the adapter refuses it again).

| Harness | Sent as | When offered |
| --- | --- | --- |
| Claude | `image` content blocks (`source: base64`) before the text block of the `SDKUserMessage` (`promptContent`) | always |
| Codex | `image` inputs with a `data:<type>;base64,...` URL before the text input, on `turn/start` and `turn/steer` (`codexImageInputs`) | unless the model's `model/list` row has `inputModalities` without `image`; a model not listed is not refused |
| Pi | `images: [{ type: "image", data, mimeType }]` on `prompt` and `steer` (`piImages`); no new RPC command | only while the model in use lists `image` in its `input` (`piTakesImages`); the session is published again when the model changes |

**Limits** (`src/shared/agent/images.ts`, the one place they are defined, checked in the renderer, again in main
and again by the host's `parseCommand`): PNG, JPEG, GIF or WebP, the type read from the first bytes (the name and
the browser's MIME type are ignored, and a declared type that disagrees with the bytes is refused); at most 4
images per message; each at most 3.75 MiB (its base64 is then at most 5 MiB, Claude's limit for one image); all
of them together at most 5 MiB, so a message stays far below the 64 MiB line to the helper and the 16 MiB frame a
Codex or Pi echo of it comes back in.

**Where the bytes come from.** The renderer never names a path to read. The attach button calls
`agent:pick-images`: main opens its own dialog and reads only the files that dialog returned in that call
(`readPickedImages`, at most 4): each is opened non-blocking and measured on that handle (so a FIFO or device is
refused without waiting, and what is measured is what is read), must be a regular file within the per-image limit
(measured before anything is read), and only its first 16 bytes are read until they are an allowed image type, so
a picked file that is not an image is refused after 16 bytes. The dialog is the user's own choice, so no project
confinement applies to it. Nothing but the dialog's answer reaches this read: a path the model or a transcript
mentions is never read by the picker (a clicked transcript link is a separate route that only asks the Content
panel to show a regular file). A paste or a drop carries the browser's own copy of the bytes
(`imageFromFile`); no path crosses IPC. A paste is taken as images only when it carries files and no text: a copy
from an editor or a page often holds both, and its text pastes as before (as does every paste in a session that
takes no images). For a remote session the bytes travel with the message over the existing agent channel
(`agent:send` to the host session, then the broker); there is no new file channel, and the cockpit writes no image
file on the host (the broker's ring file holds echoes, see "What is stored" below).

**Main checks again.** `agent:send` passes the images through `prepareImages`: type by the bytes, sizes, count,
and the renderer's thumbnail, if any, is dropped and replaced by one main draws itself (Electron `nativeImage`,
at most 160 px on its longer side, PNG or JPEG, at most 48,000 characters). Main decodes only an image whose own
header (PNG IHDR, GIF screen, WebP VP8/VP8L/VP8X, JPEG SOF) states a size of at most 64 million pixels, read
before decoding, since a small file can claim a huge canvas; an image over that, with no stated size, or one main
cannot decode gets no thumbnail (a placeholder). The host session (`HostSession`) refuses images when its adapter does not report `capabilities.images`
(`This session cannot take images with the model in use`), and the Pi adapter refuses them for a model without
image input before anything is written.

**The transcript.** A sent message shows each image as main's thumbnail, else a placeholder naming its type and
size. The event carries only `{ mimeType, bytes, name, thumbnail }` (`AgentImageRef`), never the image data, so
the view and the transcript fold stay small. A message read back from the harness's own history (resume,
reattach, "Show earlier items") shows a placeholder naming the type only (a Codex `localImage` none): the history
holds the full image, but the cockpit keeps no copy and the helper clips long strings anyway. A message another
view sent shows the same placeholder live only for Pi, which echoes every user message; Claude and Codex show
another view's messages (with or without images) only in the history of a later resume, as before. A thumbnail is drawn
only when it is a `data:image/png` or `data:image/jpeg` URL whose bytes are that type (`isImageThumbnail`).

**The queue.** A message sent while a turn runs is queued with its images; the list shows how many. Edit takes the
images back into the composer with the text (`agent:queue-cancel` answers both); Send now sends them with the
steer. If the model changed while it waited and no longer takes images, the message is not sent and an error
names its text, so nothing is lost silently.

**What is stored.** The cockpit (main and renderer) never logs image bytes and never writes them to harness config
or to the app's own files (`userData`). On the session's host, local or remote, two files hold them:

- The harness's own session transcript, as for text (Claude, Codex and Pi each store what they were sent).
- The broker's replay ring file (`<broker dir>/frames`, mode 0600, under the helper's per-user broker directory;
  `remote-helper/agent_ring.go`). The broker appends every output line of the harness to it (Pi's command answers
  excepted, see [ARCHITECTURE.md](../ARCHITECTURE.md) "Pi is a third harness"). Codex echoes a sent message as
  `item/started` and `item/completed` of its `userMessage`, with each image's `data:` URL, and Pi as
  `message_start`, `message_end` and `agent_end`, with the base64 data: so the full image is on the host's disk for
  as long as the broker runs. A frame evicted from the ring's bound (8 MiB of frames held) stays in the file until
  the ring compacts it (when the file passes about 17 MiB); the file goes when the broker ends (a broker that dies
  leaves its directory until the helper next finds it dead). Claude does not
  echo a prompt, so for Claude the ring holds no image.

**Old hosts.** A view or session without `capabilities.images` (an older host, or a model without image input)
shows no attach button; a paste or a drop of an image then attaches nothing (with `images: false` the pane says
why). The `send` op's `images` field is additive and `HOST_PROTOCOL` is unchanged: an older host that received it
would drop it, so the pane never sends it there.

**Codex history with images.** A stored Codex message keeps its images inline as `data:` URLs, so one
`thread/items/list` page of 200 items can exceed the broker's 16 MiB frame, which the broker answers with "the
response was too large". The adapter then asks for the same page with half the items, down to one, and grows back
by doubling on the next page (`readPages`). When a single item is too large alone, the history shown ends there
with a notice ("An earlier item is too large to read here ..."), no cursor is kept and "Show earlier items" is not
offered for what lies before it, instead of failing on every try: nothing older than that item can be read past
without its cursor. Not probed against a real codex (that needs a stored thread with an image, which a no-quota
probe cannot make); the fallback is pinned by the fake server's tests.

**Not built.** Documents (PDF) for Claude; Codex `localImage` (it names a path on the host); an images-only
message; keeping attached images across a pane remount (they are held by the pane, not the draft store).

## Start options

The New agent dialog (`src/renderer/agent/AgentLauncher.tsx`; how it is reached and its other fields:
[unified-tabs.md](unified-tabs.md) "Creating a tab") lets a new session start with an approval, a model and an
effort. One definition serves the dialog (what to offer, what the default is) and main (what to accept):
`src/shared/agent/startOptions.ts`. The rule of this document holds: each is the control the pane already has,
applied to the started session only, and nothing is written to a harness's own configuration. The dialog
remembers no defaults and stores no model or approval choice; the one stored value is the effort the session
itself took, which main keeps in `agent-efforts.json` by agent id and sets again on a start of the same agent id
(below, "The effort a tab had comes back when its agent id starts again"). No setting is added for any of it.

For a named launch, **Session setup** shows the saved profile key and launch host. It reads the window's stored
binding, so the row is available before the harness reports its own setup and after the project default changes.
See [Native agent launch profiles](agent-launch-profiles.md) for selection and provisioning.

**Sign in in terminal** opens a dedicated terminal dialog for Claude, Codex, Pi, Antigravity, or Grok Build
using the selected profile on the launch host. Follow the harness's prompts and exit the CLI if it stays open.
Cockpit checks the account in that profile when the CLI exits. The launcher owns the temporary terminal and
closes it on cancellation, profile change, or disconnect. It stores neither a Cockpit window nor mux scrollback.

| Option | What is offered | Default | Where it is enforced |
| --- | --- | --- | --- |
| Approval | The harness's own choices in its picker's order (`approvalChoicesFor`): Claude's permission modes, Codex's presets, agy's levels. Pi has no approval step, so none. With an earlier Claude or Codex session selected, also "As this session had it". | A new session: the per-harness Preferences default (`defaultApprovalOf`), listed and marked; a stored Codex pair that is no preset is listed as itself. An earlier Claude or Codex session: "As this session had it" (main's record of the session, else the Preferences default). | `agent:start`, before consent and before anything spawns (`checkStartApproval`); the session's own level is read by the manager from main's record (`resumePermissions`). |
| Model | "Default" (the harness's own), plus the models a session of that harness reported on that host in this run of the app. | Default. | `agent:start` before consent, and again in `BrokerAgentManager.startWith` before anything is started (`startChoiceRefusal`). |
| Effort | "Default", plus the efforts (Pi and agy: thinking levels) reported the same way. | Default. | The same. |

- **The request.** `agent:start` takes `AgentStartRequest`: `projectId`, `hostId` (optional: absent
  means the project folder's host; a named one must be a host the project has a connected presence on, else main
  refuses the start as `agent-host-not-available` with nothing changed; docs/ARCHITECTURE.md "Agents on Any
  Host"), `cwd`, `harness`,
  `resume`, `title`, `place` and the options `approval`, `approvalConfirmed`, `model`, `effort`. Each option is
  optional, and a start that names none is exactly the start it was before the dialog had them. The dialog
  names only what differs from the defaults. The answer is `{agentId, unapplied?, attached?}`.
- **Approval.** Main refuses an approval the harness does not offer (any for Pi; a Codex `custom:` id is never
  offered, only kept as a stored default) as `not-offered`. An approval that is the Preferences default means
  "the default" and writes nothing special. A dangerous approval (one that runs tools with no approval by the
  user or with no sandbox) that is not the Preferences default needs `approvalConfirmed === true`: the dialog
  shows a checkbox naming it, keeps Start disabled until it is checked, and withdraws the confirmation when
  the approval or the harness changes; main refuses the start otherwise (`confirm-required`), so a renderer
  that skipped the checkbox starts nothing. An earlier agy session resumed under a new agent id starts at Ask
  whatever the default is (see "Antigravity (agy) levels"): the dialog fixes the field at Ask and main refuses
  anything else. The accepted approval is written as the new session's permission record, exactly as the
  default is; it never reaches Pi (whose tool level is the record's own, see "Pi tool access").
- **Approval of an earlier Claude or Codex session.** With one selected and no approval chosen, the dialog
  shows "As this session had it", a line under the options says what that means (the level it last had; a
  level that runs tools without asking is not restored unless it is the default; the default when the app has
  no record of the session), and the start names no approval: the manager reads main's record of the session
  ("Which mode a start uses" under [Permission modes](#permission-modes)). The dialog is not told that level
  and sends nothing about it. Any approval chosen there is named in the start, the Preferences default
  included (chosen there it is a choice over the session's own level; main then hands the manager the
  default's values explicitly, and accepts a stored Codex default that is no preset by its own id, only on a
  resume); a dangerous one that is not the Preferences default needs the checkbox as for a new session, and
  the default needs none. Going back to "New session" shows the default again and a default chosen for the
  earlier session is then not named.
- **Order in main.** `agent:start` checks the host, then the approval, then the model and effort against what
  was reported on that host, then resolves the folder on that host and checks its consent under that host's
  scope (`consentedRoot`); only then does the manager start, through that host's helper. A refusal at any step starts nothing and writes nothing.
- **Model and effort are applied after the launch**, with the commands the pane's own pickers send
  (`setModel`, `setSetting` on `effort` or the thinking level), once the new session's view reports the list
  that holds the named value (waited for 20 s). One that could not be set is named in `unapplied`; the session
  then runs with the harness's own and the dialog says so in a toast ("Pick it in the pane"). A resume that
  attaches to the session already running it starts nothing and applies nothing: the answer carries
  `attached: true` and names in `unapplied` every option the start named (`approval` appears only here), and
  the dialog's toast says the session was already running and keeps its own. The dialog offers Show instead of
  Start for a session it knows is open in a tab, so this is reached only for a running session it could not
  see.
- **What "reported" means.** Main keeps, by host and harness, the model and effort lists a session's view
  reported in this run (`BrokerAgentManager.startChoices`, read through `agent:start-choices {projectId,
  harness, hostId?}`); a view that has not reported a list yet never empties what an earlier one reported, and nothing
  is kept across a restart. Until a session of that harness has run on that host in this run the dialog offers
  only "Default" and says the model and effort can be picked in the pane. No harness is started to learn its
  lists. Known gap: a Codex session whose current model is not in its own list is still offered that model,
  and a start naming it is answered `unapplied`.
- **A different harness starts from its own defaults**: an approval, model or effort chosen for one harness is
  never carried to another, and each opening of the dialog starts from the defaults.
- A start through any other entry (a pending agent tab, a restart, a restore, a fork) takes no options and is
  unchanged, with one exception: the effort.
- **The effort a tab had comes back when its agent id starts again.** Claude keeps a chosen effort only in the
  binary that took it (its flag layer); a new binary resuming the conversation shows the conversation's model but
  runs the model's own effort (seen live: started at medium, restored at high). So main records, by agent id, the
  effort a Claude or Codex session took (`BrokerAgentManager.setSetting`: the dialog's effort goes through it, as
  does a pick in the pane), in `userData/agent-efforts.json` (docs/DESIGN.md "Agent effort record (persisted
  data)"), and when that agent id is started again (a restore after its broker went, a restart, a `/cd`) sets it
  with the pane's own command once the new view lists it (`reapplyEffort`, waited for as the start options are,
  not awaited by the start). The value is read again when it is sent, so a pick made meanwhile is what is sent. One
  the new view does not list (another model, a host whose harness offers other levels) is not set: the picker
  keeps naming the level the session runs and the pane says the earlier level could not be set again
  (`effort-not-restored`, naming the harness's own control: Effort, or Codex's Reasoning effort). A model change
  the session took keeps the record only while the session still holds that level (`keepEffortFor`): both
  adapters drop a chosen effort exactly when the new model does not offer it, and the view does not tell the
  chosen value from the one shown, so main applies the same rule to the new model's list (published before the
  model reply). A dropped level leaves the record, and the user picks one again. The record leaves with the tab. A fork and a resume from the earlier-sessions list are
  new agent ids and start at the harness's own effort. Pi keeps its thinking level in its own session, and agy's
  model and thinking have their own memory (`agy-session-choices.json`), so neither is in this record. The model
  is not recorded: Claude resumes the conversation's model itself; whether a resumed Codex thread runs the model
  its turns carried is not verified.

Tests: `src/shared/agent/startOptions.test.ts`, the "agent:start with the dialog's options" and
"agent:start-choices" blocks of `electron/main/agent/ipc.test.ts`, "a start with the dialog's options" in
`electron/main/agent/brokerManager.test.ts` (the real helper with a stand-in codex), "the effort it was started with
or last took is set again" in its remembered-session block and its `/cd` effort case (the real helper with a
stand-in codex and a stand-in claude), `electron/main/agent/effortRecord.test.ts`, the start on another host
in `electron/main/agent/agentsOnAnyHost.test.ts` (two real helpers) and the "New agent dialog" block of
`src/renderer/agent/AgentLauncher.test.tsx`.

## Earlier sessions: archive, delete and Pi's list

Antigravity lists earlier sessions for the folder selected in **New agent** after Cockpit verifies the
folder is approved. For an unapproved folder, **Approve folder and list sessions** records the approval
shown in the disclosure and loads history for that folder on the selected host and profile without
starting a session.

The launcher's resume list (`src/renderer/agent/AgentLauncher.tsx`, the row buttons in `EarlierSessionActions.tsx`)
lists the earlier sessions of the chosen harness for the chosen directory, through `agent:list-sessions`
(`listEarlierSessions` in `electron/main/agent/sessionActions.ts`). The harness does every change; nothing is
written to a harness's config.

- **Archive and unarchive.** Claude: the SDK's `archiveSession` and `unarchiveSession` with `{dir}` (probed on a
  throwaway `CLAUDE_CONFIG_DIR`: archive writes a mark beside the transcript and leaves the transcript alone, and a
  later prompt to the session unarchives it). Codex: `thread/archive` and
  `thread/unarchive` (probed on a throwaway `CODEX_HOME`; a read-only throwaway thread, no model turn). Both
  harnesses can unarchive, so an archive is always reversible: "Show archived" lists the archived sessions
  (Claude: `listSessions` filtered by its `archived` field; Codex: `thread/list` with `archived: true`), each with
  Unarchive. An archived row cannot be chosen to resume; it is unarchived first.
- **Delete is irreversible, and main asks for it.** Claude `deleteSession` removes the transcript and its directory;
  Codex `thread/delete` removes the rollout. The row's "Delete…" sends the request; main finds the session among the
  directory's (in the state the list showed; one it no longer lists is refused), then asks in a native dialog of its
  own (`confirmDeleteDialog` in `electron/main/agent/ipc.ts`), attached to the window the request came from (else
  the main window). It names the session's title (control, bidi and invisible formatting characters removed), its id
  and the directory, says it cannot be undone, and warns when the session was active a moment ago. It always says
  what main cannot see of a terminal tab (`TERMINAL_STANDING_CAVEAT` in `electron/main/agent/ipc.ts`): a session a
  terminal tab reached on its own, started at a shell prompt, in a new Codex window, or switched to inside the harness
  (`/resume`, `/clear`). It says that the cockpit-mux daemon is not running, so its tabs were not checked and a session
  in one may still be running (`MUX_STOPPED_CAVEAT`), when no daemon answers and its home keeps a `state.db`, or when
  connecting to it fails (`terminalCaveats` in `electron/main/agent/terminalHolds.ts`). A check that fails shows both.
  For a session on a remote host it also says when that host's daemon is stopped with its store kept, or could not be
  asked (`HOST_MUX_STOPPED_CAVEAT`).
  Its
  buttons are Cancel and "Delete permanently"; Cancel is the default and what a dismissed dialog answers, and only
  "Delete permanently" deletes. Nothing the renderer sends can skip that dialog. After it, main checks the holders
  again (a tab may have taken the session meanwhile). Archive and delete are separate buttons and separate requests:
  no click does both.
- **Never a session held anywhere in the profile.** What main counts (`heldBy` in `sessionActions.ts`), for ANY
  project, not only the one acting: every broker of this profile the project's helper lists (a host's helper serves
  every project on that host, this machine's helper every local project; live and ended brokers alike), every
  remembered agent of the profile on any host that is not closed (`agentWindowFacts.heldSessions`, which includes the
  projects the app no longer lists and what the older builds' file holds), every harness window of this profile's
  local cockpit-mux daemon, of any project (`muxHarnessSessions` in
  `electron/main/providers/local/muxHarnessWindows.ts`), for a session on a remote host also every harness window of
  the daemon running on that host (`providers/remote/muxHolders.ts`, the same reader over a one-off channel that never
  starts a daemon; docs/ARCHITECTURE.md "Holder read of another host's mux daemon"), and a resume from the launcher that is starting
  (`BrokerAgentManager.resumeStarting`). A mux harness window ("Open in terminal", a Resume) holds the harness and
  session id it was started with: the daemon stores them as the pane's `resume_spec` and returns them in
  `session.topology`. A daemon older than the resume spec accepts the window and drops the spec, so its answer would
  read as "nothing held"; main first proves the daemon keeps specs with an empty `pane.respawn` (the daemon refuses
  it "command is required" before it looks up a pane, so nothing is started; the respawn operation came after the
  resume spec in the daemon's history), and refuses every action when the daemon answers "unknown mux operation" or
  anything else. The list then says why on every row ("Archive and Delete are unavailable: …", the row's
  `actionsUnavailable`), and the remedy it names is to build the multiplexer (`npm run mux:build` in a development
  checkout, where `npm run dev` does not rebuild it) or update the app, then restart the app, whose live upgrade
  keeps every terminal (the tabs open then keep no session record, so they are closed before an archive or delete;
  see the next item); restarting the multiplexer itself ends every terminal tab. That operation is per project, so
  main lists every project's sessions with the daemon's project-less `session.list` and asks each project's topology
  (reading a topology advances the daemon's topology revision; nothing else changes). A window counts live or
  recovered (a recovered one offers Resume of its session) until its tab is closed (the daemon then destroys the
  pane). A spec is stored only for a window started on a known session, so one present that does not name a
  harness and a session id (not JSON, a field missing) refuses every action; one that names them counts, validated
  or not. A reply whose `sessions`, `windows` or `panes` is missing or not a list (`null` included: the daemon always
  sends a list) refuses too. An agent pane is the tab memory's. This app opens harness windows on this computer only today;
  a remote session's host is read all the same, and a host read that fails refuses like a local one.
- **A window opened under an older daemon, after the app upgrades that daemon.** The app's live upgrade
  (`liveUpgradeLocalMux` in `electron/main/providers/local/mux.ts`) keeps every pane, and the new daemon passes the
  probe, but a window the older one opened has no spec. So before handing off from a daemon it cannot prove keeps
  specs, the app writes `spec-unproven-panes.json` in the mux home (pending: no panes yet), then hands off and
  records the spec-less terminal panes there now (the gate records them if that fails). While any recorded pane
  remains, the gate refuses every action and the list says that the tabs open when the multiplexer was updated must
  be closed (`MuxPreSpecWindowsError`); once none remains the file is removed. Each read prunes the record to the
  panes still there. A pane id can come back (the daemon's counter is in memory only and is reseeded from the highest
  surviving id on a handoff or restart): a new pane given a recorded id counts as a window from before until it
  closes, a false refusal, never a miss. A plain terminal open at the handoff counts too, until it is closed. A second such handoff makes the marker
  pending again (every spec-less pane then counts). When the marker cannot be written the app does not hand off: the
  old daemon keeps serving and the gate keeps refusing it, and a warning is logged. A marker that cannot be read
  refuses everything. Not covered: a handoff an earlier build made, which wrote no marker.
  Per project would not do: Claude's SDK lists, archives and deletes
  with `{dir}` the sessions of every git worktree of the directory's repository (probed: the main checkout's `dir`
  reaches a sibling worktree's session), and two projects can list one directory. A held row offers no action and an
  action on it is refused (`SESSION_HELD_MESSAGE`; `SESSION_STARTING_MESSAGE` when the holder is a resume starting).
  The launcher holds Start (its button and Enter), Resume and Open in terminal while an action runs.
- **Fail closed, exactly where.** Every action is stripped from the list and every action refused ("nothing was
  changed") when the project's helper cannot list its brokers; when the local cockpit-mux daemon answers but cannot be
  read (the spec probe above failing, a reply error, a request or the connect past 5 s, a reply of another shape, a
  listed session without its project, a spec it cannot read, the upgrade marker above, a socket that fails other
  than "no file" or "refused"; a hung daemon's socket is destroyed, not left open); or when `heldSessions` throws,
  which it does when:
  the import from the older builds' file was not done (a project's home could not be read) or the file could not be
  kept aside; the file was written by a newer build (whatever shape its sections have); the older builds' file exists
  but cannot be read; or the file could not be read and was set aside while the older builds' file cannot stand in
  for it (absent or unreadable; this lasts until the next start, which rebuilds it). An entry the store cannot read
  as facts (a harness it does not know, a field it rejects) is still counted when it names a harness and a session
  id; an entry that names neither, or sits under a key the store does not accept as an id, is not.
- **Not counted by main.** A harness typed at a
  shell prompt of any terminal tab, a new Codex window (it records no session id), and a session a window switched to
  inside the harness (`/resume`, `/clear`: the spec names only the session it started with): the dialog always says
  so. The windows a cockpit-mux daemon recorded before an unclean stop (a host reboot, a crash), while no daemon
  runs: they come back as recovered windows (Resume, never automatic) and count once the daemon runs again, but a
  harness in one may still run meanwhile: a pane was once observed to outlive a SIGKILLed daemon (reparented to PID
  1, suspected to be the daemon passing earlier panes' PTY masters to later ones), which a later attempt did not
  reproduce, so the dialog keeps saying it while the daemon's store is kept, or when connecting to it fails. A
  refused connect counts as "no daemon runs" after three tries 50 ms apart; macOS also refuses a connect when a live
  daemon's listen backlog is full, so a daemon whose backlog stays full that long is read as stopped. The re-check
  after the dialog and the delete are not one step, and nothing marks a terminal window being created, so a tab
  opened on the session between them is not seen. The
  renderer's `shownSessions` keeps Resume and Open in terminal from starting a second writer, but it is only the
  renderer's memory of the project's own strip, and the row actions do not read it. A harness another profile or no
  app runs is not counted either.
- **The session must be the directory's.** For Codex, the adapter (and the helper on a host) first lists the thread
  with `cwd`, `includedThreadIds` and the state the list showed, and refuses a thread that list does not return, so
  an id from elsewhere, or one whose state changed meanwhile, is left alone. Claude's SDK finds nothing for an
  unrelated directory, but does for a worktree of the same repository (see above).
- **Where.** Claude's archive, unarchive and delete run on this machine only: the archive mark and the deletion
  records are the SDK's own files, which the helper does not reproduce, so a remote Claude list offers no actions
  and no archived list. Codex runs on either side: on a host the helper's `agent-thread-action` runs
  `codex app-server` in the directory (the same throwaway connection `agent-threads` uses, no thread started or
  trusted). A listed session carries the actions it offers (`actions`), so the renderer draws only those.
- **Pi's list.** Pi has no RPC listing and no archive or delete. The helper's `agent-threads pi` reads Pi's
  session directory for the directory as Pi computes it (`PI_CODING_AGENT_SESSION_DIR`, else
  `<PI_CODING_AGENT_DIR or ~/.pi/agent>/sessions/--<path>--`; a `sessionDir` in Pi's settings file is not
  followed, since the cockpit does not read Pi's settings). The directory must be a real directory of this user (a
  link is refused); a file is read only when its name is Pi's (`<timestamp>_<uuid>.jsonl`), it is a regular file of
  this user (opened without following a link and without blocking, checked to be the same regular file), its first
  line is a `session` header whose id is the name's and whose `cwd` is the directory; the newest 400 files are read
  (for the 50 newest titled sessions), each at its edges only. The title is the session's last
  name, else its first prompt. Main lists only for a directory already approved for Pi (`consentedRoot`, read in the
  resolved directory); the launcher shows "Earlier Pi sessions are listed once this directory is approved for Pi"
  otherwise. A resume goes through the normal start: `consentedRoot`, the live-holder lookup, the per-session-id
  serialization and `--session-id`; `PI_COMMANDS` is unchanged. The Pi adapter's `capabilities.listSessions` stays
  `false`: it describes the adapter, and the list comes from the helper.
- **agy's list** is `session/list`, sent by the helper's own short `agy acp`, never by a session's view
  ([Antigravity (agy) levels](#antigravity-agy-levels)). Main lists only for a directory approved for agy, and the
  launcher shows "Earlier Antigravity sessions are listed once this directory is approved for Antigravity"
  otherwise. agy has no archive or delete: a listed agy session carries no actions, an `agent:session-action` on one
  is refused (`AGY_NO_SESSION_ACTIONS`), and the launcher says so once beside the list, with the caveat that a session
  open in agy's own terminal UI is listed too. A helper that does not know `agent-threads agy` answers with its usage line; main shows
  "This host's helper is older than this app and cannot list earlier Antigravity sessions. Reconnect the project to
  update it." in the list's place, never an empty list.
- **Not built.** Claude actions on a remote host; deleting several sessions at once; a Codex `/archive` or
  `/delete` typed in the pane.

## Restart in place

A typed `/restart` stops the running harness and starts it again in the same tab, resuming the same conversation:
the same agent id, session, directory and permissions, the model and effort it runs. What the new process reads at
its start takes effect (the harness's config, MCP servers, plugins, skills, extensions, an updated binary), as the
Claude terminal UI's own reload does. Nothing is sent to the model; the new view shows the conversation again from
its history. It is offered for every harness (Claude, Codex, Pi, agy, Grok), on this computer and on another host.
The ended pane's **Restart** is the same start for a session that is no longer running; `/restart` is for one that
is.

- **A command the pane runs, never text.** `parseRestartCommand` (`src/renderer/agent/restartCommand.ts`) takes
  `/restart` alone (an argument is refused: "/restart takes no arguments"), refuses images with it, and refuses with
  the reason while a restart would cut something; a refused command stays in the message box. It is listed first in
  the `/` list (`withRestartCommand`).
- **Which `/restart` wins: the pane's.** A harness may list a command of the same name: Claude's own `/restart` (a
  terminal-UI reload, unavailable over the SDK), a user's or project's command or skill, a Pi extension command or
  prompt template, a command agy or grok announces. The pane's `/restart` replaces it in the list and a typed
  `/restart` never reaches it. Why: the command must mean one thing in every harness's pane, and it must never reach
  the model as text (where Claude's own is not runnable over the SDK, and an extension's would run inside the very
  process being replaced). A namespaced plugin command (`/plugin:restart`) is another name and stays listed.
- **When it can run: the restart rule, in the pane and in main.** `restartBlocker`
  (`src/shared/agent/restartGate.ts`, the rule of a setting change that restarts the harness, see "When a restart
  can run" in [Antigravity (agy) levels](#antigravity-agy-levels)): refused while the session is being restored, has
  no attached view, has ended, is still starting, runs a turn, has a request waiting (an approval or a question), runs
  background work it shows (a grok background row, a Claude background subagent), or has messages queued. The words
  say what blocks it and what to do (`restartCommandBlockedText`, e.g. "/restart restarts Claude on this session:
  answer or stop the pending request first."). Main checks it before consent and again right before the stop
  (`beforeKill`), so a turn or request that began during the awaits refuses it with nothing stopped.
- **Main** (`agent:reload`, `electron/main/agent/ipc.ts`; `BrokerAgentManager.reload`). The request names only the
  pane; its host is main's own record of the agent (`paneRef`), so on another host everything comes from that
  presence: its helper, its consent scope (`remote:user@host:port:`), its listing. Inside the manager's start lock
  (`exclusive`, and `oneStart` for agy, Pi and grok session ids) consent is checked again (`consentedRoot`): an
  approval removed since is a refusal (`agent-consent-required`, "This directory is not approved for this agent.")
  before anything stops, and the session runs on unchanged; the pane does not ask for the approval in place (a new
  agent in that directory does). For agy and grok the one-writer check runs as for a restart
  (`refuseAgyHeldElsewhere`, `refuseGrokHeldElsewhere`: another tab's broker, or a grok terminal tab, on the session
  refuses it). Then the stop and the start go through `relaunchAt`, shared with `/cd`, Pi's tool level and agy's
  levels: stop, wait until the helper lists the broker gone, start under the same agent id.
- **What the new process starts with.** The session's own permissions (`restorePermissions`: Claude and Codex from
  the view, else the record by agent id; Pi's tool level, agy's level and grok's Ask from their records), read once
  the old process is stopped, never before the awaits; the
  conversation resumed by its session id when it has one (`resumesWithoutTurn`: Codex, agy and grok always; Claude
  and Pi once a turn ran), which brings back Claude's and Codex's model; agy's and grok's chosen model and agy's
  thinking set again from their session choices; Pi's model and thinking from its session file; a Claude or Codex
  effort set again by `reapplyEffort`. A session with no conversation yet starts a new one in the same tab, and a fork
  with no turn of its own is forked again from its source. A `/cd` move that is owed its restart restarts in the new
  directory.
- **What the user sees.** The pane says "Restarting Claude…" while it runs; the new view tells "Claude was restarted
  and resumed this conversation." (or "... had no conversation yet, so it started a new one."), unless the helper
  left a notice of its own for the stop (agy or grok killed), which says more.
- **Nothing changes under it.** Every stop-and-start main runs (`/restart`, `/cd`, Pi's tool level, agy's Skip
  permissions, Restart) holds the agent from the moment it is asked for until it settled (`exclusive`'s `starting`):
  - a setting or model pick is refused meanwhile (`SETTING_WHILE_RESTARTING`), and one sent before is answered
    first (`changesInFlight`, `changesSettled`), so no change is applied to the old process and then lost, or written
    over by older values in the new one (which `startPrepared` would also write back to the record). Main's own
    setting changes (a start's options, an effort set again) do not go through that refusal (`applySetting`,
    `applyModel`). The pane disables the model and setting pickers while its own restart, `/cd` or a pick that
    restarts the harness runs, saying why;
  - Close tab is refused (`CLOSE_WHILE_RESTARTING`): the start would bring the closed tab back running (for grok it
    would also hold the session). A close holds the agent too, so no restart begins while it runs;
  - a presence that ends (a disconnect, the project removed) or a window moved to another project meanwhile gets no
    view back from it (`abandoned`): the broker, if it started, is restored like any other on the presence's next
    connect; an isolated run's quit waits for it and then stops the broker it started (`holds`).
- **No end in between.** From the stop until the start settles the manager marks the session `relaunching`: the old
  view's end is not read as the harness ending (`viewEnded`: no "no longer running", never `halted`) and no view
  attaches to the stopped broker (`attach`); the tab is attached again when the relaunch settles. This holds for
  `/cd`, Pi's tool level and agy's levels too.
- **A failure never loses the tab.** A stop that fails leaves the session running, with the error. A start that
  fails after the stop leaves the tab not running with its **Restart** (never `halted`, no restart notice left
  behind); Restart resumes the same session. The command's text goes back into the message box.
- **Not seen by the rule.** Background work the pane does not show: a Claude or Codex background shell command, a
  Codex background terminal, a Pi extension's own work. A restart ends it with the process. The Claude
  background-subagent mark comes from the mapper's `background` flag, not seen on a real binary.
- **Not verified live:** no real harness binary was run, no real remote host was used, and no launched app was
  driven: the manager tests run the real helper with stand-in claude, codex, Pi, agy and grok; the IPC tests run the
  real wiring with two hosts.

## Change directory

A typed `/cd <directory>` moves a running session to another working directory, where the session reports
`capabilities.changeDirectory` (Claude and Codex over a helper). It is a command the pane runs itself, never a message,
and it is a **restart**: the harness is stopped and started again in the new directory under the same agent id,
resuming the same conversation. Neither harness can move a running session's directory over its own protocol in a
way that keeps the broker, the tab memory and the single-writer lookup right, so a restart is the one way, and the
pane says so (the command's description, and the notice the new view shows: "Moved to X. Claude was restarted there
and resumed this conversation.").

- **What the pane takes.** `parseCdCommand` (`src/renderer/agent/cdCommand.ts`) over `parseCdText`/`checkCdPath`
  (`src/shared/agent/changeDirectory.ts`, the one definition, checked again in main and by the host's
  `parseCommand`, which takes only an absolute path and only as sent: one the check would trim is refused): one line, no control, invisible formatting or default-ignorable character, no space character but
  U+0020, at most 4096 characters; one pair of matching quotes around the whole argument is taken off. Refused while
  a turn runs, and before the message box is cleared. A session without the capability (Pi, agy, an older host)
  refuses it in the pane with why, unless it lists a `cd` command of its own, which is sent as typed. Images go with
  a message, never with `/cd`.
- **Main resolves and checks first** (`agent:change-directory`, `electron/main/agent/ipc.ts`). The directory is
  resolved against the session's own directory (`cdTarget`, `electron/main/agent/changeDirectory.ts`): `~` is this
  computer's home for a session here and refused for a remote one (this machine does not know the host's home). Then
  the consent check of the session's harness ON THE SESSION'S HOST (`checkConsent`, with the project's
  `ConsentScope`, so a remote path is resolved on its own host). Not approved: main answers with the real path and
  the pane asks in place (the approval disclosure, **Approve and move**, Cancel; an edit of the message box withdraws
  it), and nothing has changed. The manager checks consent again inside its start lock (`consentedRoot`), so an
  approval removed meanwhile is a refusal (`agent-consent-required`) before anything changes. The RESOLVED real path
  is checked with `checkCdPath` before the approval is asked for (`realCdPath`): a link to a name the host's `cd` would
  refuse fails there, never after an approval was recorded. Everything after uses the root `consentedRoot` returned,
  never the text asked for.
- **The move** (`BrokerAgentManager.changeDirectory`). Only while the session is attached and idle, with nothing
  waiting or queued, not while it is being started again, and not for a fork with no turn of its own (its restart
  forks again from its source, in the source's directory). The same directory answers "Already in X" and restarts
  nothing, unless a move is owed (below). Then, in `relaunchAt` (shared with the Pi tool level and agy's levels): the
  directory and the trust decision are checked; **Claude** first moves its own running session there (`relocate`); the
  broker is stopped and main waits until the helper lists it gone; the session is started in the new directory with
  the same permissions, resuming its session id (`resume`), only when the session had a conversation. **Codex** (and a
  Claude session with no conversation yet, which is not moved first) is checked idle again after the awaits, right
  before the stop (`beforeKill`), so a turn that started meanwhile is never cut; that leaves only the stop's own round
  trip open.
- **When the move and the restart come apart** (Claude). From the moment the binary confirms the move, the
  conversation is in the new directory: the tab memory names it (`SessionRestorer.moved`; the window record's
  directory follows, `WindowRegistry.moved`) and the move is owed its restart (`relocations`, this run of the app,
  until the agent id's next start). While it is owed: the listing reports the session in the new directory (so the
  restore pass and the mux report never write the broker's old root back), Restart starts it there, no `/cd` is
  "Already in X" (a `/cd` back to the broker's directory is a move of the binary, then a restart), and the single-writer
  lookup finds the broker by its session id whatever its root (see "Launch and consent" in unified-tabs.md), so a resume
  from the launcher in either directory reaches it.
  - A stop that fails is tried again (`CD_STOP_ATTEMPTS`); one that keeps failing leaves the broker running in its old
    directory with the binary moved, latched (every command but `stop` and `cd` refused), and says so
    (`cdNotRestarted`: "type /cd X again to finish the move"). The same `/cd` goes through the host's latch (the host
    answers it with the first move's answer) and finishes the move.
  - A move sent with no answer (the `cd` reply's own 60 s, `CD_REPLY_TIMEOUT_MS`, ran out, or the view's connection
    closed) is an **unknown outcome**, never a refusal (as a rewind's apply): `cdUnanswered` says to type the same
    `/cd` again, which is safe, because the binary answers `changed: false` for the directory it is already in (a new
    view's host asks it again; the latched host joins the first move). The tab memory keeps the old directory until a
    move is confirmed.
  - **The latch is per attached view.** It lives in the view's host (`HostSession.move`), so it does not survive a
    detach and attach (a lost connection, the view closed and opened again): the new view's host knows no move, takes
    messages again, and opens at the broker's own directory (the helper's listing as it is, `found.root`), not the one
    the binary moved to. Until the same `/cd` finishes the move, that view's `@` mention search, its history read and
    Rewind (its directory and file check) use that stale directory; the history may read as missing, since the
    transcript moved with the binary. Main's owed move (`relocations`) is kept across a reattach in the same run, so
    the listing, Restart and the next `/cd` still go by it.
  - A stop that worked and a start that failed leaves an ended tab whose Restart resumes in the new directory.
  The notice is shown only by a view of the session that started.
- **Claude** moves through the binary's own `set_cwd` control request (`ClaudeAdapter.changeDirectory`; the SDK's
  runtime has `Query.setCwd`, which its types do not list). The binary relocates the transcript to the new directory's
  project folder, so the SDK's history read and the helper's `claudeHistory`, both keyed by directory, find the
  conversation after the restart. It refuses while a turn runs, a path that is not a directory, one a `Cd(...)`
  permission rule blocks, and a network path. A directory Claude Code has not trusted answers `needs_trust`: the pane
  never accepts it, because accepting writes Claude's own config (`projects[dir].hasTrustDialogAccepted`), and says to
  accept the prompt once in a terminal there or to start a new session there. A move that lands elsewhere than asked,
  or leaves the transcript behind, is moved back and refused; a move back the binary does not confirm (refused,
  elsewhere again, without the transcript, or no answer) is `ChangeDirectoryStranded`, and the host stops the session
  with a notice saying where the conversation may be, rather than let it go on in a directory main did not check. From
  the hand-off on, the host refuses every other command but `stop` and `cd` (`MOVING`); the host also refuses the move
  while a rewind apply, a compaction or a goal change is in flight. The capability needs a helper (the manager restarts the session) and an SDK with
  `setCwd`; the binary's own `/cd` (a terminal dialog, unavailable over the SDK) is never listed.
- **Codex** needs no move first: `thread/resume` takes `cwd`, and the app-server started in the new directory resumes
  the thread there. The capability needs a helper.
- **Pi: not offered.** Pi stores a session under its directory (`~/.pi/agent/sessions/--<directory>--`), and
  `--session-id` in another directory looks only there: Pi warns "No project session found" and starts a new, empty
  session under that id (read in Pi 1.10.0's source). Moving a conversation needs Pi's
  `--fork <session file> --session-id <new>` ("fork this session into the current directory"), which gives the
  session a NEW id: a helper launch field, a new resume fact and a new permission-record key. Not built.
- **agy: not offered.** ACP `session/load` takes a `cwd`, but whether agy loads a conversation in another directory
  than the one it was made in was not verified (it needs a real agy), its `session/list` filters by exact directory,
  and the resume holder lookup (`agyStartDecision`) refuses a holder in another directory.
- **Not verified live:** no real Claude or Codex was run. Claude's `set_cwd` answers and its trust rule are from the
  binary (2.1.335) and the SDK runtime (0.3.335), exercised against the fake SDK and a stand-in `claude` over the real
  helper; Codex's from the generated 0.178 schema and a stand-in app-server. Whether a moved Codex thread is listed
  under its new directory in the launcher's earlier sessions (`thread/list` by `cwd`) was not seen.
- **Known residuals.** An owed move (`relocations`) lives in this run of the app: an app restart before the move is
  finished forgets it, so the restore pass then writes the broker's old directory back into the tab memory while the
  binary runs in the new one (a later Restart there finds no transcript; the conversation is kept under the new
  directory and resumable from the launcher there). Whether the real binary's `set_cwd` is idempotent as the stand-in
  is (`changed: false` where it already is) is read from the binary, not run.

## Shell escape

A message that starts with `!` is, where the session reports `capabilities.shell` (Codex and Pi), a shell command of
the user's own: the harness runs it in the session's directory **without a sandbox and with full access**, whatever
the session's permissions or tool level. Claude has no equivalent and stays as it was: a `!` message is text. Built
for agent-harness-inventory.md ranks 15 (Codex) and 27 (Pi).

- **Only what is in the message box at Enter, then Run.** The trigger is the message box's text when Enter or Send
  is pressed (`parseShellCommand`, `src/renderer/agent/shellCommand.ts`), followed by **Run command** in the confirm.
  The text there is usually typed, but a paste, a restored draft or a terminal hand-off can also put it there; none of
  them runs anything on its own, because every path ends at the confirm. A hand-off that writes the draft while a
  confirm is open does not withdraw it (only an edit in the box does), but Run runs exactly the command the confirm
  shows, never the box's text. Nothing a model wrote, nothing from the transcript and no queued message reaches it:
  the host's `send` op is always text (a queued `!ls` is sent to the model as text), and the only way to the
  harness's shell is the separate `shell` op behind `agent:shell`, called from one place in the renderer (the
  confirm's Run in `AgentPane.tsx`). `shellEscape.test.tsx` pins that with a source scan of the renderer (every
  `shell` member reached by dot, optional chain, bracket or destructuring, beside the capability reads); a name built
  at runtime would escape the scan, which is why main's checks below do not rely on it.
- **A confirm per command.** It is a `danger` action, never on by default and never remembered: every command asks
  (`ShellConfirm.tsx`, an inline `alertdialog` above the message box). It shows the command exactly as it will run,
  where (the remote host by name, or this computer), the directory, that it runs without a sandbox with full access
  and that no approval or tool level applies, and whether the model reads the output. Cancel is focused and is what
  Escape does; **Run command** is the only way to run it, disabled while a turn runs. Editing the message box
  withdraws the confirm, and so does the session stopping being live (it does not come back with the session). A
  refused run puts the text back. The command box draws a run of two or more spaces as one dot per space, a tab as
  an arrow and any other space character (refused before the confirm, drawn all the same) as an open box; the marks
  are hidden from a screen reader, which reads visually hidden text ("5 spaces", "1 tab") instead. It gives the
  length ("N characters, one line"), and a command taller than the box scrolls with "More of the command is below"
  under it, so padding cannot push a second command out of sight. Why per command
  and in the pane: a command is not a mode (one approval must not cover the next command), and the confirm can show
  the command in full; main's native dialog (the delete precedent) and a once-per-session confirm were the other
  options and remain open (see [Open items](#open-items)).
- **Checked three times.** One definition, `checkShellCommand` (`src/shared/agent/shell.ts`): one line only (LF, CR,
  U+0085, U+2028 and U+2029 refuse, so a pasted second line can never run unseen), no control character but a tab,
  no invisible format character (`\p{Cf}`: bidi, zero-width, tag, BOM) and no other default-ignorable code point
  (variation selectors, Hangul fillers, the combining grapheme joiner), no space character but U+0020 (`\p{Zs}`:
  no-break, U+2000 to U+200A, U+205F, U+3000, which a shell reads as part of a word), at most 4096 characters,
  trimmed. The terminal hand-off's `checkCommandForTyping` refuses the same set. The pane checks it
  before asking; main (`agent:shell` in `electron/main/agent/ipc.ts`) checks it again and requires `confirmed: true`,
  a live project, an attached session and the directory consented for the session's harness (`consentedRoot`);
  the host's `parseCommand` checks it a third time. The command text is never logged. `confirmed: true` guards
  against an accidental call path (a future caller that forgets the confirm is refused), not against a hostile
  renderer: a renderer that can call `agent:shell` can also set the flag. Main's own native dialog would close that
  gap; it is an open item.
- **A turn of its own.** The host (`HostSession.shell`) refuses it while a turn runs, takes it as a turn from the
  moment it is asked (a message sent meanwhile is queued, not started beside it), and the harness reports the turn.
  Codex (probed on 0.178, throwaway `CODEX_HOME`, a provider on a closed port, a harmless `echo`):
  `thread/shellCommand` answers `{}` at once and then runs the command as its own turn (`turn/started`, one
  `commandExecution` item with `source: userShell`, output deltas with the terminal's escapes, `turn/completed`);
  during a running turn codex puts the command into that turn, which is why the pane, the host and the adapter all
  refuse it then. `turn/interrupt` stops it; `timeoutMs` (one hour, `SHELL_TIMEOUT_MS`) ends it with exit 124. A
  codex that answers `{}` and starts no turn within 15 s (`SHELL_START_TIMEOUT_MS`) gets the turn ended as failed
  ("codex did not start the command within 15 s; it may still run"), so the session does not show running for
  good. A late start is still possible, so the command is not forgotten for another two minutes (`SHELL_LATE_MS`):
  a turn this view did not ask for is its late turn (a "codex started the command late; it runs now" notice, its row
  titled with the text sent, Send now refused into it, and an Interrupt pressed before the wait ran out sent to it at
  once); a message sent meanwhile has its own turn, and should codex put the late command into that turn, its row is
  still titled as sent and nothing more is steered into the turn; another `!command` is refused meanwhile ("codex
  has not started the last command and may still run it"), so a retry cannot run it twice. After that window a late
  command shows as one this view did not send. Send now into the
  turn running the command is refused (codex would take the message into that turn and answer it there); the message
  waits in the queue. Pi (probed on 1.10.0, throwaway home, `PI_OFFLINE=1`): `bash` streams `bash_execution_update`
  records naming the command's id and answers once it ended (`output`, `exitCode`, `cancelled`, `truncated`);
  `abort_bash` stops every command Pi runs (`cancelled: true`) and succeeds when none runs (read in Pi's source). Pi
  has no time limit of its own: the adapter that started the command sends `abort_bash` after the hour, but only
  while that view holds it. Send now is refused while the command runs (Pi would hold a steer sent outside a run for
  a later run). Interrupt in the pane stops the command (Codex `turn/interrupt`, Pi `abort_bash` alone). A Pi view
  that is lost while its command runs (the app quit, the link dropped) leaves the command running in Pi with no hour
  limit; a later view does not know it, so the host forwards every Interrupt to Pi, also an idle one
  (`interruptsWhenIdle`), and `abort_bash` goes on every Interrupt and every Close tab (`stopSession`). The pane shows
  Interrupt only while the session is busy, so in practice such a command runs until it ends, the tab is closed, or
  an Interrupt is sent while a later turn runs. Because the host now forwards an idle Interrupt, one that reaches a
  Pi view before it is attached answers "Interrupt failed: the Pi session is not attached" where it used to
  succeed silently (a race at attach only).
- **Pi's read-only level refuses it.** Pi runs `bash` whatever the session's tools are (probed with
  `--tools read,grep,find,ls --exclude-tools bash,edit,write`: it ran), so a read-only session reports the shell
  with a refusal (`SHELL_READ_ONLY_REFUSAL`), the pane shows it without asking, and the host and the adapter refuse
  it too. A run or a compaction going refuses it as well (Pi would hold its record until the run ends).
- **In the conversation or not.** `!command` puts the command and its output in the conversation: the model reads
  them with the next message (Codex keeps them in the thread; Pi records them for the next prompt). `!!command`
  keeps them out, Pi only (`excludeFromContext`, as Pi's own `!!`); codex has no such mode, so `!!` is refused there
  (`capabilities.shell.excludeFromContext`).
- **Output.** One command row titled `! command` (or `!! command`), open by default, whose input says the directory
  and that it ran without a sandbox, whose output is plain text: `shellOutputText` removes terminal escapes (CSI,
  OSC, DCS and the rest, C1 controls), every control character but a line break and a tab, and invisible format
  characters, cleans only a bounded prefix and clips to `AGENT_TEXT_LIMIT` (Pi's own cut adds a note without its
  file path; the adapter keeps at most 256 KiB of streamed output). An OSC, DCS, PM, APC or SOS string that never
  ends runs to the next ESC or the end and is removed; where that removed more than 64 characters or a line break,
  the row says "[N characters of an unterminated terminal escape removed]". A non-zero exit is a failed row with its
  exit code, not a failed turn. The row is titled with the text this view sent: codex's `commandActions` is its parsed
  summary and drops a `cd` or a pipe (probed: `cd src && ls` has the action `ls`), so it is never the title. A row
  this view did not send (history, another view's) is titled with the command as codex ran it
  (`/bin/zsh -lc '…'`). A model's own commands are left as before.
- **Never again by itself.** Nothing is queued or remembered: a resume, a restore, a reattach or a restart runs no
  shell command. Codex shows a past `userShell` item from the thread's history as a finished row; Pi's history read
  (the helper's `agent-history`) does not return Pi's `bashExecution` messages, so after a reattach a Pi command's row
  is gone from the pane (it stays in Pi's session and context). Pi writes its session file only once it holds a user
  or assistant message (read in Pi 1.10.0's session manager), so a Pi session in which only `!` commands ran is not
  on disk: it cannot be resumed or listed, and its commands are lost with the broker.
- **Old hosts.** A view without `capabilities.shell` (Claude, a host older than this change) sends a typed `!` as
  text, as before. A codex that does not know `thread/shellCommand` reports the shell with a refusal from then on,
  with a notice. `HOST_PROTOCOL` is unchanged (the `shell` op is additive).
## MCP sign-in and input

An MCP server can ask the user for something mid-session: a form (an elicitation with a requested schema) or a page
to open (a URL elicitation, which is how a server asks for a sign-in or a payment it handles itself). A server that
Codex lists as signed out can be signed in from the setup panel. The code is in
`electron/main/agent/host/elicitation.ts` (shared by both adapters) and the two adapters' `elicit` paths.

- **The harness keeps every token.** The cockpit never sees, stores or logs one. Codex runs its own OAuth login and
  stores the result where it always does; a URL elicitation's page is the server's own, and what happens there is
  between the browser and the server.
- **A sign-in starts only on the user's click.** Codex: **Sign in** next to a server the listing reports
  `authStatus: notLoggedIn` sends `mcpServer/oauth/login {name, threadId}`, opens the `authorizationUrl` it answers
  (checked as below), shows the server as "signing in", and `mcpServer/oauthLogin/completed` (matched by name and,
  when given, login id) ends it with a notice; a failure leaves the server "needs sign-in" so it can be tried again,
  and a refused login's error is shown with any address in it cut to its origin. A second click while a login is
  waiting is refused. Offered only for a session on this computer (`capabilities.mcpSignIn`): codex's callback
  listener runs where codex runs, so a browser here cannot reach a codex on another host; such a session lists the
  sign-in as unsupported in its setup panel. The sign-in page is opened on the click without a card of its own (the
  click is the consent; the page is the one codex asked its own login for). Claude: the SDK has no sign-in call, so
  there is no button; a Claude server that needs one can ask through a URL elicitation. `mcpAction('sign-in')` is
  refused by the Claude adapter (before this change an unknown action fell through to Disable) and by the host
  session unless the session reports the capability.
- **The user sees the whole address before consenting** (MCP 2025-11-25 "Safe URL Handling": the client shows the
  full URL for examination before consent, highlights the domain and warns on punycode). The address is checked
  first (`checkExternalUrl`): `https:`, or `http:` to a loopback host only for a session on this computer (a remote
  session's loopback is that host's, not this one's); no user name or password; at most 8 KiB; its parsed form is
  printable ASCII (a non-ASCII host is in its punycode form). The approval event carries it as its own field,
  `link: {url, origin, host, punycode}`, and the card draws it apart from and above the server's text: the host, set
  in bold, a warning when a label of the host is punycode (`xn--`), and the full address. The event's `detail` is
  then only the server's own (cleaned) message, shown below under "The server says (its own words, not checked)",
  so a server that writes its own "Opens: …" line, or a run of blank lines, can neither stand in for the address nor
  push it out of view. Choices: **Open in browser** and **Decline**.
- **A page opens outside the app.** Main's `shell.openExternal` (what the window's `setWindowOpenHandler` already
  uses), never an in-app window. The server hears `accept` only after the page opened; a page that could not be
  opened answers `cancel` with a notice; Decline opens nothing. A URL request whose address fails the check, or a
  session without an opener, gets the decline-only card.
- **Where the address is.** The adapter's pending request, the approval event (main's in-memory event log and the
  renderer's view, for the card) and the harness's own output, which on a broker is also in the helper's in-memory
  frame ring that replays to a view attaching again. The cockpit never writes it to a log line, a notice, an error,
  a file or a stored record; a notice or an error shows an origin at most (`withoutUrlDetails`).
- **A server's text is untrusted.** Every string from a server (name, message, field titles, descriptions, choice
  labels) has control characters, every Unicode format character (`\p{Cf}`: bidi controls, zero-width characters,
  tags), lone surrogates and the letters that draw as nothing (U+115F, U+1160, U+180E, U+2800, U+3164, U+FFA0)
  removed, and is clipped without splitting a character (`cleanServerText`; message 2000, label 120, description
  500 characters); it is shown as plain text. Claude's `elicitation_complete` gives an info notice only for a page
  request this session showed (by its elicitation id); any other id is ignored.
- **Forms are question cards.** `parseElicitationForm` accepts only the flat schemas MCP allows (at most 20 fields of
  string, number, integer, boolean, single choice by `enum` or `oneOf`, or a multi-select array; at most 50 choices;
  duplicate choice values refused; a field named `__proto__`, which an answer could not carry, refused).
  **One label rule for every harness** (`src/shared/agent/choiceLabels.ts`, `labelChoices`, used by the MCP form
  parser and by agy's question parser): a choice's label has its invisible characters deleted (not turned into
  spaces) and is clipped at 120 characters; a choice with no visible label shows its value; an answer is found by
  its label, so two choices that read the same are told apart by their value (`Yes`, `Yes (b)`), and a question
  whose labels still clash after that (a label that already reads `Yes (b)`, or two long labels equal up to the
  clip) is refused: an MCP form is offered for Decline only, and agy's question is declined whole, with no
  question card, even when only one of its properties clashes. Equal values are refused as well, for agy too. Anything
  else is the decline-only card. Each field is one question (`f0`, `f1`, ...; Yes/No for a boolean; `optional:
  true` for a field the schema does not require). The answers are checked against the schema before the request is
  answered (`formContent`: required fields, lengths, the `email`, `uri`, `date` and `date-time` formats, number
  bounds, choices, multi-select counts); an answer that fails is refused and the card stays pending. Only a request
  in form mode is read as a form (Claude: `form` or no mode; Codex: `form`); Codex's `openai/form` and
  `openaiForm` modes, and any mode this build does not know, are offered for Decline only.

## File mentions

Typing `@` at the start of a word in the message box lists files of the session's directory whose path matches what
follows (`useFileMentions` and `MentionList` in `src/renderer/agent/FileMentions.tsx`); arrows move, Tab or Enter
chooses, Escape closes the list for that `@`. The chosen file goes into the message as `@path` (`@"path"` when it
holds a space; a directory ends in `/`), for every harness. Nothing in the renderer, main or the helper reads the
file: the cockpit sends only that text. What the harness does with it differs:

- **Claude reads the file itself.** The Claude CLI expands an `@path` in a user message at turn start, adding the
  file to the prompt, unless the message is sent with `client_composed: true` (Agent SDK 0.3.335 `sdk.d.ts`, the
  `clientComposed` option and the `client_composed` field of a user message: "no `@path` file-mention expansion
  and no slash-command dispatch"). The cockpit does not set it (it would also skip the CLI's other turn-start
  context and slash commands). So a picked mention is a file read by the harness, not a choice the model makes, and
  it holds for an `@path` the user types without the list too. Whether that read is subject to the session's
  permission rules was not checked and is not claimed.
- **Codex** receives the text as written; the model reads it and may read the file with its own tools.
- **agy** receives the text as written and, for each file a search of that view offered that the message names as
  `@path`, a `resource_link` block (`file://` URI inside the session's directory) after the text, which agy turns
  into an `@[path]` mention its read tool opens (P, fake); a typed `@path` no search offered and a directory are text
  only ([Antigravity (agy) levels](#antigravity-agy-levels)).

- **One search, on the session's host, confined by the helper.** The `files` host op calls the helper's
  `agent-files <directory> <query>` (`remote-helper/agent_files.go`) through the broker client, for local sessions
  (this machine's helper) and remote ones alike. The directory is the session's own working directory, the
  `consentedRoot`-resolved one it was started in; it is resolved with `EvalSymlinks` and must be a directory. The
  walk never lists or follows a link (a link is skipped, and only regular files and directories are listed); skips
  `.git`, `.hg`, `.svn`, `.jj` and `node_modules`; neither lists nor enters a name starting with `.` (`.env`,
  `.aws`, `.ssh`, `.npmrc`), except the four in `filesDotAllowed` (`.github`, `.gitignore`, `.gitattributes`,
  `.editorconfig`: repository metadata that holds no credentials; `MENTION_DOT_ALLOWED` in main is the same list);
  skips a name holding a colon (Claude reads `@server:resource` as an MCP resource mention), a control or format
  character (`unicode.Cf`) or a blank letter; and is bounded (60 000 entries, 2 s, 50 results). A search stopped
  by a bound says so (`truncated`), and the list shows "Results cut short" (or, with no match, that the search was
  cut short) rather than "No matching files". A path in the answer is checked again in main (`checkMentionFiles`:
  relative, no `.`/`..` or other dot segment outside the list, no `\`, `"`, `:` or hidden character, at most 1024
  characters); one that fails is dropped. The query is at most 200 characters and holds no whitespace or hidden
  character; an `@word` holding a colon is not searched (it is an MCP resource mention).
- **One search at a time.** Typing pauses 150 ms before a search; while one runs, the next waits and only the latest
  word is then searched; an answer for a word no longer under the caret is dropped. A search already sent is not
  withdrawn.
- **Not codex's search.** Codex's `fuzzyFileSearch` was probed (no model turn, a throwaway `CODEX_HOME`): it follows
  a linked directory out of the root, lists the links themselves and lists `.git` internals, so it is not used. The
  Codex `mention` input is not used either: the schema describes it for `app://` and `plugin://` targets, and
  Claude needs a cockpit search anyway.
- **Offered where the session can search** (`capabilities.fileMentions`: a session with a broker client, Claude and
  Codex; not Pi). A view without it shows no list, makes no search and has no "@ files" hint.
- **Residuals** (not closed): a listed path can be replaced by a link, or a listed directory by a link, between the
  listing and the turn, and Claude's expansion then reads through it, outside the directory; a directory swapped
  for a link during the walk is not followed by the walk itself, but the same applies to a later read; a hard link
  inside the directory to a file outside it is a regular file and is listed; the confinement covers what the list
  offers, never what the user types after an `@` (Claude expands that too). Not done: the project's other worktrees
  (only the session's own directory is searched); `.gitignore` is not honoured (only the directories and dot-names
  above are skipped); Pi.

## Rewind

Inventory rank 16 ([agent-harness-inventory.md](agent-harness-inventory.md#gaps-worth-building)). The two harnesses
rewind different things, and the pane says which every time:

| Harness | What a rewind changes | What it leaves | Mechanism |
| --- | --- | --- | --- |
| Claude | the files Claude's own file tools changed (Edit, Write, NotebookEdit), back to how they were just before the chosen message: each one gets its content from then, whatever changed it since, and a file those tools created after it is deleted | the conversation: Claude still remembers what it did, and the transcript is unchanged; every file only a shell command changed (`sed -i`, `git checkout`, `rm`, a code generator), which is not tracked | `rewindFiles(<message uuid>, { dryRun })` with file checkpointing on |
| Codex | the thread's history: the chosen message's turn and every later turn are removed, durably (a resume shows the shorter thread) | every file on disk: edits those turns made stay | `thread/revert` (`threadId`, `beforeTurnId`) |
| Pi | not offered | | Pi's branch navigation (`/tree`) is a terminal command with no RPC equivalent |

**What the user sees.** A user message row that is a rewind point carries a small "Rewind…" button (shown on hover
and on keyboard focus of the row, always reachable by Tab) whose tooltip says what it does: "Restore the files
Claude changed since this message" or "Remove this message and everything after it from Codex's history". It is
offered only while the session reports `capabilities.rewind` (`'files'` or `'history'`), and it is held (with the
reason as its tooltip) unless the session is idle: a turn running, a request waiting, messages queued, the session
starting or restoring. A click asks main; main shows its own native dialog, and the pane then shows one line under
the composer saying what happened (done, cancelled, nothing to rewind, or why it was refused). The rewind's outcome
also stays in the transcript as a notice.

**What Claude tracks.** A checkpoint holds a backup of a file taken before Claude's own file tools change it. In the
2.1.335 binary the tracker (`fileHistoryTrackEdit`) is called from the file-edit tools' write path, from
`NotebookEdit` and from an artifact write-back, and from nothing that runs a shell command (read from the binary, no
model turn). So a file that only a shell command changed, created or deleted since the message (`sed -i`,
`git checkout`, `rm`, a formatter or code generator run through Bash) is not in the dry run's list and is left as it
is; a listed file is put back whole, which also undoes a shell command's later change to that file. The dialog says so.

**The checkpoint points offered.**

- Claude: each message the pane sends carries a uuid of the pane's own (`SDKUserMessage.uuid`), which the binary
  uses as the transcript uuid and as the file checkpoint's key (probed). A message sent with Send now (folded into a
  running turn) gets no point. Rows read back from the transcript (resume, reattach, a fork's source history) carry
  the stored uuid; a fork can rewind to its source's messages (probed: the fork carries the checkpoints).
- Codex: the first user message of each turn of the session's own thread. A live message gets its turn's id from
  the `turn/start` answer, only when that turn is a new one (a message codex folded into a running turn names that
  turn, which started before it, and gets no point); a `/review` row is a point of its review's turn. History rows
  (resume, reattach, a fork's read-back, "Show earlier items") get the turn id of their `thread/items/list` entry
  when the row is the first item of its turn; the oldest row of a read whose earlier item was not read gets none.
  Turns codex started itself (a goal's, a compaction) have no user row and no point, but a revert before an earlier
  point removes them too and the dialog counts them.
- Attaching a point to its row: when the host session hands a message to the adapter it passes, with it, the log
  sequence of the `user` event it published for that message (`send(text, images, at)`) and keeps that `at` as
  awaited. The adapter reports `{ type: 'rewind-point', point, at }` with the token of the message the point belongs
  to (Codex in the `turn/start` answer of that message's own request), and the host publishes it only for an `at`
  it still awaits, once; the fold sets the point on that row (key `u:<at>`). Correlating by token, not by "the last
  message sent", matters for Codex: when a turn's start and end arrive with its `turn/start` answer and a message is
  queued, the queued message is sent before that answer is handled, and its row must not receive the earlier point.
  A point naming no awaited message is dropped.

**Main owns every step.** `agent:rewind` names the pane and the point only. `electron/main/agent/rewind.ts`:

1. Refuses unless main's own view of the session is attached, idle, not restoring, has an empty queue and no
   pending request, its harness reports `capabilities.rewind`, and the point is on a user row of that view.
2. Checks consent again (`consentedRoot` for the session's harness and directory) and refuses a directory that now
   resolves elsewhere.
3. Refuses a harness session another tab holds: a live broker the project's helper lists for another agent id (any
   project on that host), another view main holds in this run (any project), a remembered tab of the profile on that
   session under another agent id, or a resume of it that is starting. The tab memory may list one tab more than
   once (its store and the older file it mirrors), so tabs are told apart by agent id and never counted; an entry with
   no agent id counts as another tab. A terminal tab holds it too: a harness window of this profile's local cockpit-mux
   daemon (any project) started on the session, read as the earlier-session gate reads it (`terminalHeldSessions`;
   agent panes are not listed there; for a remote session the host's daemon too), refused with "A terminal tab runs this session: close it first". A holder list
   that cannot be read refuses, the daemon's included.
4. Asks the session for a **dry run** (host op `rewind` with `mode: 'preview'`). Claude: `rewindFiles(point,
   { dryRun: true })` answers the absolute paths that would change and the line counts. Codex: the adapter checks the
   point is a turn of its thread and counts the turns from it to the end; nothing is sent to codex (it has no dry
   run). Claude's "nothing would change" ends here with a note, and no dialog.
5. Claude: every path must be inside the consented root (resolved against it, `..` refused; on this machine the
   deepest existing ancestor's real path must be inside too, so a link out of the root is refused; something at a
   path that has no real path, such as a dangling link, is refused, since where a write through it lands cannot be
   told). One path outside refuses the whole rewind, since `rewindFiles` restores all or nothing.
6. Shows its native confirm on the window that asked (`confirmRewindDialog` in `electron/main/agent/ipc.ts`):
   Claude lists the files (the first 12, then "and N more"), the line counts, says that only files Claude changed with
   its own file tools are tracked and a file changed only by a shell command (`sed -i`, `git checkout`, `rm`, a code
   generator) is not listed and stays as it is, that each listed file gets its content from before the message
   whatever changed it since and a file those tools created after it is deleted, that their current content is lost
   and the pane cannot undo it, that the conversation is not rewound, and that every session working in the directory
   sees the change. Codex says how many turns and how many of the user's messages are removed, quotes the
   message, says codex will not remember them and that no file is changed, and that it cannot be undone. Both then
   carry the delete dialog's terminal-tab caveats, one paragraph each: the standing one (a session a terminal tab
   reached on its own is not seen) and the stopped cockpit-mux one (`terminalCaveats`; an unreadable answer shows both). Buttons Cancel (the default and the Escape
   answer) and "Rewind files" / "Remove from history".
7. Checks 1 to 3 again (a turn may have started, a tab may have taken the session while the dialog was open), then
   sends the **apply** (`mode: 'apply'` with what the dry run showed). The adapter runs its dry run again and refuses
   when the answer differs ("The files to restore changed since you confirmed; nothing was rewound"), then rewinds.

One rewind per pane at a time: a second `agent:rewind` for the pane while one is in its checks, dialog or apply is
refused. A rejection means nothing was changed, with two exceptions from the apply. An error the harness raised while
rewinding: Claude's says some files may already be rewound (the SDK reports no per-file outcome), Codex's is its
refusal of `thread/revert` (an error codex answered with). And an apply that got no answer: the apply has its own
reply timeout (120 s, against 15 s for other commands), and one that outlasts it or loses the connection is reported
as an unknown outcome (`REWIND_UNANSWERED`) with what to check (Claude: the files it listed, named in the message, the
first 12 then a count; Codex: what the transcript says), never as a refusal.

**Codex not answering `thread/revert`.** The adapter's request has codex's 60 s limit; a revert whose answer does not
come in time, or whose app-server goes away first (`CodexNoAnswer`, as opposed to an error codex answered), is
`REWIND_UNANSWERED` too, never "Codex did not rewind". Before answering, the adapter reads the thread's newest item
(`thread/items/list`, one item, newest first; `thread/read` on a codex without it; a 15 s limit, so the host's answer
reaches main within main's 120 s) and reconciles what it knows of the turns (`TurnOrder.afterUnanswered`): a thread
that now ends with the turn right before the point (or is empty and the point was its first turn) means the revert
ran, and the adapter reports it as any revert (`reverted`, the rows go) with a notice saying codex did not answer but
the thread shows it ran. A thread that still ends with the newest turn known says only that it had not run yet. Any
other read, or none (a gone app-server fails at once), is unknown, and every turn known is forgotten (older reads are
not added again), so no earlier message keeps a turn count that may be wrong. In those two cases the transcript gets
a warning saying so, and the adapter sends no other rewind ("Codex has not answered an earlier rewind, which may still
run") until codex reports the revert (`thread/reverted`, which then removes the rows with a notice of its own) or the
tab attaches again (a new view reads the thread).

**No limit on the host's own wait.** The host holds its queue for as long as the adapter's apply runs, and has no
limit of its own on it: a Claude `rewindFiles` that never settles keeps messages queued (and compact, goal changes and
shell commands refused) until the session ends or the tab attaches again. Main's 120 s limit only ends main's wait.
Not built: a host-side timeout, which would need to say what it means for files still being written.

Nothing else can start a rewind: no slash command is handled for it (a Claude `/rewind` typed in the pane is text
for the binary, which offers it only in its terminal UI), the model cannot ask for it, and a renderer cannot skip the
dialog or send an apply on its own (the IPC has no such field).

**While it applies.** The host session holds its queue: a message sent during the apply waits ("Message queued
until the rewind ends") and is sent after it. It also refuses a compaction and a goal change until the apply ends
(a goal set or resume can start a turn of its own) and, the other way round, refuses the apply itself while a goal
change (set, clear or resume; not a read) it passed to the adapter has not been answered ("A goal change is running:
rewind when it has ended"), and the user's own shell command (`!`, Codex and Pi: it could change the files
being restored or cut into codex's revert). The host refuses an apply unless it is idle, ready, with nothing queued or
pending, so a rewind never runs under a turn of the pane's (codex itself would interrupt a running turn, probed).

"Idle" is the session's own turn state only. It does not cover a Claude background agent or workflow, which keeps
running after its turn ended and may write files while Claude rewinds them; nor a Codex goal, which can start a turn
of its own right after the checks (the host's refusal covers only a goal change sent through the pane during the
apply). The dialog cannot see either; stop background work before rewinding.

**The transcript afterwards.** Claude: unchanged, plus a notice saying only what Claude reports, followed by the files
the dry run listed (relative to the session's directory, the first 12, then "and N more"). Claude answers a rewind
with whether it ran and a count of paths it left alone for link safety (`skippedLinks`), never which paths, and no
other per-file outcome. With none left: "the N files (+a −d) the dry run listed were put back, and any created after
it deleted (Claude does not report each file)". With some left, a warning that names the count, says Claude does not
say which, and asks to check the listed files; no count of restored files is claimed. A rewind that threw while
running gets a warning naming the same files ("some of these files may already be rewound, check them"). When main
got no answer, the host may still finish: its notice then reaches the transcript (a broker keeps the session after
its view goes, and a view that attaches again replays it). Codex: the event
`{ type: 'reverted', point, text }` removes the point's row and every row after it from the view (the fold, so the
view, main's cache and a remount agree) and adds the notice; a later attach reads the shorter thread anyway. The
earlier-history notice above it stays.

**Fork and rewind.** A Claude fork and its source share the files on disk: a rewind in either changes them for both
(the dialog says so). A Codex fork is a thread of its own: reverting the fork leaves the source's history, and the
reverse. Forking after a Codex revert forks the shorter thread. A Codex fork that has not yet had a turn of its own is
started again as a fork of its source on a restart (see "Fork and stopping one subagent"), so a revert made in it
before its first own turn is undone by a restart.

**Enabling checkpoints.** Claude: every binary the cockpit starts runs with file checkpointing
(`enableFileCheckpointing: true` for the SDK, `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=true` in the helper's fixed
environment, the same variable the SDK sets; both pinned by `claude-broker-argv.json`). The binary then writes backups
of the files its file tools edit (see "What Claude tracks") to its own file-history store, as Claude Code's terminal UI does by default; nothing is written
to its settings. This applies to every Claude session the cockpit starts, on this machine and over the helper on a
remote host, where the backups are written on that host. The store is under the Claude config directory
(`file-history/<session id>/`, as the binary names it; `~/.claude` unless `CLAUDE_CONFIG_DIR` says otherwise);
how long it is kept is the binary's own cleanup, which was not verified. There is no opt-out in the cockpit: a
user's own `fileCheckpointingEnabled: false` does not turn it off in a session an SDK starts (probed with no quota:
under the variable the dry run still answered "No file checkpoint found"; the binary's setting description says only
an administrator's false applies there). An administrator's managed `fileCheckpointingEnabled: false` still turns
it off, and so does `CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING` in the environment the binary starts with (read from the
2.1.335 binary: in an SDK session it checks the enabling variable and that one, not the user's setting; not run).
Whether to offer an opt-out (a Preferences setting) is the owner's decision, not made. Whether a running
binary has it is asked, not assumed: once a session starts, the adapter makes a dry run for a random id; "File
rewinding is not enabled." means off (a binary an older helper started, or an administrator's setting), and no point
is offered; "No file checkpoint found for this message." means on. Codex: offered from start; a codex that refuses
`thread/revert` as an unknown method withdraws it for the session with a notice.

**Probed (no quota).** Claude 2.1.335 with a throwaway `CLAUDE_CONFIG_DIR`, `ANTHROPIC_BASE_URL` pointing at a local
fake Messages API that answered with `Write` tool calls (no model was called): our uuid is the transcript uuid and
the checkpoint key; a dry run lists absolute paths with insertions and deletions and a real rewind answers only
`canRewind` and `skippedLinks`; a file the session never touched is not listed; checkpoints survive a resume and a
fork; the environment variable alone turns checkpointing on. Codex 0.178 with a throwaway `CODEX_HOME` and a model
provider on a closed local port (each turn interrupted): `thread/revert` removes the turn and every later one, the
answer's `thread.turns` is empty, `thread/reverted` names the thread, a resume in a new app-server reads the shorter
thread, reverting the first turn empties it, and an unknown or already-removed turn is refused -32600 "turn not
found: <id>". Not probed: a codex that does not answer a revert (the handling above is tested against a stand-in
codex only), whether `thread/reverted` comes for a revert answered late, and whether a read sent while a revert is
still running waits for it.

**Not built.** Rewinding Claude's conversation (`resumeSessionAt`, a restart at a point); putting a reverted Codex
message back into the composer; a Pi rewind; a partial Claude rewind (some files only). Not verified with a real
model turn or in the real app.

## Diagrams in the transcript

An assistant message goes through the Content panel's renderer (`RenderedMarkdown`, compact, the pane's font), so a
` ```mermaid ` or ` ```dot `/` ```graphviz ` fence renders in place as the same `DiagramFrame` (zoom, pan, width
mode, Source) the Content panel shows, in the scheme in force. Nothing is specific to a harness.

- **A fence still streaming is code.** A message arrives as deltas and CommonMark runs an unclosed fence to the end of
  the text, so every partial diagram used to reach mermaid and fail ("render failed" on each delta, 33 error states
  for one short diagram). While the message's item is `running`, `Transcript` passes `streaming` and a diagram fence
  without its closing fence (`fenceClosed`: a last line of the opening's fence character, at least as long) stays a
  code block; it becomes a diagram the moment the closing fence arrives, still mid-message. A message that ends with
  its fence open is handed to the renderer once it is `completed` (and then shows the error if it is not a diagram).
  The Content panel never passes `streaming`: an unclosed fence there is a diagram as before.
- **Rendering again keeps what is shown.** A scheme change or a changed source renders a diagram again; the frame
  keeps the drawn SVG (or the error and source) until the new result, and only a first render shows "Rendering…".
  Dropping to "Rendering…" collapsed each frame: with several diagrams above a reader who had scrolled up, the
  transcript shrank below its scroll position, the reader landed at the end and was then followed there (a scheme
  change moved the reader by 732 px).
- **A failed diagram is read as its source.** The frame shows the renderer's error and, under it, the whole source
  (Graphviz's "syntax error in line 1" names nothing else); the Source toggle is then absent. The toggle is a
  disclosure (`aria-expanded`), so opening it in a transcript that follows its end re-measures where the reader is
  instead of scrolling the opened source away (the pane's `[aria-expanded]` rule).
- **Panning never selects text.** The pan viewport is `select-none`: a drag over a diagram selected text of the message.
- **Layout.** The frame's SVG is absolutely positioned inside its viewport, so a wide diagram fits the reading
  width (Centered, Fit width) or scrolls inside its frame (Natural size) and never widens the pane. Scroll following
  needs nothing of its own: a late render is a size change of the transcript's content, which the pane's size
  observer follows while the reader is at the end.

Tests: `transcriptDiagrams.test.tsx`, `DiagramFrame.test.tsx`; the built app: `scripts/screenshots/verify-agent-diagrams.mjs`
([TEST_PLAN.md](../TEST_PLAN.md) "Agent transcript diagrams").

## Claude Agent SDK download

The Claude adapter runs Anthropic's Claude Agent SDK in the app's main process, on the user's computer, for every
Claude session wherever it runs (a session on another host runs only the `claude` CLI there, under the helper). The
packaged app ships no file of the SDK (docs/BUILD.md "Claude Agent SDK: not packaged; downloaded by the user into the
app's profile"); it is downloaded once the user agrees, into the app's own profile, and loaded from there.

**Where it lives.** `<userData>/sdk/<version>`, app-private: no system npm, Node or global `node_modules` is used or
needed, the app itself writes nothing outside `<userData>/sdk` and `<userData>/claude-sdk-consent.json` (Electron's
`net.fetch` does use Chromium's HTTP cache and cookie jar in the same profile, as any request of the app does), and the loader
(`loadClaudeSdk`, `electron/main/agent/claudeSdk/loader.ts`) imports `sdk.mjs` there by its absolute file URL, outside
the asar, which Node never resolves through `node_modules`, `NODE_PATH` or a global prefix: a copy installed anywhere
else on the computer is never picked up. Development (`npm run dev`) and the tests resolve the devDependency in
`node_modules` (`COCKPIT_CLAUDE_SDK_FROM_PROFILE=1` makes a development run use its profile's install instead).
Types are build-time only (`import type`).

**Consent (main confirms itself).** The first time a Claude start needs the SDK, main shows its own native dialog
(`confirmSdkDownloadDialog`, `electron/main/agent/claudeSdk/dialog.ts`) naming Anthropic's Claude Agent SDK, the
version, its approximate size, that it comes from the npm registry into the app's profile, and that it is used
under Anthropic's terms (https://code.claude.com/docs/en/legal-and-compliance). Cancel is the default and the
dismiss answer; only Download agrees. The renderer has no "confirmed" flag: the Install action
(`agent:claude-sdk-install`) only asks main to run the same flow. The answer is remembered per version in
`claude-sdk-consent.json` (a new file, written only after the dialog; a file that cannot be read counts as no
answer). Who may cause what (`EnsureHow`):

| Caller | Not asked yet | Agreed | Cancelled |
|---|---|---|---|
| A start, restart or fork (`start`) | asks | downloads | refused, not asked again |
| Install / Retry (`install`) | asks | downloads | asks again |
| A restore or a view attaching (`background`) | refused | refused | refused |

A restore never asks and never downloads: a remembered Claude tab whose SDK is missing is left not running with a
reason (nothing written, no `halted`), and its Restart asks. A view of a Claude broker that still runs waits
(`connecting`, "install it to attach") and attaches by itself once the SDK is installed.

**Download and verification** (`download.ts`). An HTTPS GET of the version's registry document
(`https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk/<version>`), whose `dist.integrity` must list the
sha512 integrity pinned in `electron/main/agent/claudeSdk/pin.json`, then of the tarball
(`…/-/claude-agent-sdk-<version>.tgz`, a URL built from the pin, never taken from the answer), whose sha512 must be
the pinned one: so the bytes are both the pinned and the published ones. Bounded: 2 MB for the document, 32 MB for
the tarball, 30 s to the headers, 30 s between chunks, 10 minutes overall. Electron's `net.fetch` makes the requests
(`redirect: 'manual'`), so the system proxy settings apply as they do to the app's windows. Where the fetch hands back
the redirect (a 3xx or an opaque redirect), it is followed only within the registry's origin, at most three times;
Electron's `net.fetch` may instead reject a redirect it was told not to follow, which fails closed (shown as offline
or refused), never as a download from elsewhere. Either way the content is held to the pinned hash. A body whose
length differs from its `Content-Length` is cut short, except under a `Content-Encoding` (the registry or a proxy may
gzip an answer: fetch decodes it and keeps the encoded length); the size caps count decoded bytes. Only that one tarball is fetched: never the SDK's per-platform packages (which carry a
`claude` executable) or its peers, and nothing of it is run (no npm, no install scripts).

**Unpacking** (`tar.ts`, `installer.ts`). Node's zlib (output capped) and a small ustar reader (pax `path` and GNU
long names read; anything else refused). Only regular files and directories under `package/` are accepted; the whole
archive is refused for a symbolic or hard link, a device or FIFO, an absolute path, a backslash, a `.`/`..`/empty
segment, a control character, a path outside `package/`, a duplicate path (also by case), more than 2000 entries, a
file over 32 MB or a total over 64 MB, a wrong header checksum, an archive that ends early, or a `package.json` that
is not the pinned version. Everything is checked in memory before anything is written; files are written `0644` with
`wx` into `.incoming-<uuid>` beside the target, the install marker (`.cockpit-sdk-install.json`, the pin's version
and integrity) is written last, and the directory is renamed into place. A directory without a marker that names the
pin is never loaded; leftovers of a failed or interrupted install are removed by the next one. Concurrent first uses
share one dialog and one download (single flight). The files are verified at install only: a load checks the marker
(the pin's version and integrity) and that `sdk.mjs` exists, never the files' hashes, so an install that is marked but
later damaged (a disk fault, an edit by something with access to the profile) is loaded as it is and is not repaired
by itself; removing `<userData>/sdk/<version>` makes the next start download it again.

**What the user sees.** Until it is installed the launcher shows Claude unavailable with "SDK not installed" (never
"not found on PATH"; `ClaudeAdapter.probe`, and for a presence on another host the agent IPC, since the SDK is this
computer's) and an Install button; after a failure the reason (offline, interrupted, integrity mismatch, refused
package, disk full) and Retry. A pending start, an ended pane and a waiting view offer the same action. Nothing else
is affected: Codex, Pi and agy, and Claude in a terminal tab (the `claude` CLI itself), need no SDK.

**Updating the pin.** A new SDK version changes `package.json` (the devDependency), `package-lock.json` and
`pin.json` (version, integrity, unpacked size) together; `pin.test.ts` fails until they agree, and
`src/shared/agent/claude.test.ts` until `CLAUDE_MIN_VERSION` moves. Installs of earlier versions stay in the
profile (not removed).

## Compatibility rules

- **Additive protocol.** A new op or event must not break an older host. A host started by an older build
  keeps running across app restarts and sends views without the newer fields. `emptyAgentView()` supplies
  defaults and both main (`brokerManager.ts`) and the renderer (`agentStore.ts`) merge a received view over it.
  Any new `AgentView` field needs a default there and a renderer test with the field missing.
- A helper older than `allowBypass` refuses the spec field. The app sends it only for a Claude bypass start
  and turns the refusal into "the helper on this host is older and cannot start Claude in bypass mode";
  every other mode starts on an old helper. A view without permission settings shows no picker and no
  badge.
- The Codex reviewer needs nothing from the helper (it travels in the app-server protocol). A codex that does
  not know `auto_review` gets the Auto-review preset withdrawn with a reason (see
  [Permission modes](#permission-modes)); a view without the `permissions` setting shows no picker, and a
  view's setup or a record without a reviewer means `user` (a record from before the reviewer has two keys).
- A helper older than `idleMinutes` (the Preferences idle period of a new session, see
  [docs/design/unified-tabs.md](unified-tabs.md) "Remembered sessions") refuses the spec field too. The app
  sends it only when the setting is not the default, and on that refusal sends the start again without it:
  the session starts with that helper's own idle period and a warning is logged, never a failed start.
- A Claude binary started by this build declares `perTaskStopAffordance`; an older build that attaches to it later
  keeps its own Interrupt, which then spares the background agents and workflows (it does not stop them itself).
  That lasts until the binary ends. A binary started by an older build keeps the old Interrupt in this build.
- A view that attaches again to a running Claude binary (its initialize is sent again) knows the binary's
  background tasks only from its next `background_tasks_changed`, which also trues up the replayed background
  subagents (docs/design/ui-subagents-area.md "A view that attaches again to a running binary"). A Claude CLI that
  does not send that set again at initialize shows those subagents interrupted after 3 seconds, and leaves Interrupt
  unable to stop the background workflows started before the attach, until the set changes. Interrupt in such a view
  never stops a background agent from before the attach that it does not show running.
- A helper older than `forkFrom` refuses the spec field. The app sends it only for a Claude fork and turns
  the refusal into "This host's helper is older than this app and cannot fork a Claude session. Reconnect
  the project to update it." A Codex fork needs nothing from the helper. A view without `capabilities.fork`
  shows no Fork, and one without `capabilities.stopSubagent` shows no Stop this subagent.
- A view or session without `capabilities.stopBackground` shows no background section, and one without
  `capabilities.withdrawSendNow` no Withdraw; a view without `sendNow` merges to an empty list. The `send-now` event is
  ignored by an older fold, and an older host answers the `task-stop`, `background-stop` and `send-now-withdraw` ops
  `invalid command`. Nothing is stored, and nothing is asked of the helper that it did not already allow.
- agy's earlier sessions, plan limits and Fork need a helper that knows `agent-threads agy`,
  `agent-usage` and `agent-fork`; the Go change alters the helper's source hash, so a reconnect uploads it. Until then
  the list shows "This host's helper is older than this app and cannot list earlier Antigravity sessions. Reconnect
  the project to update it.", Fork is refused with "... cannot fork an Antigravity session. Reconnect the project to
  update it." before anything starts, and the limits are left out (the view stops asking). `HOST_PROTOCOL` is
  unchanged: the limits are the existing `limits` event, and an older host never reports `capabilities.fork` or
  `rateLimits` for agy, so it shows no Fork and no limits.
- The app ships no Claude CLI: a Claude session runs the `claude` on the login PATH of the host it runs on (a
  remote host needs Claude Code installed there), and every start names `minVersion: CLAUDE_MIN_VERSION`, the
  pinned SDK's `claudeCodeVersion` (`src/shared/agent/claude.ts`; a test fails when the SDK moves and the floor
  does not). The helper refuses a missing `claude`, an unreadable version or one older than the floor before any
  broker exists, with both versions in the text and no path; main names the host in the tab's text ("Claude Code
  2.0.0 on host-a is older than this app supports. It needs 2.1.335 or newer. Update Claude Code on host-a, then
  start again.", `claudeRefusal` in `electron/main/agent/host/claude/refusal.ts`). A helper older than the check
  refuses the field (`minimum version belong to pi`, or `unknown field "minVersion"`); the app turns that into "The
  helper on host-a is older than this app and cannot check its Claude Code version. Reconnect the project to update
  it." A broker that already runs keeps its CLI: attaching to it asks no version. This computer's launcher greys
  Claude out when `claude` is not on the PATH ("claude was not found on PATH") or older than the floor.
- A helper older than Pi refuses the `pi` harness or the `toolAccess`/`minVersion` spec fields; the app turns
  that into "This host's helper is older than this app. Reconnect the project to update it." A Pi older than
  `PI_MIN_VERSION` (1.10.0), a missing `pi` or an unreadable version is refused by the helper before any
  broker exists, with both versions in the text and no path (`piRefusal` in
  `electron/main/agent/host/pi/refusal.ts`).
- The resume list's actions and Pi's list need a helper that knows them; the Go change alters the helper's source
  hash, so a reconnect uploads the new helper. Until then an older helper lists sessions without `actions` (no
  buttons are drawn), refuses `agent-threads … archived` and `agent-threads pi` with its usage line and does not know
  `agent-thread-action`: the archived list says "This host's helper is older than this app and cannot archive or
  delete sessions. Reconnect the project to update it.", Pi's list is empty, and an action names the same refusal.
- A view or session without `capabilities.shell` sends a typed `!command` as text, as before; with it and a
  `refusal`, the pane shows the refusal and asks nothing (see [Shell escape](#shell-escape)).
- MCP sign-in and input and file mentions are additive: the `files` op, the `sign-in` MCP action, the question
  event's `title`/`detail` and a question's `optional`, the `open-url` approval kind, the reply's `files`, and the
  `agent:files` channel. `HOST_PROTOCOL` is unchanged. A view without `capabilities.mcpSignIn` shows no Sign in
  button; one without `capabilities.fileMentions` shows no mention list and makes no search. A card without
  `title` reads "<server> asks" as before. An approval without `link` (an older host) shows its `detail` as before,
  which then carries the old `Opens: <origin>` line. The `files` reply's `truncated` is optional: absent reads as a
  search that saw everything. An older host rejects the `files` op (the list shows that error). A
  helper older than `agent-files` falls through to its request server; the app turns that into "This host's helper
  is older than this app and cannot search files. Reconnect the project to update it." The Go change alters the
  helper's source hash, so a reconnect uploads the new helper.
- A view or session without `capabilities.modelCommand` sends a typed `/model` as text, as before; without
  `capabilities.thinkingCommand`, a typed `/thinking` too. Without `capabilities.compactInstructions` the pane
  refuses text after `/compact` (as for Codex) and never sends instructions a host would drop; a view without
  `capabilities.steer` shows no Send now.
- A view without `sessionName` or `extensionStatus` (an older host) merges both to `null`: no tab rename and no
  Extensions row. A view without a `usage` event shows no meter (a Pi view from before gap 18).
- A view or session without `capabilities.images` shows no attach button and attaches nothing on a paste or a
  drop; the `send` op's `images` field and the `agent:pick-images` channel are additive (see
  [Images in a prompt](#images-in-a-prompt)).
- A view or session without `capabilities.compact` / `capabilities.goal` (an older host, or a harness
  without them) sends `/compact` and `/goal` as text and shows no goal row; a view without `goal` merges to
  `null` (no row). One with `capabilities.goal` but without `capabilities.goalResume` shows no Resume, and the pane
  refuses a typed `/goal resume` ("cannot resume a goal from the pane. Restart it to update.") rather than set a goal
  whose objective is "resume"; the `resume` action of the `goal` op is additive and an older host answers it
  `invalid command`. Codex refusing a thread action as an unknown method withdraws that command for the session
  with a notice, never a crash (see [Thread actions: compact and goal](#thread-actions-compact-and-goal)).
- A Codex review, the turn diff and the reasoning-summary setting need nothing from an older host:
  they are the adapter's (main's) own handling of codex's protocol, shown through existing events. A view or
  session without `capabilities.review` is unaffected (the pane never reads it).
- A view or session without `capabilities.earlierHistory` (an older host, Claude, Pi, or a codex without
  `thread/items/list`) shows the history notice as text only and never sends `earlier-history`; an
  `earlier-history` event reaching a view with no notice adds nothing. No view field was added.
- A view or session without `capabilities.rewind` (an older host, Pi, a Claude binary started without file
  checkpointing, or a codex without `thread/revert`) shows no Rewind button. `rewind-point` and `reverted` are new
  event types an older fold ignores; a user row without `point` offers nothing. The `rewind` op is additive. A Claude
  binary an older helper started has no checkpoints until the session is restarted on a helper that sets the
  variable (a reconnect uploads it, the Go source hash changed).
- An older host rejects an op it does not know. The control is then absent or the command shows an error;
  restarting the session fixes it. Do not bump `HOST_PROTOCOL` for an additive change. The queue follows
  this: a view without `queue` shows no list (the send note still says a message was queued), and a
  `queue-cancel` refused as `invalid command` is shown as "cannot change its queued messages ... Restart it" (also for `queue-send-now` and `queue-send-all-now`). A host older than batching sends one queued message per turn; a view older than it just sees the queue empty at once and one user row with the joined text. The reply's `sent` is additive.
- Agent output is untrusted. Assistant text goes through the sanitizing Markdown renderer; user text, tool
  input and output, reasoning and errors stay plain text. A control must never render harness-provided
  strings as markup. A local-file link in assistant text (a relative one resolves against the session's
  directory) opens in the Content viewer on a click, for any existing file: inside the project root or a listed
  worktree as a project file, anywhere else as an external file (the owner works across projects; the click only
  asks the Content panel to show it, and the file read refuses anything that is not a regular file, so a link to a
  device or a pipe shows a message). Another scheme is refused and a missing file
  reported, each with a notice (`openLinkTarget` with `confine`; see [ARCHITECTURE.md](../ARCHITECTURE.md) "Link
  routing (single authority)");
  an http(s) link opens externally.

## How to explore the SDKs for the next capability

Do this before designing. Use probes that start no turn, so they cost no quota, and never touch the user's
real profile or the default mux home and its daemon. Put probe scripts in the scratchpad or a temp directory
and delete them.

Claude (`@anthropic-ai/claude-agent-sdk`, types in `node_modules/.../sdk.d.ts`):

1. Start a `query()` with a prompt iterable that never yields, call `initializationResult()`, then
   `close()`. It returns `commands` (with `builtin` and `argumentHint`), `models` (with
   `supportedEffortLevels`, `supportsFastMode`, `resolvedModel`), and more. `supportedCommands()`,
   `supportedModels()`, `supportedAgents()` and `mcpServerStatus()` answer without a turn.
2. Read the `Query` interface for mid-session controls: `setModel`, `applyFlagSettings` (session-scoped
   settings such as `effortLevel`, `fastMode`, `outputStyle`; check the `Settings` type for the key),
   `updateSettings` (writes settings files: rule 5 applies), `setPermissionMode` (the permission picker; it
   answers `{ mode }` and rejects `bypassPermissions` on a process started without the allow flag),
   `toggleMcpServer`, `reconnectMcpServer`, `setMcpServers`, `setMaxThinkingTokens`.
3. Call the control against a real session start and confirm it is accepted and can be cleared.
4. A setting the SDK offers no list for cannot get a picker until a list source exists; say so rather than
   guess values. Look for one first: output styles are `available_output_styles` of the initialization result, and
   a command's `argumentHint` can be its own list (`/advisor`'s `[<model>|...|off]`). Where there is truly none
   (auto-compact sizes) the pane's own values are documented as such and what the harness then reports is checked.

Codex (`codex app-server`, version floor `CODEX_MIN_VERSION`):

1. Generate the exact types for the installed version: `codex app-server generate-ts --out <dir>` (add
   `--experimental` for the experimental surface; the inventory's "How to refresh this inventory" has
   the full procedure). The adapter's `protocol.ts` is a hand-trimmed subset; regenerate and compare
   when the floor moves.
2. List the request methods in `ClientRequest.ts` and the params of `thread/start`, `thread/resume` and
   `turn/start`; most per-session choices are optional fields on `turn/start`.
3. Probe read-only methods with a plain JSON-RPC session (`initialize`, then for example `model/list`).
   Do not call `thread/start` in a probe: with a writable sandbox it makes Codex write project trust into
   the user's `config.toml`. The adapter avoids that with a process-only `-c projects=...` override.
4. Anything that persists through `config/value/write` or `config/batchWrite` edits the user's config and
   needs explicit user approval for that specific write (rule 5).

## Adding a control: checklist

1. Classify the capability with the table above. If it is a preference, it is a control.
2. Explore both SDKs as above; record what each offers. If only one harness has it, the other omits it.
3. Reuse the settings or action mechanism. If neither fits, write down why before adding a new op.
4. Keep it session-only. Validate every value against what the adapter last offered. A value that takes the
   user out of approvals or loosens the sandbox is `danger` (`isDangerousPermission`; a choice standing for
   several values, like a Codex preset, is checked as a whole by `isDangerousPermissionChoice`): the user's
   pick is the confirm (sent with `confirmed: true`, which main requires), consent, a default only by the owner's decision (as Codex Auto-review is: see "The shipped default and the confirm"), and fail closed when the harness reports it unasked; a value the installed harness
   may not know is withdrawn with a reason when it refuses it. When the harness's own UI groups values into
   presets, offer its presets as one control with its names, and show values that match none as `Custom (...)`.
   An action (not a mode) that runs outside the sandbox, like the [shell escape](#shell-escape), is confirmed each
   time it runs, showing exactly what runs, with Cancel the default.
5. Handle old hosts: default for any new view field, and a renderer test with the field absent.
6. Tests: adapter test per harness (fake SDK/RPC), host session test for the op, `parseCommand` test, a
   renderer test for the control, and the old-host view test.
7. Verify against the real harness with a no-quota probe where possible. State plainly what was not run in
   the real app.
8. Update the inventory tables in this document and the affected rows of
   [agent-harness-inventory.md](agent-harness-inventory.md), and remove the command from
   `SETTINGS_COMMANDS` only if it now works as plain text. Update its
   [At a glance](agent-harness-inventory.md#at-a-glance) matrix cell with each new control, in the same change
   ([Keeping this current](agent-harness-inventory.md#keeping-this-current)).

## Open items

Capability gaps (protocol or SDK supports it, the pane does not) are ranked in
[agent-harness-inventory.md](agent-harness-inventory.md) "Gaps worth building", with size and safety
notes; that list replaces the gap list that was kept here. Decisions still open, and one implemented
behaviour recorded here because its probe evidence lives nowhere else:

- Change directory: whether the pane may accept Claude Code's trust of a new directory (`set_cwd` with
  `trust_accepted`, which writes Claude's own config; refused today), whether to build Pi's move as a fork into the new
  directory (a new session id), and agy's move once `session/load` in another directory is verified (see
  [Change directory](#change-directory)).
- Whether Codex MCP control is worth a persistent config write, which needs explicit approval
  (enable/disable exists only as `config/value/write`).
- Whether the Preferences default should also take the selection as the confirm, as the pane now does.
- Shell escape: whether the per-command confirm in the pane should instead be main's own native dialog (as delete
  is), which would also guard against a hostile renderer (`confirmed: true` does not), or a confirm once per
  session; whether Pi's history read should return `bashExecution` messages so a Pi command's row survives a
  reattach (a helper change). A view that attaches while a Pi command an earlier view started still runs does not
  know of it (`get_state` does not report a running `bash`, read in Pi 1.10.0's source; its answer goes to the earlier
  view), so it shows the session idle and the pane offers no Interrupt. That command has no hour limit (the limit was
  the lost view's timer) and stops only when it ends, the tab is closed (`stopSession` sends `abort_bash`) or an
  Interrupt is sent during a later turn (the host forwards an idle Interrupt to Pi too, but the pane shows Interrupt
  only while busy). Showing a Stop for it needs Pi to report a running `bash`. Not verified in the real app; the
  Codex and Pi shapes were probed with a harmless `echo` and no model call, and no command ran during a model
  turn.
- Codex's named permission profiles, once selecting one leaves the experimental API: the presets map to
  `:read-only`, `:workspace` and `:danger-full-access`, and user-defined `[permissions.*]` profiles would
  need their own entries.
- Not restored: Claude's permission mode on Resume (the SDK start reports `default`). The effort and fast mode
  a reattached view finds are adopted ([Effort in use](#effort-in-use)).
- Fork at a chosen point (Claude `resumeSessionAt`, Codex `lastTurnId`), and whether a fork of a session in
  bypass or full access should ask again. Fork and Stop this subagent were not run against a real harness:
  the Claude fork's argv and the absence of a transcript before its first turn were probed without a turn;
  the rest ran against the fake SDK, the fake app-server and the real helper with a stand-in codex.
- Codex thread actions not verified live (each needs a model call): that a compaction reports a turn of its
  own (expected from the schema, whose `thread/compact/start` answers an empty object and whose
  deprecated `thread/compacted` names a turn; no run was seen) and what codex does with a
  compact during a running turn (the pane refuses it). Not offered yet: a token budget for a goal
  (`tokenBudget` on `thread/goal/set`, which a budget-limited goal needs raised to go on for long) and pausing one
  (`status: paused`); resuming is offered (see [Thread actions: compact and goal](#thread-actions-compact-and-goal)).
- MCP sign-in and input not verified live: no real OAuth login was run, no real server sent an elicitation and no
  page was opened in a real browser. The shapes are from the generated Codex 0.178 schema and the Claude SDK 0.3.335
  types; the flows ran against the fake SDK and the fake app-server. Claude's `@path` expansion is from the SDK's
  own documentation (see [File mentions](#file-mentions)), not seen in a run; whether its read follows the session's
  permission rules is unknown. Codex treats `@path` as text the model reads.
- Codex review and turn diff not verified live (each needs a model call): a review that produces findings (whether
  codex then sends the findings as its assistant message, as it did for a review without findings), approvals
  during a review, and `turn/diff/updated` for a turn that edits files (shape from the schema only). That
  `summary` changes what codex streams was not seen either (no model answer); the field was accepted.
