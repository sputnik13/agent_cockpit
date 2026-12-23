/**
 * The Explorer filter's view of the whole tree. The Explorer lists folders lazily, one `listDir`
 * per opened folder; a filter has to look in folders nobody opened, so while a filter is typed the
 * panel walks the tree once with the same read (worktree-parametrized, the same base and the same
 * skipped names as the tree shows) and filters the result. The walk is bounded by a folder cap so a
 * huge tree (or browsing `/`) cannot run away; the footer says when the cap cut it short.
 */
import { useEffect, useState } from 'react';
import type { DirEntry } from '@shared/providers/types';

/** At most this many folders are listed for one walk. */
export const WALK_FOLDER_CAP = 2000;
/** Folders listed at the same time. */
const WALK_CONCURRENCY = 6;
/** How often a walk in progress updates the panel. */
const PROGRESS_INTERVAL_MS = 150;

export interface TreeWalk {
  /** Every folder and file found, paths relative to the read base. */
  dirs: DirEntry[];
  files: DirEntry[];
  /** True when the folder cap stopped the walk before every folder was listed. */
  truncated: boolean;
  /** True once the walk has finished (or was cut short by the cap). */
  done: boolean;
  /** When the walk finished. */
  finishedAt: Date | null;
}

export interface WalkOptions {
  /** Names the tree does not show (and the walk does not enter). */
  skip: (entry: DirEntry) => boolean;
  /** Stop when true (the walk's key changed or the panel went away). */
  cancelled: () => boolean;
  /** Called after each folder is listed, with the walk so far. */
  onProgress?: (walk: TreeWalk) => void;
  cap?: number;
}

/**
 * Breadth-first walk from the base's top level. A folder that cannot be listed is left out (its
 * own row says why when it is opened in the tree); the walk goes on.
 */
export async function walkTree(
  listDir: (dirPath: string) => Promise<DirEntry[]>,
  { skip, cancelled, onProgress, cap = WALK_FOLDER_CAP }: WalkOptions,
): Promise<TreeWalk> {
  const walk: TreeWalk = { dirs: [], files: [], truncated: false, done: false, finishedAt: null };
  const queue: string[] = [''];
  let listed = 0;
  let inFlight = 0;
  return new Promise<TreeWalk>((resolve) => {
    const finish = (): void => {
      if (walk.done) return;
      walk.done = true;
      walk.finishedAt = new Date();
      resolve(walk);
    };
    // Keep up to WALK_CONCURRENCY listings in flight while folders are waiting; each listing that
    // settles queues the folders it found and starts the next ones.
    const pump = (): void => {
      while (!cancelled() && inFlight < WALK_CONCURRENCY && queue.length > 0) {
        if (listed >= cap) {
          walk.truncated = true;
          break;
        }
        const dir = queue.shift()!;
        listed += 1;
        inFlight += 1;
        void Promise.resolve()
          .then(() => listDir(dir))
          .then(
            (entries) => {
              if (cancelled()) return;
              for (const e of entries) {
                if (skip(e)) continue;
                if (e.isDir) {
                  walk.dirs.push(e);
                  queue.push(e.path);
                } else {
                  walk.files.push(e);
                }
              }
              onProgress?.(walk);
            },
            () => undefined,
          )
          .finally(() => {
            inFlight -= 1;
            pump();
          });
      }
      if (inFlight === 0) finish();
    };
    pump();
  });
}

/**
 * The walk for `key` while `enabled`; null before it has listed anything. A new key (another
 * project, base or a refresh) drops the old result at once, so one project's files never show
 * under another; turning the filter off forgets it, so the next filter reads the tree afresh.
 */
export function useTreeWalk(
  enabled: boolean,
  key: string,
  listDir: (dirPath: string) => Promise<DirEntry[]>,
  skip: (entry: DirEntry) => boolean,
): TreeWalk | null {
  const [state, setState] = useState<{ key: string; walk: TreeWalk } | null>(null);
  useEffect(() => {
    if (!enabled) {
      setState(null);
      return;
    }
    let cancelled = false;
    let lastPublished = 0;
    const publish = (walk: TreeWalk): void => {
      // A fresh object so React sees each step (the arrays are copied, so at most a few times a second).
      if (!cancelled) setState({ key, walk: { ...walk, dirs: [...walk.dirs], files: [...walk.files] } });
    };
    const progress = (walk: TreeWalk): void => {
      const now = Date.now();
      if (now - lastPublished < PROGRESS_INTERVAL_MS) return;
      lastPublished = now;
      publish(walk);
    };
    void walkTree(listDir, { skip, cancelled: () => cancelled, onProgress: progress }).then(publish);
    return () => {
      cancelled = true;
    };
    // listDir and skip are read once per walk; the key names what is walked.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, key]);
  return state !== null && state.key === key ? state.walk : null;
}
