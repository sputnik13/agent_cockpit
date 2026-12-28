/**
 * A typed `/cd <directory>` (docs/design/agent-pane-controls.md "Change directory"). Where the session reports
 * `capabilities.changeDirectory` (Claude, Codex) the pane runs it through `agent.changeDirectory`, never as a message.
 * A session that cannot move (Pi, agy, an older host) refuses it with why, so it never reaches the model as text,
 * unless the session lists a `cd` command of its own (a Pi extension), which is sent as typed. Pure.
 */
import { checkCdPath, parseCdText } from '@shared/agent/changeDirectory';
import type { AgentCommand, HarnessCapabilities } from '@shared/agent/types';

export type CdCommand =
  /** Move there: main resolves the directory and checks its consent. */
  | { kind: 'cd'; path: string }
  /** Refused before anything is sent, the text kept in the message box. */
  | { kind: 'refused'; text: string };

export function parseCdCommand(
  text: string,
  caps: Partial<HarnessCapabilities> | null | undefined,
  commands: readonly AgentCommand[],
  harness: string,
  busy: boolean,
): CdCommand | null {
  const arg = parseCdText(text);
  if (arg === null) return null;
  if (!caps?.changeDirectory) {
    if (commands.some((c) => c.name === 'cd')) return null;
    return {
      kind: 'refused',
      text: `${harness} cannot move a running session to another directory: start a new ${harness} session there from the launcher.`,
    };
  }
  const checked = checkCdPath(arg);
  if ('refused' in checked) return { kind: 'refused', text: `${checked.refused}.` };
  if (busy) return { kind: 'refused', text: `${harness} is working: change the directory when the current turn has ended.` };
  return { kind: 'cd', path: checked.path };
}
