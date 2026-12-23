// @vitest-environment jsdom
/**
 * First-class hosts in the renderer (step 3c): the host chip draws the host's code, hue and state (never by hue
 * alone), the Hosts dialog shows its data states and per-host actions with keyboard-safe confirms and focus, and
 * the store never lets a slow answer overwrite a newer one. Add host lists a host without connecting it; Edit address
 * shows main's preview and changes nothing until the user confirms it (package H5). Remove takes a host added by
 * mistake off the list behind a deliberate confirm, and is disabled, saying why, while anything uses the host.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { HostEditPreview, HostInfo } from '@shared/hosts';

const api = vi.hoisted(() => {
  const fake = {
    hosts: {
      list: vi.fn(),
      connect: vi.fn(),
      disconnect: vi.fn(),
      rename: vi.fn(),
      add: vi.fn(),
      previewEdit: vi.fn(),
      edit: vi.fn(),
      remove: vi.fn(),
    },
    events: { onHostsChanged: vi.fn(), onProjectsChanged: vi.fn() },
    openDiagnostics: vi.fn(),
  };
  (globalThis as unknown as { window: Record<string, unknown> }).window.api = fake;
  return fake;
});

import type { ProjectInfo } from '@shared/ipc/channels';
import { useProjectsStore } from '../providerClient';
import { TooltipProvider } from '../ui';
import { HostChip, hostStateText, ProjectHostChip, shortDuration } from './HostChip';
import { HostsDialog } from './HostsDialog';
import { CONFIRM_ARM_MS } from './HostAddressForms';
import { initHostsSync, useHostsStore } from './hostsStore';
import { matchHostsShortcut, useHostsShortcut } from './useHostsShortcut';

const remoteHost = (over: Partial<HostInfo> = {}): HostInfo => ({
  hostId: 'h1',
  kind: 'remote',
  name: 'build',
  named: false,
  shortCode: 'bui',
  hue: 2,
  address: 'dev@build:22',
  addressFields: { user: 'dev', host: 'build', port: 22 },
  target: 'dev@build.example.com:22',
  identityFile: null,
  state: 'connected',
  detail: null,
  since: null,
  projectIds: ['p1', 'p2'],
  uses: { windows: 0, orphanWindows: 0, pins: 0, notes: 0 },
  added: false,
  ...over,
});

const localHost: HostInfo = {
  hostId: 'local',
  kind: 'local',
  name: 'This computer',
  named: false,
  shortCode: 'loc',
  hue: null,
  address: null,
  addressFields: null,
  target: null,
  identityFile: null,
  state: 'connected',
  detail: null,
  since: null,
  projectIds: ['p3'],
  uses: null,
  added: false,
};

const project = (id: string, label: string, connection: ProjectInfo['connection']): ProjectInfo =>
  ({ id, label, kind: connection.kind, connection, createdAt: '', lastActiveAt: null, runCommand: null }) as ProjectInfo;

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await act(async () => Promise.resolve());
};

const wrap = { wrapper: TooltipProvider };

beforeEach(() => {
  for (const fn of [...Object.values(api.hosts), ...Object.values(api.events)]) fn.mockReset();
  api.events.onHostsChanged.mockReturnValue(() => {});
  api.events.onProjectsChanged.mockReturnValue(() => {});
  useHostsStore.setState({ hosts: [], load: 'idle', error: null, dialogOpen: false });
  useProjectsStore.setState({
    projects: [
      project('p1', 'api', { kind: 'remote', host: 'build', user: 'dev', port: 22, remotePath: '/srv/api' }),
      project('p2', 'web', { kind: 'remote', host: 'build', user: 'dev', port: 22, remotePath: '/srv/web' }),
      project('p3', 'notes', { kind: 'local', rootPath: '/notes' }),
    ],
    activeId: null,
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('host chip', () => {
  it('connected: the short code in its identity hue with a solid border; the name says host and state', () => {
    render(<HostChip host={remoteHost()} />, wrap);
    const chip = screen.getByRole('img', { name: 'host build, connected' });
    expect(chip).toHaveTextContent('bui');
    expect(chip.className).toContain('text-host-2');
    expect(chip.className).toContain('border-solid');
    expect(chip).not.toHaveTextContent('!');
  });

  it('connecting: dotted in the warn role, no mark', () => {
    render(<HostChip host={remoteHost({ state: 'connecting' })} />, wrap);
    const chip = screen.getByRole('img', { name: 'host build, connecting' });
    expect(chip.className).toContain('border-dotted');
    expect(chip.className).toContain('border-warn');
    expect(chip).not.toHaveTextContent('!');
  });

  it.each([
    ['disconnected', 'offline'],
    ['failed', 'failed'],
  ] as const)('%s: dashed in the removed role with a leading "!", and the state in words', (state, word) => {
    render(<HostChip host={remoteHost({ state })} />, wrap);
    const chip = screen.getByRole('img', { name: `host build, ${word}` });
    expect(chip.className).toContain('border-dashed');
    expect(chip.className).toContain('border-removed');
    expect(chip).toHaveTextContent('!bui');
  });

  it('this computer is "loc" in the neutral tone', () => {
    render(<HostChip host={localHost} />, wrap);
    const chip = screen.getByRole('img', { name: 'host This computer, connected' });
    expect(chip).toHaveTextContent('loc');
    expect(chip.className).toContain('text-dim');
  });

  it('a chip with an action is a button with the same name', () => {
    const onClick = vi.fn();
    render(<HostChip host={remoteHost()} onClick={onClick} />, wrap);
    fireEvent.click(screen.getByRole('button', { name: 'host build, connected' }));
    expect(onClick).toHaveBeenCalled();
  });

  it("a project's chip is built from the project until the host list has it, then from the host", () => {
    render(<ProjectHostChip projectId="p1" />, wrap);
    expect(screen.getByRole('img', { name: 'host build' })).toHaveAttribute('data-host-state', 'unknown');
    act(() => useHostsStore.setState({ hosts: [remoteHost({ state: 'failed', shortCode: 'b2' })], load: 'ready' }));
    expect(screen.getByRole('img', { name: 'host build, failed' })).toHaveTextContent('!b2');
  });

  it('states a host with its duration or reason', () => {
    const now = Date.parse('2026-01-01T03:00:00Z');
    expect(hostStateText({ state: 'connected', detail: null, since: '2026-01-01T01:00:00Z' }, now)).toBe('Connected · 2h');
    expect(hostStateText({ state: 'connected', detail: null, since: null }, now)).toBe('Connected');
    expect(hostStateText({ state: 'failed', detail: 'auth failed', since: null }, now)).toBe('Failed · auth failed');
    expect(hostStateText({ state: 'disconnected', detail: null, since: null }, now)).toBe('Not connected');
    expect(hostStateText({ state: 'reconnecting', detail: null, since: null }, now)).toBe('Reconnecting…');
    expect([shortDuration(5_000), shortDuration(300_000), shortDuration(3 * 86_400_000)]).toEqual(['5s', '5m', '3d']);
  });
});

function openDialog(): void {
  render(<HostsDialog />, wrap);
  act(() => useHostsStore.getState().setDialogOpen(true));
}

describe('Hosts dialog', () => {
  it('shows loading while the first read is pending, then the hosts', async () => {
    let resolve: (h: HostInfo[]) => void = () => {};
    api.hosts.list.mockReturnValue(new Promise<HostInfo[]>((r) => (resolve = r)));
    openDialog();
    await flush();
    expect(screen.getByRole('status')).toHaveTextContent('Reading hosts…');
    resolve([localHost, remoteHost()]);
    await flush();
    const list = screen.getByRole('list', { name: 'Hosts' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('This computer');
    expect(rows[0]).toHaveTextContent('Always available');
    expect(within(rows[0]!).queryByRole('button', { name: /connect/i })).toBeNull();
    expect(rows[1]).toHaveTextContent('2 projects: api, web');
    expect(rows[1]).toHaveTextContent('dev@build:22 → dev@build.example.com:22');
  });

  it('says when there are no hosts', async () => {
    api.hosts.list.mockResolvedValue([]);
    openDialog();
    await flush();
    expect(screen.getByRole('status')).toHaveTextContent('No hosts yet');
  });

  it('shows a read error with Retry, which reads again', async () => {
    api.hosts.list.mockRejectedValueOnce(new Error('store locked')).mockResolvedValue([remoteHost()]);
    openDialog();
    await flush();
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Could not read the hosts');
    expect(alert).toHaveTextContent('store locked');
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await flush();
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
  });

  it('Connect connects the host and announces it; a project that fails is named', async () => {
    api.hosts.list.mockResolvedValue([remoteHost({ state: 'disconnected' })]);
    let answer: (r: { projectIds: string[]; failures: never[] }) => void = () => {};
    api.hosts.connect
      .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
      .mockResolvedValueOnce({
        projectIds: ['p1', 'p2'],
        failures: [{ projectId: 'p2', message: 'permission denied' }],
      });
    openDialog();
    await flush();
    // A click focuses the button in a browser (jsdom's fireEvent does not).
    const action = screen.getByRole('button', { name: 'Connect build' });
    action.focus();
    fireEvent.click(action);
    await flush();
    // Busy: the same element, inert by aria-disabled and never `disabled` (a browser blurs a
    // focused button that becomes disabled, and the dialog would move focus to Done).
    expect(action).toBeInTheDocument();
    expect(action).toHaveAttribute('aria-disabled', 'true');
    expect(action).not.toBeDisabled();
    expect(action).toHaveTextContent('Connecting…');
    fireEvent.click(action);
    expect(api.hosts.connect).toHaveBeenCalledTimes(1);
    answer({ projectIds: ['p1', 'p2'], failures: [] });
    await flush();
    expect(api.hosts.connect).toHaveBeenCalledWith('h1');
    expect(document.querySelector('[data-hosts-announcement]')).toHaveTextContent('Connected build');
    // Focus stays on the row's action through the busy state.
    expect(document.activeElement).toBe(action);
    expect(action).toHaveAccessibleName('Connect build');
    fireEvent.click(screen.getByRole('button', { name: 'Connect build' }));
    await flush();
    expect(screen.getByRole('alert')).toHaveTextContent('Could not connect web: permission denied');
  });

  it('a failed host offers Reconnect', async () => {
    api.hosts.list.mockResolvedValue([remoteHost({ state: 'failed', detail: 'auth failed' })]);
    openDialog();
    await flush();
    expect(screen.getByText('Failed · auth failed')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reconnect build' })).toBeInTheDocument();
  });

  it('Show in Logs opens Logs on that host\'s errors and warnings and keeps the dialog open (package 15)', async () => {
    api.hosts.list.mockResolvedValue([localHost, remoteHost()]);
    api.openDiagnostics.mockReset().mockResolvedValue(undefined);
    openDialog();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Show in Logs: build' }));
    expect(api.openDiagnostics).toHaveBeenCalledWith({ levels: ['error', 'warn'], host: { id: 'h1', name: 'build' } });
    expect(useHostsStore.getState().dialogOpen).toBe(true);
  });

  it('Disconnect says what it does first; Keep connected is focused and cancels; Disconnect then disconnects', async () => {
    api.hosts.list.mockResolvedValue([remoteHost()]);
    api.hosts.disconnect.mockResolvedValue({ projectIds: ['p1', 'p2'], failures: [] });
    openDialog();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect build' }));
    await flush();
    expect(api.hosts.disconnect).not.toHaveBeenCalled();
    expect(document.querySelector('[data-host-disconnect-note]')).toHaveTextContent(
      'Its 2 projects disconnect. Agent sessions and terminals keep running on the host',
    );
    const keep = screen.getByRole('button', { name: 'Keep build connected' });
    expect(document.activeElement).toBe(keep);
    fireEvent.click(keep);
    await flush();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Disconnect build' }));
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect build' }));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    await flush();
    expect(api.hosts.disconnect).toHaveBeenCalledWith('h1');
  });

  it('rename: Enter saves and returns focus to Rename; Escape cancels and keeps the dialog open', async () => {
    api.hosts.list.mockResolvedValue([remoteHost()]);
    api.hosts.rename.mockResolvedValue(remoteHost({ name: 'GPU rig', named: true }));
    openDialog();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Rename build' }));
    await flush();
    let field = screen.getByRole('textbox', { name: 'Name for build' });
    expect(document.activeElement).toBe(field);
    fireEvent.keyDown(field, { key: 'Escape' });
    await flush();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(useHostsStore.getState().dialogOpen).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Rename build' }));

    fireEvent.click(screen.getByRole('button', { name: 'Rename build' }));
    await flush();
    field = screen.getByRole('textbox', { name: 'Name for build' });
    fireEvent.change(field, { target: { value: 'GPU rig' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    await flush();
    expect(api.hosts.rename).toHaveBeenCalledWith('h1', 'GPU rig');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(document.querySelector('[data-hosts-announcement]')).toHaveTextContent('Renamed to GPU rig');
  });

  it('a refused rename keeps the field open with the reason', async () => {
    api.hosts.list.mockResolvedValue([remoteHost()]);
    api.hosts.rename.mockRejectedValue(new Error('a host name is at most 64 characters'));
    openDialog();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Rename build' }));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await flush();
    expect(screen.getByRole('textbox', { name: 'Name for build' })).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent('at most 64 characters');
  });
});

describe('Add host and Edit address (package H5)', () => {
  const fill = (name: string | RegExp, value: string): void => {
    fireEvent.change(screen.getByRole('textbox', { name }), { target: { value } });
  };

  it('Add host lists a host without connecting it, then returns focus to Add host', async () => {
    api.hosts.list.mockResolvedValue([remoteHost()]);
    api.hosts.add.mockResolvedValue(remoteHost({ hostId: 'h2', name: 'gpu', projectIds: [] }));
    openDialog();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Add host…' }));
    await flush();
    const form = screen.getByRole('region', { name: 'Add host' });
    expect(document.activeElement).toBe(within(form).getByRole('textbox', { name: 'Host' }));
    expect(within(form).getByText(/does not connect it/)).toBeInTheDocument();
    const submit = within(form).getByRole('button', { name: 'Add host' });
    expect(submit).toBeDisabled(); // host and user are required
    fill('Host', ' gpu.example.com ');
    fill('User', 'ops');
    fill(/^Port/, '70000');
    expect(within(form).getByText('Use a number, 1 to 65535.')).toBeInTheDocument();
    expect(submit).toBeDisabled();
    fill(/^Port/, '');
    fill(/^Key file/, '~/.ssh/gpu');
    fireEvent.click(submit);
    await flush();
    expect(api.hosts.add).toHaveBeenCalledWith(null, {
      user: 'ops',
      host: 'gpu.example.com',
      port: 22,
      identityPath: '~/.ssh/gpu',
    });
    expect(api.hosts.connect).not.toHaveBeenCalled();
    expect(screen.queryByRole('region', { name: 'Add host' })).toBeNull();
    expect(document.querySelector('[data-hosts-announcement]')).toHaveTextContent('Added gpu. It is not connected.');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add host…' }));
  });

  it('a refused add keeps the form with the reason; Escape cancels it and keeps the dialog', async () => {
    api.hosts.list.mockResolvedValue([remoteHost()]);
    api.hosts.add.mockRejectedValue(new Error('dev@build:22 is already the host build'));
    openDialog();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Add host…' }));
    await flush();
    fill('Host', 'build');
    fill('User', 'dev');
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'User' }), { key: 'Enter' });
    await flush();
    expect(screen.getByRole('alert')).toHaveTextContent('already the host build');
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Host' }), { key: 'Escape' });
    await flush();
    expect(screen.queryByRole('region', { name: 'Add host' })).toBeNull();
    expect(useHostsStore.getState().dialogOpen).toBe(true);
  });

  it('with no host yet, the empty state offers Add host…', async () => {
    api.hosts.list.mockResolvedValue([]);
    openDialog();
    await flush();
    fireEvent.click(within(screen.getByRole('status')).getByRole('button', { name: 'Add host…' }));
    await flush();
    expect(screen.getByRole('region', { name: 'Add host' })).toBeInTheDocument();
  });

  it('a host with no project has no Connect and says how to connect it', async () => {
    api.hosts.list.mockResolvedValue([remoteHost({ projectIds: [], state: 'disconnected' })]);
    openDialog();
    await flush();
    expect(screen.queryByRole('button', { name: 'Connect build' })).toBeNull();
    expect(screen.getByText('No projects yet. Add a project on this host to connect it.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit the address of build' })).toBeInTheDocument();
  });

  /** Wait until the preview's confirm is armed. */
  const armed = async (): Promise<void> => {
    await act(() => new Promise((resolve) => setTimeout(resolve, CONFIRM_ARM_MS + 30)));
  };

  const openPreview = async (): Promise<HTMLElement> => {
    api.hosts.list.mockResolvedValue([remoteHost()]);
    api.hosts.previewEdit.mockResolvedValue(preview());
    api.hosts.edit.mockResolvedValue({ host: remoteHost(), projectIds: ['p1', 'p2'], disconnected: ['p1', 'p2'] });
    openDialog();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Edit the address of build' }));
    await flush();
    fill('Host', 'build2');
    // Enter in a field asks for the preview.
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Host' }), { key: 'Enter' });
    await flush();
    return document.querySelector('[data-host-edit-preview]') as HTMLElement;
  };

  it('B1: two Enter presses in a row never apply: the second lands on Back, not on the confirm', async () => {
    const card = await openPreview();
    expect(card).not.toBeNull();
    // The second Enter goes to the focused control: activating it (what Enter does on a button) returns to the form.
    const focused = document.activeElement as HTMLElement;
    expect(focused).toHaveTextContent('Back');
    fireEvent.keyDown(focused, { key: 'Enter' });
    fireEvent.click(focused);
    await flush();
    expect(api.hosts.edit).not.toHaveBeenCalled();
    expect(document.querySelector('[data-host-edit-preview]')).toBeNull();
  });

  it('B1: a held Enter (repeats) never applies, and the confirm does nothing until the preview was on screen', async () => {
    const card = await openPreview();
    const confirm = within(card).getByRole('button', { name: 'Disconnect and change' });
    // Reached at once (a click, or a key that lands on it immediately): inert.
    fireEvent.click(confirm);
    await flush();
    expect(api.hosts.edit).not.toHaveBeenCalled();
    await armed();
    // A repeated keydown is refused its default action (the click a held key would make) and applies nothing.
    confirm.focus();
    expect(fireEvent.keyDown(confirm, { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(card, { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(confirm, { key: ' ', repeat: true })).toBe(false); // a held Space too
    await flush();
    expect(api.hosts.edit).not.toHaveBeenCalled();
    // A held Enter in the form never asks twice either.
    fireEvent.click(within(card).getByRole('button', { name: 'Back' }));
    await flush();
    api.hosts.previewEdit.mockClear();
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Host' }), { key: 'Enter', repeat: true });
    await flush();
    expect(api.hosts.previewEdit).not.toHaveBeenCalled();
  });

  it('B1: an armed preview left with Back and reviewed again is inert again: an immediate click applies nothing', async () => {
    let card = await openPreview();
    await armed();
    fireEvent.click(within(card).getByRole('button', { name: 'Back' }));
    await flush();
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Host' }), { key: 'Enter' });
    await flush();
    card = document.querySelector('[data-host-edit-preview]') as HTMLElement;
    const confirm = within(card).getByRole('button', { name: 'Disconnect and change' });
    expect(confirm).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(confirm);
    await flush();
    expect(api.hosts.edit).not.toHaveBeenCalled();
  });

  it('B1: a deliberate click on the armed confirm applies the edit', async () => {
    const card = await openPreview();
    await armed();
    const confirm = within(card).getByRole('button', { name: 'Disconnect and change' });
    expect(confirm).not.toHaveAttribute('aria-disabled');
    fireEvent.click(confirm);
    await flush();
    expect(api.hosts.edit).toHaveBeenCalledWith('h1', { user: 'dev', host: 'build2', port: 22 }, 'tok');
  });

  const preview = (over: Partial<HostEditPreview> = {}): HostEditPreview => ({
    hostId: 'h1',
    from: 'dev@build:22',
    to: 'ops@build2:2200',
    outcome: 'new-identity',
    joins: null,
    projects: [
      { projectId: 'p1', from: 'dev@build:22', to: 'ops@build2:2200' },
      { projectId: 'p2', from: 'dev@build:22', to: 'ops@build2:2200' },
    ],
    disconnects: ['p1', 'p2'],
    token: 'tok',
    ...over,
  });

  it('Edit address: the form starts from the address, the preview names what changes, and only the confirm applies it', async () => {
    api.hosts.list.mockResolvedValue([remoteHost()]);
    api.hosts.previewEdit.mockResolvedValue(preview());
    api.hosts.edit.mockResolvedValue({
      host: remoteHost({ address: 'ops@build2:2200', state: 'disconnected' }),
      projectIds: ['p1', 'p2'],
      disconnected: ['p1', 'p2'],
    });
    openDialog();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Edit the address of build' }));
    await flush();
    expect(screen.getByRole('textbox', { name: 'Host' })).toHaveValue('build');
    expect(screen.getByRole('textbox', { name: 'User' })).toHaveValue('dev');
    expect(screen.getByRole('textbox', { name: /^Port/ })).toHaveValue('22');
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Host' }));
    // No action competes with the open form.
    expect(screen.queryByRole('button', { name: 'Disconnect build' })).toBeNull();
    fill('Host', 'build2');
    fill('User', 'ops');
    fill(/^Port/, '2200');
    fireEvent.click(screen.getByRole('button', { name: 'Review change' }));
    await flush();
    expect(api.hosts.previewEdit).toHaveBeenCalledWith('h1', { user: 'ops', host: 'build2', port: 2200 });
    // Reviewing changes nothing: main is asked only for the preview.
    expect(api.hosts.edit).not.toHaveBeenCalled();
    const card = document.querySelector('[data-host-edit-preview]') as HTMLElement;
    expect(card).toHaveTextContent('Change the address of build to ops@build2:2200?');
    expect(card).toHaveTextContent('keeps its name and colour');
    const changes = within(card).getByRole('list', { name: 'Projects that change' });
    expect(within(changes).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'api: dev@build:22 → ops@build2:2200',
      'web: dev@build:22 → ops@build2:2200',
    ]);
    expect(card.querySelector('[data-host-edit-disconnects]')).toHaveTextContent(
      '2 connected projects disconnect first. Agent sessions and terminals keep running on dev@build:22.',
    );
    expect(card).toHaveTextContent('ask for approval again');
    const confirm = within(card).getByRole('button', { name: 'Disconnect and change' });
    // Focus lands on the safe control; the confirm is inert until the preview has been on screen a moment.
    expect(document.activeElement).toBe(within(card).getByRole('button', { name: 'Back' }));
    expect(confirm).toHaveAttribute('aria-disabled', 'true');
    // Back returns to the form, still unapplied.
    fireEvent.click(within(card).getByRole('button', { name: 'Back' }));
    await flush();
    expect(api.hosts.edit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Review change' }));
    await flush();
    await armed();
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect and change' }));
    await flush();
    expect(api.hosts.edit).toHaveBeenCalledWith('h1', { user: 'ops', host: 'build2', port: 2200 }, 'tok');
    expect(document.querySelector('[data-host-edit-preview]')).toBeNull();
    expect(document.querySelector('[data-hosts-announcement]')).toHaveTextContent(
      'Address changed to ops@build2:2200. Connect when ready.',
    );
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Edit the address of build' }));
  });

  it('a host with nothing open changes with a plain confirm; joining another host says so', async () => {
    api.hosts.list.mockResolvedValue([remoteHost({ state: 'disconnected' })]);
    api.hosts.previewEdit.mockResolvedValue(
      preview({ disconnects: [], outcome: 'joins-host', joins: { hostId: 'h2', name: 'ci' } }),
    );
    openDialog();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Edit the address of build' }));
    await flush();
    fill('Host', 'ci');
    fireEvent.click(screen.getByRole('button', { name: 'Review change' }));
    await flush();
    const card = document.querySelector('[data-host-edit-preview]') as HTMLElement;
    expect(card).toHaveTextContent('It is the host ci: the projects move to it.');
    expect(card.querySelector('[data-host-edit-disconnects]')).toBeNull();
    expect(within(card).getByRole('button', { name: 'Change address' })).toBeInTheDocument();
  });

  it('a refused preview or edit shows the reason on the form; Escape leaves the form and keeps the dialog', async () => {
    api.hosts.list.mockResolvedValue([remoteHost()]);
    api.hosts.previewEdit.mockRejectedValueOnce(new Error('the address of build is already dev@build:22'));
    api.hosts.previewEdit.mockResolvedValueOnce(preview());
    api.hosts.edit.mockRejectedValueOnce(new Error('the host changed since this change was reviewed: review it again'));
    openDialog();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Edit the address of build' }));
    await flush();
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Host' }), { key: 'Enter' });
    await flush();
    expect(screen.getByRole('alert')).toHaveTextContent('already dev@build:22');
    fill('Host', 'build2');
    fireEvent.click(screen.getByRole('button', { name: 'Review change' }));
    await flush();
    await armed();
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect and change' }));
    await flush();
    expect(screen.getByRole('alert')).toHaveTextContent('review it again');
    expect(screen.getByRole('button', { name: 'Review change' })).toBeInTheDocument();
    expect(api.hosts.list.mock.calls.length).toBeGreaterThan(1); // re-read after the refused edit
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Host' }), { key: 'Escape' });
    await flush();
    expect(screen.queryByRole('button', { name: 'Review change' })).toBeNull();
    expect(useHostsStore.getState().dialogOpen).toBe(true);
  });
});

describe('Remove host (a host added by mistake)', () => {
  const lone = (over: Partial<HostInfo> = {}): HostInfo =>
    remoteHost({ projectIds: [], state: 'disconnected', added: true, ...over });
  const armed = async (): Promise<void> => {
    await act(() => new Promise((resolve) => setTimeout(resolve, CONFIRM_ARM_MS + 30)));
  };
  const removeButton = (): HTMLElement => screen.getByRole('button', { name: 'Remove build' });
  const openConfirm = async (): Promise<HTMLElement> => {
    api.hosts.list.mockResolvedValue([lone()]);
    openDialog();
    await flush();
    fireEvent.click(removeButton());
    await flush();
    return document.querySelector('[data-host-remove-confirm]') as HTMLElement;
  };

  it.each([
    [{ projectIds: ['p1', 'p2'], state: 'connected' as const }, '2 projects use it'],
    [{ projectIds: ['p1'] }, '1 project uses it'],
    [{ uses: { windows: 1, orphanWindows: 0, pins: 0, notes: 0 } }, '1 window remembers it'],
    [
      { uses: { windows: 0, orphanWindows: 2, pins: 0, notes: 0 } },
      '2 window records from removed projects name it; they cannot be cleared yet',
    ],
    [{ uses: { windows: 0, orphanWindows: 0, pins: 2, notes: 0 } }, '2 panels are pinned to it'],
    [{ uses: { windows: 0, orphanWindows: 0, pins: 0, notes: 3 } }, '3 notes are kept on it'],
    [{ state: 'connecting' as const }, 'it is connected'],
  ])('Remove is disabled while anything uses the host, and says why (%o)', async (over, reason) => {
    api.hosts.list.mockResolvedValue([lone(over)]);
    openDialog();
    await flush();
    const button = removeButton();
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription(`Cannot remove: ${reason}`);
    fireEvent.click(button);
    await flush();
    expect(document.querySelector('[data-host-remove-confirm]')).toBeNull();
    expect(api.hosts.remove).not.toHaveBeenCalled();
  });

  it('this computer has no Remove, nor a host listed only through its projects (it leaves with its last one)', async () => {
    api.hosts.list.mockResolvedValue([localHost, remoteHost({ added: false })]);
    openDialog();
    await flush();
    expect(screen.getByRole('button', { name: 'Edit the address of build' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull();
  });

  it('the confirm names the host, focuses Keep host, and is inert until it was on screen: an immediate click removes nothing', async () => {
    const card = await openConfirm();
    expect(card).not.toBeNull();
    expect(within(card).getByRole('heading')).toHaveTextContent('Remove build (dev@build:22)?');
    expect(document.activeElement).toBe(within(card).getByRole('button', { name: 'Keep host' }));
    const confirm = within(card).getByRole('button', { name: 'Remove host' });
    expect(confirm).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(confirm);
    await flush();
    expect(api.hosts.remove).not.toHaveBeenCalled();
  });

  it('a second Enter lands on Keep host and keeps it; focus returns to Remove', async () => {
    await openConfirm();
    const focused = document.activeElement as HTMLElement;
    expect(focused).toHaveTextContent('Keep host');
    fireEvent.keyDown(focused, { key: 'Enter' });
    fireEvent.click(focused);
    await flush();
    expect(api.hosts.remove).not.toHaveBeenCalled();
    expect(document.querySelector('[data-host-remove-confirm]')).toBeNull();
    expect(document.activeElement).toBe(removeButton());
  });

  it('a held key (repeats) never removes, even once armed', async () => {
    const card = await openConfirm();
    await armed();
    const confirm = within(card).getByRole('button', { name: 'Remove host' });
    confirm.focus();
    expect(fireEvent.keyDown(confirm, { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(confirm, { key: ' ', repeat: true })).toBe(false);
    const keep = within(card).getByRole('button', { name: 'Keep host' });
    expect(fireEvent.keyDown(keep, { key: 'Enter', repeat: true })).toBe(false);
    await flush();
    expect(api.hosts.remove).not.toHaveBeenCalled();
  });

  it('Escape keeps the host and the dialog', async () => {
    const card = await openConfirm();
    fireEvent.keyDown(card, { key: 'Escape' });
    await flush();
    expect(document.querySelector('[data-host-remove-confirm]')).toBeNull();
    expect(useHostsStore.getState().dialogOpen).toBe(true);
    expect(document.activeElement).toBe(removeButton());
    expect(api.hosts.remove).not.toHaveBeenCalled();
  });

  it('a deliberate click on the armed confirm removes it with the address shown; it leaves the list', async () => {
    const card = await openConfirm();
    await armed();
    api.hosts.remove.mockResolvedValue(undefined);
    // Another host stays listed, so the dialog keeps its "Add host…" button.
    api.hosts.list.mockResolvedValue([remoteHost({ hostId: 'h2', name: 'ci', address: 'dev@ci:22' })]);
    fireEvent.click(within(card).getByRole('button', { name: 'Remove host' }));
    await flush();
    expect(api.hosts.remove).toHaveBeenCalledWith('h1', 'dev@build:22');
    expect(screen.queryByRole('listitem', { name: /^build/ })).toBeNull();
    expect(document.querySelector('[data-hosts-announcement]')).toHaveTextContent('Removed build.');
    // The row that had focus is gone: focus goes to Add host, never to the document body.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add host…' }));
  });

  it("main's refusal changes nothing and is shown in the row", async () => {
    const card = await openConfirm();
    await armed();
    api.hosts.remove.mockRejectedValue(new Error('a project uses this host: it was not removed'));
    const reads = api.hosts.list.mock.calls.length;
    fireEvent.click(within(card).getByRole('button', { name: 'Remove host' }));
    await flush();
    expect(document.querySelector('[data-host-remove-confirm]')).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('Could not remove build: a project uses this host');
    expect(api.hosts.list).toHaveBeenCalledTimes(reads + 1); // re-read after the refusal, so the row shows why
  });
});

describe('host list sync', () => {
  it('re-reads on a host or project change, and a slow answer never overwrites a newer one', async () => {
    const answers: Array<(h: HostInfo[]) => void> = [];
    api.hosts.list.mockImplementation(() => new Promise<HostInfo[]>((r) => answers.push(r)));
    const off = initHostsSync();
    const onHosts = api.events.onHostsChanged.mock.calls[0]![0] as () => void;
    const onProjects = api.events.onProjectsChanged.mock.calls[0]![0] as () => void;
    onHosts();
    onProjects();
    expect(answers).toHaveLength(3);
    answers[2]!([remoteHost({ name: 'newest' })]);
    await flush();
    answers[0]!([remoteHost({ name: 'oldest' })]);
    answers[1]!([remoteHost({ name: 'older' })]);
    await flush();
    expect(useHostsStore.getState().hosts.map((h) => h.name)).toEqual(['newest']);
    off();
  });
});

describe('Hosts shortcut', () => {
  const key = (over: Partial<KeyboardEventInit> = {}): KeyboardEventInit => ({
    key: 'H',
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: true,
    repeat: false,
    ...over,
  });

  it('is primary+Shift+H only', () => {
    const k = (o: Partial<KeyboardEventInit>) => key(o) as Required<Pick<KeyboardEventInit, 'key'>> & KeyboardEventInit;
    expect(matchHostsShortcut(k({ metaKey: true }) as never, true)).toBe(true);
    expect(matchHostsShortcut(k({ ctrlKey: true }) as never, false)).toBe(true);
    expect(matchHostsShortcut(k({ ctrlKey: true }) as never, true)).toBe(false);
    expect(matchHostsShortcut(k({ metaKey: true, shiftKey: false }) as never, true)).toBe(false);
    expect(matchHostsShortcut(k({ metaKey: true, repeat: true }) as never, true)).toBe(false);
    expect(matchHostsShortcut(k({ metaKey: true, altKey: true }) as never, true)).toBe(false);
  });

  function Shortcut(): null {
    useHostsShortcut();
    return null;
  }

  it('opens the dialog from anywhere but a text input', () => {
    const primary = navigator.platform.toUpperCase().includes('MAC') ? { metaKey: true } : { ctrlKey: true };
    render(
      <>
        <Shortcut />
        <input aria-label="rename" />
      </>,
    );
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'rename' }), key(primary));
    expect(useHostsStore.getState().dialogOpen).toBe(false);
    fireEvent.keyDown(document.body, key(primary));
    expect(useHostsStore.getState().dialogOpen).toBe(true);
  });
});
