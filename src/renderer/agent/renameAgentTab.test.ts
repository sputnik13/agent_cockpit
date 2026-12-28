// @vitest-environment jsdom
/** The one agent tab rename (the pane's `/rename` and the strip's rename both call it). */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => {
  const fake = { agent: { rename: vi.fn() } };
  (globalThis as unknown as { window: Record<string, unknown> }).window.api = fake;
  return fake;
});

import { installFakeLocalStorage } from '../testing/fakeLocalStorage';
import { tabLabelsOf, useTerminalTabLabelsStore } from '../workspace/terminalTabLabelsStore';
import { agentSlotKey, useAgentStore } from './agentStore';
import { AgentRenameRefused, renameAgentTab } from './renameAgentTab';

const label = (projectId: string, agentId: string): string | undefined =>
  tabLabelsOf(useTerminalTabLabelsStore.getState(), projectId)[`agent:${agentId}`];
const openSlot = (projectId: string, agentId: string): void =>
  useAgentStore.setState((s) => ({ bySlot: { ...s.bySlot, [agentSlotKey(projectId, agentId)]: { agentId } as never } }));

beforeEach(() => {
  installFakeLocalStorage();
  useTerminalTabLabelsStore.setState({ byProject: {} } as never);
  useAgentStore.setState({ bySlot: {} });
  api.agent.rename.mockReset().mockResolvedValue(undefined);
});

describe('renameAgentTab', () => {
  it('names the tab and the session with the same cleaned title', async () => {
    openSlot('p1', 'a1');
    const dirty = `  fix${String.fromCharCode(0x0a)}login${String.fromCharCode(0x202e)}  now `;
    await expect(renameAgentTab('p1', 'a1', dirty)).resolves.toBe('fix login now');
    expect(label('p1', 'a1')).toBe('fix login now');
    expect(api.agent.rename).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' }, 'fix login now');
  });

  it('a session that refuses leaves the tab renamed and says the session kept its name', async () => {
    openSlot('p1', 'a1');
    api.agent.rename.mockRejectedValue(new Error('Antigravity sessions do not support this'));
    await expect(renameAgentTab('p1', 'a1', 'later')).rejects.toThrow(
      'The tab is renamed, but the session could not be: Antigravity sessions do not support this',
    );
    expect(label('p1', 'a1')).toBe('later');
  });

  it('a tab with no slice here (a restored tab never shown) is still asked: main holds the restored session', async () => {
    await expect(renameAgentTab('p1', 'a1', 'later')).resolves.toBe('later');
    expect(api.agent.rename).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' }, 'later');
    expect(label('p1', 'a1')).toBe('later');
  });

  it('a session main does not hold renames the tab and says to show it', async () => {
    api.agent.rename.mockRejectedValue(new Error("Error invoking remote method 'agent:rename': Error: agent session not found"));
    await expect(renameAgentTab('p1', 'a1', 'later')).rejects.toThrow(
      'The tab is renamed, but the session could not be: its session is not open: show the tab, then rename it again',
    );
    expect(label('p1', 'a1')).toBe('later');
  });

  it('a refused name renames nothing', async () => {
    openSlot('p1', 'a1');
    useTerminalTabLabelsStore.getState().rename('p1', 'agent:a1', 'kept');
    const empty = renameAgentTab('p1', 'a1', ` ${String.fromCharCode(0x200b)} `);
    await expect(empty).rejects.toBeInstanceOf(AgentRenameRefused);
    await expect(empty).rejects.toMatchObject({ reason: 'empty' });
    await expect(renameAgentTab('p1', 'a1', 'x'.repeat(201))).rejects.toMatchObject({
      reason: 'too-long',
      message: 'A session name is at most 200 characters',
    });
    expect(label('p1', 'a1')).toBe('kept');
    expect(api.agent.rename).not.toHaveBeenCalled();
  });
});
