// @vitest-environment jsdom
/** UT7: the optional OS notification, through a mocked platform seam (no real Notification). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentAttention } from '@shared/agent/attention';

const api = vi.hoisted(() => {
  (globalThis as unknown as { window: Record<string, unknown> }).window.api = {
    agent: { statusWatch: vi.fn() },
    events: {},
    projects: { activate: vi.fn().mockResolvedValue(undefined) },
  };
});
void api;

import { useProjectsStore, useSessionStore } from '../providerClient';
import { useSettingsStore } from '../settings';
import { handleStatusPush, resetAttentionForTest, useAttentionStore, watchAttention } from './attentionStore';
import { HELD_SELECT_TTL_MS, initAttentionNotifications, needNotification, setNotifySeamForTest, type NotifySeam } from './attentionNotifier';
import { useHarnessStore } from './harnessStore';
import { clearUnifiedSelect, registerUnifiedSelect, resetUnifiedSelectForTest } from '../workspace/unifiedTabNav';

const SECRET_TITLE = 'Refactor the payroll secrets';
const SECRET_REQUEST = 'rm -rf /home/secret-project';

let rev = 0;
const need = (projectId: string, agentId: string, pending = 1) =>
  handleStatusPush({
    projectId,
    agentId,
    attention: { state: 'needs-you', pending, title: SECRET_REQUEST, rev: (rev += 1), link: 'attached' } as AgentAttention,
  });

let shown: Array<{ ref: { projectId: string; agentId: string }; title: string; body: string }>;
let openHandlers: Set<(ref: { projectId: string; agentId: string }) => void>;
const click = (ref: { projectId: string; agentId: string }): void => openHandlers.forEach((h) => h(ref));
let focused: boolean;
let restore: () => void;
let off: () => void;

const setNotify = (on: boolean): void =>
  useSettingsStore.setState((s) => ({ settings: { ...s.settings, agentNotify: on } }));

beforeEach(() => {
  rev = 0;
  shown = [];
  openHandlers = new Set();
  focused = false;
  const seam: NotifySeam = {
    windowFocused: () => focused,
    notify: (ref, n) => {
      shown.push({ ref, ...n });
    },
    onOpen: (h) => {
      openHandlers.add(h);
      return () => openHandlers.delete(h);
    },
  };
  restore = setNotifySeamForTest(seam);
  resetAttentionForTest();
  resetUnifiedSelectForTest();
  useSessionStore.setState({
    statuses: { p1: { state: 'connected', since: '' }, p2: { state: 'connected', since: '' } } as never,
  });
  useProjectsStore.setState({
    projects: [
      { id: 'p1', label: 'Alpha', connection: { kind: 'local', rootPath: '/work/alpha' } },
      { id: 'p2', label: 'Beta', connection: { kind: 'local', rootPath: '/work/beta' } },
    ] as never,
    activeId: 'p1',
  });
  useHarnessStore.setState({ byProject: {}, listFailed: {} });
  useHarnessStore
    .getState()
    .addTab('p1', { agentId: 'a1', title: SECRET_TITLE, harness: 'claude', sessionId: null, cwd: '/work/alpha/api' }, true);
  setNotify(true);
  off = initAttentionNotifications();
});
afterEach(() => {
  off();
  restore();
});

describe('OS notification for a new need (UT7)', () => {
  it('is off by default: no notification unless the setting is on', () => {
    setNotify(false);
    need('p1', 'a1');
    expect(shown).toEqual([]);
  });

  it('fires for a new need while the window is unfocused, naming the agent and directory only', () => {
    need('p1', 'a1');
    expect(shown).toHaveLength(1);
    const text = JSON.stringify(shown[0]);
    expect(shown[0]).toMatchObject({ ref: { projectId: 'p1', agentId: 'a1' }, title: 'Claude needs you', body: 'api · Alpha' });
    // Nothing from the conversation: not the session title, not the request.
    expect(text).not.toContain(SECRET_TITLE);
    expect(text).not.toContain('payroll');
    expect(text).not.toContain(SECRET_REQUEST);
    expect(text).not.toContain('secret');
  });

  it('does not fire while the window is focused', () => {
    focused = true;
    need('p1', 'a1');
    expect(shown).toEqual([]);
  });

  it('fires once per new need: not for a repeat, an answer, or a snapshot; again for the next need', async () => {
    need('p1', 'a1', 1);
    need('p1', 'a1', 1); // duplicate
    handleStatusPush({
      projectId: 'p1',
      agentId: 'a1',
      attention: { state: 'idle', pending: 0, title: null, rev: (rev += 1), link: 'attached' },
    }); // answered
    expect(shown).toHaveLength(1);
    need('p1', 'a1', 1); // a second, new need
    expect(shown).toHaveLength(2);
    const w = (window.api as unknown as { agent: { statusWatch: ReturnType<typeof vi.fn> } }).agent;
    w.statusWatch.mockResolvedValue([
      { agentId: 'a9', attention: { state: 'needs-you', pending: 1, title: 't', rev: (rev += 1), link: 'attached' } },
    ]);
    await watchAttention('p1');
    expect(shown).toHaveLength(2);
    expect(useAttentionStore.getState().byProject['p1']!.byAgent['a9']).toBeDefined();
  });

  it('names a tab of another project by that project', () => {
    expect(needNotification('p2', 'zz')).toEqual({ title: 'An agent needs you', body: 'Beta' });
  });

  it('the default bridge seam asks main (explicit ids) and tolerates a missing or failing bridge', async () => {
    restore();
    const notifyNeed = vi.fn().mockRejectedValue(new Error('gone'));
    const w = window.api as unknown as { agent: Record<string, unknown>; events: Record<string, unknown> };
    w.agent.notifyNeed = notifyNeed;
    const open = vi.fn(() => () => {});
    w.events.onAgentNotifyOpen = open;
    off();
    off = initAttentionNotifications();
    need('p1', 'a1');
    await Promise.resolve();
    expect(notifyNeed).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' }, { title: 'Claude needs you', body: 'api · Alpha' });
    expect(open).toHaveBeenCalled();
    delete w.agent.notifyNeed;
    expect(() => need('p1', 'a1', 2)).not.toThrow();
    restore = setNotifySeamForTest({ windowFocused: () => false, notify: () => {}, onOpen: () => () => {} });
  });

  it('clicking selects that tab in the active project (main already focused the window)', () => {
    const select = vi.fn();
    registerUnifiedSelect('p1', { select, order: () => ['agent:a1'], activeId: () => null });
    need('p1', 'a1');
    click({ projectId: 'p1', agentId: 'a1' });
    expect(select).toHaveBeenCalledWith('agent:a1');
  });

  it("clicking a notification of another project switches to it first and selects the tab once it is mounted", async () => {
    const activate = vi.fn().mockResolvedValue(undefined);
    useProjectsStore.setState({ activate } as never);
    useHarnessStore.getState().addTab('p2', { agentId: 'b1', title: 'x', harness: 'codex', sessionId: null, cwd: '/work/beta' }, true);
    need('p2', 'b1');
    expect(shown[0]).toMatchObject({ title: 'Codex needs you', body: 'beta · Beta' });
    click({ projectId: 'p2', agentId: 'b1' });
    expect(activate).toHaveBeenCalledWith('p2');
    // p2's workspace mounts later and lists the tab: the held request is delivered.
    const select = vi.fn();
    registerUnifiedSelect('p2', { select, order: () => ['agent:b1'], activeId: () => null });
    expect(select).toHaveBeenCalledWith('agent:b1');
  });

  it('a held click-selection is dropped when the activation fails, so it cannot select later', async () => {
    const activate = vi.fn().mockRejectedValue(new Error('connect failed'));
    useProjectsStore.setState({ activate } as never);
    click({ projectId: 'p2', agentId: 'b1' });
    await Promise.resolve();
    await Promise.resolve();
    const select = vi.fn();
    registerUnifiedSelect('p2', { select, order: () => ['agent:b1'], activeId: () => null });
    expect(select).not.toHaveBeenCalled();
  });

  it('a held click-selection expires after its TTL', () => {
    vi.useFakeTimers();
    try {
      const activate = vi.fn().mockResolvedValue(undefined);
      useProjectsStore.setState({ activate } as never);
      click({ projectId: 'p2', agentId: 'b1' });
      vi.advanceTimersByTime(HELD_SELECT_TTL_MS + 1);
      const select = vi.fn();
      registerUnifiedSelect('p2', { select, order: () => ['agent:b1'], activeId: () => null });
      expect(select).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('still delivers a held click-selection inside the TTL', () => {
    vi.useFakeTimers();
    try {
      useProjectsStore.setState({ activate: vi.fn().mockResolvedValue(undefined) } as never);
      click({ projectId: 'p2', agentId: 'b1' });
      vi.advanceTimersByTime(HELD_SELECT_TTL_MS - 1000);
      const select = vi.fn();
      registerUnifiedSelect('p2', { select, order: () => ['agent:b1'], activeId: () => null });
      expect(select).toHaveBeenCalledWith('agent:b1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('clearUnifiedSelect (project evicted) drops a held request', () => {
    useProjectsStore.setState({ activate: vi.fn().mockResolvedValue(undefined) } as never);
    click({ projectId: 'p2', agentId: 'b1' });
    clearUnifiedSelect('p2');
    const select = vi.fn();
    registerUnifiedSelect('p2', { select, order: () => ['agent:b1'], activeId: () => null });
    expect(select).not.toHaveBeenCalled();
  });

  it('needs-you -> unknown (reattach) -> needs-you does not notify again; a genuinely new need after unknown does', () => {
    need('p1', 'a1', 1);
    expect(shown).toHaveLength(1);
    handleStatusPush({
      projectId: 'p1',
      agentId: 'a1',
      attention: { state: 'unknown', pending: 0, title: null, rev: (rev += 1), link: 'connecting' },
    });
    need('p1', 'a1', 1); // the same approval, re-reported after the reattach
    expect(shown).toHaveLength(1);
    handleStatusPush({
      projectId: 'p1',
      agentId: 'a1',
      attention: { state: 'unknown', pending: 0, title: null, rev: (rev += 1), link: 'connecting' },
    });
    need('p1', 'a1', 2); // a second request arrived meanwhile
    expect(shown).toHaveLength(2);
  });
});
