# Third-party notices

Agent Cockpit's own code is licensed under the Apache License 2.0. The packaged app also
contains the third-party component listed under "LobeHub icons", which is not covered by that
licence and remains under its own terms. The Claude Agent SDK section records a component the
app does not contain.

## Claude Agent SDK (not shipped)

- **Not part of the package.** No file of Anthropic's Claude Agent SDK
  (`@anthropic-ai/claude-agent-sdk`) or of its per-platform packages (which carry a native
  `claude` executable) is in the app. No Claude CLI executable is shipped either: every Claude
  session runs the Claude Code the user installed on the host the session runs on.
- **Downloaded by the user, under Anthropic's terms.** The first time a Claude session needs the
  SDK, the app asks the user, and only after the user agrees downloads the exact version it was
  built against from the npm registry into the app's own profile on the user's computer, where it
  runs inside the app. Its use is subject to Anthropic's legal agreements:
  https://code.claude.com/docs/en/legal-and-compliance (the package's own licence statement:
  "© Anthropic PBC. All rights reserved. Use is subject to the Legal Agreements outlined here:
  https://code.claude.com/docs/en/legal-and-compliance."). This notice is not a legal review and
  grants nothing.

## LobeHub icons (`@lobehub/icons-static-svg`)

The agent tab shows the Claude Code, Codex and Antigravity marks from this package, unmodified,
compiled into the renderer bundle. The marks are trademarks of their owners; the licence below
covers the SVG files only. The package ships no LICENSE file: the text below is the standard MIT licence,
with the copyright line taken from the package's README.

```text
MIT License

Copyright (c) 2023 LobeHub

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Other bundled packages

The npm packages under `node_modules` in `app.asar` and `app.asar.unpacked` keep the licence
files their authors publish with them, and each one's `package.json` names its licence. The
Electron and Chromium notices ship with the app as `LICENSE.electron.txt` and
`LICENSES.chromium.html`.
