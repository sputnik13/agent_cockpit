// @vitest-environment jsdom
/** The typed `/restart` (docs/design/agent-pane-controls.md "Restart in place"): the pane's own restart in place, never a message. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { emptyAgentView, foldAgentEvent, type AgentSnapshot } from '@shared/agent/fold';
import { AGENT_CONSENT_REQUIRED, HARNESS_LABELS, type AgentEvent, type HarnessCapabilities, type HarnessId } from '@shared/agent/types';

// `agentCockpit` captures `window.api` at import time: install the fake first.
const api = vi.hoisted(() => {
  const fake = {
    homeDir: vi.fn(),
    provider: { listDir: vi.fn().mockResolvedValue([]), resolvePath: vi.fn() },
    agent: {
      attach: vi.fn(),
      close: vi.fn(),
      send: vi.fn(),
      shell: vi.fn(),
      rename: vi.fn(),
      compact: vi.fn(),
      goal: vi.fn(),
      interrupt: vi.fn(),
      setModel: vi.fn(),
      setSetting: vi.fn(),
      harnessStatus: vi.fn(),
      snapshot: vi.fn(),
      changeDirectory: vi.fn(),
      reload: vi.fn(),
      consentRecord: vi.fn(),
    },
    events: { onAgent: () => () => {} },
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
import { useDraftStore } from './draftStore';
import { useHarnessStatusStore } from './harnessStatusStore';
import { parseRestartCommand, RESTART_COMMAND, withRestartCommand } from './restartCommand';
import { emptyAgentView as emptyView } from '@shared/agent/fold';

const LOCAL = 'p-local';
const ref = { projectId: LOCAL, agentId: 'ag' };

const flush = async (): Promise<void> => {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
};

const session = (harness: HarnessId, caps: Partial<HarnessCapabilities>): AgentEvent => ({
  type: 'session',
  sessionId: 'T',
  harness,
  capabilities: caps as HarnessCapabilities,
  setup: { permissionMode: 'on-request', settingSources: [], mcp: [], notLoaded: [], unsupported: [] },
});

async function mount(harness: HarnessId, caps: Partial<HarnessCapabilities>, state: 'idle' | 'running' = 'idle', extra: AgentEvent[] = []) {
  let view = emptyAgentView('e');
  [session(harness, caps), ...extra, { type: 'status', state } as AgentEvent].forEach((event, i) => (view = foldAgentEvent(view, { epoch: 'e', seq: i + 1, event })));
  const snap: AgentSnapshot = { ...view, agentId: 'ag', cwd: '/repo', harness, link: 'attached', linkDetail: null };
  api.agent.snapshot.mockResolvedValue(snap);
  const r = render(<AgentPane projectId={LOCAL} agentId="ag" active />);
  await flush();
  await act(async () => {
    await new Promise((done) => setTimeout(done, 40));
  });
  return r;
}

const box = (r: ReturnType<typeof render>) => r.getByRole('textbox', { name: /Message to/ }) as HTMLTextAreaElement;

async function type(r: ReturnType<typeof render>, text: string): Promise<void> {
  fireEvent.change(box(r), { target: { value: text } });
  fireEvent.keyDown(box(r), { key: 'Enter' });
  await flush();
}

beforeEach(() => {
  for (const fn of Object.values(api.agent)) {
    fn.mockReset();
    fn.mockResolvedValue(undefined);
  }
  resetAgentStoreForTest();
  useHarnessStatusStore.setState({ byProject: {} });
  useDraftStore.setState({ byKey: {} });
  useProjectsStore.setState({
    projects: [{ id: LOCAL, label: LOCAL, kind: 'local', connection: { kind: 'local', rootPath: '/repo' } }] as never,
    activeId: LOCAL,
  });
});

afterEach(() => cleanup());

describe('parseRestartCommand', () => {
  const idle = { ...emptyView('e'), state: 'idle' as const };
  it('is a restart when nothing would be cut, refused with why otherwise, and not a restart for other text', () => {
    expect(parseRestartCommand('/restart', idle, 'attached', false, 'Claude')).toEqual({ kind: 'restart' });
    expect(parseRestartCommand('  /restart  ', idle, 'attached', false, 'Claude')).toEqual({ kind: 'restart' });
    expect(parseRestartCommand('/restart now', idle, 'attached', false, 'Claude')).toEqual({
      kind: 'refused',
      text: '/restart takes no arguments: send /restart on its own.',
    });
    expect(parseRestartCommand('/restart', { ...idle, state: 'running' }, 'attached', false, 'Codex')).toEqual({
      kind: 'refused',
      text: '/restart restarts Codex on this session: wait for the turn to end, or interrupt it.',
    });
    expect(parseRestartCommand('/restart', { ...idle, queue: [{ id: 'q', text: 'x' }] }, 'attached', false, 'Pi')).toMatchObject({
      text: '/restart restarts Pi on this session: send or take back the queued messages first.',
    });
    expect(parseRestartCommand('/restart', idle, 'attached', true, 'Antigravity')).toMatchObject({ kind: 'refused' });
    expect(parseRestartCommand('/restart', idle, 'connecting', false, 'Grok')).toMatchObject({ kind: 'refused' });
    expect(parseRestartCommand('/restart', null, null, false, 'Grok')).toMatchObject({ kind: 'refused' });
    expect(parseRestartCommand('/restarting', idle, 'attached', false, 'Claude')).toBeNull();
    expect(parseRestartCommand('please /restart', idle, 'attached', false, 'Claude')).toBeNull();
  });

  it('the list holds the pane`s /restart in place of a command of the same name the session lists', () => {
    const own = { name: 'restart', description: 'a project command', argumentHint: '', source: 'command' as const };
    const other = { name: 'review', description: 'r', argumentHint: '', source: 'skill' as const };
    expect(withRestartCommand([own, other])).toEqual([RESTART_COMMAND, other]);
    // A namespaced plugin command is another name: it stays.
    const plugin = { name: 'tools:restart', description: 'p', argumentHint: '', source: 'plugin' as const };
    expect(withRestartCommand([plugin])).toEqual([RESTART_COMMAND, plugin]);
    expect(withRestartCommand([])).toEqual([RESTART_COMMAND]);
  });
});

describe('a typed /restart in the pane', () => {
  it.each(['claude', 'codex', 'pi', 'agy', 'grok'] as const)('%s: asks main to restart in place, never sends it as a message', async (harness) => {
    api.agent.reload.mockResolvedValue({ resumed: true });
    const r = await mount(harness, {});
    await type(r, '/restart');
    expect(api.agent.reload).toHaveBeenCalledWith(ref);
    expect(api.agent.send).not.toHaveBeenCalled();
    expect(box(r).value).toBe('');
  });

  it('is listed in the / menu, and a command of the same name the session lists is not shown beside it', async () => {
    const own = { name: 'restart', description: 'a project command of the same name', argumentHint: '', source: 'command' };
    const r = await mount('claude', {}, 'idle', [{ type: 'commands', commands: [own] } as AgentEvent]);
    fireEvent.change(box(r), { target: { value: '/rest' } });
    await flush();
    const options = r.getAllByRole('option');
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveTextContent('/restart');
    expect(options[0]!.getAttribute('title')).toBe(RESTART_COMMAND.description);
    fireEvent.change(box(r), { target: { value: '/restart' } });
    fireEvent.keyDown(box(r), { key: 'Enter' });
    await flush();
    expect(api.agent.reload).toHaveBeenCalledTimes(1);
    expect(api.agent.send).not.toHaveBeenCalled();
  });

  it('is refused in the pane while a turn runs, keeping the text; nothing reaches main', async () => {
    const r = await mount('codex', { steer: true }, 'running');
    await type(r, '/restart');
    expect(api.agent.reload).not.toHaveBeenCalled();
    expect(api.agent.send).not.toHaveBeenCalled();
    expect(box(r).value).toBe('/restart');
    expect(r.getByRole('alert')).toHaveTextContent(`/restart restarts ${HARNESS_LABELS.codex} on this session: wait for the turn to end, or interrupt it.`);
  });

  it('the model and setting pickers take no change while the restart runs, and do again once it ran', async () => {
    let done!: (v: { resumed: boolean }) => void;
    api.agent.reload.mockReturnValue(new Promise((r) => (done = r)));
    const controls: AgentEvent[] = [
      { type: 'models', models: [{ id: 'a', label: 'Model A' }, { id: 'b', label: 'Model B' }], current: 'a' },
      { type: 'settings', settings: [{ id: 'permissionMode', label: 'Permissions', choices: [{ id: 'default', label: 'Ask' }, { id: 'plan', label: 'Plan' }], current: 'default' }] },
    ];
    const r = await mount('claude', {}, 'idle', controls);
    const model = () => r.container.querySelector('[data-agent-model]') as HTMLButtonElement;
    const mode = () => r.container.querySelector('[data-agent-setting="permissionMode"]') as HTMLButtonElement;
    expect(model()).not.toBeDisabled();
    expect(mode()).not.toBeDisabled();
    await type(r, '/restart');
    expect(model()).toBeDisabled();
    expect(mode()).toBeDisabled();
    expect(mode()).toHaveAttribute('title', expect.stringContaining('being restarted'));
    await act(async () => done({ resumed: true }));
    await flush();
    expect(model()).not.toBeDisabled();
    expect(mode()).not.toBeDisabled();
  });

  it('a setting pick that restarts the harness holds the pickers until it ran', async () => {
    let done!: (v: unknown) => void;
    api.agent.setSetting.mockReturnValue(new Promise((r) => (done = r)));
    const controls: AgentEvent[] = [
      { type: 'models', models: [{ id: 'a', label: 'Model A' }, { id: 'b', label: 'Model B' }], current: 'a' },
      { type: 'settings', settings: [{ id: 'toolAccess', label: 'Tools', choices: [{ id: 'tools-configured', label: 'Configured' }, { id: 'tools-read-only', label: 'Read-only' }], current: 'tools-configured' }] },
    ];
    const r = await mount('pi', {}, 'idle', controls);
    const model = () => r.container.querySelector('[data-agent-model]') as HTMLButtonElement;
    fireEvent.pointerDown(r.container.querySelector('[data-agent-setting="toolAccess"]')!, { button: 0, ctrlKey: false });
    await flush();
    fireEvent.click(r.getByRole('menuitemcheckbox', { name: /Read-only/ }));
    await flush();
    expect(api.agent.setSetting).toHaveBeenCalledWith(ref, 'toolAccess', 'tools-read-only');
    expect(model()).toBeDisabled();
    await act(async () => done({}));
    await flush();
    expect(model()).not.toBeDisabled();
  });

  it('a refusal from main puts the text back and says why', async () => {
    api.agent.reload.mockRejectedValue(new Error('/restart restarts Claude on this session: answer or stop the pending request first.'));
    const r = await mount('claude', {});
    await type(r, '/restart');
    expect(box(r).value).toBe('/restart');
    expect(r.getByRole('alert')).toHaveTextContent('answer or stop the pending request first');
    api.agent.reload.mockRejectedValue(new Error(AGENT_CONSENT_REQUIRED));
    await type(r, '/restart');
    expect(r.getByRole('alert')).toHaveTextContent('This directory is not approved for this agent.');
  });
});
