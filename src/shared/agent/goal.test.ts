import { describe, expect, it } from 'vitest';
import { goalResumeRefusal, RESUMABLE_GOAL_STATUSES } from './goal';

describe('goalResumeRefusal', () => {
  const g = (status: string) => ({ objective: 'ship it', status });

  it('resumes a goal stopped before it was done', () => {
    expect(RESUMABLE_GOAL_STATUSES).toEqual(['paused', 'blocked', 'usageLimited', 'budgetLimited']);
    for (const status of RESUMABLE_GOAL_STATUSES) expect(goalResumeRefusal(g(status))).toBeNull();
  });

  it('says why an active, complete, unknown or missing goal is not resumed', () => {
    expect(goalResumeRefusal(g('active'))).toBe('The goal is already active.');
    expect(goalResumeRefusal(g('complete'))).toBe('The goal is complete: set a new one with /goal <objective>.');
    expect(goalResumeRefusal(g('sleeping'))).toBe('A goal that is sleeping cannot be resumed from here.');
    expect(goalResumeRefusal(null)).toBe('No goal is set: set one with /goal <objective>.');
    expect(goalResumeRefusal(undefined)).toBe('No goal is set: set one with /goal <objective>.');
  });
});
