<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=reference -->

# Reference documents

This directory holds durable research and evidence records that inform Agent
Cockpit decisions without defining product requirements or implementation
commitments.

- [Ghostty-WASM custom WebGL renderer viability](ghostty-wasm-webgl-viability.md)
  — source-level and Electron-lab evidence for why the current browser-WASM
  path cannot yet replace the wterm renderer, and the precise conditions for
  reconsidering it.
- [Colour scheme files](colour-scheme-files.md) — the format, folder, limits and
  rules of user-made colour scheme files (the UX revamp's colour schemes), for people
  writing their own scheme.
- [harness.yaml](harness-yaml.md) — the host file that chooses what the agent pane's
  control bar shows per harness (plan limits, context meter, cost): location, schema,
  items, notices and worked examples, for people and agents writing it.
