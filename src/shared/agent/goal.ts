/**
 * Words for a thread's goal (docs/design/agent-pane-controls.md "Thread actions: compact and goal"), shared by the
 * adapter's reply sentence and the pane's goal row so the two say the same thing. Pure.
 */
import type { AgentGoal, AgentGoalStatus } from './types';

const STATUS_WORDS: Record<string, string> = {
  active: 'active',
  paused: 'paused',
  blocked: 'blocked',
  usageLimited: 'stopped at the usage limit',
  budgetLimited: 'token budget used up',
  complete: 'complete',
};

/** A status as words; a status this build does not know is shown as the harness said it. */
export function goalStatusText(status: AgentGoalStatus): string {
  return STATUS_WORDS[status] ?? status;
}

/** How far a goal's work stands in tokens: `used / budget tokens`, `used tokens`, or null when nothing was spent or set. */
export function goalTokensText(goal: AgentGoal): string | null {
  const n = (v: number): string => v.toLocaleString('en-US');
  if (goal.tokenBudget !== undefined) return `${n(goal.tokensUsed ?? 0)} / ${n(goal.tokenBudget)} tokens`;
  return goal.tokensUsed ? `${n(goal.tokensUsed)} tokens` : null;
}

/** One sentence naming the goal as it is now, for the reply to `/goal`. */
export function goalSentence(goal: AgentGoal | null): string {
  if (!goal) return 'No goal is set.';
  const tokens = goalTokensText(goal);
  return `Goal (${goalStatusText(goal.status)}${tokens ? `, ${tokens}` : ''}): ${goal.objective}`;
}

/**
 * The statuses a goal is resumed from: stopped before it was done (paused, blocked, at the usage limit, its token
 * budget used up). Codex 0.178 accepts `status: active` from every status, `complete` and `active` included (probed,
 * and an `active` one starts another turn), so this list is the cockpit's choice: an active goal is already working,
 * a complete one is done (set a new goal instead), and a status this build does not know is not resumed.
 */
export const RESUMABLE_GOAL_STATUSES: readonly string[] = ['paused', 'blocked', 'usageLimited', 'budgetLimited'];

/** Why `goal` cannot be resumed, or null when it can. Shared by the adapter's check and the pane's. */
export function goalResumeRefusal(goal: AgentGoal | null | undefined): string | null {
  if (!goal) return 'No goal is set: set one with /goal <objective>.';
  if (RESUMABLE_GOAL_STATUSES.includes(goal.status)) return null;
  if (goal.status === 'active') return 'The goal is already active.';
  if (goal.status === 'complete') return 'The goal is complete: set a new one with /goal <objective>.';
  return `A goal that is ${goalStatusText(goal.status)} cannot be resumed from here.`;
}
