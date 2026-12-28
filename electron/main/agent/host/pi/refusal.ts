/**
 * What the tab says when the helper refuses a Pi start (docs/design/agent-pane-controls.md "Launch"). The helper writes
 * fixed words on stderr, never a path (`remote-helper/agent_cmds.go` `checkPi`); an older helper refuses the harness
 * or its fields by name. Anything else is returned unchanged.
 */
export const PI_HELPER_TOO_OLD = "This host's helper is older than this app. Reconnect the project to update it.";
export const PI_NOT_FOUND =
  "Pi was not found on this host's login PATH. Install Pi there (or make it available to login shells), then start again.";
export const PI_VERSION_UNREADABLE =
  "Pi's version could not be read on this host (Pi or Node.js may be missing from the login PATH). Check that `pi --version` runs in a login shell, then start again.";

export function piRefusal(text: string): string | null {
  if (/pi-refused: not-found/.test(text)) return PI_NOT_FOUND;
  if (/pi-refused: version-unreadable/.test(text)) return PI_VERSION_UNREADABLE;
  const old = /pi-refused: too-old (\d+\.\d+\.\d+) (\d+\.\d+\.\d+)/.exec(text);
  if (old) return `Pi ${old[1]} on this host is older than this app supports. It needs ${old[2]} or newer. Update Pi on the host, then start again.`;
  if (/harness "pi" is not supported|unknown field "(toolAccess|minVersion)"/.test(text)) return PI_HELPER_TOO_OLD;
  return null;
}
