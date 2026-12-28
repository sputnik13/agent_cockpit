/**
 * Test-only: shared setup for tests that mount the real Cockpit mux `TerminalPanel` against a faked
 * `providerClient` (see `muxPanelMocks`). Importing this loads the mocked `providerClient`, so it belongs in a file
 * that has called `vi.mock('../providerClient', ...)`.
 */
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach } from 'vitest';
import { cleanup } from '@testing-library/react';
import type { MuxTopologySnapshot } from '@shared/providers/types';
import { useProjectsStore } from '../providerClient';
import { useSettingsStore } from '../settings';
import { TerminalPanel } from '../terminal/TerminalPanel';
import { useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { useTerminalsStore } from '../terminal/terminalsStore';
import { muxPane, muxSession, muxSnapshot, muxWindow } from './muxFixtures';

/** A snapshot of one session holding `windowIds`, each with one pane `p-<id>` keyed `k-<id>` (empty ids: no session). */
export const windowsSnapshot = (revision: number, windowIds: string[]): MuxTopologySnapshot =>
  muxSnapshot({
    epoch: 'e1',
    revision,
    sessions: windowIds.length
      ? [
          muxSession({
            windows: windowIds.map((windowId) =>
              muxWindow({ windowId, panes: [muxPane({ paneId: `p-${windowId}`, key: `k-${windowId}` })] }),
            ),
          }),
        ]
      : [],
  });

export interface SetupMuxPanelTestOptions {
  /** Resets for the test's own spies, run first. */
  reset?: () => void;
  /** Extra cleanup after `cleanup()`. */
  after?: () => void;
}

/** Registers the shared hooks: topology store reset, project `p1` active, DOM renderer; `cleanup` after. */
export function setupMuxPanelTest(opts: SetupMuxPanelTestOptions = {}): void {
  beforeEach(() => {
    opts.reset?.();
    useMuxTopologyStore.getState().resetAll();
    useProjectsStore.setState({ activeId: 'p1' });
    useSettingsStore.setState((s) => ({ settings: { ...s.settings, terminalRenderer: 'dom' } }));
  });
  afterEach(() => {
    cleanup();
    opts.after?.();
  });
}

/**
 * Commits a topology of `windowIds` for `p1`, selects the first as the active tab, and renders the real panel
 * (`topology` is the faked bridge read, answered with the same snapshot).
 */
export async function mountMuxPanel(topology: { mockResolvedValue(v: unknown): unknown }, windowIds: string[]) {
  const snap = windowsSnapshot(1, windowIds);
  topology.mockResolvedValue(snap);
  useMuxTopologyStore.getState().commit('p1', snap);
  useTerminalsStore.setState({ byProject: { p1: { keys: windowIds.map((w) => `k-${w}`), activeKey: `k-${windowIds[0]}`, loaded: true } } });
  const view = render(<TerminalPanel hideTabStrip />);
  await act(async () => {});
  return view;
}
