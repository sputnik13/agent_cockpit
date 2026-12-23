/**
 * Renderer view of the per-directory agent consent record (owned by the main process:
 * `electron/main/agent/consent.ts`). The store only lists and removes entries for the
 * Settings dialog; whether a directory is consented is always asked of main, which
 * resolves real paths.
 */
import { create } from 'zustand';
import type { AgentConsentEntry } from '@shared/ipc/channels';
import { agentCockpit } from '../providerClient';

interface ConsentState {
  entries: AgentConsentEntry[];
  loaded: boolean;
  error: string | null;
  load: () => Promise<void>;
  remove: (entry: AgentConsentEntry) => Promise<void>;
}

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export const useConsentStore = create<ConsentState>((set) => ({
  entries: [],
  loaded: false,
  error: null,
  load: async () => {
    try {
      set({ entries: await agentCockpit.agent.consentList(), loaded: true, error: null });
    } catch (e) {
      set({ error: msg(e) });
    }
  },
  remove: async (entry) => {
    try {
      set({ entries: await agentCockpit.agent.consentRemove(entry.harness, entry.path), error: null });
    } catch (e) {
      set({ error: msg(e) });
    }
  },
}));
