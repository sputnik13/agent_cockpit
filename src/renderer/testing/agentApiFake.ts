/**
 * Test-only: importing this module installs a fake `window.api` (the agent surface the pane calls, every method a
 * `vi.fn()`) and a `ResizeObserver` stub. `providerClient` captures `window.api` when it is first imported, so a test
 * file imports `agentPaneHarness` (which imports this first) BEFORE any module that reaches `providerClient`.
 * Import-time installation is the point: it replaces the per-file `vi.hoisted` block.
 */
import { vi } from 'vitest';
import { installResizeObserverStub } from './resizeObserverStub';

const fn = (): ReturnType<typeof vi.fn> => vi.fn();

const agentHandlers = new Set<(e: unknown) => void>();

/** Every agent method any pane test needs; a method a test does not use stays an inert `vi.fn()`. */
export const agentApi = {
  homeDir: fn(),
  provider: { listDir: vi.fn().mockResolvedValue([]), resolvePath: fn() },
  agent: {
    attach: fn(),
    chooseDir: fn(),
    start: fn(),
    list: fn(),
    restart: fn(),
    reload: fn(),
    stop: fn(),
    consentRecord: fn(),
    close: fn(),
    send: fn(),
    shell: fn(),
    rename: fn(),
    compact: fn(),
    goal: fn(),
    interrupt: fn(),
    setModel: fn(),
    setSetting: fn(),
    sendQueuedNow: fn(),
    sendAllQueuedNow: fn(),
    cancelQueued: fn(),
    takeBackQueued: fn(),
    pickImages: fn(),
    searchFiles: fn(),
    mcpAction: fn(),
    availability: fn(),
    installClaudeSdk: fn(),
    earlierHistory: fn(),
    approve: fn(),
    decline: fn(),
    answer: fn(),
    fork: fn(),
    stopSubagent: fn(),
    stopTask: fn(),
    stopBackground: fn(),
    withdrawSendNow: fn(),
    rewind: fn(),
    harnessStatus: fn(),
    snapshot: fn(),
  },
  /** Sent-message history: answers with what `add` recorded, per project (the composer-key tests set it up). */
  promptHistory: {
    list: vi.fn().mockResolvedValue([]),
    add: vi.fn().mockResolvedValue(undefined),
    clear: vi.fn().mockResolvedValue(undefined),
    remember: vi.fn().mockResolvedValue(true),
    setRemember: vi.fn().mockResolvedValue(true),
  },
  /** The message box's key set (main's store.db copy). */
  composer: {
    keySet: vi.fn().mockResolvedValue('readline'),
    setKeySet: vi.fn().mockImplementation((k: string) => Promise.resolve(k)),
  },
  events: {
    onAgent: (h: (e: unknown) => void) => {
      agentHandlers.add(h);
      return () => agentHandlers.delete(h);
    },
  },
  /** Delivers an agent push to every subscribed pane. */
  emitAgent: (e: unknown) => agentHandlers.forEach((h) => h(e)),
};

(globalThis as unknown as { window: Record<string, unknown> }).window.api = agentApi;
installResizeObserverStub();
