import type { AgentCommand } from '@shared/agent/types';

/**
 * Commands to offer for a prompt draft: only while the draft is a lone `/word`.
 * Names starting with the word come first, then names that contain it.
 */
export function matchCommands(commands: readonly AgentCommand[], draft: string): AgentCommand[] {
  const m = /^\/(\S*)$/.exec(draft);
  if (!m) return [];
  const word = m[1]!.toLowerCase();
  const starts: AgentCommand[] = [];
  const contains: AgentCommand[] = [];
  for (const command of commands) {
    const name = command.name.toLowerCase();
    if (name.startsWith(word)) starts.push(command);
    else if (name.includes(word)) contains.push(command);
  }
  const byName = (a: AgentCommand, b: AgentCommand): number => a.name.localeCompare(b.name);
  return [...starts.sort(byName), ...contains.sort(byName)];
}

/**
 * Why the pane does not send this draft, when a line of it starts with a listed command the session marks refused
 * (agy's `/goal`): the text stays in the box. Null: nothing listed refuses it (the session may still refuse).
 */
export function refusedCommand(commands: readonly AgentCommand[], draft: string): string | null {
  for (const command of commands) {
    if (!command.refused) continue;
    const name = command.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Any line, after any white space (a no-break space or a byte-order mark too), in any case: fail closed.
    if (new RegExp(`^\\s*/${name}(?:\\s|$)`, 'im').test(draft)) return command.refused;
  }
  return null;
}
