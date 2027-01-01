// @vitest-environment jsdom
/**
 * Projects as names (step 4; docs/design/ui-host-project-model.md "Project tabs and switching"): Manage
 * projects, New project, Delete with an explicit choice for the windows (no default; HT12: a deleted project's agent
 * sessions are counted and asked about, never left without a way to reach them), Merge, and a window dropped on a
 * project tab.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const api = vi.hoisted(() => {
  const fake = {
    agent: { list: vi.fn(), close: vi.fn() },
    projects: { openDialog: vi.fn(), list: vi.fn(), getActive: vi.fn(), activate: vi.fn(), update: vi.fn() },
    folders: { check: vi.fn(), recent: vi.fn(), list: vi.fn() },
    windows: {
      list: vi.fn(),
      listTerminals: vi.fn(),
      terminalFolders: vi.fn(),
      deleteProject: vi.fn(),
      mergeProjects: vi.fn(),
      createProject: vi.fn(),
      renameProject: vi.fn(),
      create: vi.fn(),
      listNameOnlyProjects: vi.fn(),
      listOrphans: vi.fn(),
      acknowledgeOrphans: vi.fn(),
      forgetOrphan: vi.fn(),
      onChanged: vi.fn(() => () => {}),
    },
    events: {},
  };
  (globalThis as unknown as { window: Record<string, unknown> }).window.api = fake;
  return fake;
});

import type { ProjectInfo } from '@shared/ipc/channels';
import type { MuxTopologySnapshot } from '@shared/providers/types';
import { useProjectsStore, useSessionStore } from '../providerClient';
import { TooltipProvider } from '../ui';
import { useToastStore } from '../ui/Toast';
import { useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { useHarnessStore } from '../agent/harnessStore';
import { useHostsStore } from '../hosts/hostsStore';
import { useNameOnlyProjectsStore, useOrphansStore } from '../windows/projectsAsNames';
import { beginWindowDrag, registerWindowMover, resetWindowDragForTest } from '../windows/windowDrag';
import { resetInboxForTest } from '../agent/inboxStore';
import { installFakeLocalStorage, removeFakeLocalStorage } from '../testing/dockviewHarness';
import { recomputeNavigation } from '../workspace/navigationStore';
import { ManageProjectRow, ProjectTabs } from './ProjectTabs';
import {
  DeleteProjectDialog,
  MergeProjectDialog,
  RenameProjectDialog,
  partialDeleteProgress,
  remainingLabels,
} from './ProjectLifecycleDialogs';
import { registerUnifiedSelect, resetUnifiedSelectForTest } from '../workspace/unifiedTabNav';
import { muxPane, muxSession, muxSnapshot, muxWindow } from '../testing/muxFixtures';

const project = (id: string, label: string, over: Record<string, unknown> = {}): ProjectInfo =>
  ({
    id,
    label,
    kind: 'local',
    connection: { kind: 'local', rootPath: `/${id}` },
    home: { hostId: 'local', root: `/${id}` },
    ...over,
  }) as unknown as ProjectInfo;
const alpha = project('p1', 'alpha');
const beta = project('p2', 'beta');
const far = project('p3', 'far', {
  kind: 'remote',
  connection: { kind: 'remote', host: 'build.example', user: 'alice', port: 22, remotePath: '/srv/far' },
  home: { hostId: 'h9', root: '/srv/far' },
});

const muxWith = (n: number): MuxTopologySnapshot =>
  muxSnapshot({
    sessions: [
      muxSession({
        sessionId: 's',
        windowOrder: [],
        activeWindowId: null,
        windows: Array.from({ length: n }, (_, i) =>
          muxWindow({
            windowId: `w${i}`,
            activePaneId: null,
            panes: [muxPane({ sessionId: 's', paneId: `%${i}`, key: `k${i}` })],
          }),
        ),
      }),
    ],
  });

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await act(async () => Promise.resolve());
};
const toasts = () => useToastStore.getState().toasts;
const asLifecycle = (p: ProjectInfo, nameOnly = false) => ({ id: p.id, label: p.label, nameOnly });

beforeEach(() => {
  installFakeLocalStorage();
  resetInboxForTest();
  resetWindowDragForTest();
  useProjectsStore.setState({ projects: [alpha, beta, far], activeId: 'p1', loaded: true });
  recomputeNavigation();
  useSessionStore.setState({ statuses: {} });
  useMuxTopologyStore.getState().resetAll();
  useMuxTopologyStore.getState().commit('p1', muxWith(1));
  useHarnessStore.setState({ byProject: {} });
  useNameOnlyProjectsStore.setState({ projects: [{ id: 'n1', label: 'release', sortOrder: 9 }], loaded: true, error: null });
  useOrphansStore.setState({ windows: [], notice: false, loaded: true, error: null, dialogOpen: false });
  useToastStore.setState({ toasts: [] });
  useHostsStore.setState({ hosts: [] });
  for (const fn of Object.values(api.windows)) fn.mockReset();
  api.windows.onChanged.mockImplementation(() => () => {});
  api.windows.list.mockResolvedValue([{ id: 'a1' }, { id: 'a2' }]);
  api.windows.listTerminals.mockResolvedValue([]);
  api.windows.terminalFolders.mockResolvedValue({});
  for (const fn of Object.values(api.folders)) fn.mockReset();
  api.folders.list.mockResolvedValue({ ok: true, folders: [], truncated: null });
  api.folders.check.mockResolvedValue({ ok: true, git: null });
  api.folders.recent.mockResolvedValue([]);
  api.projects.update.mockReset();
  api.windows.listNameOnlyProjects.mockResolvedValue([{ id: 'n1', label: 'release', sortOrder: 9 }]);
  api.windows.listOrphans.mockResolvedValue({ windows: [], notice: false });
  api.agent.list.mockReset().mockResolvedValue([]);
  api.projects.list.mockReset().mockResolvedValue([alpha, beta, far]);
  api.projects.getActive.mockReset().mockResolvedValue('p1');
  api.projects.activate.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  removeFakeLocalStorage();
});

describe('a Manage projects row', () => {
  it('looks the same for every project: label and status, no host chip, code, host or user; Delete… and Merge into…', () => {
    render(
      <ul>
        <ManageProjectRow project={alpha} onDelete={vi.fn()} onMerge={vi.fn()} />
        <ManageProjectRow project={far} onDelete={vi.fn()} onMerge={vi.fn()} />
      </ul>,
      { wrapper: TooltipProvider },
    );
    const [localRow, remoteRow] = screen.getAllByRole('listitem');
    for (const row of [localRow!, remoteRow!]) {
      expect(within(row).queryByRole('img', { name: /^host / })).toBeNull();
      expect(row.textContent).not.toMatch(/bui|build|alice/);
    }
    expect(localRow).toHaveTextContent(/^alphaMerge into…Delete…$/);
    // The row has no edit of its own: a project folder is changed in the folder list under it.
    expect(remoteRow).toHaveTextContent(/^farMerge into…Delete…$/);
  });
});

describe('Manage projects', () => {
  const openManage = (): HTMLElement => {
    render(<ProjectTabs />, { wrapper: TooltipProvider });
    fireEvent.click(screen.getByRole('button', { name: 'Manage projects' }));
    return screen.getByRole('dialog', { name: 'Manage projects' });
  };

  it('changes only the selected project’s launch profile and can recover an unavailable override', async () => {
    const launchProfiles = vi.fn().mockResolvedValue({ defaultKey: 'ENGINEERING', profiles: [{ key: 'ENGINEERING', label: 'Engineering' }] });
    const projectLaunchProfile = vi.fn().mockResolvedValue('CONTENT');
    const setProjectLaunchProfile = vi.fn().mockResolvedValue(null);
    Object.assign(api.agent, { launchProfiles, projectLaunchProfile, setProjectLaunchProfile });
    const browser = HTMLElement.prototype;
    browser.scrollIntoView ??= () => {};
    try {
      fireEvent.click(within(openManage()).getByRole('button', { name: 'Launch profile for alpha' }));
      const dialog = within(await screen.findByRole('dialog', { name: 'Project launch profile' }));
      expect(await dialog.findByText('Choose an available profile or use the app default.')).toBeInTheDocument();
      fireEvent.keyDown(dialog.getByRole('combobox'), { key: 'Enter' });
      fireEvent.click(await screen.findByRole('option', { name: 'Use app default (Engineering)' }));
      fireEvent.click(dialog.getByRole('button', { name: 'Save default' }));
      await waitFor(() => expect(setProjectLaunchProfile).toHaveBeenCalledWith('p1', null, 'CONTENT'));
    } finally {
      Reflect.deleteProperty(api.agent, 'launchProfiles');
      Reflect.deleteProperty(api.agent, 'projectLaunchProfile');
      Reflect.deleteProperty(api.agent, 'setProjectLaunchProfile');
    }
  });

  it('lists the projects, then the name-only ones apart; the footer has New project… and the deleted projects’ windows', () => {
    useOrphansStore.setState({ windows: [{ id: 'o1' } as never, { id: 'o2' } as never] });
    const dialog = openManage();
    expect(within(dialog).getByRole('list', { name: 'Projects' }).querySelectorAll('[data-manage-project]')).toHaveLength(3);
    const named = within(dialog).getByRole('list', { name: 'Projects with no windows' });
    expect(within(named).getByRole('listitem')).toHaveTextContent(/^releaseChoose folder…Rename…Delete…$/);
    expect(within(dialog).getByRole('button', { name: 'New project…' })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Windows from deleted projects (2)…' }));
    expect(useOrphansStore.getState().dialogOpen).toBe(true);
  });

  it('is reachable when only name-only projects exist', () => {
    useProjectsStore.setState({ projects: [] });
    render(<ProjectTabs />, { wrapper: TooltipProvider });
    expect(screen.getByRole('button', { name: 'Manage projects' })).toBeEnabled();
  });

  it('Delete… opens the delete dialog for that project', async () => {
    const dialog = openManage();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete beta' }));
    expect(await screen.findByRole('alertdialog', { name: 'Delete “beta”?' })).toBeInTheDocument();
  });
});

describe('Rename a project', () => {
  it('renames a project with main (trimmed), and only its name', async () => {
    api.windows.renameProject.mockResolvedValue({ ok: true, label: 'Web app' });
    const onOpenChange = vi.fn();
    render(<RenameProjectDialog project={{ id: 'p1', label: 'alpha' }} onOpenChange={onOpenChange} />);
    const box = screen.getByRole('textbox', { name: 'Name' });
    expect(box).toHaveValue('alpha');
    fireEvent.change(box, { target: { value: '  Web app ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    await flush();
    expect(api.windows.renameProject).toHaveBeenCalledWith('p1', 'Web app');
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("refuses an empty name before asking main, and shows main's refusal under the field", async () => {
    api.windows.renameProject.mockResolvedValue({ ok: false, reason: 'unknown-project', message: 'That project does not exist.' });
    render(<RenameProjectDialog project={{ id: 'p1', label: 'alpha' }} onOpenChange={vi.fn()} />);
    const box = screen.getByRole('textbox', { name: 'Name' });
    fireEvent.change(box, { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    expect(box).toHaveAccessibleDescription('Enter a name for the project.');
    expect(api.windows.renameProject).not.toHaveBeenCalled();
    fireEvent.change(box, { target: { value: 'beta2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    await flush();
    expect(box).toHaveAccessibleDescription('That project does not exist.');
  });

  it('opens from a double-click (or F2) on a project tab, and from Rename… in Manage projects for every project', async () => {
    render(<ProjectTabs />, { wrapper: TooltipProvider });
    fireEvent.doubleClick(screen.getByRole('tab', { name: /beta/ }));
    expect(await screen.findByRole('dialog', { name: 'Rename “beta”' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.keyDown(screen.getByRole('tab', { name: /alpha/ }), { key: 'F2' });
    expect(await screen.findByRole('dialog', { name: 'Rename “alpha”' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Manage projects' }));
    const dialog = screen.getByRole('dialog', { name: 'Manage projects' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Rename far' }));
    expect(await screen.findByRole('dialog', { name: 'Rename “far”' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Rename release' }));
    expect(await screen.findByRole('dialog', { name: 'Rename “release”' })).toBeInTheDocument();
  });
});

describe('Manage projects: the folders a project uses, and its project folder', () => {
  const field = (dialog: HTMLElement): HTMLInputElement => within(dialog).getByRole('combobox', { name: 'Folder' });
  const checked = (state: string): Promise<void> =>
    waitFor(() => expect(document.querySelector(`[data-folder-check="${state}"]`)).not.toBeNull());
  const openManage = (): HTMLElement => {
    render(<ProjectTabs />, { wrapper: TooltipProvider });
    fireEvent.click(screen.getByRole('button', { name: 'Manage projects' }));
    return screen.getByRole('dialog', { name: 'Manage projects' });
  };

  it('each project lists the folders it uses on every host, its own project folder first; each is read for its own project', async () => {
    api.windows.list.mockImplementation(async (id: string) => (id === 'p1' ? [{ id: 'a1', hostId: 'h9', directory: '/srv/shared' }] : []));
    api.windows.terminalFolders.mockImplementation(async (id: string) => (id === 'p2' ? { k1: '/p2/docs' } : {}));
    useHostsStore.setState({ hosts: [{ hostId: 'h9', name: 'build-box', state: 'connected' }] as never });
    const dialog = openManage();
    const rowOf = (id: string): HTMLElement => dialog.querySelector(`[data-manage-project="${id}"]`) as HTMLElement;
    const folders = (id: string): string[] => [...rowOf(id).querySelectorAll('[data-folder]')].map((f) => f.getAttribute('data-folder')!);
    await waitFor(() => expect(folders('p1')).toEqual(['/p1', '/srv/shared']));
    await waitFor(() => expect(folders('p2')).toEqual(['/p2', '/p2/docs']));
    expect(folders('p3')).toEqual(['/srv/far']);
    for (const id of ['p1', 'p2', 'p3']) {
      expect(rowOf(id).querySelectorAll('[data-project-folder]')).toHaveLength(1);
      expect(api.windows.list).toHaveBeenCalledWith(id);
      expect(api.windows.listTerminals).toHaveBeenCalledWith(id);
      expect(api.windows.terminalFolders).toHaveBeenCalledWith(id);
    }
    // alpha's agent on the host of far's project folder is listed under alpha, on that host.
    expect(within(rowOf('p1')).getByRole('group', { name: 'Folders of alpha on build-box' })).toBeInTheDocument();
    expect(dialog.textContent).not.toMatch(/\bhome\b/i);
  });

  it('Change… on a project folder on a host over SSH is the project edit, prefilled; saving updates that project only and returns to Manage', async () => {
    api.projects.update.mockResolvedValue(far);
    const dialog = openManage();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Change the project folder of far' }));
    const edit = await screen.findByRole('dialog', { name: 'Edit the project folder of far' });
    expect(edit).toHaveTextContent('Changing it disconnects this project on every host it uses; what runs in its tabs keeps running on its host.');
    expect(within(edit).getByRole('textbox', { name: 'Host' })).toHaveValue('build.example');
    expect(within(edit).getByRole('textbox', { name: 'Folder' })).toHaveValue('/srv/far');
    fireEvent.change(within(edit).getByRole('textbox', { name: 'Folder' }), { target: { value: '/srv/far2' } });
    fireEvent.click(within(edit).getByRole('button', { name: 'Save' }));
    await flush();
    expect(api.projects.update).toHaveBeenCalledTimes(1);
    expect(api.projects.update).toHaveBeenCalledWith('p3', {
      connection: expect.objectContaining({ kind: 'remote', host: 'build.example', user: 'alice', port: 22, remotePath: '/srv/far2' }),
      label: 'far',
    });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit the project folder of far' })).toBeNull());
    expect(screen.getByRole('dialog', { name: 'Manage projects' })).toBeInTheDocument();
  });

  it('Change… on a project folder on this computer asks for another folder here and saves it through the same project edit', async () => {
    api.projects.update.mockResolvedValue(alpha);
    const dialog = openManage();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Change the project folder of alpha' }));
    const edit = await screen.findByRole('dialog', { name: 'Edit the project folder of alpha' });
    expect(field(edit)).toHaveValue('/p1');
    fireEvent.change(field(edit), { target: { value: '/p1b' } });
    await checked('ok');
    fireEvent.click(within(edit).getByRole('button', { name: 'Save' }));
    await flush();
    expect(api.projects.update).toHaveBeenCalledWith('p1', { connection: { kind: 'local', rootPath: '/p1b' } });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit the project folder of alpha' })).toBeNull());
    expect(screen.getByRole('dialog', { name: 'Manage projects' })).toBeInTheDocument();
  });

  it('cancelling a change asks main for nothing', async () => {
    const dialog = openManage();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Change the project folder of alpha' }));
    const edit = await screen.findByRole('dialog', { name: 'Edit the project folder of alpha' });
    fireEvent.change(field(edit), { target: { value: '/p1b' } });
    fireEvent.click(within(edit).getByRole('button', { name: 'Cancel' }));
    await flush();
    expect(api.projects.update).not.toHaveBeenCalled();
  });
});

describe('A project with a name and no tab yet: its folder', () => {
  const chooseFolder = async (): Promise<HTMLElement> => {
    render(<ProjectTabs />, { wrapper: TooltipProvider });
    fireEvent.click(screen.getByRole('button', { name: 'Manage projects' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Manage projects' })).getByRole('button', { name: 'Choose a folder for release' }));
    return screen.findByRole('dialog', { name: 'Choose a folder for “release”' });
  };
  const checked = (state: string): Promise<void> =>
    waitFor(() => expect(document.querySelector(`[data-folder-check="${state}"]`)).not.toBeNull());

  it('Choose folder… asks for a host and a folder; main places the project and creates its first terminal there, and the project opens', async () => {
    api.windows.create.mockResolvedValue({ ok: true, kind: 'terminal', hostId: 'local', scopeId: 'n1', directory: '/srv/rel', terminalId: 't1' });
    const located = project('n1', 'release');
    api.projects.list.mockResolvedValue([alpha, beta, far, located]);
    const dialog = await chooseFolder();
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Folder' }), { target: { value: '/srv/rel' } });
    await checked('ok');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open first tab' }));
    await flush();
    expect(api.windows.create).toHaveBeenCalledTimes(1);
    expect(api.windows.create).toHaveBeenCalledWith({ projectId: 'n1', hostId: 'local', kind: 'terminal', directory: '/srv/rel' });
    // The project already existed: none is created, and it is shown.
    expect(api.windows.createProject).not.toHaveBeenCalled();
    await waitFor(() => expect(api.projects.activate).toHaveBeenCalledWith('n1'));
    // The project is on screen now: both dialogs are gone.
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('a refusal stays in the dialog, nothing opens, and cancelling returns to Manage with the project still listed', async () => {
    api.windows.create.mockResolvedValue({ ok: false, reason: 'directory-missing', message: '/nope is not a directory on This computer.' });
    const dialog = await chooseFolder();
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Folder' }), { target: { value: '/nope' } });
    await checked('ok');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open first tab' }));
    await flush();
    expect(within(dialog).getByRole('alert')).toHaveTextContent('/nope is not a directory on This computer.');
    expect(api.projects.activate).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await flush();
    expect(api.windows.deleteProject).not.toHaveBeenCalled();
    expect(within(screen.getByRole('dialog', { name: 'Manage projects' })).getByRole('button', { name: 'Choose a folder for release' })).toBeInTheDocument();
  });
});

describe('The Add project menu', () => {
  const openMenu = async (): Promise<void> => {
    render(<ProjectTabs />, { wrapper: TooltipProvider });
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Add project' }), { button: 0, ctrlKey: false });
    await screen.findByRole('menu');
  };

  it('offers a new project (a name and a folder on any listed host), the one-step shortcut for a folder here, and a host not listed yet', async () => {
    await openMenu();
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual([
      expect.stringMatching(/^New project…/),
      expect.stringMatching(/^New project from folder…/),
      expect.stringMatching(/^Remote \(SSH\)…/),
    ]);
    expect(screen.getByRole('menu').textContent).not.toMatch(/\bhome\b|other host/i);
  });

  it('New project… opens the name and folder dialog; from Manage projects too', async () => {
    await openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: /^New project…/ }));
    const dialog = await screen.findByRole('dialog', { name: 'New project' });
    expect(within(dialog).getByRole('textbox', { name: /Name/ })).toBeInTheDocument();
    expect(within(dialog).getByRole('combobox', { name: 'Folder' })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New project' })).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Manage projects' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Manage projects' })).getByRole('button', { name: 'New project…' }));
    expect(await screen.findByRole('dialog', { name: 'New project' })).toBeInTheDocument();
  });

  it('a project created from Manage projects is shown: both dialogs close; a cancelled one returns to Manage', async () => {
    api.windows.createProject.mockResolvedValue({ ok: true, project: { id: 'n7', label: 'notes', sortOrder: 11 } });
    api.windows.create.mockResolvedValue({ ok: true, kind: 'terminal', hostId: 'local', scopeId: 'n7', directory: '/work/notes', terminalId: 't1' });
    api.windows.deleteProject.mockResolvedValue({ ok: true });
    render(<ProjectTabs />, { wrapper: TooltipProvider });
    const fromManage = async (): Promise<HTMLElement> => {
      fireEvent.click(screen.getByRole('button', { name: 'Manage projects' }));
      fireEvent.click(within(screen.getByRole('dialog', { name: 'Manage projects' })).getByRole('button', { name: 'New project…' }));
      return screen.findByRole('dialog', { name: 'New project' });
    };
    let dialog = await fromManage();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New project' })).toBeNull());
    expect(screen.getByRole('dialog', { name: 'Manage projects' })).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Manage projects' })).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    api.projects.list.mockResolvedValue([alpha, beta, far, project('n7', 'notes')]);
    dialog = await fromManage();
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Folder' }), { target: { value: '/work/notes' } });
    await waitFor(() => expect(document.querySelector('[data-folder-check="ok"]')).not.toBeNull());
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create project' }));
    await waitFor(() => expect(api.projects.activate).toHaveBeenCalledWith('n7'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('New project from folder… is the one-step shortcut: the folder chosen in the system dialog is added on this computer, named after it', async () => {
    api.projects.openDialog.mockResolvedValue('/Users/me/code/notes');
    const add = vi.fn(async () => project('p9', 'notes'));
    (api.projects as unknown as { add: unknown }).add = add;
    await openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: /^New project from folder…/ }));
    await waitFor(() => expect(add).toHaveBeenCalledWith({ label: 'notes', connection: { kind: 'local', rootPath: '/Users/me/code/notes' } }));
    await waitFor(() => expect(api.projects.activate).toHaveBeenCalledWith('p9'));
    // No dialog of ours: one step.
    expect(screen.queryByRole('dialog')).toBeNull();
    delete (api.projects as unknown as { add?: unknown }).add;
  });
});

describe('Delete project', () => {
  const open = async (p = alpha, nameOnly = false): Promise<HTMLElement> => {
    render(<DeleteProjectDialog project={asLifecycle(p, nameOnly)} onOpenChange={vi.fn()} />, { wrapper: TooltipProvider });
    await flush();
    return screen.getByRole('alertdialog', { name: `Delete “${p.label}”?` });
  };

  it('counts the windows, chooses nothing for the user, and the safe choice has the focus (HT12)', async () => {
    const dialog = await open();
    expect(within(dialog).getByText('This project has 2 agent windows and 1 terminal window.')).toBeInTheDocument();
    const radios = within(dialog).getAllByRole('radio');
    expect(radios).toHaveLength(3);
    expect(radios.every((r) => !(r as HTMLInputElement).checked)).toBe(true);
    expect(within(dialog).getByRole('button', { name: 'Delete project' })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: 'Keep project' })).toHaveFocus();
    expect(api.windows.deleteProject).not.toHaveBeenCalled();
  });

  it('close: says that sessions end, then deletes with that choice', async () => {
    api.windows.deleteProject.mockResolvedValue({ ok: true, moved: 0, closed: 3, kept: 0 });
    const dialog = await open();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Close them (ends their sessions)' }));
    expect(dialog.querySelector('[data-delete-consequence]')).toHaveTextContent(/agent sessions end.*cannot be undone/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close windows and delete' }));
    await flush();
    expect(api.windows.deleteProject).toHaveBeenCalledWith('p1', { kind: 'close' });
    expect(toasts().at(-1)).toMatchObject({ message: 'Deleted “alpha”.', detail: '3 windows closed.' });
  });

  it('move: needs a target; a project whose folder is on another host can take the windows too; deletes with the chosen one', async () => {
    api.windows.deleteProject.mockResolvedValue({ ok: true, moved: 3, closed: 0, kept: 0 });
    const dialog = await open();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Move them to another project' }));
    expect(within(dialog).getByRole('button', { name: 'Move windows and delete' })).toBeDisabled();
    expect(within(dialog).getByRole('radio', { name: 'far' })).toBeEnabled();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'release' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move windows and delete' }));
    await flush();
    expect(api.windows.deleteProject).toHaveBeenCalledWith('p1', { kind: 'move', targetProjectId: 'n1' });
    expect(toasts().at(-1)).toMatchObject({ detail: '3 windows moved to release.' });
  });

  it('keep: leaves the windows running, listed as from a deleted project', async () => {
    api.windows.deleteProject.mockResolvedValue({ ok: true, moved: 0, closed: 0, kept: 3 });
    const dialog = await open();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Keep them, without a project' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep windows and delete' }));
    await flush();
    expect(api.windows.deleteProject).toHaveBeenCalledWith('p1', { kind: 'keep' });
    expect(toasts().at(-1)!.detail).toMatch(/3 windows kept/);
  });

  it('windows-remain: the project stays, the dialog stays open and names each window that stayed with its reason', async () => {
    useHarnessStore.setState({ byProject: { p1: { tabs: [{ agentId: 'a2', title: 'Review bot', harness: 'claude', sessionId: null }], active: null, loaded: true } } } as never);
    api.windows.deleteProject.mockResolvedValue({
      ok: false,
      reason: 'windows-remain',
      message: 'Some windows could not move, so the project was not deleted.',
      remaining: [{ windowId: 'a2', reason: 'host-not-connected', message: 'Its host is not connected.' }],
    });
    const onOpenChange = vi.fn();
    render(<DeleteProjectDialog project={asLifecycle(alpha)} onOpenChange={onOpenChange} />, { wrapper: TooltipProvider });
    await flush();
    const dialog = screen.getByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Move them to another project' }));
    fireEvent.click(within(dialog).getByRole('radio', { name: 'beta' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move windows and delete' }));
    await flush();
    const alert = within(dialog).getByRole('alert');
    expect(alert).toHaveTextContent('Some windows could not move, so the project was not deleted.');
    expect(within(alert).getByRole('list', { name: 'Windows that stayed in the project' })).toHaveTextContent('Agent window (Review bot): Its host is not connected.');
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it('windows-remain after some moved: says how many moved before it stopped and how many remain, and reads the lists again', async () => {
    api.windows.deleteProject.mockResolvedValue({
      ok: false,
      reason: 'windows-remain',
      message: '1 window(s) could not be moved; the project was not deleted.',
      remaining: [{ windowId: 'a2', reason: 'first-tab', message: 'It is the first tab.' }],
      moved: 2,
      closed: 0,
    });
    const dialog = await open();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Move them to another project' }));
    fireEvent.click(within(dialog).getByRole('radio', { name: 'release' }));
    api.windows.listNameOnlyProjects.mockClear();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move windows and delete' }));
    await flush();
    expect(dialog.querySelector('[data-delete-progress]')).toHaveTextContent(
      '2 windows were moved before it stopped (they stay where they went); 1 remains in this project.',
    );
    // A name-only target may now be located: the lists are read again.
    expect(api.windows.listNameOnlyProjects).toHaveBeenCalled();
  });

  it.each([
    [{ moved: 1, closed: 2 }, 2, '1 window was moved and 2 closed before it stopped (they stay where they went); 2 remain in this project.'],
    [{ moved: 0, closed: 1 }, 1, '1 window was closed before it stopped (they stay where they went); 1 remains in this project.'],
    [{ moved: 0, closed: 0 }, 1, null],
    [{}, 1, null],
  ] as const)('windows-remain with %o: the progress line is %s', (counts, remain, line) => {
    const result = {
      ok: false as const,
      reason: 'windows-remain' as const,
      message: 'x',
      remaining: Array.from({ length: remain }, (_, i) => ({ windowId: `w${i}`, reason: 'failed' as const, message: 'no' })),
      ...counts,
    };
    expect(partialDeleteProgress(result)).toBe(line);
    expect(partialDeleteProgress({ ok: false, reason: 'failed', message: 'x', moved: 3 })).toBeNull();
  });

  it('close cannot be confirmed while the windows are being counted, or after the count failed (Retry stays)', async () => {
    api.windows.list.mockReturnValueOnce(new Promise(() => {}));
    const dialog = await open();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Close them (ends their sessions)' }));
    const confirm = within(dialog).getByRole('button', { name: 'Close windows and delete' });
    expect(confirm).toBeDisabled();
    expect(confirm).toHaveAccessibleDescription('Closing waits until the windows have been counted.');
    // Keep and move do not wait for the count.
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Keep them, without a project' }));
    expect(within(dialog).getByRole('button', { name: 'Keep windows and delete' })).toBeEnabled();
    cleanup();

    api.windows.list.mockRejectedValueOnce(new Error('main is busy'));
    const failed = await open();
    fireEvent.click(within(failed).getByRole('radio', { name: 'Close them (ends their sessions)' }));
    expect(within(failed).getByRole('button', { name: 'Close windows and delete' })).toBeDisabled();
    expect(failed.querySelector('[data-delete-close-waits]')).toHaveTextContent(/retry the count/);
    fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }));
    await flush();
    // A new count starts the choice over.
    fireEvent.click(within(failed).getByRole('radio', { name: 'Close them (ends their sessions)' }));
    expect(within(failed).getByRole('button', { name: 'Close windows and delete' })).toBeEnabled();
  });

  it('several remaining terminal windows are told apart by position and, when shown, by name', () => {
    resetUnifiedSelectForTest();
    const off = registerUnifiedSelect('p1', {
      select: vi.fn(),
      order: () => ['term:mux:e:w1', 'term:mux:e:w2'],
      activeId: () => null,
      tabs: () => [
        { id: 'term:mux:e:w1', label: 'web', type: 'terminal' },
        { id: 'term:mux:e:w2', label: 'logs', type: 'terminal' },
      ],
    });
    const r = (windowId: string) => ({ windowId, reason: 'failed' as const, message: 'no' });
    expect(remainingLabels('p1', [r('w1'), r('w2'), r('w3')])).toEqual([
      'Terminal window 1 of 3 (web)',
      'Terminal window 2 of 3 (logs)',
      'Terminal window 3 of 3',
    ]);
    expect(remainingLabels('p1', [r('w2')])).toEqual(['Terminal window (logs)']);
    off();
  });

  it('a counting failure says so and can be retried', async () => {
    api.windows.list.mockRejectedValueOnce(new Error('main is busy'));
    const dialog = await open();
    expect(within(dialog).getByRole('alert')).toHaveTextContent('main is busy');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Retry' }));
    await flush();
    expect(within(dialog).getByText(/This project has 2 agent windows/)).toBeInTheDocument();
  });

  it('a name-only project has no windows to choose for: Delete project deletes it', async () => {
    api.windows.deleteProject.mockResolvedValue({ ok: true, moved: 0, closed: 0, kept: 0 });
    render(<DeleteProjectDialog project={{ id: 'n1', label: 'release', nameOnly: true }} onOpenChange={vi.fn()} />, { wrapper: TooltipProvider });
    await flush();
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).queryAllByRole('radio')).toEqual([]);
    expect(within(dialog).getByText('It has no windows yet, so nothing else changes.')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete project' }));
    await flush();
    expect(api.windows.deleteProject).toHaveBeenCalledWith('n1', { kind: 'keep' });
    expect(api.windows.list).not.toHaveBeenCalled();
  });
});

describe('Merge into another project', () => {
  it('names the target in the button, says what happens, and merges', async () => {
    api.windows.mergeProjects.mockResolvedValue({ ok: true, moved: 3, closed: 0, kept: 0 });
    const onOpenChange = vi.fn();
    render(<MergeProjectDialog project={asLifecycle(alpha)} onOpenChange={onOpenChange} />, { wrapper: TooltipProvider });
    await flush();
    const dialog = screen.getByRole('dialog', { name: 'Merge “alpha” into another project' });
    expect(within(dialog).getByRole('button', { name: 'Merge' })).toBeDisabled();
    expect(within(dialog).getByRole('radio', { name: 'far' })).toBeEnabled();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'release' }));
    expect(dialog.querySelector('[data-merge-consequence]')).toHaveTextContent('3 windows move to release, then “alpha” is deleted.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Merge into release' }));
    await flush();
    expect(api.windows.mergeProjects).toHaveBeenCalledWith('p1', 'n1');
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('a merge that stopped part way says how many moved and how many remain', async () => {
    api.windows.mergeProjects.mockResolvedValue({
      ok: false,
      reason: 'windows-remain',
      message: '1 window(s) could not be moved; the project was not deleted.',
      remaining: [{ windowId: 'a2', reason: 'exited', message: 'It has ended.' }],
      moved: 1,
      closed: 0,
    });
    render(<MergeProjectDialog project={asLifecycle(alpha)} onOpenChange={vi.fn()} />, { wrapper: TooltipProvider });
    await flush();
    fireEvent.click(screen.getByRole('radio', { name: 'beta' }));
    api.windows.listNameOnlyProjects.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Merge into beta' }));
    await flush();
    expect(screen.getByRole('alert')).toHaveTextContent('1 window was moved before it stopped (they stay where they went); 1 remains in this project.');
    expect(api.windows.listNameOnlyProjects).toHaveBeenCalled();
  });

  it("keeps the dialog open with main's refusal", async () => {
    api.windows.mergeProjects.mockResolvedValue({ ok: false, reason: 'host-not-connected', message: 'Connect alpha first.' });
    render(<MergeProjectDialog project={asLifecycle(alpha)} onOpenChange={vi.fn()} />, { wrapper: TooltipProvider });
    await flush();
    fireEvent.click(screen.getByRole('radio', { name: 'beta' }));
    fireEvent.click(screen.getByRole('button', { name: 'Merge into beta' }));
    await flush();
    expect(screen.getByRole('alert')).toHaveTextContent('Connect alpha first.');
  });
});

describe('a window dropped on a project tab', () => {
  it('while a window is dragged, the other projects’ tabs take it; a drop hands it to its workspace, never a reorder', async () => {
    const mover = vi.fn();
    registerWindowMover('p1', mover);
    const reorder = vi.fn(async () => undefined);
    useProjectsStore.setState({ reorder });
    render(<ProjectTabs />, { wrapper: TooltipProvider });
    act(() => beginWindowDrag({ projectId: 'p1', tabId: 'term:mux:e:w1' }));
    const tab = (id: string) => document.querySelector<HTMLElement>(`[data-project-tab="${id}"]`)!;
    expect(tab('p1')).not.toHaveAttribute('data-window-drop-target');
    expect(tab('p2')).toHaveAttribute('data-window-drop-target', 'ready');
    fireEvent.dragOver(tab('p2'), { dataTransfer: { dropEffect: 'none' } });
    expect(tab('p2')).toHaveAttribute('data-window-drop-target', 'over');
    fireEvent.drop(tab('p2'), { dataTransfer: {} });
    expect(mover).toHaveBeenCalledWith('term:mux:e:w1', 'p2');
    expect(reorder).not.toHaveBeenCalled();
    await waitFor(() => expect(tab('p2')).not.toHaveAttribute('data-window-drop-target'));
  });
});
