<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=design_breakout; scope=native agent harness capability inventory -->

# Agent Harness Inventory

## Summary

Every feature, command and protocol surface of the five native harnesses the agent pane drives
(Claude through the Claude Agent SDK, Codex through `codex app-server`, Pi through `pi --mode rpc`,
Antigravity through `agy acp`, [Grok](#grok-grok-agent-stdio) through `grok agent stdio`), and what the cockpit does
with each one today. Use it before adding a
control, answering "does the pane support X", or choosing the next capability to build. The rules for
turning a capability into a control live in [agent-pane-controls.md](agent-pane-controls.md); this
document is the inventory those rules consume, and the one owner of the harness-versus-cockpit mapping.
[At a glance](#at-a-glance) is the family-level matrix; the per-harness sections hold the evidence; the
[cross-harness comparison](#cross-harness-comparison) sets the mechanisms side by side. Any later harness
extends the same tables: one section per harness with the same groups and columns, a column in the
comparison and a column in the matrix. How the matrix is kept true: [Keeping this current](#keeping-this-current).

## At a glance

Matrix as of 2026-12-30, against `main` at `9861d97f` for the Message box keys row (the change that added the
message box's command-line keys and sent-message recall: the pane's own, the same for every harness, from the code
and its renderer tests), against `5640285c` for the Grok column's older Cursor agent note (the change that finds `agent` when no `grok` is found: from the code and its stand-in tests over the real helper; no real `agent` or `cursor-agent` was run), otherwise against `6d745e6f` (the Restart in place row: the change that added the typed `/restart`, from the code and its stand-in tests over the real helper, every harness; the other rows as of 2026-12-29 at `e8ed3ace`; the Grok column: the change that gave grok its native pane and the one that added its background and Send now controls, from the code and its stand-in tests; no grok was run for it): every cell was derived from the per-harness rows below and
checked against the code (each adapter's `capabilities()` under `electron/main/agent/host/<harness>/`, the shared
types in `src/shared/agent/`, the pane under `src/renderer/agent/`). Where the two disagreed the code won and the row
below was corrected. One row per capability family; the detail and the evidence stay in the harness sections.
[`harnessInventory.static.test.ts`](../../electron/main/agent/harnessInventory.static.test.ts) parses this section
(see [Keeping this current](#keeping-this-current)).

### Status and verification marks

Each cell is a status and a verification mark, separated by one space (`control T`). Statuses (closed set):

| Status | Meaning |
| --- | --- |
| control | a native pane control (picker, toggle, button, card) drives it |
| pane | the pane handles it itself: a command it runs, an event it shows |
| typed | offered in the `/` list, sent as typed for the harness to run |
| plumbing | used internally (a start, a check, a listing), no control of its own |
| gap | the harness supports it, the cockpit does not offer it |
| n/a | the harness lacks it (or it belongs to a terminal UI or cloud product) |
| decided-against | deliberately not offered; the row's Notes link the rationale |

Marks (closed set), the strongest run recorded in this document, [agent-pane-controls.md](agent-pane-controls.md) or
[TEST_PLAN.md](../TEST_PLAN.md). For an offered cell (control, pane, typed, plumbing) the mark is how the cockpit's own
path was run; for gap, n/a and decided-against it is how the harness side was established.

| Mark | Meaning |
| --- | --- |
| T | tests only (a fake SDK, RPC peer or transport; renderer tests) |
| F | a fake harness: a stand-in binary over the real helper, or agy's fake model endpoint |
| P | a probe of the real harness with no model turn |
| L | live: a real model turn or a real remote host |
| - | not run: from the schema, the types, the source or the docs only |

The harness sections use the older, finer states; they map as: control → control, handled by the pane → pane, typed
command → typed, plumbing → plumbing, not offered → gap (or decided-against when its Notes give a reason), hidden →
decided-against (or control, when a control replaces the command), not available and not applicable → n/a.

### Version floors

What the cockpit refuses below, per harness. The test compares each floor with its constant, here and in
[Version basis](#version-basis).

| Constant | Floor | Harness | Defined in |
| --- | --- | --- | --- |
| `CLAUDE_MIN_VERSION` | 2.1.335 | Claude | [claude.ts](../../src/shared/agent/claude.ts) |
| `CODEX_MIN_VERSION` | 0.173.0 | Codex | [protocol.ts](../../electron/main/agent/host/codex/protocol.ts) |
| `PI_MIN_VERSION` | 1.10.0 | Pi | [pi.ts](../../src/shared/agent/pi.ts) |
| `AGY_MIN_VERSION` | 1.5.30 | agy | [agy.ts](../../src/shared/agent/agy.ts) |
| `GROK_MIN_VERSION` | 2.0.31 | Grok | [grok.ts](../../src/shared/agent/grok.ts) |

### Matrix

**Sessions and history**

| Capability | Claude | Codex | Pi | agy | Grok | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| Start a new session | plumbing L | plumbing F | plumbing F | plumbing F | plumbing F | session id chosen by the cockpit; Grok: none where the host has only the older Cursor agent (a terminal tab only) |
| Named launch profile | control F | control F | control F | control F | control F | New agent resolves the profile on the launch host. Preferences can default to the ordinary harness configuration while retaining named choices. Session setup shows the saved profile key and launch host, even before the harness connects. All five harnesses offer sign-in through a dedicated terminal dialog. Claude also accepts browser codes. Antigravity accepts browser codes. Codex and Pi offer ChatGPT device sign-in. Grok opens the vendor's browser sign-in page. |
| Resume an earlier session | control L | control F | control F | control F | control F | one writer per session; agy and Grok resume at Ask |
| Restart, restore after reconnect | control L | control F | control F | control F | control F | same agent id; Claude revived live |
| Restart in place (`/restart`) | pane F | pane F | pane F | pane F | pane F | the running harness stopped and resumed in the same tab: [restart in place](agent-pane-controls.md#restart-in-place) |
| List earlier sessions | control T | control F | control F | control F | control F | Pi and agy through the helper. Antigravity can approve the selected folder for listing without starting a session. |
| History on resume | plumbing T | control T | plumbing F | plumbing F | plumbing F | only Codex pages back ("Show earlier items") |
| Fork into a new tab | control F | control F | gap - | control F | gap - | Pi: [rank 26](#gaps-worth-building) |
| Archive, unarchive, delete | control T | control F | n/a - | n/a P | gap - | Claude through the local SDK in the ordinary home; named-profile session actions are withheld |
| Rename (`/rename`) | pane T | pane T | pane T | n/a P | n/a - | agy and Grok: the tab only |
| Rewind | control T | control T | gap - | n/a - | gap - | Claude files, Codex history; Pi `/tree` is TUI only |
| Change directory (`/cd`) | pane T | pane T | n/a - | gap - | gap - | agy: [open item](agent-pane-controls.md#open-items) |
| One writer per session | plumbing F | plumbing F | plumbing F | plumbing F | plumbing F | a resume attaches to the live holder; Grok: also against its terminal tabs |

**Turns and input**

| Capability | Claude | Codex | Pi | agy | Grok | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| Send a message | control L | control F | control F | control F | control F | |
| Interrupt | control T | control T | control F | control F | control F | |
| Queue while a turn runs | control T | control T | control T | control T | control T | the host queue |
| Send now (steer) | control T | control T | control F | control F | control T | agy: a second open prompt; Grok: withdrawable until read |
| Images in a message | control T | control T | control F | control F | control - | only where the model takes images |
| Audio or documents in a message | gap - | gap - | n/a - | gap P | n/a - | Claude documents; Codex and agy audio |
| `@` file mentions | control T | control T | n/a - | control F | control - | the helper's `agent-files`, over a helper only |
| Shell escape (`!command`) | n/a - | pane P | pane P | n/a - | n/a - | confirmed per command, `danger` |
| Message box keys and sent-message recall | pane T | pane T | pane T | pane T | pane T | the pane's own line editor and per-project history, nothing sent to the harness: [ui-pane-keybindings](ui-pane-keybindings.md) |
| Streamed text and thinking | pane T | pane T | pane T | pane F | pane F | Codex streams a reasoning summary |
| Errors, retries, refusals | pane T | pane T | pane T | pane T | pane T | notices in the transcript |

**Models, effort and output**

| Capability | Claude | Codex | Pi | agy | Grok | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| Model picker | control L | control F | control F | control F | control T | Pi also takes a typed `/model` |
| Effort or thinking level | control L | control F | control F | control F | n/a - | Pi also takes a typed `/thinking` |
| Effort set again on a new binary | plumbing F | plumbing F | n/a - | plumbing F | n/a - | Pi keeps it in its session |
| Fast mode, speed tier | control T | control T | n/a - | n/a P | n/a - | |
| Start options (approval, model, effort) | control F | control F | control F | control F | control T | the New agent dialog, checked in main; Grok: the model only |
| Output style | control P | n/a - | n/a - | n/a - | n/a - | |
| Advisor model | control T | n/a - | n/a - | n/a - | n/a - | only when the binary lists `/advisor` |
| Auto-compact window | control P | n/a - | decided-against - | n/a - | n/a - | Pi's setter writes settings: [invariants](#pi-vs-the-cockpit-invariants) |
| Reasoning summary | n/a - | control P | n/a - | n/a - | n/a - | |
| Personality | n/a - | decided-against P | n/a - | n/a - | n/a - | deprecated in 0.178: [gaps](#gaps-worth-building) |

**Permissions and approvals**

| Capability | Claude | Codex | Pi | agy | Grok | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| Permission level picker | control T | control T | control F | control F | control T | Pi: the tool level, a restart; Grok: Ask only |
| Preferences default | control T | control T | n/a - | control T | n/a - | Pi never asks; Grok has one level |
| Approval cards | control T | control T | n/a - | control F | control F | |
| Approve for the session | control T | control T | n/a - | n/a P | control T | agy offers once only; Grok: file edits only |
| Deny with a message | control T | n/a - | n/a - | n/a - | n/a - | |
| Questions to the user | control T | control T | control F | control F | n/a - | Pi: extension dialogs; agy: forms |
| Plan mode | control T | gap P | n/a - | control F | control T | Codex `collaborationMode` is experimental; Grok: a conversation mode, not a level |
| Sandbox settings | gap - | control T | n/a - | n/a P | n/a - | Codex: part of each preset |
| Extra working directories | gap - | gap - | n/a - | gap P | n/a - | |
| Directory consent | control T | control T | control T | control T | control T | the cockpit's own, before every start |

**Plans, goals and agent work**

| Capability | Claude | Codex | Pi | agy | Grok | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| Plan or todo display | pane T | pane T | n/a - | pane F | pane T | |
| Subagents shown | pane T | pane T | n/a - | gap P | pane T | agy: [rank 38](#agy-gaps-ranks-28-to-42) |
| Stop one subagent | control T | control T | n/a - | gap - | control T | agy needs rank 38 first |
| Background work | gap - | gap P | n/a - | gap P | control T | agy: [rank 42](#agy-gaps-ranks-28-to-42); Grok: Stop per command, Stop all |
| Goal | typed - | pane T | n/a - | gap P | n/a - | Codex goal row; agy: [rank 40](#agy-gaps-ranks-28-to-42) |
| Code review | typed - | pane P | n/a - | n/a - | n/a - | Claude's `/code-review` skill, if listed |
| Compact now | typed T | pane T | pane F | typed P | gap - | Pi takes instructions |
| Turn diff | n/a - | pane T | n/a - | n/a - | n/a - | |

**MCP**

| Capability | Claude | Codex | Pi | agy | Grok | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| MCP server status | control T | pane T | n/a - | n/a P | n/a - | |
| MCP enable, disable, reconnect | control T | gap P | n/a - | n/a P | n/a - | Codex: only a config write |
| MCP sign-in | n/a - | control T | n/a - | n/a P | n/a - | Codex on this computer only |
| MCP input (elicitation) | control T | control T | n/a - | control F | n/a - | agy: forms only |

**Commands, skills, hooks and extensions**

| Capability | Claude | Codex | Pi | agy | Grok | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| `/` list: commands and skills | typed T | typed T | typed F | typed F | typed T | settings commands hidden for their controls |
| Hooks | plumbing - | pane T | plumbing - | n/a - | n/a - | Codex counts them in setup |
| Plugins and extensions | pane T | pane T | pane T | n/a - | n/a - | names and load errors |
| Extension status, widgets, title | n/a - | n/a - | pane T | n/a - | n/a - | |
| Install or configure plugins, skills | decided-against - | decided-against P | decided-against - | n/a - | decided-against - | changes the user's setup: [rules](#gaps-worth-building) |

**Usage, limits and account**

| Capability | Claude | Codex | Pi | agy | Grok | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| Token usage and context meter | pane T | pane T | pane F | pane F | gap - | |
| Cost | pane T | n/a P | pane F | n/a P | n/a - | Pi: only when `harness.yaml` asks |
| Plan rate limits | pane T | pane T | n/a - | pane F | n/a - | agy through `agy usage` |
| Sign-in state | pane T | plumbing T | n/a - | pane F | pane T | |
| Account details | gap - | gap P | n/a - | gap P | n/a - | agy tier: [rank 41](#agy-gaps-ranks-28-to-42) |
| Sign in and out from the pane | decided-against - | gap P | n/a - | decided-against P | decided-against - | [Claude](#claude-code-slash-commands), [agy](#antigravity-agy-acp) |

**Start-time instructions, config, versions and hosts**

| Capability | Claude | Codex | Pi | agy | Grok | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| Extra instructions at start | gap - | gap P | gap - | gap P | gap - | [rank 43](#gaps-worth-building) |
| Write the harness's own config | decided-against - | decided-against P | decided-against - | decided-against P | decided-against - | rule 5: [rules](#gaps-worth-building) |
| Working directory and environment | plumbing T | plumbing T | plumbing F | plumbing F | plumbing F | the consented, resolved root |
| Version floor check | plumbing F | plumbing F | plumbing F | plumbing F | plumbing T | [Version floors](#version-floors) |
| Session on a remote host | plumbing L | plumbing F | plumbing F | plumbing F | plumbing F | the helper's broker on that host |
| Agent on another host | plumbing L | plumbing F | plumbing T | plumbing T | plumbing T | than the project folder's |

## Diagram

Where each surface enters the cockpit, and where the inventory's cockpit states are decided.

```mermaid
flowchart LR
  subgraph Claude["Claude Agent SDK"]
    CQ["query() options"]
    CM["Query control methods"]
    CS["SDKMessage stream"]
    CF["module functions<br/>(sessions on disk)"]
    CC["slash commands<br/>(supportedCommands)"]
  end
  subgraph Codex["codex app-server (JSON-RPC)"]
    XR["ClientRequest methods"]
    XS["ServerRequest<br/>(approvals, input)"]
    XN["ServerNotification"]
  end
  subgraph Pi["pi --mode rpc (JSONL)"]
    PC["commands<br/>(PI_COMMANDS allowlist)"]
    PE["session events"]
    PU["extension UI requests"]
    PF["session file<br/>(helper agent-history pi)"]
  end
  subgraph Agy["agy acp (ACP JSON-RPC)"]
    AR["requests<br/>(ACP_CLIENT_REQUESTS, acpAgyTable.forwarded)"]
    AU["session/update"]
    AQ["permission and<br/>elicitation requests"]
  end
  CQ --> CA["ClaudeAdapter"]
  CM --> CA
  CS --> MAP["ClaudeMapper"] --> CA
  CF --> HIST["claude/history.ts"] --> CA
  CC --> MAP
  XR --> XA["CodexAdapter"]
  XS --> XA
  XN --> XA
  PC --> PA["PiAdapter"]
  PE --> PMAP["PiMapper"] --> PA
  PU --> PA
  PF --> PA
  AR --> GA["AgyAdapter"]
  AU --> GMAP["AgyMapper"] --> GA
  AQ --> GA
  CA --> HS["HostSession<br/>(queue, pending, run state)"]
  XA --> HS
  PA --> HS
  GA --> HS
  HS -->|"events / snapshot"| PANE["Agent pane<br/>controls, / menu, cards, transcript"]
  PANE -->|"ops: send, setting, model,<br/>rename, compact, goal,<br/>mcp, approve, answer"| HS
```

## Key Design Rationale

- **The inventory is read from artifacts, not memory.** Protocol and SDK cells come from the Codex
  schema the installed binary generates, from the SDK's `sdk.d.ts`, and from the installed Pi
  package's own `rpc-types.d.ts`, compiled sources and shipped docs; every cockpit cell comes from
  reading the cockpit's code. A cell that could not be verified says so.
- **One vocabulary for cockpit state**, used in every table:

  | State | Meaning |
  | --- | --- |
  | control | a native pane control (picker, toggle, button, card) drives it |
  | typed command | works when typed; listed in the `/` menu |
  | handled by the pane | the pane intercepts or renders it itself (a command it handles, an event it shows) |
  | plumbing | used by the cockpit internally (a start, a check, a listing), no control of its own |
  | hidden | the harness offers it, the pane deliberately leaves it out (reason in Notes) |
  | not offered | the harness or protocol supports it; the cockpit does not use it (an event is dropped and counted) |
  | not available | the harness lacks it |
  | not applicable | it only makes sense in another surface (a terminal UI, a cloud product, an OS the cockpit does not target) |

- **Evidence tags** in the Mechanism column: **(P)** verified by probe (the installed binary's own
  generated schema or `--version`, or a no-turn RPC session against the installed binary); **(S)**
  from source (the SDK's `sdk.d.ts`, generated schema files read as source, or Pi's installed
  `dist/` code and types); **(D)** from official docs (for Pi, the docs shipped in its package);
  **(U)** unverified. Cockpit-state cells are
  from the cockpit's source unless marked **(U)**.
- **Where** abbreviations (code links): [CA](../../electron/main/agent/host/claude/adapter.ts)
  Claude adapter, [CM](../../electron/main/agent/host/claude/mapper.ts) Claude mapper,
  [CH](../../electron/main/agent/host/claude/history.ts) Claude history,
  [XA](../../electron/main/agent/host/codex/adapter.ts) Codex adapter,
  [XM](../../electron/main/agent/host/codex/mapper.ts) Codex mapper,
  [XV](../../electron/main/agent/host/codex/review.ts) Codex `/review` targets,
  [XR](../../electron/main/agent/host/codex/rpc.ts) Codex RPC,
  [XT](../../electron/main/agent/host/codex/trust.ts) Codex trust override,
  [HS](../../electron/main/agent/host/session.ts) host session,
  [HP](../../src/shared/agent/hostProtocol.ts) host protocol,
  [SP](../../src/shared/agent/permissions.ts) permission model,
  [AP](../../src/renderer/agent/AgentPane.tsx) agent pane,
  [SH](../../src/renderer/agent/SessionHeader.tsx) session header and setup panel,
  [PC](../../src/renderer/agent/PendingCards.tsx) approval and question cards,
  [TR](../../src/renderer/agent/Transcript.tsx) transcript,
  [SA](../../src/renderer/agent/SubagentsArea.tsx) subagents area,
  [AL](../../src/renderer/agent/AgentLauncher.tsx) launcher,
  [UL](../../src/renderer/agent/UsageLimits.tsx) usage limits,
  [GR](../../src/renderer/agent/GoalRow.tsx) goal row,
  [BM](../../electron/main/agent/brokerManager.ts) broker manager,
  [PA](../../electron/main/agent/host/pi/adapter.ts) Pi adapter,
  [PM](../../electron/main/agent/host/pi/mapper.ts) Pi mapper,
  [PR](../../electron/main/agent/host/pi/rpc.ts) Pi RPC client and `PI_COMMANDS`,
  [PX](../../electron/main/agent/host/pi/refusal.ts) Pi start refusals,
  [MC](../../src/renderer/agent/modelCommand.ts) typed `/model` (Pi),
  [TK](../../src/renderer/agent/thinkingCommand.ts) typed `/thinking` (Pi),
  [TC](../../src/renderer/agent/threadCommands.ts) typed `/compact` and `/goal`,
  [SC](../../src/renderer/agent/shellCommand.ts) typed `!command` (Codex, Pi),
  [CD](../../src/renderer/agent/cdCommand.ts) typed `/cd` (Claude, Codex; refused elsewhere),
  [RC](../../src/renderer/agent/restartCommand.ts) typed `/restart` (every harness).
  Tests: [CAT](../../electron/main/agent/host/claude/adapter.test.ts),
  [XAT](../../electron/main/agent/host/codex/adapter.test.ts),
  [XRT](../../electron/main/agent/host/codex/review.test.ts),
  [CRT](../../src/renderer/agent/codexReviewDiff.test.tsx) (Codex review, turn diff and summary in the pane),
  [HST](../../electron/main/agent/host/session.test.ts),
  [APT](../../src/renderer/agent/agentPanes.test.tsx),
  [TAT](../../src/renderer/agent/threadActions.test.tsx),
  [CHT](../../electron/main/agent/host/claude/history.test.ts),
  [PAT](../../electron/main/agent/host/pi/adapter.test.ts),
  [PIT](../../electron/main/agent/piManager.test.ts) (Pi through the manager and the real helper),
  [PMT](../../src/renderer/agent/piModel.test.tsx),
  [PCT](../../src/renderer/agent/piControls.test.tsx) (Pi thinking, `/compact`, `/` list, Send now),
  [SET](../../src/renderer/agent/shellEscape.test.tsx) (the shell escape's confirm in the pane),
  [CDT](../../src/renderer/agent/changeDirectory.test.tsx) (the typed `/cd` and its approval in the pane),
  [RCT](../../src/renderer/agent/restartCommand.test.tsx) (the typed `/restart` in the pane).

## Version basis

Inventoried on 2026-12-19 against `main` at `91afde4`.
The [At a glance](#at-a-glance) matrix, the agy column of the comparison and rank 43 are as of 2026-12-29 against
`main` at `e8ed3ace`, from these rows and the code (no harness was run for them).
The Message box keys rows (At a glance, Claude's Turns and input, the comparison) are as of 2026-12-30 against `main`
at `9861d97f` plus that change: the pane's own keys and history, harness independent, from the code and renderer tests.
The Grok rows for the older Cursor agent (its terminal tab, no native start, no list) are as of 2026-12-30 against
`main` at `5640285c` plus that change, from the code and stand-in tests; the older CLI's behaviour is the owner's
probe of build 2026.12.29 (Linux, partly macOS); no real `agent` or `cursor-agent` was run for this document.
The Codex Compact and Goal rows were re-verified on 2026-12-20 against `codex-cli` 0.178.0 (its generated
schema, and a no-turn probe of the goal methods with a throwaway `CODEX_HOME`); the goal resume on 2026-12-22, the
same way.
The Pi section was inventoried on 2026-12-21 against `main` at `1844cc4` plus the Pi model picker change,
from the installed Pi package and a no-turn RPC probe (method in [How to refresh](#how-to-refresh-this-inventory)).
The Pi rows for the thinking level, the `/` list, compact now and Send now (gaps 17, 19, 20, 21) were updated on
2026-12-21 with that change, against Pi 1.10.0 (`agent-session.js`, `rpc-mode.js`, pi-ai `models.js`) and a
no-model probe of `set_thinking_level`, `get_commands`, `compact` on an empty session and `steer` outside a run.
The Claude rows for the output style, advisor, auto-compact window, `dontAsk`, model refusals, lost writes and the
re-listed commands (ranks 7, 8, 13) were updated on 2026-12-21 against SDK 0.3.335 (CLI 2.1.335) and a no-turn probe
(a temporary `CLAUDE_CONFIG_DIR` and `HOME`, signed out): `initializationResult`, `getSettings`, `applyFlagSettings`
of each key, `getContextUsage`, `setPermissionMode('dontAsk')`.
The Codex Review, Turn diff, Reasoning summary and Personality rows (gaps 3, 12, 14) were updated on 2026-12-21
against `codex-cli` 0.178.0: its generated schema, and a no-quota probe (throwaway `CODEX_HOME`, a model provider on
a closed local port) of `review/start`, `turn/start` with `summary`, and `model/list`'s `supportsPersonality`.
The shell escape rows (ranks 15 and 27) were updated on 2026-12-21 against `codex-cli` 0.178.0 and Pi 1.10.0: a
no-quota probe (throwaway `CODEX_HOME`, or a throwaway Pi home with `PI_OFFLINE=1`; a model provider on a closed local
port) of `thread/shellCommand` (idle, during a turn, with `timeoutMs`, interrupted) and of Pi's `bash`, `!!`'s
`excludeFromContext` and `abort_bash`, each with a harmless `echo` or `sleep`, also at Pi's read-only tool level.
The Antigravity surface and agy's ranks 28 to 42 were inventoried on 2026-12-22 against `main` at `2fd788a0` and agy
1.6.1, with no model quota: a signed-in session with no prompt, and the fake-endpoint method for prompts
(see [agy surface probed for the controls](#agy-surface-probed-for-the-controls)).
agy's Auto level (rank 39) was probed on 2026-12-25 against agy 1.6.4 with a real model
(see [agy Auto, probed with a real model](#agy-auto-probed-with-a-real-model)).

| Item | Version | Evidence |
| --- | --- | --- |
| `@anthropic-ai/claude-agent-sdk` (devDependency in `package.json`, pinned in `electron/main/agent/claudeSdk/pin.json`) | 0.3.335 | (S) `package.json` |
| Claude Code CLI that SDK was built against (`claudeCodeVersion`; the app ships no CLI) | 2.1.335 | (S) SDK `package.json` |
| Cockpit Claude floor `CLAUDE_MIN_VERSION` (equal to `claudeCodeVersion`, checked by a test) | 2.1.335 | (S) [claude.ts](../../src/shared/agent/claude.ts) |
| `claude` on the inventory host's PATH (what a session runs) | 2.1.347 | (P) `claude --version` |
| Claude Code command docs read | site as of 2026-12-19 (describes up to 2.1.349) | (D) |
| `codex-cli` on the inventory host | 0.178.0 | (P) `codex --version` |
| Cockpit Codex floor `CODEX_MIN_VERSION` | 0.173.0 | (S) [protocol.ts](../../electron/main/agent/host/codex/protocol.ts) |
| Codex JSON schema (`generate-json-schema`) | 110 ClientRequest, 10 ServerRequest, 88 ServerNotification, 1 ClientNotification | (P) |
| Codex TS (`generate-ts`) | 113 ClientRequest (the 110 plus legacy `getAuthStatus`, `getConversationSummary`, `gitDiffToRemote`), 90 ServerNotification (adds `rawResponse/completed`, `rawResponseItem/completed`) | (P) |
| Codex TS (`generate-ts --experimental`) | 199 ClientRequest (86 experimental-only), experimental-only params on 11 stable methods | (P) |
| Claude SDK surface (`sdk.d.ts`) | 30 `Query` methods, 21 module functions, 70 `query()` options, 40 `SDKMessage` variants, 35 hook events, 54 built-in tool names | (S) |
| `pi` on the inventory host (`@earendil-works/pi-coding-agent`) | 1.10.0 | (P) `pi --version` |
| Cockpit Pi floor `PI_MIN_VERSION` | 1.10.0 | (S) [pi.ts](../../src/shared/agent/pi.ts) |
| Pi RPC surface (`dist/modes/rpc/rpc-types.d.ts`) | 33 `RpcCommand` types, 9 extension UI request methods (4 dialogs, 5 fire-and-forget), 3 extension UI response forms | (S) |
| Pi docs read (shipped in the package) | `rpc.md`, `rpc-commands.md`, `json.md`, `rpc-extension-ui.md`, `slash-commands.md`, `settings.md`, `mcp.md`, `session-format.md`, `cli.md` (`pi --help`) | (D) |
| `agy` on the inventory host (Antigravity CLI, `agy acp`) | 1.6.1 (ACP protocol 1) | (P) `agy --version`, `initialize` |
| Cockpit agy floor `AGY_MIN_VERSION` | 1.5.30 | (S) [agy.ts](../../src/shared/agent/agy.ts) |
| Cockpit Grok floor `GROK_MIN_VERSION` (read from `initialize`'s `_meta.agentVersion`; no grok was run for this inventory) | 2.0.31 | (S) [grok.ts](../../src/shared/agent/grok.ts) |

The Claude docs describe a newer CLI than the SDK's `claudeCodeVersion`, and a session runs whatever
`claude` the host has (at least 2.1.335); a command the docs list may be absent from the host's CLI. The
pane only offers what the running binary lists, so this skew cannot make a command appear that the
binary lacks.

## Claude (Claude Agent SDK)

The CLI is never shipped with the app: a session runs the `claude` on the login PATH of the host it
runs on, at least `CLAUDE_MIN_VERSION` (see "Version check" below). The adapter starts one `query()` with a never-ending prompt iterable (streaming input), applies
controls through `Query` methods, and folds the `SDKMessage` stream into pane events. The binary
loads the user's own settings, skills, hooks, plugins and MCP servers (`settingSources: user,
project, local`); the cockpit writes none of them.

### Sessions and history

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Start a session | `query({prompt, options})` (S) | plumbing | CA `start` | `sessionId` is chosen by the cockpit (`randomUUID`) so a broker can reattach |
| Resume a prior session | option `resume` (S) | control | AL resume list; CA `start` | history replayed first (CH `historyEvents`, last 200 messages); remote reads through the helper |
| Continue the latest session | option `continue` (S) | not offered | | resume by id covers it |
| List prior sessions | `listSessions({dir, limit})` (S) | control | CH `sdkSessions.list`; AL | 50 newest; title = custom title, summary or first prompt |
| Read a session transcript | `getSessionMessages` (S) | plumbing | CH `history` | feeds the resume replay; CHT |
| Session details | `getSessionInfo` (S) | not offered | | |
| Subagent transcripts on disk | `listSubagents`, `getSubagentMessages` (S) | not offered | | live subagents are shown from the stream instead |
| Persist the transcript | option `persistSession: true` (S) | plumbing | CA `start` | entrypoint recorded as `cli` so the terminal's own resume list shows pane sessions |
| Custom transcript store | options `sessionStore`, `sessionStoreFlush`; `importSessionToStore`, `InMemorySessionStore`, `foldSessionSummary` (S) | not offered | | disk transcripts are the record |
| Resume at a message, drop a turn | options `resumeSessionAt`, `resumeDropsTurn` (S) | not offered | | basis for rewind of the conversation |
| Session title for new session | option `title` (S) | not offered | | `/rename` sets it after start |
| Pre-warm the CLI | `prewarm`, `startup` (S) | not offered | | the helper broker already keeps the binary running |
| Reattach after a transport gap | `reinitialize()` (S) | not offered | | broker reattach replays from a sequence number instead (BM) |
| Initialization facts | `initializationResult()` (S) | plumbing | CA `start` | commands, models, permission mode, output styles (`available_output_styles`, `output_style`); `account`, `agents` are read by nobody |
| Session state events | `system/session_state_changed` (S) | plumbing | CA `receive` | `idle` ends a turn; asked for with `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1` |
| Conversation reset | `conversation_reset` (S) | handled by the pane | CM `map` | clears the transcript (`reset` event); `/clear` and a plan-mode exit produce it; `new_conversation_id` is not adopted, so a later `/rename` or Restart may name the old session (U) |
| Transcript writes lost (disk full) | `system/session_writes_lost` (S) | handled by the pane | CM `system` (`writesLost`) | warning notice: the disk error, and that resuming may miss part of the conversation (or that `~/.claude.json` changes were lost); sent as the binary exits, so seen only when it exits on its own while a view consumes |
| Transcript mirror error | `system/mirror_error` (S) | not applicable | | only with a `sessionStore` |
| Worker shutting down | `system/worker_shutting_down` (S) | not applicable | | remote bridge only |
| Stop the session | `close()` (S) | control | CA `stop`, `stopSession` | over a broker `stop` only detaches; the explicit stop ends the binary |

### Turns and input

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Send a message | `SDKUserMessage` on the prompt iterable (S) | control | CA `send`, `PromptQueue` | text, and images where attached (row below); up to 20 waiting in the adapter, 20 in the host queue (HS `QUEUE_LIMIT`) |
| Add to the running turn | `SDKUserMessage.priority: 'next'` (S) | control | CA `steer`; "Send now" on a queued message, Send all now (HS `queue-send-all-now`) | `capabilities.steer`; `now` and `later` priorities not used |
| Queue while a turn runs | host queue (cockpit) | control | HS `queue`, `queue-cancel`, `queue-send-now` | Edit, Cancel, Send now; HST |
| Interrupt the turn | `interrupt()` (S) | control | CA `interrupt`; Interrupt button | declines the turn's pending requests first; the interrupt receipt (`still_queued`) is ignored |
| Feed input from another stream | `streamInput()` (S) | not offered | | the prompt iterable does the same job |
| Streamed text and thinking | option `includePartialMessages`; `stream_event` (S) | handled by the pane | CM `map` | text and thinking deltas |
| Final assistant blocks | `assistant` (S) | handled by the pane | CM `map` | text, thinking, `tool_use`, `server_tool_use`, `mcp_tool_use`; `error` field becomes an error |
| Tool results | `user` with `tool_result`, `tool_use_result` (S) | handled by the pane | CM `map` | `SDKUserMessageReplay` takes the same path |
| Turn result and usage | `result` (S) | handled by the pane | CA `endTurn` | outcome, tokens, cost, context window; `structured_output`, `permission_denials`, `terminal_reason` not shown |
| Local command output | `system/local_command_output` (S) | handled by the pane | CM `system` | output of `/context`, `/usage` and similar shown as a message |
| Retry notice | `system/api_retry` (S) | handled by the pane | CM `system` | notice |
| Informational and notifications | `system/informational`, `system/notification` (S) | handled by the pane | CM `system` | informational only at level `warning` |
| Model refusal | `system/model_refusal_fallback`, `system/model_refusal_no_fallback` (S) | handled by the pane | CM `system`; CA `receive` | warning notice naming the model, the category and the API's explanation (plain text); a session-scope fallback becomes the session's model; `retracted_message_uuids` is not applied, so the refused partial stays in the transcript |
| Prompt suggestions | option `promptSuggestions`; `prompt_suggestion` (S) | not offered | | |
| Structured output | option `outputFormat` (S) | not applicable | | interactive pane |
| Turn and budget caps | options `maxTurns`, `maxBudgetUsd`, `taskBudget` (S) | not offered | | |
| Image or file content in a message | `SDKUserMessage.message` content blocks (S) | control (images: attach, paste, drop) | CA `send`, `promptContent` | `image` blocks (base64) before the text block; documents not offered; see [Images in a prompt](agent-pane-controls.md#images-in-a-prompt) |
| Pasted content | `pasted_content`, `inline_pastes` (S) | not offered | | plain paste goes in as text |
| Message box keys, sent-message recall | none (the cockpit's own) | handled by the pane | `composerKeys/` | command-line editing keys, Up and Ctrl+R over the project's sent messages; nothing reaches the harness but the message sent: [ui-pane-keybindings](ui-pane-keybindings.md) |
| Control request progress | `system/control_request_progress` (S) | not applicable | | only for side questions, which are not offered |

### Permissions and sandbox

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Permission mode `default`, `acceptEdits`, `auto`, `plan`, `bypassPermissions` | `setPermissionMode()`; option `permissionMode` (S) | control | CA `applyMode`; Permissions picker; SP `CLAUDE_PERMISSION_MODES` | binary starts in `default`, then the chosen mode is applied; a report other than asked ends the session; any mode can be the Preferences default, and `auto` is the shipped one (a start mode the binary rejects leaves Ask with a notice); CAT |
| Permission mode `dontAsk` | `setPermissionMode('dontAsk')` (S, P) | control | CA `applyMode`; Permissions picker; SP | "Don't ask": denies anything not already allowed, so it never asks (stricter than `default`); `changed` tone, never `danger`; also a Preferences default. Probed: answers `{mode: 'dontAsk'}` and reports it in `status` |
| Bypass needs an allowed binary | option `allowDangerouslySkipPermissions` (S) | control | CA `start`; helper `allowBypass` | only for a session started in bypass |
| Plan mode entered by the model | tool `EnterPlanMode` (S) | hidden | CA `disallowedTools` | the model cannot enter plan mode on its own; the user can pick `plan` |
| Leave plan mode on approval | tool `ExitPlanMode` (S) | handled by the pane | CA `reportedMode` | returning to the mode before plan is adopted with a notice; unverified live |
| Plan-mode instructions | option `planModeInstructions` (S) | not offered | | |
| Per-MCP-server mode override | `setMcpPermissionModeOverride()` (S) | not offered | | tighten-only (`default`, `auto`) |
| Tool approval callback | option `canUseTool` (S) | control | CA `canUseTool`; PC | Allow once, Allow for this session (session-destination rules only), Deny, Deny and stop the turn |
| Deny with a message | `PermissionResult.message` (S) | control | PC feedback box | `capabilities.denyWithMessage` |
| Permission denied by rules | `system/permission_denied` (S) | handled by the pane | CM `system` | notice |
| Permission prompt routing | options `permissionPromptToolName`, `permissionPrompts` (S) | not offered | | `canUseTool` is the route |
| Allowed, disallowed and aliased tools | options `allowedTools`, `disallowedTools`, `tools`, `toolAliases`, `toolConfig` (S) | plumbing | CA `start` | only `disallowedTools: ['EnterPlanMode']` |
| Sandbox | option `sandbox`; `/sandbox` (S, D) | not offered | | the user's own settings still apply |
| Extra working directories | option `additionalDirectories`; `/add-dir` (S, D) | not offered | | `/add-dir` typed is unverified (U) |
| Settings layers | option `settingSources`, `settings`, `managedSettings`; `resolveSettings`, `filterEscalatingDefaultMode` (S) | plumbing | CA `start` | `user`, `project`, `local` loaded; the pane writes none |
| Write a settings file | `updateSettings('localSettings' or 'userSettings')` (S) | not offered | | writes the harness's config: rule 5 of [the controls rules](agent-pane-controls.md#key-design-rationale) |
| Directory consent | cockpit `agentConsent` | control | [consent.ts](../../electron/main/agent/consent.ts) | per harness and directory, required before any start |

### Models and effort

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Model list | `initializationResult().models` (S) | control | CA `publishModels` | `supportedModels()` itself is not called |
| Change model | `setModel()` (S) | control | CA `setModel`; model picker | `/model` hidden |
| Effort | `applyFlagSettings({effortLevel})` (S) | control | CA `setSetting` | levels per model, no Default row: the level in use, the configured one applied at start ([Effort in use](agent-pane-controls.md#effort-in-use)) |
| Fast mode | `applyFlagSettings({fastMode})` (S) | control | CA `setSetting` | only for models with `supportsFastMode` |
| Read applied settings | `getSettings()` (runtime only, absent from `sdk.d.ts`) (U) | plumbing | CA `readApplied` | guarded by `typeof` |
| Thinking budget and display | `setMaxThinkingTokens()`; options `thinking`, `maxThinkingTokens`, `effort` (S) | not offered | | `setMaxThinkingTokens` is deprecated |
| Fallback model | option `fallbackModel` (S) | not offered | | |
| Output style | `applyFlagSettings({outputStyle})`; `available_output_styles`, `output_style` in `initializationResult()` (S, P); `reloadOutputStyles()` (S) | control | CA `setSetting`; [flagChoices.ts](../../electron/main/agent/host/claude/flagChoices.ts) | Style picker from the binary's list (probed: `default`, `Proactive`, `Concise`, `Explanatory`, `Learning`); flag layer only; `/output-style` stays hidden (it writes local settings); `reloadOutputStyles()` not called |
| Advisor | `applyFlagSettings({advisorModel})`; `/advisor` argument hint (S, D) | control | CA `setSetting`; flagChoices.ts | only when the binary lists `/advisor` (signed in, feature on); its hint `[<model>|...|off]` is the list; Off sends `null`, as Claude's own thin client does; `/advisor` stays hidden. Not seen live: the probe ran signed out, where the binary lists no `/advisor` (U) |
| Auto-compact window | `applyFlagSettings({autoCompactWindow})`; `/autocompact` (S, D, P) | control | CA `setSetting`, `refreshContext`; flagChoices.ts | "Compact at" picker, only when the binary lists `/autocompact`; sizes 100K, 200K, 500K are the pane's (the binary has no list), plus the settings value ("Auto"); flag layer only, `/autocompact` (user settings) stays hidden. Probed: the flag layer keeps a size of at least 100K and drops a smaller one, but `getContextUsage` did not report it before a turn, so the next turn's report is checked and a size Claude did not use is told (U) |
| Ultracode | `applyFlagSettings({ultracode})` (S) | not offered | | |
| Main-thread agent | option `agent`; flag key `agent` (S) | not offered | | |
| Betas | option `betas` (S) | not offered | | |

### Tools and approvals

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Tool calls as rows | `tool_use` blocks (S) | handled by the pane | CM `toolItem` | `Bash` → command, `Edit`/`Write`/`NotebookEdit` → file change, `WebSearch`/`WebFetch` → web, `Task`/`Agent` → subagent |
| Tool progress | `tool_progress` (S) | handled by the pane | CM `map` | elapsed seconds |
| Tool use summaries | `tool_use_summary` (S) | not offered | | |
| Questions to the user | tool `AskUserQuestion` through `canUseTool` (S) | control | CA `canUseTool`; PC | multi-select and free text |
| Type an approved command at a terminal | cockpit hand-off | control | PC; [handoff.ts](../../src/renderer/workspace/handoff.ts) | one checked line, pasted, never run |
| In-process SDK tools | `createSdkMcpServer`, `tool` (S) | not offered | | |
| User dialogs | options `onUserDialog`, `supportedDialogKinds` (S) | not offered | | |
| Seed the read cache | `seedReadState()` (S) | not applicable | | for hosts that edit context |
| Tool name lists | `BUILTIN_TOOL_NAMES`, `LEGACY_TOOL_NAME_ALIASES` (S) | not offered | | |
| Usage-limit message prefixes | `USAGE_LIMIT_ERROR_PREFIXES`, `USAGE_TRANSITION_PREFIXES`, `USAGE_WARNING_PREFIXES`, `ORG_POLICY_LIMIT_PREFIXES` (S) | not offered | | errors show as text |
| Denied-model matcher | `matchDeniedModels` (S) | not offered | | |

### Plans, tasks and subagents

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Plan (todo list) | tool `TodoWrite` (S) | handled by the pane | CM `map` → `plan` event | |
| Subagent runs | `Task`/`Agent` tool items, `parent_tool_use_id` (S) | handled by the pane | CM; SA | nested items and the Subagents area |
| Task lifecycle | `system/task_started`, `task_updated`, `task_progress`, `task_notification` (S) | handled by the pane | CM `system` | background subagents stay running until their task ends; unverified live |
| Background task set | `system/background_tasks_changed` (S) | plumbing | CA `receive` | level signal of live background tasks; ambient ones left out; tells Interrupt which agents and workflows to stop |
| Stop one task or subagent | `stopTask()`; option `perTaskStopAffordance` (S) | control | CA `stopSubagent`, `interrupt`; SA "Stop this subagent" | `perTaskStopAffordance: true` declared at initialize; Interrupt then stops the background agents and workflows the pane shows no Stop for; see [ui-subagents-area.md](ui-subagents-area.md#stopping-one-subagent); CAT |
| Background running work (Ctrl+B) | `backgroundTasks(toolUseId?)` (S) | not offered | | |
| Subagent text forwarding | options `forwardSubagentText`, `agentProgressSummaries` (S) | not offered | | |
| Custom subagent definitions | option `agents` (`AgentDefinition`) (S) | not offered | | the user's own agents load from settings |
| List subagent types | `supportedAgents()`; `initializationResult().agents` (S) | not offered | | `/agents` hidden |
| Goal | `/goal` (D); tool `SetGoal` in `BUILTIN_TOOL_NAMES` (S) | typed command if the binary lists it (U) | CM `toAgentCommands` | not in `SETTINGS_COMMANDS`; listing in 2.1.335 not probed |

### MCP, skills, plugins and hooks

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| MCP server status | `mcpServerStatus()` (S) | control | CA `watchMcp`; SH setup panel | names and states only, never env or headers |
| Reconnect, enable, disable a server | `reconnectMcpServer()`, `toggleMcpServer()` (S) | control | CA `mcpAction`; SH | `/mcp` hidden; `capabilities.mcpControl` |
| Replace session servers | `setMcpServers()`; options `mcpServers`, `mcpServersDelivery`, `strictMcpConfig` (S) | not offered | | user config only |
| MCP app UI resources | `readMcpResource()` (S) | not offered | | untrusted HTML; alpha |
| MCP elicitation (form or URL) | option `onElicitation`; `system/elicitation_complete` (S) | control | CA `onElicitation`, `elicit` | a form is a question card checked against its schema; a URL is an open-in-browser card showing the checked full address, its host and a punycode warning apart from the server's text (`shell.openExternal`; https, or loopback http for a session on this computer); any other mode or shape is declined; see [agent-pane-controls.md](agent-pane-controls.md#mcp-sign-in-and-input) |
| MCP server sign-in | `/mcp` OAuth (D) | not available | | the SDK has no sign-in call; a server can ask through a URL elicitation; listed as unsupported in setup |
| Rejected servers | cockpit reads user settings | handled by the pane | [rejected.ts](../../electron/main/agent/host/claude/rejected.ts) | listed under "not loaded" |
| Skills | `init.skills`; `supportedCommands()` (S) | typed command | CA `receive`; CM `toAgentCommands` | count in setup; bundled skills keep working (hide by name, not `builtin`) |
| Reload skills | `reloadSkills()`; `/reload-skills` (S, D) | typed command if listed (U) | | the method itself is not called |
| Restrict skills | option `skills` (S) | not offered | | |
| Plugins | `init.plugins`, `init.plugin_errors` (S) | handled by the pane | CA `receive`; SH | names and load errors |
| Load extra plugins | option `plugins`, `pluginDelivery` (S) | not offered | | |
| Reload plugins | `reloadPlugins()`; `/reload-plugins` (S, D) | typed command if listed (U) | | |
| Plugin install progress | `system/plugin_install` (S) | not offered | | |
| Hooks (user's) | loaded from settings (S) | plumbing | CA `start` | not counted in setup (Codex is) |
| Hook callbacks | option `hooks` for the 35 `HOOK_EVENTS` (PreToolUse, PostToolUse, PostToolUseFailure, PostToolBatch, Notification, UserPromptSubmit, UserPromptExpansion, SessionStart, SessionEnd, Stop, StopFailure, Interrupt, SubagentStart, SubagentStop, PreCompact, PostCompact, PreModelSwitch, PostModelSwitch, PermissionRequest, PermissionDenied, Setup, TeammateIdle, TaskCreated, TaskCompleted, Elicitation, ElicitationResult, ConfigChange, WorktreeCreate, WorktreeRemove, InstructionsLoaded, CwdChanged, FileChanged, DirectoryAdded, MessageDisplay, PreSkillShellCommand) (S) | not offered | | the cockpit registers no hooks |
| Hook activity | `system/hook_started`, `hook_progress`, `hook_response`; option `includeHookEvents` (S) | handled by the pane | CM `system` | only a failed `hook_response` shows (notice) |
| Memory files (CLAUDE.md) | `getContextUsage().memoryFiles` (S) | handled by the pane | CA `refreshContext`; SH | instruction files listed in setup |
| Memory recall | `system/memory_recall` (S) | not offered | | |

### Context, usage, limits and account

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Token usage and cost | `result.usage`, `total_cost_usd`, `modelUsage` (S) | handled by the pane | CA `endTurn` | usage meter |
| Context fill | `getContextUsage()` (S) | handled by the pane | CA `refreshContext` | after every turn |
| Plan rate limits | `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET()` (S) | handled by the pane | CA `refreshLimits`; UL | experimental; looked up by name |
| Rate-limit events | `rate_limit_event` (S) | handled by the pane | CM `map` | notice when not `allowed` |
| Thinking token estimate | `system/thinking_tokens` (S) | not offered | | |
| Compaction | `/compact`; `system/compact_boundary` (S, D) | typed command | CM `system` | "Conversation compacted" notice |
| Account info | `accountInfo()`; `initializationResult().account` (S) | not offered | | |
| Sign-in state | `auth_status` (S); `claude auth status --json` | handled by the pane | CM; CA `cliAuth` | signed-out notice and probe |
| Status items (`harness.yaml`) | cockpit | control | [limitItems.ts](../../src/shared/agent/limitItems.ts) | see [agent-pane-controls.md](agent-pane-controls.md) "Current inventory" |

### Session management

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Rename | `renameSession()` (local), helper `agent-rename` (remote) (S) | handled by the pane (`/rename`) and the tab strip's rename, one call | AP `send`; [renameAgentTab.ts](../../src/renderer/agent/renameAgentTab.ts); CA `rename` | names the tab and the session with one cleaned title (`src/shared/agent/sessionTitle.ts`; the helper replays its fixture); a session that keeps its own name leaves the tab renamed and says why; a session with no transcript takes the name when a turn ends; APT, CAT |
| Fork | `forkSession()`; option `forkSession` with `resume` (S) | control | BM `fork`; helper `forkFrom`; SH Fork | a new tab and session id from the whole conversation, same directory, consent and permissions; `resumeSessionAt` not used; see [agent-pane-controls.md](agent-pane-controls.md#fork-and-stopping-one-subagent) |
| Archive, unarchive, delete | `archiveSession`, `unarchiveSession`, `deleteSession` (S) | control (local) | AL resume list ("Show archived", Archive, Unarchive, Delete… with a confirm); CH `sdkSessions.action`; [sessionActions.ts](../../electron/main/agent/sessionActions.ts) | this machine only (no remote: the SDK's own mark and deletion records); `dir` reaches every git worktree of the repository, so never a session held anywhere in the profile; delete confirmed in main's own dialog |
| Tag | `tagSession` (S) | not offered | | |
| Rewind files (checkpoints) | option `enableFileCheckpointing`; `rewindFiles()` (S) | control | CA `rewind`, `probeCheckpoints`; [rewind.ts](../../electron/main/agent/rewind.ts); helper `claudeFixedEnv`; TR Rewind… | files only (the conversation is not rewound; files are put back, and those created after the message deleted); checkpointing on for every start (also over the helper, so backups are written on a remote host; a user's own `fileCheckpointingEnabled: false` does not apply, probed); dry run, main's own confirm, files inside the consented root; see [agent-pane-controls.md](agent-pane-controls.md#rewind) |
| Restart in place | cockpit | control (Restart on a pane that is not running) and handled by the pane (a typed `/restart` on a running one) | AP `restart`, `reload`; BM `restart`, `reload`; RC | resumes the same session id; `/restart` stops the running binary first, only while nothing is under way (a background subagent included), and starts it again at the session's own mode, model and effort; a session with no conversation starts a new one in the same tab; see [Restart in place](agent-pane-controls.md#restart-in-place); RCT |
| Remembered sessions after reconnect | cockpit | handled by the pane | [restore.ts](../../electron/main/agent/restore.ts) | see [unified-tabs.md](unified-tabs.md) "Remembered sessions" |

### Files and attachments

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Images and documents in a prompt | message content blocks (S) | control (images only) | CA `send` | PNG, JPEG, GIF, WebP; documents not offered; see [Images in a prompt](agent-pane-controls.md#images-in-a-prompt) |
| `@` file mention | terminal picker (D); text `@path` expanded by the CLI at turn start unless `client_composed: true` (S: `sdk.d.ts` `clientComposed`) | control | AP `useFileMentions`; the helper's `agent-files` | the session directory's files, searched by the helper (never through a link, no dot-names but `.github` and three git/editor files, no colon); the chosen path goes into the text as `@path`, which the CLI then reads into the prompt (the cockpit does not set `client_composed`); residuals in the design; see [agent-pane-controls.md](agent-pane-controls.md#file-mentions) |
| Read a file through the session | `readFile()` (S) | not offered | | the Content viewer reads files directly |
| Files persisted | `system/files_persisted` (S) | not offered | | |
| File links in replies | cockpit | handled by the pane | [ARCHITECTURE.md](../ARCHITECTURE.md) "Link routing (single authority)" | any existing file opens (outside the project as an external file); other schemes refused |

### Shell escape and terminal-UI features

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| `!` bash mode | terminal UI (D) | not available | | in the SDK a leading `!` is message text (U) |
| Shift+Tab mode cycle | terminal UI (D) | control | Permissions picker | |
| Esc-Esc rewind, message edit | terminal UI (D) | not offered | | |
| Ctrl+B background | terminal UI; `backgroundTasks()` (D, S) | not offered | | |
| Side question `/btw` | terminal UI (D) | not offered | | |
| Vim mode, themes, status line | terminal UI (D) | not applicable | | |

### Config

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Working directory | option `cwd` (S) | plumbing | CA `start` | the consented, resolved root |
| Move the session's directory | `Query.setCwd` → control request `set_cwd` (runtime only, not in the SDK's types; binary 2.1.335, D) | handled by the pane (`/cd`) | CA `changeDirectory`, `BrokerAgentManager.changeDirectory` | moves the session and its transcript, then main restarts it in the new directory resuming it; `needs_trust` is refused, never accepted (accepting writes Claude's config); see [Change directory](agent-pane-controls.md#change-directory) |
| Environment | option `env` (S) | plumbing | CA `start` | process env plus two flags |
| System prompt | option `systemPrompt` (S) | plumbing | CA `start` | `claude_code` preset, no `append`: extra instructions at start are [rank 43](#gaps-worth-building) |
| Binary path, runtime | options `pathToClaudeCodeExecutable`, `executable`, `executableArgs`, `extraArgs`, `spawnClaudeCodeProcess` (S) | plumbing | CA `start` | always the bare `claude` (`CLAUDE_EXECUTABLE`), which the SDK never runs: the broker's process is the view, and the helper runs the host's own `claude` from its login PATH; the app ships no CLI (without a path the SDK would look for its own platform package and throw) |
| Version check | `claude --version` against `CLAUDE_MIN_VERSION`, the SDK's `claudeCodeVersion` (S) | plumbing | helper `checkClaude`; CA `probe` | refused before any broker exists, in plain words naming the host (`claudeRefusal`); this computer's launcher greys Claude out below the floor |
| Abort and timeouts | options `abortController`, `loadTimeoutMs` (S) | not offered | | |
| Project config root | option `projectConfigRoot` (S) | not offered | | |
| Debug output | options `debug`, `debugFile`, `stderr` (S) | not offered | | stderr is ignored |
| Verbatim prompts | option `verbatimPrompts` (S) | not offered | | |

### Claude Code slash commands

What the pane offers is the binary's own list (`supportedCommands()` after `system/init`, and
`commands_changed`), minus `NEVER_OFFERED` (`exit`, `login`, `logout`, `plan`, `ultraplan`), the
binary's `terminal_slash_commands`, and `SETTINGS_COMMANDS` (CM). The SDK's `builtin` flag also
marks bundled skills, so filtering is by name. Which built-ins 2.1.335 lists was not re-probed; the
earlier no-quota probe recorded in [agent-pane-controls.md](agent-pane-controls.md) saw
`/compact`, `/clear`, `/context`, `/usage`, `/init` listed. Rows below cover every command in the
docs (D).

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Compact, clear, context, usage (`/cost`, `/stats`), init | `/compact`, `/clear`, `/context`, `/usage`, `/cost`, `/stats`, `/init` (D) | typed command | CM `toAgentCommands` | aliases depend on the binary's list (U) |
| Rename | `/rename` (D) | handled by the pane | AP `send` | never sent to the harness |
| Model, effort, fast | `/model`, `/effort`, `/fast` (D) | hidden | CM `SETTINGS_COMMANDS` | controls exist |
| MCP | `/mcp` (D) | hidden | CM `SETTINGS_COMMANDS` | setup-panel buttons |
| Output style, advisor, autocompact | `/output-style`, `/advisor`, `/autocompact` (D) | hidden | CM `SETTINGS_COMMANDS` | controls exist (Style, Advisor, Compact at); typed, `/output-style` and `/autocompact` would write a settings file |
| Terminal dialogs and display | `/config`, `/color`, `/focus`, `/heapdump` (D) | hidden | CM `SETTINGS_COMMANDS` | |
| Import, agents, auto-mode setup, credits | `/import`, `/agents`, `/auto-mode-setup`, `/usage-credits`, `/extra-usage` (D) | hidden | CM `SETTINGS_COMMANDS` | each needs its own decision |
| Design commands | `/design-consent`, `/design-revoke` (removed in 2.1.349) (D) | hidden | CM `SETTINGS_COMMANDS` | |
| Internal plumbing | `__remote-workflow`, `workflow-launch-exec` | hidden | CM `SETTINGS_COMMANDS` | |
| Plan mode, sign-in, exit | `/plan`, `/ultraplan` (removed), `/login`, `/logout`, `/exit` (D) | hidden | CM `NEVER_OFFERED` | plan is a Permissions choice |
| Goal | `/goal` (D) | typed command if listed (U) | | Claude Code has goals too |
| Review and other bundled skills | `/code-review` (`/review`, `/ship:review`), `/security-review`, `/simplify`, `/loop`, `/batch`, `/debug`, `/doctor`, `/claude-api`, `/claude-approvals`, `/claude-in-chrome`, `/dataviz`, `/design`, `/design-sync`, `/eval-builder`, `/fewer-permission-prompts`, `/motion`, `/run`, `/run-skill-generator`, `/verify`, `/ship`, `/steward`, `/slides`, `/whiteboard`, `/update-config`, `/workflow-authoring`, `/plugin-authoring`, `/artifact-capabilities`, `/artifact-diagramming`, `/deep-research`, `/skill-doctor` (D) | typed command if listed (U) | CM `toAgentCommands` | skills, not settings |
| Session actions | `/branch`, `/fork`, `/subtask`, `/rewind`, `/resume`, `/recap`, `/export`, `/copy`, `/diff`, `/btw`, `/tasks`, `/workflows`, `/list-agents`, `/add-dir`, `/memory`, `/hooks`, `/permissions`, `/skills`, `/plugin`, `/reload-skills`, `/reload-plugins`, `/status`, `/notifications`, `/help`, `/sandbox`, `/rate-limit-options`, `/insights`, `/team-onboarding` (D) | typed command if listed and not terminal-bound (U) | CM `toAgentCommands` | many open dialogs: the binary's `terminal_slash_commands` hides those it tags |
| Change directory | `/cd` (`local-jsx`, a terminal dialog unavailable over the SDK, D) | handled by the pane | AP `send`, CA `changeDirectory` | the binary's own is hidden; the pane's `/cd` moves the session through `set_cwd` and restarts it there (see Config, "Move the session's directory") |
| Restart | `/restart` (the CLI's own, a terminal-UI reload, D) | handled by the pane | RC; AP `send`; BM `reload` | the pane's `/restart` replaces a listed `restart` in the `/` list and is never sent to the binary: it stops the binary and resumes the session in a new one in the same tab (see [Restart in place](agent-pane-controls.md#restart-in-place)); RCT |
| Cloud, account and product | `/access`, `/artifacts`, `/autofix-pr`, `/background`, `/schedule`, `/teleport`, `/remote-control`, `/remote-env`, `/desktop`, `/ultrareview`, `/web-setup`, `/install-github-app`, `/install-slack-app`, `/chrome`, `/ide`, `/mobile`, `/upgrade`, `/passes`, `/privacy-settings`, `/project`, `/tags`, `/setup-bedrock`, `/setup-vertex`, `/bug`, `/feedback`, `/changelog`, `/stop`, `/stickers`, `/buddy`, `/radio`, `/powerup` (D) | not applicable | | terminal or cloud product features; shown only if the binary lists them untagged (U) |
| Terminal display | `/theme`, `/tui`, `/vim` (removed), `/voice`, `/keybindings`, `/terminal-setup`, `/statusline`, `/scroll-speed` (D) | not applicable | | |
| Removed | `/pr-comments` (D) | not available | | |
| Re-listed commands | `commands_changed` re-list (S) | typed command | CM `system` | the init message's `terminal_slash_commands` filter is re-applied to every re-list (fixed; it used to let tagged commands reappear) |

## Codex (`codex app-server`)

The adapter speaks newline-delimited JSON-RPC to `codex app-server` (local child or the helper's
broker), sends `initialize` with `capabilities.experimentalApi: true` (XR `initialize`), starts or
resumes one thread with a process-only trust override (XT), and sends each message as a
`turn/start`. Experimental methods and fields are marked **exp**; because the cockpit opts in to the
experimental API they are callable, but they may change without notice.

### Sessions and history

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Handshake | `initialize` (`clientInfo`, `capabilities`), notification `initialized` (P) | plumbing | XR `initialize` | |
| Start a thread | `thread/start` (`model`, `modelProvider`, `serviceTier`, `cwd`, `approvalPolicy`, `approvalsReviewer`, `sandbox`, `config`, `serviceName`, `baseInstructions`, `developerInstructions`, `personality`, `ephemeral`, `sessionStartSource`, `threadSource`; exp: `permissions`, `dynamicTools`, `environments`, `multiAgentMode`, `historyMode`, `projectId`, ...) (P) | plumbing | XA `start` | sends `cwd`, `approvalPolicy`, `approvalsReviewer`, `sandbox` only |
| Resume a thread | `thread/resume` (`threadId`, the start fields, `excludeTurns`; exp: `history`, `initialTurnsPage`, `path`, `permissions`) (P) | control | AL; XA `resumeThread` | single writer: a thread held elsewhere is refused (`THREAD_IN_USE_MESSAGE`); XAT |
| List threads | `thread/list` (`cwd`, `limit`, `sortKey`, `sortDirection`, `archived`, `searchTerm`, `sourceKinds`, ...) (P) | control | XA `listSessions`; AL | 50 newest by `updated_at` |
| Read history (paged) | `thread/items/list` (`threadId`, `turnId`, `cursor`, `limit`, `sortDirection`, `deferOutput`) (P) | control | XA `readHistory`, `earlierHistory` | pages of 200 items, newest first (`cursor` = the previous `nextCursor`), until 200 rows, the thread's start or 5 pages; the notice that older items remain offers "Show earlier items" (`capabilities.earlierHistory`, op `earlier-history`); see [agent-pane-controls.md](agent-pane-controls.md#codex-history-on-resume-and-show-earlier-items) |
| Read a whole thread | `thread/read` (`threadId`, `includeTurns`) (P) | plumbing | XA `readHistory` | fallback for a codex without the paged read: the newest items that make 200 rows (at most 1000 items), notice text only |
| List turns | `thread/turns/list` (P) | not offered | | |
| Loaded threads | `thread/loaded/list` (P) | not offered | | |
| Stop receiving a thread | `thread/unsubscribe` (P) | not offered | | the adapter closes the process instead |
| Inject raw items | `thread/inject_items` (P) | not offered | | raw Responses API items |
| Git metadata | `thread/metadata/update` (`gitInfo`) (P) | not offered | | |
| Legacy summary | `getConversationSummary` (TS only, v1) (P) | not offered | | |
| Thread lifecycle events | `thread/started`, `thread/status/changed`, `thread/closed`, `thread/archived`, `thread/unarchived`, `thread/deleted`, `thread/reverted`, `thread/readState/changed`, `thread/name/updated`, `thread/project/updated`, `project/changed` (P) | plumbing / not offered | XA `notification` | `thread/started` tracks child threads; `thread/status/changed` and `thread/reverted` ignored; the rest dropped |
| Experimental thread surfaces | exp: `thread/search`, `thread/search/cancel`, `thread/search/stream`, `thread/search/stream/cancel`, `thread/searchOccurrences`, `thread/timeline/list`, `thread/metadata/list`, `thread/items/read`, `thread/images/read`, `thread/readState/update`, `thread/sample`, `thread/sample/cancel`, `thread/prediction/request`, `rollout/compress`, `project/create`, `project/delete`, `project/import`, `project/list`, `project/move`, `project/read`, `project/update`; notifications `thread/search/partial`, `thread/sample/textDelta`, `thread/prediction/updated` (P) | not offered | | |

### Turns and input

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Send a message | `turn/start` (`threadId`, `input`, `model`, `effort`, `serviceTier`, `serviceTierForTurn`, `summary`, `approvalPolicy`, `approvalsReviewer`, `sandboxPolicy`, `cwd`, `disabledPluginIds`, `clientUserMessageId`, `turnTrigger`, `parentTurnId`, `rootTurnId`, `toolOutput`; exp: `collaborationMode`, `permissions`, `additionalContext`, `environments`, `multiAgentMode`, ...) (P) | control | XA `send` | sends `input`, `model`, `effort`, `serviceTier`, `summary` (once chosen), and permission changes |
| Input kinds | `UserInput`: `text`, `image`, `localImage`, `audio`, `localAudio`, `skill`, `mention` (P) | control (`text`, `skill`, `image`) | XA `send`, `steer` | `/name` matching an enabled skill becomes a `skill` input; an attached image is an `image` input with a `data:` URL; `localImage`, audio and `mention` not offered (an `@` file mention is `@path` text, see [agent-pane-controls.md](agent-pane-controls.md#file-mentions)) |
| Add to the running turn | `turn/steer` (`expectedTurnId`, `input`) (P) | control | XA `steer`; "Send now", Send all now | |
| Interrupt | `turn/interrupt` (P) | control | XA `interrupt`, `stopSubagent` | also used to stop a child thread looser than the session, and one subagent (SA "Stop this subagent") |
| Turn events | `turn/started`, `turn/completed` (P) | handled by the pane | XA `notification` | |
| Message and reasoning streams | `item/agentMessage/delta`, `item/reasoning/summaryTextDelta`, `item/reasoning/textDelta` (P) | handled by the pane | XA `notification` | `item/reasoning/summaryPartAdded` dropped |
| Errors and warnings | `error`, `warning`, `configWarning`, `deprecationNotice`, `model/rerouted` (P) | handled by the pane | XA `notification` | notices; `guardianWarning`, `model/verification`, `model/safetyBuffering/updated`, `turn/moderationMetadata` dropped |
| Raw response events | `rawResponseItem/completed`, `rawResponse/completed` (TS only) (P) | not offered | | |
| Fuzzy file search | `fuzzyFileSearch` (TS only); exp: `fuzzyFileSearch/sessionStart`, `fuzzyFileSearch/sessionUpdate`, `fuzzyFileSearch/sessionStop`; notifications `fuzzyFileSearch/sessionUpdated`, `fuzzyFileSearch/sessionCompleted` (P) | not offered | | probed: follows a linked directory out of the root and lists `.git` internals, so `@` mentions use the helper's `agent-files` instead |
| Experimental turn controls | exp: `turn/settings/update`, `thread/settings/update`, `thread/queue/add`, `thread/queue/delete`, `thread/queue/list`, `thread/queue/reorder`, `thread/queue/start`, `thread/queue/update`, notification `thread/queue/changed` (P) | not offered | | the cockpit queues in HS |
| Realtime voice | exp: `thread/realtime/start`, `thread/realtime/stop`, `thread/realtime/list`, `thread/realtime/listVoices`, `thread/realtime/appendAudio`, `thread/realtime/appendSpeech`, `thread/realtime/appendText`; notifications (exp) `thread/realtime/started`, `thread/realtime/itemAdded`, `thread/realtime/item/started`, `thread/realtime/item/transcript/delta`, `thread/realtime/item/completed`, `thread/realtime/transcript/delta`, `thread/realtime/transcript/done`, `thread/realtime/outputAudio/delta`, `thread/realtime/sdp`, `thread/realtime/error`, `thread/realtime/closed` (P) | not offered | | |
| Message box keys, sent-message recall | none (the cockpit's own) | handled by the pane | `composerKeys/` | as for Claude: the pane's line editor and the project's sent messages, nothing reaches the harness but the message sent |

### Permissions and sandbox

Enums (P): `AskForApproval` = `untrusted`, `on-request`, `never`, or `granular` (sandbox approval,
rules, skill approval, request permissions, MCP elicitations); `SandboxMode` = `read-only`,
`workspace-write`, `danger-full-access`; `SandboxPolicy` = `dangerFullAccess`, `readOnly`,
`externalSandbox`, `workspaceWrite` (roots, network, tmp exclusions); `ApprovalsReviewer` =
`user`, `auto_review`, `guardian_subagent` (legacy alias).

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Permission presets (Ask, Auto-review, Full Access, Read Only) | `approvalPolicy`, `sandbox`, `approvalsReviewer` on start/resume; `sandboxPolicy` etc. on `turn/start` (P) | control | XA `permissionSettings`; SP `CODEX_PRESETS` | values matching none show as `Custom (...)`; any preset can be the Preferences default; Auto-review is the shipped one (in force unconfirmed where a new profile's first file or the one-time conversion wrote it; a confirm to go back to it), a codex without `auto_review` runs Ask for approval with a notice; XAT |
| Granular approval policy | `AskForApproval.granular` (P) | not offered | | shows as `Custom` if reported (U) |
| External sandbox | `SandboxPolicy.externalSandbox` (P) | not offered | | ranks looser than every known sandbox |
| Applied settings report | `thread/settings/updated` (P) | handled by the pane | XA `notification` | a looser report ends the session; a stricter one is adopted |
| Named permission profiles | `permissionProfile/list`, `activePermissionProfile` in responses (stable in 0.178); `permissions` param on start/resume/fork/turn (exp) (P) | not offered | | correction: only the selection param is experimental |
| Approve a guardian-denied action | `thread/approveGuardianDeniedAction` (P) | not offered | | Codex's `/approve` |
| Auto-review events | `item/autoApprovalReview/started`, `item/autoApprovalReview/completed`, `autoApprovalReview/strictReviewRequired` (P) | not offered | | dropped |
| Windows sandbox | `windowsSandbox/setupStart`, `windowsSandbox/readiness`, notifications `windowsSandbox/setupCompleted`, `windows/worldWritableWarning` (P) | not applicable | | |
| Config requirements | `configRequirements/read` (P) | not offered | | |
| Project trust | `config/read` plus a process-only `-c projects=...` override (P) | plumbing | XA `trustPlan`; XT | no trust is written; a change is reported, never reverted |

### Models and effort

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Model list | `model/list` (`modelProvider`, `cursor`, `limit`, `includeHidden`) (P) | control | XA `loadListings` | hidden models skipped |
| Change model | `model` on `turn/start` (P) | control | XA `setModel` | from the next message |
| Reasoning effort | `effort` on `turn/start`; `supportedReasoningEfforts` (P) | control | XA `currentSettings` | no Default row: the level in use, `model_reasoning_effort` from `config/read` ([Effort in use](agent-pane-controls.md#effort-in-use)) |
| Speed tier | `serviceTier` on `turn/start`; `serviceTiers` (P) | control | XA `currentSettings` | Standard (`default`) plus the model's tiers; `service_tier` from `config/read` |
| Reasoning summary | `summary` (`auto`, `concise`, `detailed`, `none`) on `turn/start`; `summary` in `thread/settings/updated`; `model_reasoning_summary` from `config/read` (P) | control (Reasoning summary picker, a model with reasoning efforts only) | XA `currentSettings`, `levelsToSend`; XAT "CodexAdapter reasoning summary" | the value in use: chosen here, else reported, else, on a new thread only, configured (codex applies its own config to a new thread; a resumed one keeps what it recorded), else `Auto (not reported)`; a choice is sent once (codex keeps it); a value outside the four is refused by codex as -32600 "unknown variant" (probed) and never sent; nothing written to config |
| Personality | `personality` (`none`, `friendly`, `pragmatic`) on `turn/start` (and start/resume); `supportsPersonality` of `model/list` (P) | not offered (decided) | | deprecated in 0.178 ("`friendly` and `pragmatic` no longer select a style"; `supportsPersonality` "always false", probed: every listed model false): a picker would change nothing |
| Instructions | `baseInstructions`, `developerInstructions` on start and resume (P) | not offered | | `developerInstructions` is [rank 43](#gaps-worth-building); `baseInstructions` replaces Codex's own prompt |
| Model providers | `modelProvider/list`, `modelProvider/capabilities/read`, `modelProvider/config/write`, `modelProvider/default/set`, `account/gatewayOAuth/read`, `account/gatewayOAuth/login`, `account/gatewayOAuth/cancel`, notifications `account/gatewayOAuth/changed`, `modelProvider/authRecoveryStarted`, `modelProvider/authRecoveryCompleted` (P) | not offered | | the two writes change Codex config |
| Experimental features | `experimentalFeature/list`, `experimentalFeature/enablement/set` (P) | not offered | | enablement writes config |
| Collaboration (plan) mode | exp: `collaborationMode/list`; `collaborationMode` on `turn/start` (P) | not offered | | listed as unsupported in setup ("plan mode") |

### Tools and approvals

`ThreadItem` kinds (P) and how they show: `agentMessage` → message, `reasoning` → reasoning,
`commandExecution` → command, `fileChange` → file change, `mcpToolCall` and `dynamicToolCall` →
tool, `collabAgentToolCall` → subagent (spawn) or tool (wait, message, close), `subAgentActivity` →
subagent, `webSearch` → web, `contextCompaction` → notice, `enteredReviewMode` → tool ("Code review:
<what>"), `exitedReviewMode` → tool ("Code review finished", the review text as plain-text detail; codex follows
it with an `agentMessage`, probed); `userMessage` (the host shows the user's text itself), `plan`, `hookPrompt`,
`imageView`, `imageGeneration`, `sleep`, `functionCallOutput` → not shown (XM `mapItem`).

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Command approval | server request `item/commandExecution/requestApproval` (P) | control | XA `serverRequest`; PC | accept, acceptForSession, decline, cancel; network and stdin requests titled as such |
| Exec-policy and network amendments | `acceptWithExecpolicyAmendment`, `applyNetworkPolicyAmendment` decisions (P) | not offered | | they persist rules |
| File-change approval | `item/fileChange/requestApproval` (P) | control | XA `serverRequest` | changes that were not reported cannot be allowed |
| Extra permissions | `item/permissions/requestApproval` (P) | control | XA `serverRequest` | grant for turn or session, deny |
| Questions | `item/tool/requestUserInput` (P) | control | XA `serverRequest`; PC | `isSecret` masked; `autoResolutionMs` ignored |
| MCP tool-call approval | `mcpServer/elicitation/request` with `codex_approval_kind: mcp_tool_call` (P) | control | XA `serverRequest` | Allow once or Deny; `persist` never offered |
| Other MCP elicitations | `mcpServer/elicitation/request` (form, URL) (P) | control | XA `serverRequest`, `elicit` | form: a question card checked against its schema; URL: an open-in-browser card showing the checked full address, its host and a punycode warning apart from the server's text; `openai/form` and `openaiForm` offered for Decline only; see [agent-pane-controls.md](agent-pane-controls.md#mcp-sign-in-and-input) |
| Dynamic tool call | `item/tool/call` (P) | not applicable | | the cockpit registers no dynamic tools; an arrival is an unsupported card |
| Legacy v1 approvals | `applyPatchApproval`, `execCommandApproval` (P) | not applicable | | unsupported card |
| Auth token refresh | `account/chatgptAuthTokens/refresh` (P) | not applicable | | only for externally managed tokens; declined |
| Attestation | `attestation/generate` (P) | not applicable | | declined |
| Request resolved elsewhere | `serverRequest/resolved` (P) | handled by the pane | XA `notification` | |
| Item stream | `item/started`, `item/completed` (P) | handled by the pane | XA; XM | |
| Command output | `item/commandExecution/outputDelta` (P) | handled by the pane | XA | `item/commandExecution/terminalInteraction` dropped |
| Patch updates | `item/fileChange/patchUpdated` (P) | handled by the pane | XA | `item/fileChange/outputDelta` dropped |
| MCP tool progress | `item/mcpToolCall/progress` (P) | not offered | | |
| Turn diff | `turn/diff/updated` (P) | handled by the pane (display only) | XA `notification`; XM `turnDiffItem`; XAT "turn diff" | the latest diff of the session's own turn becomes one file-change row "Changed in this turn: +a -r" (one file is named; the row counts several itself; at most 200 listed) after the turn's steps when it ends (any outcome); a subagent's or another turn's diff is ignored; not seen live (needs a model call that edits files) |
| Run a command outside a turn | `command/exec`, `command/exec/write`, `command/exec/terminate`, `command/exec/resize`, notification `command/exec/outputDelta` (P) | not offered | | |
| Shell escape `!` | `thread/shellCommand` (`command`, `timeoutMs`) (P) | handled by the pane (`capabilities.shell`, after a confirm per command) | XA `shell`, `notification`; XM `mapItem`; XAT "shell command"; [Shell escape](agent-pane-controls.md#shell-escape) | runs unsandboxed with full access (schema doc): `danger`, never by default; answers `{}`, then a turn of its own with one `commandExecution` item (`source: userShell`); refused while a turn runs (codex would put it in that turn), and Send now is refused in its turn; `timeoutMs` one hour; a taken command with no turn within 15 s ends failed with "it may still run": a late start within two more minutes is still the command (titled as sent, Send now refused, a latched Interrupt sent to it) and another `!` is refused meanwhile; the row is titled with the text sent (`commandActions` is codex's parsed summary and drops a `cd`); no `!!` (the output stays in the thread); probed on 0.178 with a harmless `echo`, no model call |
| Background terminals | exp: `thread/backgroundTerminals/list`, `thread/backgroundTerminals/clean`, `thread/backgroundTerminals/terminate`; `process/spawn`, `process/kill`, `process/resizePty`, `process/writeStdin`; notifications `process/outputDelta`, `process/exited` (P) | not offered | | `/ps`, `/stop` in the CLI |

### Plans, tasks and subagents

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Plan | `turn/plan/updated` (P) | handled by the pane | XA | `item/plan/delta` (exp) dropped |
| Subagents | `collabAgentToolCall`, `subAgentActivity`, child-thread `turn/*` (P) | handled by the pane | XA `subagentStatus`; SA | a child looser than the session is interrupted |
| Goal | `thread/goal/set` (`objective`, `status`, `tokenBudget`, `origin: user`), `thread/goal/get`, `thread/goal/clear`; notifications `thread/goal/updated`, `thread/goal/cleared` (P) | handled by the pane (`/goal`, `/goal resume`) and a control (goal row, Clear, Resume for a paused, blocked, usage-limited or budget-limited goal) | XA `goal`, `readGoal`; AP `send`; [GR](../../src/renderer/agent/GoalRow.tsx) | stable in 0.178 (P); with `features.goals` unset goals work, with it off every method answers "goals feature is disabled", an ephemeral thread "does not support goals", and an active goal makes codex start a turn on its own (P, no-turn probe, model provider on a closed port); a resume is `status: active` with no objective, accepted from every status (P); `tokenBudget` and pausing (`status: paused`) are not offered; XAT "CodexAdapter goal" |
| Review | `review/start` (`target`: `uncommittedChanges`, `baseBranch`, `commit`, `custom`; `delivery: inline`) (P) | handled by the pane (`/review [uncommitted \| base <branch> \| commit <sha> \| <instructions>]`) | XA `send`, `startReview`; XV; XAT "CodexAdapter review" | a turn of its own (queued like a message); codex runs it as an inner turn (`rootTurnId` = the review's turn, the only one it lets interrupt; the review's turn completes; probed); before the inner turn runs codex refuses every interrupt, so a Stop then is held and sent to the inner turn when it starts; an approval of the inner turn is declined on Stop; codex accepts any branch text (`-x` probed), so the adapter refuses a name that is not a branch or commit id; refused while a stricter Permissions change waits; an unknown method withdraws `/review` (`capabilities.review`); a successful review not seen live |
| Experimental agent features | exp: `thread/prepareApprovedPlan`, `thread/guardianReview`, `thread/memoryMode/set`, `thread/memory/read`, `memory/status`, `memory/reset`, `thread/environment/attach`, `environment/add`, `environment/info`, `environment/status`, `thread/increment_elicitation`, `thread/decrement_elicitation`; notifications `thread/environment/connected`, `thread/environment/disconnected` (P) | not offered | | |

### MCP, skills, plugins, apps and hooks

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| MCP status | `mcpServerStatus/list`, `mcpServer/startupStatus/updated` (P) | handled by the pane | XA `loadListings`; SH | read-only; disabled servers from `config/read` |
| MCP control | `config/mcpServer/reload`; enable/disable only through `config/value/write` (P) | not offered | XA `mcpAction` throws | `capabilities.mcpControl: false`; a toggle writes `config.toml` |
| MCP sign-in | `mcpServer/oauth/login`, `mcpServer/oauthLogin/completed` (P) | control (a session on this computer) | XA `mcpAction`; SH **Sign in** | for a server listed `authStatus: notLoggedIn`, on the click; codex stores the token; a remote session lists it as unsupported in setup (codex's callback listens on its host); see [agent-pane-controls.md](agent-pane-controls.md#mcp-sign-in-and-input) |
| MCP resources and tools | `mcpServer/resource/read`, `mcpServer/tool/call`; exp: `mcpServer/event/stream/start`, `mcpServer/event/stream/stop`, notification `mcpServer/event/stream/notification` (P) | not offered | | |
| Skills | `skills/list`, `skills/changed` (P) | typed command | XA `loadSkills` | enabled skills listed in `/`; count in setup |
| Skill config | `skills/extraRoots/set`, `skills/config/write` (P) | not offered | | `config/write` persists |
| Hooks | `hooks/list` (P) | handled by the pane | XA `loadListings` | count in setup; `hook/started`, `hook/completed` dropped |
| Plugins | `pluginId` on skills and servers; `disabledPluginIds` (P) | handled by the pane | XA; SH | names and disabled list |
| Plugin management | `plugin/list`, `plugin/installed`, `plugin/read`, `plugin/install`, `plugin/uninstall`, `plugin/reconcile`, `plugin/skill/read`, `plugin/share/save`, `plugin/share/updateTargets`, `plugin/share/list`, `plugin/share/checkout`, `plugin/share/delete`, `marketplace/add`, `marketplace/remove`, `marketplace/upgrade`; exp `plugin/search` (P) | not offered | | installs change the user's setup |
| Apps (connectors) | `app/list`, `app/read`, `app/installed`, notification `app/list/updated` (exp) (P) | not offered | | `$app` mentions in the CLI |

### Context, usage, limits and account

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Token usage and context | `thread/tokenUsage/updated` (P) | handled by the pane | XA | no cost |
| Compact | `thread/compact/start`; item `contextCompaction`; notification `thread/compacted` (P) | handled by the pane (`/compact`) | XA `compact`; AP `send` | refused while a turn runs; that codex reports the compaction as its own turn is not seen live (U); `thread/compacted` (deprecated) is dropped, the item gives the notice; XAT "CodexAdapter compact" |
| Plan rate limits | `account/rateLimits/read`, `account/rateLimits/updated` (P) | handled by the pane | XA `readLimits`; UL | |
| Account and sign-in | `account/read`; `account/updated`, `account/login/completed` (P) | plumbing | XA `probe` | signed-out probe only; notifications dropped |
| Sign in and out | `account/login/start`, `account/login/cancel`, `account/logout`, legacy `getAuthStatus` (P) | not offered | | |
| Account extras | `account/securitySetup/read`, `account/usage/read`, `account/rateLimitResetCredit/consume`, `account/workspaceMessages/read`, `account/sendAddCreditsNudgeEmail`; exp `account/bedrock/checkGovCloudRequirements`, `account/bedrock/discover`, `account/bedrock/setup`, `account/gcp/setup`, `account/voiceSettings/read`, `account/voiceSettings/write`, `accountSession/add`, `accountSession/list`, `accountSession/switch`, `userVerification/enroll`, `userVerification/verify`, `userVerification/status`, `userVerification/cancel`, `userVerification/delete` (P) | not offered | | `consume` spends a reset credit |
| Feedback | `feedback/upload`, `feedback/save` (P) | not offered | | |
| Remote control and diagnostics | exp: `remoteControl/enable`, `remoteControl/disable`, `remoteControl/status/read`, `remoteControl/pairing/start`, `remoteControl/pairing/status`, `remoteControl/client/list`, `remoteControl/client/revoke`, `server/diagnostics`, `mock/experimentalMethod`; notification `remoteControl/status/changed` (P) | not applicable | | |

### Session management

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Rename | `thread/name/set` (P) | handled by the pane (`/rename`) | AP `send`; XA `rename`; XA `loadSkills` lists it | XAT "names the thread, and lists /rename as a command"; APT |
| Fork | `thread/fork` (`threadId`, `lastTurnId`, the start fields, `ephemeral`; exp: `beforeTurnId`, `attachToSource`, ...) (P) | control | XA `start`; BM `fork`; SH Fork | `threadId`, `excludeTurns`, `cwd`, `approvalPolicy`, `approvalsReviewer`, `sandbox`; the whole thread (no `lastTurnId`); a new tab; XAT |
| Archive, unarchive, delete | `thread/archive`, `thread/unarchive`, `thread/delete` (P) | control | AL resume list; XA `sessionAction`; helper `agent-thread-action` (remote) | the thread is first listed for the directory in the state shown (`includedThreadIds`, `archived`); never a session held anywhere in the profile; delete confirmed in main's own dialog |
| Revert history | `thread/revert` (`beforeTurnId`); notification `thread/reverted` (P) | control | XA `rewind`, `TurnOrder`; [rewind.ts](../../electron/main/agent/rewind.ts); TR Rewind… | history only, files are not reverted; only to a turn of this thread a user message starts; main's own confirm says what is lost; `thread/reverted` ignored (the session's own revert reports it); see [agent-pane-controls.md](agent-pane-controls.md#rewind) |
| Sections | `threadSection/list`, `threadSection/create`, `threadSection/update`, `threadSection/delete`, `thread/section/move`; `thread/section/changed` (P) | not offered | | |
| Attachments | `thread/attachment/add`, `thread/attachment/list`, `thread/attachment/remove`, `thread/attachmentOwner/list`; `thread/attachment/updated` (P) | not offered | | |
| Restart and remembered sessions | cockpit | control; a typed `/restart` handled by the pane | AP `restart`, `reload`; BM `reload`; [restore.ts](../../electron/main/agent/restore.ts) | `/restart`: a new app-server resuming the same thread (`thread/resume`) at the session's own permissions, the effort set again; see [Restart in place](agent-pane-controls.md#restart-in-place) |

### Files and attachments

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Images in a prompt | `UserInput` `image`, `localImage` (P) | control (`image` only) | XA `send`, `codexImageInputs` | `image` with a `data:` URL; refused for a model whose `inputModalities` lists no `image`; `localImage` not used (it names a path on the host); see [Images in a prompt](agent-pane-controls.md#images-in-a-prompt) |
| Mention a file or folder | `UserInput` `mention` (P); `/mention` (D) | control (as `@path` text) | AP `useFileMentions`; the helper's `agent-files` | the `mention` input is not used: its schema names `app://` and `plugin://` targets; see [agent-pane-controls.md](agent-pane-controls.md#file-mentions) |
| Filesystem through the server | `fs/readFile`, `fs/writeFile`, `fs/createDirectory`, `fs/getMetadata`, `fs/readDirectory`, `fs/remove`, `fs/copy`, `fs/watch`, `fs/unwatch`, notification `fs/changed`; exp `fs/createUniqueDirectory` (P) | not applicable | | the cockpit's providers read files |
| Diff to remote | `gitDiffToRemote` (TS only, v1) (P) | not applicable | | |

### Config

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Read config layers | `config/read` (`includeLayers`, `cwd`) (P) | plumbing | XA `start` | setting sources, disabled servers, trust check |
| Write config | `config/value/write`, `config/batchWrite` (P) | not offered | | rule 5 |
| Import other agents' config | `externalAgentConfig/detect`, `externalAgentConfig/import`, `externalAgentConfig/import/recordHistory`, `externalAgentConfig/import/readHistories`; notifications `externalAgentConfig/import/progress`, `externalAgentConfig/import/completed` (P) | not offered | | |

### Codex CLI slash commands

The pane offers `/rename`, `/compact`, `/goal` and `/review` (all pane-handled, each listed only while the session
reports it), `/restart` (pane-handled, always listed) and enabled skills; any other `/text` is sent to the model as text (XA `send`). The list is the current CLI docs (D);
0.178's own list was not probed.

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Rename | `/rename` → `thread/name/set` | handled by the pane | AP `send` | |
| Model, effort, fast | `/model`, `/fast` | control | model, effort, speed pickers | |
| Permissions | `/permissions` | control | Permissions picker | |
| Compact | `/compact` → `thread/compact/start` | handled by the pane | AP `send` | no instructions taken |
| Review | `/review` → `review/start` | handled by the pane | XA `send` | the CLI's target picker as typed targets |
| Goal | `/goal` → `thread/goal/*` | handled by the pane | AP `send` | `/goal <objective>`, `/goal clear`, `/goal resume`, `/goal` |
| Plan mode | `/plan` → `collaborationMode` (exp) | not offered | | |
| Fork, resume, new, clear | `/fork`, `/resume`, `/new`, `/clear` | not offered (`/resume`: control) | AL | resume is the launcher |
| Archive, delete | `/archive`, `/delete` | not offered (control in AL) | AL | the launcher's resume list archives and deletes |
| MCP, plugins, apps, skills, hooks | `/mcp`, `/plugins`, `/apps`, `/skills`, `/hooks` | not offered | | skills listed directly in `/`; hooks counted |
| Approve a denied action | `/approve` | not offered | | |
| Mention | `/mention` | not offered | | |
| Status, usage, diff, recap, init | `/status`, `/usage`, `/diff`, `/recap`, `/init` | not offered | | usage meter and limits cover part of `/status`, `/usage` |
| Memories, experimental, import, feedback | `/memories`, `/experimental`, `/import`, `/feedback` | not offered | | |
| Background terminals, side chat, subagents | `/ps`, `/stop` (`/clean`), `/side` (`/btw`), `/subagents`, `/agents` | not offered | | |
| Change directory | `/cd` | handled by the pane (over a helper) | AP `send`, `BrokerAgentManager.changeDirectory` | a restart in the new directory resuming the thread (`thread/resume` with `cwd`); see [Change directory](agent-pane-controls.md#change-directory) |
| Restart | not a CLI command (D) | handled by the pane | RC; BM `reload` | the app-server stopped and started again on the same thread; see [Restart in place](agent-pane-controls.md#restart-in-place) |
| Working directory and worktree | `/pwd` (`/cwd`), `/worktree` | not offered | | the pane header shows the directory |
| Terminal and product UI | `/ide`, `/config`, `/keymap`, `/vim`, `/setup-default-sandbox`, `/copy`, `/exit`, `/quit`, `/logout`, `/presets`, `/daybreak`, `/voice`, `/app`, `/raw`, `/debug-config`, `/statusline`, `/title`, `/theme`, `/pets` (`/pet`), `/tui`, `/export`, `/daemon`, `/warnings` | not applicable | | |
| `@` file search | TUI (U) | control | AP `useFileMentions`; the helper's `agent-files` | `@path` text through the helper's search, not `fuzzyFileSearch` (see [File mentions](agent-pane-controls.md#file-mentions)) |
| Shell escape `!` | TUI (U) | handled by the pane | [Shell escape](agent-pane-controls.md#shell-escape) | over `thread/shellCommand` (row above); image paste is the `image` input (control) |

## Pi (`pi --mode rpc`)

The helper's broker runs `pi --mode rpc --session-id <uuid>` (plus the read-only flags at that tool
level) on the session's host; the adapter in main speaks Pi's JSONL RPC through the broker, reads the
session's history from Pi's session file through the helper, and maps Pi's session events onto the
pane's (the tables below). Pi has no approval step, no
sandbox, no subagents, no plan tool and no rate-limit surface. The adapter sends fifteen of Pi's 33
command types (`PI_COMMANDS` in PR, checked in the one place a line is written); the others are
either a gap or deliberately excluded (see [Pi vs the cockpit invariants](#pi-vs-the-cockpit-invariants)).
Over RPC, Pi's built-in terminal commands (`/model`, `/compact`, `/new`, ...) do not run: a `prompt`
starting with `/` runs only an extension command, a prompt template or `/skill:name`, and anything
else reaches the model as text (D `rpc-commands.md` "Discoverable commands"). Pi's settings are
written by four RPC setters (`set_auto_compaction`, `set_auto_retry`, `set_steering_mode`,
`set_follow_up_mode`; S, `settingsManager` calls in `agent-session.js`), never by `set_model` or
`set_thinking_level`, which RPC calls without `persist` (S; P for `set_model`).

### Sessions and history

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Start a session | `pi --mode rpc --session-id <uuid>` (P) | plumbing | BM; helper `piArgv` | id minted in main (UUID only); never `--session`, `--continue`, `--resume`, `--fork` (they match partial ids or other directories) |
| Resume a session | `--session-id` of an existing session in the same directory (P) | control (Restart, remembered sessions) | BM; [restore.ts](../../electron/main/agent/restore.ts) | Pi restores the session's model and thinking level from its file (P, model) |
| List prior sessions | no RPC command; session files on disk; TUI `/resume`, `--resume` (D) | control | AL; helper `agent-threads pi` | only for a directory approved for Pi; the helper's path checks (see [agent-pane-controls.md](agent-pane-controls.md#earlier-sessions-archive-delete-and-pis-list)); `capabilities.listSessions` stays `false` (the adapter has no listing) |
| Read state at attach | `get_state` (`model`, `thinkingLevel`, `isStreaming`, `isCompacting`, `steeringMode`, `followUpMode`, `sessionFile`, `sessionId`, `sessionName`, `autoCompactionEnabled`, `messageCount`, `pendingMessageCount`) (S, P) | plumbing | PA `start`, `syncModel` | reads `model`, `thinkingLevel`, `sessionId`, `sessionFile`, `sessionName`, `messageCount`, `isStreaming`, `isCompacting`; the queue fields are not read; read again after a thinking pick, after each settled run and after `thinking_level_changed` (the model in use) |
| Read history | helper `agent-history pi` over the file `get_state` names (cockpit) | plumbing | PA `readHistory` | newest 200 messages, 6 MiB, path checks; live records held until the read returns |
| Read messages through Pi | `get_messages`, `get_entries` (`since` cursor), `get_tree`, `get_fork_messages`, `get_last_assistant_text` (S, D) | not offered | | `get_messages` is the whole conversation in one line; `get_entries` with `since` is a bounded alternative not used |
| History lost on resume | cockpit (`conversed` and `messageCount: 0`) | handled by the pane | PA `start` | "Pi did not find this session's earlier conversation..." |
| Session name | `session_info_changed` (`name`; absent: cleared), `get_state.sessionName` (D, P) | handled by the pane (names the tab) | PA `publishName`; `useHarnessSessionName` | plain text, at most 200 characters; names the tab only while it has no label or the one the pane applied, never over a label the user set; gap 22 |
| Entry events | `entry_appended` (D) | not offered | PA `record` | dropped and counted |
| New or other session in the process | `new_session` (`parentSession`), `switch_session` (`sessionPath`) (S, D) | hidden | PR | excluded: changes the session behind an agent id |
| Ephemeral session | `--no-session` (D) | not offered | | |
| Stop the session | broker stop (process-group signals) after `clear_queue` and `abort` (cockpit) | control | PA `stopSession` | detach (`stop`) leaves Pi running |

### Turns and input

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Send a message | `prompt` (`message`, `images`, `streamingBehavior`) (S, P) | control | PA `send` | `message` and, for a model whose `input` lists `image`, `images`; only while idle (HS queues); `disposition` `handled` or `queued` ends the turn |
| Add to the running turn | `steer` (S, D, P); `prompt` with `streamingBehavior: steer` (S, D) | control (the queue's Send now) | PA `steer`; HS `queue-send-now`, `queue-send-all-now` | `capabilities.steer: true`; refused during a compaction; Pi's refusal (an extension command) puts the message back, shown once when sent; Pi echoes it expanded (S), matched by order; outside a run Pi answers `queued` and holds it (P) |
| Follow-up after the run | `follow_up`; `streamingBehavior: followUp` (S, D) | not offered | HS `queue` | the host queue does the same job |
| Queue delivery modes | `set_steering_mode`, `set_follow_up_mode` (`all`, `one-at-a-time`) (S) | hidden | PR | excluded: each writes Pi's `settings.json` (S) |
| Clear Pi's queue | `clear_queue` (S, D) | plumbing | PA `interrupt` | sent before `abort` (Pi's documented order) |
| Interrupt | `abort` (S, P) | control | PA `interrupt` | |
| Run lifecycle | `agent_start`, `agent_settled` (D, P) | handled by the pane | PA `record` | `agent_end`, `turn_start`, `turn_end` dropped (counted) |
| Message and reasoning streams | `message_update` (`text_*`, `thinking_*`, `toolcall_*`) (D, P) | handled by the pane | PM `messageUpdate` | the record's cumulative `usage` is ignored |
| Final message | `message_end` (D, P) | handled by the pane | PM `messageEnd` | `stopReason: error` also shows as an error |
| Retries | `auto_retry_start`, `auto_retry_end` (D) | handled by the pane | PA `record` | notices |
| Retry control | `set_auto_retry`, `abort_retry` (S) | hidden / not offered | PR | `set_auto_retry` writes settings (S) |
| Summary retries | `summarization_retry_scheduled`, `_attempt_start`, `_finished` (D) | not offered | | dropped |
| Pi's queue state | `queue_update` (D) | not offered | | dropped; the cockpit's queue is HS's |
| Images | `images` (base64 `ImageContent`) on `prompt`, `steer`, `follow_up` (S, D) | control (`prompt`, `steer`) | PA `send`, `steer`; `piImages` | only for a model whose `input` lists `image`; `follow_up` is not sent; see [Images in a prompt](agent-pane-controls.md#images-in-a-prompt) |
| Extension commands | a `prompt` naming one runs it, even while a run streams (D) | typed command (listed) | PA `send`; PA `loadCommands` | answers `handled`, which ends the pane's turn; the bundled `/mcp` and `/llama` are not listed |
| Message box keys, sent-message recall | none (the cockpit's own) | handled by the pane | `composerKeys/` | as for Claude: the pane's line editor and the project's sent messages, nothing reaches the harness but the message sent |

### Permissions and tool access

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Approval step, sandbox | none (D, P) | not available | | the setup panel says so; Preferences says "Pi never asks" in place of a default (no Auto mode is added: the full level already is one) |
| Tool level: Pi's configured tools | launch with Pi's own selection (cockpit) | control | SP `PI_TOOL_ACCESS`; BM `piPermissions` | default; `danger` tone, `unsafe` badge |
| Tool level: read-only | `--tools read,grep,find,ls --no-mcp --exclude-tools bash,edit,write` (P) | control | [pi.ts](../../src/shared/agent/pi.ts) | a change restarts Pi on the same session ([Pi tool access](agent-pane-controls.md#pi-tool-access)) |
| Tool watch | system message `toolsAdded`; `tool_execution_start` (P) | handled by the pane | PA `watch` | read-only session stopped on a foreign tool; detection, not prevention |
| Other tool selections | `--no-tools`, `--no-builtin-tools`, `--tools +name/-name` and patterns, setting `defaultTools` (D) | not offered | | only the two levels |
| Project trust | TUI `/trust`, `--approve`, `--no-approve` (D) | not offered | | neither flag is passed: Pi's own trust decision applies |
| Directory consent | cockpit `agentConsent.pi` | control | [consent.ts](../../electron/main/agent/consent.ts) | required before any start |
| Extension permission gates | extension `tool_call` handlers and their dialogs (D) | control (question cards) | PA `dialog` | the user's own extensions are the only per-call gate |

### Models and thinking level

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Model list | `get_available_models` (models with a usable key) (S, P) | control | PA `loadModels`; model picker | read once per view, not awaited by the start; each model projected to id, provider, name and context window; a refusal leaves the picker out; PAT, PIT |
| Change model | `set_model` (`provider`, `modelId`) (S, P) | control (picker; typed `/model` handled by the pane) | PA `setModel`; MC | session only: RPC passes no `persist`, no `settings.json` written (S, P); recorded as `model_change` in the session file, which a resume restores (P); before the first message nothing is on disk, so a restart then (a tool-level change) returns to Pi's startup model (S); PMT |
| Model refusal | `Model not found: <provider>/<id>` (a model not listed, or a provider without a key); `No API key for ...` (S, P) | handled by the pane | HS `model` refusal | Pi's text shown; the model shown stays the one Pi reported |
| Model in use | `get_state.model` at attach; the `set_model` answer (S, P) | handled by the pane | PA `adoptModel` | picker id `provider/id`; the setup panel shows the id |
| Cycle model, scoped models | `cycle_model`; `--models`, setting `enabledModels`, TUI `/scoped-models` (S, D) | not offered | | the picker is explicit |
| Model changed outside the pane | an extension's `pi.setModel` or the TUI view; Pi sends no RPC event for it (`model_select` reaches extensions only) (S), but the thinking-level clamp that follows is a `thinking_level_changed` (P) | handled by the pane | PA `syncModel` | `get_state` read again after each settled run and after `thinking_level_changed`; a new model is adopted with a notice, never over a pick in flight; gap 22 |
| Thinking level | `set_thinking_level` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`), `get_available_thinking_levels`, `cycle_thinking_level`; `get_state.thinkingLevel`; event `thinking_level_changed` (S, P) | control (Thinking picker; typed `/thinking` handled by the pane) | PA `setThinking`, `thinkingSetting`; PM `piThinkingLevels`; TK | levels computed from the model's `reasoning` and `thinkingLevelMap` as pi-ai `getSupportedThinkingLevels` does (S), no picker for a model without reasoning; Pi accepts any value and clamps silently (P), so only listed levels are sent and `get_state` is read back; `thinking_level_changed` followed; session only, no `settings.json` written (S, P); `get_available_thinking_levels` and `cycle_thinking_level` not sent; PAT, PIT, PCT |
| Thinking shown | `thinking_*` deltas (P) | handled by the pane | PM | `capabilities.thinking: 'text'` |
| Startup model and level | `--model`, `--provider`, `--thinking`; settings `defaultModel`, `defaultThinkingLevel`, `modelThinkingLevels` (D) | not offered | | never passed: Pi's own configuration decides |
| Virtual models | router models listed like any other (D) | control (as listed models) (U) | | not probed |

### Tools

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Tool calls as rows | `tool_execution_start`, `_update`, `_end` (D, P) | handled by the pane | PM | `bash` → command, `edit`/`write` → file change, everything else → tool; an update replaces the output |
| Built-in tools | `read`, `bash`, `powershell`, `edit`, `write`, `grep`, `find`, `ls`; `codemode`, `tool_search` (D) | handled by the pane | PM | rows only; no per-tool control beyond the level |
| Tool duration | `durationMs` on `tool_execution_end` (D) | not offered | | |
| Tool call argument stream | `toolcall_delta` (D) | not offered | PM | `message_end` carries the whole call |

### Plans, tasks and subagents

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Plan, todo list | none in Pi's core; an extension can add one (D) | not available | | |
| Subagents | none in Pi's RPC (D) | not available | | `subagents: 'none'` |
| Goal | none (D) | not available | | |

### MCP, skills and extensions

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| MCP servers | built in (`mcpServers` config, TUI `/mcp`, `pi mcp`); no RPC status or control (D) | not offered | SH shows no servers | `mcpControl: false`; the read-only level passes `--no-mcp` |
| MCP tools | `mcp__<server>__<tool>` through `codemode`, `tool_search` or direct exposure (D) | handled by the pane | PM | rows |
| MCP sign-in | TUI `/mcp` OAuth (D) | not applicable | | |
| Skills | `/skill:name` expanded by `prompt` (D) | typed command (listed) | PA `loadCommands` | |
| Prompt templates | `/template` expanded by `prompt` (D) | typed command (listed) | PA `loadCommands` | |
| Command discovery | `get_commands` (extension, prompt, skill; with source info) (S, P) | plumbing (feeds the `/` list) | PA `loadCommands`, `piCommand` | once per view; name, first description line and kind only, never the source path; pane-handled names and bundled extensions (`sourceInfo.source: builtin`) left out |
| Extensions | loaded as configured, `--no-extensions` never passed; `extension_error` (D) | handled by the pane | PA `record` | error as a notice, path left out |
| Extension dialogs | `extension_ui_request` `select`, `confirm`, `input`, `editor`; `extension_ui_response` (D, P) | control (question cards) | PA `dialog`; PC | a timed dialog is withdrawn when it expires; no replay for a dialog raised while detached |
| Extension notifications | `notify` (D) | handled by the pane | PA `dialog` | notice |
| Extension status, widget, title | `setStatus` (`statusKey`, `statusText`), `setWidget` (`widgetKey`, `widgetLines`, `widgetPlacement`), `setTitle` (`title`) (D, P) | handled by the pane (Extensions row) | PA `extensionUi`; `ExtensionStatusRow` | plain text (escapes and control characters removed), bounded; no answer sent; placement ignored; a report before a reattach is not seen until sent again; gap 25 |
| Extension editor text | `set_editor_text` (D) | not offered | | dropped and counted |
| Reload resources | TUI `/reload` (D) | not applicable | | no RPC command |
| Packages | `pi install`, `remove`, `update`, `list`, `config` (D) | not applicable | | change the user's setup |
| Context files | `AGENTS.md`, `CLAUDE.md` loaded regardless of trust; `--no-context-files` (D) | plumbing | | loaded, not listed in the setup panel |

### Context, usage, limits and account

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Token usage, cost, context fill | `get_session_stats` (`tokens`, `cost`, `contextUsage`) (S, P); `usage` on `message_update` and assistant messages (D) | handled by the pane (usage meter) | PA `readStats`; PM `piUsage` | after each settled run, at an attach to a session with messages, after a model change; read only, writes nothing (P); the cost is drawn only when `harness.yaml` has a `pi` section naming `cost` (proposal D6, [harness-yaml.md](../reference/harness-yaml.md)); context tokens null after a compaction leave the last figure; the per-message `usage` is not read; gap 18 |
| Compact now | `compact` (`customInstructions`) (S, D); events `compaction_start`, `compaction_end` (D, P) | handled by the pane (`/compact [instructions]`) | PA `compact`, `record`; TC | refused while a turn runs (Pi's `compact` aborts a run first, S); Pi answers only after the summary (S), so the reply is given at `compaction_start` and the outcome is the `compaction_end` notice; a turn of its own until `compaction_end`; an empty session reports "Nothing to compact (session too small)" (P); a compaction during a real run not seen (needs a model call); PAT, PIT, PCT |
| Auto-compaction | `set_auto_compaction` (S, P) | hidden | PR | excluded: writes `settings.json` (P) |
| Plan rate limits | none (D) | not available | | |
| Sign-in | `pi auth`, TUI `/login`, `/logout`, subscriptions (D) | not applicable | | a missing key shows Pi's own error on the first send |
| Session statistics | TUI `/session` (D); `get_session_stats` | partly (the usage meter) | PA `readStats` | message and tool counts are not shown |
| Export | `export_html` (`outputPath`) (S) | hidden | PR | excluded: writes a file on the host |

### Session management

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Rename | `set_session_name` (S, P) | handled by the pane (`/rename`) | AP `send`; PA `rename` | Pi's own `/name` typed reaches the model as text |
| Fork, clone | `fork` (`entryId`), `clone`, `get_fork_messages` (S, D) | hidden | PR | excluded: Pi moves the running process to a new session file behind the same agent id |
| Tree navigation | TUI `/tree`; `get_tree` (D, S) | not offered | | |
| Restart and remembered sessions | cockpit | control; a typed `/restart` handled by the pane | AP `restart`, `reload`; BM `reload`; [restore.ts](../../electron/main/agent/restore.ts) | at the recorded tool level; `/restart`: Pi stopped and started again with `--session-id` of the same session, or a new id when no message was sent yet; see [Restart in place](agent-pane-controls.md#restart-in-place) |
| Tool level change | cockpit restart on the same session | control | BM `setToolAccess` | only while idle |

### Files and attachments

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Images in a prompt | `images` on `prompt` (S, D) | control | PA `send` | as Images above; see [Images in a prompt](agent-pane-controls.md#images-in-a-prompt) |
| `@file` arguments | CLI only; RPC refuses them (D) | not available | | |
| File links in replies | cockpit | handled by the pane | [ARCHITECTURE.md](../ARCHITECTURE.md) "Link routing (single authority)" | |

### Shell escape

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Run a shell command | `bash` (`command`, `excludeFromContext`), `abort_bash`, event `bash_execution_update` (S, D) | handled by the pane (`capabilities.shell`, after a confirm per command) | PR; PA `shell`; PAT "the user's own !command"; [Shell escape](agent-pane-controls.md#shell-escape) | runs outside the tool level (probed: also with `--tools read,grep,find,ls`), so `danger` and refused at the read-only level and while a run or a compaction goes; a turn of its own, Send now refused meanwhile; the answer comes when the command ended; `abort_bash` on every Interrupt (an idle one too), on Close tab, and after one hour while the starting view is attached (Pi has no limit: a lost view's command runs until it ends, the tab closes or an Interrupt reaches Pi); probed on 1.10.0 with a harmless `echo`, no model call |
| `!` and `!!` | TUI (D) | handled by the pane | AP `send`; SC | `!command` in the conversation, `!!command` kept out (`excludeFromContext`); a typed `!` reaches `bash` only through the confirm, never as a prompt |

### Config

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Pi's directories | `PI_CODING_AGENT_DIR`, `--agent-dir`, `PI_CODING_AGENT_SESSION_DIR`, `--session-dir`, setting `sessionDir` (D) | plumbing | helper `piEnv` | none passed; the user's own are kept |
| Environment | helper scrub of loader and outer-Pi variables (cockpit) | plumbing | helper `piEnv` | provider key variables kept |
| Pi's files | `settings.json`, `models.json`, `auth.json` (D) | not offered | | never read or written by the cockpit (rule 5) |
| Version check | `pi --version` against `PI_MIN_VERSION` (P) | plumbing | helper `checkPi`; PX | refusals in plain words |
| System prompt | `--system-prompt`, `--append-system-prompt` (D) | not offered | | `--append-system-prompt` is [rank 43](#gaps-worth-building); `--system-prompt` replaces Pi's own |
| Offline | `PI_OFFLINE`, `--offline` (D) | not offered | | |

### Pi slash commands

Pi's built-in commands (D `slash-commands.md`) run only in its terminal UI. In the pane, `/rename`
`/model`, `/thinking`, `/compact` and `/restart` are handled by the pane; extension commands, prompt templates and
`/skill:name` are listed from `get_commands` (except the bundled `/mcp` and `/llama`) and run as a
`prompt`; anything else reaches the model as text.

| Capability | Mechanism | Cockpit state | Where | Notes |
| --- | --- | --- | --- | --- |
| Model | `/model [provider/model]` | handled by the pane (`capabilities.modelCommand`) | MC; AP `send` | `/model` names the model in use; `/model <name>` takes a picker id, an id or a label, without case; a name Pi does not list is refused with the text kept; PMT |
| Thinking | `/thinking [level]` | handled by the pane (`capabilities.thinkingCommand`) | TK; AP `send` | names the level and the levels, or sets one by id or label; a level not offered is refused with the text kept |
| Name | `/name [name]` | not offered | | the pane's `/rename` does it |
| Compact | `/compact [instructions]` | handled by the pane (`capabilities.compact`, `compactInstructions`) | TC; AP `send` | refused while a turn runs |
| Session info | `/session` | not offered | | with the usage gap |
| New, resume, tree, fork, clone, import | `/new`, `/resume`, `/tree`, `/fork`, `/clone`, `/import` | not offered | | each needs a decision (see invariants below) |
| Change directory | `/cd` typed in the pane (Pi has none; `--fork <file>` into the current directory gives a new session id) | refused in the pane (`/cd` unless an extension lists one) | CD; AP `send` | a resume by `--session-id` in another directory starts an empty session; see [Change directory](agent-pane-controls.md#change-directory) |
| Restart | none (Pi's `/reload` is its terminal UI's) | handled by the pane | RC; BM `reload` | an extension command or template named `restart` is not listed: the pane's own wins; see [Restart in place](agent-pane-controls.md#restart-in-place) |
| Copy, export, share, bug | `/copy`, `/export`, `/share`, `/bug` | not applicable | | `/share` uploads the session |
| Settings and terminal UI | `/settings`, `/scoped-models`, `/hotkeys`, `/changelog`, `/quit`, `/llama` | not applicable | | |
| Sign-in, trust, MCP, reload | `/login`, `/logout`, `/trust`, `/mcp`, `/reload` | not applicable | | no RPC equivalent; `/trust` saves a decision; the bundled `mcp` extension command does run over RPC with dialogs but is not listed (not verified in the pane) |
| Extension commands, templates, skills | `/name` as registered, `/template`, `/skill:name` | typed command (listed) | PA `loadCommands` | |

### Pi vs the cockpit invariants

The adapter sends `prompt`, `steer`, `abort`, `clear_queue`, `get_state`, `set_session_name`,
`get_available_models`, `set_model`, `set_thinking_level`, `get_commands`, `compact`,
`extension_ui_response`, `get_session_stats`, `bash` and `abort_bash` (PR). `bash` and `abort_bash` were added
as the decision below asked: a `danger` action, refused at the read-only level, confirmed per command
([Shell escape](agent-pane-controls.md#shell-escape)). Every other command is refused
before it is written. Before any of the excluded ones is added, the decision in this table is needed;
the read-only commands only need the usual gap work.

| Command | Why it is excluded | What adding it needs |
| --- | --- | --- |
| `new_session`, `switch_session` | the session behind an agent id would change; the remembered tab, the permission record and the `--session-id` restart would name the old one | a design for a new tab (new agent id, new session id) instead |
| `fork`, `clone` | same: Pi moves the running process to a new session file | as above; the fork's entry id from `get_fork_messages` |
| `set_auto_compaction`, `set_auto_retry`, `set_steering_mode`, `set_follow_up_mode` | each writes the user's Pi `settings.json` (rule 5) | an explicit, persistent setting the user asked for |
| `export_html` | writes a file on the host | a confined destination, or the cockpit's own export |
| `get_messages`, `get_entries`, `get_tree` | `get_messages` answers the whole conversation in one line (frame limit); the others were not needed | `get_entries` with `since` is bounded and could replace the helper read |
| `cycle_thinking_level`, `cycle_model` | the pickers are explicit; a cycle changes a value the pane did not choose | nothing planned |
| `get_available_thinking_levels` | answers for the model in use only; the levels are computed from each model object instead | could confirm the computed list, at one more command per model change |
| `follow_up`, `get_fork_messages`, `get_last_assistant_text`, `abort_retry` | not excluded on principle: not built yet | the gap work in [Gaps worth building](#gaps-worth-building) |

## Antigravity (`agy acp`)

Status: **a harness**. `agy` is a harness id: the launcher starts a new session, the level picker, approvals,
questions, interrupt, resume, restore and the transcript work, and so do the `/` list, the model and thinking
pickers, the context meter and the plan (ranks 28, 29, 30, 32), Send now, images in a message and `@` file mentions
(ranks 31, 33, 36), the earlier-sessions list, plan limits and Fork (ranks 34, 35, 37), and the Auto level as the default of a new session (rank 39), all verified with a stand-in agy over the real helper and unit tests (no real agy ran in the app, and no real
`agy usage`). Still missing: the rest of
[agy gaps](#agy-gaps-ranks-28-to-42), ranked from the surface probed below, and extra instructions at start
([rank 43](#gaps-worth-building)). agy is the fourth column of the [cross-harness comparison](#cross-harness-comparison)
and of [At a glance](#at-a-glance).

What the adapter sends and how each of agy's messages maps (the probe record of the wider surface is
[agy surface probed for the controls](#agy-surface-probed-for-the-controls)):

| ACP | Cockpit | State |
| --- | --- | --- |
| `initialize` (protocol 1, form elicitation, no `fs`/`terminal` capability) | the start; refused for another protocol or an agy older than 1.5.30, naming both | built |
| `session/new`, `session/load` | new session; resume and restore by session id; -32000 shows the sign-in text and stops agy; -32002 is `agy-session-gone` (main halts the tab); every failed start stops agy, except one that found the broker holding another session or naming a session id the cockpit does not accept; a start waiting on another window's load fails when that load fails | built |
| `session/set_mode` | the level picker (Plan, Ask, Accept edits, Auto, only those agy reports; Auto is the default of a new session, Ask with a notice where agy does not list or take it) and the mode set after every new, load, attach and gap; a set that fails after the start ends the session; a pick agy refuses is judged by its report made meanwhile, one it does not answer ends the session | built |
| `session/set_config_option` | the model picker (`model`) and the Thinking picker (`thought_level`, only with two levels or more), only a value agy last offered, only on a helper whose state line names `configIds`; agy's answer (the whole config) is adopted; a pick agy took is recorded in the app (`agy-session-choices.json`) and set again after this view's own `session/load`, the model first, holding the turn; one not taken again leaves agy's default with a notice; never `configId: mode` (refused by the client and the helper) | built (fake agy only) |
| `session/prompt`, `session/cancel` | send, interrupt (every waiting request answered cancelled) | built |
| `session/prompt` during a turn | Send now and Send all now: a second prompt while one is open, refused while the level or model is being set (a user's pick or the choice set again after a load), a gap or a load's replay holds the turn, or this view's last message has not reached agy; taken once the proxy's "prompt started" frame for it came; the turn runs until the last open prompt ended (the first prompt's answer carries no `usage`, the last one's does); agy reads it at its next step, never in the middle of a tool call (P, fake); an Interrupt ending both open prompts (U: the fake ends every open prompt on `session/cancel`) | built (fake agy only) |
| `session/prompt` content: `image` | images in a message (`images` capability), only when the `initialize` answer announces `promptCapabilities.image`; `image` blocks (base64 and type) before the text, within the images limits every harness has; no audio; the helper passes the content to agy as sent and records the "prompt started" frame without an image's data | built (fake agy only) |
| `session/prompt` content: `resource_link` | `@` file mentions (`fileMentions`): the helper's `agent-files` search, its answer checked as main checks it; a file a search of this view offered that the message names as `@path` goes as a `resource_link` (`file://` URI inside the session directory, its path as the name, no `mimeType`) after the text; a typed `@path` no search offered, and a directory, stay text only (whether agy reads such text as a mention is (U)) | built (fake agy only) |
| `session/request_permission` | approval card; only the "once" options (an "always" option is neither offered nor answered); Deny is reject once, else cancelled | built |
| `elicitation/create` (form) | question card; free text to the `<key>_other` field; another mode declined | built |
| `session/update`: message, thought, tool calls | transcript items (`execute` command, `edit`, `delete`, `move` file change, else tool); an update for another session id is dropped | built |
| `session/update`: `current_mode_update` | the unrequested-mode rule | built |
| `session/update`: `config_option_update`, and every `configOptions` | the model and thinking values in use; the `mode` option's value is a mode report under the unrequested-mode rule (a session answer, a config answer, an update, and the state line from a helper that names `configIds`) | built (fake agy only) |
| `session/update`: `session_info_update` | the harness's session name | built |
| `session/update`: `available_commands_update` | the `/` list (name, description, a cost or risk hint for `/swarm`, `/teamwork`, `/boost`, `/schedule`, `/learn`); a typed command, listed or not, is sent as typed text; `/goal` (any line that starts with it) is refused with why, by the pane and the adapter | built (fake agy only) |
| proxy frames `_cockpit/load_failed`, `_cockpit/request_answered`, the state line's `pending` | another view's failed load sets the mode again; another view's answer settles the card; a replayed request not waiting gets no card | built (frame names defined in `remote-helper/agent_acp.go` and `electron/main/agent/host/acp/protocol.ts`) |
| `session/update`: `usage_update`, and a prompt answer's `usage` | the usage meter: context used and size, and the newest token counts agy reported (whether `turnUsage` counts one call or the turn so far is (U), so it is shown as agy's newest figure, never summed); no cost | built (fake agy only) |
| `tool_call` of `update_steps` | the plan (`plan` event): steps as `pending`, `active`, `done`, `skipped`, `failed`; any step that does not read (no title, an unknown status) leaves only the tool row; the tool row is unchanged | built (fake agy only) |
| `session/update`: `plan` | none (agy sends none) | not used |
| `session/list` (`cwd`, then `cursor`) | the launcher's earlier sessions: sent only by the helper's own short `agy acp` (`agent-threads agy <dir>`: `initialize` then `session/list`, at most 5 pages, the process ended after), never on a session's connection; only sessions whose `cwd` is the directory and whose id agy's form has; titles plain and clipped; refused for an agy that does not announce `sessionCapabilities.list` | built (fake agy only) |
| `session/fork` (`sessionId`, `cwd`, `mcpServers: []`) | Fork into a new tab: sent only by the helper's own short `agy acp` (`agent-fork agy <dir> <id>`), whose answer (a new session id, never the source's) a new tab then loads by id; never a mode or any other field; refused for an agy that does not announce `sessionCapabilities.fork` | built (fake agy only) |
| `authenticate`, `logout`, `session/resume`, `session/fork`, `session/close`, `session/list`, `session/set_model`, `fs/*`, `terminal/*` on a session's connection | never sent (refused at the client's one write site and by the proxy) | excluded; `session/list` and `session/fork` go only through the helper's short process above (`acpOneShot`, `remote-helper/agent_agy_oneshot.go`); `session/set_model` is not used (the config option is the one path) |
| `agy usage --json` (outside ACP) | the limits button: the helper's `agent-usage agy` runs it in a fresh temporary directory and prints only each model group's name, models and two windows; the pane shows the group of the model in use (`limits` event) | built (fake agy only) |
| any other request of agy's | answered "method not found" | built |

Approve-for-the-session, archive and delete of earlier sessions, and subagents are reported as unsupported in the
session's capabilities; steer, images (when agy announces them), file mentions and Fork (when agy announces
`sessionCapabilities.fork`) are reported; the usage meter reports tokens, the context window and rate limits, never a cost. The un-asked-action indicator and the level rules are in
[agent-pane-controls.md](agent-pane-controls.md#antigravity-agy-levels).

### agy surface probed for the controls

Probed on 2026-12-22 against agy 1.6.1 with no model quota, in two setups. **Real account:** the user's own sign-in
and home, agy by its absolute path, never the skip flag, every request denied, no prompt sent, under `sandbox-exec`
with an allow-default profile that denied writes to agy's settings, `config/` and trust files (none was attempted;
their size and time were unchanged). **Fake endpoint:** (a throwaway home with a literal
fake key, the model endpoint a fake on loopback, the strict profile of `scripts/agy-acp-lib.mjs`), for everything
that needs a prompt; the fake model answers text, or a tool call the probe scripts. (P) below is the real account,
(P, fake) the fake endpoint, (U) not seen. Both left nothing running; the real account kept two empty conversations
(the probe's session and its fork, never listed: no turn).

| Surface | What agy offers | Evidence |
| --- | --- | --- |
| `initialize` | protocol 1; `loadSession`; `promptCapabilities` `image`, `audio`, `embeddedContext` all true; `sessionCapabilities` `resume`, `close`, `load`, `list`, `additionalDirectories`, `fork`; `mcpCapabilities.http`; `auth.logout`; `_meta.antigravity` `tier`, `systemPrompt.append`, `autoReview`, `turnUsage`; three sign-in methods (Google, Gemini API key, Agent Platform) | (P) |
| `session/new` answer | `sessionId`, `models` (23 ids on this account: each model times its effort, `gemini-4-neon-high` ...; Claude Opus and Sonnet 5.5 and two orchestrator models included), `modes` (`default`, `accept-edits`, `auto`, `plan`, each with a description), `configOptions`, `_meta.antigravity.tier` (the plan's name and an upgrade address) | (P) |
| Config options | three `select` options with `currentValue` and `options` (`value`, `name`): `model` (8 base models), `thought_level` (Low, Medium, High, Extra for Gemini Neon; 3 levels for Gemini Carbon), `mode` (the four modes) | (P) |
| `session/set_config_option` | answers the whole `configOptions`; a model change replaces the `thought_level` options and resets it to the new model's default, and emits two `config_option_update` and two `available_commands_update`; an unknown value is -32602 with agy's text ("Unknown model ID", "Thinking level ... is not offered for model ..."); the next turn calls the chosen model; accepted during a turn; nothing written to agy's settings | (P); next turn, during a turn (P, fake) |
| Choice across a reload | after `session/load` (or `session/resume`) in a new process the model and thinking level are agy's defaults again, not the session's last choice | (P, fake) |
| Mode through the config option | `session/set_config_option` with `configId: mode` changes the mode **without** a `current_mode_update` on 1.6.1; 1.6.4 sends one for it too (see [the Auto probe](#agy-auto-probed-with-a-real-model)). Never sent either way | (P, fake); 1.6.4 (P) |
| `session/set_model` (ACP unstable) | accepted (empty answer) | (P) |
| `available_commands_update` | after `session/new` and again after every config or mode change; each entry `name` and `description` only (no input hint); 53 on the probe account: agy's own and the user's skills (see [agy commands](#agy-commands)) | (P) |
| `usage_update` | at `session/new` (`used: 0`, `size: 1048576`) and after each model call (`used`, `size`, `_meta.antigravity.turnUsage`: input, output, cached read and write, thought, total tokens) | (P); per call (P, fake) |
| `session/prompt` answer | `stopReason` and `usage` (the same six token counts); no cost anywhere | (P, fake) |
| A second prompt during a turn | accepted; the first ends `end_turn` without `usage`, the second carries it; the model sees the second as the next user request | (P, fake) |
| Images, audio, embedded context | an `image` block reaches the model as `inlineData` and is stored in agy's data directory; `audio` the same; a `resource` (with text) and a `resource_link` become an `@[path]` mention, the embedded text sent along | (P, fake) |
| `session/list` | `sessions` of `sessionId`, `cwd`, `title`, `updatedAt`; `cwd` filters by exact directory; a session with no turn is not listed; no `nextCursor` at 12 sessions; `_meta` none | (P) |
| `session/fork` | accepted on an empty session and on one with turns: a new session id, no model call, the fork's `session/load` replays the whole conversation; its title is its first message | (P); with turns (P, fake) |
| `session/resume`, `session/close` | both accepted (resume answers like `session/new`, no replay) | (P) |
| `update_steps` | a `tool_call` of kind `other`, title "Run update_steps", completed at once with no request; `rawInput.steps` is the full list (at most 12) of `title` and `status` (`pending`, `in_progress`, `done`, `skipped`, `failed`), each call replacing the last; no ACP `plan` update | schema and shape (P, fake) |
| `schedule` (a one-shot timer) | a `tool_call` of kind `other`; the prompt stayed open until the timer fired and the wake-up ran inside it (3 s timer) | (P, fake); a recurring or daemon schedule firing outside a prompt (U) |
| `invoke_subagent` | a `tool_call` of kind `other` with `TypeName`, `Role`, `Prompt` (and `Model`, `Workspace`); no update for another session id reached the client | row shape (P, fake); a subagent that runs (U) |
| Tools declared to the model | `read_file`, `run_command`, `manage_task`, `update_steps`, `send_message`, `schedule`, `invoke_subagent`, `define_subagent`, `manage_subagents`, `write_file`, `edit_file`, `search_web`, `run_workflow`, `swarm`, `ask_question` | (P, fake) |
| Plan limits | not over ACP; `agy usage --json` (outside ACP, no model call): groups ("Gemini Models", "Claude and GPT models"), each with a `weekly` and a `5h` bucket of `remaining_fraction` and `reset_time`; its answer also names a `conversation_id` | (P) |

### agy Auto, probed with a real model

Probed on 2026-12-25 against agy 1.6.4, a real signed-in session with model turns (the one probe in this section
that spent quota). All (P) unless marked.

| Surface | What agy does |
| --- | --- |
| Modes | `session/new` lists `default`, `accept-edits`, `auto` ("Approve edits and safe commands; ask before irreversible actions.") and `plan`, the same in `modes.availableModes` and in the `mode` config option; it always starts at `default` |
| `session/set_mode auto` | answers `{}`, then `current_mode_update(auto)` and `config_option_update(auto)` |
| Without asking, at Auto | edits; `ls`; an `rm` in the working directory; reads outside the working directory; a network `curl` (agy's sandbox blocked it, agy told the model to retry with `rawInput.BypassSandbox: true`, and that retry ran with no request) |
| The one request seen | `rm -rf` with `BypassSandbox: true`: `session/request_permission` with allow and deny and `_meta.antigravity.autoReview` `{ decision: 'escalated', mode: 'auto' }`; a deny ended the turn |
| Sandbox | Auto turns agy's sandbox on itself. Auto was still listed on a host whose sandbox could not start; plain commands then failed closed (exit 71). agy's documentation says Auto is not offered where unprivileged user namespaces are blocked (Linux) (D) |

Not verified: whether the `rm -rf` request comes in a normal run (seen once); writes outside the workspace; Linux
and a remote host; MCP tools and subagents under Auto; Auto after `session/load` or a resume; how Auto combines with
the skip flag and with strict rules in agy's settings. What the cockpit does with these:
[agent-pane-controls.md](agent-pane-controls.md#antigravity-agy-levels) "Auto".

### agy commands

A typed command is sent by `session/prompt` as plain text, and agy decides what it is (P, fake): a command or skill
reaches the model as the user's text with agy's own instruction for it added to the same message (`/name is a [Slash
Command]: ...`, or a skill's file path to read); `/usage` and `/compact` are agy's own and run without a model turn of
the usual kind; anything else (`/no-such-command`) reaches the model as text. So every listed command works when
sent as a prompt; what it then does is the model's and agy's tools', under the session's level. The pane's own
`/restart` is the one command never sent: it stops agy and loads the same session in a new `agy acp` at the session's
recorded level, the model and thinking set again (BM `reload`; [Restart in place](agent-pane-controls.md#restart-in-place)); a command agy listed as `restart` is not
listed.

| Command | Kind | What it does | Notes |
| --- | --- | --- | --- |
| `/usage` | agy's own | answers the session's context and token figures and the account's quota as text; no model call (P, fake) | safe; also the only in-session quota source |
| `/compact` | agy's own | with history: one summary call, no answer text, the conversation replaced by the summary (P, fake); on an empty session it reached the model as text | the pane can run it as typed |
| `/goal <objective>` | agy's own | installs a stop hook: agy re-prompts the model ("Stop hook blocked termination ...") until it answers `<!-- GOAL_COMPLETE -->`, at most 10 continuations per prompt, and **the goal stays on for every later prompt of the session**; `/goal` and `/goal clear` did not end it; `session/cancel` ends the prompt (P, fake) | up to 11 model calls per message; nothing over ACP reads or clears a goal |
| `/plan` | instruction | "think and plan carefully ... get user approval on the plan" added to the message; does not change the mode (P, fake) | not the Plan level |
| `/grill-me` | instruction | an interview through `ask_question` (P, fake) | questions arrive as cards |
| `/learn` | instruction | persist "updated or new skills or rules" from the conversation (P, fake) | writes agy skill or rule files, through agy's own write tool |
| `/schedule` | instruction | "use the schedule tool" (P, fake) | starts timers or cron jobs that prompt the session later |
| `/browser` | instruction | run the `browser` subagent through `invoke_subagent` (P, fake) | a browser on the session's host (U) |
| `/swarm`, `/run-workflow`, `/agy-customizations`, `/antigravity-guide` | built-in skill | the skill's file path to read (P, fake) | agy describes `/swarm` as "Preview & Quota Heavy": several agents in parallel |
| `/teamwork`, `/boost` | listed on the signed-in account only | multi-agent orchestrators ("a team of agents", "multi-agent orchestrator") | (U): not offered in the fake home, not sent |
| the user's skills | skill | the skill's file path to read, like the built-in ones (P, fake, built-in skills) | 39 of the 53 on the probe account, from the user's own skills directory |

## Grok (`grok agent stdio`)

Grok Build is a native harness: `grok agent stdio` runs as the child of the helper's broker on the
session's host, behind the broker's ACP proxy with grok's own row of the allowlist tables (`acpGrokTable` in
[agent_acp_grok.go](../../remote-helper/agent_acp_grok.go), `GROK_TABLE` in
[protocol.ts](../../electron/main/agent/host/acp/protocol.ts)), and
[GrokAdapter](../../electron/main/agent/host/grok/adapter.ts) is a view of it, as the agy adapter is of agy. It also
keeps "Open in terminal" (its own terminal UI in a terminal tab, on this computer or a connected host); the two views
are separate tabs with no switch between them, and one session has one writer across both (see
[unified-tabs.md](unified-tabs.md), "Creating a tab"). Everything below is from the code and from stand-in tests (a
fake grok over the real helper, an in-memory proxy); the wire shapes come from recorded runs of grok 2.0.31 made
before this integration. No grok was run for this inventory, and no turn with a real grok has been run in the app.

| Capability | Grok | Cockpit | Status | Verified |
| --- | --- | --- | --- | --- |
| New session | `session/new` | Start in the New agent dialog; the helper launches grok with no session, the adapter opens one | plumbing | the fake grok over the real helper |
| Earlier session | `session/load` by id (a lowercase UUID) | a resume from the list or an ended pane, a restart and a restore. A live broker of this project in the same directory that holds the id is attached to; a broker of another project or directory, or a grok terminal pane of any project, refuses it; an id the renderer named is launched only when grok's own list for the directory returns it; a holder source that cannot be read refuses | control | the fake grok over the real helper |
| List | `session/list` | the helper's own short `grok agent stdio` (`agent-threads grok <dir>`), approved directory only; no archive or delete | control | the helper's stand-in tests |
| History | the load's replay | the transcript of a loaded session; a view attached to a running broker reads the proxy's ring from its start | plumbing | the fake grok over the real helper |
| Approval level | the environment at start: `GROK_AUTO_PERMISSION_MODE=false` makes grok ask | Ask on every start, set by the helper; the picker shows Ask only; no Preferences default, no Auto, no skip | control | the fake grok's recorded environment |
| Conversation mode | `session/set_mode` (`default`, `plan`, `ask`) | the Mode picker (Agent, Plan, Questions only): what grok is told to do, never a permission level, no restart | control | the fake grok over the real helper |
| Approvals | `session/request_permission` | a card offering only an `allow_once` or `reject_once` option and `allow-edits-session` by its exact id; an "always" option is neither offered nor answered (grok keeps it in its own settings), in the adapter and again in the helper | control | tests, and the fake grok over the real helper |
| Un-asked action | a tool call with `_meta["x.ai/tool"].read_only` not `true` and no request; not `search_tool`, `spawn_subagent`, grok's read of its own output (`get_command_or_subagent_output`, by its exact shape) or a load's replayed child call (`_meta.isReplay`) | ends the session with a notice naming grok's own rules: the cockpit cannot tell a held rule from a skipped prompt | pane | tests |
| Send, Interrupt | `session/prompt`, `session/cancel` with `_meta.cancelSubagents: false` | send, the host queue, Interrupt (background work keeps running) | control | the fake grok over the real helper |
| Send now | `_x.ai/interject` with a fresh id | only while a turn runs; listed until grok settles it, with Withdraw (`_x.ai/interject/withdraw`) | control | tests, and the fake grok over the real helper |
| Background work | `_x.ai/task_backgrounded`, `_x.ai/task_completed`, `subagent_spawned`, `subagent_finished`, the two live lists | rows for shell tasks and subagents, trued up after every load; a row ends only on grok's report | pane | tests |
| Stop one subagent | `_x.ai/subagent/cancel` | Stop this subagent on its row | control | tests |
| Stop one task, Stop all | `_x.ai/task/kill`; `session/cancel` with `cancelSubagents: true`, then `_x.ai/session/background_work/kill` | Stop on each background command and Stop all, in the composer's background section. Close tab and every stop main asks for run Stop all first | control | tests, and the fake grok over the real helper |
| A turn grok starts by itself | a turn's update with no client prompt open | shown as a running turn (a message waits, Interrupt cancels it); with no view attached the proxy cancels it and the next view says so. An update of a tool call that began earlier starts no such turn | pane | tests; the helper's stand-in tests |
| Model | `session/set_config_option` `model` | the model picker, only with more than one listed model, only a listed id; the pick is kept by session id in the app (`grok-session-choices.json`) and set again after a load | control | tests |
| Effort, thinking level | none in 2.0.31 | none | n/a | - |
| Plan display | `session/update` `plan` | the plan row | pane | tests |
| `/` list | `available_commands_update` | listed and sent as typed text; grok's configuration commands (`/always-approve`, `/hooks-trust`, `/hooks-add`, `/hooks-remove`, `/hooks-untrust`, `/auto-review`) are refused by the pane, the host and the adapter and never listed | typed | tests |
| Images, `@` mentions | `image` blocks when `promptCapabilities.image` is announced; `resource_link` | offered as for agy | control | not run for grok |
| Rate limit | -32003, or the `rate_limit` stop reason | a notice naming the limit; the turn ends; nothing is retried | pane | tests |
| Usage, context, cost | not read | no meter | gap | - |
| Restart in place | a new `grok agent stdio` loading the same session (`session/load`) | a typed `/restart`, handled by the pane: refused while a background row runs, after the one-writer check, at Ask; a command grok listed as `restart` is not listed; see [Restart in place](agent-pane-controls.md#restart-in-place) | pane | the fake grok over the real helper |
| Fork, rewind, compact, archive, delete, rename, `/cd` | not on grok's allowlist | not offered | gap | - |
| Sign-in, trust | `authenticate`, `_x.ai/auth/*`; a folder-trust request | never sent and never answered: the pane says to sign in, or to decide trust, in grok's own terminal UI | decided-against | tests |
| grok's own files | `~/.grok`, Claude settings grok imports | never written by any control | decided-against | the fake grok's home unchanged over the manager suite |
| One writer | `session/load` answers -32600 `held_by_other_process` for a session another grok process holds | main decides first (brokers of every project, remembered tabs, terminal panes, starts under way; an unreadable source refuses); grok's own refusal fails the start naming the holder and the broker launched for it is stopped | plumbing | the fake grok over the real helper |
| Version floor | `initialize`'s `_meta.agentVersion` | below `GROK_MIN_VERSION`, unreadable or another protocol version: refused, grok stopped | plumbing | tests |
| Remote host, another host | runs there under that host's helper | that host's approval list, helper and holder reads; grok found on the login-shell `PATH`, then `~/.grok/bin`, then `~/.local/bin`, and only with no `grok` anywhere an `agent` there by its real path (see the older Cursor agent below) | plumbing | the fake grok through the login-shell route |
| Terminal UI | `-s <uuid>`, `-r <uuid>` (a new session for an unknown id) | "Open in terminal"; main picks the id and the executable; an earlier session only after the holder and existence checks; no Resume in place | control | tests, stand-ins |
| The older Cursor agent | the date-versioned Cursor CLI, found as `agent` only when no `grok` is found anywhere, by its real path (`…/cursor-agent/versions/<version>/cursor-agent`; an `agent` under `~/.grok/` is grok itself, any other is ignored; `cursor-agent` is never looked up); no `agent stdio`, no `-s`/`-r`, an unknown word is a paid prompt, `--resume <uuid>` starts or opens a chat under that id, no lock, no non-interactive list (new sessions only) | "Open in terminal" only, as `<exe> --resume <uuid>` (a new id main's), with the consent and holder reads of the terminal tab; no Start, no model, approval or effort, no earlier-sessions list (its files are not read); every native run (a start, a restore, the list) refused by the helper; `agent-which grok` answers it apart (`legacyCursorAgent`, empty `path`) | control | stand-ins over the real helper, on this computer and the remote route; no real `agent` or `cursor-agent` was run |

## Cross-harness comparison

C = Claude, X = Codex, P = Pi, A = agy, G = Grok. The parity column compares Claude, Codex, Pi and agy; Grok's own
status per family is in [At a glance](#at-a-glance) and its mechanisms in [Grok](#grok-grok-agent-stdio). Parity: **same** (offered alike where the harness has it), **gap**
(supported by the harness but not offered for it), **n/a** (a harness lacks it). The family-level status of every
cell, with how it was verified, is [At a glance](#at-a-glance); this table names the mechanisms.

| Capability | Claude mechanism | Codex mechanism | Pi mechanism | agy mechanism | Grok mechanism | Cockpit C / X / P / A / G | Parity |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Start, resume | `query`, `resume` | `thread/start`, `thread/resume` | `--session-id` | `session/new`, `session/load` | `session/new`, `session/load` (the older Cursor agent: none, a terminal tab only) | control / control / control / control / control | same |
| Restart in place | a new binary, `resume` | a new app-server, `thread/resume` | a new Pi, `--session-id` | a new `agy acp`, `session/load` | a new `grok agent stdio`, `session/load` | pane / pane / pane / pane / pane | same (typed `/restart`; the restart rule in main) |
| List earlier sessions | `listSessions` | `thread/list` | none (files on disk; helper read) | `session/list` (the helper's short `agy acp`) | `session/list` (the helper's short `grok agent stdio`; the older Cursor agent: none, nothing listed) | control / control / control / control / control | same (P and A for an approved directory only) |
| History replay | `getSessionMessages` | `thread/items/list` | helper `agent-history pi` | `session/load` replay | `session/load` replay | plumbing / control / plumbing / plumbing / plumbing | same (C and P show the newest 200 messages; only X pages back on request, "Show earlier items") |
| Send, interrupt | prompt iterable, `interrupt()` | `turn/start`, `turn/interrupt` | `prompt`, `clear_queue` + `abort` | `session/prompt`, `session/cancel` | `session/prompt`, `session/cancel` (`cancelSubagents: false`) | control / control / control / control / control | same |
| Steer (Send now) | `priority: 'next'` | `turn/steer` | `steer` | a second open `session/prompt` | `_x.ai/interject` | control / control / control / control / control | same |
| Queue | host queue | host queue | host queue | host queue | host queue | control / control / control / control / control | same |
| Model | `setModel` | `model` | `set_model`, `get_available_models` | `session/set_config_option` `model` | `session/set_config_option` `model` | control / control / control / control / control | same (P also handles a typed `/model`) |
| Effort, thinking level | `effortLevel` | `effort` | `set_thinking_level` | `session/set_config_option` `thought_level` | none | control / control / control / control / n/a | same (P also handles a typed `/thinking`) |
| Fast mode, speed tier | `fastMode` | `serviceTier` | none | none | none | control / control / n/a / n/a / n/a | n/a P, A |
| Permissions | mode picker | preset picker | tool level (launch flags) | `session/set_mode` levels, Skip permissions (a launch flag) | the environment at start (Ask only); conversation modes by `session/set_mode` | control / control / control / control / control | same (P has no approvals) |
| Approvals, questions | `canUseTool`, `AskUserQuestion` | approval and input requests | extension dialogs only | `session/request_permission`, `elicitation/create` (form) | `session/request_permission` (once options, and edits for the session) | control / control / control (questions) / control / control | same (approve for the session C, X only; deny-with-message C only; approvals n/a P) |
| Rename | `renameSession` | `thread/name/set` | `set_session_name` | none (agy titles the session itself) | none | pane / pane / pane / n/a / n/a | n/a A (the tab is renamed) |
| MCP status | `mcpServerStatus` | `mcpServerStatus/list` | none over RPC | none over ACP | none over ACP | control / pane / n/a / n/a / n/a | n/a P, A |
| MCP reconnect, toggle | `reconnectMcpServer`, `toggleMcpServer` | config write | none over RPC | none over ACP | none over ACP | control / not offered / n/a / n/a / n/a | gap (X needs a config write); n/a P, A |
| MCP sign-in, elicitation | `onElicitation` | `mcpServer/oauth/login`, elicitation | TUI `/mcp` only | `elicitation/create` (form) | none over ACP | control (no sign-in call) / control (sign-in local only) / n/a / control (forms) / n/a | built (rank 10) |
| Compact | `/compact` | `thread/compact/start` | `compact` (takes instructions) | `/compact` as text | not on the allowlist | typed / pane / pane / typed / not offered | same (instructions P only) |
| Goal | `/goal` (U) | `thread/goal/*` | none | `/goal` (a stop hook, no read or clear) | none | typed if listed / pane + goal row / n/a / refused / n/a | same for C, X (no goal row for C); gap A (rank 40) |
| Review | `/code-review` skill (U) | `review/start` | none (an extension could) | none (a skill could) | none | typed if listed / pane / n/a / n/a / n/a | same |
| Plan mode | `plan` permission mode | `collaborationMode` (exp) | none (an extension could) | `plan` mode | `plan` conversation mode | control / not offered / n/a / control / control | gap X (experimental) |
| Fork | `forkSession` | `thread/fork` | `fork`, `clone` | `session/fork` (the helper's short `agy acp`) | not on the allowlist | control / control / hidden / control / not offered | same for C, X, A; gap P (needs a decision) |
| Archive, delete | `archiveSession`, `deleteSession` | `thread/archive`, `thread/delete` | none over RPC | none over ACP (only `agy conversations clean`) | not on the allowlist | control (local only) / control / n/a / n/a / not offered | gap C on a remote host |
| Rewind | `rewindFiles` (files) | `thread/revert` (history) | `/tree` branch navigation (TUI) | none | not on the allowlist | control / control / not offered / n/a / not offered | built (rank 16, different meanings); gap P |
| Stop one subagent | `stopTask` | `turn/interrupt` on the child thread | none | none (children not reported) | `_x.ai/subagent/cancel` | control / control / n/a / not offered / control | same; A waits on rank 38 |
| Background work | `backgroundTasks` | background terminals (exp) | none | `schedule`, `manage_task` (U) | `_x.ai/task_*`, `subagent_*`, the live lists | not offered / not offered / n/a / not offered / pane | gap C, X, A (A: rank 42) |
| Images in prompt | content blocks | `image`, `localImage` | `images` on `prompt` | `image` block | `image` block | control / control (`image`) / control / control / control | built (ranks 6, 24, 33) |
| File mention | `@path` text (U) | `@path` text (`mention`, `fuzzyFileSearch` not used) | none over RPC | `resource_link` | `resource_link` | control / control / n/a / control / control | built (ranks 11, 36) |
| Shell escape | CLI only | `thread/shellCommand` | `bash` | none over ACP | none over ACP | n/a / pane / pane / n/a / n/a | built (ranks 15, 27); n/a C, A |
| Message box keys, sent-message recall | none (the cockpit's own) | none (the cockpit's own) | none (the cockpit's own) | none (the cockpit's own) | none (the cockpit's own) | pane / pane / pane / pane / pane | same (the pane's line editor and per-project history, harness independent) |
| Output style | `outputStyle` + list | none | none | none | none | control / n/a / n/a / n/a / n/a | n/a X, P, A |
| Reasoning summary, personality | none | `summary`, `personality` | none | none | none | n/a / control / n/a / n/a / n/a | same (X summary only; personality is deprecated in 0.178 and not offered) |
| Usage, context, cost | `result`, `getContextUsage` | `thread/tokenUsage/updated` (no cost) | `get_session_stats` | `usage_update` (no cost) | not read | pane / pane / pane / pane / not offered | same (cost C and P only; P's cost only when `harness.yaml` asks) |
| Plan limits | `usage_EXPERIMENTAL...` | `account/rateLimits/*` | none | `agy usage --json` (outside ACP) | a rate-limit turn end only | pane / pane / n/a / pane / n/a | same (A only when `harness.yaml` names a limit) |
| Slash-command list | `supportedCommands` | `skills/list` | `get_commands` | `available_commands_update` | `available_commands_update` | typed / typed / typed / typed / typed | same |
| Skills | `/` list | `skills/list` | `/skill:name` | in the `/` list | in the `/` list | typed / typed / typed / typed / typed | same |
| Hooks | settings | `hooks/list` | extensions | none over ACP | `/hooks-*` refused | plumbing / pane (count) / plumbing / n/a / n/a | near (count X only) |
| Extension status widgets | none | none | `setStatus`, `setWidget`, `setTitle` | none | none | n/a / n/a / pane / n/a / n/a | n/a C, X, A |
| Turn diff | none | `turn/diff/updated` | none | none | none | n/a / pane / n/a / n/a / n/a | same |
| Extra instructions at start | `systemPrompt` preset `append` | `developerInstructions` | `--append-system-prompt` | `_meta.antigravity.systemPrompt.append` announced (shape U) | not sent | not offered / not offered / not offered / not offered / not offered | gap all (rank 43) |

## Gaps worth building

Grok is not ranked here. What its pane does not offer yet, each with its mechanism in [Grok](#grok-grok-agent-stdio):
A usage meter, fork, rewind, compact, archive
and delete, `/cd`, and Resume in place of its terminal tab. On a host with only the older Cursor agent: an
earlier-sessions list (it has no non-interactive one; reading its chat files is not done) and a check that an earlier
chat exists in the directory before it is opened.

Ranked by value for the pane, with size (S, M, L). Every item keeps the
[controls rules](agent-pane-controls.md#key-design-rationale): session-only, no write to the
harness's config (no `config/value/write`, `config/batchWrite`, `updateSettings`,
`skills/config/write`, `experimentalFeature/enablement/set`), the directory consent a session
already needs (`consentedRoot`), and for anything dangerous the user's selection is the
confirmation and main still requires `confirmed: true`.

Built from this list, so no longer gaps: ranks 1 (Compact) and 2 (Goal) for Codex; see
[agent-pane-controls.md](agent-pane-controls.md#thread-actions-compact-and-goal). Claude ranks 7 (output style,
advisor and auto-compact pickers), 8 (refusals, lost writes and the `commands_changed` filter) and 13 (`dontAsk`)
were built together; see [agent-pane-controls.md](agent-pane-controls.md#claude-output-style-advisor-and-auto-compact)
and [Permission modes](agent-pane-controls.md#permission-modes). Codex ranks 3 (Review), 12 (Turn
diff) and 14 (Reasoning summary; personality decided against) were built together, in the adapter only (no new host op):
status built, verified by tests and a no-quota probe, not in the real app or with a model turn; see
[agent-pane-controls.md](agent-pane-controls.md#codex-review-turn-diff-and-reasoning-summary). The personality
is not offered: codex 0.178 deprecated it (no model takes one, and it no longer selects a style). Ranks 4 (Fork, Claude and Codex, the whole
conversation; a fork point is not built) and 5 (Stop one subagent, Claude and Codex) were built together; see
[agent-pane-controls.md](agent-pane-controls.md#fork-and-stopping-one-subagent). The Pi model picker
(`get_available_models`, `set_model`, a typed `/model` handled by the pane) was built with the Pi
inventory and is not ranked. Pi ranks 17 (thinking level and `/thinking`), 19 (compact now), 20 (the `/`
list) and 21 (Send now) were built together; see
[agent-pane-controls.md](agent-pane-controls.md#pi-thinking-commands-compact-and-send-now). Pi ranks 18 (context
meter and cost, with `get_session_stats` on the allowlist and the `pi` section of `harness.yaml`, reference
[harness-yaml.md](../reference/harness-yaml.md)), 22 (session name and model sync) and 25 (extension status row) were
built together; see [agent-pane-controls.md](agent-pane-controls.md#pi-usage-session-name-and-extension-status).
Ranks 6 and 24 (images in a prompt, Claude, Codex and Pi) were built together; see
[agent-pane-controls.md](agent-pane-controls.md#images-in-a-prompt).
Ranks 15 (Codex shell escape `!`, `thread/shellCommand`) and 27 (Pi's `bash`, with `!!` for `excludeFromContext`)
were built together: status built, verified by tests and a no-quota probe with a harmless command, not in the real app
or with a model turn; see [agent-pane-controls.md](agent-pane-controls.md#shell-escape). Claude has no equivalent: a
`!` message stays text.
Ranks 9 (archive and delete from the resume list, Claude on this machine and Codex on either side) and 23 (Pi's
earlier-sessions list) were built together; see
[agent-pane-controls.md](agent-pane-controls.md#earlier-sessions-archive-delete-and-pis-list). Claude's archive and
delete on a remote host were not: they would need the helper to reproduce the SDK's own files. Ranks 10 (MCP
sign-in and input: Claude and Codex elicitation cards, Codex sign-in for a session on this computer; Claude has no
sign-in call) and 11 (`@` file mention, both, through the helper's `agent-files` rather than codex's
`fuzzyFileSearch`) were built together; see [agent-pane-controls.md](agent-pane-controls.md#mcp-sign-in-and-input)
and [agent-pane-controls.md](agent-pane-controls.md#file-mentions). Rank 16 (Rewind: Claude files through file
checkpoints, Codex history through `thread/revert`, dry run first and main's own confirm) was built; see
[agent-pane-controls.md](agent-pane-controls.md#rewind). The other ranks keep their numbers.

Pi's gaps are ranked from 17 on, in their own order (Pi parity first, then the rest); ranks 1 to 16
are not re-ranked against them. agy's are ranked from 28 on, in [their own table](#agy-gaps-ranks-28-to-42). Rank 43 (extra instructions at start, every harness) was ranked after them and is in the table below. For Pi, adding a command means adding it to `PI_COMMANDS` on purpose
and checking it against [Pi vs the cockpit invariants](#pi-vs-the-cockpit-invariants).

| Rank | Gap | Harness | Mechanism | Value | Size | Safety notes |
| --- | --- | --- | --- | --- | --- | --- |
| 26 | Fork and clone | Pi | `get_fork_messages`, then a new tab; `fork`/`clone` themselves move the running process | try another direction | L | needs the decision in [Pi vs the cockpit invariants](#pi-vs-the-cockpit-invariants): never change the session behind an agent id |
| 43 | Extra instructions at start | Claude, Codex, Pi, agy | Claude: `systemPrompt` `{type: 'preset', preset: 'claude_code', append}` (S; the cockpit passes the preset with no `append`); Codex: `developerInstructions` on `thread/start` and `thread/resume` (P; `baseInstructions` replaces Codex's own prompt); Pi: `--append-system-prompt` (D; `--system-prompt` replaces Pi's own); agy: no request field seen: `initialize` announces `_meta.antigravity.systemPrompt.append` (P) but its shape was not probed, and the helper refuses any `_meta` on `session/new` (`remote-helper/agent_agy_contract_test.go`), so today the only path is a first message | standing guidance for one session (a role, a constraint, a style) without editing `CLAUDE.md` or `AGENTS.md` or the harness's config | M (agy: L, it needs a probe and both allowlists) | a start option like approval, model and effort (`src/shared/agent/startOptions.ts`): checked in main before consent and before anything spawns, refused with nothing written; stored by agent id like the effort record (`agent-efforts.json`) and supplied again on every start of that agent id (resume, restart, revive, `/cd`), since a new binary keeps none of it (whether a resumed Codex thread keeps its developer instructions is (U)); a length cap and no control or invisible characters (as `checkShellCommand`); carried in the start spec to the helper for a session on another host (an older helper refuses the field by name, and the option is then withdrawn with the reason); append only, never a replacement of the harness's own prompt; never written to the harness's config; agy: the `_meta` shape probed first, then the helper's `session/new` check and the adapter's exact keys widened for that one key only |

### agy gaps (ranks 28 to 42)

agy's gaps are ranked from 28 on, by use in daily work, from the [probed surface](#agy-surface-probed-for-the-controls);
ranks 1 to 27 are not re-ranked against them. Every rank keeps the agy invariants of
[agent-pane-controls.md](agent-pane-controls.md#antigravity-agy-levels) and of the repository's `CLAUDE.md` (consent
through `consentedRoot`, one writer per session id per host, the level rules and the un-asked-action indicator,
nothing written to agy's configuration), and every new ACP method is added to BOTH allowlists, the adapter's
(`ACP_CLIENT_REQUESTS`, `electron/main/agent/host/acp/protocol.ts`) and the helper proxy's (`acpAgyTable.forwarded`,
`remote-helper/agent_acp.go`), with its parameters checked by exact keys; an older helper refuses it, and the control
is then absent with the refusal's reason. The earlier-sessions list and Fork are the one deliberate exception: `session/list` and `session/fork`
are in neither list, and are sent only by the helper's own short `agy acp` (`acpOneShot`), never on a session's
connection, so a view can never send them. Not gaps, because ACP has none of them: approve for the session (agy offers
allow once and reject once), deny with a message, rename (the title is agy's own, shown, never the tab label), MCP
status and control, archive and delete (only `agy conversations clean`, a CLI that deletes files).

| Rank | Gap | What agy exposes (evidence) | Cockpit area and what is reused | Size | Depends on | Safety, invariants and agy limits |
| --- | --- | --- | --- | --- | --- | --- |
| 28 | `/` list: agy's commands and the user's skills (**built**: fake agy only) | `available_commands_update`, `name` and `description`, refreshed after every config or mode change (P); each works when sent as a prompt, agy adds its own instruction (P, fake); see [agy commands](#agy-commands) | the `/` menu (`commands: 'slash'` and the `commands` event, as Pi's `get_commands` list); a listed command is sent as typed text, the refusal of typed agy commands goes | S | none | every command runs as the user's own message under the session's level, so agy still asks for each edit and command at Ask; `/learn` writes agy skill or rule files and `/schedule` starts timers, both through agy's tools; `/swarm`, `/teamwork`, `/boost` are quota heavy; `/goal` stays refused with a reason until rank 40 is decided; descriptions are agy's text, plain and clipped; no input hint exists |
| 29 | Model and thinking pickers (**built**: fake agy only; re-applied after a load) | config options `model` (8 base models on the probe account, Claude Opus and Sonnet 5.5 among them) and `thought_level` per model; `session/set_config_option` answers the whole config, an unknown value is -32602 with agy's text, no settings written (P); the next turn uses the model, a change during a turn is accepted, a model change resets the thinking level to the model's default (P, fake) | the model picker (`models` event, `model` op, `setModel`) over the `model` option; the Thinking picker through the settings mechanism (as Pi's `thinking` setting) over `thought_level`, shown only when the model has options; `config_option_update` folded as the value in use (also another view's change, from the ring) | M | the helper's allowlist (Go) | send only `configId` `model` or `thought_level` with a value agy last offered; **the helper refuses `configId: mode`**, which changes the permission mode with no `current_mode_update` (P, fake), and the adapter reads the mode in every `config_option_update` as a mode report under the unrequested-mode rule; the choice does not survive a `session/load` in a new process (P, fake): re-apply it after the load as the mode is, or show agy's default with a notice (decide in the package); never the 23 variant ids of `models` |
| 30 | Context meter (**built**: fake agy only) | `usage_update` `used` and `size` at the start and after each model call, `_meta.antigravity.turnUsage` and the prompt answer's `usage` (input, output, cached, thought, total tokens); no cost (P; per call P, fake) | the usage meter (`usage` event; `capabilities.usage` tokens and context window, no cost, no rate limits); `usageShownFor` gains agy (context shown with no `harness.yaml` section) | S | none | read only; a prompt that a second prompt ended has no `usage` (the meter keeps the last `usage_update`); `/compact` drops the figure to the summary's size |
| 31 | Send now (steer) (**built**: fake agy only) | a second `session/prompt` during a turn is accepted; the first ends without `usage`, the second carries it; the model reads it as the next request (P, fake) | the queue's Send now (`capabilities.steer`); the proxy already allows several open prompts and ends the turn when none is open | S | none | the message is not delivered mid-tool: agy takes it at its next step; with a goal on (rank 40) a steer starts goal continuations; images ride along once rank 33 lands |
| 32 | Plan display (**built**: fake agy only) | `update_steps` tool call: `rawInput.steps` (at most 12) of `title` and `status` (`pending`, `in_progress`, `done`, `skipped`, `failed`), the full list each call (P, fake); no ACP `plan` update | the `plan` event and the plan display Claude's and Codex's plans use; the tool row is folded into it, history replay included | S | none | display only; the plan event's three states need a mapping for `skipped` and `failed` (shown as their word, never as done); a Plan-level plan is a separate artifact (`implementation_plan.md` in agy's `brain/`, shown as a file change) |
| 33 | Images in a message (**built**: fake agy only) | `promptCapabilities.image` (P); an `image` block reaches the model as `inlineData`, stored in agy's data directory (P, fake) | Images in a prompt (attach, paste, drop; `images` capability; `image` blocks before the text) | S | none | the helper passes the prompt's JSON as sent; per-model image support is not reported (U), so the capability follows `promptCapabilities`; `audio` is also accepted (P, fake) but the composer has no audio |
| 34 | Earlier sessions (**built**: fake agy only) | `session/list` with `cwd`: `sessionId`, `cwd`, `title`, `updatedAt`; exact-directory filter; a session with no turn is not listed (P); sessions of the Antigravity App and IDE are not listed (D) | the launcher's resume list (`listSessions`); Resume is the existing agy resume (`agent:start` naming the id: Ask, one writer, `oneStart`) | M | a lister: a helper command that runs a short `agy acp` (no session) for `initialize` and `session/list`, or a live broker of the same host; both allowlists | only for a directory approved for agy (`consentedRoot`); a session the user has open in agy's own terminal UI is listed and the cockpit cannot see that hold (outside the one-writer guard, as today); titles are agy's text |
| 35 | Plan limits (**built**: fake agy only; the real output's shape not checked) | `agy usage --json` (outside ACP, no model call): per model group, a `weekly` and a `5h` bucket of `remaining_fraction` and `reset_time` (P); `/usage` gives the same as text (P, fake) | the limits button (`limits` event, `fiveHour` and `sevenDay`) for the group of the model in use; an `agy` section in `harness.yaml` naming `five-hour-limit`, `weekly-limit` ([harness-yaml.md](../reference/harness-yaml.md)) | M | a helper command running `agy usage --json` on the session's host; the `harness.yaml` schema | account figures only, no credential; `agy usage` runs ONLY while the host's `harness.yaml` names an agy limit (owner decision D2; default off); read at attach and after a turn, one read a minute per host shared by every view (main's reader); never `/usage` as a prompt for it (it would add a turn to the conversation); whether `agy usage` leaves a conversation of its own (it names a `conversation_id`) is (U) |
| 36 | `@` file mentions (**built**: fake agy only) | a `resource_link` (or a `resource` with text) becomes an `@[path]` mention the model reads (P, fake); whether typed `@path` text is expanded is (U) | `@` file mentions (`fileMentions`, the helper's `agent-files` search); the chosen file sent as a `resource_link` block | S | rank 33's prompt blocks | the helper's path checks keep the file inside the session directory; agy reads it with its own read tool under the session's level |
| 37 | Fork into a new tab (**built**: fake agy only) | `session/fork`: a new session id with the whole conversation, no model call; its title is its first message (P; with turns P, fake) | Fork in the pane header (offered only when agy announces `sessionCapabilities.fork`) and `fork.ts`'s rules (new agent id, `consentedRoot`); an agy fork always starts at Ask (owner decision D1), with agy's own model and thinking defaults | M | a fork made by a short `agy acp` in the helper (the source broker's proxy binds one session), then a new tab loading the fork's id; both allowlists | the source is only read by the fork, and whether a fork made while the source's broker writes a turn is consistent is (U): fork only an idle source; the fork is a new conversation for the one-writer guard |
| 38 | Subagents | `invoke_subagent`, `swarm`, `run_workflow`, `manage_subagents` are tool calls of kind `other` (P, fake); no update of a child conversation reached the client (P, fake); their approvals reach the parent session (D) | the Subagents area, once agy reports children | L | agy reporting child conversations over ACP (U) | until then they stay tool rows; `/browser`, `/swarm`, `/teamwork`, `/boost` start them |
| 39 | Auto level (**built**: the default of a new session; real agy 1.6.4 probed, the adapter checked against the fake agy only) | `auto` mode, offered by a signed-in session ("approve edits and safe commands; ask before irreversible actions") and set by `session/set_mode` (P); turns agy's terminal sandbox on itself (P); see [the Auto probe](#agy-auto-probed-with-a-real-model) | the level picker (`changed` tone, `AGY_AUTO_TONE`), the Preferences default, the helper's `acpAgyTable.modes` | S | none (the owner decided: Auto is the default on every harness) | offered only when the session lists it; not listed, refused or an older helper is Ask with a notice; a resume and a fork still start at Ask; nothing is watched for un-asked actions at Auto; agy's reviewer is opaque and granted a network command outside the sandbox with no request; "offered" does not prove the sandbox works |
| 40 | `/goal` | agy's own stop hook: up to 10 continuations per prompt until the model writes `<!-- GOAL_COMPLETE -->`, on for every later prompt; no ACP read or clear; `/goal clear` did not clear it (P, fake) | the `/` list only (no goal row: nothing to read) | S | the owner's decision | quota: up to 11 model calls per message for the rest of the session; listing it as is, refusing it, or listing it with the cost stated is the decision |
| 41 | Account tier | `_meta.antigravity.tier` (plan name, upgrade address) on `session/new` (P) | a line in the setup panel | S | none | display only; the upgrade address is never opened by the pane |
| 42 | Background work outside a prompt | a one-shot `schedule` kept its prompt open until it fired (P, fake); a recurring or daemon schedule, `manage_task` background tasks and subagent wake-ups outside a prompt are (U) | the broker's prompt bookkeeping and idle reaper | L | a probe of a daemon schedule (no quota on the fake endpoint) | today a request raised outside a prompt with no view attached is declined, and the idle reaper stops an agy with no open prompt, which may end its schedules |

## Keeping this current

**The rule.** Any change that adds, removes or changes a harness capability the cockpit offers updates, in the same
change, the matching cell of [At a glance](#at-a-glance), its row in the harness's own section, the
[cross-harness comparison](#cross-harness-comparison) row and the [gaps list](#gaps-worth-building) (a gap built is
marked built; a gap found is ranked). Such a change is any of: an adapter capability flag (`capabilities()` of an
adapter under `electron/main/agent/host/`, the `HarnessCapabilities` type in `src/shared/agent/types.ts`), a start
option (`src/shared/agent/startOptions.ts`), a pane control or a typed command the pane runs or lists
(`src/renderer/agent/`), a harness version floor (`CLAUDE_MIN_VERSION`, `CODEX_MIN_VERSION`, `PI_MIN_VERSION`,
`AGY_MIN_VERSION`, `GROK_MIN_VERSION`), or a harness's protocol allowlist (`PI_COMMANDS`; `ACP_CLIENT_REQUESTS` with the helper's
`acpAgyTable.forwarded` and `acpAgyTable.configIDs`; grok's `GROK_TABLE` with the helper's `acpGrokTable`; Claude's `SETTINGS_COMMANDS` and `NEVER_OFFERED`). The author of the change does it,
agent or person; a review reads the matrix diff beside the code diff. When rows are re-verified, the matrix's as-of
date (the first line of At a glance, and [Version basis](#version-basis)) is moved to that day and commit. The same
instruction is in the repository's `CLAUDE.md` ("Agent pane: settings are controls, not slash commands") and pointed
to from `AGENTS.md`, so no copy is the only one; the wiring checklist of
[agent-pane-controls.md](agent-pane-controls.md#adding-a-control-checklist) names the matrix too.

**Machine-checked** by [`harnessInventory.static.test.ts`](../../electron/main/agent/harnessInventory.static.test.ts),
which reads this document: under Matrix every `|` block is a well-formed table (a stray row after a blank line, or
a block with no delimiter row, fails); every matrix table has exactly the columns Capability, Claude, Codex, Pi, agy,
Grok, Notes; the tables and their capability names, in order, equal the test's pinned list (9 tables, 72 rows: adding,
removing, renaming or moving a row edits that list in the same change); every row names a capability once and has a
cell per column; every cell is a status and a mark of the closed sets, and those sets are the ones the two tables
above define; a `decided-against` cell's row links its rationale; every link to an anchor of this document in At a
glance resolves to a heading; [Version floors](#version-floors) and Version basis each name all five floor constants,
and every row naming one states its value in the code.

**Not machine-checked:** whether a cell is still true of the code (a capability flag that flips fails nothing), the
marks, the per-harness rows, the comparison and the gaps list. A change of that kind is caught only by the rule above
and its review.

**Against a newer harness version:** follow [How to refresh this inventory](#how-to-refresh-this-inventory) (its probes
start no turn), update the per-harness rows and the Version basis, then the matrix cells they feed, and move the as-of
date. No test runs a harness; a floor raised in the code without this document fails the test.

## How to refresh this inventory

Run in a worktree (never the main one), with the repo's `tmp/` for output. No probe starts a
session, calls a model, or writes harness config. In a shell where `codex` is aliased, use
`command codex`. Steps 1 to 7 cover Claude and Codex; step 8 covers Pi; step 9 covers agy.

1. Versions: `command codex --version`; read `version` and `claudeCodeVersion` from
   `node_modules/@anthropic-ai/claude-agent-sdk/package.json`.
2. Codex schema:
   `command codex app-server generate-json-schema --out tmp/codex-schema`,
   `command codex app-server generate-ts --out tmp/codex-ts`,
   `command codex app-server generate-ts --experimental --out tmp/codex-ts-exp`.
3. Lists to diff against the tables:
   `node scripts/harness-inventory.mjs --codex-ts tmp/codex-ts --codex-ts-experimental tmp/codex-ts-exp --sdk-dts node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts > tmp/inventory-lists.txt`
   ([the script](../../scripts/harness-inventory.mjs) reads files only; an `X` prefix marks an
   experimental-only method). The JSON schema's `ClientRequest.json` `oneOf` is the stable count.
4. New fields on a method: compare `tmp/codex-ts/v2/<Params>.ts` with `tmp/codex-ts-exp/v2/<Params>.ts`.
5. Cockpit state: re-read the adapters' `capabilities()`, `start`, `send`, `notification`,
   `serverRequest` (Codex), `receive`, `ClaudeMapper.map`, `toAgentCommands` (Claude), `record`
   and `PI_COMMANDS` (Pi), and `AgentPane` `send`.
6. Slash commands: the official command reference pages for each CLI; which built-ins the Claude
   binary lists needs the no-quota probe in [agent-pane-controls.md](agent-pane-controls.md) "How to
   explore the SDKs for the next capability".
7. Update the Version basis table, every changed row, the comparison and the [At a glance](#at-a-glance) cells they
   feed; run the docs validator and `harnessInventory.static.test.ts`.
8. Pi: `pi --version`; the package directory is the target of `readlink -f "$(command -v pi)"` up to
   `@earendil-works/pi-coding-agent`. Diff the `RpcCommand` union in `dist/modes/rpc/rpc-types.d.ts`
   and the shipped `docs/rpc-commands.md`, `docs/json.md`, `docs/rpc-extension-ui.md` and
   `docs/slash-commands.md` against the Pi tables. Whether a command writes Pi's settings is in
   `dist/core/agent-session.js` (a `settingsManager` call, or `options.persist`, which RPC never
   passes) and `dist/modes/rpc/rpc-mode.js`. Probe with a throwaway Pi: `HOME`,
   `PI_CODING_AGENT_DIR` and `PI_CODING_AGENT_SESSION_DIR` under `tmp/`, `PI_OFFLINE=1`, a
   `models.json` in that agent directory with one provider whose `baseUrl` is a closed local port and
   whose `apiKey` is a literal placeholder, then `pi --mode rpc --session-id <uuid>` in a scratch
   directory. Safe to send: `get_state`, `get_available_models`, `set_model`, `set_thinking_level`,
   `get_available_thinking_levels`, `get_commands`, `get_session_stats`; `compact` only on a session with
   no messages (it refuses before any model call); `steer` outside a run (Pi holds it; `clear_queue`
   drops it). Never send `prompt`, `compact` on a session with messages (a model call), or the four setters
   that write `settings.json`. `bash` runs a command with no sandbox, so a routine refresh does not send it either,
   with one explicit, bounded exception: re-checking the shell escape's shapes may send `bash` with a harmless `echo`
   (and `sleep 5` followed by `abort_bash` for the cancelled answer), only in this throwaway setup (`PI_OFFLINE=1`,
   the throwaway home and agent directory, a scratch working directory), never with any other command. A prompt template in `<agent dir>/prompts/` and a skill in
   `<agent dir>/skills/` make `get_commands` list more than the bundled extensions. A resume probe
   needs a hand-written session file (header, one user and one assistant message, a
   `model_change`) in the session directory; no model call is needed.
9. agy: `/opt/homebrew/bin/agy --version` (by absolute path: a shell alias may add the skip flag, which is never
   passed). Signed-in surface, no prompt: `initialize`, `session/new` in a scratch directory outside any repository,
   then `session/set_config_option`, `session/list`, `session/fork`, `session/resume` and `session/close` on that
   session, every request agy makes denied, under `sandbox-exec` with a profile denying writes to agy's settings,
   `config/` and trust files; `agy usage --json` for the limit shape. Anything that needs a prompt uses the
   fake-endpoint method instead (a throwaway home, a literal fake key, `GOOGLE_GEMINI_BASE_URL` on
   loopback, the strict profile of `scripts/agy-acp-lib.mjs`): each command as a prompt in a fresh session, a second
   prompt during a turn, image and resource blocks, a scripted `update_steps`, `schedule` or `invoke_subagent` call,
   fork after turns, a reload after a config change. Never a prompt on the real account.

## References

- [agent-pane-controls.md](agent-pane-controls.md) — the rules, the control mechanism, permission
  modes and compatibility.
- [ui-subagents-area.md](ui-subagents-area.md) — the Subagents area and per-subagent stop.
- [unified-tabs.md](unified-tabs.md) — launch, consent, resume and remembered sessions.
- [Pi tool access, model and commands](agent-pane-controls.md) — launch, tool access, events and the probes behind them.
- Claude Code commands reference: `https://code.claude.com/docs/en/commands` (D).
- Codex CLI slash commands: `https://learn.chatgpt.com/docs/cli/slash-commands` (D).
- Pi RPC reference, events and slash commands: the `docs/` directory shipped in the installed
  `@earendil-works/pi-coding-agent` package (D).
