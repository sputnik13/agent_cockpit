// @vitest-environment jsdom
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { UsageLimits, describeLimit, formatReset } from './UsageLimits';

describe('UsageLimits', () => {
  it('formats a reset as a clock, with the date for the weekly window', () => {
    const t = new Date(2026, 11, 20, 9, 5).getTime() / 1000;
    expect(formatReset(t, false)).toBe('09:05');
    expect(formatReset(t, true)).toBe('12/20 09:05');
  });

  it('describes a window in words, with the reset and how low it is', () => {
    const t = new Date(2026, 11, 20, 9, 5).getTime() / 1000;
    expect(describeLimit({ item: 'five-hour-limit', short: '5h', label: 'Five-hour limit', left: 12, resetsAt: t, tone: 'warn' })).toBe(
      'Five-hour limit: 12% left, resets 09:05 (running low)',
    );
    expect(describeLimit({ item: 'weekly-limit', short: '7d', label: 'Weekly limit', left: 70, tone: 'normal' })).toBe('Weekly limit: 70% left');
  });

  it('renders nothing with no windows', () => {
    const { container } = render(<UsageLimits parts={[]} colors />);
    expect(container.firstChild).toBeNull();
  });
});
