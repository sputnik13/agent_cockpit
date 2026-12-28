<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=architecture_breakout -->

# Unified Terminal and Agent Tabs — Architecture

## Summary

The structural view of the unified tab strip: which store owns which fact, the lifecycle of the entities
that carry state (a pending agent tab, an agent session's attention, a local session's connection), and the
cross-process flows (consent-gated start, the attention feed, a command hand-off, disconnect and reconnect).
The master section is "Unified Terminal and Agent Tabs" in [docs/ARCHITECTURE.md](../ARCHITECTURE.md);
behavior and implementation detail are reached from [docs/DESIGN.md](../DESIGN.md) ("Unified terminal and agent tabs").

## Diagram

Tab model and the per-project state around it (as built:
[src/renderer/workspace/workspaceTabsStore.ts:31](../../src/renderer/workspace/workspaceTabsStore.ts#L31),
[src/renderer/agent/harnessStore.ts:118](../../src/renderer/agent/harnessStore.ts#L118),
[src/renderer/agent/attentionStore.ts:73](../../src/renderer/agent/attentionStore.ts#L73),
[src/renderer/agent/draftStore.ts:25](../../src/renderer/agent/draftStore.ts#L25),
[src/renderer/workspace/terminalTabLabelsStore.ts:26](../../src/renderer/workspace/terminalTabLabelsStore.ts#L26),
[src/renderer/workspace/harnessTabsStore.ts:39](../../src/renderer/workspace/harnessTabsStore.ts#L39),
[src/shared/settings.ts:219](../../src/shared/settings.ts#L219)):

```mermaid
erDiagram
  PROJECT ||--|| TABS_SLICE : "saved order + active"
  TABS_SLICE ||--o{ TAB_KEY : orders
  TAB_KEY |o--o| TERMINAL_TAB : "term:backend:epoch:id"
  TAB_KEY |o--o| AGENT_TAB : "agent:agentId"
  TAB_KEY ||--o| TAB_LABEL : "app-side name"
  AGENT_TAB ||--o| ATTENTION : "status feed"
  AGENT_TAB ||--o| DRAFT : "composer text"
  TERMINAL_TAB ||--o| HARNESS_LINK : "runs a session"
  CONSENT_RECORD ||--o{ AGENT_TAB : "gates start"

  TABS_SLICE {
    string projectId
    string_list order
    string active
  }
  TERMINAL_TAB {
    string backend
    string epoch
    string id
  }
  AGENT_TAB {
    string agentId
    string harness
    string cwd
    string pendingPhase
  }
  ATTENTION {
    string state
    int pending
    string title
    int rev
    string link
  }
  CONSENT_RECORD {
    string harness
    string realPath
  }
  HARNESS_LINK {
    string sessionId
    string draft
  }
```

## Ownership

| Fact | Owner | Persistence |
| --- | --- | --- |
| Terminal tabs, splits, lifecycle | Cockpit mux: `terminalsStore`, `muxTopologyStore` (per project) and the mux daemon itself | mux daemon (catalog) |
| Agent tab identity (one per session host, plus pending tabs) | `harnessStore` | host registry in main (pending tabs: never) |
| Which agent sessions a project has (running or not), and what each is started again from | main `SessionRestorer` over the tab memory; the helper only lists what it still runs | `agent-windows.json` (version 2) in user data, keyed by host id and agent id with the project a field, plus one window record per tab; the older builds' `agent-pane-resume.json` is only a legacy mirror; nothing in the helper |
| How long a helper keeps an unattended, quiet session | settings; given to a broker when it is started | `agentIdleMinutes` in `userData/config.json` |
| Live turn and approval state of a mounted session | `agentStore` slot | none |
| Agent attention (needs-you, running, idle, ended, unknown) | main `AgentManager` publishes; `attentionStore` folds | none |
| Composer drafts | `draftStore`, keyed `(projectId, agentId)` | none (kept across a disconnect) |
| Tab order and the active tab | `workspaceTabsStore` | `localStorage` `agent-cockpit:tabs:<projectId>` |
| App-side tab names (terminal and agent tabs) | `terminalTabLabelsStore` | `localStorage` `agent-cockpit:tab-labels:<projectId>` |
| Agent pane placement (window, split position, active pane, zoom) on the Cockpit mux | the mux daemon; read through `muxTopologyStore` | mux catalog |
| Whether a placed agent is live or ended, and its resume facts | main `MuxAgentPanes` publishes `evt:agent-panes`; `agentPanesStore` holds it | resume facts: `agent-windows.json` in user data (per profile, host and agent id; `agent-pane-resume.json` is only the legacy mirror) |
| Harness terminal tab to session link | `harnessTabsStore` | none (the mux re-learns it from the daemon's stored spec) |
| Consent record | main `consent.ts` only | `agentConsent` in `userData/config.json` |
| Notification preference | settings | `agentNotify` in `userData/config.json` |

## State models

Pending agent tab (as built:
[src/renderer/agent/pendingAgent.ts:44](../../src/renderer/agent/pendingAgent.ts#L44); phases from
`PendingAgent.phase` in [src/renderer/agent/harnessStore.ts:34](../../src/renderer/agent/harnessStore.ts#L34)):

```mermaid
stateDiagram-v2
  [*] --> checking: a no-dialog agent entry (openPendingAgent)
  checking --> asking: main says not consented
  checking --> starting: consented (launchPending)
  checking --> error: check failed
  asking --> starting: Start (record, then start)
  starting --> asking: main refused (agent-consent-required)
  starting --> error: start failed, or the consent record write failed (Start on the disclosure enters starting first)
  error --> checking: Try again
  starting --> live: host started, key replaced in place
  checking --> [*]: Cancel or close
  asking --> [*]: Cancel or close
  starting --> [*]: closed while starting (a host that came up meanwhile is ended)
  error --> [*]: close
  live --> [*]
```

Agent attention, derived in main from the attached view and link (as built:
[src/shared/agent/attention.ts:74](../../src/shared/agent/attention.ts#L74)). Each state is recomputed on
every view or link change; the edges show the inputs that select it:

```mermaid
stateDiagram-v2
  [*] --> unknown: attach / reconnect (link connecting)
  unknown --> idle: view idle or starting
  unknown --> running: view running
  unknown --> needs_you: pending approval or question
  unknown --> ended: link not-running or view ended
  idle --> running: turn starts
  running --> needs_you: approval or question
  needs_you --> running: answered, turn continues
  running --> idle: turn ends
  needs_you --> idle: answered, nothing running
  idle --> ended: harness stops
  running --> ended: harness stops
  idle --> unknown: link drops
  running --> unknown: link drops (renderer holds running up to 30 s)
  needs_you --> unknown: link drops (renderer holds needs-you up to 30 s)
```

Local session connection as reported by `SessionManager` (as built:
[electron/main/providers/sessionManager.ts:184](../../electron/main/providers/sessionManager.ts#L184),
[electron/main/providers/sessionManager.ts:525](../../electron/main/providers/sessionManager.ts#L525),
[electron/main/providers/sessionManager.ts:720](../../electron/main/providers/sessionManager.ts#L720)):

```mermaid
stateDiagram-v2
  [*] --> connected: open (local short-circuit)
  connected --> soft_disconnected: disconnect() frees terminals and watch, reports disconnected
  soft_disconnected --> connected: next open() reconnects, reports the real status
  soft_disconnected --> soft_disconnected: reconnect attempt failed
  soft_disconnected --> [*]: eviction / closeAll
  connected --> [*]: close
```

## Runtime flows

Consent-gated start (as built:
[src/renderer/agent/pendingAgent.ts:44](../../src/renderer/agent/pendingAgent.ts#L44),
[electron/main/agent/ipc.ts:264](../../electron/main/agent/ipc.ts#L264),
[electron/main/agent/ipc.ts:376](../../electron/main/agent/ipc.ts#L376),
[electron/main/agent/consent.ts:71](../../electron/main/agent/consent.ts#L71)):

```mermaid
sequenceDiagram
  participant R as Renderer (pendingAgent)
  participant I as main agent IPC
  participant C as consent.ts
  participant S as settings file
  participant H as session host
  R->>I: agent:consent-check(harness, dir)
  I->>C: checkConsent (realpath)
  C->>S: read agentConsent
  I-->>R: consented false
  Note over R: tab shows the disclosure, nothing spawned
  R->>I: agent:consent-record(harness, dir)
  I->>C: recordConsent (realpath)
  C->>S: write resolved path
  R->>I: agent:start(projectId, dir, harness)
  I->>C: consentedRoot (realpath once, check)
  C-->>I: resolved root or agent-consent-required
  I->>H: start host in the resolved root
  I-->>R: agentId
  R->>R: replaceKey(pending, agent), move draft
```

Attention feed (as built:
[electron/main/agent/ipc.ts:652](../../electron/main/agent/ipc.ts#L652),
[electron/main/agent/brokerManager.ts:520](../../electron/main/agent/brokerManager.ts#L520),
[electron/main/agent/brokerManager.ts:1792](../../electron/main/agent/brokerManager.ts#L1792),
[src/renderer/workspace/panelDataSync.ts:118](../../src/renderer/workspace/panelDataSync.ts#L118),
[src/renderer/workspace/attentionJump.ts:49](../../src/renderer/workspace/attentionJump.ts#L49)):

```mermaid
sequenceDiagram
  participant P as panelDataSync
  participant I as main agent IPC
  participant M as AgentManager
  participant A as attentionStore
  participant U as strip, status bar, jump
  P->>I: agent:status-watch(projectId) on connected
  I->>M: watchProject (attach every listed host)
  M-->>P: snapshot (each with rev)
  P->>A: apply snapshot
  M-->>A: evt:agent-status (projectId, agentId, attention, rev)
  A->>A: drop rev <= seen, drop if project not connected
  A->>U: needs-you count and marks
  U->>U: jump selects next needing tab via click path
```

Command hand-off into a terminal tab (as built:
[src/renderer/workspace/handoff.ts:108](../../src/renderer/workspace/handoff.ts#L108),
[src/renderer/workspace/terminalInput.ts:93](../../src/renderer/workspace/terminalInput.ts#L93),
[src/renderer/workspace/terminalInput.ts:55](../../src/renderer/workspace/terminalInput.ts#L55),
[electron/main/ipc/index.ts:1370](../../electron/main/ipc/index.ts#L1370)):

```mermaid
sequenceDiagram
  participant Card as approval card
  participant H as HandoffHost (workspace)
  participant T as terminalInput
  participant B as main / mux daemon
  participant PR as PaneRenderer
  Card->>Card: checkCommandForTyping (one printable line, <= 4096, no Cf)
  Card->>H: typeInTerminal(tab, text)
  H->>H: re-check text rules
  H->>T: typeAtPrompt(tab, text)
  T->>B: mux-sessions:list (the pane's input broadcast, unreadProjectIds)
  alt unreadable, unlisted or broadcast on
    T-->>H: refused (fail closed)
  else safe
    T->>PR: paste(text), no newline
    PR->>B: input through the pane's onData path
    T-->>H: ok
    H->>H: select and focus the tab
  end
```

Disconnect and reconnect of a local project (as built:
[electron/main/providers/sessionManager.ts:720](../../electron/main/providers/sessionManager.ts#L720),
[src/renderer/workspace/panelDataSync.ts:130](../../src/renderer/workspace/panelDataSync.ts#L130),
[src/renderer/terminal/terminalEpochStore.ts:28](../../src/renderer/terminal/terminalEpochStore.ts#L28)):

```mermaid
sequenceDiagram
  participant SM as SessionManager
  participant R as panelDataSync
  participant E as terminalEpochStore
  participant V as mounted terminal views
  SM->>SM: provider.disconnect() (terminals and watch freed)
  SM-->>R: evt:status disconnected (soft-disconnected)
  R->>E: retire(project) disposes registry entries
  R->>R: lists non-authoritative, agent tabs and attention cleared
  Note over R: saved order and drafts untouched
  R->>SM: next activation: open()
  SM->>SM: connect(), clear soft-disconnect
  SM-->>R: evt:status connected
  R->>E: reconnected(project) bumps the epoch
  E-->>V: epoch dependency changes, fresh entries acquired
  R->>R: restore agent tabs (listed at once; main starts remembered sessions again in the background), restart the status feed
```

## Invariants

- The strip never owns terminal or agent state, and never prunes against a list that is not loaded and connected.
- Tab keys carry the backend session epoch; per-tab caches are scoped by project because window and pane ids are
  unique only within one mux daemon.
- Bodies stay mounted; a hidden host (zero box) never produces a client size or a refresh.
- Consent is resolved and enforced in main for every harness start, restart and harness terminal; a renderer settings
  patch can never write it.
- A hand-off types one printable line through the pane's own paste path and fails closed on any unreadable pane state.
- A project's agent tabs are the app's memory: the helper stores no tab, panel or order state, a tab is forgotten
  only by a close (or when nothing could resume it), and a remembered session is started again under its own agent
  id, once per connection, in the background (nothing that lists or watches the project waits for it), through the
  same consent check as a restart; while its start is in flight it is `restoring` and nothing else may start or
  close it.

## References

- [docs/ARCHITECTURE.md](../ARCHITECTURE.md) "Unified Terminal and Agent Tabs" and "Connection State Machine".
- [docs/DESIGN.md](../DESIGN.md) "Unified terminal and agent tabs".
- [docs/design/mux-agent-panes.md](../design/mux-agent-panes.md) — agent panes in the mux topology (daemon and main).
