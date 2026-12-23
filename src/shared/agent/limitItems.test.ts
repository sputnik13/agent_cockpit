import { describe, expect, it } from 'vitest';
import type { StatusSection } from './harnessStatus';
import { configuredLimits, configuredUsage, limitTone, statusSectionFor, usageShownFor } from './limitItems';

const section = (...lines: StatusSection['lines']): StatusSection => ({ colors: true, separator: ' | ', lines });
const limits = { type: 'limits' as const, fiveHour: { used: 82.4, resetsAt: 100 }, sevenDay: { used: 33 } };

describe('configuredLimits', () => {
  it('returns the limit items the config names, in its order, as quota left with the reset when known', () => {
    const parts = configuredLimits(section(['project-name', 'weekly-limit'], ['model', 'five-hour-limit', 'cost']), limits);
    expect(parts).toEqual([
      { item: 'weekly-limit', short: '7d', label: 'Weekly limit', left: 67, tone: 'normal' },
      { item: 'five-hour-limit', short: '5h', label: 'Five-hour limit', left: 17, resetsAt: 100, tone: 'warn' },
    ]);
  });

  it('never draws the items the pane already shows elsewhere', () => {
    expect(configuredLimits(section(['project-name', 'git-branch', 'model', 'model-with-reasoning', 'permission-mode', 'context-used', 'task-progress', 'cost']), limits)).toEqual([]);
  });

  it('shows nothing without a config, without limits (an old host or a harness that cannot say), or for a window not reported', () => {
    expect(configuredLimits(undefined, limits)).toEqual([]);
    expect(configuredLimits(section(['five-hour-limit']), null)).toEqual([]);
    expect(configuredLimits(section(['five-hour-limit']), undefined)).toEqual([]);
    expect(configuredLimits(section(['weekly-limit']), { type: 'limits', fiveHour: { used: 1 } })).toEqual([]);
  });

  it('names an item once even when the config repeats it, and clamps out-of-range usage', () => {
    const parts = configuredLimits(section(['five-hour-limit'], ['five-hour-limit']), { type: 'limits', fiveHour: { used: 140 } });
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({ left: 0, tone: 'danger' });
  });

  it('warns from 80 % used and marks danger from 95 %', () => {
    expect([79.9, 80, 94.9, 95].map(limitTone)).toEqual(['normal', 'warn', 'warn', 'danger']);
  });
});

describe('configuredUsage', () => {
  it('shows the context meter and cost with no config for this harness, exactly as without a file', () => {
    expect(configuredUsage(undefined)).toEqual({ context: true, cost: true });
  });

  it('shows each only when the config names it', () => {
    expect(configuredUsage(section(['context-used', 'five-hour-limit'], ['cost']))).toEqual({ context: true, cost: true });
    expect(configuredUsage(section(['context-used']))).toEqual({ context: true, cost: false });
    expect(configuredUsage(section(['model'], ['cost']))).toEqual({ context: false, cost: true });
    expect(configuredUsage(section(['five-hour-limit', 'weekly-limit']))).toEqual({ context: false, cost: false });
    // A section whose lines were all refused names nothing: the user configured this harness, so nothing shows.
    expect(configuredUsage(section())).toEqual({ context: false, cost: false });
  });
});

describe('usageShownFor: per harness, with and without a section', () => {
  it('Claude and Codex without a section: context and cost, the bar as without a file', () => {
    expect(usageShownFor('claude', undefined)).toEqual({ context: true, cost: true });
    expect(usageShownFor('codex', undefined)).toEqual({ context: true, cost: true });
  });

  it('Pi without a section: the context meter but not the cost (the cost only when harness.yaml asks, D6)', () => {
    expect(usageShownFor('pi', undefined)).toEqual({ context: true, cost: false });
  });

  it('agy without a section: the context meter, never a cost (agy reports none; wave A1 rank 30)', () => {
    expect(usageShownFor('agy', undefined)).toEqual({ context: true, cost: false });
  });

  it('with a section, every harness shows what it names: Pi gets the cost only by naming it', () => {
    expect(usageShownFor('pi', section(['cost']))).toEqual({ context: false, cost: true });
    expect(usageShownFor('pi', section(['context-used']))).toEqual({ context: true, cost: false });
    expect(usageShownFor('pi', section(['context-used', 'cost']))).toEqual({ context: true, cost: true });
    expect(usageShownFor('pi', section(['model']))).toEqual({ context: false, cost: false });
    expect(usageShownFor('claude', section(['context-used']))).toEqual({ context: true, cost: false });
  });

  it('refuses a value that is not a harness rather than giving it another harness behaviour', () => {
    expect(() => usageShownFor('gemini' as never, undefined)).toThrow(/unknown harness/);
  });

  it('statusSectionFor reads the section of the session harness only', () => {
    const config = { claude: section(['cost']), pi: section(['context-used']) };
    expect(statusSectionFor(config, 'pi')).toEqual(section(['context-used']));
    expect(statusSectionFor(config, 'codex')).toBeUndefined();
    expect(statusSectionFor(null, 'claude')).toBeUndefined();
    // agy has a section of its own (wave A3): its limits come from `agy usage --json`.
    expect(statusSectionFor({ ...config, agy: section(['weekly-limit']) }, 'agy')).toEqual(section(['weekly-limit']));
    expect(statusSectionFor(config, 'agy')).toBeUndefined();
  });
});
