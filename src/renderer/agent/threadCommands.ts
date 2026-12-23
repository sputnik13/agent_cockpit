/**
 * The thread actions the pane runs itself instead of sending them as text: `/compact` and `/goal`
 * (docs/design/agent-pane-controls.md "Thread actions: compact and goal"). Each is the pane's only where the
 * session reports the capability; anywhere else (Claude, whose `/compact` and `/goal` are typed commands, or an
 * older host) the text is sent as it always was. Pure.
 */
import type { HarnessCapabilities } from '@shared/agent/types';

export type ThreadCommand =
  /** `/compact`, with the text after it where the session takes instructions (`capabilities.compactInstructions`). */
  | { kind: 'compact'; instructions?: string }
  /** `/compact` with text after it where the session compacts without instructions (Codex). */
  | { kind: 'compact-args' }
  | { kind: 'goal-get' }
  | { kind: 'goal-clear' }
  /** `/goal resume` where the session resumes a goal (`capabilities.goalResume`). */
  | { kind: 'goal-resume' }
  /**
   * `/goal resume` where the session keeps goals but cannot resume one (an older host): refused, never set as a goal
   * whose objective is "resume".
   */
  | { kind: 'goal-resume-unavailable' }
  | { kind: 'goal-set'; objective: string };

/** What `text` asks of the thread, or null when it is a message (or a command the session runs itself). */
export function parseThreadCommand(text: string, caps: Partial<HarnessCapabilities> | null | undefined): ThreadCommand | null {
  const t = text.trim();
  const compact = /^\/compact(?:\s+([\s\S]*))?$/.exec(t);
  if (compact && caps?.compact === true) {
    const instructions = compact[1]?.trim();
    if (!instructions) return { kind: 'compact' };
    return caps.compactInstructions === true ? { kind: 'compact', instructions } : { kind: 'compact-args' };
  }
  const goal = /^\/goal(?:\s+([\s\S]*))?$/.exec(t);
  if (goal && caps?.goal === true) {
    const rest = (goal[1] ?? '').trim();
    if (!rest) return { kind: 'goal-get' };
    if (rest.toLowerCase() === 'clear') return { kind: 'goal-clear' };
    if (rest.toLowerCase() === 'resume') return caps.goalResume === true ? { kind: 'goal-resume' } : { kind: 'goal-resume-unavailable' };
    return { kind: 'goal-set', objective: rest };
  }
  return null;
}
