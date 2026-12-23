// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogEntry, LogsReadEarlierRequest, LogsReadEarlierResult } from '@shared/logs';

let clock = Date.parse('2026-12-01T10:00:00.000Z');
function makeEntry(over: Partial<LogEntry> = {}): LogEntry {
  clock += 1;
  return {
    ts: new Date(clock).toISOString(),
    level: 'info',
    source: 'app',
    message: 'test message',
    ...over,
  };
}

// Install a mock window.api before importing the store (the store reads
// window.api at call time, not import time, so any pre-import stub works).
function installApi(
  opts: {
    entries?: LogEntry[];
    onLog?: (handler: (e: LogEntry) => void) => () => void;
    readEarlier?: (req: LogsReadEarlierRequest) => Promise<LogsReadEarlierResult>;
  } = {},
) {
  const onLogMock = opts.onLog ?? vi.fn().mockReturnValue(vi.fn());
  const getMock = vi.fn().mockResolvedValue(opts.entries ?? []);
  const appendMock = vi.fn().mockResolvedValue(undefined);
  const readEarlierMock = vi.fn(opts.readEarlier ?? (async () => ({ entries: [], reachedStart: true })));
  (window as unknown as { api: unknown }).api = {
    logs: { get: getMock, append: appendMock, readEarlier: readEarlierMock },
    events: { onLog: onLogMock },
  };
  return { getMock, onLogMock, appendMock, readEarlierMock };
}

describe('logsStore', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it('addEntry adds to entries with an increasing seq', async () => {
    installApi();
    const { useLogsStore } = await import('./logsStore');
    const { addEntry } = useLogsStore.getState();
    addEntry(makeEntry({ message: 'a' }));
    addEntry(makeEntry({ message: 'b' }));
    const [a, b] = useLogsStore.getState().entries;
    expect(a!.message).toBe('a');
    expect(b!.seq).toBeGreaterThan(a!.seq);
  });

  it('clearEntries resets to empty', async () => {
    installApi();
    const { useLogsStore } = await import('./logsStore');
    const { addEntry, clearEntries } = useLogsStore.getState();
    addEntry(makeEntry());
    clearEntries();
    expect(useLogsStore.getState().entries).toHaveLength(0);
  });

  it('keeps the newest LIVE_CAP entries, dropping the oldest', async () => {
    installApi();
    const { useLogsStore, LIVE_CAP } = await import('./logsStore');
    expect(LIVE_CAP).toBe(5000);
    const batch = Array.from({ length: LIVE_CAP + 5 }, (_, i) => makeEntry({ message: `msg-${i}` }));
    useLogsStore.getState().addEntries(batch);
    const entries = useLogsStore.getState().entries;
    expect(entries).toHaveLength(LIVE_CAP);
    expect(entries[0]!.message).toBe('msg-5');
    expect(entries.at(-1)!.message).toBe(`msg-${LIVE_CAP + 4}`);
  });

  it('loadEarlier asks for entries before the oldest held, skipping those that share its time', async () => {
    const older = [makeEntry({ message: 'older-1' }), makeEntry({ message: 'older-2' })];
    const { readEarlierMock } = installApi({
      readEarlier: async () => ({ entries: older, reachedStart: true }),
    });
    const { useLogsStore } = await import('./logsStore');
    const sameTs = new Date(clock + 100).toISOString();
    useLogsStore
      .getState()
      .addEntries([makeEntry({ ts: sameTs, message: 'x' }), makeEntry({ ts: sameTs, message: 'y' }), makeEntry()]);
    await useLogsStore.getState().loadEarlier(10);
    expect(readEarlierMock).toHaveBeenCalledWith({ before: { ts: sameTs, skip: 2 }, limit: 10 });
    const s = useLogsStore.getState();
    expect(s.entries.map((e) => e.message).slice(0, 3)).toEqual(['older-1', 'older-2', 'x']);
    // Earlier entries sort before the held ones.
    expect(s.entries[1]!.seq).toBeLessThan(s.entries[2]!.seq);
    expect(s.earlier).toEqual({ loading: false, error: null, reachedStart: true });
  });

  it('loadEarlier raises the cap so the loaded entries are kept, never past MAX_CAP', async () => {
    installApi({
      readEarlier: async (req) => ({
        entries: Array.from({ length: req.limit }, () => makeEntry({ ts: '2026-01-01T00:00:00.000Z' })),
        reachedStart: false,
      }),
    });
    const { useLogsStore, LIVE_CAP, MAX_CAP } = await import('./logsStore');
    useLogsStore.getState().addEntries(Array.from({ length: LIVE_CAP }, () => makeEntry()));
    await useLogsStore.getState().loadEarlier(1000);
    expect(useLogsStore.getState().entries).toHaveLength(LIVE_CAP + 1000);
    expect(useLogsStore.getState().cap).toBe(LIVE_CAP + 1000);
    // A new live entry keeps the count by dropping the oldest.
    useLogsStore.getState().addEntry(makeEntry({ message: 'live' }));
    expect(useLogsStore.getState().entries).toHaveLength(LIVE_CAP + 1000);
    await useLogsStore.getState().loadEarlier(MAX_CAP);
    expect(useLogsStore.getState().entries).toHaveLength(MAX_CAP);
  });

  it('loadEarlier records a failed read and clears it on the next try', async () => {
    let fail = true;
    installApi({
      readEarlier: async () => {
        if (fail) throw new Error('EACCES: permission denied');
        return { entries: [], reachedStart: true };
      },
    });
    const { useLogsStore } = await import('./logsStore');
    await useLogsStore.getState().loadEarlier();
    expect(useLogsStore.getState().earlier.error).toBe('EACCES: permission denied');
    fail = false;
    await useLogsStore.getState().loadEarlier();
    expect(useLogsStore.getState().earlier).toEqual({ loading: false, error: null, reachedStart: true });
  });

  it('clearView hides what is shown and the returned undo brings it back', async () => {
    installApi();
    const { useLogsStore } = await import('./logsStore');
    useLogsStore.getState().addEntries([makeEntry(), makeEntry()]);
    const last = useLogsStore.getState().entries.at(-1)!.seq;
    const undo = useLogsStore.getState().clearView();
    expect(useLogsStore.getState().hiddenThrough).toBe(last);
    // Nothing is forgotten.
    expect(useLogsStore.getState().entries).toHaveLength(2);
    undo();
    expect(useLogsStore.getState().hiddenThrough).toBeNull();
    useLogsStore.getState().clearView();
    useLogsStore.getState().showCleared();
    expect(useLogsStore.getState().hiddenThrough).toBeNull();
  });

  it('logDiagnostic sends the entry to main instead of adding it locally', async () => {
    const { appendMock } = installApi();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { useLogsStore, logDiagnostic } = await import('./logsStore');
    logDiagnostic('error', 'workgraph', 'read failed', { event: 'workgraph.read.failed', scope: { project: 'p1' } });
    expect(appendMock).toHaveBeenCalledWith({
      level: 'error',
      context: 'workgraph',
      message: 'read failed',
      event: 'workgraph.read.failed',
      scope: { project: 'p1' },
    });
    expect(useLogsStore.getState().entries).toHaveLength(0);
  });

  it('logDiagnostic never throws when the bridge is missing or rejects', async () => {
    const { appendMock } = installApi();
    appendMock.mockRejectedValue(new Error('gone'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { logDiagnostic } = await import('./logsStore');
    expect(() => logDiagnostic('warn', 'x', 'y')).not.toThrow();
    (window as unknown as { api: unknown }).api = {};
    expect(() => logDiagnostic('warn', 'x', 'y')).not.toThrow();
  });

  it('initLogsSync seeds from get(), holds pushes until then, and drops held entries the seed has', async () => {
    const early = makeEntry({ message: 'early' });
    const seed = [makeEntry({ message: 'seed-1' }), early];
    let push: ((e: LogEntry) => void) | null = null;
    const offMock = vi.fn();
    let resolveGet: (v: LogEntry[]) => void = () => undefined;
    const { getMock } = installApi({
      onLog: (h) => {
        push = h;
        return offMock;
      },
    });
    getMock.mockReturnValue(new Promise<LogEntry[]>((r) => (resolveGet = r)));

    const { useLogsStore, initLogsSync } = await import('./logsStore');
    const off = initLogsSync();
    // Pushed before the snapshot arrives: one the snapshot has, one it does not.
    push!(early);
    push!(makeEntry({ message: 'between' }));
    expect(useLogsStore.getState().entries).toHaveLength(0);
    resolveGet(seed);
    await vi.runAllTimersAsync();
    expect(useLogsStore.getState().entries.map((e) => e.message)).toEqual(['seed-1', 'early', 'between']);

    // Live pushes are batched into one update per task.
    const updates = vi.fn();
    const unsub = useLogsStore.subscribe(updates);
    push!(makeEntry({ message: 'live-1' }));
    push!(makeEntry({ message: 'live-2' }));
    expect(updates).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(updates).toHaveBeenCalledTimes(1);
    expect(useLogsStore.getState().entries.at(-1)!.message).toBe('live-2');
    unsub();

    off();
    expect(offMock).toHaveBeenCalledOnce();
  });
});
