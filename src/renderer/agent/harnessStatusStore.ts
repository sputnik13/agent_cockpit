/**
 * The harness status config per project (which plan limits, context meter and cost the composer's bar shows), as the project's host has it (read by its helper, validated in main).
 * Loaded when a session pane attaches and when the window regains focus, so an edit to the file shows without a
 * restart and without a watcher. An unreachable host, a missing file or an old helper all leave `config` null.
 */
import { create } from 'zustand';
import type { HarnessStatusConfig } from '@shared/agent/harnessStatus';
import { agentCockpit } from '../providerClient';

interface HarnessStatusState {
  byProject: Record<string, HarnessStatusConfig | null>;
  load: (projectId: string) => Promise<void>;
}

export const useHarnessStatusStore = create<HarnessStatusState>((set, get) => ({
  byProject: {},
  load: async (projectId) => {
    let config: HarnessStatusConfig | null = null;
    try {
      config = (await agentCockpit.agent.harnessStatus(projectId)).config;
    } catch {
      config = null;
    }
    const prev = get().byProject[projectId];
    if (prev !== undefined && JSON.stringify(prev) === JSON.stringify(config)) return;
    set((s) => ({ byProject: { ...s.byProject, [projectId]: config } }));
  },
}));
