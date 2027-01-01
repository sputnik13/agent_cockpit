<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=operations -->

# Building & Running

Agent Cockpit is an Electron app compiled by [electron-vite](https://electron-vite.org)
and packaged into standalone distributables by
[electron-builder](https://www.electron.build). Supported dev/build platforms:
macOS and Linux.

## Prerequisites

- **Node.js ≥ 20** (see [`.nvmrc`](../.nvmrc): Node 26, the current LTS, is the tested version). The app runs on
  Electron 42 (`electron` in `package.json`).
- **Go ≥ 1.21** — required to build the remote-helper binaries. They are
  cross-compiled from source (CGO disabled) for `linux/amd64`, `linux/arm64`, and
  `darwin/arm64` by [`remote-helper/build.sh`](../remote-helper/build.sh), which
  the `predev`/`prebuild` npm hooks run automatically before every `npm run dev`,
  `build`, or `package`. The binaries are **not checked in**; the script
  short-circuits when the Go source hash is unchanged, so warm builds skip the
  recompile. Go is a **build-time** requirement only — users of a packaged app do
  not need it.

## Run from source (dev mode)

Cockpit mux is the only terminal backend, so `npm run dev` needs a mux binary for
this machine in `cockpit-mux/dist`: its `predev` hook
([scripts/check-mux-artifact.mjs](../scripts/check-mux-artifact.mjs)) stops with the
command to run (`npm run mux:build`, which needs Go and Zig 0.16) when there is none.

```sh
bin/setup        # first-time and after every pull/branch switch: `npm ci`, Electron binary, native-module rebuild, mux artifacts, remote helper
bin/run          # runs bin/setup if needed, then `npm run dev`
# or:
npm run dev
```

On a fresh clone run `bin/setup` first (or let `bin/run` call it); re-run it after
any dependency change (`npm ci` wipes `node_modules`, and with it the Electron
binary and native rebuild). It runs `npm ci` (`--install` for `npm install`,
`--no-mux` to skip the mux build), builds the mux artifacts and the remote helper,
and beyond the install it does two repairs a plain install leaves broken: it ensures the
**Electron binary** is fully extracted (Electron's postinstall can leave a
partial `dist/` with no `path.txt` under newer Node — the "Electron failed to
install" error), and it rebuilds the native module (`better-sqlite3`)
against **Electron's ABI** (node-gyp builds them
against the system Node, a different `NODE_MODULE_VERSION`). Use the Node version
in [`.nvmrc`](../.nvmrc) (Node 26); `bin/setup` repairs the Electron install under
another Node too, so an older (>= 20) or newer Node still works, with a note when it is newer than the tested one.

`npm install`'s `postinstall` runs two scripts:
[`scripts/strip-cpu-features.mjs`](../scripts/strip-cpu-features.mjs) deletes
`node_modules/cpu-features` (see "Standalone packages" below), and
[`scripts/sign-dev-electron.mjs`](../scripts/sign-dev-electron.mjs) re-signs the dev
`Electron.app` on macOS with the local code-signing identity `Agent Cockpit Dev
Signing`, so a Full Disk Access grant survives reinstalls. The second is
best-effort: a no-op off macOS, before Electron is installed, or when that identity
is not in the keychain (its header comment has the one-time setup).

This launches the app with hot-reload against the source tree. Nothing is
installed system-wide. DevTools does **not** auto-open — the app starts like a
normal app; open it manually with View → Toggle Developer Tools (⌥⌘I), or launch
with `AC_OPEN_DEVTOOLS=1` to have it open automatically.

`npm run dev` also opens Chromium's remote-debugging port (CDP) on the loopback address, port
9222, so the live renderer and main process can be inspected (`http://127.0.0.1:9222/json` lists
the targets; Playwright's `chromium.connectOverCDP` attaches). Anything that can reach the port has
full control of the app and its real sessions, so it is bound to loopback only and never forwarded.
`AC_DEV_DEBUG_PORT=<port>` picks another port and `AC_DEV_DEBUG_PORT=off` opens none. A second
normal dev instance on the same port runs without it. `npm run dev:isolated` opens no port unless
`AC_DEV_DEBUG_PORT` is set. The supervisor also removes `REMOTE_DEBUGGING_PORT` from the environment it
launches with (electron-vite reads it as well as its flag, and a shell started inside the dev app carries
9222), so an isolated run never opens the real dev app's port.

`npm run dev` uses the historical Electron profile derived from the root
package name, `agent-cockpit`, and the default persistent terminal resources.
The packaged app uses the separate `Agent Cockpit` product-name profile. This
split is intentional: existing development projects are in the former profile,
and no automatic profile migration is performed. Normal dev does not create or
remove a temporary profile or stop persistent sessions when the dev app exits.
To launch a disposable second instance, use `npm run dev:isolated`; that command
gives the run its own temporary profile and mux home, marks it
`AC_ISOLATED_RUN=1` with an ephemeral daemon (`COCKPIT_MUX_EPHEMERAL=1`), and
cleans only those resources. `npm run dev` and a
persisted isolated run never carry the marker.

To keep an isolated instance across quit and relaunch (agent sessions that
outlive the app), use `npm run dev:isolated -- --persist <dir>`. Its profile
and mux home live under `<dir>` and are not stopped on quit. Use a
short path in your home directory, such as `~/.ac-dev`: agent sockets are limited
to 103 bytes, and under `/tmp` or `$TMPDIR` an agent's sandbox could write them
(the pane warns). End its sessions and remove
the directory with `npm run dev:isolated -- --cleanup <dir>`.

The dev launcher refuses any argument it does not know, and a `--persist`,
`--cleanup` or `--isolated` that npm took for itself because `--` was left out.

## Standalone packages

```sh
bin/package          # package for the current platform -> release/
bin/package --mac    # macOS .dmg + .zip (arm64)
bin/package --linux  # Linux AppImage for the current host architecture
bin/package --dir    # unpacked app only (fast; no installers)
```

Equivalent npm scripts: `npm run package`, `package:mac`, `package:linux`,
`package:dir`. The macOS target is arm64 only. Linux packages must be built on
their matching native hosts because the app's native modules are rebuilt for the
host architecture; run the Linux package command on both arm64 and amd64 Linux
hosts. Other architectures are optional. Each runs
`npm run mux:build`, which reuses a manifest only
when its source hash matches the current mux source and otherwise builds the next
additive artifact revision. The mux artifact set is macOS/arm64 plus
Linux/arm64 and Linux/amd64. A generated staging directory gives electron-builder
only that manifest and its three verified binaries; the full append-only build
archive is not copied into the app. It then runs `npm run build` and
electron-builder. Artifacts are written to `release/` (gitignored).

### Version

The packaged app's `<version>` comes from the **`vX.Y.Z` release tag**, not the
static `package.json` version. Each package script passes
`-c.extraMetadata.version="$(node scripts/release-version.mjs)"` to
electron-builder; the helper resolves the `vX.Y.Z` tag reachable from `HEAD`, else
the highest `vX.Y.Z` tag in the repo (git tags are shared across worktrees, so the
tag the release flow puts on the public commit is found even when packaging from
`main`), falling back to `package.json` when no release tag exists. Release tags
are created per public/GitHub release by the publish flow (semver, patch
auto-bumped); see the publish-to-github workflow.

Because the app directory is the repository root, electron-builder writes the
effective production `package.json` (that version injected, `scripts` and
`devDependencies` stripped) back over the source file. After any `package*` run,
restore it with `git checkout -- package.json` and stage paths explicitly; the
version belongs only in the built artifact.

Output:

- **macOS:** `release/Agent Cockpit-<version>-arm64.dmg` and `...-arm64-mac.zip`,
  plus the unpacked `release/mac-arm64/Agent Cockpit.app`.
- **Linux:** an AppImage for the host architecture in `release/` (arm64 and x64
  are the supported release architectures).

The required native module (`better-sqlite3`) is rebuilt
against Electron's ABI before packaging; its `.node` binary is unpacked from
the asar so they load at runtime. `ssh2`'s optional `cpu-features` accelerator is
deliberately not rebuilt because it is incompatible with Electron 42's V8 and ssh2
safely falls back when it is absent.

> Cross-compiling is limited: build macOS artifacts on macOS and Linux artifacts
> on Linux, since native modules are rebuilt for the host.

> Packaging rebuilds the required native modules against Electron's ABI in `node_modules`.
> If a Node-ABI tool (e.g. a standalone script) later complains about a module
> version mismatch, run `npm install` (or `bin/setup`) to restore them. `npm run
dev` and the test suite are unaffected.

On macOS, the package signing hook ad-hoc-signs the staged `cockpit-mux`
Mach-O binaries and the `remote-helper` darwin binary, re-hashes both release
manifests, then seals the enclosing app. It deliberately preserves Electron's
vendor-framework signatures, which keeps both the mux launcher's SHA-256
verification and Electron startup valid. The helper's darwin binary is also the
local `cockpit` CLI (the same Go source, invoked under the program name
`cockpit`): at run time the app links it at `<userData>/callback/bin/cockpit`
from the packaged `remote-helper/dist` (or the built `remote-helper/dist` in a
dev run), so no separate CLI artifact is built or shipped. `build.sh` has no
`darwin/amd64` target, so an Intel Mac has no local CLI. The link follows the app
instance that last bound a listener: a Linux AppImage's resources are a per-run
mount, so the link dangles between runs, and dev runs from several checkouts or
worktrees share one profile and re-point it at the newest (see
`electron/main/callback/cliLink.ts`).

The packaged app also includes the exact `@wterm/ghostty` `ghostty-vt.wasm` binary
as a dedicated resource. Electron serves only that asset through Cockpit's private
`cockpit-wasm:` endpoint; it is never downloaded at runtime.

The mux binary also embeds the `xterm-ghostty` terminfo record generated from the
pinned Ghostty source. At daemon startup it creates the private per-mux cache used
by its PTY children; packaging does not need a system Ghostty install.

### Claude Agent SDK: not packaged; downloaded by the user into the app's profile

The package ships no file of Anthropic's Claude Agent SDK and no harness CLI. The SDK
(`@anthropic-ai/claude-agent-sdk`) is a `devDependency`: its types build the Claude adapter,
the tests and `npm run dev` load it from `node_modules`, and `electron.vite.config.ts` keeps it
external so the main bundle holds no SDK code. [`electron-builder.yml`](../electron-builder.yml)
also excludes it and its per-platform packages (`@anthropic-ai/claude-agent-sdk-<platform>-<arch>`,
which carry a native `claude` executable) by `files` patterns; do not use `omit=optional`, which
also drops `fsevents`.

The packaged app downloads the SDK the first time a Claude session needs it, only after the user
agreed in main's own dialog, from the npm registry into its own profile
(`<userData>/sdk/<version>`); see docs/design/agent-pane-controls.md "Claude Agent SDK download".
No system npm, Node or global `node_modules` is used or needed, nothing is installed system-wide,
and the app loads only that copy (never one installed elsewhere on the computer). The version, the
tarball's sha512 integrity and its unpacked size are pinned in
[`electron/main/agent/claudeSdk/pin.json`](../electron/main/agent/claudeSdk/pin.json);
`pin.test.ts` fails until that file, the `devDependencies` version and the `package-lock.json`
integrity agree. An SDK update therefore changes `package.json`, `package-lock.json` and
`pin.json` together (and `CLAUDE_MIN_VERSION`, below). To try the download flow from a
development run, start it with `COCKPIT_CLAUDE_SDK_FROM_PROFILE=1` (it then uses that run's profile
as the packaged app does, and contacts the real registry once the user agrees).

Every Claude session runs the Claude Code the user installed on the host the session runs on: the
helper finds `claude` on that host's login PATH (this computer included, through the PATH the app
imports at startup) and, before it starts anything, checks that `claude --version` is at least
`CLAUDE_MIN_VERSION` ([src/shared/agent/claude.ts](../src/shared/agent/claude.ts)), the
`claudeCodeVersion` of the pinned SDK. A remote host therefore needs Claude Code on its login PATH,
as it needs `codex`, `pi` or `agy` for those harnesses; the SDK itself runs only in the app, on
the user's computer. When the SDK is updated, `src/shared/agent/claude.test.ts` fails until that
floor moves with it.

`THIRD_PARTY_NOTICES.md` at the repository root records the MIT licence of the vendor marks in the
agent tab and that the Claude Agent SDK is not shipped (the user downloads it under Anthropic's
terms), and ships as a plain file in the app's resources directory
(`Contents/Resources/THIRD_PARTY_NOTICES.md` on macOS, `resources/` on Linux). To check a macOS
build (no output expected from either):

```sh
npx asar list "release/mac-arm64/Agent Cockpit.app/Contents/Resources/app.asar" \
  | grep -E 'claude-agent-sdk|^/node_modules/(zod|@modelcontextprotocol/sdk|@anthropic-ai/sdk)/'
ls "release/mac-arm64/Agent Cockpit.app/Contents/Resources/app.asar.unpacked/node_modules/@anthropic-ai" 2>/dev/null
```

## Dev-mode launcher as a clickable .app (macOS)

To launch **dev mode** (Vite + hot reload, runs the live source) like a desktop
app instead of from a terminal:

```sh
bin/make-dev-app            # generates "Agent Cockpit (Dev).app" in release/
bin/make-dev-app ~/Applications   # or generate straight into a target dir
```

The generated `.app` embeds the **absolute path of this checkout**, so it is
per-machine — regenerate it after moving or re-cloning the repo. Copy it into
`/Applications` and launch it from Finder or Spotlight; do not pin the launcher
to the Dock. The launcher is a background-only app, so it does not create a
second Dock icon; only the dev Electron app appears there. When that app quits,
its process-exit signal makes the supervisor stop Vite and the remaining dev
processes. The shim sets up `PATH` (Homebrew/local + nvm) itself, since apps
launched from Finder don't inherit your shell environment.

This is a **dev convenience**, not a standalone build — it needs the repo,
`node_modules`, and Node/npm present. For a self-contained, distributable bundle
use `bin/package` instead. Generated `*.app/` bundles are gitignored.

## macOS: running an unsigned build

The macOS app is **ad-hoc signed** (no Apple Developer certificate), which is
enough to launch on Apple Silicon. If macOS quarantines a copied/downloaded
build ("can't be opened because it is from an unidentified developer"):

```sh
xattr -dr com.apple.quarantine "/Applications/Agent Cockpit.app"
# or right-click the app -> Open the first time.
```

## macOS: SSH to a LAN host fails with `EHOSTUNREACH`

On recent macOS versions the Local Network privacy permission is checked per
application. A connection from Agent Cockpit to a host on the local network (a
private-range address, a link-local address or a `.local` name) can fail with
`EHOSTUNREACH` ("No route to host") while `ssh` in a terminal reaches the same
host, because the terminal application holds the permission and the app does
not. The app declares no `NSLocalNetworkUsageDescription` and is ad-hoc signed,
so macOS has no stable identity or prompt text to attach a grant to, and a
packaged app, a `npm run dev` Electron and an isolated run are separate
applications to it. If it fails this way, open System Settings > Privacy &
Security > Local Network and turn the permission on for the app that is running
(`Agent Cockpit`, or `Electron` in development; relaunch it afterwards). A
connection to a host with a public address is not affected. In a test against
container endpoints on a private Linux guest interface, the development Electron
build received `EHOSTUNREACH` while OpenSSH and Cockpit's transport under Node
reached the same endpoints. Electron reached the containers through explicit
loopback SSH forwards without a change to the system permission.

## Enabling real signing + notarization (later)

The packaging config is structured so this is purely additive — targets, native
modules, and scripts stay the same. To distribute to other Macs cleanly:

1. Provide a Developer ID Application certificate (import to the login keychain,
   or set `CSC_LINK` + `CSC_KEY_PASSWORD`).
2. Replace the explicit ad-hoc identity in `electron-builder.yml` with the
   Developer ID identity (or configure `CSC_LINK` + `CSC_KEY_PASSWORD`).
3. In `electron-builder.yml` under `mac`, add `hardenedRuntime: true` and a
   `notarize` block, and set the env `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`,
   `APPLE_TEAM_ID`.

## Install a PATH launcher (alternative)

`bin/install` builds the app and drops a small wrapper in `~/.local/bin` that
runs the app from the repo via the local Electron. This is convenient but is
**not** a self-contained bundle — it depends on the source tree staying in
place. For a relocatable artifact, use `bin/package` instead.

## Running an isolated instance

Automated tests and the screenshot harness launch a second app instance. To keep
it from disturbing a normally-running app, point it at isolated copies of the
resources that overlap between instances:

| Resource                                                      | Override                                          | Effect                                                                                                 |
| ------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| App user-data (`config.json`, SQLite store, projects, layout) | `--user-data-dir=<path>`                          | Redirects `app.getPath('userData')`; the instance starts empty and never sees the main app's projects. |
| Cockpit mux home (daemon, socket, `state.db`)                 | `COCKPIT_MUX_HOME=<dir>`                          | Defaults to `<userData>/mux`, so a separate `--user-data-dir` already gives a separate local daemon.  |
| Isolated-run marker                                           | `AC_ISOLATED_RUN=1` (with `COCKPIT_MUX_HOME`)     | On quit the run stops the agent session hosts it started. Ignored without a non-empty `COCKPIT_MUX_HOME`. Main removes it from its own environment once read, so its panes do not inherit it. |
| Mux daemon lifetime                                           | `COCKPIT_MUX_EPHEMERAL=1`                         | Gives the run's daemon an owner pipe, so it stops when the app exits instead of outliving it.          |

With no override set, the instance uses the normal app's `userData` and its
default mux home (`<userData>/mux`). Example:

```sh
AC_ISOLATED_RUN=1 COCKPIT_MUX_HOME=/tmp/ac-test-mux COCKPIT_MUX_EPHEMERAL=1 \
  electron out/main/index.js --user-data-dir=/tmp/ac-test
```

The screenshot and verify scripts (`scripts/screenshots/`) launch through the shared
[scripts/screenshots/driver.mjs](../scripts/screenshots/driver.mjs) (`createRun`, `launchApp`,
`closeApp`, `cleanup`) and take their environment from
[scripts/screenshots/isolatedRun.mjs](../scripts/screenshots/isolatedRun.mjs): a private
mux home, an ephemeral daemon, the marker, inherited `ELECTRON_*`/`AC_*`/`COCKPIT_*`
variables removed, and a stop that signals only processes naming that mux home, so a
running app is left untouched. A run with its own `--user-data-dir` (or the marker)
writes its log files under `<userData>/logs`, never into the normal app's logs. The
marker is read in [electron/main/isolatedRun.ts](../electron/main/isolatedRun.ts).
Upgrading from a build that offered other terminal backends needs no step: the stored
choice is read as Cockpit mux, and terminal sessions an older build left running under
a backend this build no longer has are not touched; end them with that backend's own
tools if they are no longer wanted.

## Verifying renderer changes end-to-end (Playwright)

`scripts/screenshots/` also holds several `verify-*.mjs` scripts that drive the
REAL packaged renderer with Playwright's `_electron` (isolated per the section
above) and assert on rendered DOM evidence rather than component props —
e.g. `verify-html-preview.mjs`, `verify-explorer-root.mjs`,
`verify-body-search.mjs`, and `verify-content-modes.mjs` (the Content panel's
full content-type x Diff/Rendered/Raw mode matrix). Each is self-documenting in
its own header comment (what it asserts, how to run it). Run one directly:

The harness passes Electron's `--headless` flag. This keeps the verifier
reliable in noninteractive macOS sessions while Playwright continues to drive
the real Electron renderer through its normal debugging connection.

```sh
npm run build && node scripts/screenshots/verify-content-modes.mjs
# or:
npm run verify:content-modes
```

Requires `@playwright/test` >= 1.61.1: earlier versions reach `firstWindow` on
Electron 42 and then time out, so they cannot drive the renderer at all. Dockview
tabs are `.dv-tab` elements with no ARIA role; target them by text
(`locator('.dv-tab', { hasText: '<Title>' })`).

For standalone privacy-sensitive runs, start the mux daemon with
`--persist-scrollback=false`. It retains session structure but writes no terminal
screen or scrollback bytes to its database. In Cockpit, use **Persist Cockpit
mux scrollback**; the setting is applied before the next mux session is opened
or bridge reconnects, and switching it off erases existing persisted terminal
content while retaining session topology.
