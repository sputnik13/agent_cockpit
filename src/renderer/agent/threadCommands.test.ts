import { describe, expect, it } from 'vitest';
import { parseThreadCommand } from './threadCommands';

const both = { compact: true, goal: true };

describe('parseThreadCommand', () => {
  it('reads /compact and /goal where the session reports each', () => {
    expect(parseThreadCommand('/compact', both)).toEqual({ kind: 'compact' });
    expect(parseThreadCommand('  /compact  ', both)).toEqual({ kind: 'compact' });
    expect(parseThreadCommand('/compact keep the API notes', both)).toEqual({ kind: 'compact-args' });
    expect(parseThreadCommand('/goal', both)).toEqual({ kind: 'goal-get' });
    expect(parseThreadCommand('/goal  clear ', both)).toEqual({ kind: 'goal-clear' });
    expect(parseThreadCommand('/goal CLEAR', both)).toEqual({ kind: 'goal-clear' });
    expect(parseThreadCommand('/goal  ship the\nlogin fix ', both)).toEqual({ kind: 'goal-set', objective: 'ship the\nlogin fix' });
  });

  it('reads /goal resume only where the session resumes goals, and never sets a goal named "resume"', () => {
    const resumes = { ...both, goalResume: true };
    expect(parseThreadCommand('/goal resume', resumes)).toEqual({ kind: 'goal-resume' });
    expect(parseThreadCommand('  /goal  Resume ', resumes)).toEqual({ kind: 'goal-resume' });
    // An older host that keeps goals but cannot resume one: refused by the pane, not a goal set.
    expect(parseThreadCommand('/goal resume', both)).toEqual({ kind: 'goal-resume-unavailable' });
    expect(parseThreadCommand('/goal resume', { ...both, goalResume: false })).toEqual({ kind: 'goal-resume-unavailable' });
    // Text after the word is an objective, as before.
    expect(parseThreadCommand('/goal resume the migration', resumes)).toEqual({ kind: 'goal-set', objective: 'resume the migration' });
    // No goal capability at all (Claude, an older host): sent as text.
    expect(parseThreadCommand('/goal resume', { goalResume: true })).toBeNull();
  });

  it('keeps the text after /compact as instructions where the session takes them (Pi)', () => {
    const pi = { compact: true, compactInstructions: true };
    expect(parseThreadCommand('/compact  keep the API notes ', pi)).toEqual({ kind: 'compact', instructions: 'keep the API notes' });
    expect(parseThreadCommand('/compact', pi)).toEqual({ kind: 'compact' });
    expect(parseThreadCommand('/compact keep', { compact: true, compactInstructions: false })).toEqual({ kind: 'compact-args' });
  });

  it('leaves everything else, and every command the session does not report, to be sent as text', () => {
    expect(parseThreadCommand('/compactly', both)).toBeNull();
    expect(parseThreadCommand('/goals', both)).toBeNull();
    expect(parseThreadCommand('please /compact', both)).toBeNull();
    expect(parseThreadCommand('/rename x', both)).toBeNull();
    // An older host or Claude (typed /compact and /goal): no capability, no interception.
    expect(parseThreadCommand('/compact', undefined)).toBeNull();
    expect(parseThreadCommand('/compact', { goal: true })).toBeNull();
    expect(parseThreadCommand('/goal ship it', { compact: true })).toBeNull();
    expect(parseThreadCommand('/goal', { compact: true, goal: false })).toBeNull();
  });
});
