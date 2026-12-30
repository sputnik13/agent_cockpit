/**
 * A typed `/restart` (docs/design/agent-pane-controls.md "Restart in place"): the pane's own command in every native
 * pane (Claude, Codex, Pi, agy, grok). Main stops the harness and starts it again in the same tab, resuming the same
 * conversation, so a new config, MCP server, plugin or binary takes effect. It is never sent to the harness as text.
 *
 * The pane's `/restart` wins over a command of the same name the session lists (a user or project command, a skill,
 * an extension's command): the list shows only the pane's, and a typed `/restart` is always the pane's. A plugin's
 * namespaced command (`/plugin:restart`) is another name and stays. Pure.
 */
import { restartBlocker, restartCommandBlockedText } from '@shared/agent/restartGate';
import type { AgentView } from '@shared/agent/fold';
import type { AgentCommand, AgentLink } from '@shared/agent/types';

export const RESTART_COMMAND: AgentCommand = {
  name: 'restart',
  description: 'Restart the agent in this tab and resume this conversation (picks up new config, MCP servers, plugins and an updated binary)',
  argumentHint: '',
  source: 'builtin',
};

/** The pane's `/` list: the session's commands with the pane's `/restart` in place of any `restart` of its own. */
export function withRestartCommand(commands: readonly AgentCommand[]): AgentCommand[] {
  return [RESTART_COMMAND, ...commands.filter((c) => c.name !== RESTART_COMMAND.name)];
}

export type RestartCommand =
  /** Ask main to restart the session in place. */
  | { kind: 'restart' }
  /** Refused before anything is sent, the text kept in the message box. */
  | { kind: 'refused'; text: string };

/**
 * What a typed draft means as `/restart`, or null when it is not `/restart`. Refused with why when it has an argument
 * or when the session's restart rule (`restartBlocker`, the one main checks again) says something would be cut.
 */
export function parseRestartCommand(
  text: string,
  view: (Pick<AgentView, 'state' | 'pending' | 'queue'> & Partial<Pick<AgentView, 'session' | 'entries'>>) | null | undefined,
  link: AgentLink | null,
  restoring: boolean,
  harness: string,
): RestartCommand | null {
  const m = /^\/restart(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!m) return null;
  if ((m[1] ?? '').trim()) return { kind: 'refused', text: '/restart takes no arguments: send /restart on its own.' };
  const blocker = view ? restartBlocker(view, link, restoring) : 'not-attached';
  if (blocker) return { kind: 'refused', text: restartCommandBlockedText(harness, blocker) };
  return { kind: 'restart' };
}
