import { describe, expect, it } from 'vitest';
import type { SlashCommand } from '@anthropic-ai/claude-agent-sdk';
import { configuredAdvisor, configuredWindow, configLayersOf } from './configured';
import { ADVISOR_SETTING, AUTO_COMPACT_SETTING, ClaudeFlagChoices, FROM_SETTINGS, OUTPUT_STYLE_SETTING, advisorOptions, tokensLabel } from './flagChoices';

const cmd = (name: string, argumentHint = ''): SlashCommand => ({ name, description: '', argumentHint }) as SlashCommand;
const label = (id: string): string => (id === 'opus' ? 'Opus' : id);
const opus = { id: 'opus', resolved: 'claude-opus-5-5' };

describe('the advisor list', () => {
  it("is the binary's own /advisor argument hint, without off", () => {
    expect(advisorOptions([cmd('advisor', '[opus|sonnet[1m]|off]')])).toEqual(['opus', 'sonnet[1m]']);
    expect(advisorOptions([cmd('advisor', ' [opus|opus|off] ')])).toEqual(['opus']);
  });

  it('is absent when the binary lists no /advisor, or a hint that is not a choice list', () => {
    expect(advisorOptions([cmd('model', '[opus|off]')])).toBeNull();
    for (const hint of ['', '<model>', '[opus|sonnet]', '[off]', '[opus|<b>x</b>|off]', 'opus|off']) {
      expect(advisorOptions([cmd('advisor', hint)])).toBeNull();
    }
  });
});

describe("Claude's configured advisor and auto-compact window", () => {
  const layers = (sources: Array<{ source: string; settings: unknown }>) => configLayersOf(sources);

  it('reads the highest layer that names an advisor', () => {
    expect(configuredAdvisor(layers([{ source: 'userSettings', settings: { advisorModel: 'sonnet' } }, { source: 'localSettings', settings: { advisorModel: 'opus' } }]))).toBe('opus');
    expect(configuredAdvisor(layers([{ source: 'userSettings', settings: {} }]))).toBeNull();
  });

  it('resolves the window per layer: a modelSettings entry for the model, else the top-level value, else auto', () => {
    const user = { source: 'userSettings', settings: { autoCompactWindow: 400000, modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 300000 } } } };
    expect(configuredWindow(layers([user]), opus)).toBe(300000);
    expect(configuredWindow(layers([user]), { id: 'sonnet' })).toBe(400000);
    // A higher layer's top-level value wins over a lower layer's per-model entry.
    expect(configuredWindow(layers([user, { source: 'projectSettings', settings: { autoCompactWindow: 'auto' } }]), opus)).toBe('auto');
    expect(configuredWindow(layers([]), opus)).toBe('auto');
    expect(configuredWindow(layers([{ source: 'userSettings', settings: { autoCompactWindow: -3 } }]), opus)).toBe('auto');
  });
});

describe('ClaudeFlagChoices', () => {
  it('lists output styles from the initialization result, the one in force current', () => {
    const c = new ClaudeFlagChoices();
    c.init({ output_style: 'Concise', available_output_styles: ['default', 'Concise', 3] });
    const [style] = c.settings(null, opus, label);
    expect(style).toMatchObject({ id: OUTPUT_STYLE_SETTING, current: 'Concise' });
    expect(style!.choices).toEqual([
      { id: 'default', label: 'Default' },
      { id: 'Concise', label: 'Concise' },
    ]);
    expect(c.choose(OUTPUT_STYLE_SETTING, 'default', 0).patch).toEqual({ outputStyle: 'default' });
    expect(c.settings(null, opus, label)[0]!.current).toBe('default');
  });

  it('names the advisor clearing choice after the configured advisor, else Off; both send null', () => {
    const c = new ClaudeFlagChoices();
    c.commands([cmd('advisor', '[opus|sonnet|off]')]);
    const off = c.settings(null, opus, label).find((s) => s.id === ADVISOR_SETTING)!;
    expect(off.choices.map((x) => x.id)).toEqual(['opus', 'sonnet', 'off']);
    expect(off.current).toBe('off');
    const set = c.settings(configLayersOf([{ source: 'userSettings', settings: { advisorModel: 'opus' } }]), opus, label).find((s) => s.id === ADVISOR_SETTING)!;
    expect(set.choices.at(-1)).toEqual({ id: FROM_SETTINGS, label: 'Opus (your settings)' });
    expect(set.choices.some((x) => x.id === 'off')).toBe(false);
    expect(c.choose(ADVISOR_SETTING, 'sonnet', 0).patch).toEqual({ advisorModel: 'sonnet' });
    expect(c.choose(ADVISOR_SETTING, FROM_SETTINGS, 0).patch).toEqual({ advisorModel: null });
    expect(c.settings(null, opus, label).find((s) => s.id === ADVISOR_SETTING)!.current).toBe('off');
  });

  it('offers auto-compact only when the binary lists /autocompact', () => {
    const c = new ClaudeFlagChoices();
    expect(c.settings(null, opus, label)).toEqual([]);
    expect(c.commands([cmd('autocompact', '[auto|<tokens>]')])).toBe(true);
    const ac = c.settings(configLayersOf([{ source: 'userSettings', settings: { autoCompactWindow: 300000 } }]), opus, label)[0]!;
    expect(ac.id).toBe(AUTO_COMPACT_SETTING);
    expect(ac.choices.map((x) => [x.id, x.label])).toEqual([
      [FROM_SETTINGS, '300K (your settings)'],
      ['100000', '100K'],
      ['200000', '200K'],
      ['500000', '500K'],
    ]);
    expect(ac.current).toBe(FROM_SETTINGS);
    expect(c.commands([cmd('autocompact')])).toBe(false);
    expect(c.commands([])).toBe(true);
    expect(c.settings(null, opus, label)).toEqual([]);
  });

  it('adopts what an earlier view set in the flag layer, only values it offers and only when nothing was chosen', () => {
    const c = new ClaudeFlagChoices();
    c.init({ output_style: 'default', available_output_styles: ['default', 'Concise'] });
    c.commands([cmd('autocompact'), cmd('advisor', '[opus|off]')]);
    expect(c.adopt({ outputStyle: 'Bogus', autoCompactWindow: 123456, advisorModel: 'haiku' })).toBe(false);
    expect(c.adopt({ outputStyle: 'Concise', autoCompactWindow: 200000, advisorModel: 'opus' })).toBe(true);
    const current = Object.fromEntries(c.settings(null, opus, label).map((s) => [s.id, s.current]));
    expect(current).toEqual({ outputStyle: 'Concise', advisor: 'opus', autoCompact: '200000' });
    expect(c.adopt({ outputStyle: 'default' })).toBe(false);
  });

  it('takes a refused pick back, unless another pick came after it', () => {
    const c = new ClaudeFlagChoices();
    c.init({ output_style: 'default', available_output_styles: ['default', 'Concise', 'Learning'] });
    const a = c.choose(OUTPUT_STYLE_SETTING, 'Concise', 0);
    c.restore(OUTPUT_STYLE_SETTING, 'Concise', a.before);
    expect(c.settings(null, opus, label)[0]!.current).toBe('default');
    const b = c.choose(OUTPUT_STYLE_SETTING, 'Concise', 0);
    c.choose(OUTPUT_STYLE_SETTING, 'Learning', 0);
    c.restore(OUTPUT_STYLE_SETTING, 'Concise', b.before);
    expect(c.settings(null, opus, label)[0]!.current).toBe('Learning');
  });

  it('checks a chosen size once, after the first turn that began after the pick', () => {
    const c = new ClaudeFlagChoices();
    c.commands([cmd('autocompact')]);
    c.choose(AUTO_COMPACT_SETTING, '200000', 3);
    const ignored = { rawMaxTokens: 1_000_000, autocompactSource: 'model-default' };
    expect(c.windowCheck(ignored, 3)).toBeNull(); // the turn running at the pick
    expect(c.windowCheck(ignored, 4)).toMatch(/did not apply the auto-compact size chosen here \(200K\): it compacts near 1M \(Claude's default/);
    expect(c.windowCheck(ignored, 5)).toBeNull(); // once
    c.choose(AUTO_COMPACT_SETTING, '200000', 5);
    expect(c.windowCheck({ rawMaxTokens: 200_000, autocompactSource: 'settings' }, 6)).toBeNull();
    c.choose(AUTO_COMPACT_SETTING, '500000', 6);
    expect(c.windowCheck({ rawMaxTokens: 200_000, autocompactSource: 'settings' }, 7)).toBeNull(); // capped by the model
    c.choose(AUTO_COMPACT_SETTING, '100000', 7);
    expect(c.windowCheck({ rawMaxTokens: 150_000, autocompactSource: 'env' }, 8)).toMatch(/CLAUDE_CODE_AUTO_COMPACT_WINDOW/);
    c.choose(AUTO_COMPACT_SETTING, '100000', 8);
    expect(c.windowCheck({}, 9)).toBeNull(); // a report it cannot read says nothing
    c.choose(AUTO_COMPACT_SETTING, FROM_SETTINGS, 9);
    expect(c.windowCheck(ignored, 10)).toBeNull(); // nothing to check after clearing
  });

  it('labels token counts', () => {
    expect([100_000, 200_000, 1_000_000, 1_500_000, 1234].map(tokensLabel)).toEqual(['100K', '200K', '1M', '1.5M', '1234 tokens']);
  });
});
