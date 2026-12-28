/**
 * A project's folder, chosen with the shared Host and Folder controls (docs/design/ui-host-project-model.md
 * "Project tabs and switching", "A new project"):
 *
 * - **New project**: a name and a folder in one step. The folder becomes the project folder (where a new tab opens
 *   when nothing else decides) and the project's first tab, a terminal, opens there.
 * - **A project with no tab yet** (`project`): only the folder is asked; its first tab opens there.
 *
 * Main decides and does everything. The dialog asks for the project by name (`projects:create`) and then for its
 * first terminal (`windows:create {projectId, hostId, kind: 'terminal', directory}`): main places the project at
 * that host and folder from its own record of the host (the renderer names a host id, never an address), connects
 * the host, checks the folder and creates the terminal. A first tab main refuses leaves the project with a name
 * only: the dialog stays open with main's sentence, a retry asks for the tab again in the SAME project (never a
 * second one), and closing the dialog removes the project it created, so cancelling leaves nothing behind.
 *
 * The folder is checked before Create is enabled. A project that does not exist yet cannot be named in main's
 * folder check, so the control asks the host-addressed listing instead (`useFolderCheck` with no project); a host
 * that cannot be asked now (not connected) defers to the create, which connects it.
 */
import { useEffect, useRef, useState } from 'react';
import { LOCAL_HOST_ID, LOCAL_HOST_NAME } from '@shared/hosts';
import type { ProjectInfo } from '@shared/ipc/channels';
import type { ProjectDeleteResult, ProjectRenameResult } from '@shared/windows';
import { agentCockpit, useProjectsStore } from '../providerClient';
import { ipcErrorText } from '../providerClient/ipcError';
import { Button, Dialog, Field, showToast } from '../ui';
import { addressFieldClass } from '../hosts/AddressFields';
import { useHostsStore } from '../hosts/hostsStore';
import {
  HostFolderControl,
  folderUsable,
  useFolderCheck,
  type HostChoice,
  type HostFolder,
} from '../folders/HostFolderControl';
import { folderName, trimFolder } from '../folders/folderPath';
import { useNameOnlyProjectsStore } from '../windows/projectsAsNames';

/** A project named after `base`, told apart from the listed ones with a counter: `name (2)`, `name (3)`, … */
export function uniqueProjectLabel(base: string, existing: readonly { label: string }[]): string {
  const labels = new Set(existing.map((p) => p.label));
  if (!labels.has(base)) return base;
  let n = 2;
  while (labels.has(`${base} (${n})`)) n++;
  return `${base} (${n})`;
}

interface WindowsBridge {
  renameProject?: (projectId: string, label: string) => Promise<ProjectRenameResult>;
  deleteProject?: (projectId: string, disposition: { kind: 'keep' }) => Promise<ProjectDeleteResult>;
}

const windowsBridge = (): WindowsBridge => agentCockpit.windows as WindowsBridge;

export interface ProjectFolderDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** A project that has a name and no tab yet: only its folder is asked. Absent: a new project. */
  project?: { id: string; label: string } | null;
  /** Main placed the project and created its first tab: the project is shown now (a dialog behind can close). */
  onPlaced?: (projectId: string) => void;
}

const START: HostFolder = { hostId: LOCAL_HOST_ID, path: '' };

export function ProjectFolderDialog({ open, onOpenChange, project = null, onPlaced }: ProjectFolderDialogProps): JSX.Element {
  const listedHosts = useHostsStore((s) => s.hosts);
  const projects = useProjectsStore((s) => s.projects);
  const [name, setName] = useState('');
  const [value, setValue] = useState<HostFolder>(START);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** ↵ pressed while the folder was still being checked: the create runs once the check allows it. */
  const [queued, setQueued] = useState(false);
  /** The project this opening created, whose first tab main then refused: a retry uses it, a close removes it. */
  const created = useRef<{ id: string; label: string } | null>(null);
  /** This opening ended with the project placed. */
  const done = useRef(false);
  const nameRef = useRef<HTMLInputElement | null>(null);
  const fieldRef = useRef<HTMLInputElement | null>(null);
  const listOpenRef = useRef(false);
  useEffect(() => {
    if (!open) return;
    setName('');
    setValue(START);
    setError(null);
    setBusy(false);
    setQueued(false);
    created.current = null;
    done.current = false;
  }, [open]);

  // This computer is always a choice; a listed host is one whatever its state (the create connects it).
  const hosts: HostChoice[] = listedHosts.map((h) => ({ hostId: h.hostId, name: h.name, state: h.state }));
  if (!hosts.some((h) => h.hostId === LOCAL_HOST_ID)) hosts.unshift({ hostId: LOCAL_HOST_ID, name: LOCAL_HOST_NAME, state: 'connected' });
  const hostName = hosts.find((h) => h.hostId === value.hostId)?.name ?? 'the host';

  const check = useFolderCheck(open, null, value);
  const usable = folderUsable(check);
  const typed = value.path.trim() !== '';
  const fromFolder = typed ? folderName(trimFolder(value.path)) : '';

  /** Remove the project this opening created and could not place. Its name is told when it could not be removed. */
  const discard = (): void => {
    const left = created.current;
    created.current = null;
    if (!left) return;
    const remove = windowsBridge().deleteProject;
    const kept = (): void => {
      void useNameOnlyProjectsStore.getState().refresh();
      showToast({
        tone: 'error',
        message: `“${left.label}” was kept with a name and no tab.`,
        detail: 'It is listed in Manage projects under “No windows yet”: choose its folder there, or delete it.',
      });
    };
    if (typeof remove !== 'function') return kept();
    void remove(left.id, { kind: 'keep' }).then(
      (r) => (r.ok ? void useNameOnlyProjectsStore.getState().refresh() : kept()),
      () => kept(),
    );
  };

  const close = (next: boolean): void => {
    if (busy && !next) return;
    if (!next && !done.current) discard();
    onOpenChange(next);
  };

  /** The project the first tab is asked for: the one given, the one a refused attempt left, or a new one. */
  const projectFor = async (label: string): Promise<{ id: string } | string> => {
    if (project) return { id: project.id };
    const left = created.current;
    if (left) {
      if (left.label === label) return left;
      const rename = windowsBridge().renameProject;
      const renamed = typeof rename === 'function' ? await rename(left.id, label) : null;
      if (renamed && !renamed.ok) return renamed.message;
      created.current = { id: left.id, label };
      return created.current;
    }
    const result = await useNameOnlyProjectsStore.getState().create(label);
    if (!result.ok) return result.message;
    created.current = { id: result.project.id, label: result.project.label };
    return created.current;
  };

  const submit = async (): Promise<string | null> => {
    const directory = trimFolder(value.path);
    const label = project ? project.label : name.trim() || uniqueProjectLabel(fromFolder || 'project', projects);
    const target = await projectFor(label);
    if (typeof target === 'string') return target;
    const result = await agentCockpit.windows.create({ projectId: target.id, hostId: value.hostId, kind: 'terminal', directory });
    if (!result.ok) return result.message;
    // Main placed the project and created its first terminal: the project is listed now and shows that tab.
    done.current = true;
    created.current = null;
    await useProjectsStore.getState().refresh();
    void useNameOnlyProjectsStore.getState().refresh();
    if (useProjectsStore.getState().activeId !== target.id) void useProjectsStore.getState().navigate(target.id).catch(() => {});
    onPlaced?.(target.id);
    return null;
  };

  const create = (): void => {
    if (busy) return;
    if (!typed) {
      setError('Choose a folder for the project.');
      fieldRef.current?.focus();
      return;
    }
    if (check?.state === 'checking') {
      setQueued(true);
      return;
    }
    if (!usable) return;
    setQueued(false);
    setBusy(true);
    setError(null);
    void submit()
      .then((refusal) => {
        if (refusal) setError(refusal);
        else onOpenChange(false);
      })
      .catch((e: unknown) => setError(ipcErrorText(e)))
      .finally(() => setBusy(false));
  };
  const createRef = useRef(create);
  createRef.current = create;
  useEffect(() => {
    if (!queued || check?.state === 'checking') return;
    setQueued(false);
    if (usable) createRef.current();
  }, [queued, check?.state, usable]);

  const onNameKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
    e.preventDefault();
    // ↵ in the name goes on to the folder until one is typed; then it is the dialog's ↵.
    if (typed) create();
    else fieldRef.current?.focus();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={close}
      title={project ? `Choose a folder for “${project.label}”` : 'New project'}
      description={
        project
          ? 'The project folder: a host and a folder on it. The project’s first tab, a terminal, opens there.'
          : 'A project is a named group of tabs. Its project folder, a host and a folder on it, is where a new tab opens when nothing else decides; the first tab, a terminal, opens there.'
      }
      onOpenAutoFocus={(e) => {
        e.preventDefault();
        (project ? fieldRef : nameRef).current?.focus();
      }}
      onEscapeKeyDown={(e) => {
        // The folder field's open list takes Esc first.
        if (listOpenRef.current) e.preventDefault();
      }}
      footer={
        <>
          <Button onClick={() => close(false)} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={create}
            disabled={busy || (typed && !usable && check?.state !== 'checking')}
            title={typed && check?.state === 'refused' ? check.message : undefined}
          >
            {busy ? `Opening on ${hostName}…` : project ? 'Open first tab' : 'Create project'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-[12px]" data-project-folder-dialog>
        {project ? null : (
          <Field label="Name" hint="optional" help="Leave empty to name the project after its folder. You can rename it later.">
            {(control) => (
              <input
                {...control}
                ref={nameRef}
                className={addressFieldClass}
                placeholder={fromFolder || 'project'}
                autoComplete="off"
                maxLength={200}
                value={name}
                disabled={busy}
                onChange={(e) => {
                  setName(e.target.value);
                  setError(null);
                }}
                onKeyDown={onNameKeyDown}
              />
            )}
          </Field>
        )}
        <HostFolderControl
          value={value}
          onChange={(next) => {
            setValue(next);
            setQueued(false);
            setError(null);
          }}
          hosts={hosts}
          tabFolder={null}
          projectFolders={[]}
          // An empty field is not an error yet: nothing was typed.
          check={typed ? check : null}
          onSubmit={create}
          listOpenRef={listOpenRef}
          inputRef={fieldRef}
          disabled={busy}
        />
        {error ? (
          <p role="alert" className="text-[12px] text-removed" data-project-folder-error>
            {error}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

/**
 * What changing a project folder does, said by every dialog that changes one (the connection edit of a project on
 * a host over SSH, and {@link EditLocalProjectFolderDialog}): main closes the project's session on every host it
 * uses when the stored connection changed.
 */
export const PROJECT_FOLDER_CHANGE_NOTE =
  'Changing it disconnects this project on every host it uses; what runs in its tabs keeps running on its host. Run and cockpit open follow the new folder.';

/**
 * Change the project folder of a project on this computer: another folder here, chosen with the Folder control
 * (completion, Browse, the check). The host is stated and cannot be chosen: a project's stored connection keeps its
 * kind (main refuses another), so a project on this computer stays on it. Saving is the existing connection edit
 * (`projects.update`): main stores the folder and, because the connection changed, disconnects the project on every
 * host it uses. Save stays off until the folder differs and the check found it.
 */
export function EditLocalProjectFolderDialog({
  project,
  onOpenChange,
}: {
  /** The project on this computer whose folder is edited; null while closed. */
  project: ProjectInfo | null;
  onOpenChange: (open: boolean) => void;
}): JSX.Element {
  const open = project !== null;
  const stored = project?.connection.kind === 'local' ? project.connection.rootPath : '';
  const [value, setValue] = useState<HostFolder>({ hostId: LOCAL_HOST_ID, path: stored });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fieldRef = useRef<HTMLInputElement | null>(null);
  const listOpenRef = useRef(false);
  useEffect(() => {
    if (!open) return;
    setValue({ hostId: LOCAL_HOST_ID, path: stored });
    setError(null);
    setBusy(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only on the open edge
  }, [open, project?.id]);
  const check = useFolderCheck(open, project?.id ?? null, value);
  const next = trimFolder(value.path);
  const changed = next !== trimFolder(stored);
  const ready = changed && check?.state === 'ok';

  const save = (): void => {
    if (!project || busy || !ready) return;
    setBusy(true);
    setError(null);
    void useProjectsStore
      .getState()
      .update(project.id, { connection: { kind: 'local', rootPath: next } })
      .then(() => onOpenChange(false))
      .catch((e: unknown) => setError(ipcErrorText(e)))
      .finally(() => setBusy(false));
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!busy || o) onOpenChange(o);
      }}
      title={`Edit the project folder of ${project?.label ?? ''}`}
      description={`The project folder is where a new tab opens when nothing else decides. ${PROJECT_FOLDER_CHANGE_NOTE}`}
      onOpenAutoFocus={(e) => {
        e.preventDefault();
        fieldRef.current?.focus();
        fieldRef.current?.select();
      }}
      onEscapeKeyDown={(e) => {
        if (listOpenRef.current) e.preventDefault();
      }}
      footer={
        <>
          <Button onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={save} disabled={busy || !ready}>
            {busy ? 'Saving…' : 'Save'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-[12px]" data-edit-project-folder>
        <HostFolderControl
          value={value}
          onChange={(v) => {
            setValue(v);
            setError(null);
          }}
          hosts={[{ hostId: LOCAL_HOST_ID, name: LOCAL_HOST_NAME, state: 'connected' }]}
          tabFolder={null}
          projectFolders={[]}
          check={check}
          onSubmit={save}
          listOpenRef={listOpenRef}
          inputRef={fieldRef}
          disabled={busy}
        />
        {error ? (
          <p role="alert" className="text-[12px] text-removed" data-edit-project-folder-error>
            {error}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}
