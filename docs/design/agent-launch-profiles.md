<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=design_breakout -->

# Native agent launch profiles

[Requirements](../REQUIREMENTS.md#functional-requirements) · [Test matrix](../test/agent-launch-profiles.md) ·
[Host architecture](../ARCHITECTURE.md#agents-on-any-host)

Profiles scope configuration, credentials, and session state for Claude Code, Codex, Pi, Antigravity,
and Grok Build on local and SSH hosts. The harness retains the launch account's filesystem access
and OS permissions.

## Diagram

```mermaid
sequenceDiagram
  participant L as New agent
  participant M as Cockpit main
  participant H as Launch host helper
  participant S as Named window store
  L->>M: Preview host and profile choice
  M->>H: Resolve profile home
  H-->>M: Canonical home and directory identity
  M-->>L: Host and resolved profile
  L->>M: Start or resume with displayed binding
  M->>H: Recheck selected home
  M->>S: Reserve window with saved binding
  M->>H: Start scoped harness
  opt Reattach or restore
    M->>S: Read original binding
    M->>H: Verify original home before reuse
  end
```

## Selection and provisioning

Manage the profile list and its default in Preferences. Project settings can inherit that default or select a different profile for all harnesses. **New agent** shows the effective project default and offers an override for that window. Selecting a different harness keeps the inherited or explicitly selected profile. Changing host or harness revalidates the selection and shows a recovery action if it is unavailable. An override affects only that launch. The chosen profile scopes the resume list and sign-in action. If the user changes profiles after selecting a resume target, clear that target and load the new profile's sessions. Show the resolved profile in the window details. To change the profile of a running window, launch a new window with the desired profile. A live session stays with its original configuration and login state.

Reuse the existing [native launcher flow](../design/agent-pane-controls.md#start-options) and [host-selection journeys](../design/ui-host-project-model.md#journeys). The launcher preserves the current selection when opening the sign-in action and follows the existing dialog keyboard and focus behavior. Main verifies that the current resolution still matches the profile and host displayed in the dialog before start or resume. If a change to Cockpit or project settings altered the inherited profile while the dialog was open, refresh the choices and require a new launch action.

Use the existing `~/.agent-cockpit` host directory as the base for conventional locations. Each profile entry has a stable profile key, a display name, and an optional home location. A named default references a profile key in the list. **No launch profile** leaves the entries available for explicit selection. For example, without explicit locations, three entries use `~/.agent-cockpit/profiles/ENGINEERING`, `~/.agent-cockpit/profiles/CONTENT`, and `~/.agent-cockpit/profiles/FINANCE`. A configured location replaces the conventional path for that entry. Resolve an absolute path or a path beginning with `~/` on the selected host using the launch account's login home, before setting the harness's `HOME`.

Each profile has a private, persistent home on each host where it is provisioned. Each harness uses its own config subdirectory within that home. Treat profile keys as single directory components and reject ambiguous keys and locations that resolve to the same home on the target filesystem. Reject overlapping profile homes and conflicts with the host's existing configuration and state roots. The dedicated `~/.agent-cockpit/profiles/` subtree is available for homes alongside Cockpit's other host state. Renaming the display name keeps the key and home. Editing a location or deleting and recreating an entry creates a new home binding for future launches. Existing window records retain their original binding and refuse to start through a different one. Moving an existing session to a new binding would require explicit migration. A missing configured default or home produces a configuration error with a recovery action.

For a configured profile's harness processes, use that home for `HOME` and for relevant XDG config, data, cache, and state paths. Resolve any harness-specific config roots from the selected profile. Build the child environment from an explicit list of host variables needed for platform and tool operation. The host allowlist excludes inherited provider credentials, authentication sockets, and harness configuration and session overrides. Preserve the approved project working directory and the existing trusted executable lookup so tools installed on the host remain discoverable. The profile environment applies to the helper's harness children and the sign-in action. The login shell, shared mux daemon, and Electron profile keep their existing environments. The host-side configuration owns environment, credential source, and executable selection.

The rules repository provisions the chosen role's rules and skills in the resolved home, including the Engineering bundle for `ENGINEERING`. Cockpit resolves the same convention or configured location and passes the relevant environment to the harness. Provisioning role content must work independently of account login and preserve each profile's existing credential and session state. Existing host files stay in place.

When provisioning a new home, use the SSH login account and a private umask for the directory tree. A Linux login shell with a group-writable umask can otherwise create intermediate directories that the helper refuses. The profile directory must be owned by the login account with mode `0700`. Parent directories must be owned by the login account or root and must restrict writes to the owner, except for trusted sticky directories such as `/tmp`.

### Role content and project trust

Install personal role content under the selected profile home. Each checkout can still supply its own project files. Use the harness's trust controls within the same profile home when it requires a separate project trust decision. In Pi, approve the folder with its native `/trust` command in that profile. A fresh Pi RPC session can show personal skills and still skip project skills until that decision is saved. For a Grok workspace trust refusal, open Grok Build with the window's profile home and working directory on the same host and approve the folder there. Signing in uses the profile action in New agent.

| Harness | Personal instructions and skills inside the profile home |
| --- | --- |
| Codex | Store global instructions in `.codex/AGENTS.md` and Codex user skills in `.agents/skills/`. [Codex instructions](https://learn.chatgpt.com/docs/agent-configuration/agents-md) · [Codex skills](https://learn.chatgpt.com/docs/build-skills) |
| Claude Code | Set `CLAUDE_CONFIG_DIR` to the profile's `.claude`. Keep `CLAUDE.md`, rules, and personal skills in that config directory. Put shared Claude skills under the checkout's `.claude/skills/`. [Claude instructions](https://code.claude.com/docs/en/memory) · [Claude skills](https://code.claude.com/docs/en/skills) |
| Pi | Use `.pi/agent/AGENTS.md` and `.pi/agent/skills/`. Pi also finds the profile's `.agents/skills/` and approved project skills. [Pi skills](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md) · [Pi project trust](https://docs.earendil.com/pi/latest/security#understand-project-trust) |
| Grok Build | Put global instructions in `.grok/AGENTS.md` or `.grok/rules/`. Use `.grok/skills/` or `.agents/skills/` for profile skills. Inspect discovery with `grok inspect` under that profile's `HOME` and `GROK_HOME`. [Grok rules](https://docs.grok.com/build/features/project-rules) · [Grok CLI](https://docs.grok.com/build/cli/reference) |
| Antigravity | Use `.gemini/config/rules/`, `.gemini/config/agents/`, and `.gemini/config/skills/` for personal customizations. The CLI also discovers skills in `.gemini/antigravity-cli/skills/` and `.agents/skills/`. Use `.gemini/config/mcp_config.json` for personal MCP entries. [Antigravity discovery](https://antigravity.google/docs/customization-discovery/?tab=cli) |

Scope the profile to all operations that consult harness state, including authentication probes, launches, session listing, transcript reads, session actions, resume, restart, and fork. Cache harness choices and account-dependent state at the same scope. Include the profile in live-session lookup so equal harness session IDs from different homes cannot attach to the wrong broker. Enforce home collisions and preserve single-writer ownership at the physical host account, including when multiple SSH records reach that account. An older helper continues to support the existing host environment and rejects configured profiles before spawning. New agent uses the harness's account workflow in the same resolved environment as the native pane, over the same local or SSH helper connection. Sign-in uses a device challenge, a browser code exchanged through a transient PTY, or browser approval, depending on the harness. Credential files and keychain entries stay under harness ownership. A disabled or unavailable profile retains its tab association for recovery.

Keep the broker's Electron `profileHash` separate from the launch-home binding. Broker inventory and native session holds, saved permissions, and account and model caches use the resolved launch home. Named session operations do not use ordinary terminal holds. Cockpit cannot enumerate terminals started independently in the same home. Use named-profile window and broker storage that older builds cannot interpret as unprofiled sessions. The separately stored named-window facts keep older builds from treating named windows as ordinary ones. The [test matrix](../test/agent-launch-profiles.md#controlled-and-integration-evidence) records the downgrade and re-upgrade checks. Named Claude history and supported actions use the scoped helper.

Bind New agent requests to the displayed home binding as well as profile key and host. Discard results for an earlier selection. Preserve per-project callback injection and trusted host executable detection when building a persistent broker's child environment.

## Sign-in and session identity

Codex sets `CODEX_HOME` to the profile's `.codex` directory. Scoped app-server launches pin SQLite, logs, and the file credential store inside that directory.

Claude runs its documented `auth login --claudeai` command through a transient PTY owned by the host helper. This reuses the Go PTY library already used by Cockpit's mux. A pipe alone cannot accept the manual code when the browser cannot return to the launch host's loopback listener. A persistent terminal would write sign-in output into saved scrollback. The helper forwards only the validated authorization URL and result, and accepts one code on the same channel. The owning window opens the browser on request. The helper cancels the process on disconnect and checks the selected home before reporting completion. Named Claude brokers require a verified subscription under the shared account lock before every spawn. [Claude sign-in troubleshooting](https://code.claude.com/docs/en/errors#couldnt-start-the-local-listener-that-receives-the-browser-sign-in)

All five harnesses also offer **Sign in in terminal**. The helper starts the harness's TUI or interactive sign-in command in the selected home on the launch host. The launcher renders its PTY in a dedicated resizable viewport without a Cockpit terminal record or mux scrollback. Cockpit checks the scoped account after the command exits. Both sign-in methods use the same exclusive account lock. Closing the launcher or changing the selected home closes the terminal.

Pi uses the same transient terminal for `pi auth login openai-codex --no-browser`. The helper forwards a device code for the fixed ChatGPT verification page and verifies OAuth readiness through `pi auth check` without requesting credentials. The helper sets `PI_CODING_AGENT_DIR` to the profile's `.pi/agent`. A named Pi session belongs to its profile, canonical working directory, and session ID. The helper derives a session directory from the full canonical path and passes it via `--session-dir` so Pi settings cannot redirect session lookup or writes. No profile paths are added to ordinary Pi launches.

Grok runs with the selected `HOME` and `GROK_HOME`. Named Grok brokers verify the unified CLI and use its resolved executable for account checks and native launches. The helper starts `grok agent --no-leader stdio` so a shared daemon cannot reuse another home's session state. Account checks use `grok whoami --format json`, and Cockpit receives only a readiness boolean. The owner opens the validated Cursor authorization link, which returns to its CLI sign-in route. Named Grok resume reads only the selected home's broker inventory and ACP list. The ordinary terminal registry continues to govern ordinary Grok resumes.

Antigravity uses the transient sign-in PTY with `agy acp --login` and passes `--gemini-dir .gemini` and `--app-data-dir antigravity-cli` in the selected profile home. The launcher opens the verified Google authorization request on demand and submits one code to the same PTY. A bounded, capability-checked ACP `session/list` verifies readiness inside the selected home. The shared account lock prevents concurrent sign-in and broker startup. Earlier sessions, forks, and quota reads run in the profile environment. A fork revalidates its saved source before sending the request, and the quota cache is scoped by host and profile.

The existing [agents-on-any-host model](../ARCHITECTURE.md#agents-on-any-host) owns placement and connectivity. Main owns the profile list and configured default. It stores any project override with the project and resolves launches in order of precedence: window override, project override, then configured default. When none applies, the host helper runs through the existing unprofiled launch path with the host environment and normal harness locations. For a named profile, main records the resolved profile and home binding with the window's existing host record. The binding includes the profile entry's non-reused identity and the canonical home resolved by the host helper. Follow-up operations use that record and stop on a binding mismatch. The host helper applies the harness environment on that host. The renderer submits an optional profile key and receives the resolved profile and host for display. Persistent credential files and Keychain entries stay on the launch host under harness ownership. The launch specification contains no credentials. The owning launcher handles the transient sign-in codes and terminal input and output.
