/**
 * The renderer's copy of the message box key set (./keySetStore.ts): read once from main (the profile's database,
 * never the settings file), Readline until main answered, written through main, and a refused write leaves it as main
 * last said.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const composer = vi.hoisted(() => ({ keySet: vi.fn(), setKeySet: vi.fn() }));
vi.mock('../../providerClient', () => ({ agentCockpit: { composer } }));

import { resetComposerKeySetStore, useComposerKeySetStore } from './keySetStore';

beforeEach(() => {
  composer.keySet.mockReset();
  composer.setKeySet.mockReset();
  resetComposerKeySetStore();
});

describe('the message box key set copy', () => {
  it('is Readline until main answers, then what main stores; it is read once', async () => {
    composer.keySet.mockResolvedValue('system');
    expect(useComposerKeySetStore.getState().keySet).toBe('readline');
    await Promise.all([useComposerKeySetStore.getState().load(), useComposerKeySetStore.getState().load()]);
    await useComposerKeySetStore.getState().load();
    expect(useComposerKeySetStore.getState().keySet).toBe('system');
    expect(composer.keySet).toHaveBeenCalledTimes(1);
  });

  it('a change goes to main and the copy follows its answer; a refusal changes nothing', async () => {
    composer.setKeySet.mockResolvedValue('system');
    await useComposerKeySetStore.getState().set('system');
    expect(composer.setKeySet).toHaveBeenCalledWith('system');
    expect(useComposerKeySetStore.getState().keySet).toBe('system');
    composer.setKeySet.mockRejectedValue(new Error('no'));
    await expect(useComposerKeySetStore.getState().set('readline')).rejects.toThrow('no');
    expect(useComposerKeySetStore.getState().keySet).toBe('system');
  });

  it('a failed read can be tried again', async () => {
    composer.keySet.mockRejectedValueOnce(new Error('busy')).mockResolvedValueOnce('system');
    await useComposerKeySetStore.getState().load();
    expect(useComposerKeySetStore.getState().keySet).toBe('readline');
    await useComposerKeySetStore.getState().load();
    expect(useComposerKeySetStore.getState().keySet).toBe('system');
  });
});
