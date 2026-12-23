// @vitest-environment jsdom
/**
 * Claude's Style, Advisor and Compact-at pickers and the Don't ask permission mode (docs/design/agent-pane-controls.md
 * "Claude output style, advisor and auto-compact"; agent-harness-inventory.md ranks 7 and 13). They are the generic
 * settings pickers fed by the adapter's `settings` event; a view without them (an older host) shows none.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { emptyAgentView, foldAgentEvent, type AgentSnapshot } from '@shared/agent/fold';
import type { AgentEvent, AgentSetting, HarnessCapabilities } from '@shared/agent/types';

// `agentCockpit` captures `window.api` at import time: install the fake first.
const api = vi.hoisted(() => {
  const fake = {
    homeDir: vi.fn(),
    provider: { listDir: vi.fn().mockResolvedValue([]), resolvePath: vi.fn() },
    agent: {
      attach: vi.fn(),
      close: vi.fn(),
      send: vi.fn(),
      rename: vi.fn(),
      compact: vi.fn(),
      goal: vi.fn(),
      interrupt: vi.fn(),
      setModel: vi.fn(),
      setSetting: vi.fn(),
      sendQueuedNow: vi.fn(),
      cancelQueued: vi.fn(),
      harnessStatus: vi.fn(),
      snapshot: vi.fn(),
    },
    events: { onTmux: () => () => {}, onAgent: () => () => {} },
  };
  const w = (globalThis as unknown as { window: Record<string, unknown> }).window;
  w.api = fake;
  w.ResizeObserver ??= class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
  return fake;
});

import { useProjectsStore } from '../providerClient';
import { resetAgentStoreForTest } from './agentStore';
import { AgentPane } from './AgentPane';
import { useHarnessStatusStore } from './harnessStatusStore';

const LOCAL = 'p-local';
const ref = { projectId: LOCAL, agentId: 'ag' };

const flush = async (): Promise<void> => {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
};

const claudeSession: AgentEvent = {
  type: 'session',
  sessionId: '0b6f4d2e-1a3c-4e5f-8a9b-0c1d2e3f4a5b',
  harness: 'claude',
  model: 'claude-opus-5-5',
  capabilities: {} as HarnessCapabilities,
  setup: { model: 'claude-opus-5-5', permissionMode: 'dontAsk', settingSources: [], mcp: [], notLoaded: [], unsupported: [] },
};

const PERMISSIONS: AgentSetting = {
  id: 'permissionMode',
  label: 'Permissions',
  choices: [
    { id: 'default', label: 'Ask' },
    { id: 'dontAsk', label: "Don't ask", tone: 'changed' },
    { id: 'bypassPermissions', label: 'Bypass permissions', tone: 'danger' },
  ],
  current: 'dontAsk',
};
const STYLE: AgentSetting = {
  id: 'outputStyle',
  label: 'Style',
  choices: [
    { id: 'default', label: 'Default' },
    { id: 'Concise', label: 'Concise' },
  ],
  current: 'default',
  note: 'How Claude writes its answers, from the next message',
};
const ADVISOR: AgentSetting = {
  id: 'advisor',
  label: 'Advisor',
  choices: [
    { id: 'opus', label: 'Opus' },
    { id: 'off', label: 'Off' },
  ],
  current: 'off',
};
const COMPACT: AgentSetting = {
  id: 'autoCompact',
  label: 'Compact at',
  choices: [
    { id: 'settings', label: 'Auto' },
    { id: '200000', label: '200K' },
  ],
  current: 'settings',
};
const IDLE: AgentEvent = { type: 'status', state: 'idle' };

async function mount(events: AgentEvent[]) {
  let view = emptyAgentView('e');
  events.forEach((event, i) => (view = foldAgentEvent(view, { epoch: 'e', seq: i + 1, event })));
  const snap: AgentSnapshot = { ...view, agentId: 'ag', cwd: '/repo', harness: 'claude', link: 'attached', linkDetail: null };
  api.agent.snapshot.mockResolvedValue(snap);
  const r = render(<AgentPane projectId={LOCAL} agentId="ag" active />);
  await flush();
  return r;
}

beforeEach(() => {
  for (const fn of Object.values(api.agent)) {
    fn.mockReset();
    fn.mockResolvedValue(undefined);
  }
  resetAgentStoreForTest();
  useHarnessStatusStore.setState({ byProject: {} });
  useProjectsStore.setState({ projects: [{ id: LOCAL, label: LOCAL, kind: 'local', connection: { kind: 'local', rootPath: '/repo' } }] as never, activeId: LOCAL });
});

afterEach(() => cleanup());

describe("Claude's flag-layer pickers", () => {
  it('shows Style, Advisor and Compact at, and sends a pick as that setting for this session only', async () => {
    const r = await mount([claudeSession, { type: 'settings', settings: [PERMISSIONS, STYLE, ADVISOR, COMPACT] }, IDLE]);
    expect(r.container.querySelector('[data-agent-setting="outputStyle"]')).toHaveAccessibleName(/Style: Default/);
    expect(r.container.querySelector('[data-agent-setting="advisor"]')).toHaveAccessibleName(/Advisor: Off/);
    expect(r.container.querySelector('[data-agent-setting="autoCompact"]')).toHaveAccessibleName(/Compact at: Auto/);
    for (const [id, name, value] of [
      ['outputStyle', 'Concise', 'Concise'],
      ['advisor', 'Opus', 'opus'],
      ['autoCompact', '200K', '200000'],
    ] as const) {
      fireEvent.pointerDown(r.container.querySelector(`[data-agent-setting="${id}"]`)!, { button: 0, ctrlKey: false });
      const menu = screen.getByRole('menu');
      expect(menu).toHaveTextContent("Applies to this session only. Claude's own settings are not changed.");
      fireEvent.click(within(menu).getByRole('menuitemcheckbox', { name }));
      expect(api.agent.setSetting).toHaveBeenLastCalledWith(ref, id, value);
      await flush();
    }
  });

  it("marks Don't ask as changed, never unsafe", async () => {
    const r = await mount([claudeSession, { type: 'settings', settings: [PERMISSIONS] }, IDLE]);
    expect(r.container.querySelector('[data-agent-setting-tone="changed"]')?.textContent).toContain('changed');
    expect(r.container.querySelector('[data-agent-setting-tone="danger"]')).toBeNull();
  });

  it('a view without these settings (an older host) shows none of the pickers', async () => {
    const r = await mount([claudeSession, { type: 'settings', settings: [PERMISSIONS] }, IDLE]);
    for (const id of ['outputStyle', 'advisor', 'autoCompact']) expect(r.container.querySelector(`[data-agent-setting="${id}"]`)).toBeNull();
  });
});
