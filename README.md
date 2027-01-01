# Agent Cockpit

> **Heads-up:** This is a highly opinionated, personal tool — built specifically
> around the way I work, not as a general-purpose product. Its defaults, scope, and
> workflow assumptions reflect my own setup; it may not fit yours, and that's by
> design.

A lightweight Electron desktop **cockpit for driving a CLI coding agent** against
a single active repository — local or remote over SSH — while you watch the work
through first-class review surfaces.

The agent works in a native pane or an embedded terminal. The
surrounding review surfaces — workgraph, change list, diff/preview content viewer,
and notes — are read-only projections sourced through a transport-agnostic provider
seam. The exception is **task detail**, which can also act on the beads issue graph
(close/reopen a task, add comments, create child tasks).

## Overview

- **One active project at a time**, shown in a top tab strip; background projects
  stay fully live, so switching back is instant.
- **Two operating modes** behind one workspace-provider abstraction: **Local**
  (filesystem) and **Remote** (SSH, via an auto-provisioned static Go helper).
- **First-class terminal** whose sessions persist across app restarts and
  disconnects, run by **Cockpit mux** (the bundled `cockpit-mux` daemon, the only
  terminal backend; nothing to install on the client or a remote host). Native
  agent tabs for Claude Code, Codex, Pi, Antigravity, and Grok Build share the
  tab strip with terminals.
  Upgrading from a build that offered other terminal backends needs no step
  (see [docs/BUILD.md](docs/BUILD.md) "Running an isolated instance").
- **Launch profiles:** give a harness a separate home for personal instructions,
  skills, sign-in, and session history. Set a project default, override it for a
  new window, or use the harness’s usual configuration.
  [Launch profile guide](docs/design/agent-launch-profiles.md)
- **Review surfaces:** workgraph, changes list, a content viewer (unified diff,
  rendered Markdown with changed-block callouts, Mermaid, image compare), and
  notes are read-only; **task detail** can also act on the beads graph
  (close/reopen, comment, create child tasks).
- **Dockview workspace** with curated Edit and Review layout presets and
  per-project layout persistence.

See [docs/REQUIREMENTS.md](docs/REQUIREMENTS.md) and
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full picture.
See [docs/RELEASE_NOTES.md](docs/RELEASE_NOTES.md) for what changed in each release.

## Screenshots

The Edit workspace shows a native Codex pane, the beads workgraph and task
detail, and the changes list with a file diff.

![Native Codex pane beside the workgraph, task detail, and file diff](docs/images/workspace.png)

**New agent** lets you choose the harness, host, folder, launch profile, and
an earlier session.

![New agent dialog with the Engineering profile and a saved conversation](docs/images/launch-profiles.png)

The content viewer showing a unified diff of a changed file.

![Content viewer diff](docs/images/content-diff.png)

The Review layout, content viewer centered — a rendered Markdown file with
intraline (word-level) diff highlighting on the edited sentence, and both a
Mermaid and a Graphviz diagram rendered inline.

![Review layout with intraline diff and diagram rendering](docs/images/review-diagrams.png)

Task detail shows a beads issue with its status, dependencies, comments, and
lifecycle actions.

![Task detail](docs/images/workgraph-task-detail.png)

> Screenshots use an isolated demo project and sample agent data. With the
> beads CLI (`br`) installed, regenerate them with `npm run screenshots`.
> [Screenshot scripts](scripts/screenshots/)

## Installation

**Prerequisites:** macOS or Linux, Node.js (see [`.nvmrc`](.nvmrc)), Go ≥ 1.21,
and Zig for building Cockpit mux. `bin/setup` prepares Electron, rebuilds
`better-sqlite3` for Electron’s ABI, and builds mux and the remote helper.
Packaged builds include the mux and helper binaries.

Run from source (dev mode, hot-reload, nothing installed system-wide):

```sh
bin/run        # installs deps if needed, then `npm run dev`
# or, on a fresh checkout:
bin/setup
npm run dev
```

Build standalone packages into `release/`:

```sh
bin/package --mac     # macOS .dmg + .zip (arm64)
bin/package --linux   # Linux AppImage
bin/package --dir     # unpacked app only (fast)
```

See [docs/BUILD.md](docs/BUILD.md) for details.

## Usage

1. Launch the app (`npm run dev`, or a packaged build).
2. Add a project — a **Local** path or a **Remote** SSH target — from the project
   tab strip.
3. Run a CLI agent in the persistent Cockpit mux terminal or choose **New agent**
   to start or resume a conversation in a native pane. Choose a launch profile
   there if you want a separate home, and use the launcher’s sign-in options
   when prompted.
4. Watch the work through the read-only panels (workgraph, changes, content
   viewer). Switch projects with the tab strip or `Cmd/Ctrl+1..9`; flip between
   the Edit and Review layout presets as needed.
5. From a terminal pane, `"$COCKPIT_CLI" open <path>` opens a file as a tab in the
   Content panel of that pane's own project, without taking the keyboard from the
   terminal. Keep the quotes in case the CLI path contains spaces.
   [Terminal callback socket](docs/ARCHITECTURE.md#terminal-callback-socket)

Common scripts:

```sh
npm run dev          # run in dev mode
npm run build        # compile
npm test             # run the test suite (vitest)
npm run lint         # eslint
npm run typecheck    # tsc
```

## Known Issues

- **Occasional terminal text glitches:** the terminal renderer can intermittently
  garble glyphs or leave stale cells. Resetting the terminal (the "Reset terminal"
  pane action, which reattaches the session) or resizing the window repaints it
  cleanly. An experimental alternative
  renderer (`wterm`, selectable in Preferences) aims to resolve this but is not yet
  stable.
- **Platform support:** macOS and Linux only; Windows is not supported. Terminals
  need a Cockpit mux build for the machine: macOS arm64, Linux amd64 and Linux
  arm64 (an Intel Mac, or a host of another kind, has no terminals).
- **Cross-compiling:** native modules are rebuilt for the host, so build each
  platform's artifacts on that platform.

## License

Licensed under the [Apache License 2.0](LICENSE). Third-party components bundled in the packaged
app keep their own terms: see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Anthropic's Claude Agent SDK is not
bundled: the first time a Claude session needs it, the app asks, then downloads it from the npm registry into its own
profile, under Anthropic's terms. Install your harness CLI on the login PATH of
each host that will run its sessions.
