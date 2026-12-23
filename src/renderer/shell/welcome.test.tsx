// @vitest-environment jsdom
/** Package 17 of docs/design/ui-ux-revamp.md: the first-run welcome and setup check. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { SetupCheckResult } from '@shared/setupCheck';

// AppShell's other wiring is out of scope here (as in appShellCallbackOpen.test.tsx).
vi.mock('../providerClient', async (importActual) => ({
  ...(await importActual<typeof import('../providerClient')>()),
  initProjectsSync: () => () => undefined,
  initSessionSync: () => () => undefined,
}));
vi.mock('../settings', async (importActual) => ({
  ...(await importActual<typeof import('../settings')>()),
  initSettingsSync: () => () => undefined,
  SettingsDialog: () => null,
}));
vi.mock('../workspace/panelDataSync', () => ({ initPanelDataSync: () => () => undefined }));
vi.mock('./ProjectTabs', () => ({ ProjectTabs: () => null }));
vi.mock('./StatusRegion', () => ({ StatusRegion: () => null }));

import { useProjectsStore } from '../providerClient';
import { useSettingsStore } from '../settings';
import { TooltipProvider } from '../ui';
import { installFakeLocalStorage, removeFakeLocalStorage } from '../testing/dockviewHarness';
import { AppShell } from './AppShell';
import { Welcome, toolLine } from './Welcome';
import { useAddProjectStore } from './addProject';
import { resetWelcomeForTest, shouldShowWelcome, useWelcomeStore, WELCOME_DISMISSED_KEY } from './welcomeStore';

const RESULT: SetupCheckResult = {
  tools: [
    { name: 'git', path: '/usr/bin/git' },
    { name: 'tmux', path: null },
    { name: 'br', path: null },
    { name: 'claude', path: '/opt/homebrew/bin/claude' },
    { name: 'codex', path: null },
    { name: 'pi', path: '/Users/me/.local/bin/pi' },
  ],
  pathDirs: 7,
};

let check: ReturnType<typeof vi.fn>;
let openDialog: ReturnType<typeof vi.fn>;

const flush = (): Promise<void> =>
  act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

beforeEach(() => {
  installFakeLocalStorage();
  resetWelcomeForTest();
  useAddProjectStore.setState({ remoteOpen: false });
  check = vi.fn(async () => RESULT);
  openDialog = vi.fn(async () => null);
  (window as unknown as { api: unknown }).api = {
    setup: { check },
    projects: { openDialog },
    events: { onCallbackOpen: () => () => undefined },
  };
  useSettingsStore.setState({ settings: { ...useSettingsStore.getState().settings, terminalBackend: 'control-mode' } });
});
afterEach(() => {
  cleanup();
  useProjectsStore.setState({ projects: [], activeId: null, loaded: false });
  delete (window as unknown as { api?: unknown }).api;
  removeFakeLocalStorage();
});

const rows = () =>
  within(screen.getByRole('list', { name: 'Setup check' }))
    .getAllByRole('listitem')
    .map((li) => [li.dataset['setupTool'], li.dataset['setupTone']]);

describe('when the welcome shows', () => {
  it('only once main has listed no projects, and not after the user hid it', () => {
    expect(shouldShowWelcome(true, 0, false)).toBe(true);
    expect(shouldShowWelcome(false, 0, false)).toBe(false); // the list has not arrived: no flash on startup
    expect(shouldShowWelcome(true, 1, false)).toBe(false);
    expect(shouldShowWelcome(true, 0, true)).toBe(false);
  });

  it('takes the workbench place in the shell, and gives it back once a project exists', async () => {
    render(
      <AppShell>
        <div data-testid="workbench" />
      </AppShell>,
    );
    expect(screen.getByTestId('workbench')).toBeInTheDocument();
    act(() => useProjectsStore.setState({ loaded: true, projects: [] }));
    await flush();
    expect(screen.getByRole('main', { name: 'Welcome to Agent Cockpit' })).toBeInTheDocument();
    expect(screen.queryByTestId('workbench')).toBeNull();
    act(() =>
      useProjectsStore.setState({
        projects: [{ id: 'p1', label: 'a', kind: 'local', connection: { kind: 'local', rootPath: '/a' } }] as never,
      }),
    );
    expect(screen.getByTestId('workbench')).toBeInTheDocument();
  });

  it('remembers being hidden under its own key, read again by a new window', async () => {
    useProjectsStore.setState({ loaded: true, projects: [] });
    render(
      <AppShell>
        <div data-testid="workbench" />
      </AppShell>,
    );
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Hide this welcome' }));
    expect(screen.getByTestId('workbench')).toBeInTheDocument();
    expect(localStorage.getItem(WELCOME_DISMISSED_KEY)).toBe('1');
    resetWelcomeForTest(); // a new window reads the stored choice
    expect(useWelcomeStore.getState().dismissed).toBe(true);
  });
});

describe('the welcome', () => {
  const renderWelcome = () => render(<Welcome />, { wrapper: TooltipProvider });

  it('starts on its first action and lists every tool with what it means', async () => {
    let resolve!: (r: SetupCheckResult) => void;
    check.mockImplementationOnce(() => new Promise<SetupCheckResult>((r) => (resolve = r)));
    renderWelcome();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Choose folder…' }));
    expect(screen.getByRole('status')).toHaveTextContent('Looking for tools…');
    await act(async () => resolve(RESULT));
    expect(rows()).toEqual([
      ['git', 'found'],
      ['tmux', 'needed'], // control mode starts terminals with tmux
      ['br', 'optional'],
      ['claude', 'found'],
      ['codex', 'optional'],
      ['pi', 'found'],
    ]);
    expect(screen.getByText('/usr/bin/git')).toBeInTheDocument();
    expect(screen.getByText(/Not found · terminals cannot start without it/)).toBeInTheDocument();
    expect(document.querySelector('[data-setup-announcement]')).toHaveTextContent('Setup check: 3 of 6 tools found');
  });

  it('calls tmux optional under Cockpit mux', async () => {
    useSettingsStore.setState({ settings: { ...useSettingsStore.getState().settings, terminalBackend: 'cockpit-mux' } });
    renderWelcome();
    await flush();
    expect(rows()[1]).toEqual(['tmux', 'optional']);
    expect(toolLine('tmux', true, 'cockpit-mux').text).toBe('Found · used only by the tmux terminal backends');
  });

  it('checks again on request, keeping the list on screen meanwhile', async () => {
    renderWelcome();
    await flush();
    expect(check).toHaveBeenCalledTimes(1);
    let resolve!: (r: SetupCheckResult) => void;
    check.mockImplementationOnce(() => new Promise<SetupCheckResult>((r) => (resolve = r)));
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(check).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: 'Checking…' })).toBeDisabled();
    expect(screen.getByRole('list', { name: 'Setup check' })).toHaveAttribute('aria-busy', 'true');
    await act(async () => resolve({ ...RESULT, tools: RESULT.tools.map((t) => ({ ...t, path: '/x/' + t.name })) }));
    expect(rows().every(([, tone]) => tone === 'found')).toBe(true);
  });

  it('says when the check could not run, with Retry', async () => {
    check.mockRejectedValueOnce(new Error('no bridge'));
    renderWelcome();
    await flush();
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Could not run the setup check');
    expect(alert).toHaveTextContent('no bridge');
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await flush();
    expect(rows()).toHaveLength(6);
  });

  it('"Choose folder…" asks main for a folder and adds nothing when cancelled', async () => {
    renderWelcome();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Choose folder…' }));
    await flush();
    expect(openDialog).toHaveBeenCalledTimes(1);
  });

  it('"Choose folder…" adds the folder as a local project and switches to it', async () => {
    const add = vi.fn(async () => ({ id: 'new' }));
    const activate = vi.fn(async () => undefined);
    useProjectsStore.setState({ add, activate } as never);
    openDialog.mockResolvedValueOnce('/Users/me/work/service-two/');
    renderWelcome();
    fireEvent.click(screen.getByRole('button', { name: 'Choose folder…' }));
    await flush();
    await flush();
    expect(add).toHaveBeenCalledWith({ label: 'service-two', connection: { kind: 'local', rootPath: '/Users/me/work/service-two/' } });
    expect(activate).toHaveBeenCalledWith('new');
  });

  it('"Add host…" opens the remote project dialog', async () => {
    renderWelcome();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Add host…' }));
    expect(useAddProjectStore.getState().remoteOpen).toBe(true);
  });
});
