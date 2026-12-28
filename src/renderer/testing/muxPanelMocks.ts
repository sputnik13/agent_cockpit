/**
 * Test-only: the `vi.mock('../providerClient', ...)` factory body the mux panel tests share. It must NOT import
 * `providerClient` (directly or through another testing module): the mock is being built while it would load.
 * Use as `vi.mock('../providerClient', async () => (await import('../testing/muxPanelMocks')).providerClientMock({...}))`.
 */
import { vi } from 'vitest';

/** An object answering every method the test did not name with a `vi.fn()` resolving undefined. */
export const lenient = <T extends object>(base: T): T =>
  new Proxy(base, { get: (t, k) => (t as Record<string | symbol, unknown>)[k] ?? vi.fn().mockResolvedValue(undefined) });

export interface ProviderClientMockOptions {
  /** Projects in the store (default: `p1` at `/repo`); each is connected. */
  projects?: Array<{ id: string; rootPath: string }>;
  /** The bridge's terminal methods the test spies on. */
  terminal?: Record<string, unknown>;
  /** The bridge's mux topology methods the test spies on. */
  muxSessions?: Record<string, unknown>;
  /** Wraps each bridge object (default `lenient`). */
  wrap?: (base: Record<string, unknown>) => Record<string, unknown>;
}

export async function providerClientMock(o: ProviderClientMockOptions = {}) {
  const { create } = await import('zustand');
  const projects = (o.projects ?? [{ id: 'p1', rootPath: '/repo' }]).map((p) => ({ id: p.id, connection: { kind: 'local', rootPath: p.rootPath } }));
  const useProjectsStore = create(() => ({ activeId: projects[0]!.id as string | null, projects }));
  const useSessionStore = create(() => ({
    statuses: Object.fromEntries(projects.map((p) => [p.id, { state: 'connected' }])) as Record<string, { state: string }>,
  }));
  const wrap = o.wrap ?? lenient;
  return {
    agentCockpit: {
      terminal: wrap({ list: vi.fn().mockResolvedValue([]), ...o.terminal }),
      muxSessions: wrap({ ...o.muxSessions }),
      events: { onTerminalExit: () => () => {}, onTerminalData: () => () => {} },
      settings: lenient({}),
    },
    useProjectsStore,
    useSessionStore,
    usePresenceStore: useSessionStore,
  };
}

/** jsdom lacks `matchMedia` (xterm.open needs it) and `ResizeObserver`; install both when absent. */
export function installTerminalDomStubs(): void {
  const w = window as unknown as Record<string, unknown>;
  w.matchMedia ??= (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  });
  w.ResizeObserver ??= class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
}
