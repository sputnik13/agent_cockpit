// @vitest-environment jsdom
/**
 * The folders a project uses on every host (./ProjectFolders.tsx; Manage projects): the project folder first on its
 * host, then the folder of every tab main remembers, grouped by host. Everything is read from main's memory; a read
 * that fails is said and never fills in from another project.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const api = vi.hoisted(() => {
  const fake = {
    windows: { list: vi.fn(), listTerminals: vi.fn(), terminalFolders: vi.fn(), onChanged: vi.fn() },
  };
  (globalThis as unknown as { window: Record<string, unknown> }).window.api = fake;
  return fake;
});

import type { ProjectInfo } from '@shared/ipc/channels';
import type { WindowsChangedEvent } from '@shared/windows';
import { TooltipProvider } from '../ui';
import { useHostsStore } from '../hosts/hostsStore';
import { ProjectFolders, folderUseText, foldersOfProject } from './ProjectFolders';

const local = (id: string, label: string, root: string): ProjectInfo =>
  ({ id, label, kind: 'local', connection: { kind: 'local', rootPath: root }, home: { hostId: 'local', root } }) as unknown as ProjectInfo;
const alpha = local('p1', 'alpha', '/work/alpha');
const far = {
  id: 'p3',
  label: 'far',
  kind: 'remote',
  connection: { kind: 'remote', host: 'build.example', user: 'alice', port: 22, remotePath: '/srv/far' },
  home: { hostId: 'h9', root: '/srv/far' },
} as unknown as ProjectInfo;

let changed: Array<(e: WindowsChangedEvent) => void> = [];
const group = (name: string): HTMLElement => screen.getByRole('group', { name });
const rows = (el: HTMLElement): string[] => [...el.querySelectorAll('[data-folder]')].map((r) => r.getAttribute('data-folder')!);

beforeEach(() => {
  changed = [];
  for (const fn of Object.values(api.windows)) fn.mockReset();
  api.windows.onChanged.mockImplementation((h: (e: WindowsChangedEvent) => void) => {
    changed.push(h);
    return () => void (changed = changed.filter((x) => x !== h));
  });
  api.windows.list.mockResolvedValue([]);
  api.windows.listTerminals.mockResolvedValue([]);
  api.windows.terminalFolders.mockResolvedValue({});
  useHostsStore.setState({
    hosts: [
      { hostId: 'h2', name: 'build-box', state: 'connected' },
      { hostId: 'h3', name: 'gpu-box', state: 'disconnected' },
    ] as never,
  });
});
afterEach(() => cleanup());

describe('foldersOfProject', () => {
  it('lists the project folder first on its host, then each tab’s folder once per host with what runs in it', () => {
    expect(
      foldersOfProject({
        projectFolder: { hostId: 'local', path: '/work/alpha' },
        agentWindows: [
          { hostId: 'local', directory: '/work/alpha' },
          { hostId: 'h2', directory: '/srv/app' },
          { hostId: 'h2', directory: '/srv/app' },
        ],
        terminalWindows: [
          { hostId: 'h2', directory: '/srv/app' },
          { hostId: 'h3', directory: '/data' },
        ],
        terminalFolders: { 'key-1': '/work/alpha/docs', 'key-2': '/work/alpha/docs', 'key-3': '/work/alpha' },
      }),
    ).toEqual([
      {
        hostId: 'local',
        folders: [
          { path: '/work/alpha', projectFolder: true, agents: 1, terminals: 1 },
          { path: '/work/alpha/docs', projectFolder: false, agents: 0, terminals: 2 },
        ],
      },
      { hostId: 'h2', folders: [{ path: '/srv/app', projectFolder: false, agents: 2, terminals: 1 }] },
      { hostId: 'h3', folders: [{ path: '/data', projectFolder: false, agents: 0, terminals: 1 }] },
    ]);
  });

  it('a folder with the same path on another host is another folder, and only the project folder’s own host has the project folder', () => {
    const byHost = foldersOfProject({
      projectFolder: { hostId: 'local', path: '/srv/app' },
      agentWindows: [{ hostId: 'h2', directory: '/srv/app' }],
      terminalWindows: [],
      terminalFolders: {},
    });
    expect(byHost).toEqual([
      { hostId: 'local', folders: [{ path: '/srv/app', projectFolder: true, agents: 0, terminals: 0 }] },
      { hostId: 'h2', folders: [{ path: '/srv/app', projectFolder: false, agents: 1, terminals: 0 }] },
    ]);
  });

  it('skips a record that names no host or no folder, and lists nothing as a terminal folder with no project folder', () => {
    expect(
      foldersOfProject({
        projectFolder: null,
        agentWindows: [{ id: 'a1' } as never, { hostId: 'h2' }, { directory: '/x' }, { hostId: '', directory: '/x' }],
        terminalWindows: [{ hostId: 'h2', directory: '' }],
        terminalFolders: { k: '/somewhere' },
      }),
    ).toEqual([]);
  });

  it('says what runs in a folder in words', () => {
    expect(folderUseText({ agents: 0, terminals: 0 })).toBe('');
    expect(folderUseText({ agents: 1, terminals: 0 })).toBe('1 agent');
    expect(folderUseText({ agents: 2, terminals: 1 })).toBe('1 terminal, 2 agents');
  });
});

describe('the folder list of a project', () => {
  it('shows the project folder at once, tagged, and then every host the project uses from main’s memory', async () => {
    api.windows.list.mockResolvedValue([
      { id: 'a1', hostId: 'h2', directory: '/srv/app' },
      { id: 'a2', hostId: 'local', directory: '/work/alpha' },
    ]);
    api.windows.listTerminals.mockResolvedValue([{ id: 'r1', hostId: 'h3', directory: '/data' }]);
    api.windows.terminalFolders.mockResolvedValue({ 'key-1': '/work/alpha/docs' });
    render(<ProjectFolders project={alpha} />, { wrapper: TooltipProvider });
    // Before main answered: the project folder is the project's own.
    expect(rows(group('Folders of alpha on This computer'))).toEqual(['/work/alpha']);
    await waitFor(() => expect(screen.getAllByRole('group')).toHaveLength(3));
    for (const read of [api.windows.list, api.windows.listTerminals, api.windows.terminalFolders]) expect(read).toHaveBeenCalledWith('p1');
    const here = group('Folders of alpha on This computer');
    expect(rows(here)).toEqual(['/work/alpha', '/work/alpha/docs']);
    const own = here.querySelector('[data-folder="/work/alpha"]') as HTMLElement;
    expect(own).toHaveTextContent('project folder');
    expect(own).toHaveTextContent('1 agent');
    expect(here.querySelector('[data-folder="/work/alpha/docs"]')).toHaveTextContent('1 terminal');
    expect(here.querySelector('[data-folder="/work/alpha/docs"] [data-project-folder]')).toBeNull();
    expect(rows(group('Folders of alpha on build-box'))).toEqual(['/srv/app']);
    expect(rows(group('Folders of alpha on gpu-box'))).toEqual(['/data']);
    // One project folder in the whole list.
    expect(document.querySelectorAll('[data-project-folder]')).toHaveLength(1);
  });

  it('a project whose project folder is on a host over SSH lists that host first, by the name the host list gives it', async () => {
    useHostsStore.setState({ hosts: [{ hostId: 'h9', name: 'build-box', state: 'connected' }] as never });
    api.windows.list.mockResolvedValue([{ id: 'a1', hostId: 'local', directory: '/Users/me/notes' }]);
    render(<ProjectFolders project={far} />, { wrapper: TooltipProvider });
    await waitFor(() => expect(screen.getAllByRole('group')).toHaveLength(2));
    const [first, second] = screen.getAllByRole('group');
    expect(first).toHaveAccessibleName('Folders of far on build-box');
    expect(within(first!).getByText('project folder')).toBeInTheDocument();
    expect(second).toHaveAccessibleName('Folders of far on This computer');
    expect(rows(second!)).toEqual(['/Users/me/notes']);
  });

  it('Change… is offered on the project folder only, and asks for its edit', async () => {
    api.windows.terminalFolders.mockResolvedValue({ 'key-1': '/work/alpha/docs' });
    const onEdit = vi.fn();
    render(<ProjectFolders project={alpha} onEdit={onEdit} />, { wrapper: TooltipProvider });
    await waitFor(() => expect(rows(group('Folders of alpha on This computer'))).toHaveLength(2));
    expect(screen.getAllByRole('button')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Change the project folder of alpha' }));
    expect(onEdit).toHaveBeenCalledTimes(1);
    cleanup();
    // With no edit to ask for, nothing is offered.
    render(<ProjectFolders project={alpha} />, { wrapper: TooltipProvider });
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('reads again when main says this project’s windows changed, and not for another project’s change', async () => {
    render(<ProjectFolders project={alpha} />, { wrapper: TooltipProvider });
    await waitFor(() => expect(api.windows.list).toHaveBeenCalledTimes(1));
    api.windows.list.mockResolvedValue([{ id: 'a1', hostId: 'h2', directory: '/srv/app' }]);
    await act(async () => changed.forEach((h) => h({ projectId: 'p2' } as WindowsChangedEvent)));
    expect(api.windows.list).toHaveBeenCalledTimes(1);
    await act(async () => changed.forEach((h) => h({ projectId: 'p1' } as WindowsChangedEvent)));
    await waitFor(() => expect(rows(group('Folders of alpha on build-box'))).toEqual(['/srv/app']));
    expect(api.windows.list).toHaveBeenCalledTimes(2);
  });

  it('a read that fails keeps the project folder and what could be read, and says the rest could not be', async () => {
    api.windows.list.mockRejectedValue(new Error('store busy'));
    api.windows.listTerminals.mockResolvedValue([{ id: 'r1', hostId: 'h3', directory: '/data' }]);
    render(<ProjectFolders project={alpha} />, { wrapper: TooltipProvider });
    await waitFor(() => expect(document.querySelector('[data-folders-partial]')).not.toBeNull());
    expect(document.querySelector('[data-folders-partial]')).toHaveTextContent('The folders of this project’s tabs could not all be read.');
    expect(rows(group('Folders of alpha on This computer'))).toEqual(['/work/alpha']);
    expect(rows(group('Folders of alpha on gpu-box'))).toEqual(['/data']);
  });

  it('never shows another project’s answer: one that arrives after the project changed is dropped', async () => {
    let answerAlpha!: (v: unknown) => void;
    api.windows.list.mockImplementation((id: string) =>
      id === 'p1' ? new Promise((r) => (answerAlpha = r)) : Promise.resolve([{ id: 'b1', hostId: 'h3', directory: '/data' }]),
    );
    const beta = local('p2', 'beta', '/work/beta');
    const view = render(<ProjectFolders project={alpha} />, { wrapper: TooltipProvider });
    await waitFor(() => expect(api.windows.list).toHaveBeenCalledWith('p1'));
    view.rerender(<ProjectFolders project={beta} />);
    await waitFor(() => expect(rows(group('Folders of beta on gpu-box'))).toEqual(['/data']));
    await act(async () => answerAlpha([{ id: 'a1', hostId: 'h2', directory: '/srv/alpha-only' }]));
    expect(document.querySelector('[data-folder="/srv/alpha-only"]')).toBeNull();
    expect(screen.getAllByRole('group').map((g) => g.getAttribute('aria-label'))).toEqual([
      'Folders of beta on This computer',
      'Folders of beta on gpu-box',
    ]);
  });

  it('an older main with none of the reads still lists the project folder, with no note', async () => {
    (window as unknown as { api: unknown }).api = { windows: {} };
    render(<ProjectFolders project={alpha} />, { wrapper: TooltipProvider });
    await act(async () => Promise.resolve());
    expect(rows(group('Folders of alpha on This computer'))).toEqual(['/work/alpha']);
    expect(document.querySelector('[data-folders-partial]')).toBeNull();
    (window as unknown as { api: unknown }).api = api;
  });
});
