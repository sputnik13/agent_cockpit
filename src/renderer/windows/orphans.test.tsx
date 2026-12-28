// @vitest-environment jsdom
/**
 * Windows from deleted projects (step 4; proposal 2.2): the one-time notice (dismiss and review both
 * acknowledge what was listed), the list's states, moving an agent orphan into a project (named by its former
 * project), and forgetting one after a confirm.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const api = vi.hoisted(() => {
  const fake = {
    windows: {
      list: vi.fn(),
      listTerminals: vi.fn(),
      move: vi.fn(),
      listOrphans: vi.fn(),
      acknowledgeOrphans: vi.fn(),
      forgetOrphan: vi.fn(),
      listNameOnlyProjects: vi.fn(),
      onChanged: vi.fn(() => () => {}),
    },
    muxSessions: { topology: vi.fn() },
    agent: { list: vi.fn() },
    events: { onProjectsChanged: vi.fn(() => () => {}) },
  };
  (globalThis as unknown as { window: Record<string, unknown> }).window.api = fake;
  return fake;
});

import type { OrphanWindowInfo } from '@shared/windows';
import { useSessionStore } from '../providerClient';
import { useToastStore } from '../ui/Toast';
import { localProject, seedProjects } from '../testing/locationFixtures';
import { initProjectsAsNamesSync, useNameOnlyProjectsStore, useOrphansStore } from './projectsAsNames';
import { ACKNOWLEDGE_FAILED, FORGET_MEMORY_FAILED, OrphanNotice, OrphansDialog, orphanLabel } from './Orphans';

const orphan = (over: Partial<OrphanWindowInfo> = {}): OrphanWindowInfo => ({
  id: 'a1',
  kind: 'agent',
  formerProjectId: 'gone',
  hostId: 'local',
  directory: '/work/api',
  harness: 'claude',
  title: null,
  ...over,
});
const toasts = () => useToastStore.getState().toasts;
const flush = async () => {
  for (let i = 0; i < 6; i += 1) await act(async () => Promise.resolve());
};

let listed: { windows: OrphanWindowInfo[]; notice: boolean };
beforeEach(() => {
  seedProjects([localProject('p1', '/p1'), { ...localProject('p2', '/p2'), label: 'far', home: { hostId: 'h9', root: '/p2' } } as never], 'p1');
  useSessionStore.setState({ statuses: {} });
  useNameOnlyProjectsStore.setState({ projects: [], loaded: true, error: null });
  useOrphansStore.setState({ windows: [], notice: false, loaded: false, error: null, dialogOpen: false });
  useToastStore.setState({ toasts: [] });
  listed = { windows: [orphan(), orphan({ id: 't1', kind: 'terminal', harness: null, title: 'logs' })], notice: true };
  for (const fn of Object.values(api.windows)) fn.mockReset();
  api.windows.onChanged.mockImplementation(() => () => {});
  api.windows.listOrphans.mockImplementation(async () => ({ ...listed, windows: [...listed.windows] }));
  api.windows.acknowledgeOrphans.mockImplementation(async () => {
    listed = { ...listed, notice: false };
    return { ok: true };
  });
  api.windows.listNameOnlyProjects.mockResolvedValue([]);
  api.windows.list.mockResolvedValue([]);
  api.windows.listTerminals.mockResolvedValue([]);
});
afterEach(cleanup);

describe('the orphan notice', () => {
  it('shows once windows are listed and the notice is due; Dismiss acknowledges exactly what was listed', async () => {
    const off = initProjectsAsNamesSync();
    render(<OrphanNotice />);
    await flush();
    const region = screen.getByRole('region', { name: 'Windows from deleted projects' });
    expect(within(region).getByRole('status')).toHaveTextContent('2 windows from a deleted project are still on their hosts, with no project.');
    fireEvent.click(within(region).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('region')).toBeNull();
    await flush();
    expect(api.windows.acknowledgeOrphans).toHaveBeenCalledWith(['a1', 't1']);
    expect(screen.queryByRole('region')).toBeNull();
    off();
  });

  it('Review… opens the list (and acknowledges)', async () => {
    useOrphansStore.setState({ windows: listed.windows, notice: true, loaded: true });
    render(
      <>
        <OrphanNotice />
        <OrphansDialog />
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Review…' }));
    await flush();
    expect(screen.getByRole('dialog', { name: 'Windows from deleted projects' })).toBeInTheDocument();
    expect(api.windows.acknowledgeOrphans).toHaveBeenCalledWith(['a1', 't1']);
  });

  it('a Dismiss main refuses (invalid: nothing stored) brings the notice back and says so', async () => {
    api.windows.acknowledgeOrphans.mockResolvedValue({ ok: false, reason: 'invalid' });
    const off = initProjectsAsNamesSync();
    render(<OrphanNotice />);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await flush();
    expect(await useOrphansStore.getState().acknowledge(['a1'])).toEqual({ ok: false, reason: 'invalid' });
    await flush();
    expect(screen.getByRole('region', { name: 'Windows from deleted projects' })).toBeInTheDocument();
    expect(toasts().map((t) => [t.tone, t.message])).toContainEqual(['error', ACKNOWLEDGE_FAILED]);
    off();
  });

  it('the open list asks once for the windows it shows, even when main keeps the notice due', async () => {
    api.windows.acknowledgeOrphans.mockResolvedValue({ ok: false, reason: 'invalid' });
    useOrphansStore.setState({ windows: listed.windows, notice: true, loaded: true });
    render(<OrphansDialog />);
    act(() => useOrphansStore.getState().setDialogOpen(true));
    await flush();
    await flush();
    expect(api.windows.acknowledgeOrphans).toHaveBeenCalledTimes(1);
    expect(useOrphansStore.getState().notice).toBe(true);
  });

  it('is not shown when nothing new is listed', async () => {
    listed = { windows: [orphan()], notice: false };
    const off = initProjectsAsNamesSync();
    render(<OrphanNotice />);
    await flush();
    expect(screen.queryByRole('region')).toBeNull();
    off();
  });
});

describe('the list of windows from deleted projects', () => {
  const openList = async (): Promise<HTMLElement> => {
    render(<OrphansDialog />);
    act(() => useOrphansStore.getState().setDialogOpen(true));
    await flush();
    return screen.getByRole('dialog', { name: 'Windows from deleted projects' });
  };

  it('names each window by its title or harness and directory; a terminal can only be forgotten', async () => {
    const dialog = await openList();
    const rows = within(within(dialog).getByRole('list', { name: 'Windows' })).getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('Claude in api');
    expect(within(rows[0]!).getByRole('button', { name: 'Move Claude in api to a project' })).toBeInTheDocument();
    expect(rows[1]).toHaveTextContent('logs');
    expect(within(rows[1]!).queryByRole('button', { name: /^Move/ })).toBeNull();
    expect(rows[1]).toHaveTextContent(/can only be forgotten/);
    expect(orphanLabel({ title: '  ', kind: 'terminal', harness: null, directory: '/a/b/' })).toBe('Terminal in b');
  });

  it('shows its empty and error states (with Retry)', async () => {
    listed = { windows: [], notice: false };
    let dialog = await openList();
    expect(within(dialog).getByRole('status')).toHaveTextContent('No windows from deleted projects');
    cleanup();
    useOrphansStore.setState({ windows: [], loaded: false, error: null, dialogOpen: false });
    api.windows.listOrphans.mockRejectedValueOnce(new Error('store locked'));
    dialog = await openList();
    expect(within(dialog).getByRole('alert')).toHaveTextContent('store locked');
    listed = { windows: [orphan()], notice: false };
    fireEvent.click(within(dialog).getByRole('button', { name: 'Retry' }));
    await flush();
    expect(within(dialog).getByRole('list', { name: 'Windows' })).toBeInTheDocument();
  });

  it('moves an agent window into a project, naming its former project; a project whose folder is on another host can take it too', async () => {
    api.windows.move.mockResolvedValue({ ok: true, kind: 'agent', windowId: 'a1', projectId: 'gone', targetProjectId: 'p1', hostId: 'local', promoted: false, scopes: [] });
    const dialog = await openList();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move Claude in api to a project' }));
    const row = dialog.querySelector<HTMLElement>('[data-orphan="a1"]')!;
    expect(within(row).getByRole('radio', { name: /far/ })).toBeEnabled();
    expect(within(row).getByRole('button', { name: 'Move' })).toBeDisabled();
    fireEvent.click(within(row).getByRole('radio', { name: 'p1' }));
    listed = { windows: [listed.windows[1]!], notice: false };
    fireEvent.click(within(row).getByRole('button', { name: 'Move' }));
    await flush();
    expect(api.windows.move).toHaveBeenCalledWith({ projectId: 'gone', window: { kind: 'agent', agentId: 'a1' }, targetProjectId: 'p1' });
    expect(useToastStore.getState().toasts.at(-1)).toMatchObject({ tone: 'success', message: 'Moved “Claude in api” to p1.' });
    expect(dialog.querySelector('[data-orphan="a1"]')).toBeNull();
  });

  it("a refused move says main's reason in the row", async () => {
    api.windows.move.mockResolvedValue({ ok: false, reason: 'host-not-connected', message: 'Connect this computer first.' });
    const dialog = await openList();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move Claude in api to a project' }));
    const row = dialog.querySelector<HTMLElement>('[data-orphan="a1"]')!;
    fireEvent.click(within(row).getByRole('radio', { name: 'p1' }));
    fireEvent.click(within(row).getByRole('button', { name: 'Move' }));
    await flush();
    expect(within(row).getByRole('alert')).toHaveTextContent('Connect this computer first.');
  });

  it("a forget main could not do (the agent tab memory could not be changed) keeps the row and says why", async () => {
    api.windows.forgetOrphan.mockResolvedValue({ ok: false, reason: 'memory-failed' });
    const dialog = await openList();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Forget Claude in api' }));
    const row = dialog.querySelector<HTMLElement>('[data-orphan="a1"]')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Forget window' }));
    await flush();
    expect(api.windows.forgetOrphan).toHaveBeenCalledWith('a1');
    expect(dialog.querySelector('[data-orphan="a1"]')).not.toBeNull();
    expect(within(row).getByRole('alert')).toHaveTextContent(FORGET_MEMORY_FAILED);
    expect(within(row).getByRole('alert')).not.toHaveTextContent('no longer listed');
  });

  it("a forget of a window main no longer lists says so", async () => {
    api.windows.forgetOrphan.mockResolvedValue({ ok: false, reason: 'not-found' });
    const dialog = await openList();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Forget logs' }));
    const row = dialog.querySelector<HTMLElement>('[data-orphan="t1"]')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Forget window' }));
    await flush();
    expect(within(row).getByRole('alert')).toHaveTextContent('That window is no longer listed.');
  });

  it('forgets a window only after its confirm, which says nothing on the host is touched', async () => {
    api.windows.forgetOrphan.mockImplementation(async (id: string) => {
      listed = { windows: listed.windows.filter((w) => w.id !== id), notice: false };
      return { ok: true };
    });
    const dialog = await openList();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Forget logs' }));
    const row = dialog.querySelector<HTMLElement>('[data-orphan="t1"]')!;
    expect(row.querySelector('[data-orphan-forget-confirm]')).toHaveTextContent(/Nothing on This computer is touched/);
    expect(api.windows.forgetOrphan).not.toHaveBeenCalled();
    fireEvent.click(within(row).getByRole('button', { name: 'Forget window' }));
    await flush();
    expect(api.windows.forgetOrphan).toHaveBeenCalledWith('t1');
    expect(dialog.querySelector('[data-orphan="t1"]')).toBeNull();
    // Cancelling the confirm forgets nothing.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Forget Claude in api' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep' }));
    expect(api.windows.forgetOrphan).toHaveBeenCalledTimes(1);
  });
});

