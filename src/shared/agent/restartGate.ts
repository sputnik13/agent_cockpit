/**
 * A setting change that RESTARTS the harness on the same session (docs/design/agent-pane-controls.md "Pi tool access",
 * "Antigravity (agy) levels"): agy's Skip permissions (the launch flag `--dangerously-skip-permissions`, entered or
 * left) and Pi's tool level (launch arguments). Main runs such a change only when nothing is under way that the stop
 * would cut; the pane shows the choice disabled, with the same words, whenever main would refuse it. One rule for both,
 * so the menu never offers what main refuses and never hides what main would take.
 */
import { AGY_LEVEL_SETTING } from './agy';
import type { AgentView } from './fold';
import type { AgentLink } from './types';

/** Pi's tool level setting id (`PERMISSION_SETTING.pi`; spelled here so this module imports no permissions table). */
const PI_TOOLS_SETTING = 'toolAccess';
const SKIP = 'skip-permissions';

/** Whether picking `value` for the setting `settingId`, now at `current`, restarts the harness. */
export function settingChangeRestarts(settingId: string, current: string, value: string): boolean {
  if (value === current) return false;
  if (settingId === AGY_LEVEL_SETTING) return value === SKIP || current === SKIP;
  return settingId === PI_TOOLS_SETTING;
}

/**
 * What keeps the session from being restarted now, or null when nothing does:
 *  - `restoring`: main is starting it again on its project's connect;
 *  - `not-attached`: main has no view of it (connecting, not running, another profile, an older host);
 *  - `ended`: the harness ended;
 *  - `request`: an approval or a question waits for the user (the stop would cancel the prompt it belongs to);
 *  - `starting`: the view's start is still going (agy sets the level and the model while its pickers already show);
 *  - `turn`: a turn runs, or the harness holds one for a change in flight (an agy mode or model being set);
 *  - `queue`: messages wait to be sent.
 * `starting` is never idle here, although the attention feed counts it as idle: that one says "nothing needs you",
 * this one "nothing would be cut".
 */
export type RestartBlocker = 'restoring' | 'not-attached' | 'ended' | 'request' | 'starting' | 'turn' | 'queue';

export function restartBlocker(
  view: Pick<AgentView, 'state' | 'pending' | 'queue'>,
  link: AgentLink | null,
  restoring = false,
): RestartBlocker | null {
  if (restoring) return 'restoring';
  if (link !== 'attached') return 'not-attached';
  if (view.state === 'ended') return 'ended';
  if ((Array.isArray(view.pending) && view.pending.length > 0) || view.state === 'waiting') return 'request';
  if (view.state === 'starting') return 'starting';
  if (view.state !== 'idle') return 'turn';
  if (Array.isArray(view.queue) && view.queue.length > 0) return 'queue';
  return null;
}

const REMEDY: Record<RestartBlocker, (harness: string) => string> = {
  restoring: (h) => `wait until ${h} has been started again`,
  'not-attached': () => 'wait until the session is connected',
  ended: () => 'the session has ended; restart it first',
  request: () => 'answer or stop the pending request first',
  starting: (h) => `wait until ${h} has finished starting`,
  turn: () => 'wait for the turn to end, or interrupt it',
  queue: () => 'send or take back the queued messages first',
};

/** The change in words: "Switching to Skip permissions", "Leaving Skip permissions", "Changing Pi's tools". */
function subjectOf(settingId: string, current: string, value: string): { subject: string; harness: string } {
  if (settingId === AGY_LEVEL_SETTING) {
    return { subject: value === SKIP ? 'Switching to Skip permissions' : current === SKIP ? 'Leaving Skip permissions' : 'This change', harness: 'agy' };
  }
  return settingId === PI_TOOLS_SETTING ? { subject: "Changing Pi's tools", harness: 'Pi' } : { subject: 'This change', harness: 'the harness' };
}

/**
 * Why the change cannot be made now, in plain words, e.g. "Switching to Skip permissions restarts agy on this session:
 * answer or stop the pending request first." Main's refusal and the pane's disabled reason.
 */
export function restartBlockedText(settingId: string, current: string, value: string, blocker: RestartBlocker): string {
  const { subject, harness } = subjectOf(settingId, current, value);
  return `${subject} restarts ${harness} on this session: ${REMEDY[blocker](harness)}.`;
}
