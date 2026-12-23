/**
 * A typed `!command` where the session reports `capabilities.shell` (Codex, Pi): the pane asks for a confirm and then
 * runs it through `agent.shell`, never as a message (docs/design/agent-pane-controls.md "Shell escape"). Anywhere else
 * (Claude, an older host) the text is sent as typed. Only what the user typed in the message box gets here: nothing a
 * model or the transcript wrote can reach it. Pure.
 */
import { parseShellEscape } from '@shared/agent/shell';
import type { HarnessCapabilities } from '@shared/agent/types';

export type ShellCommand =
  /** A command the session may run: the pane asks for the confirm first. */
  | { kind: 'ask'; command: string; excludeFromContext: boolean }
  /** Refused before anything is asked, the text kept in the message box. */
  | { kind: 'refused'; text: string };

/** What a typed `!command` asks, or null when the text is a message. */
export function parseShellCommand(
  text: string,
  caps: Partial<HarnessCapabilities> | null | undefined,
  harness: string,
  busy: boolean,
): ShellCommand | null {
  const shell = caps?.shell;
  if (!shell) return null;
  const parsed = parseShellEscape(text);
  if (!parsed) return null;
  if (shell.refusal) return { kind: 'refused', text: `${shell.refusal}.` };
  if (!parsed.ok) return { kind: 'refused', text: `${parsed.refused}.` };
  if (parsed.excludeFromContext && !shell.excludeFromContext) {
    return { kind: 'refused', text: `${harness} keeps a shell command's output in the conversation: use a single !.` };
  }
  if (busy) return { kind: 'refused', text: `${harness} is working: run the command when the current turn has ended.` };
  return { kind: 'ask', command: parsed.command, excludeFromContext: parsed.excludeFromContext };
}
