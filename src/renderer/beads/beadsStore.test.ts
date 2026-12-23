// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { BeadsTaskGraph } from '@shared/ipc/channels';

const mockDetectBeads = vi.fn<() => Promise<boolean>>();
const mockGetTaskGraph = vi.fn<() => Promise<BeadsTaskGraph>>();
const mockBeadsClose = vi.fn();
const mockBeadsReopen = vi.fn();
const mockBeadsComment = vi.fn();
const mockBeadsCreate = vi.fn();
const mockBeadsListComments = vi.fn();

vi.stubGlobal('window', {
  api: {
    provider: {
      detectBeads: mockDetectBeads,
      getTaskGraph: mockGetTaskGraph,
      beadsClose: mockBeadsClose,
      beadsReopen: mockBeadsReopen,
      beadsComment: mockBeadsComment,
      beadsCreate: mockBeadsCreate,
      beadsListComments: mockBeadsListComments,
    },
    events: {
      onWatch: vi.fn(() => () => {}),
    },
  },
});

let _activeId: string | null = 'project-a';

const mockLogDiagnostic = vi.fn();
vi.mock('@renderer/providerClient', () => ({
  agentCockpit: {
    provider: {
      detectBeads: (...args: unknown[]) => mockDetectBeads(...args),
      getTaskGraph: (...args: unknown[]) => mockGetTaskGraph(...args),
      beadsClose: (...args: unknown[]) => mockBeadsClose(...args),
      beadsReopen: (...args: unknown[]) => mockBeadsReopen(...args),
      beadsComment: (...args: unknown[]) => mockBeadsComment(...args),
      beadsCreate: (...args: unknown[]) => mockBeadsCreate(...args),
      beadsListComments: (...args: unknown[]) => mockBeadsListComments(...args),
    },
    events: {
      onWatch: vi.fn(() => () => {}),
    },
  },
  logDiagnostic: (...args: unknown[]) => mockLogDiagnostic(...args),
  projectLogScope: (id: string | null) => (id ? { project: id } : undefined),
  useProjectsStore: Object.assign(
    (selector: (s: { activeId: string | null }) => unknown) => selector({ activeId: _activeId }),
    {
      getState: () => ({ activeId: _activeId }),
    },
  ),
}));

import { useBeadsStore } from './beadsStore';
import { useWorktreeStore } from '@renderer/worktree/worktreeStore';
import { keyAt, localProject, seedProjects } from '@renderer/testing/locationFixtures';

const KA = keyAt('/repo');
const KB = keyAt('/repo-b');

const GRAPH_A: BeadsTaskGraph = {
  source: { kind: 'jsonl', path: '.beads/issues.jsonl' },
  schemaCompatible: true,
  issues: [
    {
      id: 'a1',
      title: 'Task A',
      body: '',
      status: 'open',
      priority: 2,
      issueType: 'task',
      labels: [],
      externalRef: null,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    },
  ],
  deps: [],
};

const GRAPH_B: BeadsTaskGraph = {
  ...GRAPH_A,
  issues: [{ ...GRAPH_A.issues[0]!, id: 'b1', title: 'Task B' }],
};

function resetStore(): void {
  useBeadsStore.setState({ byLocation: {} });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetStore();
  _activeId = 'project-a';
  seedProjects([localProject('project-a', '/repo'), localProject('project-b', '/repo-b')], 'project-a');
});

describe('beadsStore byLocation slices (T4)', () => {
  it('loads the graph into the addressed project slice (reads addressed by id)', async () => {
    mockDetectBeads.mockResolvedValue(true);
    mockGetTaskGraph.mockResolvedValue(GRAPH_A);

    await useBeadsStore.getState().load(KA);

    const slice = useBeadsStore.getState().byLocation[KA]!;
    expect(slice.graph).toEqual(GRAPH_A);
    expect(slice.error).toBeNull();
    expect(mockDetectBeads).toHaveBeenCalledWith('project-a', undefined);
    expect(mockGetTaskGraph).toHaveBeenCalledWith('project-a', undefined);
  });

  it('isolates graphs per project (no cross-project bleed)', async () => {
    mockDetectBeads.mockResolvedValue(true);
    mockGetTaskGraph.mockResolvedValueOnce(GRAPH_A).mockResolvedValueOnce(GRAPH_B);

    await useBeadsStore.getState().load(KA);
    await useBeadsStore.getState().load(KB);

    expect(useBeadsStore.getState().byLocation[KA]!.graph).toEqual(GRAPH_A);
    expect(useBeadsStore.getState().byLocation[KB]!.graph).toEqual(GRAPH_B);
  });

  it('drops a stale resolution when the slice was evicted mid-load', async () => {
    mockDetectBeads.mockResolvedValue(true);
    let resolveGraph!: (v: BeadsTaskGraph) => void;
    mockGetTaskGraph.mockReturnValue(new Promise<BeadsTaskGraph>((r) => { resolveGraph = r; }));

    const loadPromise = useBeadsStore.getState().load(KA);
    useBeadsStore.getState().evict(KA);
    resolveGraph(GRAPH_A);
    await loadPromise;

    expect(useBeadsStore.getState().byLocation[KA]).toBeUndefined();
  });

  it('sets an error when no graph is held and the read fails', async () => {
    mockDetectBeads.mockRejectedValue(new Error('connect failed'));

    await useBeadsStore.getState().load(KA);

    const slice = useBeadsStore.getState().byLocation[KA]!;
    expect(slice.graph).toBeNull();
    expect(slice.error).toBeTruthy();
  });

  it('writes a failed read to the app log once per distinct reason (the panel offers Show in Logs)', async () => {
    mockLogDiagnostic.mockClear();
    mockDetectBeads.mockRejectedValue(new Error('connect failed'));
    await useBeadsStore.getState().load(KA);
    await useBeadsStore.getState().load(KA);
    expect(mockLogDiagnostic).toHaveBeenCalledTimes(1);
    expect(mockLogDiagnostic).toHaveBeenCalledWith(
      'error',
      'workgraph',
      expect.stringContaining('connect failed'),
      expect.objectContaining({ event: 'workgraph.read.failed', scope: { project: 'project-a' } }),
    );
    mockDetectBeads.mockRejectedValue(new Error('another reason'));
    await useBeadsStore.getState().load(KA);
    expect(mockLogDiagnostic).toHaveBeenCalledTimes(2);
  });

  it('keeps last-good graph on transient error for the same project (no flap)', async () => {
    useBeadsStore.setState({
      byLocation: {
        [KA]: { graph: GRAPH_A, loading: false, error: null, selectedId: null, view: 'flat' },
      },
    });
    mockDetectBeads.mockRejectedValue(new Error('transient SQLITE_BUSY'));

    await useBeadsStore.getState().load(KA);

    const slice = useBeadsStore.getState().byLocation[KA]!;
    expect(slice.graph).toEqual(GRAPH_A);
    expect(slice.error).toBeNull();
  });
});

describe('beadsStore per-project selection memory (focus)', () => {
  let storage: Map<string, string>;
  beforeEach(() => {
    storage = new Map<string, string>();
    (globalThis as unknown as { localStorage: unknown }).localStorage = {
      getItem: (k: string) => (storage.has(k) ? storage.get(k)! : null),
      setItem: (k: string, v: string) => void storage.set(k, String(v)),
      removeItem: (k: string) => void storage.delete(k),
      clear: () => storage.clear(),
    };
  });
  afterEach(() => {
    delete (globalThis as unknown as { localStorage?: unknown }).localStorage;
  });

  it('does not bleed the selected task across projects', async () => {
    mockDetectBeads.mockResolvedValue(true);
    mockGetTaskGraph.mockResolvedValueOnce(GRAPH_A);
    await useBeadsStore.getState().load(KA);
    useBeadsStore.getState().select(KA, 'a1');
    expect(useBeadsStore.getState().byLocation[KA]!.selectedId).toBe('a1');

    mockGetTaskGraph.mockResolvedValueOnce(GRAPH_B);
    await useBeadsStore.getState().load(KB);
    expect(useBeadsStore.getState().byLocation[KB]!.selectedId).toBeNull();
  });

  it('restores the per-project selection on reload when still present', async () => {
    mockDetectBeads.mockResolvedValue(true);
    mockGetTaskGraph.mockResolvedValueOnce(GRAPH_A);
    await useBeadsStore.getState().load(KA);
    useBeadsStore.getState().select(KA, 'a1');

    // Drop the in-memory slice; a fresh load restores selection from focus.
    useBeadsStore.getState().evict(KA);
    mockGetTaskGraph.mockResolvedValueOnce(GRAPH_A);
    await useBeadsStore.getState().load(KA);
    expect(useBeadsStore.getState().byLocation[KA]!.selectedId).toBe('a1');
  });

  it('drops a saved selection that no longer exists in the freshly loaded graph', async () => {
    mockDetectBeads.mockResolvedValue(true);
    mockGetTaskGraph.mockResolvedValueOnce(GRAPH_A);
    await useBeadsStore.getState().load(KA);
    useBeadsStore.getState().select(KA, 'a1');

    mockGetTaskGraph.mockResolvedValueOnce(GRAPH_B);
    await useBeadsStore.getState().load(KA);
    expect(useBeadsStore.getState().byLocation[KA]!.selectedId).toBeNull();
  });

  it('persists + restores the focus anchor per project, dropping a stale one (FA-5)', async () => {
    mockDetectBeads.mockResolvedValue(true);
    mockGetTaskGraph.mockResolvedValueOnce(GRAPH_A);
    await useBeadsStore.getState().load(KA);
    useBeadsStore.getState().setFocus(KA, 'a1');
    expect(useBeadsStore.getState().byLocation[KA]!.focusId).toBe('a1');

    // Drop the in-memory slice; a fresh load restores focus from persistence.
    useBeadsStore.getState().evict(KA);
    mockGetTaskGraph.mockResolvedValueOnce(GRAPH_A);
    await useBeadsStore.getState().load(KA);
    expect(useBeadsStore.getState().byLocation[KA]!.focusId).toBe('a1');

    // A graph that no longer contains the focused id clears focus.
    mockGetTaskGraph.mockResolvedValueOnce(GRAPH_B);
    await useBeadsStore.getState().load(KA);
    expect(useBeadsStore.getState().byLocation[KA]!.focusId).toBeNull();
  });
});

describe('beadsStore side-by-side focus set (columns)', () => {
  let storage: Map<string, string>;
  beforeEach(() => {
    storage = new Map<string, string>();
    (globalThis as unknown as { localStorage: unknown }).localStorage = {
      getItem: (k: string) => (storage.has(k) ? storage.get(k)! : null),
      setItem: (k: string, v: string) => void storage.set(k, String(v)),
      removeItem: (k: string) => void storage.delete(k),
      clear: () => storage.clear(),
    };
  });
  afterEach(() => {
    delete (globalThis as unknown as { localStorage?: unknown }).localStorage;
  });

  // A graph with two epics + a task, so reconcile (epic-only) is observable.
  const GRAPH_EPICS: BeadsTaskGraph = {
    ...GRAPH_A,
    issues: [
      { ...GRAPH_A.issues[0]!, id: 'e1', issueType: 'epic' },
      { ...GRAPH_A.issues[0]!, id: 'e2', issueType: 'epic' },
      { ...GRAPH_A.issues[0]!, id: 'a1', issueType: 'task' },
    ],
  };

  it('pin/unpin/clear with idempotent, order-preserving set semantics', () => {
    const s = useBeadsStore.getState();
    s.pinEpic(KA, 'e1');
    s.pinEpic(KA, 'e2');
    s.pinEpic(KA, 'e1'); // idempotent
    expect(useBeadsStore.getState().byLocation[KA]!.focusEpicIds).toEqual(['e1', 'e2']);
    s.unpinEpic(KA, 'e1');
    expect(useBeadsStore.getState().byLocation[KA]!.focusEpicIds).toEqual(['e2']);
    s.clearFocusSet(KA);
    expect(useBeadsStore.getState().byLocation[KA]!.focusEpicIds).toEqual([]);
  });

  it('persists the set and restores it on reload, dropping missing / non-epic ids', async () => {
    mockDetectBeads.mockResolvedValue(true);
    mockGetTaskGraph.mockResolvedValueOnce(GRAPH_EPICS);
    await useBeadsStore.getState().load(KA);
    useBeadsStore.getState().pinEpic(KA, 'e1');
    useBeadsStore.getState().pinEpic(KA, 'e2');

    // Reload from persistence (drop the in-memory slice first).
    useBeadsStore.getState().evict(KA);
    mockGetTaskGraph.mockResolvedValueOnce(GRAPH_EPICS);
    await useBeadsStore.getState().load(KA);
    expect(useBeadsStore.getState().byLocation[KA]!.focusEpicIds).toEqual(['e1', 'e2']);

    // A graph where e2 is gone and (hypothetically) a1 is not an epic → only e1 kept.
    const GRAPH_ONE_EPIC: BeadsTaskGraph = {
      ...GRAPH_A,
      issues: [
        { ...GRAPH_A.issues[0]!, id: 'e1', issueType: 'epic' },
        { ...GRAPH_A.issues[0]!, id: 'a1', issueType: 'task' },
      ],
    };
    mockGetTaskGraph.mockResolvedValueOnce(GRAPH_ONE_EPIC);
    await useBeadsStore.getState().load(KA);
    expect(useBeadsStore.getState().byLocation[KA]!.focusEpicIds).toEqual(['e1']);
  });

  it('persists + restores the columns view value', () => {
    useBeadsStore.getState().setView(KA, 'columns');
    expect(useBeadsStore.getState().byLocation[KA]!.view).toBe('columns');
    useBeadsStore.getState().evict(KA);
    // A fresh slice (emptySlice) reads the persisted view from storage.
    useBeadsStore.getState().clearForDisconnect(KA);
    expect(useBeadsStore.getState().byLocation[KA]!.view).toBe('columns');
  });
});

describe('beadsStore clearForDisconnect / evict (D3/FR4/FR7)', () => {
  it('clearForDisconnect() resets the slice but keeps the key', () => {
    useBeadsStore.setState({
      byLocation: {
        [KA]: { graph: GRAPH_A, loading: false, error: null, selectedId: 'a1', view: 'flat' },
      },
    });
    useBeadsStore.getState().clearForDisconnect(KA);
    const slice = useBeadsStore.getState().byLocation[KA]!;
    expect(slice.graph).toBeNull();
    expect(slice.loading).toBe(false);
    expect(slice.error).toBeNull();
  });

  it('evict() deletes the slice key entirely', () => {
    useBeadsStore.setState({
      byLocation: {
        [KA]: { graph: GRAPH_A, loading: false, error: null, selectedId: null, view: 'flat' },
      },
    });
    useBeadsStore.getState().evict(KA);
    expect(useBeadsStore.getState().byLocation[KA]).toBeUndefined();
  });
});

describe('beadsStore write actions (FA-6b)', () => {
  it('beadsClose calls the provider then reloads the graph, returning null on success', async () => {
    mockBeadsClose.mockResolvedValueOnce(undefined);
    mockDetectBeads.mockResolvedValue(true);
    mockGetTaskGraph.mockResolvedValueOnce(GRAPH_A);
    const err = await useBeadsStore.getState().beadsClose(KA, 'a1', 'done');
    expect(err).toBeNull();
    expect(mockBeadsClose).toHaveBeenCalledWith('a1', 'done', 'project-a', undefined);
    expect(mockGetTaskGraph).toHaveBeenCalled(); // reloaded
    expect(useBeadsStore.getState().byLocation[KA]!.graph).toEqual(GRAPH_A);
  });

  it('returns br’s message (stripped of IPC noise) and does NOT reload on failure', async () => {
    mockBeadsReopen.mockRejectedValueOnce(
      new Error("Error invoking remote method 'provider:beads-reopen': Error: no such issue"),
    );
    const err = await useBeadsStore.getState().beadsReopen(KA, 'nope');
    expect(err).toBe('no such issue');
    expect(mockGetTaskGraph).not.toHaveBeenCalled();
  });

  it('beadsComment does not reload the graph (comments are not graph shape)', async () => {
    mockBeadsComment.mockResolvedValueOnce(undefined);
    const err = await useBeadsStore.getState().beadsComment(KA, 'a1', 'hello');
    expect(err).toBeNull();
    expect(mockBeadsComment).toHaveBeenCalledWith('a1', 'hello', 'project-a', undefined);
    expect(mockGetTaskGraph).not.toHaveBeenCalled();
  });

  it('beadsCreate reloads on success', async () => {
    mockBeadsCreate.mockResolvedValueOnce('new-id');
    mockDetectBeads.mockResolvedValue(true);
    mockGetTaskGraph.mockResolvedValueOnce(GRAPH_A);
    const err = await useBeadsStore.getState().beadsCreate(KA, { title: 'T', parent: 'a1', priority: 2 });
    expect(err).toBeNull();
    expect(mockBeadsCreate).toHaveBeenCalledWith({ title: 'T', parent: 'a1', priority: 2 }, 'project-a', undefined);
    expect(mockGetTaskGraph).toHaveBeenCalled();
  });

  it('beadsListComments returns {comments,error}; error captured on failure', async () => {
    mockBeadsListComments.mockResolvedValueOnce([
      { id: 1, issueId: 'a1', author: 'me', text: 'hi', createdAt: '2026-01-01T00:00:00Z' },
    ]);
    const ok = await useBeadsStore.getState().beadsListComments(KA, 'a1');
    expect(ok.error).toBeNull();
    expect(ok.comments).toHaveLength(1);

    mockBeadsListComments.mockRejectedValueOnce(new Error('Error: db locked'));
    const bad = await useBeadsStore.getState().beadsListComments(KA, 'a1');
    expect(bad.comments).toEqual([]);
    expect(bad.error).toBe('db locked');
  });
});

describe('beadsStore follows the selected directory', () => {
  const GRAPH_B: BeadsTaskGraph = { ...GRAPH_A, issues: [{ ...GRAPH_A.issues[0]!, id: 'b1', title: 'Task B' }] };
  const wtRecord = (path: string) => ({ path, branch: 'main', head: 'abc', locked: false, prunable: false, detached: false });
  /** `/repo` is the default selection (the first worktree); any other directory one the user chose (`chosen`, as
   *  `setWorktree` records it). */
  const select = (active: string | null): void =>
    useWorktreeStore.setState({
      byLocation: {
        [KA]: { worktrees: [wtRecord('/repo')], activeWorktree: active, chosen: active !== null && active !== '/repo', loading: false },
      },
    });

  beforeEach(() => {
    vi.clearAllMocks();
    useBeadsStore.setState({ byLocation: {} });
    useWorktreeStore.setState({ byLocation: {} });
  });

  it('reads the project root when the primary worktree (or nothing) is selected', async () => {
    select('/repo');
    mockDetectBeads.mockResolvedValue(true);
    mockGetTaskGraph.mockResolvedValue(GRAPH_A);
    await useBeadsStore.getState().load(KA);
    expect(mockDetectBeads).toHaveBeenCalledWith('project-a', undefined);
    expect(mockGetTaskGraph).toHaveBeenCalledWith('project-a', undefined);
    expect(useBeadsStore.getState().byLocation[KA]!.base).toBeNull();
  });

  it('reads another directory when it is selected, and passes it to writes and comment reads too', async () => {
    select('/elsewhere/agent');
    mockDetectBeads.mockResolvedValue(true);
    mockGetTaskGraph.mockResolvedValue(GRAPH_B);
    mockBeadsClose.mockResolvedValue(undefined);
    mockBeadsListComments.mockResolvedValue([]);
    await useBeadsStore.getState().load(KA);
    expect(mockGetTaskGraph).toHaveBeenLastCalledWith('project-a', '/elsewhere/agent');
    expect(useBeadsStore.getState().byLocation[KA]!.base).toBe('/elsewhere/agent');

    await useBeadsStore.getState().beadsClose(KA, 'b1', 'done');
    expect(mockBeadsClose).toHaveBeenCalledWith('b1', 'done', 'project-a', '/elsewhere/agent');
    await useBeadsStore.getState().beadsListComments(KA, 'b1');
    expect(mockBeadsListComments).toHaveBeenCalledWith('b1', 'project-a', '/elsewhere/agent');
  });

  it('drops the graph of the previous directory at once when the selection moves, never showing it for the new one', async () => {
    select('/repo');
    mockDetectBeads.mockResolvedValue(true);
    mockGetTaskGraph.mockResolvedValue(GRAPH_A);
    await useBeadsStore.getState().load(KA);
    expect(useBeadsStore.getState().byLocation[KA]!.graph).toEqual(GRAPH_A);

    select('/elsewhere/agent');
    let release!: (g: BeadsTaskGraph) => void;
    mockGetTaskGraph.mockReturnValue(new Promise<BeadsTaskGraph>((r) => (release = r)));
    const loading = useBeadsStore.getState().load(KA);
    // While the other directory is being read, the root's tasks are not shown.
    expect(useBeadsStore.getState().byLocation[KA]!.graph).toBeNull();
    await Promise.resolve();
    release(GRAPH_B);
    await loading;
    expect(useBeadsStore.getState().byLocation[KA]!.graph).toEqual(GRAPH_B);
  });

  it('does not show a directory without beads as the previous directory\'s graph', async () => {
    select('/repo');
    mockDetectBeads.mockResolvedValue(true);
    mockGetTaskGraph.mockResolvedValue(GRAPH_A);
    await useBeadsStore.getState().load(KA);
    select('/elsewhere/agent');
    mockDetectBeads.mockResolvedValue(false);
    await useBeadsStore.getState().load(KA);
    expect(useBeadsStore.getState().byLocation[KA]!.graph).toBeNull();
  });

  it('discards a read that finishes after the selection moved on (the newer load owns the slice)', async () => {
    select('/elsewhere/one');
    mockDetectBeads.mockResolvedValue(true);
    let releaseOld!: (g: BeadsTaskGraph) => void;
    mockGetTaskGraph.mockReturnValueOnce(new Promise<BeadsTaskGraph>((r) => (releaseOld = r)));
    const old = useBeadsStore.getState().load(KA);
    await Promise.resolve();
    await Promise.resolve();
    select('/elsewhere/two');
    mockGetTaskGraph.mockResolvedValueOnce(GRAPH_B);
    await useBeadsStore.getState().load(KA);
    releaseOld(GRAPH_A);
    await old;
    const slice = useBeadsStore.getState().byLocation[KA]!;
    expect(slice.base).toBe('/elsewhere/two');
    expect(slice.graph).toEqual(GRAPH_B);
  });
});
