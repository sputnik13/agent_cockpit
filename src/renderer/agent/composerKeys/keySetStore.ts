/**
 * The message box's key set (Preferences > Keyboard > "Message box keys"): Readline or System. Main keeps it in the
 * profile's database (`composer:*`, docs/DESIGN.md "Sent-message history (persisted data)"), not in the settings file,
 * whose save by an older build would drop it and silently bring Readline back. This is the renderer's copy: read once,
 * written through main. Until main answered it is Readline, the shipped default.
 */
import { create } from 'zustand';
import { agentCockpit } from '../../providerClient';
import type { RendererApi } from '@shared/ipc/api';
import type { ComposerKeySetId } from './bindings';

type ComposerApi = RendererApi['composer'];

/** The API group, or null where the bridge has none (an older preload, a test's partial fake). */
function api(): ComposerApi | null {
  const group = (agentCockpit as Partial<RendererApi> | undefined)?.composer;
  return group && typeof group.keySet === 'function' ? group : null;
}

interface KeySetState {
  keySet: ComposerKeySetId;
  loaded: boolean;
  /** Read the stored key set (once; later calls do nothing). */
  load: () => Promise<void>;
  /** Store a key set; the copy follows what main answers. Throws when main refused. */
  set: (keySet: ComposerKeySetId) => Promise<void>;
}

let loading: Promise<void> | null = null;

export const useComposerKeySetStore = create<KeySetState>((set, get) => ({
  keySet: 'readline',
  loaded: false,
  load: () => {
    if (loading) return loading;
    if (get().loaded) return Promise.resolve();
    const group = api();
    if (!group) return Promise.resolve();
    loading = group
      .keySet()
      .then((keySet) => set({ keySet: keySet === 'system' ? 'system' : 'readline', loaded: true }))
      .catch(() => {
        loading = null;
      });
    return loading;
  },
  set: async (keySet) => {
    const group = api();
    if (!group) throw new Error('The message box keys cannot be changed here.');
    const stored = await group.setKeySet(keySet);
    set({ keySet: stored === 'system' ? 'system' : 'readline', loaded: true });
  },
}));

/** For tests: forget the copy and the one read. */
export function resetComposerKeySetStore(): void {
  loading = null;
  useComposerKeySetStore.setState({ keySet: 'readline', loaded: false });
}
