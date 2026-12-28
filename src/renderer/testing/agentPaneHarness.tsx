/**
 * Test-only: the one setup the agent-pane tests share. Import this FIRST among the app modules (it installs the fake
 * `window.api` before `providerClient` is loaded), then call `setupAgentPaneTest()` at module level and mount with
 * `mountAgentPane(events, options)`.
 */
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach } from 'vitest';
import { cleanup } from '@testing-library/react';
import { agentApi } from './agentApiFake';
import { emptyAgentView, foldAgentEvent, type AgentSnapshot, type AgentView } from '@shared/agent/fold';
import type { AgentEvent } from '@shared/agent/types';
import { useProjectsStore } from '../providerClient';
import { resetAgentStoreForTest } from '../agent/agentStore';
import { AgentPane } from '../agent/AgentPane';
import { useHarnessStatusStore } from '../agent/harnessStatusStore';

export { agentApi };
export const LOCAL = 'p-local';

/** Let queued promise continuations and their React updates settle. */
export const flush = async (): Promise<void> => {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
};

export const localProject = (id: string): unknown => ({ id, label: id, kind: 'local', connection: { kind: 'local', rootPath: '/repo' } });

export interface AgentPaneTestOptions {
  /** The projects the store holds (default: one local project `LOCAL`). */
  projects?: unknown[];
  /** The active project id (default: the first project's id). */
  activeId?: string;
  /** Extra per-file store resets, run after the shared ones. */
  reset?: () => void;
  /** Extra per-file cleanup, run after `cleanup()`. */
  after?: () => void;
  /** What `snapshot()` resolves before a test sets it (default: undefined). */
  snapshot?: unknown;
}

/** Registers the shared `beforeEach`/`afterEach`: reset every fake agent method, the stores and the projects. */
export function setupAgentPaneTest(opts: AgentPaneTestOptions = {}): void {
  beforeEach(() => {
    for (const fn of Object.values(agentApi.agent)) {
      fn.mockReset();
      fn.mockResolvedValue(undefined);
    }
    if (opts.snapshot !== undefined) agentApi.agent.snapshot.mockResolvedValue(opts.snapshot);
    resetAgentStoreForTest();
    useHarnessStatusStore.setState({ byProject: {} });
    opts.reset?.();
    const projects = opts.projects ?? [localProject(LOCAL)];
    useProjectsStore.setState({ projects: projects as never, activeId: opts.activeId ?? (projects[0] as { id: string }).id });
  });
  afterEach(() => {
    cleanup();
    opts.after?.();
  });
}

/** Folds `events` into a view with the given epoch (sequence numbers from 1). */
export function foldEvents(events: AgentEvent[], epoch = 'e'): AgentView {
  let view = emptyAgentView(epoch);
  events.forEach((event, i) => (view = foldAgentEvent(view, { epoch, seq: i + 1, event })));
  return view;
}

export interface MountAgentPaneOptions {
  harness?: string;
  agentId?: string;
  projectId?: string;
  /** Edits the folded view before the snapshot is built. */
  strip?: (view: AgentView) => void;
  /** Fields laid over the snapshot. */
  over?: Partial<AgentSnapshot>;
  /** Extra props for the pane (for example `onClosed`). */
  props?: Record<string, unknown>;
  /** Settles after render (default: `flush`); a file whose own flush also waits a macrotask passes it. */
  flush?: () => Promise<void>;
  /** Wait this long in real time after the flush (the pane's mount-time focus frame). */
  settleMs?: number;
}

/** Folds `events`, makes the fake `snapshot()` answer with them and renders an attached `AgentPane`. */
export async function mountAgentPane(events: AgentEvent[], opts: MountAgentPaneOptions = {}) {
  const { harness = 'claude', agentId = 'ag', projectId = LOCAL } = opts;
  const view = foldEvents(events);
  opts.strip?.(view);
  const snap = { ...view, agentId, cwd: '/repo', harness, link: 'attached', linkDetail: null, ...opts.over } as AgentSnapshot;
  agentApi.agent.snapshot.mockResolvedValue(snap);
  const rendered = render(<AgentPane projectId={projectId} agentId={agentId} active {...opts.props} />);
  await (opts.flush ?? flush)();
  if (opts.settleMs) {
    await act(async () => {
      await new Promise((done) => setTimeout(done, opts.settleMs));
    });
  }
  return rendered;
}
