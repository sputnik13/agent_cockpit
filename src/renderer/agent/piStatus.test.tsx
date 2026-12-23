// @vitest-environment jsdom
/**
 * Pi's usage meter and cost (harness.yaml `pi` section), the session name on the tab, and the extensions' status row
 * (docs/design/agent-harness-inventory.md gaps 18, 22, 25). Each is generic pane plumbing fed by the adapter's events;
 * a view without the new fields (an older host) shows none of it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { emptyAgentView, foldAgentEvent, type AgentSnapshot, type AgentView } from '@shared/agent/fold';
import type { StatusSection } from '@shared/agent/harnessStatus';
import type { AgentEvent, HarnessCapabilities } from '@shared/agent/types';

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
import { tabLabelsOf, useTerminalTabLabelsStore } from '../workspace/terminalTabLabelsStore';
import { resetHarnessSessionNames, useHarnessSessionName } from './useHarnessSessionName';

const LOCAL = 'p-local';

const flush = async (): Promise<void> => {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
};

const piSession: AgentEvent = {
  type: 'session',
  sessionId: '0b6f4d2e-1a3c-4e5f-8a9b-0c1d2e3f4a5b',
  harness: 'pi',
  model: 'fake-model',
  capabilities: { steer: true, compact: true } as HarnessCapabilities,
  setup: { model: 'fake-model', permissionMode: 'tools-configured', settingSources: [], mcp: [], notLoaded: [], unsupported: [] },
};
const IDLE: AgentEvent = { type: 'status', state: 'idle' };
const USAGE: AgentEvent = { type: 'usage', input: 1700, output: 300, cachedInput: 4000, contextUsed: 6000, contextWindow: 100000, costUsd: 0.033 };
const section = (...lines: StatusSection['lines']): StatusSection => ({ colors: true, separator: ' | ', lines });

async function mount(events: AgentEvent[], edit: (v: Partial<AgentView>) => void = () => {}) {
  let view = emptyAgentView('e');
  events.forEach((event, i) => (view = foldAgentEvent(view, { epoch: 'e', seq: i + 1, event })));
  const snap = { ...view, agentId: 'ag', cwd: '/repo', harness: 'pi', link: 'attached', linkDetail: null } as AgentSnapshot;
  edit(snap);
  api.agent.snapshot.mockResolvedValue(snap);
  const r = render(<AgentPane projectId={LOCAL} agentId="ag" active />);
  await flush();
  return r;
}

const label = (): string | undefined => tabLabelsOf(useTerminalTabLabelsStore.getState(), LOCAL)['agent:ag'];

beforeEach(() => {
  for (const fn of Object.values(api.agent)) {
    fn.mockReset();
    fn.mockResolvedValue(undefined);
  }
  resetAgentStoreForTest();
  resetHarnessSessionNames();
  useTerminalTabLabelsStore.setState({ byProject: {} });
  useHarnessStatusStore.setState({ byProject: {} });
  useProjectsStore.setState({ projects: [{ id: LOCAL, label: LOCAL, kind: 'local', connection: { kind: 'local', rootPath: '/repo' } }] as never, activeId: LOCAL });
});

afterEach(() => cleanup());

describe('the Pi usage meter and cost (harness.yaml pi section)', () => {
  const meter = (r: ReturnType<typeof render>) => r.container.querySelector('[data-agent-usage]');

  it('no harness.yaml: the context meter shows, the cost does not', async () => {
    const r = await mount([piSession, IDLE, USAGE]);
    expect(meter(r)?.querySelector('[data-agent-usage-context]')).not.toBeNull();
    expect(meter(r)?.textContent).toContain('6%');
    expect(meter(r)?.querySelector('[data-agent-usage-cost]')).toBeNull();
    expect(meter(r)?.getAttribute('title')).not.toContain('cost');
  });

  it('a pi section naming cost draws it; one naming only context-used does not', async () => {
    api.agent.harnessStatus.mockResolvedValue({ config: { pi: section(['context-used', 'cost']) }, notices: [] });
    const both = await mount([piSession, IDLE, USAGE]);
    expect(meter(both)?.querySelector('[data-agent-usage-cost]')?.textContent).toBe('· $0.03');
    both.unmount();
    useHarnessStatusStore.setState({ byProject: {} });
    api.agent.harnessStatus.mockResolvedValue({ config: { pi: section(['context-used']) }, notices: [] });
    const contextOnly = await mount([piSession, IDLE, USAGE]);
    expect(meter(contextOnly)?.querySelector('[data-agent-usage-context]')).not.toBeNull();
    expect(meter(contextOnly)?.querySelector('[data-agent-usage-cost]')).toBeNull();
    contextOnly.unmount();
    useHarnessStatusStore.setState({ byProject: {} });
    api.agent.harnessStatus.mockResolvedValue({ config: { pi: section(['cost']) }, notices: [] });
    const costOnly = await mount([piSession, IDLE, USAGE]);
    expect(meter(costOnly)?.querySelector('[data-agent-usage-context]')).toBeNull();
    expect(meter(costOnly)?.querySelector('[data-agent-usage-cost]')?.textContent).toBe('$0.03');
  });

  it('a section for Claude only is not a section for Pi: the cost stays hidden', async () => {
    api.agent.harnessStatus.mockResolvedValue({ config: { claude: section(['cost']) }, notices: [] });
    const r = await mount([piSession, IDLE, USAGE]);
    expect(meter(r)?.querySelector('[data-agent-usage-context]')).not.toBeNull();
    expect(meter(r)?.querySelector('[data-agent-usage-cost]')).toBeNull();
  });

  it('no usage reported (an older host, or no settled run yet): no meter', async () => {
    const r = await mount([piSession, IDLE]);
    expect(meter(r)).toBeNull();
  });
});

describe('the extensions status row', () => {
  const status = { title: 'pi - <b>project</b>', statuses: [{ key: 'a', text: 'ready' }, { key: 'b', text: 'step 3' }], widgets: [{ key: 'w', lines: ['--- Widget ---', 'line two'] }] };

  it('shows the title, the statuses on one line and the widget lines, all as plain text', async () => {
    const r = await mount([piSession, IDLE, { type: 'extensions', status }]);
    const row = r.container.querySelector('[data-agent-extensions]')!;
    expect(row).not.toBeNull();
    expect(row.querySelector('[data-agent-extensions-title]')?.textContent).toBe('pi - <b>project</b>');
    expect(row.querySelector('b')).toBeNull();
    expect(row.querySelector('[data-agent-extensions-status]')?.textContent).toBe('ready · step 3');
    expect([...row.querySelectorAll('[data-agent-extensions-widget="w"]')].map((l) => l.textContent)).toEqual(['--- Widget ---', 'line two']);
    expect(row.getAttribute('title')).toBe('pi - <b>project</b>\na: ready\nb: step 3\n--- Widget ---\nline two');
    expect(r.getByRole('region', { name: 'Extensions' })).toBe(row);
  });

  it('nothing reported, or a view without the field (an older host): no row', async () => {
    const none = await mount([piSession, IDLE]);
    expect(none.container.querySelector('[data-agent-extensions]')).toBeNull();
    none.unmount();
    const old = await mount([piSession, IDLE], (v) => {
      delete v.extensionStatus;
      delete v.sessionName;
    });
    expect(old.container.querySelector('[data-agent-extensions]')).toBeNull();
    expect(old.getByRole('textbox')).toBeInTheDocument();
    expect(label()).toBeUndefined();
  });
});

describe('the session name names the tab', () => {
  it('an attach to a named session names a tab the user has not named', async () => {
    await mount([piSession, IDLE, { type: 'name', name: 'From an extension' }]);
    expect(label()).toBe('From an extension');
  });

  it('a name the user gave the tab is not replaced by the name the session already had', async () => {
    useTerminalTabLabelsStore.getState().rename(LOCAL, 'agent:ag', 'Mine');
    await mount([piSession, IDLE, { type: 'name', name: 'From an extension' }]);
    expect(label()).toBe('Mine');
  });

  it('the pane reads the name only once its view holds the session', async () => {
    await mount([IDLE, { type: 'name', name: 'Before the session' }]);
    expect(label()).toBeUndefined();
  });

  it('a view without the session yet is not observed (its empty default is not "no name")', () => {
    const { rerender } = renderHook(({ name, ready }) => useHarnessSessionName(LOCAL, 'ag', name, ready), {
      initialProps: { name: null as string | null, ready: false },
    });
    useTerminalTabLabelsStore.getState().rename(LOCAL, 'agent:ag', 'Mine');
    rerender({ name: 'Pi name', ready: true });
    expect(label()).toBe('Mine');
  });

  it('a later name never replaces a label the user set; a clear goes back only while the tab has the applied name', () => {
    const { rerender } = renderHook(({ name }) => useHarnessSessionName(LOCAL, 'ag', name, true), { initialProps: { name: null as string | null } });
    expect(label()).toBeUndefined();
    rerender({ name: 'First' });
    expect(label()).toBe('First');
    useTerminalTabLabelsStore.getState().rename(LOCAL, 'agent:ag', 'Mine');
    rerender({ name: 'Second' });
    expect(label()).toBe('Mine');
    rerender({ name: null });
    expect(label()).toBe('Mine');
    rerender({ name: 'Third' });
    expect(label()).toBe('Mine');
  });

  it('a label the harness applied follows the later names, and a clear removes it', () => {
    const { rerender } = renderHook(({ name }) => useHarnessSessionName(LOCAL, 'ag', name, true), { initialProps: { name: 'First' as string | null } });
    expect(label()).toBe('First');
    rerender({ name: 'Second' });
    expect(label()).toBe('Second');
    rerender({ name: null });
    expect(label()).toBeUndefined();
    rerender({ name: 'Third' });
    expect(label()).toBe('Third');
  });

  it('a rename by the user after a harness-applied name stops every later rename', () => {
    const { rerender } = renderHook(({ name }) => useHarnessSessionName(LOCAL, 'ag', name, true), { initialProps: { name: 'First' as string | null } });
    rerender({ name: 'Second' });
    expect(label()).toBe('Second');
    useTerminalTabLabelsStore.getState().rename(LOCAL, 'agent:ag', 'Mine');
    rerender({ name: 'Third' });
    expect(label()).toBe('Mine');
    rerender({ name: 'Fourth' });
    expect(label()).toBe('Mine');
    useTerminalTabLabelsStore.getState().rename(LOCAL, 'agent:ag', 'Second');
    rerender({ name: 'Fifth' });
    expect(label()).toBe('Second');
  });

  it('a name the user set before any harness name is kept when the session is named later', () => {
    const { rerender } = renderHook(({ name }) => useHarnessSessionName(LOCAL, 'ag', name, true), { initialProps: { name: null as string | null } });
    useTerminalTabLabelsStore.getState().rename(LOCAL, 'agent:ag', 'Mine');
    rerender({ name: 'From an extension' });
    expect(label()).toBe('Mine');
  });
});
