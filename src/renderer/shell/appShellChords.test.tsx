// @vitest-environment jsdom
/**
 * AppShell's Preferences (primary+,) and Logs (primary+Shift+L) chords. Both run in the capture phase and consume the
 * event (no menu accelerator exists for either), and work from a text input and from a terminal; Preferences does not
 * open behind another modal dialog, Logs does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';

const setOpen = vi.hoisted(() => vi.fn());
const openLogs = vi.hoisted(() => vi.fn());

vi.mock('../providerClient', async (importActual) => ({
  ...(await importActual<typeof import('../providerClient')>()),
  initProjectsSync: () => () => undefined,
  initSessionSync: () => () => undefined,
}));
vi.mock('../settings', () => ({
  initSettingsSync: () => () => undefined,
  useSettingsStore: { getState: () => ({ setOpen }) },
  SettingsDialog: () => null,
}));
vi.mock('../ui', async (importActual) => ({ ...(await importActual<typeof import('../ui')>()), openLogs }));
vi.mock('../workspace/panelDataSync', () => ({ initPanelDataSync: () => () => undefined }));
vi.mock('./ProjectTabs', () => ({ ProjectTabs: () => null }));
vi.mock('./StatusRegion', () => ({ StatusRegion: () => null }));
// The notice itself is covered by settings/permissionDefaultsNotice.test.tsx; here only that the shell holds it.
vi.mock('../settings/PermissionDefaultsNotice', () => ({ PermissionDefaultsNotice: () => <div data-notice-stand-in /> }));

import { installFakeLocalStorage, removeFakeLocalStorage } from '../testing/dockviewHarness';
import { AppShell } from './AppShell';

beforeEach(() => {
  installFakeLocalStorage();
  setOpen.mockClear();
  openLogs.mockClear();
  (window as unknown as { api: unknown }).api = { events: { onCallbackOpen: () => () => undefined } };
});
afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  delete (window as unknown as { api?: unknown }).api;
  removeFakeLocalStorage();
});

const prefs: KeyboardEventInit = { key: ',', ctrlKey: true };
const logs: KeyboardEventInit = { key: 'L', ctrlKey: true, shiftKey: true };

function press(target: EventTarget, init: KeyboardEventInit): KeyboardEvent {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(e);
  return e;
}

function textInput(): HTMLInputElement {
  const input = document.createElement('input');
  document.body.appendChild(input);
  input.focus();
  return input;
}

/** A terminal body: a textarea inside `.ac-term` with its own bubble-phase key listener, as xterm has. */
function terminal(): { area: HTMLTextAreaElement; seen: ReturnType<typeof vi.fn> } {
  const host = document.createElement('div');
  host.className = 'ac-term';
  const area = document.createElement('textarea');
  const seen = vi.fn();
  area.addEventListener('keydown', seen);
  host.appendChild(area);
  document.body.appendChild(host);
  area.focus();
  return { area, seen };
}

function openModal(): void {
  const d = document.createElement('div');
  d.setAttribute('role', 'dialog');
  d.setAttribute('data-state', 'open');
  document.body.appendChild(d);
}

describe('AppShell Preferences chord', () => {
  it('opens Preferences and consumes the event', () => {
    render(<AppShell>{null}</AppShell>);
    const e = press(document.body, prefs);
    expect(setOpen).toHaveBeenCalledWith(true);
    expect(e.defaultPrevented).toBe(true);
  });

  it('works from a text input', () => {
    render(<AppShell>{null}</AppShell>);
    press(textInput(), prefs);
    expect(setOpen).toHaveBeenCalledOnce();
  });

  it('works from a terminal, which never sees the key', () => {
    render(<AppShell>{null}</AppShell>);
    const t = terminal();
    press(t.area, prefs);
    expect(setOpen).toHaveBeenCalledOnce();
    expect(t.seen).not.toHaveBeenCalled();
  });

  it('does not open behind another modal dialog', () => {
    render(<AppShell>{null}</AppShell>);
    openModal();
    press(document.body, prefs);
    expect(setOpen).not.toHaveBeenCalled();
  });
});

describe('AppShell Logs chord', () => {
  it('opens the Logs window and consumes the event', () => {
    render(<AppShell>{null}</AppShell>);
    const e = press(document.body, logs);
    expect(openLogs).toHaveBeenCalledOnce();
    expect(e.defaultPrevented).toBe(true);
  });

  it('works from a text input', () => {
    render(<AppShell>{null}</AppShell>);
    press(textInput(), logs);
    expect(openLogs).toHaveBeenCalledOnce();
  });

  it('works from a terminal, which never sees the key', () => {
    render(<AppShell>{null}</AppShell>);
    const t = terminal();
    press(t.area, logs);
    expect(openLogs).toHaveBeenCalledOnce();
    expect(t.seen).not.toHaveBeenCalled();
  });

  it('works with a modal dialog open', () => {
    render(<AppShell>{null}</AppShell>);
    openModal();
    press(document.body, logs);
    expect(openLogs).toHaveBeenCalledOnce();
  });
});

describe('AppShell and the one-time notice of the converted permission defaults', () => {
  it('holds the notice in the shell itself, under the project tabs and above the window body', () => {
    render(<AppShell>{null}</AppShell>);
    const notice = document.querySelector('[data-notice-stand-in]');
    expect(notice).not.toBeNull();
    const body = document.querySelector('[data-window-body]')!;
    expect(notice!.parentElement).toBe(body.parentElement);
    expect(notice!.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
