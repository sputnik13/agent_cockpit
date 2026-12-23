// @vitest-environment jsdom
/**
 * Projects as names (step 4, P4.6; docs/design/ui-host-project-model.md "Project tabs and switching"): Manage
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
    projects: { openDialog: vi.fn() },
    windows: {
      list: vi.fn(),
      listTerminals: vi.fn(),
      deleteProject: vi.fn(),
      mergeProjects: vi.fn(),
      createProject: vi.fn(),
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
import { useSettingsStore } from '../settings';
import { useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { useHarnessStore } from '../agent/harnessStore';
import { useNameOnlyProjectsStore, useOrphansStore } from '../windows/projectsAsNames';
import { beginWindowDrag, registerWindowMover, resetWindowDragForTest } from '../windows/windowDrag';
import { resetInboxForTest } from '../agent/inboxStore';
import { installFakeLocalStorage, removeFakeLocalStorage } from '../testing/dockviewHarness';
import { recomputeNavigation } from '../workspace/navigationStore';
import { ManageProjectRow, ProjectTabs } from './ProjectTabs';
import { DeleteProjectDialog, MergeProjectDialog, NewProjectDialog, partialDeleteProgress, remainingLabels } from './ProjectLifecycleDialogs';
import { registerUnifiedSelect, resetUnifiedSelectForTest } from '../workspace/unifiedTabNav';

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
  ({
    epoch: 'e',
    revision: 1,
    activeSessionId: 's',
    sessions: [
      {
        sessionId: 's',
        windowOrder: [],
        activeWindowId: null,
        windows: Array.from({ length: n }, (_, i) => ({
          windowId: `w${i}`,
          panes: [{ paneId: `%${i}`, key: `k${i}`, kind: 'terminal' }],
          activePaneId: null,
          zoomedPaneId: null,
          layout: null,
        })),
      },
    ],
  }) as unknown as MuxTopologySnapshot;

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
  useSettingsStore.setState((s) => ({ settings: { ...s.settings, terminalBackend: 'cockpit-mux' } }));
  useMuxTopologyStore.getState().resetAll();
  useMuxTopologyStore.getState().commit('p1', muxWith(1));
  useHarnessStore.setState({ byProject: {} });
  useNameOnlyProjectsStore.setState({ projects: [{ id: 'n1', label: 'release', sortOrder: 9 }], loaded: true, error: null });
  useOrphansStore.setState({ windows: [], notice: false, loaded: true, error: null, dialogOpen: false });
  useToastStore.setState({ toasts: [] });
  for (const fn of Object.values(api.windows)) fn.mockReset();
  api.windows.onChanged.mockImplementation(() => () => {});
  api.windows.list.mockResolvedValue([{ id: 'a1' }, { id: 'a2' }]);
  api.windows.listTerminals.mockResolvedValue([]);
  api.windows.listNameOnlyProjects.mockResolvedValue([{ id: 'n1', label: 'release', sortOrder: 9 }]);
  api.windows.listOrphans.mockResolvedValue({ windows: [], notice: false });
  api.agent.list.mockReset().mockResolvedValue([]);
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
        <ManageProjectRow project={far} onDelete={vi.fn()} onMerge={vi.fn()} onEdit={vi.fn()} />
      </ul>,
      { wrapper: TooltipProvider },
    );
    const [localRow, remoteRow] = screen.getAllByRole('listitem');
    for (const row of [localRow!, remoteRow!]) {
      expect(within(row).queryByRole('img', { name: /^host / })).toBeNull();
      expect(row.textContent).not.toMatch(/bui|build|alice/);
    }
    expect(localRow).toHaveTextContent(/^alphaMerge into…Delete…$/);
    expect(remoteRow).toHaveTextContent(/^farEditMerge into…Delete…$/);
  });
});

describe('Manage projects', () => {
  const openManage = (): HTMLElement => {
    render(<ProjectTabs />, { wrapper: TooltipProvider });
    fireEvent.click(screen.getByRole('button', { name: 'Manage projects' }));
    return screen.getByRole('dialog', { name: 'Manage projects' });
  };

  it('lists the projects, then the name-only ones apart; the footer has New project… and the deleted projects’ windows', () => {
    useOrphansStore.setState({ windows: [{ id: 'o1' } as never, { id: 'o2' } as never] });
    const dialog = openManage();
    expect(within(within(dialog).getByRole('list', { name: 'Projects' })).getAllByRole('listitem')).toHaveLength(3);
    const named = within(dialog).getByRole('list', { name: 'Projects with no windows' });
    expect(within(named).getByRole('listitem')).toHaveTextContent(/^releaseDelete…$/);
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

  it('New project… is in the Add project menu too', async () => {
    render(<ProjectTabs />, { wrapper: TooltipProvider });
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Add project' }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitem', { name: /New project…/ }));
    expect(await screen.findByRole('dialog', { name: 'New project' })).toBeInTheDocument();
  });
});

describe('New project', () => {
  it('asks for a name, creates it, and says how to give it a window', async () => {
    api.windows.createProject.mockResolvedValue({ ok: true, project: { id: 'n2', label: 'triage', sortOrder: 10 } });
    const onOpenChange = vi.fn();
    render(<NewProjectDialog open onOpenChange={onOpenChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveAccessibleDescription('Enter a name for the project.');
    expect(api.windows.createProject).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: '  triage ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));
    await flush();
    expect(api.windows.createProject).toHaveBeenCalledWith('triage');
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(toasts().at(-1)).toMatchObject({ tone: 'success', message: 'Created “triage”.', detail: expect.stringMatching(/Move to project…/) });
  });

  it("shows main's refusal under the field", async () => {
    api.windows.createProject.mockResolvedValue({ ok: false, reason: 'invalid', message: 'A name is one line.' });
    render(<NewProjectDialog open onOpenChange={vi.fn()} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));
    await flush();
    expect(screen.getByRole('alert')).toHaveTextContent('A name is one line.');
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

  it('move: needs a target; a project of another host is off; deletes with the chosen one', async () => {
    api.windows.deleteProject.mockResolvedValue({ ok: true, moved: 3, closed: 0, kept: 0 });
    const dialog = await open();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Move them to another project' }));
    expect(within(dialog).getByRole('button', { name: 'Move windows and delete' })).toBeDisabled();
    expect(within(dialog).getByRole('radio', { name: 'far' })).toBeDisabled();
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
      remaining: [{ windowId: 'a2', reason: 'other-host', message: 'Its host differs.' }],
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
    expect(within(alert).getByRole('list', { name: 'Windows that stayed in the project' })).toHaveTextContent('Agent window (Review bot): Its host differs.');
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
    expect(within(dialog).getByRole('radio', { name: 'far' })).toBeDisabled();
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
