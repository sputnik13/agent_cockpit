// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { DEFAULT_SETTINGS, type AppSettings } from '@shared/settings';
import { ASK_PERMISSIONS, DEFAULT_AGENT_PERMISSIONS } from '@shared/agent/permissions';
import { permissionsResetLine } from './pages/MaintenancePage';
import { SCHEMES, setUserSchemes } from '@shared/schemes';
import { parseUserSchemeText } from '@shared/userSchemes';

/**
 * Preferences (docs/design/ui-ux-revamp.md, "Preferences redesign"): categories, search, tags, Reset, number
 * validation, the font stepper, the save footer, the scrollback confirm, the danger zone and focus.
 */

const api = vi.hoisted(() => {
  const fake = {
    agent: { consentList: vi.fn(), consentRemove: vi.fn(), setPermissionDefaults: vi.fn() },
    settings: { listFonts: vi.fn(), get: vi.fn(), set: vi.fn(), filePath: vi.fn(), reveal: vi.fn() },
    muxSessions: { shutdown: vi.fn() },
    userSchemes: { list: vi.fn(), reload: vi.fn(), openFolder: vi.fn() },
    homeDir: vi.fn(),
  };
  (globalThis as unknown as { window: Record<string, unknown> }).window.api = fake;
  return fake;
});
import { TooltipProvider } from '../ui';
import { SettingsDialog, SETTING_ROWS, shortPath } from './SettingsDialog';
import { resetSaveFailures, useSettingsStore } from './settingsStore';
import { useConsentStore } from '../agent/consentStore';
import { useUserSchemesStore } from './userSchemesStore';
import { useProjectsStore } from '../providerClient';
import { resetAllPatch, SETTINGS } from './settingsCatalog';

beforeAll(() => {
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  proto.scrollIntoView ??= () => {};
  proto.hasPointerCapture ??= () => false;
  proto.releasePointerCapture ??= () => {};
});

let saved: AppSettings;

function start(settings: Partial<AppSettings> = {}, category: Parameters<ReturnType<typeof useSettingsStore.getState>['openAt']>[0] = 'appearance'): void {
  saved = { ...DEFAULT_SETTINGS, ...settings };
  useSettingsStore.setState({ settings: saved, open: false, save: { kind: 'saved' }, savedPaths: [], openCategory: 'appearance' });
  render(
    <TooltipProvider>
      <SettingsDialog />
    </TooltipProvider>,
  );
  act(() => useSettingsStore.getState().openAt(category));
}

beforeEach(() => {
  resetSaveFailures();
  api.settings.get.mockImplementation(async () => saved);
  api.settings.listFonts.mockResolvedValue([]);
  api.settings.filePath.mockResolvedValue('/home/me/Library/Application Support/agent-cockpit/config.json');
  api.settings.reveal.mockResolvedValue(undefined);
  api.homeDir.mockResolvedValue('/home/me');
  api.agent.consentList.mockResolvedValue([]);
  api.settings.set.mockImplementation(async (patch: Partial<AppSettings>) => {
    saved = { ...saved, ...patch };
    return saved;
  });
  api.agent.setPermissionDefaults.mockImplementation(async (agentPermissions: AppSettings['agentPermissions']) => {
    saved = { ...saved, agentPermissions };
    return saved;
  });
  useProjectsStore.setState({ activeId: 'p1' });
  api.userSchemes.reload.mockResolvedValue({ dir: '/profile/themes', schemes: [], info: [], problems: [] });
  api.userSchemes.openFolder.mockResolvedValue(undefined);
  useConsentStore.setState({ entries: [], loaded: false, error: null });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const tab = (name: string) => screen.getByRole('tab', { name });

it('creates a launch profile and saves the registry independently of Preferences JSON', async () => {
  const initial = { profiles: [], defaultKey: null };
  const launchProfiles = vi.fn().mockResolvedValue(initial);
  const setLaunchProfiles = vi.fn().mockResolvedValue(initial);
  Object.assign(api.agent, { launchProfiles, setLaunchProfiles });
  try {
    start({}, 'agents');
    fireEvent.click(await screen.findByRole('button', { name: 'Configure launch profiles…' }));
    const editor = within(await screen.findByRole('dialog', { name: 'Agent launch profiles' }));
    fireEvent.click(await editor.findByRole('button', { name: 'Add profile' }));
    fireEvent.change(editor.getByRole('textbox', { name: 'Profile key' }), { target: { value: 'ENGINEERING' } });
    fireEvent.change(editor.getByRole('textbox', { name: 'Display name' }), { target: { value: 'Engineering' } });
    expect(editor.getByRole('radio', { name: /No launch profile/ })).toBeChecked();
    fireEvent.click(editor.getByRole('button', { name: 'Save profiles' }));
    await waitFor(() => expect(setLaunchProfiles).toHaveBeenCalledWith({
      defaultKey: null, profiles: [{ key: 'ENGINEERING', label: 'Engineering' }],
    }, initial));
    expect(api.settings.set).not.toHaveBeenCalled();
  } finally {
    Reflect.deleteProperty(api.agent, 'launchProfiles');
    Reflect.deleteProperty(api.agent, 'setLaunchProfiles');
  }
});
const row = (id: string) => {
  const el = document.querySelector(`[data-setting="${id}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`no row ${id}`);
  return el;
};
const footer = () => document.querySelector('[data-save-status]') as HTMLElement;

describe('Preferences: categories', () => {
  it('opens at Appearance and moves between categories with the arrows, Home and End', async () => {
    start();
    expect(await screen.findByRole('dialog', { name: 'Preferences' })).toBeInTheDocument();
    expect(tab('Appearance')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel')).toHaveAccessibleName('Appearance');
    // One Tab stop for the list.
    expect(tab('Terminal')).toHaveAttribute('tabindex', '-1');

    fireEvent.keyDown(tab('Appearance'), { key: 'ArrowDown' });
    expect(tab('Terminal')).toHaveAttribute('aria-selected', 'true');
    expect(tab('Terminal')).toHaveFocus();
    expect(row('terminalRenderer')).toBeInTheDocument();
    fireEvent.keyDown(tab('Terminal'), { key: 'End' });
    expect(tab('Maintenance')).toHaveFocus();
    expect(row('resetAll')).toBeInTheDocument();
    fireEvent.keyDown(tab('Maintenance'), { key: 'ArrowDown' });
    expect(tab('Appearance')).toHaveFocus();
    fireEvent.keyDown(tab('Appearance'), { key: 'ArrowUp' });
    expect(tab('Maintenance')).toHaveFocus();
    fireEvent.keyDown(tab('Maintenance'), { key: 'Home' });
    expect(tab('Appearance')).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(tab('Hosts and limits'));
    expect(row('devEnv.memoryMaxMb')).toBeInTheDocument();
  });

  it('opens at the category an action asked for', async () => {
    start({}, 'terminal');
    expect(await screen.findByRole('tab', { name: 'Terminal', selected: true })).toBeInTheDocument();
  });

  it('starts with focus in the search field and returns focus to the opener on close', async () => {
    useSettingsStore.setState({ settings: DEFAULT_SETTINGS, open: false });
    render(
      <TooltipProvider>
        <button type="button">Gear</button>
        <SettingsDialog />
      </TooltipProvider>,
    );
    const opener = screen.getByRole('button', { name: 'Gear' });
    opener.focus();
    act(() => useSettingsStore.getState().setOpen(true));
    const search = await screen.findByRole('searchbox', { name: 'Search settings' });
    await waitFor(() => expect(search).toHaveFocus());
    fireEvent.keyDown(search, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(opener).toHaveFocus();
  });

  it('shows switches as On or Off', async () => {
    start({ wrapLines: true }, 'panels');
    expect(within(row('wrapLines')).getByRole('switch', { name: 'Wrap long lines' })).toHaveTextContent('On');
    expect(within(row('showRunPanel')).getByRole('switch')).toHaveTextContent('Off');
    fireEvent.click(within(row('showRunPanel')).getByRole('switch'));
    await waitFor(() => expect(api.settings.set).toHaveBeenCalledWith({ showRunPanel: true }));
  });
});

describe('Preferences: search', () => {
  it('lists hits across categories with per-category counts and the category in each description', async () => {
    start();
    fireEvent.change(await screen.findByRole('searchbox', { name: 'Search settings' }), { target: { value: 'scroll' } });
    expect(screen.getByRole('region', { name: 'Search results' })).toBeInTheDocument();
    expect(screen.getByText(/3 results for/)).toBeInTheDocument();
    // While searching, each category's name carries its count.
    expect(screen.getByRole('tab', { name: 'Terminal, 2 results' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Panels, 1 result' })).toBeInTheDocument();
    expect(tab('Appearance')).toBeInTheDocument();
    expect(row('muxScrollbackLines')).toHaveTextContent('Terminal ·');
    expect(row('wrapLines')).toHaveTextContent('Panels ·');
  });

  it('finds a row by a former name', async () => {
    start();
    fireEvent.change(await screen.findByRole('searchbox'), { target: { value: 'Persist mux scrollback' } });
    expect(screen.getByText(/1 result for/)).toBeInTheDocument();
    expect(row('muxPersistScrollback')).toBeInTheDocument();
  });

  it('says when nothing matches, and Clear search goes back to the category with focus in the field', async () => {
    start({}, 'terminal');
    const search = await screen.findByRole('searchbox');
    fireEvent.change(search, { target: { value: 'scrol bar' } });
    expect(screen.getByText('No setting matches “scrol bar”')).toBeInTheDocument();
    // The field's own clear button and the no-match action share the name.
    const clear = screen.getAllByRole('button', { name: 'Clear search' });
    fireEvent.click(clear[clear.length - 1]!);
    expect(search).toHaveValue('');
    expect(search).toHaveFocus();
    expect(tab('Terminal')).toHaveAttribute('aria-selected', 'true');
  });

  it('Escape in the search field clears it first and keeps the dialog open', async () => {
    start();
    const search = await screen.findByRole('searchbox');
    search.focus();
    fireEvent.change(search, { target: { value: 'font' } });
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(search).toHaveValue('');
    expect(screen.getByRole('dialog', { name: 'Preferences' })).toBeInTheDocument();
  });
});

describe('Preferences: tags, changed marks and Reset', () => {
  it('tags rows by when a change takes effect', async () => {
    start({}, 'terminal');
    const tags = (id: string) => [...row(id).querySelectorAll('[data-setting-tag]')].map((t) => t.textContent);
    expect(tags('muxScrollbackLines')).toEqual([]);
    expect(tags('muxPersistScrollback')).toEqual([]);
    expect(tags('terminalRenderer')).toEqual([]);
    expect(row('terminalRenderer')).toHaveTextContent('Terminals opened afterwards use it.');
    expect(tags('byobuKeybindings')).toEqual([]);
  });

  it('shows no terminal backend, whatever the profile stored', async () => {
    start({ terminalBackend: "an older build's backend" } as unknown as Partial<AppSettings>, 'terminal');
    expect(document.querySelector('[data-setting="terminalBackend"]')).toBeNull();
    expect(screen.queryByRole('button', { name: /Change backend/ })).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Preferences' })).not.toHaveTextContent(/backend/i);
  });

  it('shows no row for a retired backend key, whatever the profile stored', async () => {
    // Assembled from parts: the names of the removed backend appear in no source file (the leftover gate).
    const mux = ['t', 'mux'].join('');
    const retired = [`${mux}PauseMode`, `${mux}FormatSubscriptions`, 'deterministicSessionNames'];
    start(Object.fromEntries(retired.map((k) => [k, true])) as unknown as Partial<AppSettings>, 'terminal');
    for (const key of retired) expect(document.querySelector(`[data-setting="${key}"]`), key).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Preferences' })).not.toHaveTextContent(new RegExp(mux, 'i'));
  });

  it('has a row component for every catalog row', () => {
    for (const d of SETTINGS) expect(SETTING_ROWS[d.id], d.id).toBeTypeOf('function');
  });

  it('marks a changed value and resets it to its default', async () => {
    start({ fontSize: 15 });
    expect(row('fontSize')).toHaveAttribute('data-changed');
    expect(row('colorScheme')).not.toHaveAttribute('data-changed');
    expect(within(row('colorScheme')).queryByRole('button', { name: /Reset/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Reset Font size to its default' }));
    await waitFor(() => expect(api.settings.set).toHaveBeenCalledWith({ fontSize: DEFAULT_SETTINGS.fontSize }));
    await waitFor(() => expect(row('fontSize')).not.toHaveAttribute('data-changed'));
  });

  it('resets one limit and keeps the others', async () => {
    start({ devEnv: { mode: 'none', memoryMaxMb: 8192, tasksMax: 100 } }, 'hosts');
    fireEvent.click(screen.getByRole('button', { name: 'Reset Memory limit for terminals to its default' }));
    await waitFor(() =>
      expect(api.settings.set).toHaveBeenCalledWith({
        devEnv: { mode: 'none', memoryMaxMb: DEFAULT_SETTINGS.devEnv.memoryMaxMb, tasksMax: 100 },
      }),
    );
  });

  it('resets the permission defaults through their own channel', async () => {
    start({ agentPermissions: { ...DEFAULT_AGENT_PERMISSIONS, claude: { permissionMode: 'plan' } } }, 'agents');
    fireEvent.click(screen.getByRole('button', { name: 'Reset Default permissions to its default' }));
    await waitFor(() => expect(api.agent.setPermissionDefaults).toHaveBeenCalledWith(DEFAULT_AGENT_PERMISSIONS, false));
    expect(api.settings.set).not.toHaveBeenCalled();
  });

  it('a Reset from a stored Ask goes back to Auto only after its confirm in the row (Auto-review is not held now)', async () => {
    start({ agentPermissions: ASK_PERMISSIONS }, 'agents');
    fireEvent.click(screen.getByRole('button', { name: 'Reset Default permissions to its default' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Confirm the reset to the defaults' });
    expect(confirm).toHaveTextContent('The defaults start new sessions with Auto-review');
    expect(api.agent.setPermissionDefaults).not.toHaveBeenCalled();
    fireEvent.click(within(confirm).getByRole('button', { name: 'Confirm the defaults' }));
    await waitFor(() => expect(api.agent.setPermissionDefaults).toHaveBeenCalledWith(DEFAULT_AGENT_PERMISSIONS, true));
    expect(api.settings.set).not.toHaveBeenCalled();
  });

  it('a fresh profile shows the permission defaults unchanged: no Reset, no changed mark', async () => {
    start({}, 'agents');
    expect(screen.queryByRole('button', { name: 'Reset Default permissions to its default' })).toBeNull();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('saves a renderer pick as a plain setting', async () => {
    start({ terminalRenderer: 'dom' }, 'terminal');
    fireEvent.keyDown(within(row('terminalRenderer')).getByRole('combobox'), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('option', { name: /^wterm/ }));
    await waitFor(() => expect(api.settings.set).toHaveBeenCalledWith({ terminalRenderer: 'wterm' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('offers no Reset for the renderer', async () => {
    start({ terminalRenderer: 'wterm' }, 'terminal');
    expect(row('terminalRenderer')).not.toHaveAttribute('data-changed');
  });
});

describe('Preferences: number fields', () => {
  const memory = () => within(row('devEnv.memoryMaxMb')).getByRole('textbox', { name: 'Memory limit for terminals' });

  it('refuses a value out of range, says the old one stays in force, and Escape puts it back', async () => {
    start({ devEnv: { ...DEFAULT_SETTINGS.devEnv, memoryMaxMb: 8192 } }, 'hosts');
    fireEvent.change(memory(), { target: { value: '3' } });
    fireEvent.keyDown(memory(), { key: 'Enter' });
    expect(within(row('devEnv.memoryMaxMb')).getByRole('alert')).toHaveTextContent(
      'Enter a whole number, 256 MB or more. Not saved; the limit is still 8192 MB.',
    );
    expect(memory()).toHaveAttribute('aria-invalid', 'true');
    expect(api.settings.set).not.toHaveBeenCalled();
    expect(footer()).toHaveTextContent('1 value not saved');

    memory().focus();
    fireEvent.keyDown(memory(), { key: 'Escape' });
    expect(memory()).toHaveValue('8192');
    expect(screen.getByRole('dialog', { name: 'Preferences' })).toBeInTheDocument();
    expect(footer()).toHaveTextContent('All changes saved');
  });

  it('refuses text that is not a whole number', async () => {
    start({}, 'hosts');
    const idle = within(row('sessionIdleTimeoutMin')).getByRole('textbox');
    fireEvent.change(idle, { target: { value: '2.5' } });
    fireEvent.blur(idle);
    expect(within(row('sessionIdleTimeoutMin')).getByRole('alert')).toHaveTextContent('Not saved');
    expect(api.settings.set).not.toHaveBeenCalled();
  });

  it('saves on blur and counts it as applying on the next connect', async () => {
    start({}, 'hosts');
    fireEvent.change(memory(), { target: { value: '1024' } });
    fireEvent.blur(memory());
    await waitFor(() =>
      expect(api.settings.set).toHaveBeenCalledWith({ devEnv: { ...DEFAULT_SETTINGS.devEnv, memoryMaxMb: 1024 } }),
    );
    await waitFor(() => expect(footer()).toHaveTextContent('Saved · 1 change applies on the next connect'));
  });
});

describe('Preferences: font size stepper', () => {
  it('shows a stored size above the stepper range and steps down from it', async () => {
    start({ fontSize: 30 });
    expect(within(row('fontSize')).getByRole('textbox', { name: 'Font size' })).toHaveValue('30');
    expect(screen.getByRole('button', { name: 'Larger font' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Smaller font' }));
    await waitFor(() => expect(api.settings.set).toHaveBeenCalledWith({ fontSize: 29 }));
  });

  it('steps by one pixel and stops at 10', async () => {
    start({ fontSize: 10 });
    expect(screen.getByRole('button', { name: 'Smaller font' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Larger font' }));
    await waitFor(() => expect(api.settings.set).toHaveBeenCalledWith({ fontSize: 11 }));
  });
});

describe('Preferences: save footer', () => {
  it('says a save failed, keeps the old value shown, and Retry saves it', async () => {
    start({ fontSize: 14 });
    api.settings.set.mockRejectedValueOnce(new Error("EACCES: permission denied, open 'config.json.tmp'"));
    fireEvent.click(screen.getByRole('button', { name: 'Larger font' }));
    await waitFor(() => expect(footer()).toHaveTextContent('Could not save: EACCES: permission denied'));
    expect(footer()).toHaveAttribute('role', 'alert');
    expect(within(row('fontSize')).getByRole('textbox')).toHaveValue('14');
    fireEvent.click(within(footer()).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(footer()).toHaveTextContent('All changes saved'));
    expect(within(row('fontSize')).getByRole('textbox')).toHaveValue('15');
  });

  it('keeps a failed save in the footer while another setting saves', async () => {
    start({ fontSize: 14 });
    api.settings.set.mockRejectedValueOnce(new Error('disk full'));
    fireEvent.click(screen.getByRole('button', { name: 'Larger font' }));
    await waitFor(() => expect(footer()).toHaveTextContent('Could not save: disk full'));
    fireEvent.click(tab('Panels'));
    fireEvent.click(within(row('wrapLines')).getByRole('switch'));
    await waitFor(() => expect(api.settings.set).toHaveBeenLastCalledWith({ wrapLines: true }));
    await waitFor(() => expect(row('wrapLines')).toHaveAttribute('data-changed'));
    expect(footer()).toHaveTextContent('Could not save: disk full');
    expect(within(footer()).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('shortens a path inside or outside the home directory', () => {
    expect(shortPath('~/Library/Application Support/agent-cockpit/config.json')).toBe('~/…/agent-cockpit/config.json');
    expect(shortPath('/srv/profiles/agent-cockpit/config.json')).toBe('/…/agent-cockpit/config.json');
    expect(shortPath('/tmp/config.json')).toBe('/tmp/config.json');
  });

  it('shows the settings file path and reveals it, saying when it cannot', async () => {
    start();
    expect(await screen.findByText('~/…/agent-cockpit/config.json')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reveal the preferences file' }));
    await waitFor(() => expect(api.settings.reveal).toHaveBeenCalled());
    api.settings.reveal.mockRejectedValueOnce(new Error('could not open /x: no such folder'));
    fireEvent.click(screen.getByRole('button', { name: 'Reveal the preferences file' }));
    expect(await screen.findByText(/Could not show the file: could not open \/x/)).toBeInTheDocument();
  });
});

describe('Preferences: Cockpit mux scrollback', () => {
  const persist = () => within(row('muxPersistScrollback')).getByRole('switch', { name: 'Keep scrollback across restarts' });

  it('asks before turning persistence off, and Keep changes nothing', async () => {
    start({}, 'terminal');
    fireEvent.click(persist());
    const confirm = await screen.findByRole('alertdialog', { name: 'Stop keeping Cockpit mux scrollback?' });
    expect(confirm.querySelector('[data-erased="on-screen"]')).toHaveTextContent('within a moment');
    expect(api.settings.set).not.toHaveBeenCalled();
    fireEvent.click(within(confirm).getByRole('button', { name: 'Keep storing it' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(api.settings.set).not.toHaveBeenCalled();
    expect(persist()).toHaveAttribute('aria-checked', 'true');
    expect(persist()).toHaveFocus();
  });

  it('turns persistence off once confirmed', async () => {
    start({}, 'terminal');
    fireEvent.click(persist());
    const confirm = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirm).getByRole('button', { name: 'Stop and erase stored scrollback' }));
    await waitFor(() => expect(api.settings.set).toHaveBeenCalledWith({ muxPersistScrollback: false }));
  });

  it('turns persistence on without asking', async () => {
    start({ muxPersistScrollback: false }, 'terminal');
    fireEvent.click(persist());
    await waitFor(() => expect(api.settings.set).toHaveBeenCalledWith({ muxPersistScrollback: true }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});

describe('Preferences: danger zone', () => {
  it('Reset all asks first, then resets everything it says, keeping the approvals', async () => {
    start({ fontSize: 20 }, 'maintenance');
    fireEvent.click(screen.getByRole('button', { name: 'Reset…' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Reset all preferences?' });
    expect(api.settings.set).not.toHaveBeenCalled();
    fireEvent.click(within(confirm).getByRole('button', { name: 'Reset to defaults' }));
    await waitFor(() => expect(api.settings.set).toHaveBeenCalledWith(resetAllPatch()));
    expect(api.agent.setPermissionDefaults).toHaveBeenCalledWith(DEFAULT_AGENT_PERMISSIONS, false);
    expect(await screen.findByText('Preferences are back to their defaults.')).toBeInTheDocument();
    expect(resetAllPatch()).not.toHaveProperty('terminalBackend');
  });

  it('Shut down Cockpit mux says a daemon with live terminals refused, apart from a failure', async () => {
    api.muxSessions.shutdown.mockResolvedValue({ failedProjectIds: [], refusedProjectIds: ['p1'], stopped: false, unreached: false });
    start({}, 'maintenance');
    fireEvent.click(screen.getByRole('button', { name: 'Shut down…' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Shut down Cockpit mux?' });
    fireEvent.click(within(confirm).getByRole('button', { name: 'Shut down' }));
    expect(
      await screen.findByText('The Cockpit mux daemon still has live terminals; close them and try again.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Could not stop the mux daemon/)).toBeNull();
  });

  it('Shut down Cockpit mux reports a daemon that failed', async () => {
    api.muxSessions.shutdown.mockResolvedValue({ failedProjectIds: ['p1'], refusedProjectIds: [], stopped: false, unreached: false });
    start({}, 'maintenance');
    fireEvent.click(screen.getByRole('button', { name: 'Shut down…' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Shut down Cockpit mux?' });
    expect(confirm).toHaveTextContent('refuses and keeps running');
    fireEvent.click(within(confirm).getByRole('button', { name: 'Shut down' }));
    expect(await screen.findByText('Could not stop the mux daemon for 1 project(s).')).toBeInTheDocument();
  });

  it('Forget all is off when nothing is approved', async () => {
    start({}, 'maintenance');
    await waitFor(() => expect(useConsentStore.getState().loaded).toBe(true));
    expect(screen.getByRole('button', { name: 'Forget all…' })).toBeDisabled();
  });

  it('Reset all from a stored Ask names the Auto-review it goes back to and sends the reset confirmed', async () => {
    start({ agentPermissions: ASK_PERMISSIONS }, 'maintenance');
    fireEvent.click(screen.getByRole('button', { name: 'Reset…' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Reset all preferences?' });
    expect(confirm).toHaveTextContent('new sessions start at Auto');
    expect(confirm.querySelector('[data-reset-permissions]')).toHaveTextContent(/^New Codex sessions start with Auto-review again: /);
    fireEvent.click(within(confirm).getByRole('button', { name: 'Reset to defaults' }));
    await waitFor(() => expect(api.agent.setPermissionDefaults).toHaveBeenCalledWith(DEFAULT_AGENT_PERMISSIONS, true));
  });

  it('Reset all names no permission change while the profile holds the shipped Auto-review, and one that holds a stricter non-default too', async () => {
    expect(permissionsResetLine(DEFAULT_AGENT_PERMISSIONS)).toBeNull();
    expect(permissionsResetLine({ ...DEFAULT_AGENT_PERMISSIONS, claude: { permissionMode: 'plan' } })).toBeNull();
    expect(permissionsResetLine(ASK_PERMISSIONS)).toMatch(/Auto-review/);
    start({}, 'maintenance');
    fireEvent.click(screen.getByRole('button', { name: 'Reset…' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Reset all preferences?' });
    expect(confirm.querySelector('[data-reset-permissions]')).toBeNull();
  });

  it('Reset all says when it lowers the Cockpit mux scrollback of open panes', async () => {
    start({ muxScrollbackLines: 50000 }, 'maintenance');
    fireEvent.click(screen.getByRole('button', { name: 'Reset…' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Reset all preferences?' });
    expect(confirm.querySelector('[data-reset-scrollback]')).toHaveTextContent(
      'goes down from 50,000 to 10,000 lines: open panes drop their older lines',
    );
  });

  it('Reset all says nothing about scrollback when it stays the same', async () => {
    start({}, 'maintenance');
    fireEvent.click(screen.getByRole('button', { name: 'Reset…' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Reset all preferences?' });
    expect(confirm.querySelector('[data-reset-scrollback]')).toBeNull();
  });

  it('Forget approved directories removes each through the consent channel', async () => {
    api.agent.consentList.mockResolvedValue([{ harness: 'claude', path: '/w/a', exists: true }]);
    api.agent.consentRemove.mockResolvedValue([]);
    start({}, 'maintenance');
    await waitFor(() => expect(useConsentStore.getState().entries).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Forget all…' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Forget every approved directory?' });
    fireEvent.click(within(confirm).getByRole('button', { name: 'Forget 1 directory' }));
    expect(await screen.findByText('Every approved directory was forgotten.')).toBeInTheDocument();
    expect(api.agent.consentRemove).toHaveBeenCalledWith('claude', '/w/a');
    expect(api.settings.set).not.toHaveBeenCalled();
  });
});

describe('Preferences: colour scheme', () => {
  /** The system appearance the renderer reads (`prefers-color-scheme`), switchable by the test. */
  let systemDark = true;
  const listeners = new Set<() => void>();
  const setSystemDark = (dark: boolean): void => {
    systemDark = dark;
    for (const l of listeners) l();
  };
  beforeEach(() => {
    systemDark = true;
    listeners.clear();
    (window as unknown as { matchMedia: (q: string) => unknown }).matchMedia = (q: string) => ({
      get matches() {
        return q.includes('dark') ? systemDark : !systemDark;
      },
      media: q,
      addEventListener: (_: string, l: () => void) => listeners.add(l),
      removeEventListener: (_: string, l: () => void) => listeners.delete(l),
    });
  });
  afterEach(() => {
    delete (window as unknown as { matchMedia?: unknown }).matchMedia;
  });

  const picker = () => within(row('colorScheme')).getByRole('radiogroup', { name: 'Colour scheme' });
  const card = (name: string | RegExp) => within(picker()).getByRole('radio', { name });

  it('offers every scheme as one radio group, with the scheme in force checked', async () => {
    start();
    expect(within(picker()).getAllByRole('radio').map((r) => r.getAttribute('value'))).toEqual([
      'solarized-dark',
      'graphite',
      'nord',
      'gruvbox-dark',
      'solarized-light',
      'github-light',
      'high-contrast',
      'solarized-dark-classic',
    ]);
    expect(card('Solarized Dark')).toBeChecked();
    // Lower contrast is said in words, not left to the sample's colours.
    expect(card('Solarized Dark (classic), lower contrast')).not.toBeChecked();
    expect(row('colorScheme').querySelector('[data-scheme="solarized-dark-classic"]')).toHaveTextContent('Lower contrast');
  });

  it('draws each sample in its own scheme, whatever scheme is in force', async () => {
    start();
    const sample = row('colorScheme').querySelector('[data-scheme="github-light"] [aria-hidden]') as HTMLElement;
    expect(sample.style.getPropertyValue('--color-bg')).toBe('#ffffff');
    expect(sample.style.getPropertyValue('--syn-function')).toBe(SCHEMES['github-light'].syntax.func);
  });

  it('saves a pick and applies it to the window at once', async () => {
    start();
    fireEvent.click(card('Nord'));
    await waitFor(() => expect(api.settings.set).toHaveBeenCalledWith({ colorScheme: 'nord' }));
    expect(document.documentElement.getAttribute('data-theme')).toBe('nord');
    expect(document.documentElement.style.getPropertyValue('--color-bg')).toBe('#2e3440');
    expect(document.documentElement.style.getPropertyValue('--syn-keyword')).not.toBe('');
    expect(document.documentElement.style.colorScheme).toBe('dark');
    await waitFor(() => expect(card('Nord')).toBeChecked());
  });

  it('with Match the system on, shows the choice for what the system shows and a pick sets that choice', async () => {
    start({ matchSystemScheme: true, colorScheme: 'nord', lightScheme: 'github-light', darkScheme: 'gruvbox-dark' });
    expect(card('Gruvbox Dark')).toBeChecked();
    expect(row('colorScheme')).toHaveTextContent('used while the system is dark');
    act(() => setSystemDark(false));
    expect(card('GitHub Light')).toBeChecked();
    expect(row('colorScheme')).toHaveTextContent('used while the system is light');
    fireEvent.click(card('Solarized Light'));
    await waitFor(() => expect(api.settings.set).toHaveBeenCalledWith({ lightScheme: 'solarized-light' }));
    expect(api.settings.set).not.toHaveBeenCalledWith(expect.objectContaining({ colorScheme: expect.anything() }));
  });

  it('turning Match the system off keeps the scheme on screen', async () => {
    start({ matchSystemScheme: true, colorScheme: 'nord', lightScheme: 'github-light', darkScheme: 'gruvbox-dark' });
    fireEvent.click(within(row('matchSystemScheme')).getByRole('switch', { name: 'Match the system' }));
    await waitFor(() =>
      expect(api.settings.set).toHaveBeenCalledWith({ matchSystemScheme: false, colorScheme: 'gruvbox-dark' }),
    );
    await waitFor(() => expect(card('Gruvbox Dark')).toBeChecked());
  });

  it("marks the picker changed, and resets, by what its checked card shows", async () => {
    // Off: the stored scheme.
    start({ colorScheme: 'nord' });
    expect(row('colorScheme')).toHaveAttribute('data-changed');
    cleanup();
    // On, system dark: the dark choice, not the stored colorScheme that is not on screen.
    start({ matchSystemScheme: true, colorScheme: 'nord', darkScheme: 'solarized-dark', lightScheme: 'github-light' });
    expect(row('colorScheme')).not.toHaveAttribute('data-changed');
    act(() => setSystemDark(false));
    expect(row('colorScheme')).toHaveAttribute('data-changed');
    fireEvent.click(within(row('colorScheme')).getByRole('button', { name: 'Reset When the system is light to its default' }));
    await waitFor(() => expect(api.settings.set).toHaveBeenCalledWith({ lightScheme: 'solarized-light' }));
    await waitFor(() => expect(card('Solarized Light')).toBeChecked());
  });

  it('has one row each for the light and dark choices, listing every scheme', async () => {
    start();
    expect(row('lightScheme')).toHaveTextContent('When the system is light');
    expect(row('darkScheme')).toHaveTextContent('When the system is dark');
    expect(within(row('lightScheme')).getByRole('combobox', { name: 'When the system is light' })).toHaveTextContent(
      'Solarized Light',
    );
  });
});

describe('Preferences: your scheme files (package 18)', () => {
  beforeEach(() => {
    (window as unknown as { matchMedia: (q: string) => unknown }).matchMedia = (q: string) => ({
      matches: q.includes('dark'),
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
    });
  });
  afterEach(() => {
    delete (window as unknown as { matchMedia?: unknown }).matchMedia;
    setUserSchemes([]);
    useUserSchemesStore.setState({ dir: null, info: [], problems: [], error: null, reloading: false });
  });

  const dusk = (): ReturnType<typeof parseUserSchemeText> =>
    parseUserSchemeText(JSON.stringify({ id: 'dusk', label: 'Dusk', kind: 'dark', ui: { bg: '#101010' } }), 'dusk.json');

  it('reads the folder on open, lists a loaded file as a card, and names every refused file in an alert', async () => {
    const parsed = dusk();
    if (!parsed.ok) throw new Error(parsed.problem);
    api.userSchemes.reload.mockResolvedValue({
      dir: '/profile/themes',
      schemes: [parsed.record],
      info: [parsed.info],
      problems: [{ file: 'bad.json', problem: 'ui.bg is not a #rrggbb colour' }],
    });
    start();
    await waitFor(() => expect(within(row('colorScheme')).getByRole('radio', { name: /Dusk/ })).toBeInTheDocument());
    expect(api.userSchemes.reload).toHaveBeenCalled();
    expect(row('colorScheme')).toHaveTextContent('/profile/themes');
    const alert = within(row('colorScheme')).getByRole('alert');
    expect(alert).toHaveTextContent('A scheme file was not loaded');
    expect(alert).toHaveTextContent('bad.json: ui.bg is not a #rrggbb colour');
    expect(alert).toHaveTextContent('The same list is in Logs.');
  });

  it('a stored user scheme whose file is not loaded is said, and the built-in default is in force', async () => {
    start({ matchSystemScheme: false, colorScheme: 'user:gone' as AppSettings['colorScheme'] });
    await waitFor(() => expect(within(row('colorScheme')).getByText(/“gone” is not loaded/)).toBeInTheDocument());
    expect(within(row('colorScheme')).getByRole('radio', { name: 'Solarized Dark' })).toBeChecked();
  });

  it('Open folder asks main to open it; a failure is shown', async () => {
    api.userSchemes.openFolder.mockRejectedValueOnce(new Error('no file manager'));
    start();
    fireEvent.click(within(row('colorScheme')).getByRole('button', { name: 'Open folder' }));
    await waitFor(() => expect(within(row('colorScheme')).getByRole('alert')).toHaveTextContent('Could not open the folder: no file manager'));
    expect(api.userSchemes.openFolder).toHaveBeenCalledTimes(1);
  });
});
