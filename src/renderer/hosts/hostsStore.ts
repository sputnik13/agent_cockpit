import { create } from 'zustand';
import type { HostActionResult, HostAddress, HostEditPreview, HostEditResult, HostInfo } from '@shared/hosts';

/**
 * Renderer mirror of main's host list (docs/ARCHITECTURE.md "Hosts (first-class, derived from projects)"). Hosts are derived from
 * the projects in main; the list is re-read when a host's state or name changes (`evt:hosts-changed`) and when the
 * projects change (`evt:projects-changed`). A slow answer never overwrites a newer one. The Hosts dialog's open
 * state lives here too, so the top bar, the status bar chip and the shortcut open the same dialog.
 */
export type HostsLoad = 'idle' | 'loading' | 'ready' | 'error';

interface HostsState {
  hosts: HostInfo[];
  load: HostsLoad;
  error: string | null;
  dialogOpen: boolean;
  setDialogOpen: (open: boolean) => void;
  refresh: () => Promise<void>;
  connect: (hostId: string) => Promise<HostActionResult>;
  disconnect: (hostId: string) => Promise<HostActionResult>;
  rename: (hostId: string, name: string) => Promise<HostInfo>;
  /** Add a remote host without a project (nothing connects). */
  add: (name: string | null, address: HostAddress) => Promise<HostInfo>;
  /** What editing a host's address would do (main decides; the token confirms exactly this preview). */
  previewEdit: (hostId: string, address: Pick<HostAddress, 'user' | 'host' | 'port'>) => Promise<HostEditPreview>;
  /** Apply a previewed address edit. */
  edit: (
    hostId: string,
    address: Pick<HostAddress, 'user' | 'host' | 'port'>,
    confirm: string,
  ) => Promise<HostEditResult>;
  /** Remove a host added by mistake; `address` is the one the user confirmed. */
  remove: (hostId: string, address: string) => Promise<void>;
}

let seq = 0;

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export const useHostsStore = create<HostsState>((set, get) => ({
  hosts: [],
  load: 'idle',
  error: null,
  dialogOpen: false,
  setDialogOpen: (open) => set({ dialogOpen: open }),

  refresh: async () => {
    // A window without the hosts bridge (a partial test bridge) has nothing to read.
    if (typeof window.api?.hosts?.list !== 'function') return;
    const mine = ++seq;
    // A re-read keeps the list on screen; only the first read shows loading.
    if (get().load !== 'ready') set({ load: 'loading' });
    try {
      const hosts = await window.api.hosts.list();
      if (mine === seq) set({ hosts, load: 'ready', error: null });
    } catch (err) {
      if (mine === seq) set({ load: 'error', error: message(err) });
    }
  },

  connect: async (hostId) => {
    const result = await window.api.hosts.connect(hostId);
    void get().refresh();
    return result;
  },

  disconnect: async (hostId) => {
    const result = await window.api.hosts.disconnect(hostId);
    void get().refresh();
    return result;
  },

  rename: async (hostId, name) => {
    const host = await window.api.hosts.rename(hostId, name);
    await get().refresh();
    return host;
  },

  add: async (name, address) => {
    const host = await window.api.hosts.add(name, address);
    await get().refresh();
    return host;
  },

  previewEdit: (hostId, address) => window.api.hosts.previewEdit(hostId, address),

  edit: async (hostId, address, confirm) => {
    // A refused edit can still have disconnected the host's projects: re-read either way.
    try {
      return await window.api.hosts.edit(hostId, address, confirm);
    } finally {
      await get().refresh();
    }
  },

  remove: async (hostId, address) => {
    // A refusal (the host is in use or changed) also re-reads, so the row shows why.
    try {
      await window.api.hosts.remove(hostId, address);
    } finally {
      await get().refresh();
    }
  },
}));

/** The host a project runs on, once the list is known. */
export const selectHostOfProject =
  (projectId: string | null) =>
  (s: { hosts: HostInfo[] }): HostInfo | undefined =>
    projectId === null ? undefined : s.hosts.find((h) => h.projectIds.includes(projectId));

/** Keep the host list current; returns the unsubscribe. */
export function initHostsSync(): () => void {
  const refresh = (): void => void useHostsStore.getState().refresh();
  const events = window.api?.events;
  const offHosts = typeof events?.onHostsChanged === 'function' ? events.onHostsChanged(refresh) : () => {};
  const offProjects = typeof events?.onProjectsChanged === 'function' ? events.onProjectsChanged(refresh) : () => {};
  refresh();
  return () => {
    offHosts();
    offProjects();
  };
}
