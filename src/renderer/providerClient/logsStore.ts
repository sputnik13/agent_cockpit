import { create } from 'zustand';
import type { LogEntry, LogFields, LogLevel, LogScope, RendererLogInput } from '@shared/logs';
import { ipcErrorText } from './ipcError';

/** Entries the view keeps as they arrive (the main buffer holds the same number). */
export const LIVE_CAP = 5000;
/** At most this many once earlier entries are loaded from the log file. */
export const MAX_CAP = 20_000;
/** How many earlier entries one "Load earlier" reads. */
export const EARLIER_PAGE = 1000;

/** An entry as the view holds it: `seq` orders it and keys its row (earlier entries get lower numbers). */
export interface ViewEntry extends LogEntry {
  seq: number;
}

export interface EarlierState {
  loading: boolean;
  /** Why the last read of the log file failed; null when it did not. */
  error: string | null;
  /** Nothing older is left in the log file. */
  reachedStart: boolean;
}

/**
 * The Logs window's entries (docs/design/ui-ux-revamp.md, "Logs redesign"). Seeded
 * from the main buffer, kept live by the `evt:log` push, and extended backwards
 * from the log file on request. "Clear view" hides what is shown without
 * forgetting it, so Undo (and "Show cleared entries") brings it back.
 */
interface LogsState {
  entries: ViewEntry[];
  cap: number;
  earlier: EarlierState;
  /** Entries up to this seq are hidden by "Clear view"; null when nothing is. */
  hiddenThrough: number | null;
  addEntry: (entry: LogEntry) => void;
  addEntries: (entries: LogEntry[]) => void;
  /** Read up to `limit` entries older than the oldest held (never past MAX_CAP in all). */
  loadEarlier: (limit?: number) => Promise<void>;
  /** Hide everything shown now; returns the undo. */
  clearView: () => () => void;
  showCleared: () => void;
  /** Forget everything (tests, and a fresh seed). */
  clearEntries: () => void;
}

let nextSeq = 1;

const INITIAL_EARLIER: EarlierState = { loading: false, error: null, reachedStart: false };

/** The oldest held entry's time, and how many held entries share it (the file has them too). */
function boundaryOf(entries: ViewEntry[]): { ts: string; skip: number } | undefined {
  const oldest = entries[0];
  if (!oldest) return undefined;
  let skip = 0;
  while (skip < entries.length && entries[skip]!.ts === oldest.ts) skip++;
  return { ts: oldest.ts, skip };
}

export const useLogsStore = create<LogsState>((set, get) => ({
  entries: [],
  cap: LIVE_CAP,
  earlier: INITIAL_EARLIER,
  hiddenThrough: null,
  addEntry: (entry) => get().addEntries([entry]),
  addEntries: (incoming) => {
    if (incoming.length === 0) return;
    set((s) => {
      const added = incoming.map((e) => ({ ...e, seq: nextSeq++ }));
      const next = s.entries.concat(added);
      if (next.length <= s.cap) return { entries: next };
      // The oldest leave the view; they are in the log file, so they can be loaded again.
      return { entries: next.slice(next.length - s.cap), earlier: { ...s.earlier, reachedStart: false } };
    });
  },
  loadEarlier: async (limit = EARLIER_PAGE) => {
    const s = get();
    if (s.earlier.loading) return;
    const want = Math.min(limit, MAX_CAP - s.entries.length);
    if (want <= 0) return;
    const before = boundaryOf(s.entries);
    set({ earlier: { ...s.earlier, loading: true, error: null } });
    try {
      const result = await window.api.logs.readEarlier({ ...(before ? { before } : {}), limit: want });
      set((cur) => {
        const first = cur.entries[0]?.seq ?? nextSeq;
        const n = result.entries.length;
        const older = result.entries.map((e, i) => ({ ...e, seq: first - n + i }));
        const entries = older.concat(cur.entries);
        return {
          entries,
          cap: Math.min(MAX_CAP, Math.max(cur.cap, entries.length)),
          earlier: { loading: false, error: null, reachedStart: result.reachedStart },
        };
      });
    } catch (err) {
      const reason = ipcErrorText(err);
      set((cur) => ({ earlier: { ...cur.earlier, loading: false, error: reason } }));
    }
  },
  clearView: () => {
    const previous = get().hiddenThrough;
    set({ hiddenThrough: get().entries.at(-1)?.seq ?? null });
    return () => set({ hiddenThrough: previous });
  },
  showCleared: () => set({ hiddenThrough: null }),
  clearEntries: () => set({ entries: [], cap: LIVE_CAP, earlier: INITIAL_EARLIER, hiddenThrough: null }),
}));

/** Optional parts of a renderer entry. */
export interface DiagnosticDetail {
  event?: string;
  scope?: LogScope;
  fields?: LogFields;
}

/**
 * Write a renderer-side entry to the app log: it is sent to main, which adds it
 * to the same stream as main's own entries (source `renderer`), so it reaches
 * the Logs window and the log file. Main bounds, redacts and rate-limits it
 * (electron/main/rendererLog.ts); never pass terminal output or typed input.
 * Also mirrored to the console.
 */
export function logDiagnostic(level: LogLevel, context: string, message: string, detail: DiagnosticDetail = {}): void {
  const line = `[${context}] ${message}`;
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else if (level === 'debug') console.debug(line);
  else console.info(line);
  const entry: RendererLogInput = { level, context, message, ...detail };
  try {
    const sent = window.api?.logs?.append?.(entry);
    void sent?.catch?.(() => undefined);
  } catch {
    /* a log call never fails its caller */
  }
}

/** Same entry: an early push and the snapshot can both hold it. */
const sameEntry = (a: LogEntry, b: LogEntry): boolean =>
  a.ts === b.ts && a.level === b.level && a.source === b.source && a.message === b.message;

/**
 * Seed from the main buffer, then keep live. Entries pushed while the seed is
 * on its way are held and added after it, minus those the seed already has.
 * Live entries are added in one batch per task, so a burst is one update.
 * Returns an unsubscribe function.
 */
export function initLogsSync(): () => void {
  let seeded = false;
  let held: LogEntry[] = [];
  let queued: LogEntry[] = [];
  let scheduled = false;
  const flush = (): void => {
    scheduled = false;
    const batch = queued;
    queued = [];
    useLogsStore.getState().addEntries(batch);
  };
  const off = window.api.events.onLog((e) => {
    if (!seeded) {
      held.push(e);
      return;
    }
    queued.push(e);
    if (!scheduled) {
      scheduled = true;
      setTimeout(flush, 0);
    }
  });
  void window.api.logs
    .get()
    .catch(() => [] as LogEntry[])
    .then((entries) => {
      // A held entry that arrived before the snapshot was taken is already in its tail.
      const tail = entries.slice(-held.length);
      const fresh = held.length > 0 ? held.filter((h) => !tail.some((t) => sameEntry(t, h))) : [];
      useLogsStore.getState().addEntries([...entries, ...fresh]);
      held = [];
      seeded = true;
    });
  return off;
}

let syncUsers = 0;
let stopSync: (() => void) | null = null;

/**
 * Share one live sync among the views of a window that are not its own Logs window (the docked Logs panel, package
 * 15): the first view starts it ({@link initLogsSync}), the last one to go stops it. Returns the release.
 */
export function acquireLogsSync(): () => void {
  syncUsers += 1;
  if (syncUsers === 1) {
    useLogsStore.getState().clearEntries();
    stopSync = initLogsSync();
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    syncUsers -= 1;
    if (syncUsers === 0) {
      stopSync?.();
      stopSync = null;
    }
  };
}
