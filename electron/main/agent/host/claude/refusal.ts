/**
 * What the tab says when the helper refuses a Claude start (docs/design/agent-pane-controls.md "Launch"). The app
 * ships no Claude CLI: the helper runs the `claude` on the login PATH of the host the session runs on, and first
 * checks it is at least the floor this app's SDK needs (`CLAUDE_MIN_VERSION`). It writes fixed words on stderr, never
 * a path (`remote-helper/agent_cmds.go` `checkClaude`); a helper older than the check refuses the spec's
 * `minVersion` field instead. Anything else is returned unchanged (null).
 *
 * `host` is the host's name as the Hosts list shows it ("This computer" for this one); "this host" when unknown.
 */
export const claudeHelperTooOld = (host: string): string =>
  `The helper on ${host} is older than this app and cannot check its Claude Code version. Reconnect the project to update it.`;

export const claudeNotFound = (host: string): string =>
  `Claude Code was not found on ${host}. Sessions run the Claude Code installed where they run: install it on ${host} so that \`claude\` is on the login PATH there, then start again.`;

export const claudeVersionUnreadable = (host: string): string =>
  `Claude Code's version could not be read on ${host}. Check that \`claude --version\` runs in a login shell there, then start again.`;

export const claudeTooOld = (host: string, have: string, need: string): string =>
  `Claude Code ${have} on ${host} is older than this app supports. It needs ${need} or newer. Update Claude Code on ${host}, then start again.`;

/** A helper that knows `minVersion` only for Pi, or not at all, refuses the field (`parseAgentSpec`). */
const OLD_HELPER = /minimum version belong to pi\b|unknown field "minVersion"/;

export function claudeRefusal(text: string, host: string | null | undefined): string | null {
  const at = host && host.trim() ? host : 'this host';
  if (/claude-refused: not-found/.test(text)) return claudeNotFound(at);
  if (/claude-refused: version-unreadable/.test(text)) return claudeVersionUnreadable(at);
  const old = /claude-refused: too-old (\d+\.\d+\.\d+) (\d+\.\d+\.\d+)/.exec(text);
  if (old) return claudeTooOld(at, old[1]!, old[2]!);
  if (OLD_HELPER.test(text)) return claudeHelperTooOld(at);
  return null;
}
