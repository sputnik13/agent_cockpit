// @vitest-environment jsdom
/**
 * Claude's Style, Advisor and Compact-at pickers and the Don't ask permission mode (docs/design/agent-pane-controls.md
 * "Claude output style, advisor and auto-compact"; agent-harness-inventory.md ranks 7 and 13). They are the generic
 * settings pickers fed by the adapter's `settings` event; a view without them (an older host) shows none.
 */
import { describe, expect, it } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { LOCAL, agentApi as api, flush, mountAgentPane, setupAgentPaneTest } from '../testing/agentPaneHarness';

import type { AgentEvent, AgentSetting, HarnessCapabilities } from '@shared/agent/types';

const ref = { projectId: LOCAL, agentId: 'ag' };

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

const mount = (events: AgentEvent[]) => mountAgentPane(events, { harness: 'claude' });

setupAgentPaneTest();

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
