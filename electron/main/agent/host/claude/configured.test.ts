import { describe, expect, it } from 'vitest';
import { canonicalModel, configLayersOf, configuredEffort, configuredFast } from './configured';

describe('Claude configured effort', () => {
  it('reads only the non-flag layers, highest precedence first', () => {
    const layers = configLayersOf([
      { source: 'userSettings', settings: { effortLevel: 'high' } },
      { source: 'flagSettings', settings: { effortLevel: 'max' } },
      { source: 'policySettings', settings: { effortLevel: 'low' } },
      { source: 'somethingNew', settings: { effortLevel: 'medium' } },
      { source: 'projectSettings', settings: 'not an object' },
      null,
    ]);
    expect(layers.map((l) => l.effortLevel)).toEqual(['low', 'high']);
  });

  it('matches modelSettings by canonical name, dated, [1m], Bedrock and Vertex spellings', () => {
    for (const name of ['claude-opus-5-5', 'claude-opus-5-5[1m]', 'claude-opus-5-5-20260101', 'us.anthropic.claude-opus-5-5-20260101-v1:0', 'claude-opus-5-5@20260101']) {
      expect(canonicalModel(name)).toBe('claude-opus-5-5');
    }
    const layers = configLayersOf([{ source: 'userSettings', settings: { effortLevel: 'high', modelSettings: { 'claude-opus-5-5': { effortLevel: 'low' } } } }]);
    expect(configuredEffort(layers, { id: 'opus', resolved: 'claude-opus-5-5[1m]' })).toBe('low');
    expect(configuredEffort(layers, { id: 'sonnet', resolved: 'claude-sonnet-5-5' })).toBe('high');
    expect(configuredEffort([], { id: 'sonnet' })).toBeNull();
    expect(configuredEffort(configLayersOf([{ source: 'userSettings', settings: { modelSettings: [1], effortLevel: 3 } }]), { id: 'x' })).toBeNull();
  });

  it('fast mode: on only when set and not opt-in per session', () => {
    expect(configuredFast(configLayersOf([{ source: 'userSettings', settings: { fastMode: true } }]))).toBe(true);
    expect(configuredFast(configLayersOf([{ source: 'userSettings', settings: { fastMode: true, fastModePerSessionOptIn: true } }]))).toBe(false);
    expect(configuredFast(configLayersOf([{ source: 'userSettings', settings: { fastMode: true } }, { source: 'localSettings', settings: { fastMode: false } }]))).toBe(false);
    expect(configuredFast([])).toBe(false);
  });
});
