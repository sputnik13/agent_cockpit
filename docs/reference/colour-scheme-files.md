<!-- AI NOTE: doc_standard=engineering-docs-standards; version=2; doc_kind=reference -->

# Colour scheme files

## Summary

You can add your own colour schemes as JSON files. Each file holds one scheme and is listed in
Preferences, Appearance, next to the built-in schemes. The app only reads these files; it never
changes, moves or deletes them. Design: [ui-ux-revamp.md](../design/ui-ux-revamp.md#colour-schemes).

## Where the files go

Put the files in the `themes` folder of the app's profile, named `*.json`:

- macOS: `~/Library/Application Support/Agent Cockpit/themes/`
- Linux: `~/.config/Agent Cockpit/themes/`

A development build (`npm run dev`) uses the `agent-cockpit` profile instead of `Agent Cockpit`.
Preferences, Appearance shows the exact folder; "Open folder" creates it when it is missing and
opens it. The app reads the folder when it starts and again when Preferences opens or you press
"Reload". It does not watch the folder.

Files are read in name order. Hidden files and files that do not end in `.json` are skipped. At
most 24 files are read.

## Format

```json
{
  "version": 1,
  "id": "dusk",
  "label": "Dusk",
  "kind": "dark",
  "basedOn": "nord",
  "ui": { "bg": "#1b1d26", "accent": "#e0a458" },
  "syntax": { "keyword": "#c792ea" },
  "terminal": { "bg": "#1b1d26", "ansi": ["#1b1d26", "#e06c75", "#98c379", "#e5c07b", "#61afef", "#c678dd", "#56b6c2", "#dcdfe4", "#5c6370", "#e06c75", "#98c379", "#e5c07b", "#61afef", "#c678dd", "#56b6c2", "#ffffff"] }
}
```

| Key | Required | Value |
| --- | --- | --- |
| `version` | no | `1` |
| `id` | yes | 1 to 40 lower-case letters, digits or dashes, starting with a letter or digit. It may not be a built-in scheme's id. |
| `label` | yes | The name shown, 1 to 40 characters, no control or formatting characters. |
| `kind` | yes | `"dark"` or `"light"`. |
| `basedOn` | no | A built-in scheme id (`solarized-dark`, `graphite`, `nord`, `gruvbox-dark`, `solarized-light`, `github-light`, `high-contrast`, `solarized-dark-classic`). Every colour the file leaves out comes from it. Without it: Solarized Dark for a dark scheme, Solarized Light for a light one. |
| `ui` | no | Interface colours: `bg`, `panel`, `panel2`, `elev`, `fgStrong`, `fg`, `dim`, `muted`, `accent`, `onAccent`, `focus`, `edge`, `edgeStrong`, `controlEdge`, `added`, `removed`, `warn`, `info`, and `host`, a list of 4 host colours. |
| `syntax` | no | Code colours: `keyword`, `string`, `number`, `comment`, `func`, `type`, `constant`. |
| `terminal` | no | `bg`, `fg`, `cursor`, `selection`, `selectionFg`; `ansi`, a list of 16 colours (black, red, green, yellow, blue, magenta, cyan, white, then the bright eight); `minimumContrastRatio`, a number from 1 to 21. |

Every colour is written `#rrggbb` (six hexadecimal digits). Nothing else is accepted: no colour
names, no `rgb()`, no `var()`, no `url()`.

## Rules

A file that breaks any rule is not loaded. The rest of the files and every built-in scheme still
load. Preferences, Appearance lists each refused file with the reason, and the same line is
written to Logs (source Settings, event `scheme.file.invalid`), once per file and reason.

- The file is at most 32 KiB, is UTF-8 text (a byte order mark is allowed), and is one JSON
  object nested at most 3 levels deep.
- Only the keys above are allowed. Any other key, including a misspelt one, refuses the file.
- A link (symbolic link) is not followed, for the folder or a file.
- Two files with the same `id`: the first by name loads, the second is refused.

A loaded scheme with a text or interface colour under its contrast target (4.5:1 for text, 3:1
for borders and the focus ring) is still loaded; Preferences names the roles under target.

## When a file goes away

A scheme you chose stays chosen while its file is missing or refused: the app shows a built-in
default in its place (Solarized Dark; with "Match the system" on, Solarized Light or Dark for that
side) and Preferences says the file is not loaded. When the file
loads again, the scheme comes back. Settings written by this build stay readable by older builds,
which show the built-in scheme of the same kind.

## References

- [Colour schemes design](../design/ui-ux-revamp.md#colour-schemes)
- [Colour schemes architecture](../ARCHITECTURE.md#colour-schemes)
