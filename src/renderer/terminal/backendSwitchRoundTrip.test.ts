// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real control session and the real backend switch, over a fake bridge. Main
// closes every tmux control manager when the backend leaves control mode, and the
// manager a later switch back opens announces its first attach as epoch 1 again.
const api = vi.hoisted(() => {
  type TmuxSink = (e: { projectId: string; notification: unknown }) => void;
  const tmuxHandlers: TmuxSink[] = [];
  const settings: Record<string, unknown> = {};
  const fake = {
    tmuxHandlers,
    settingsValue: settings,
    tmuxControl: {
      open: vi.fn().mockResolvedValue('agent-cockpit-proj'),
      close: vi.fn().mockResolvedValue(undefined),
      command: vi.fn(),
      input: vi.fn().mockResolvedValue(undefined),
      resize: vi.fn().mockResolvedValue(undefined),
      capturePane: vi.fn().mockResolvedValue([]),
    },
    events: {
      onTmux: vi.fn((h: TmuxSink) => {
        tmuxHandlers.push(h);
        return () => {
          const i = tmuxHandlers.indexOf(h);
          if (i >= 0) tmuxHandlers.splice(i, 1);
        };
      }),
    },
    settings: {
      set: vi.fn(async (patch: Record<string, unknown>) => Object.assign(settings, patch)),
    },
    terminal: { list: vi.fn().mockResolvedValue([]), close: vi.fn().mockResolvedValue(undefined) },
    sessions: { list: vi.fn().mockResolvedValue([]), kill: vi.fn().mockResolvedValue(undefined) },
  };
  (globalThis as unknown as { window: Record<string, unknown> }).window.api = fake;
  return fake;
});

import { DEFAULT_SETTINGS } from '@shared/settings';
import { useSettingsStore } from '../settings/settingsStore';
import { useTmuxStore } from '../tmux/tmuxStore';
import {
  acquireControlSession,
  isControlSessionInitialized,
  pushClientSize,
  resetControlSession,
  whenReady,
} from '../tmux/controlSession';
import { switchTerminalBackend } from './backendSwitch';

const P = 'proj-switch';

function emitAttached(epoch: number): void {
  for (const h of [...api.tmuxHandlers]) h({ projectId: P, notification: { type: 'attached', epoch } });
}

/** `list-windows` reads so far: 3 per completed window sync (reconcile + 2 sync reads). */
function listWindowsCount(): number {
  return api.tmuxControl.command.mock.calls.filter((c) => (c[0] as string).startsWith('list-windows')).length;
}

/** Open the control session the way the panel does. Like a real manager's first
 *  attach, main announces epoch 1 before `open()` resolves. Settles the re-init. */
async function openAndAttach(): Promise<void> {
  acquireControlSession(P);
  await whenReady(P);
  await vi.waitFor(() => expect(isControlSessionInitialized(P)).toBe(true));
  await new Promise((r) => setTimeout(r, 0));
}

beforeEach(() => {
  resetControlSession();
  useTmuxStore.getState().reset();
  useTmuxStore.getState().setActiveProject(P);
  Object.assign(api.settingsValue, DEFAULT_SETTINGS, { terminalBackend: 'control-mode' });
  useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, terminalBackend: 'control-mode' } });
  api.tmuxControl.command.mockReset();
  api.tmuxControl.command.mockImplementation(async (args: string) =>
    args.startsWith('list-windows -F "#{window_id} #{window_name}"')
      ? { num: 1, error: false, lines: ['@1 persistent', '@2 run-1', '@3 zsh'] }
      : { num: 1, error: false, lines: [] },
  );
  api.tmuxControl.resize.mockClear();
  api.tmuxControl.open.mockReset();
  api.tmuxControl.open.mockImplementation(async () => {
    emitAttached(1);
    return 'agent-cockpit-proj';
  });
});
afterEach(() => {
  resetControlSession();
  vi.restoreAllMocks();
});

describe('terminal backend switch away from tmux control mode and back', () => {
  it.each(['cockpit-mux', 'session-per-tab'] as const)(
    'via %s: the new manager\'s first attach (epoch 1 again) re-initializes the session',
    async (away) => {
      await openAndAttach();
      expect(listWindowsCount()).toBe(3);

      await switchTerminalBackend(away);
      await switchTerminalBackend('control-mode');
      useTmuxStore.getState().setActiveProject(P);

      // The panel acquires again; main's fresh manager announces epoch 1.
      await openAndAttach();
      expect(listWindowsCount()).toBe(6);
      expect(useTmuxStore.getState().byProject[P]?.windows['@3']?.name).toBe('zsh');
    },
  );

  it('the fresh client gets its size even when it equals the last size sent before the switch', async () => {
    await openAndAttach();
    expect(listWindowsCount()).toBe(3);
    const host = document.createElement('div');
    pushClientSize(host);
    expect(api.tmuxControl.resize).toHaveBeenCalledTimes(1);

    await switchTerminalBackend('cockpit-mux');
    await switchTerminalBackend('control-mode');
    useTmuxStore.getState().setActiveProject(P);
    await openAndAttach();
    expect(listWindowsCount()).toBe(6);

    pushClientSize(host);
    expect(api.tmuxControl.resize).toHaveBeenCalledTimes(2);
    // Same size as before the switch: only a forgotten record lets it through.
    expect(api.tmuxControl.resize.mock.calls[1]).toEqual(api.tmuxControl.resize.mock.calls[0]);
  });
});
