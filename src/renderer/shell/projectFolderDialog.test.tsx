// @vitest-environment jsdom
/**
 * A project's folder chosen with the Host and Folder controls (./ProjectFolderDialog.tsx; docs/design/
 * ui-host-project-model.md "A new project"): New project (a name and a folder, the first tab opens there), the same
 * dialog for a project that has a name and no tab yet, and the change of a project folder on this computer.
 *
 * Main does the work: the dialog asks for the project by name and then for its first terminal. What is pinned here is
 * what the renderer may ask and in which order, and that a refused or cancelled attempt leaves nothing behind.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const api = vi.hoisted(() => {
  const fake = {
    projects: { list: vi.fn(), getActive: vi.fn(), activate: vi.fn(), update: vi.fn() },
    windows: {
      createProject: vi.fn(),
      renameProject: vi.fn(),
      deleteProject: vi.fn(),
      create: vi.fn(),
      listNameOnlyProjects: vi.fn(),
    },
    folders: { check: vi.fn(), recent: vi.fn(), list: vi.fn() },
  };
  (globalThis as unknown as { window: Record<string, unknown> }).window.api = fake;
  return fake;
});

import type { ProjectInfo } from '@shared/ipc/channels';
import { useProjectsStore } from '../providerClient';
import { TooltipProvider } from '../ui';
import { useToastStore } from '../ui/Toast';
import { useHostsStore } from '../hosts/hostsStore';
import { useNameOnlyProjectsStore } from '../windows/projectsAsNames';
import { EditLocalProjectFolderDialog, ProjectFolderDialog, uniqueProjectLabel } from './ProjectFolderDialog';

const project = (id: string, label: string, rootPath = `/${id}`): ProjectInfo =>
  ({ id, label, kind: 'local', connection: { kind: 'local', rootPath }, home: { hostId: 'local', root: rootPath } }) as unknown as ProjectInfo;
const alpha = project('p1', 'alpha', '/work/alpha');

beforeAll(() => {
  // Radix Select in jsdom.
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  proto.scrollIntoView ??= () => {};
  proto.hasPointerCapture ??= () => false;
  proto.releasePointerCapture ??= () => {};
});

const onOpenChange = vi.fn();
const field = (): HTMLInputElement => screen.getByRole('combobox', { name: 'Folder' });
const nameBox = (): HTMLInputElement => screen.getByRole('textbox', { name: /Name/ });
const checked = (state: string): Promise<void> =>
  waitFor(() => expect(document.querySelector(`[data-folder-check="${state}"]`)).not.toBeNull());
const typeFolder = (path: string): void => void fireEvent.change(field(), { target: { value: path } });
const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await act(async () => Promise.resolve());
};
const createButton = (): HTMLElement => screen.getByRole('button', { name: 'Create project' });
/** The folder listings asked for the CHECK of a whole path (completion lists a parent with a prefix). */
const checksAsked = (): unknown[] => api.folders.list.mock.calls.map(([r]) => r).filter((r) => !('prefix' in (r as object)));
const tabOpened = { ok: true, kind: 'terminal', hostId: 'local', scopeId: 'n2', directory: '/work/api', terminalId: 't1' };

beforeEach(() => {
  onOpenChange.mockReset();
  for (const group of Object.values(api)) for (const fn of Object.values(group)) fn.mockReset();
  api.projects.list.mockResolvedValue([alpha]);
  api.projects.getActive.mockResolvedValue('p1');
  api.projects.activate.mockResolvedValue(undefined);
  api.windows.listNameOnlyProjects.mockResolvedValue([]);
  api.windows.createProject.mockImplementation(async (label: string) => ({ ok: true, project: { id: 'n2', label, sortOrder: 10 } }));
  api.windows.create.mockResolvedValue(tabOpened);
  api.windows.deleteProject.mockResolvedValue({ ok: true });
  api.windows.renameProject.mockImplementation(async (_id: string, label: string) => ({ ok: true, label }));
  api.folders.list.mockResolvedValue({ ok: true, folders: [], truncated: null });
  api.folders.recent.mockResolvedValue([]);
  api.folders.check.mockResolvedValue({ ok: true, git: null });
  useProjectsStore.setState({ projects: [alpha], activeId: 'p1', loaded: true });
  useNameOnlyProjectsStore.setState({ projects: [], loaded: true, error: null });
  useHostsStore.setState({ hosts: [{ hostId: 'h2', name: 'build-box', shortCode: 'bb', hue: 2, address: 'me@b:22', detail: null, since: null, state: 'disconnected' } as never] });
  useToastStore.setState({ toasts: [] });
});
afterEach(() => cleanup());

const show = (props: Partial<Parameters<typeof ProjectFolderDialog>[0]> = {}): void =>
  void render(<ProjectFolderDialog open onOpenChange={onOpenChange} {...props} />, { wrapper: TooltipProvider });

describe('uniqueProjectLabel', () => {
  it('keeps a free name and counts up past the taken ones', () => {
    expect(uniqueProjectLabel('api', [{ label: 'web' }])).toBe('api');
    expect(uniqueProjectLabel('api', [{ label: 'api' }])).toBe('api (2)');
    expect(uniqueProjectLabel('api', [{ label: 'api' }, { label: 'api (2)' }])).toBe('api (3)');
  });
});

describe('New project: a name and a folder', () => {
  it('asks for a name and, with the Host and Folder controls, for a folder; the keyboard starts in the name', async () => {
    show();
    const dialog = screen.getByRole('dialog', { name: 'New project' });
    expect(document.activeElement).toBe(nameBox());
    // Every listed host can be chosen whatever its state, and this computer always.
    expect(within(dialog).getByRole('combobox', { name: 'Host' })).toHaveTextContent('This computer · connected');
    fireEvent.keyDown(within(dialog).getByRole('combobox', { name: 'Host' }), { key: 'Enter' });
    expect(await screen.findByRole('option', { name: /build-box/ })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /This computer/ })).toBeInTheDocument();
    expect(dialog).toHaveTextContent('Its project folder, a host and a folder on it, is where a new tab opens when nothing else decides');
    expect(dialog.textContent).not.toMatch(/\bhome\b/i);
  });

  it('creates the project by name, then asks main for its first terminal on the chosen host and folder, and shows the project', async () => {
    api.projects.list.mockResolvedValue([alpha, project('n2', 'Payments', '/work/api')]);
    show();
    fireEvent.change(nameBox(), { target: { value: '  Payments ' } });
    typeFolder('/work/api/');
    await checked('ok');
    fireEvent.click(createButton());
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(api.windows.createProject).toHaveBeenCalledTimes(1);
    expect(api.windows.createProject).toHaveBeenCalledWith('Payments');
    // Only the project, the host id, the kind and the folder: no address, no connection, nothing main must trust.
    expect(api.windows.create).toHaveBeenCalledTimes(1);
    expect(api.windows.create).toHaveBeenCalledWith({ projectId: 'n2', hostId: 'local', kind: 'terminal', directory: '/work/api' });
    // The project first, then its tab.
    expect(api.windows.createProject.mock.invocationCallOrder[0]!).toBeLessThan(api.windows.create.mock.invocationCallOrder[0]!);
    // It is listed and shown; nothing is removed.
    await waitFor(() => expect(api.projects.activate).toHaveBeenCalledWith('n2'));
    expect(useProjectsStore.getState().projects.map((p) => p.id)).toContain('n2');
    expect(api.windows.deleteProject).not.toHaveBeenCalled();
  });

  it('an empty name is the folder’s name, told apart from a project that already has it', async () => {
    useProjectsStore.setState({ projects: [alpha, project('p2', 'api')] });
    show();
    typeFolder('/work/api');
    await checked('ok');
    expect(nameBox()).toHaveAttribute('placeholder', 'api');
    fireEvent.click(createButton());
    await waitFor(() => expect(api.windows.create).toHaveBeenCalled());
    expect(api.windows.createProject).toHaveBeenCalledWith('api (2)');
  });

  it('the folder is checked by listing it on its host, with no project named; a folder that is not there keeps Create off', async () => {
    api.folders.list.mockImplementation(async (r: { path: string; prefix?: string }) =>
      'prefix' in r
        ? { ok: true, folders: [], truncated: null }
        : r.path === '/gone'
          ? { ok: false, reason: 'missing', message: 'There is no folder /gone on This computer.' }
          : { ok: true, folders: [], truncated: null },
    );
    show();
    typeFolder('/gone');
    await checked('refused');
    expect(checksAsked()).toContainEqual({ hostId: 'local', path: '/gone' });
    // Main's own check names a project, and none exists yet: it is not asked.
    expect(api.folders.check).not.toHaveBeenCalled();
    expect(createButton()).toBeDisabled();
    expect(createButton()).toHaveAttribute('title', 'There is no folder /gone on This computer.');
    fireEvent.click(createButton());
    fireEvent.keyDown(field(), { key: 'Enter' });
    await flush();
    expect(api.windows.createProject).not.toHaveBeenCalled();
    expect(api.windows.create).not.toHaveBeenCalled();
  });

  it('no folder typed: Create says so and creates nothing', async () => {
    show();
    fireEvent.change(nameBox(), { target: { value: 'triage' } });
    fireEvent.click(createButton());
    expect(screen.getByRole('alert')).toHaveTextContent('Choose a folder for the project.');
    expect(document.activeElement).toBe(field());
    await flush();
    expect(api.windows.createProject).not.toHaveBeenCalled();
  });

  it('a host that cannot be asked now does not block: the create connects it and main checks the folder then', async () => {
    api.folders.list.mockImplementation(async (r: { hostId: string }) =>
      r.hostId === 'h2'
        ? { ok: false, reason: 'not-connected', message: 'build-box is not connected.' }
        : { ok: true, folders: [], truncated: null },
    );
    api.windows.create.mockResolvedValue({ ...tabOpened, hostId: 'h2', directory: '/srv/app' });
    show();
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Host' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('option', { name: /build-box/ }));
    typeFolder('/srv/app');
    await checked('deferred');
    expect(screen.getByRole('status')).toHaveTextContent('the folder is checked when the project is created');
    expect(createButton()).toBeEnabled();
    fireEvent.click(createButton());
    await waitFor(() => expect(api.windows.create).toHaveBeenCalledWith({ projectId: 'n2', hostId: 'h2', kind: 'terminal', directory: '/srv/app' }));
  });

  it('a first tab main refuses stays in the dialog with main’s words; trying again asks for the tab in the SAME project', async () => {
    api.windows.create.mockResolvedValueOnce({ ok: false, reason: 'directory-missing', message: 'There is no folder /work/api on This computer.' });
    show();
    fireEvent.change(nameBox(), { target: { value: 'Payments' } });
    typeFolder('/work/api');
    await checked('ok');
    fireEvent.click(createButton());
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('There is no folder /work/api on This computer.'));
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(api.windows.deleteProject).not.toHaveBeenCalled();
    typeFolder('/work/api2');
    await checked('ok');
    fireEvent.click(createButton());
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    // One project, two requests for its tab.
    expect(api.windows.createProject).toHaveBeenCalledTimes(1);
    expect(api.windows.create.mock.calls.map(([r]) => r)).toEqual([
      { projectId: 'n2', hostId: 'local', kind: 'terminal', directory: '/work/api' },
      { projectId: 'n2', hostId: 'local', kind: 'terminal', directory: '/work/api2' },
    ]);
    expect(api.windows.renameProject).not.toHaveBeenCalled();
    expect(api.windows.deleteProject).not.toHaveBeenCalled();
  });

  it('a name changed before trying again renames that project; it is never created twice', async () => {
    api.windows.create.mockResolvedValueOnce({ ok: false, reason: 'host-not-connected', message: 'build-box could not be reached.' });
    show();
    fireEvent.change(nameBox(), { target: { value: 'Payments' } });
    typeFolder('/work/api');
    await checked('ok');
    fireEvent.click(createButton());
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    fireEvent.change(nameBox(), { target: { value: 'Billing' } });
    fireEvent.click(createButton());
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(api.windows.createProject).toHaveBeenCalledTimes(1);
    expect(api.windows.renameProject).toHaveBeenCalledWith('n2', 'Billing');
  });

  it('cancelling after a refused first tab removes the project the dialog created, touching no window', async () => {
    api.windows.create.mockResolvedValue({ ok: false, reason: 'directory-missing', message: 'There is no folder /work/api on This computer.' });
    show();
    typeFolder('/work/api');
    await checked('ok');
    fireEvent.click(createButton());
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    await waitFor(() => expect(api.windows.deleteProject).toHaveBeenCalledWith('n2', { kind: 'keep' }));
    expect(api.windows.deleteProject).toHaveBeenCalledTimes(1);
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it('a project that could not be removed on cancel is said, with where it is listed', async () => {
    api.windows.create.mockResolvedValue({ ok: false, reason: 'directory-missing', message: 'no' });
    api.windows.deleteProject.mockResolvedValue({ ok: false, reason: 'failed', message: 'store busy' });
    show();
    fireEvent.change(nameBox(), { target: { value: 'Payments' } });
    typeFolder('/work/api');
    await checked('ok');
    fireEvent.click(createButton());
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() =>
      expect(useToastStore.getState().toasts.at(-1)).toMatchObject({
        tone: 'error',
        message: '“Payments” was kept with a name and no tab.',
        detail: expect.stringContaining('Manage projects'),
      }),
    );
  });

  it('cancelling before anything was asked creates and removes nothing', async () => {
    show();
    typeFolder('/work/api');
    await checked('ok');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await flush();
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(api.windows.createProject).not.toHaveBeenCalled();
    expect(api.windows.deleteProject).not.toHaveBeenCalled();
  });

  it('a name main refuses is said and no tab is asked for', async () => {
    api.windows.createProject.mockResolvedValue({ ok: false, reason: 'invalid', message: 'A name is one line.' });
    show();
    fireEvent.change(nameBox(), { target: { value: 'x' } });
    typeFolder('/work/api');
    await checked('ok');
    fireEvent.click(createButton());
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('A name is one line.'));
    expect(api.windows.create).not.toHaveBeenCalled();
  });

  it('↵ in the name goes on to the folder; ↵ pressed while the folder is being checked creates once it is found, once', async () => {
    let answer: (v: unknown) => void = () => undefined;
    api.folders.list.mockImplementation((r: object) =>
      'prefix' in r ? Promise.resolve({ ok: true, folders: [], truncated: null }) : new Promise((resolve) => (answer = resolve)),
    );
    show();
    fireEvent.keyDown(nameBox(), { key: 'Enter' });
    expect(document.activeElement).toBe(field());
    typeFolder('/work/api');
    await waitFor(() => expect(checksAsked()).toHaveLength(1));
    fireEvent.keyDown(field(), { key: 'Enter' });
    await flush();
    expect(api.windows.createProject).not.toHaveBeenCalled();
    await act(async () => answer({ ok: true, folders: [], truncated: null }));
    await waitFor(() => expect(api.windows.create).toHaveBeenCalledTimes(1));
    expect(api.windows.createProject).toHaveBeenCalledTimes(1);
  });
});

describe('a project with a name and no tab yet: Choose folder…', () => {
  const release = { id: 'n1', label: 'release' };

  it('asks only for the folder and opens the first tab in THAT project: nothing is created, renamed or removed', async () => {
    api.windows.create.mockResolvedValue({ ...tabOpened, scopeId: 'n1', directory: '/srv/rel' });
    api.projects.list.mockResolvedValue([alpha, project('n1', 'release', '/srv/rel')]);
    show({ project: release });
    const dialog = screen.getByRole('dialog', { name: 'Choose a folder for “release”' });
    expect(within(dialog).queryByRole('textbox', { name: /Name/ })).toBeNull();
    typeFolder('/srv/rel');
    await checked('ok');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open first tab' }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(api.windows.create).toHaveBeenCalledWith({ projectId: 'n1', hostId: 'local', kind: 'terminal', directory: '/srv/rel' });
    expect(api.windows.createProject).not.toHaveBeenCalled();
    expect(api.windows.renameProject).not.toHaveBeenCalled();
    await waitFor(() => expect(api.projects.activate).toHaveBeenCalledWith('n1'));
  });

  it('a refusal stays in the dialog, and cancelling leaves the project as it was', async () => {
    api.windows.create.mockResolvedValue({ ok: false, reason: 'directory-missing', message: '/nope is not a folder on This computer.' });
    show({ project: release });
    typeFolder('/nope');
    await checked('ok');
    fireEvent.click(screen.getByRole('button', { name: 'Open first tab' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('/nope is not a folder on This computer.'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await flush();
    // It existed before the dialog: closing never deletes it.
    expect(api.windows.deleteProject).not.toHaveBeenCalled();
  });
});

describe('Change the project folder of a project on this computer', () => {
  const showEdit = (): void =>
    void render(<EditLocalProjectFolderDialog project={alpha} onOpenChange={onOpenChange} />, { wrapper: TooltipProvider });

  it('starts on the stored folder, states the host (it cannot be chosen) and says what a change does', async () => {
    showEdit();
    const dialog = screen.getByRole('dialog', { name: 'Edit the project folder of alpha' });
    expect(field()).toHaveValue('/work/alpha');
    expect(within(dialog).queryByRole('combobox', { name: 'Host' })).toBeNull();
    expect(dialog).toHaveTextContent('This computer');
    expect(dialog).toHaveTextContent('Changing it disconnects this project on every host it uses; what runs in its tabs keeps running on its host.');
    await checked('ok');
    // Nothing changed yet: there is nothing to save.
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('saves another folder through the existing project edit, with only the folder changed', async () => {
    api.projects.update.mockResolvedValue({ ...alpha, connection: { kind: 'local', rootPath: '/work/beta' } });
    showEdit();
    typeFolder('/work/beta/');
    await checked('ok');
    // This project exists: main's own check is asked, naming it.
    expect(api.folders.check).toHaveBeenLastCalledWith({ projectId: 'p1', hostId: 'local', path: '/work/beta/' });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(api.projects.update).toHaveBeenCalledTimes(1);
    expect(api.projects.update).toHaveBeenCalledWith('p1', { connection: { kind: 'local', rootPath: '/work/beta' } });
  });

  it('a folder that is not there, or one not yet checked, cannot be saved', async () => {
    api.folders.check.mockImplementation(async (r: { path: string }) =>
      r.path === '/gone' ? { ok: false, reason: 'missing', message: 'There is no folder /gone on This computer.' } : { ok: true, git: null },
    );
    showEdit();
    typeFolder('/gone');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    await checked('refused');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.keyDown(field(), { key: 'Enter' });
    await flush();
    expect(api.projects.update).not.toHaveBeenCalled();
  });

  it('main’s refusal of the edit stays in the dialog', async () => {
    api.projects.update.mockRejectedValue(new Error('The project could not be saved.'));
    showEdit();
    typeFolder('/work/beta');
    await checked('ok');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('The project could not be saved.'));
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});
