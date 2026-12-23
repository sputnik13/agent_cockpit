import { create } from 'zustand';

/** Ancestor directory paths of a project-relative file/dir path. For
 *  `a/b/c.ts` → `['a', 'a/b']` (POSIX separators; the provider returns relPath
 *  POSIX-normalized). */
export function ancestorDirs(relPath: string): string[] {
  const parts = relPath.split('/').filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < parts.length - 1; i++) {
    out.push(parts.slice(0, i + 1).join('/'));
  }
  return out;
}

interface ExplorerState {
  /** Expanded directory paths per location (key). */
  expanded: Record<string, Set<string>>;
  /** The file path the tree should scroll to, per location (key) (cleared by the
   *  FileNode once it scrolls into view). */
  revealTarget: Record<string, string | null>;
  /** Whether the Explorer is browsing the filesystem root (`/`) instead of a
   *  worktree, per location (key). Explorer-local (NOT the shared worktree selection),
   *  so it never affects the Changes panel. */
  rootBrowse: Record<string, boolean>;
  isExpanded: (key: string, dirPath: string) => boolean;
  setExpanded: (key: string, dirPath: string, open: boolean) => void;
  toggle: (key: string, dirPath: string) => void;
  /** Expand every ancestor of `relPath` and mark it as the scroll target. */
  reveal: (key: string, relPath: string) => void;
  consumeRevealTarget: (key: string) => void;
  isRootBrowse: (key: string) => boolean;
  setRootBrowse: (key: string, on: boolean) => void;
}

export const useExplorerStore = create<ExplorerState>((set, get) => ({
  expanded: {},
  revealTarget: {},
  rootBrowse: {},
  isExpanded: (key, dirPath) => get().expanded[key]?.has(dirPath) ?? false,
  setExpanded: (key, dirPath, open) =>
    set((s) => {
      const next = new Set(s.expanded[key] ?? []);
      if (open) next.add(dirPath);
      else next.delete(dirPath);
      return { expanded: { ...s.expanded, [key]: next } };
    }),
  toggle: (key, dirPath) =>
    get().setExpanded(key, dirPath, !get().isExpanded(key, dirPath)),
  reveal: (key, relPath) =>
    set((s) => {
      const next = new Set(s.expanded[key] ?? []);
      for (const dir of ancestorDirs(relPath)) next.add(dir);
      return {
        expanded: { ...s.expanded, [key]: next },
        revealTarget: { ...s.revealTarget, [key]: relPath },
      };
    }),
  consumeRevealTarget: (key) =>
    set((s) => ({ revealTarget: { ...s.revealTarget, [key]: null } })),
  isRootBrowse: (key) => get().rootBrowse[key] ?? false,
  setRootBrowse: (key, on) =>
    set((s) => ({ rootBrowse: { ...s.rootBrowse, [key]: on } })),
}));
