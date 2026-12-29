<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=reference -->

# Release notes

User-facing changes per release, newest first. New releases are prepended above the previous one.

## v0.1.43 (2026-12-28)

- **Claude requirements changed.** Claude sessions now run the `claude` installed on the host where they run (this computer or a remote host), found on its login PATH, and a start is refused unless it is Claude Code 2.1.335 or newer. The Claude Agent SDK is no longer shipped inside the app: the first Claude start asks once (a native dialog, Cancel by default) to download the pinned version from the npm registry into the app's own profile folder, checks it against two checksums, and never downloads without that consent.
- **Terminals.** Cockpit mux is the only terminal backend; the tmux backend, its settings and its IPC are gone. An idle mux daemon left by another build is restarted instead of failing every new terminal.
- **Hosts and projects across hosts.** Agents run on any host (the host comes from the app's own record, and each connection restores and tears down only its own agents). Panels follow the active tab's location on any host. There is one status per project and host, with a project tab dot, a host list and Reconnect everywhere. Folder listing and checks work on any connected host, and the New project dialog takes a name and a project folder.
- **New terminals and agents.** New terminal and new agent keys (Cmd+T, Shift+Cmd+T) work wherever the window has the keyboard. There is one create path for terminals and agents, with recent folders and a host and folder control.
- **Agents.**
  - `/cd` moves a Claude or Codex session to another directory (consent is checked first; same tab; the session resumes).
  - Auto is the shipped default approval for new Claude, Codex and agy sessions. Stored earlier defaults are converted once, with a backup and a one-time notice.
  - A resumed session starts at its own recorded approval level.
  - A revived, restarted or moved session keeps the effort level it had.
- **Security.** SSH host keys are verified against known_hosts and an app-owned pin file, and an unknown host is trusted only after a native confirmation. Reads of files that are not regular files are refused. Links in agent output can open files outside the project.
- **Connections.** Selecting a project whose host connection dropped reconnects it once. A lost SSH link always reaches the connection state. The project restored at startup attaches the hosts its windows are on.
- **Attention inbox.** Coverage, host labels and read errors follow the host an agent or location actually uses. The Explorer waits for a remote project to finish connecting before listing files.
- **Content panel and agent composer.** Right-click a link or a Content tab to copy its path, and Cmd+W closes the Content tab. Typing in the agent composer no longer re-renders the whole transcript.
- **Docs.** The cross-host model, the new connection and consent rules and the packaging change are in the durable docs.
