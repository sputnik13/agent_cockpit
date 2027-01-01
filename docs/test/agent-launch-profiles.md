<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=test_breakout -->

# Native agent launch profiles test matrix

[FR-25](../REQUIREMENTS.md#functional-requirements) · [Design](../design/agent-launch-profiles.md)

## Summary

This matrix covers native profile homes on local and SSH hosts. The tables distinguish controlled
checks, provider CLI results, account verification, and visible desktop behavior.

## Subscription sign-in by harness

| Harness | Recorded evidence | Remaining live verification |
| --- | --- | --- |
| Claude Code | Fixture sign-in and scoped readiness passed. The real CLI issued a challenge and the real TUI opened in the wide dialog. | Complete authorized macOS sign-in and start the native session. See [macOS Keychain](#claude-macos-keychain). |
| Codex | An authorized user completed device sign-in in Content. Cockpit confirmed ChatGPT readiness, saved the conversation, and reattached after Reload. | Record a full desktop restart on the live named account. |
| Pi | The real device challenge was cancelled successfully. Synthetic OAuth allowed a no-turn broker to use the profile-specific skill and history directory. | Complete live subscription sign-in, check readiness and role discovery, and restart. |
| Antigravity | The real CLI issued a Google sign-in challenge. The user reported completing sign-in, and the Content session was listed on a Linux SSH host. | Verify native launch and restart with the signed-in profile. |
| Grok Build | The real unified CLI produced the browser challenge and reported signed out after cancellation. Fixture sign-in confirmed readiness. | Complete live account sign-in, check readiness and role discovery, and restart. |

Across harnesses, verify account and personal role separation using distinguishable authorized profiles
and a signed-out home on local and SSH hosts. Verify that project-local skills remain available when
the harness's directory trust requirement is satisfied.

### Claude macOS Keychain

Both browser-code and terminal sign-in produced the reported Keychain problem. Capture the OS
and harness versions, requesting app and Keychain item name, whether a browser challenge was
reached, and the resulting account readiness. Confirm authorized sign-in and native launch in the
named profile, and verify that denying or dismissing the prompt leaves a recoverable launcher.
Keep credentials and one-time codes out of the evidence.

## Earlier-session listing by harness

| Harness | Profile lookup and controlled coverage | Live findings | Remaining live check |
| --- | --- | --- | --- |
| Claude Code | The helper lists transcripts in the selected Claude configuration directory. Fixtures verified that the ordinary home stays separate and that the named conversation can be listed and replayed, including over SSH. | The user saw earlier sessions in the named-profile picker. | No picker failure reported. The macOS Keychain report concerns sign-in. |
| Codex | The real app-server answered `thread/list` against the named home's SQLite and log paths. Fixtures verified that ordinary and named sessions with identical IDs stay separate. | A live ChatGPT subscription test in Content saved a conversation and reattached to it after Electron Reload. The scoped list path also passed a separate real app-server check. | No picker failure reported. The Reload check covered restore from a saved window. |
| Pi | The helper reads the selected profile's session files for the approved project directory. Fixtures verified separation by both home and project directory. The real CLI used the requested session path in a synthetic account test. | No populated named-profile picker run recorded. | Verify that the picker shows a known saved conversation in a signed-in profile and excludes a conversation from another profile. |
| Antigravity (`agy`) | The helper uses ACP `session/list` for the selected home and project directory. Fixtures covered scoped listing. | With `agy` 1.6.6 on Linux over SSH, the Content profile returned its one saved conversation both through the harness directly and through Cockpit's session-list API. An ordinary local picker opened in an unapproved active-tab folder and showed no rows. Choosing the approved project folder showed three earlier sessions. | Recheck the visible named-profile picker on the same SSH host and folder as the known Content conversation. |
| Grok Build | The unified CLI uses ACP `session/list` under the selected `GROK_HOME`. The real CLI listed an empty profile and a fixture resumed a named conversation while an ordinary terminal held the same ID. | No populated named-profile picker run recorded. | Verify that the picker shows a known saved conversation in a signed-in profile and excludes a conversation from another profile. |

For a populated-profile check, close a known saved conversation, then open **New agent** on the same host,
project directory, and named profile. Confirm the directory is approved for the harness if Cockpit requires it,
then look for the conversation in the session picker. Switch to a different named profile on the same host
and confirm the original conversation disappears. Record the harness version, Cockpit build, host OS and
connection type, and whether the result came from the native harness, Cockpit's API, or the visible picker.

### Antigravity manual folder selection

Open **New agent**, select Antigravity, and enter a directory with saved sessions. If it is
unapproved, confirm that Cockpit makes no session-list request. Choose **Approve folder and list
sessions** after reading the disclosure. Verify that Cockpit approves and lists the exact selected
folder, keeps the host and launch profile, and starts no session.

On the Linux SSH test host, Antigravity 1.6.7 and the deployed Cockpit helper each returned two
sessions for the selected checkout under the ordinary configuration. Cockpit's approval
check for that exact folder returned unapproved. The renderer test exercises approval and listing
without starting a session or changing the selected folder.

## Controlled and integration evidence

| Scenario | Observable result | Result |
| --- | --- | --- |
| Scoped Codex helper | Resolve a private named home, list through the real app-server with no model turn, and keep SQLite and logs inside the profile even when the config specifies other locations. An unprofiled list still uses the host's existing state. | `executed-pass` |
| Scoped Codex broker | Start a real app-server in an initially empty home and initialize it over the broker with no model turn. Fixture tests use the same session ID in two scopes, exclude both from legacy inventory, and confirm a replaced home refuses existing and new inputs and session-ID updates while allowing stop. | `executed-pass` |
| Scoped Codex trust | A signed-out real app-server reports the selected home's rejection for a project while the unprofiled home reports trust. The broker fixture changes the decision between preview and spawn and checks the final launch arguments. | `executed-pass` |
| Saved Codex window fixtures | Restore a saved named window while an ordinary broker holds the same thread ID. Refuse a second writer if the named namespace already holds that thread through another project. Keep the two permission records and model lists separate. Persist named facts and a closed record in SQLite while the legacy store still lists its ordinary window. | `executed-pass` |
| Fresh Codex launch fixtures | Select the project profile, clear the prior resume when applying a window override, and reserve and start a broker in the chosen namespace. A fork stays in its source namespace. The helper receives no launch specification if selection changed before its channel opened, and rejects aliases and overlapping configured homes. | `executed-pass` |
| Signed-out Codex readiness | A real app-server in an empty named home reports signed out without a model turn. The profile fixture reports readiness without returning account details and the launcher uses that scoped state for Codex. | `executed-pass` |
| Codex device sign-in fixtures | The helper accepts only ChatGPT device sign-in for the bound home, returns only a one-time code and result, and releases its account lock when the channel closes. The requesting launcher can open the fixed verification page and clears the code on completion, cancel or profile change. A fresh `account/read` confirms a ChatGPT account before reporting success. | `executed-pass` |
| Real Codex device challenge | A real app-server in an empty private profile requests a device challenge. Cancel before browser approval, then verify the same profile still reports signed out and contains no credential file. | `executed-pass` |
| Live Codex subscription in a named home | Complete ChatGPT device sign-in from a disposable Electron instance. The user approves in the browser and starts Codex under Content. Cockpit reports ChatGPT subscription readiness, saves the named binding and conversation, and reattaches to that conversation after Reload. | `executed-pass` |
| Claude helper boundary | Bind the broker process to its own `HOME`, `CLAUDE_CONFIG_DIR`, and XDG directories. List, replay, and rename a transcript through the bound helper using local spawn and an emulated SSH command. The identical ordinary session stays intact. The profile ignores a transcript hard-linked from ordinary state. | `executed-pass` |
| Signed-out Claude readiness | Claude Code 2.1.358 in an empty named home reports signed out through the bound helper and creates no credential file. | `executed-pass` |
| Claude sign-in fixtures | An owned launch attempt opens only the Claude authorization page. Submit the browser code through the helper's transient PTY. Verify the selected account, cancel by closing the channel, and confirm a separate broker cannot use that harness's home during sign-in. | `executed-pass` |
| Terminal sign-in | Open each installed CLI in a disposable named profile and verify PTY output and cancellation. Exercise owner isolation and scoped readiness with fixtures. In Electron, verify that Claude renders in the dedicated dialog and that F6 moves focus to Cancel. | `executed-pass` |
| Real Claude sign-in challenge | An empty named home requests a subscription sign-in challenge through the real helper. Cancel before browser approval and verify the same home stays signed out and has no credential file. | `executed-pass` |
| Claude sign-in terminal | The real Claude TUI renders inside New agent in a disposable macOS profile. F6 moves focus to Cancel sign-in, and cancelling closes the terminal. A fixture exercises input, resize, the exclusive profile account lock, and readiness after the CLI exits. | `executed-pass` |
| Claude launch and restore fixtures | With one project profile for both harnesses, New agent sends the selected Claude or Codex profile binding with starts and earlier-session requests. A signed-out named Claude restore refuses to spawn. After fixture sign-in, the saved named window opens alongside an ordinary Claude broker with the same session ID and replays the profile's transcript. | `executed-pass` |
| Mixed helper versions | Compile baseline helper `048104b4` and the current working helper. On one local account, the baseline keeps its ordinary broker, refuses a named launch spec, and excludes the live named Claude broker. The current helper lists both in their respective namespaces. The Electron downgrade and re-upgrade are separate checks. | `executed-pass` |
| Pi profile sign-in | Run Pi's ChatGPT device flow through the bound helper in an empty profile, cancel before browser approval, and confirm that the profile remains signed out. In a fixture, accept completion only after an OAuth account check and release the login lock before the next probe starts. | `executed-pass` |
| Pi launch and history scope | The real Pi broker refuses an empty profile and reports only the profile skill and session path after synthetic OAuth setup. It makes no model call, and its session path overrides a conflicting settings value. Fixtures keep identical session IDs separate across homes and directories, refuse hard-linked transcripts, and enforce directory consent before scoped listing. | `executed-pass` |
| Grok profile sign-in | The real Grok Build CLI produces the validated browser link through the scoped helper. Cancel before browser approval and confirm that `whoami` still reports signed out and that a native spawn is refused. A fixture verifies completion through a fresh account check. | `executed-pass` |
| Grok session and restart scope | Real ACP lists an empty profile without a model call, and `inspect` finds its skill without loading the ordinary user's fixture. A fixture resumes using the named profile despite an ordinary terminal marking the same session ID as held. When the account check fails on restart, the old broker stays live. | `executed-pass` |
| Antigravity profile sign-in | The real CLI issues a Google paste-code challenge through the scoped helper. Cancelling leaves the home signed out and prevents native spawn. The helper and main accept only the verified public Antigravity client, response type, callback, and scopes. Only the launcher that requested the challenge can submit its code. | `executed-pass` |
| Antigravity scoped operations | Fixtures verify readiness, listing, fork, and quota reads with an isolated home and ambient Google credentials stripped. Refuse malformed readiness responses and reject a changed source binding before sending a fork request. | `executed-pass` |
| Profile editor and quick-launch fixtures | Save the app default from Preferences. Set or clear a project override from Manage projects. Refuse a stale registry write or a project selection whose home changed. Confirm the resolved profile from a pending quick-launch tab before sending it to main. | `executed-pass` |
| Profile selection through desktop dialogs | Use Preferences to create Engineering, Content, and Finance with Engineering as the app default. Save Content in Manage projects, open New agent using the keyboard shortcut, and launch a fixture Claude window with the Finance override. The new window attaches in Finance and the project still defaults to Content. | `executed-pass` |
| No launch profile as the app default | Save three named homes in Preferences with No launch profile selected. Start an inherited session and verify that it belongs to the ordinary broker inventory. Start a second window with a Finance override and verify that its harness runs under the Finance home. | `executed-pass` |
| Saved profile in Session setup | Launch Finance in the desktop and open Session setup with the keyboard. It shows the saved key and launch host before and after an Electron restart. Escape returns focus to the setup button. A renderer fixture shows the named SSH host for a restored window before harness details arrive. | `executed-pass` |
| Missing home and signed-out recovery through desktop dialogs | Open New agent from the keyboard and select a profile with a missing home. Start stays disabled and no harness is spawned. Restore the home without account readiness and retry the profile check from the keyboard. The launcher exposes the sign-in button and keeps Start disabled. Selecting another ready profile starts the harness in that home. | `executed-pass` |
| Profile locations over the SSH wire | Cockpit's SSH transport runs the real helper against an isolated login home through a loopback SSH server. Verify conventional and explicit locations and reject an alias of the same home. | `executed-pass` |
| Two SSH records for one account | Connect current Electron to one Linux login through two independently configured SSH endpoints. Both resolve the same profile namespace. Simultaneous and later resumes of the same conversation produce a single fixture harness process and no window for the losing request. Both endpoints reject a second profile key pointing to the same canonical home. | `executed-pass` |
| Profile lifecycle on a separate SSH host | Current Electron connects to an isolated Linux VM running OpenSSH and provisions its Linux helper. Two named Claude profiles using a fixture harness list and resume the same conversation ID independently. An explicit Reconnect after desktop restart reattaches both windows. Reload after a fixture turn resumes the Content session inside its original home. | `executed-pass` |
| Existing unprofiled SSH window | Open a fixture Claude session before configuring profiles. Add a named default, restart Electron, and reconnect over SSH. The ordinary window keeps its unprofiled record and reattaches to the same conversation in the normal Linux login home. Both named windows also reattach. | `executed-pass` |
| Project default and changed home in Electron | Change the project default after a preview. A stale inherited request creates no broker, the new inherited default starts in Engineering, and the explicit Finance override still starts. Reload an existing Content window in its original home. Replace Content's configured location, reject reload of that window before spawning, and start a fresh window at the replacement home. | `executed-pass` |
| Local role discovery without model turns | Run the installed harnesses in two private homes using the production helper's launch environment. Codex, Claude, Pi, and Grok find their own personal skill and the shared project skill while excluding other home fixtures. Pi uses a saved folder trust decision and Grok's inspection verifies the native trust boundary before and after a fixture-only approval. Antigravity's local inspection identifies the selected home's custom agent and MCP entry and excludes other home fixtures. | `executed-pass` |
| Scoped resume and rewind holds | An in-flight named resume never marks an ordinary session with the same ID held. A named rewind checks live brokers and remembered windows for the same host and home, with shared host-helper inventory covering live brokers seen through multiple SSH records. It skips the ordinary terminal inventory and warns about independent terminals using the same home. A changed profile binding or view connection invalidates the confirmation before apply. | `executed-pass` |
| Mixed versions | Run current Electron, baseline `048104b4`, and current Electron against the same disposable app profile and persistent local mux. Start ordinary and named Claude sessions through IPC using a fixture harness. The baseline attaches the ordinary session and keeps the named session out of its window list before and after a settings save. The current build finds the same profile generation and attaches both sessions again. | `executed-pass` |
| SQLite compatibility | Use the predecessor `048104b4` and the six historical compatibility builds against three synthetic profile vintages. After normal old-build project edits and settings writes, the current build reopens the same app default, project selection, and named-window binding and session ID. The older builds leave the named-window table unchanged. | `executed-pass` |
| Changes to a saved profile binding | In Electron, move Content to a new location and attempt to reload a window from the original home. Then delete and recreate Content at the replacement location and attempt to reload a window saved in the preceding generation. Both reloads refuse before spawn. A fresh window starts under the newly selected binding after each change. | `executed-pass` |
| Default changes during launch | With New agent open on Content, change the project default to Engineering. Clicking Start refreshes the displayed profile and host without creating a window. The next click attaches in Engineering. A Finance override remains selected and launches in Finance after a second project-default change. | `executed-pass` |

## Regression coverage for combined scenarios

The checks below exercise the original combined scenarios at the store, broker, or desktop layer.
The matrix records each observed result at that layer.

| Scenario | Evidence |
| --- | --- |
| Profile locations and defaults | The store covers inherited defaults and overrides, validates the default key and directory component, and preserves a home's generation on display rename. The SSH wire test resolves conventional and explicit locations and rejects aliases. |
| Ordinary launches and upgrade | The desktop launches with ordinary harness locations when the app default is **No launch profile**. A pre-existing unprofiled SSH window reattaches after adding a named default. |
| Existing named windows across changes | The desktop preserves the source binding on Reload after a default change. The fork fixture reserves the source namespace. The store's display rename test preserves the generation used by restore. Switching profiles in the launcher clears the earlier resume choice. |
| Personal and project roles | Installed binaries in separate private homes found the matching personal role. Project skill discovery passed for the harnesses covered by the role-discovery scenario. The live signed-in combinations are listed under [subscription sign-in](#subscription-sign-in-by-harness). |
| Home, permission, and account isolation | Same-account SSH endpoints reject home aliases and duplicate writers. Resolver, helper, and broker fixtures check old-helper refusal, signed-out readiness, stale bindings, scoped holds, and separate approval and model state. |
| Recovery | The desktop fixture covers missing-home and signed-out recovery. The store refuses a removed profile, the binding suite refuses a disconnected presence, and old-helper fixtures refuse unavailable named-profile support. The combined desktop walkthrough for all failure states was not run. |

## Exploratory SSH container results

Two disposable containers with distinct SSH endpoints and persistent private homes passed fixture
checks with a shared project mount. Recreating a container with the same hostname, endpoint, host-key
volume, and home volume preserved its profile binding, fixture account readiness, and session restore.
The Electron instance reached the container endpoints through explicit loopback SSH forwards. See
[the macOS Local Network behavior](../BUILD.md#macos-ssh-to-a-lan-host-fails-with-ehostunreach) for the direct connection
result. Containers and live subscription tests inside them are outside native profile delivery.
