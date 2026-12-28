// @vitest-environment jsdom
/** The typed `/cd <directory>` (docs/design/agent-pane-controls.md "Change directory"): the pane's own move, never a message. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { emptyAgentView, foldAgentEvent, type AgentSnapshot } from '@shared/agent/fold';
import { AGENT_CONSENT_REQUIRED, type AgentEvent, type HarnessCapabilities, type HarnessId } from '@shared/agent/types';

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
import { parseCdCommand } from './cdCommand';
import { CD_COMMAND } from '@shared/agent/changeDirectory';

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

describe('parseCdCommand', () => {
  const CAN = { changeDirectory: 'relocate' } as Partial<HarnessCapabilities>;
  it('is a move where the session can, with the directory checked', () => {
    expect(parseCdCommand('/cd ../lib', CAN, [], 'Claude', false)).toEqual({ kind: 'cd', path: '../lib' });
    expect(parseCdCommand('/cd "My Folder"', { changeDirectory: 'resume' }, [], 'Codex', false)).toEqual({ kind: 'cd', path: 'My Folder' });
    expect(parseCdCommand('/cd', CAN, [], 'Claude', false)).toEqual({ kind: 'refused', text: 'Give a directory: /cd <directory>.' });
    expect(parseCdCommand('/cd a‮b', CAN, [], 'Claude', false)).toMatchObject({ kind: 'refused', text: expect.stringMatching(/invisible/) });
    expect(parseCdCommand('/cd x', CAN, [], 'Claude', true)).toMatchObject({ kind: 'refused', text: expect.stringMatching(/is working/) });
    expect(parseCdCommand('/compact', CAN, [], 'Claude', false)).toBeNull();
  });

  it('is refused with why where the session cannot move, unless it lists a /cd of its own (sent as typed)', () => {
    expect(parseCdCommand('/cd x', {}, [], 'Pi', false)).toMatchObject({ kind: 'refused', text: expect.stringMatching(/^Pi cannot move a running session/) });
    expect(parseCdCommand('/cd x', undefined, [], 'Antigravity', false)).toMatchObject({ kind: 'refused' });
    expect(parseCdCommand('/cd x', {}, [{ ...CD_COMMAND, source: 'extension' as never }], 'Pi', false)).toBeNull();
  });
});

describe('a typed /cd in the pane', () => {
  it('asks main to move, never sends it as a message, and says where the session is now', async () => {
    api.agent.changeDirectory.mockResolvedValue({ cwd: '/work/lib', changed: true });
    const r = await mount('claude', { changeDirectory: 'relocate' });
    await type(r, '/cd ../lib');
    expect(api.agent.changeDirectory).toHaveBeenCalledWith(ref, '../lib');
    expect(api.agent.send).not.toHaveBeenCalled();
    expect(box(r).value).toBe('');
    expect(r.getByText('Moved to /work/lib')).toBeInTheDocument();
  });

  it('a directory not approved for the harness asks; Approve records that directory and moves, Cancel leaves the text', async () => {
    api.agent.changeDirectory
      .mockResolvedValueOnce({ consent: '/work/lib' })
      .mockResolvedValueOnce({ consent: '/work/lib' })
      .mockResolvedValueOnce({ cwd: '/work/lib', changed: true });
    const r = await mount('codex', { changeDirectory: 'resume' });
    await type(r, '/cd ../lib');
    const ask = r.getByRole('alertdialog');
    expect(ask).toHaveTextContent('Move this session to');
    expect(ask).toHaveTextContent('has not approved Codex for that directory');
    expect(ask).toHaveTextContent('/work/lib');
    expect(box(r).value).toBe('/cd ../lib');
    fireEvent.click(r.getByRole('button', { name: 'Cancel' }));
    expect(r.queryByRole('alertdialog')).toBeNull();
    expect(api.agent.consentRecord).not.toHaveBeenCalled();
    // Asked again: Approve records the directory main resolved, for this harness, then moves.
    fireEvent.keyDown(box(r), { key: 'Enter' });
    await flush();
    fireEvent.click(r.getByRole('button', { name: 'Approve and move' }));
    await flush();
    expect(api.agent.consentRecord).toHaveBeenCalledWith('codex', '/work/lib', LOCAL);
    expect(api.agent.changeDirectory).toHaveBeenCalledTimes(3);
    expect(api.agent.changeDirectory).toHaveBeenLastCalledWith(ref, '../lib');
    expect(box(r).value).toBe('');
    expect(r.getByText('Moved to /work/lib')).toBeInTheDocument();
  });

  it('an edit of the message box withdraws the ask', async () => {
    api.agent.changeDirectory.mockResolvedValue({ consent: '/work/lib' });
    const r = await mount('claude', { changeDirectory: 'relocate' });
    await type(r, '/cd ../lib');
    expect(r.getByRole('alertdialog')).toBeInTheDocument();
    fireEvent.change(box(r), { target: { value: '/cd ../other' } });
    expect(r.queryByRole('alertdialog')).toBeNull();
  });

  it('a refusal puts the text back and says why', async () => {
    api.agent.changeDirectory.mockRejectedValue(new Error('not a directory: /repo/nope'));
    const r = await mount('claude', { changeDirectory: 'relocate' });
    await type(r, '/cd nope');
    expect(box(r).value).toBe('/cd nope');
    expect(r.getByRole('alert')).toHaveTextContent('not a directory: /repo/nope');
    api.agent.changeDirectory.mockRejectedValue(new Error(AGENT_CONSENT_REQUIRED));
    await type(r, '/cd nope');
    expect(r.getByRole('alert')).toHaveTextContent('This directory is not approved for this agent.');
  });

  it('a session that cannot move (Pi, agy, an older host) refuses it in the pane, keeping the text; nothing is sent', async () => {
    const r = await mount('pi', {});
    await type(r, '/cd ../lib');
    expect(api.agent.changeDirectory).not.toHaveBeenCalled();
    expect(api.agent.send).not.toHaveBeenCalled();
    expect(box(r).value).toBe('/cd ../lib');
    expect(r.getByRole('alert')).toHaveTextContent(/Pi cannot move a running session to another directory/);
  });

  it('is refused while a turn runs', async () => {
    const r = await mount('claude', { changeDirectory: 'relocate', steer: true }, 'running');
    await type(r, '/cd ../lib');
    expect(api.agent.changeDirectory).not.toHaveBeenCalled();
    expect(api.agent.send).not.toHaveBeenCalled();
    expect(r.getByRole('alert')).toHaveTextContent(/Claude is working/);
  });
});
