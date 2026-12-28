// @vitest-environment jsdom
/**
 * The one-time notice of the converted permission defaults (./PermissionDefaultsNotice.tsx): shown when main hands
 * one out, saying what changed for which agent, where the settings file as it was is kept and where to change the
 * default; dismissable; and never in the way when it cannot be read.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const api = vi.hoisted(() => {
  const fake = { agent: { permissionDefaultsNotice: vi.fn(), dismissPermissionDefaultsNotice: vi.fn() } as Record<string, unknown> };
  (globalThis as unknown as { window: Record<string, unknown> }).window.api = fake;
  return fake as { agent: { permissionDefaultsNotice: ReturnType<typeof vi.fn>; dismissPermissionDefaultsNotice: ReturnType<typeof vi.fn> } };
});

import { PermissionDefaultsNotice, convertedLine } from './PermissionDefaultsNotice';
import { useSettingsStore } from './settingsStore';

const NOTICE = { converted: ['claude', 'codex', 'agy'], backup: 'config.json.pre-auto-default.bak', folder: '/Users/someone/profile' };
const shown = (): HTMLElement | null => document.querySelector('[data-permission-defaults-notice]');

beforeEach(() => {
  api.agent.permissionDefaultsNotice = vi.fn().mockResolvedValue(NOTICE);
  api.agent.dismissPermissionDefaultsNotice = vi.fn().mockResolvedValue(undefined);
  useSettingsStore.setState({ open: false, openCategory: 'appearance' });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('the notice that the permission defaults were converted', () => {
  it('names each converted agent with the level it had and the one it has, by the names of its own picker', () => {
    expect(convertedLine('claude')).toBe('Claude from Ask to Auto');
    expect(convertedLine('codex')).toBe('Codex from Ask for approval to Auto-review');
    expect(convertedLine('agy')).toBe('Antigravity from Ask to Auto');
  });

  it('says what changed, for which agents, where the settings file as it was is kept, and where to change it', async () => {
    render(<PermissionDefaultsNotice />);
    await waitFor(() => expect(shown()).not.toBeNull());
    const text = shown()!.textContent ?? '';
    expect(text).toContain('An update changed this profile’s stored default permissions to Auto');
    expect(text).toContain('Claude from Ask to Auto; Codex from Ask for approval to Auto-review; Antigravity from Ask to Auto');
    expect(text).toContain('Sessions that already exist keep their own level');
    expect(text).toContain('config.json.pre-auto-default.bak in /Users/someone/profile');
    expect(text).toContain('open Preferences, Agents, Default permissions');
    expect(screen.getByRole('region', { name: 'Default permissions changed' })).toBe(shown());
  });

  it('names only what was converted, and no backup when none is recorded', async () => {
    api.agent.permissionDefaultsNotice.mockResolvedValue({ converted: ['agy'], backup: null, folder: '/p' });
    render(<PermissionDefaultsNotice />);
    await waitFor(() => expect(shown()).not.toBeNull());
    const text = shown()!.textContent ?? '';
    expect(text).toContain('Antigravity from Ask to Auto.');
    expect(text).not.toMatch(/Claude|Codex/);
    expect(text).not.toContain('is kept as');
  });

  it('Dismiss removes it and tells main; it does not open Preferences', async () => {
    render(<PermissionDefaultsNotice />);
    await waitFor(() => expect(shown()).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(shown()).toBeNull();
    await waitFor(() => expect(api.agent.dismissPermissionDefaultsNotice).toHaveBeenCalledTimes(1));
    expect(useSettingsStore.getState().open).toBe(false);
  });

  it('Preferences… opens Preferences on the Agents page and ends the notice', async () => {
    render(<PermissionDefaultsNotice />);
    await waitFor(() => expect(shown()).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Preferences…' }));
    expect(shown()).toBeNull();
    await waitFor(() => expect(api.agent.dismissPermissionDefaultsNotice).toHaveBeenCalledTimes(1));
    expect(useSettingsStore.getState()).toMatchObject({ open: true, openCategory: 'agents' });
  });

  it('a dismiss main does not take is still a dismiss here', async () => {
    api.agent.dismissPermissionDefaultsNotice.mockRejectedValue(new Error('gone'));
    render(<PermissionDefaultsNotice />);
    await waitFor(() => expect(shown()).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await Promise.resolve();
    expect(shown()).toBeNull();
  });

  it.each([
    ['main has none', () => (api.agent.permissionDefaultsNotice = vi.fn().mockResolvedValue(null))],
    ['main names no agent', () => (api.agent.permissionDefaultsNotice = vi.fn().mockResolvedValue({ converted: [], backup: null, folder: '/p' }))],
    ['the call fails', () => (api.agent.permissionDefaultsNotice = vi.fn().mockRejectedValue(new Error('no handler')))],
    ['the call does not exist (an older preload)', () => delete (api.agent as Record<string, unknown>)['permissionDefaultsNotice']],
  ])('renders nothing, and throws nothing, when %s', async (_name, arrange) => {
    arrange();
    expect(() => render(<PermissionDefaultsNotice />)).not.toThrow();
    await new Promise((r) => setTimeout(r, 20));
    expect(shown()).toBeNull();
  });
});
