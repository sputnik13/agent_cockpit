import { describe, expect, it } from 'vitest';
import { effortShown } from './levelShown';

const levels = ['low', 'medium', 'high', 'max'];

describe('effortShown', () => {
  it('orders: chosen, configured, reported, model default', () => {
    expect(effortShown(levels, { chosen: 'low', configured: 'high', reported: 'high', modelDefault: 'medium' }).current).toBe('low');
    expect(effortShown(levels, { chosen: null, configured: 'high', reported: 'high', modelDefault: 'medium' })).toEqual({ current: 'high', label: 'high' });
    expect(effortShown(levels, { chosen: null, configured: null, reported: 'max', modelDefault: 'medium' })).toEqual({ current: 'max', label: 'max' });
    expect(effortShown(levels, { chosen: null, configured: null, reported: null, modelDefault: 'low' })).toEqual({ current: 'low', label: 'low' });
  });

  it('a level not offered never wins; one the harness runs is still named', () => {
    expect(effortShown(levels, { chosen: 'turbo', configured: 'ultra', reported: 'medium' }).current).toBe('medium');
    expect(effortShown(['low', 'high'], { chosen: null, configured: null, reported: 'medium' })).toEqual({ current: 'medium', label: 'medium' });
  });

  it('says what the harness applied when it differs from the level shown', () => {
    expect(effortShown(levels, { chosen: 'max', configured: null, reported: 'high' })).toEqual({ current: 'max', label: 'max (applied: high)' });
    expect(effortShown(levels, { chosen: null, configured: 'high', reported: 'medium' })).toEqual({ current: 'high', label: 'high (applied: medium)' });
  });

  it('a reattached view prefers what runs over the configuration', () => {
    expect(effortShown(levels, { chosen: null, configured: 'high', reported: 'low', reattached: true })).toEqual({ current: 'low', label: 'low' });
    // It runs a level the model does not list: named, never the configuration (which is not applied to it).
    expect(effortShown(levels, { chosen: null, configured: 'high', reported: 'xhigh', modelDefault: 'medium', reattached: true })).toEqual({ current: 'xhigh', label: 'xhigh' });
    // Nothing reported: the configuration is still the best guess.
    expect(effortShown(levels, { chosen: null, configured: 'high', reported: null, reattached: true })).toEqual({ current: 'high', label: 'high' });
  });

  it('with nothing known, a guess labelled as one: medium when offered, else the middle level', () => {
    expect(effortShown(levels, { chosen: null, configured: null, reported: null })).toEqual({ current: 'medium', label: 'medium (not reported)' });
    expect(effortShown(['low', 'high', 'xhigh'], { chosen: null, configured: null, reported: null })).toEqual({ current: 'high', label: 'high (not reported)' });
  });
});
