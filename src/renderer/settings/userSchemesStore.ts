import { create } from 'zustand';
import { setUserSchemes, userSchemeList, type SchemeRecord } from '@shared/schemes';
import type { UserSchemeInfo, UserSchemeProblem, UserSchemesState } from '@shared/userSchemes';

/**
 * This window's copy of the user-made schemes main loaded from `<profile>/themes` (package 18). Main reads and checks
 * the files; this store holds what Preferences lists and puts the records in the shared registry the apply step,
 * the terminals and Mermaid read. Each record is checked again before it is held (`setUserSchemes` keeps only safe
 * ones). Nothing here is persisted.
 */
interface UserSchemesStoreState {
  dir: string | null;
  info: UserSchemeInfo[];
  problems: UserSchemeProblem[];
  /** The last read failed (a main process older than this renderer has no such channel). */
  error: string | null;
  reloading: boolean;
  reload: () => Promise<void>;
}

const sameRecords = (a: readonly SchemeRecord[], b: readonly SchemeRecord[]): boolean =>
  a.length === b.length && JSON.stringify(a) === JSON.stringify(b);

/** Take a state main sent: hold its records (only when they differ, so terminals re-theme only on a real change). */
export function applyUserSchemesState(state: UserSchemesState): void {
  const schemes = Array.isArray(state?.schemes) ? state.schemes : [];
  if (!sameRecords(userSchemeList(), schemes)) setUserSchemes(schemes);
  useUserSchemesStore.setState({
    dir: typeof state?.dir === 'string' ? state.dir : null,
    info: Array.isArray(state?.info) ? state.info : [],
    problems: Array.isArray(state?.problems) ? state.problems : [],
    error: null,
  });
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export const useUserSchemesStore = create<UserSchemesStoreState>((set, get) => ({
  dir: null,
  info: [],
  problems: [],
  error: null,
  reloading: false,
  reload: async () => {
    if (typeof window.api?.userSchemes?.reload !== 'function' || get().reloading) return;
    set({ reloading: true });
    try {
      applyUserSchemesState(await window.api.userSchemes.reload());
    } catch (err) {
      set({ error: message(err) });
    } finally {
      set({ reloading: false });
    }
  },
}));

/** Load the user schemes once and follow main's changes. Returns the unsubscribe. */
export function initUserSchemes(): () => void {
  const api = window.api;
  if (typeof api?.userSchemes?.list !== 'function') return () => {};
  const off = typeof api.events?.onUserSchemes === 'function' ? api.events.onUserSchemes(applyUserSchemesState) : () => {};
  void api.userSchemes
    .list()
    .then(applyUserSchemesState)
    .catch((err: unknown) => useUserSchemesStore.setState({ error: message(err) }));
  return off;
}
