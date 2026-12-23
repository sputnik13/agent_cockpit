import { create } from 'zustand';
import { useProjectsStore } from '../providerClient';

/**
 * The two ways to add a project, shared by the top bar's Add project menu and the first-run welcome
 * (docs/design/ui-ux-revamp.md, "First run"): choose a local folder, or open the remote project dialog
 * ("Add a host": a host is listed once a project uses it). The remote dialog itself is rendered once,
 * by the top bar; this store only says whether it is open.
 */
interface AddProjectState {
  remoteOpen: boolean;
  setRemoteOpen: (open: boolean) => void;
}

export const useAddProjectStore = create<AddProjectState>((set) => ({
  remoteOpen: false,
  setRemoteOpen: (open) => set({ remoteOpen: open }),
}));

export function basename(p: string): string {
  const parts = p.replace(/\/+$/, '').split('/');
  return parts[parts.length - 1] || p;
}

/** Ask for a folder and add it as a local project, then switch to it. Cancelling the dialog does nothing. */
export async function addLocalProject(): Promise<void> {
  const path = await window.api.projects.openDialog();
  if (!path) return;
  const { add, activate } = useProjectsStore.getState();
  const project = await add({ label: basename(path), connection: { kind: 'local', rootPath: path } });
  await activate(project.id);
}

/** Open the dialog that adds a project on a host over SSH. */
export function openAddRemote(): void {
  useAddProjectStore.getState().setRemoteOpen(true);
}
