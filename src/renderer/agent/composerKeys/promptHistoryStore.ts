/**
 * The renderer's read cache of each project's sent messages (main owns them, `prompt-history:*`). Loaded when a
 * message box first needs them, updated at once on a send (so Up recalls it before main answers) and read again from
 * main afterwards. Every call names its project. A failed call leaves the cache as it was and says nothing: recall is a
 * convenience, and the message itself was sent. History text is never logged.
 */
import { create } from 'zustand';
import { isRecordablePrompt, withRecordedPrompt } from '@shared/promptHistory';
import { agentCockpit } from '../../providerClient';
import type { RendererApi } from '@shared/ipc/api';

type HistoryApi = RendererApi['promptHistory'];

/** The API group, or null where the bridge has none (an older preload, a test's partial fake). */
function api(): HistoryApi | null {
  const group = (agentCockpit as Partial<RendererApi> | undefined)?.promptHistory;
  return group && typeof group.list === 'function' ? group : null;
}

const EMPTY: readonly string[] = Object.freeze([]);

interface PromptHistoryState {
  /** Newest first, per project; absent: not loaded yet. */
  byProject: Record<string, readonly string[]>;
  load: (projectId: string) => Promise<void>;
  record: (projectId: string, text: string) => void;
  /** Forget the cache of one project, or of all (after Clear history). */
  forget: (projectId?: string) => void;
}

export const usePromptHistoryStore = create<PromptHistoryState>((set, get) => ({
  byProject: {},
  load: async (projectId) => {
    const group = api();
    if (!group || !projectId) return;
    try {
      const entries = await group.list(projectId);
      if (Array.isArray(entries))
        set((s) => ({
          byProject: { ...s.byProject, [projectId]: entries.filter((e) => typeof e === 'string') },
        }));
    } catch {
      /* the cache stays as it was */
    }
  },
  record: (projectId, text) => {
    if (!projectId || !isRecordablePrompt(text)) return;
    set((s) => ({
      byProject: {
        ...s.byProject,
        [projectId]: withRecordedPrompt(s.byProject[projectId] ?? EMPTY, text),
      },
    }));
    const group = api();
    if (!group) return;
    void group
      .add(projectId, text)
      .then(() => get().load(projectId))
      .catch(() => undefined);
  },
  forget: (projectId) =>
    set((s) => {
      if (projectId === undefined) return { byProject: {} };
      const { [projectId]: _gone, ...rest } = s.byProject;
      return { byProject: rest };
    }),
}));

/** The project's entries (newest first) as last read; loads them the first time. */
export function historyOf(projectId: string): readonly string[] {
  const state = usePromptHistoryStore.getState();
  const entries = state.byProject[projectId];
  if (entries === undefined) {
    void state.load(projectId);
    return EMPTY;
  }
  return entries;
}
