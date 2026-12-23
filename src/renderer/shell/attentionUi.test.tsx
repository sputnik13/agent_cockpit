// @vitest-environment jsdom
/** UT7: the status-bar count and the jump shortcut (primary+Shift+J). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ProjectInfo } from '@shared/ipc/channels';
import type { AgentAttention } from '@shared/agent/attention';
import { useProjectsStore } from '../providerClient';
import { useAttentionStore } from '../agent/attentionStore';
import { registerUnifiedSelect, resetUnifiedSelectForTest } from '../workspace/unifiedTabNav';
import { useAttentionJumpShortcut } from '../workspace/useAttentionJumpShortcut';
import { TooltipProvider } from '../ui';
import { StatusRegion } from './StatusRegion';
import { resetInboxForTest } from '../agent/inboxStore';
import { inboxItem, setInbox } from '../testing/inboxFixtures';

const project = (id: string, label: string): ProjectInfo =>
  ({ id, label, kind: 'local', connection: { kind: 'local', rootPath: `/repo/${id}` } }) as unknown as ProjectInfo;

let rev = 0;
const feed = (projectId: string, agentId: string, state: AgentAttention['state']): void =>
  act(() => {
    useAttentionStore.getState().apply(projectId, agentId, {
      state,
      pending: state === 'needs-you' ? 1 : 0,
      title: null,
      rev: (rev += 1),
      link: 'attached',
    });
  });

beforeEach(() => {
  useProjectsStore.setState({ projects: [project('p1', 'Project A'), project('p2', 'Project B')], activeId: 'p1' });
  useAttentionStore.setState({ byProject: {} });
  resetInboxForTest();
  resetUnifiedSelectForTest();
});
afterEach(() => {
  cleanup();
  useProjectsStore.setState({ projects: [], activeId: null });
});

describe('status bar count', () => {
  it('counts every project with this project in brackets, announces politely, and names the shortcut', () => {
    render(<StatusRegion />, { wrapper: TooltipProvider });
    const region = document.querySelector('[data-attention-count]')!;
    expect(region).toHaveAttribute('aria-live', 'polite');
    expect(region).toBeEmptyDOMElement();
    setInbox([inboxItem({ projectId: 'p1', agentId: 'a' })]);
    expect(region).toHaveTextContent('1 needs you (1 in this project)');
    setInbox([
      inboxItem({ projectId: 'p1', agentId: 'a' }),
      inboxItem({ projectId: 'p1', agentId: 'b' }),
      inboxItem({ projectId: 'p1', agentId: 'c', kind: 'finished' }),
      inboxItem({ projectId: 'p2', agentId: 'z' }),
    ]);
    expect(region).toHaveTextContent('3 need you (2 in this project)');
    expect(screen.getByRole('button', { name: '3 need you (2 in this project)' })).toHaveAttribute('aria-keyshortcuts');
    act(() => useProjectsStore.setState({ activeId: 'p2' }));
    expect(region).toHaveTextContent('3 need you (1 in this project)');
    setInbox([inboxItem({ projectId: 'p1', agentId: 'c', kind: 'finished' })]);
    expect(region).toBeEmptyDOMElement();
  });

  it('the button runs the jump command on the active project', () => {
    const select = vi.fn();
    registerUnifiedSelect('p1', { select, order: () => ['term:x', 'agent:a', 'agent:b'], activeId: () => 'term:x' });
    feed('p1', 'b', 'needs-you');
    setInbox([inboxItem({ projectId: 'p1', agentId: 'b' })]);
    render(<StatusRegion />, { wrapper: TooltipProvider });
    fireEvent.click(screen.getByRole('button', { name: '1 needs you (1 in this project)' }));
    expect(select).toHaveBeenCalledWith('agent:b', { focusRequest: true });
  });
});

function Shortcut(): JSX.Element {
  useAttentionJumpShortcut();
  return <input aria-label="rename" />;
}
const key = (init: KeyboardEventInit, target: EventTarget = window): KeyboardEvent => {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(e);
  return e;
};

describe('jump shortcut', () => {
  const setup = () => {
    const select = vi.fn();
    registerUnifiedSelect('p1', { select, order: () => ['agent:a', 'agent:b'], activeId: () => 'agent:a' });
    feed('p1', 'b', 'needs-you');
    render(<Shortcut />);
    return select;
  };
  // jsdom's navigator.platform is empty, so "primary" is Ctrl here.
  const chord = { key: 'J', ctrlKey: true, shiftKey: true };

  it('jumps from anywhere on primary+Shift+J, and swallows the chord', () => {
    const select = setup();
    const e = key(chord);
    expect(select).toHaveBeenCalledWith('agent:b', { focusRequest: true });
    expect(e.defaultPrevented).toBe(true);
  });

  it('is claimed before a focused element sees it (a terminal would otherwise send it to the shell)', () => {
    setup();
    const seen = vi.fn();
    document.body.addEventListener('keydown', seen);
    key(chord, document.body);
    document.body.removeEventListener('keydown', seen);
    expect(seen).not.toHaveBeenCalled();
  });

  it('ignores key repeat, other chords, and a text input (a tab rename)', () => {
    const select = setup();
    key({ ...chord, repeat: true });
    key({ key: 'j', ctrlKey: true }); // primary+J alone is the shell's newline: not claimed
    key({ ...chord, altKey: true });
    key({ ...chord, metaKey: true });
    key({ key: 'T', ctrlKey: true, shiftKey: true }); // new agent tab is a different command
    key(chord, screen.getByLabelText('rename'));
    expect(select).not.toHaveBeenCalled();
  });

  it('does not collide with the other tab shortcuts', async () => {
    const { matchTabShortcut } = await import('../workspace/tabShortcuts');
    expect(matchTabShortcut({ ...chord, metaKey: false, altKey: false } as never, false)).toBeNull();
  });
});
