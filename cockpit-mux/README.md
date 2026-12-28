# cockpit-mux

The M1A standalone mux component. Its build and tests do not require Node or
Cockpit.

## Native libghostty-vt setup

`make test` runs both the pure-Go suite and the libghostty-vt shadow suite. On
the first run it fetches and builds the pinned Ghostty revision into
`cockpit-mux/.build/libghostty-vt/native`; later runs reuse that exact prefix.

```sh
make test
make build-shadow
```

`make build` writes the runnable native daemon to `bin/cockpit-mux`. It uses
`COCKPIT_MUX_HOME` for an isolated runtime home, or `--home <path>` for an
explicit equivalent. `--scrollback-lines` controls the finite live-history
target per pane (10,000 by default; Ghostty prunes at page granularity). Pass
`--persist-scrollback=false` to retain session topology without writing screen,
scrollback, or the optional long-history archive to private storage. With
persistence enabled, finalized rows spill as compressed 1 MiB batches (or on
idle/clean close) into a private archive that is reaped when its pane closes.
Cockpit exposes both settings and applies them before pane creation or bridge
reconnect; changing the line target also updates existing native shadows.

The provisioner requires Git, Go 1.27 or newer, and Zig 0.16 or newer. It pins
Ghostty to `f2d5758f6305867dc36b36293c6165d8152b853e`, rather than using a
system installation or the temporary feasibility-spike build.

Use `make provision-libghostty LIBGHOSTTY_TARGET=<zig-target>` to create a
separate target-specific prefix. Provisioning only builds the native library;
cross-compiling the Go binary remains a separate build step because its C
compiler and linker must match the selected target.

The provisioner never cleans, deletes, or replaces an existing source checkout
or install prefix. If an earlier build left an incomplete path, it stops and
names that path for manual inspection rather than removing it.

## Agent panes

A pane has a kind: `terminal` (the default) or `agent`. An agent pane is an
identity placed in the topology, not a process: the daemon stores its id, key,
window, layout position and an opaque `host_ref` chosen by the app, and starts
no pty, keeps no screen content and never signals the host. `session.topology`
and `session.list` return `kind` and `host_ref` per pane; a catalog written
before kinds existed reads as all terminal panes.

`pane.createAgent` (`session_id` or `pane_id`, `key`, `host_ref`, optional
`direction`/`ratio`) creates one in a new window or as a split of `pane_id`,
and creates the logical session when the project has none. `attach`,
`respawn`, `write` and `resize` refuse an agent pane with "mux pane is an
agent pane and has no terminal"; select, zoom, ratio, `session.destroy` and
`window.destroy` work as for a terminal pane. An agent pane counts as live for
the "no live pane left" rule, is carried by `mux.upgrade` (the handoff
manifest becomes version 6 only when it holds one), and is skipped by input
broadcast.

The first agent pane written raises the catalog schema (`user_version` 7), so
a daemon that does not know agent panes refuses the home unchanged. The schema
is raised before the rows are written, so a first create that fails afterwards leaves the
catalog at 7 with no agent pane; a catalog where no agent pane create was ever
attempted stays at schema 6 and readable by it. Once raised, the version is
never lowered, even after every agent pane is gone.

## Saved topology

Each window's layout, active pane, zoom and the session's active window are
saved when the topology changes through an interaction (a split, select,
zoom, ratio or destroy). Pane lifecycle writes, which include the attach and
resize a client sends after every reconnect, only make sure the window row
exists and never overwrite its saved layout, so a daemon killed right after
a client reattached recovers the layout and selection the user last had.

## Lifetime

The daemon is resident: a client that disconnects never
closes a pane or stops the daemon. It stops on `mux.shutdown` (refused with
"mux shutdown refused while live sessions exist" while any live session
remains), on a successful `mux.upgrade` handoff to its replacement, or when
killed. Started with `--owner-fd`, it also stops when that owner pipe closes
(Cockpit uses this only for isolated, ephemeral development runs). Cockpit
starts the daemon on demand and stops it through its explicit "Shut down
Cockpit mux" action, which never starts a daemon just to stop it; after that
action stopped a daemon, Cockpit starts no daemon again for the projects that
used it until they are connected again. The one other stop Cockpit asks for:
a daemon of another build that holds no pane refuses the handoff ("mux handoff
requires at least one live pane"), so Cockpit sends it `mux.shutdown` and
starts the new build's daemon in its place. Cockpit never signals a daemon to replace it.
