/**
 * What the app knows of the Claude CLI that main and the helper share (docs/design/agent-pane-controls.md "Launch").
 * The CLI is never shipped with the app: every session runs the `claude` on the login PATH of the host it runs on, and
 * the helper refuses a start whose CLI is older than this floor (`remote-helper/agent_cmds.go` `checkClaude`).
 */
import { parsePiVersion, piVersionAtLeast } from './pi';

/**
 * The oldest Claude CLI the app runs: the `claudeCodeVersion` of the bundled `@anthropic-ai/claude-agent-sdk`, the CLI
 * its protocol was built against. `claude.test.ts` reads the SDK's own `package.json`, so an SDK update fails there
 * until this moves with it. A newer CLI is allowed.
 */
export const CLAUDE_MIN_VERSION = '2.1.335';

/** `major.minor.patch` of `claude --version` (its first line, e.g. `2.1.335 (Claude Code)`), or null. */
export const parseClaudeVersion = parsePiVersion;

/** Whether `have` (a `claude --version` line) is at least the floor; an unreadable one is not. */
export function claudeVersionAtLeast(have: string, need: string = CLAUDE_MIN_VERSION): boolean {
  return piVersionAtLeast(have, need);
}
