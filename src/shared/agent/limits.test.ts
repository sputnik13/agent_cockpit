import { describe, expect, it } from 'vitest';
import { limitsFromClaudeUsage, limitsFromCodexSnapshot } from './limits';

describe('limitsFromClaudeUsage', () => {
  it('reads both windows, turning the ISO reset into epoch seconds and preferring the precise percentage', () => {
    expect(
      limitsFromClaudeUsage({
        rate_limits_available: true,
        rate_limits: { five_hour: { utilization: 12, utilization_precise: 12.34, resets_at: '2026-12-16T20:00:00Z' }, seven_day: { utilization: 40, resets_at: null } },
      }),
    ).toEqual({ fiveHour: { used: 12.3, resetsAt: Date.parse('2026-12-16T20:00:00Z') / 1000 }, sevenDay: { used: 40 } });
  });

  it('answers nothing when limits are unavailable, malformed or empty', () => {
    expect(limitsFromClaudeUsage(undefined)).toBeNull();
    expect(limitsFromClaudeUsage({ rate_limits_available: false, rate_limits: { five_hour: { utilization: 1 } } })).toBeNull();
    expect(limitsFromClaudeUsage({ rate_limits_available: true, rate_limits: null })).toBeNull();
    expect(limitsFromClaudeUsage({ rate_limits_available: true, rate_limits: { five_hour: { utilization: null }, seven_day: 'x' } })).toBeNull();
  });

  it('clamps a percentage into 0-100', () => {
    expect(limitsFromClaudeUsage({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 140 } } })).toEqual({ fiveHour: { used: 100 } });
  });
});

describe('limitsFromCodexSnapshot', () => {
  it('places windows by their length', () => {
    expect(
      limitsFromCodexSnapshot({ primary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 7 }, secondary: { usedPercent: 20, windowDurationMins: 300 } }),
    ).toEqual({ sevenDay: { used: 10, resetsAt: 7 }, fiveHour: { used: 20 } });
  });

  it('falls back to position for a window without a length, and never fills a slot twice', () => {
    expect(limitsFromCodexSnapshot({ primary: { usedPercent: 5 }, secondary: { usedPercent: 6 } })).toEqual({ fiveHour: { used: 5 }, sevenDay: { used: 6 } });
    expect(limitsFromCodexSnapshot({ primary: { usedPercent: 5, windowDurationMins: 300 }, secondary: { usedPercent: 6, windowDurationMins: 60 } })).toEqual({ fiveHour: { used: 5 } });
  });

  it('answers nothing for no windows or a non-object', () => {
    expect(limitsFromCodexSnapshot(null)).toBeNull();
    expect(limitsFromCodexSnapshot({ primary: null, secondary: { usedPercent: 'x' } })).toBeNull();
  });
});
