/**
 * The folders a project uses, on every host (Manage projects; docs/design/ui-host-project-model.md "Project tabs
 * and switching"): its project folder (the stored connection: where a new tab opens when nothing else decides),
 * then the folder of each of its tabs main remembers, grouped by host.
 *
 * Everything listed is main's memory, read when the list mounts and again when the project's window records change:
 * the agent windows on every host (`windows.list`), the terminal windows on hosts other than the project folder's
 * (`windows.listTerminals`) and the folder each terminal on the project folder's host was started in
 * (`windows.terminalFolders`). None of these reads connects a host. A read that fails leaves the project folder
 * listed and says that the rest could not be read; it never shows another project's folders.
 *
 * Only the project folder can be changed here (`onEdit`); a tab's folder is fixed when the tab is created.
 */
import { useEffect, useMemo, useState } from 'react';
import { LOCAL_HOST_ID, LOCAL_HOST_NAME } from '@shared/hosts';
import type { ProjectInfo } from '@shared/ipc/channels';
import type { AgentWindowInfo, TerminalWindowInfo, WindowsChangedEvent } from '@shared/windows';
import type { TerminalFolders } from '@shared/folders';
import { Button } from '../ui';
import { useHostsStore } from '../hosts/hostsStore';
import { homeOfProject } from '../workspace/navigationStore';
import type { HostFolder } from '../folders/HostFolderControl';

/** One folder a project uses on a host. */
export interface UsedFolder {
  path: string;
  /** The project folder itself. */
  projectFolder: boolean;
  /** Agent tabs main remembers in it. */
  agents: number;
  /** Terminal tabs main remembers in it. */
  terminals: number;
}

export interface HostFolders {
  hostId: string;
  folders: UsedFolder[];
}

type WindowAt = Partial<Pick<AgentWindowInfo, 'hostId' | 'directory'>>;

/**
 * The folders of a project by host: the project folder's host first with the project folder first, then every
 * other host in the order its first tab was recorded; a folder is listed once per host with what runs in it. A
 * record that names no host or folder (an older main) is skipped.
 */
export function foldersOfProject(input: {
  projectFolder: HostFolder | null;
  agentWindows: readonly WindowAt[];
  /** Terminal windows on hosts other than the project folder's. */
  terminalWindows: readonly WindowAt[];
  /** The folder each terminal pane on the project folder's host was started in, by pane key. */
  terminalFolders: TerminalFolders;
}): HostFolders[] {
  const hosts: HostFolders[] = [];
  const at = (hostId: string, path: string): UsedFolder => {
    let host = hosts.find((h) => h.hostId === hostId);
    if (!host) hosts.push((host = { hostId, folders: [] }));
    let folder = host.folders.find((f) => f.path === path);
    if (!folder) host.folders.push((folder = { path, projectFolder: false, agents: 0, terminals: 0 }));
    return folder;
  };
  const own = input.projectFolder;
  if (own && own.path) at(own.hostId, own.path).projectFolder = true;
  const named = (w: WindowAt): w is { hostId: string; directory: string } =>
    typeof w.hostId === 'string' && w.hostId !== '' && typeof w.directory === 'string' && w.directory !== '';
  if (own) for (const path of Object.values(input.terminalFolders)) if (path) at(own.hostId, path).terminals += 1;
  for (const w of input.terminalWindows) if (named(w)) at(w.hostId, w.directory).terminals += 1;
  for (const w of input.agentWindows) if (named(w)) at(w.hostId, w.directory).agents += 1;
  return hosts;
}

const plural = (n: number, one: string): string => `${n} ${n === 1 ? one : `${one}s`}`;

/** What runs in a folder, in words; empty when nothing main remembers does. */
export function folderUseText(folder: Pick<UsedFolder, 'agents' | 'terminals'>): string {
  return [folder.terminals > 0 ? plural(folder.terminals, 'terminal') : '', folder.agents > 0 ? plural(folder.agents, 'agent') : '']
    .filter(Boolean)
    .join(', ');
}

interface WindowsBridge {
  list?: (projectId: string) => Promise<AgentWindowInfo[]>;
  listTerminals?: (projectId: string) => Promise<TerminalWindowInfo[]>;
  terminalFolders?: (projectId: string) => Promise<TerminalFolders>;
  onChanged?: (h: (e: WindowsChangedEvent) => void) => () => void;
}

/** The windows group of the bridge, read on each call (tests swap `window.api`). */
const bridge = (): WindowsBridge => ((window as { api?: { windows?: unknown } }).api?.windows ?? {}) as WindowsBridge;

interface Remembered {
  /** The project these were read for: an answer for another project is never shown. */
  projectId: string;
  agentWindows: readonly WindowAt[];
  terminalWindows: readonly WindowAt[];
  terminalFolders: TerminalFolders;
  /** A read failed: the folders of the project's tabs may be missing. */
  partial: boolean;
}

async function readRemembered(projectId: string): Promise<Remembered> {
  const api = bridge();
  let partial = false;
  const read = async <T,>(call: ((p: string) => Promise<T>) | undefined, none: T): Promise<T> => {
    if (typeof call !== 'function') return none;
    try {
      return (await call(projectId)) ?? none;
    } catch {
      partial = true;
      return none;
    }
  };
  const [agentWindows, terminalWindows, terminalFolders] = await Promise.all([
    read<readonly WindowAt[]>(api.list, []),
    read<readonly WindowAt[]>(api.listTerminals, []),
    read<TerminalFolders>(api.terminalFolders, {}),
  ]);
  return { projectId, agentWindows, terminalWindows, terminalFolders, partial };
}

export function ProjectFolders({
  project,
  onEdit,
}: {
  project: ProjectInfo;
  /** Change the project folder (the existing connection edit). Absent: it cannot be changed here. */
  onEdit?: () => void;
}): JSX.Element {
  const hosts = useHostsStore((s) => s.hosts);
  const [remembered, setRemembered] = useState<Remembered | null>(null);
  const own = useMemo<HostFolder | null>(() => {
    const home = homeOfProject(project);
    return home ? { hostId: home.hostId, path: home.root } : null;
  }, [project]);
  useEffect(() => {
    let live = true;
    const read = (): void => {
      void readRemembered(project.id).then((r) => {
        if (live) setRemembered(r);
      });
    };
    read();
    const onChanged = bridge().onChanged;
    const off = typeof onChanged === 'function' ? onChanged((e) => e.projectId === project.id && read()) : undefined;
    return () => {
      live = false;
      off?.();
    };
  }, [project.id]);
  const mine = remembered?.projectId === project.id ? remembered : null;
  const byHost = foldersOfProject({
    projectFolder: own,
    agentWindows: mine?.agentWindows ?? [],
    terminalWindows: mine?.terminalWindows ?? [],
    terminalFolders: mine?.terminalFolders ?? {},
  });
  const nameOf = (hostId: string): string =>
    hosts.find((h) => h.hostId === hostId)?.name ??
    (hostId === LOCAL_HOST_ID
      ? LOCAL_HOST_NAME
      : // The host list is not read yet: a project's own connection still names its host as typed.
        hostId === own?.hostId && project.connection.kind === 'remote'
        ? project.connection.host
        : 'a host');
  return (
    <div className="flex flex-col gap-[2px] pl-[18px] text-[12px]" data-project-folders={project.id}>
      {byHost.map((host) => (
        <div key={host.hostId} role="group" aria-label={`Folders of ${project.label} on ${nameOf(host.hostId)}`} data-folders-host={host.hostId}>
          <div className="text-dim">{nameOf(host.hostId)}</div>
          <ul className="flex flex-col">
            {host.folders.map((f) => {
              const use = folderUseText(f);
              return (
                <li key={f.path} className="flex min-h-[22px] items-center gap-[6px] pl-[10px]" data-folder={f.path}>
                  <span className="min-w-0 truncate font-mono text-fg" title={f.path}>
                    {f.path}
                  </span>
                  {f.projectFolder ? (
                    <span className="shrink-0 rounded-sm border border-edge px-[4px] text-[11px] text-dim" data-project-folder>
                      project folder
                    </span>
                  ) : null}
                  {use ? <span className="shrink-0 text-dim">{use}</span> : null}
                  {f.projectFolder && onEdit ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="ml-auto shrink-0"
                      aria-label={`Change the project folder of ${project.label}`}
                      onClick={onEdit}
                    >
                      Change…
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ))}
      {mine?.partial ? (
        <p className="text-dim" data-folders-partial>
          The folders of this project’s tabs could not all be read.
        </p>
      ) : null}
    </div>
  );
}
