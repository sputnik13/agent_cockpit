/**
 * A setting change that RESTARTS the harness on the same session (docs/design/agent-pane-controls.md "Pi tool access",
 * "Antigravity (agy) levels"): agy's Skip permissions (the launch flag `--dangerously-skip-permissions`, entered or
 * left), Pi's tool level (launch arguments) and grok's level (the process's start environment; only Ask is offered,
 * so no pick restarts grok yet). Main runs such a change only when nothing is under way that the stop
 * would cut; the pane shows the choice disabled, with the same words, whenever main would refuse it. One rule for both,
 * so the menu never offers what main refuses and never hides what main would take.
 */
import { AGY_LEVEL_SETTING } from './agy';
import { GROK_HARNESS, GROK_LEVEL_SETTING } from './grok';
import type { AgentView } from './fold';
import type { AgentLink } from './types';

/** Pi's tool level setting id (`PERMISSION_SETTING.pi`; spelled here so this module imports no permissions table). */
const PI_TOOLS_SETTING = 'toolAccess';
const SKIP = 'skip-permissions';

/** Whether picking `value` for the setting `settingId`, now at `current`, restarts the harness. */
export function settingChangeRestarts(settingId: string, current: string, value: string): boolean {
  if (value === current) return false;
  if (settingId === AGY_LEVEL_SETTING) return value === SKIP || current === SKIP;
  return settingId === PI_TOOLS_SETTING || settingId === GROK_LEVEL_SETTING;
}

/**
 * What keeps the session from being restarted now, or null when nothing does:
 *  - `restoring`: main is starting it again on its project's connect;
 *  - `not-attached`: main has no view of it (connecting, not running, another profile, an older host);
 *  - `ended`: the harness ended;
 *  - `request`: an approval or a question waits for the user (the stop would cancel the prompt it belongs to);
 *  - `starting`: the view's start is still going (agy sets the level and the model while its pickers already show);
 *  - `turn`: a turn runs, or the harness holds one for a change in flight (an agy mode or model being set);
 *  - `background`: background work still runs with no turn running, which the stop would kill with the harness: a
 *    grok session's backgrounded command or subagent ({@link grokBackgroundRuns}), a Claude session's background
 *    subagent ({@link claudeBackgroundRuns});
 *  - `queue`: messages wait to be sent.
 * `starting` is never idle here, although the attention feed counts it as idle: that one says "nothing needs you",
 * this one "nothing would be cut".
 */
export type RestartBlocker = 'restoring' | 'not-attached' | 'ended' | 'request' | 'starting' | 'turn' | 'background' | 'queue';

/**
 * Whether a grok session's view shows background work still running: a row the grok adapter marked
 * `meta.background` (a backgrounded command, a subagent) with status `running`. Read for grok only: another harness's
 * rows may carry the same mark with another meaning (a Claude row has its own reading, {@link claudeBackgroundRuns}).
 */
export function grokBackgroundRuns(view: Partial<Pick<AgentView, 'session' | 'entries'>>): boolean {
  if (view.session?.harness !== GROK_HARNESS || !Array.isArray(view.entries)) return false;
  return view.entries.some((e) => e.type === 'item' && e.item.status === 'running' && e.item.meta?.['background'] === true);
}

/**
 * Whether a Claude session's view shows a background subagent still running: a `subagent` row the Claude mapper marked
 * `meta.background` with status `running` (docs/design/ui-subagents-area.md). It runs inside the Claude binary, and a
 * new binary (a restart, a resume) does not run the earlier binary's background subagents: a stop would end it. Only
 * subagent rows: the mark means nothing else in a Claude view (a background shell command is not tracked as running).
 */
export function claudeBackgroundRuns(view: Partial<Pick<AgentView, 'session' | 'entries'>>): boolean {
  if (view.session?.harness !== 'claude' || !Array.isArray(view.entries)) return false;
  return view.entries.some(
    (e) => e.type === 'item' && e.item.kind === 'subagent' && e.item.status === 'running' && e.item.meta?.['background'] === true,
  );
}

export function restartBlocker(
  view: Pick<AgentView, 'state' | 'pending' | 'queue'> & Partial<Pick<AgentView, 'session' | 'entries'>>,
  link: AgentLink | null,
  restoring = false,
): RestartBlocker | null {
  if (restoring) return 'restoring';
  if (link !== 'attached') return 'not-attached';
  if (view.state === 'ended') return 'ended';
  if ((Array.isArray(view.pending) && view.pending.length > 0) || view.state === 'waiting') return 'request';
  if (view.state === 'starting') return 'starting';
  if (view.state !== 'idle') return 'turn';
  if (grokBackgroundRuns(view) || claudeBackgroundRuns(view)) return 'background';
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
  background: () => 'stop the background work first, or wait for it to finish',
  queue: () => 'send or take back the queued messages first',
};

/** The change in words: "Switching to Skip permissions", "Leaving Skip permissions", "Changing Pi's tools". */
function subjectOf(settingId: string, current: string, value: string): { subject: string; harness: string } {
  if (settingId === AGY_LEVEL_SETTING) {
    return { subject: value === SKIP ? 'Switching to Skip permissions' : current === SKIP ? 'Leaving Skip permissions' : 'This change', harness: 'agy' };
  }
  if (settingId === GROK_LEVEL_SETTING) return { subject: "Changing grok's level", harness: 'grok' };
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

/**
 * Why a typed `/restart` cannot run now, by the same rule and in the same words as a restarting setting change, e.g.
 * "/restart restarts Codex on this session: wait for the turn to end, or interrupt it." `harness` is the label the
 * pane shows (`HARNESS_LABELS`). Main's refusal and the pane's, so the pane never sends what main would refuse.
 */
export function restartCommandBlockedText(harness: string, blocker: RestartBlocker): string {
  return `/restart restarts ${harness} on this session: ${REMEDY[blocker](harness)}.`;
}
