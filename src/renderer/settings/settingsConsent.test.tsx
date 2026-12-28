// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const api = vi.hoisted(() => {
  const fake = {
    agent: { consentList: vi.fn(), consentRemove: vi.fn(), setPermissionDefaults: vi.fn() },
    settings: { listFonts: vi.fn(), get: vi.fn(), set: vi.fn(), filePath: vi.fn(), reveal: vi.fn() },
    homeDir: vi.fn(),
  };
  (globalThis as unknown as { window: Record<string, unknown> }).window.api = fake;
  return fake;
});

import { TooltipProvider } from '../ui';
import { SettingsDialog } from './SettingsDialog';
import { useSettingsStore } from './settingsStore';
import { useConsentStore } from '../agent/consentStore';

const ENTRIES = [
  { harness: 'claude', path: '/work/app', exists: true },
  { harness: 'codex', path: '/work/gone', exists: false },
];

beforeEach(() => {
  api.settings.listFonts.mockResolvedValue([]);
  api.settings.filePath.mockResolvedValue('/home/me/profile/config.json');
  api.homeDir.mockResolvedValue('/home/me');
  api.agent.consentList.mockResolvedValue(ENTRIES);
  api.agent.consentRemove.mockResolvedValue([ENTRIES[1]]);
  useConsentStore.setState({ entries: [], loaded: false, error: null });
  // Preferences opens at Agents, where these rows are.
  useSettingsStore.setState({ open: true, openCategory: 'agents' });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('Settings: approved agent directories', () => {
  it('lists remembered directories per agent, flags a missing one, and removes one', async () => {
    render(<TooltipProvider><SettingsDialog /></TooltipProvider>);
    const row = await screen.findByText('/work/app');
    expect(row.closest('li')).toHaveTextContent('Claude');
    expect(screen.getByText('/work/gone').closest('li')).toHaveTextContent('missing');
    fireEvent.click(screen.getByRole('button', { name: 'Remove Claude approval for /work/app' }));
    await waitFor(() => expect(screen.queryByText('/work/app')).toBeNull());
    expect(api.agent.consentRemove).toHaveBeenCalledWith('claude', '/work/app');
    expect(screen.getByText('/work/gone')).toBeInTheDocument();
  });

  it('says so when nothing is approved', async () => {
    api.agent.consentList.mockResolvedValue([]);
    render(<TooltipProvider><SettingsDialog /></TooltipProvider>);
    expect(await screen.findByText('No approved directories.')).toBeInTheDocument();
  });
});

describe('Settings: agent notification preference', () => {
  it('is an off switch by default and writes agentNotify through the normal settings patch', async () => {
    api.settings.set.mockImplementation(async (patch: Record<string, unknown>) => ({ ...patch }));
    render(<TooltipProvider><SettingsDialog /></TooltipProvider>);
    const box = await screen.findByRole('switch', { name: 'Notify when an agent needs me' });
    expect(box).toHaveAttribute('aria-checked', 'false');
    expect(box).toHaveTextContent('Off');
    fireEvent.click(box);
    await waitFor(() => expect(api.settings.set).toHaveBeenCalledWith({ agentNotify: true }));
  });
});

describe('Settings: agent permission defaults', () => {
  it('saves through the confirmed channel, never the plain settings patch, and shows what main saved', async () => {
    const { DEFAULT_SETTINGS } = await import('@shared/settings');
    useSettingsStore.setState({ settings: DEFAULT_SETTINGS });
    api.agent.setPermissionDefaults.mockImplementation(async (agentPermissions: unknown) => ({ ...DEFAULT_SETTINGS, agentPermissions }));
    render(<TooltipProvider><SettingsDialog /></TooltipProvider>);
    fireEvent.change(await screen.findByLabelText('Codex permissions'), { target: { value: 'full-access' } });
    expect(api.agent.setPermissionDefaults).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Full Access' }));
    await waitFor(() =>
      expect(api.agent.setPermissionDefaults).toHaveBeenCalledWith(
        { ...DEFAULT_SETTINGS.agentPermissions, codex: { approvalPolicy: 'never', sandbox: 'danger-full-access' } },
        true,
      ),
    );
    await waitFor(() => expect((screen.getByLabelText('Codex permissions') as HTMLSelectElement).value).toBe('full-access'));
    expect(api.settings.set).not.toHaveBeenCalled();
  });

  it('a profile that stored Ask saves an Auto-review Codex default through the confirmed channel with its reviewer', async () => {
    const { DEFAULT_SETTINGS } = await import('@shared/settings');
    const { ASK_PERMISSIONS } = await import('@shared/agent/permissions');
    useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, agentPermissions: ASK_PERMISSIONS } });
    api.agent.setPermissionDefaults.mockImplementation(async (agentPermissions: unknown) => ({ ...DEFAULT_SETTINGS, agentPermissions }));
    render(<TooltipProvider><SettingsDialog /></TooltipProvider>);
    expect((await screen.findByLabelText('Codex permissions') as HTMLSelectElement).value).toBe('ask');
    fireEvent.change(await screen.findByLabelText('Codex permissions'), { target: { value: 'auto-review' } });
    expect(api.agent.setPermissionDefaults).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Auto-review' }));
    await waitFor(() =>
      expect(api.agent.setPermissionDefaults).toHaveBeenCalledWith(
        {
          ...ASK_PERMISSIONS,
          codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' },
        },
        true,
      ),
    );
    await waitFor(() => expect((screen.getByLabelText('Codex permissions') as HTMLSelectElement).value).toBe('auto-review'));
    expect(api.settings.set).not.toHaveBeenCalled();
  });

  it('a fresh profile shows Auto on every agent as saved (no confirm pending), and an unrelated change keeps the shipped Auto-review unconfirmed', async () => {
    const { DEFAULT_SETTINGS } = await import('@shared/settings');
    useSettingsStore.setState({ settings: DEFAULT_SETTINGS });
    api.agent.setPermissionDefaults.mockImplementation(async (agentPermissions: unknown) => ({ ...DEFAULT_SETTINGS, agentPermissions }));
    render(<TooltipProvider><SettingsDialog /></TooltipProvider>);
    expect((await screen.findByLabelText('Claude permission mode') as HTMLSelectElement).value).toBe('auto');
    expect((screen.getByLabelText('Codex permissions') as HTMLSelectElement).value).toBe('auto-review');
    expect((screen.getByLabelText('Antigravity permissions') as HTMLSelectElement).value).toBe('auto');
    expect(document.querySelector('[data-pi-permission-default]')).toHaveTextContent(/^Pi: Pi never asks/);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(api.agent.setPermissionDefaults).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Antigravity permissions'), { target: { value: 'default' } });
    await waitFor(() =>
      expect(api.agent.setPermissionDefaults).toHaveBeenCalledWith({ ...DEFAULT_SETTINGS.agentPermissions, agy: { agyLevel: 'default' } }, false),
    );
    expect(api.settings.set).not.toHaveBeenCalled();
  });

  it('a refused save leaves the shown value as saved', async () => {
    const { DEFAULT_SETTINGS } = await import('@shared/settings');
    useSettingsStore.setState({ settings: DEFAULT_SETTINGS });
    api.agent.setPermissionDefaults.mockRejectedValue(new Error('this permission default needs an explicit confirmation'));
    render(<TooltipProvider><SettingsDialog /></TooltipProvider>);
    fireEvent.change(await screen.findByLabelText('Claude permission mode'), { target: { value: 'plan' } });
    await waitFor(() => expect(api.agent.setPermissionDefaults).toHaveBeenCalled());
    expect((screen.getByLabelText('Claude permission mode') as HTMLSelectElement).value).toBe('auto');
  });
});

describe('Settings: how long an idle agent session is kept running', () => {
  const shown = async (agentIdleMinutes: number): Promise<string> => {
    const { DEFAULT_SETTINGS } = await import('@shared/settings');
    useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, agentIdleMinutes } });
    render(<TooltipProvider><SettingsDialog /></TooltipProvider>);
    const text = (await screen.findByRole('combobox', { name: 'End idle sessions after' })).textContent ?? '';
    cleanup();
    return text;
  };

  it("shows the helper's default, never, a listed period, and a saved value that is not listed", async () => {
    expect(await shown(0)).toContain('Default (30 minutes)');
    expect(await shown(-1)).toContain('Never');
    expect(await shown(480)).toContain('8 hours');
    expect(await shown(45)).toContain('45 minutes');
  });
});
