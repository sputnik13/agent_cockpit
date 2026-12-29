# Agent Cockpit

> **Heads-up:** This is a highly opinionated, personal tool — built specifically
> around the way I work, not as a general-purpose product. Its defaults, scope, and
> workflow assumptions reflect my own setup; it may not fit yours, and that's by
> design.

A lightweight Electron desktop **cockpit for driving a CLI coding agent** against
a single active repository — local or remote over SSH — while you watch the work
through first-class review surfaces.

The agent runs in an embedded terminal and performs every repository write. The
surrounding review surfaces — workgraph, change list, diff/preview content viewer,
and notes — are read-only projections sourced through a transport-agnostic provider
seam. The exception is **task detail**, which can also act on the beads issue graph
(close/reopen a task, add comments, create child tasks).

## Overview

- **One active project at a time**, shown in a top tab strip; background projects
  stay fully live, so switching back is instant.
- **Two operating modes** behind one workspace-provider abstraction: **Local**
  (filesystem) and **Remote** (SSH, via an auto-provisioned static Go helper that
  serves a narrow read-only RPC — no bulk transfer or filesystem mount).
- **First-class terminal** whose sessions persist across app restarts and
  disconnects, run by **Cockpit mux** (the bundled `cockpit-mux` daemon, the only
  terminal backend; nothing to install on the client or a remote host). Native
  agent tabs (Claude, Codex, Pi, agy) sit in the same tab strip as terminals.
  Upgrading from a build that offered other terminal backends needs no step
  (see [docs/BUILD.md](docs/BUILD.md) "Running an isolated instance").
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

The workspace — agent terminal in the center, the beads workgraph on the left,
and the changes list + content viewer on the right:

![Agent Cockpit workspace](docs/images/workspace.png)

The content viewer rendering a unified diff of a changed file:

![Content viewer diff](docs/images/content-diff.png)

The Review layout, content viewer centered — a rendered Markdown file with
intraline (word-level) diff highlighting on the edited sentence, and both a
Mermaid and a Graphviz diagram rendered inline:

![Review layout with intraline diff and diagram rendering](docs/images/review-diagrams.png)

Task detail — beads issue state with inline lifecycle actions (the one app-side
write surface; everything else is read-only):

![Task detail](docs/images/workgraph-task-detail.png)

> Screenshots use a throwaway demo project and are regenerated with
> `npm run screenshots` (see [scripts/screenshots/](scripts/screenshots/)).

## Installation

**Prerequisites:** Node.js ≥ 20 (26, the current LTS, is the tested version) and a Go toolchain (≥ 1.21) on macOS or Linux.
The native modules (`better-sqlite3`, `ssh2`) are rebuilt against
Electron's ABI automatically, and the remote-helper binaries are cross-compiled
from source by the `predev`/`prebuild` npm hooks (they are not checked in). Go is
a **build-time** requirement only — users of a packaged app do not need it.

Run from source (dev mode, hot-reload, nothing installed system-wide):

```sh
bin/run        # installs deps if needed, then `npm run dev`
# or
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
3. The center terminal attaches to a persistent Cockpit mux session;
   run your CLI coding agent there, or open a native agent tab. The agent performs all repository writes.
4. Watch the work through the read-only panels (workgraph, changes, content
   viewer). Switch projects with the tab strip or `Cmd/Ctrl+1..9`; flip between
   the Edit and Review layout presets as needed.
5. From a terminal pane, `"$COCKPIT_CLI" open <path>` opens a file as a tab in the
   Content panel of that pane's own project, without taking the keyboard from the
   terminal (keep the quotes: the path of the CLI can contain a space). It is
   verified live on local projects; remote projects are implemented but not yet
   live-verified. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) ("Terminal Callback
   Socket") for what it does not cover.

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
profile, under Anthropic's terms. The app ships no harness CLI: install Claude Code, Codex, Pi or Antigravity on each host you run its sessions on (on
that host's login PATH).
