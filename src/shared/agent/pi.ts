/**
 * What the app knows of Pi that main, the terminal command builder and the renderer share
 * (docs/design/agent-pane-controls.md "Launch"). The helper holds the same rules in Go; the fixture
 * `fixtures/pi-broker-argv.json` is checked against both, so the two cannot drift apart.
 */

/**
 * The oldest Pi the app runs: the latest release when this harness was built (1.10.0 on 2026-12-19, the registry's
 * `latest` tag and the installed binary). Raised only when the app needs a newer Pi; a newer Pi is allowed.
 */
export const PI_MIN_VERSION = '1.10.0';

/**
 * A Pi session id the app accepts: the lowercase UUID main generates. Pi itself takes any id; a narrower form means a
 * value from a file or the renderer can never be an option, a path or a partial match.
 */
export const PI_SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const isPiSessionId = (v: unknown): v is string => typeof v === 'string' && PI_SESSION_ID_RE.test(v);

/** The tools the model may call in a read-only session: Pi's built-in read tools, nothing else. */
export const PI_READ_ONLY_TOOLS: readonly string[] = ['read', 'grep', 'find', 'ls'];

/**
 * The flags of a read-only start. `--tools` replaces the whole selection (extension tools included), `--no-mcp`
 * removes MCP tools that list does not, and `--exclude-tools` applies after every other selection option.
 */
export const PI_READ_ONLY_ARGS: readonly string[] = ['--tools', PI_READ_ONLY_TOOLS.join(','), '--no-mcp', '--exclude-tools', 'bash,edit,write'];

/** `major.minor.patch` of a version string (a leading `v` and anything after the patch are ignored), or null. */
export function parsePiVersion(text: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(text.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Whether `have` is at least `need` (both `major.minor.patch`); an unreadable `have` is not. */
export function piVersionAtLeast(have: string, need: string): boolean {
  const a = parsePiVersion(have);
  const b = parsePiVersion(need);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return true;
}
