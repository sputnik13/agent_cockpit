// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { agentApi as api, flush } from '../testing/agentPaneHarness';
import { emptyAgentView, foldAgentEvent, type AgentSnapshot } from '@shared/agent/fold';

import { resetAgentStoreForTest } from './agentStore';
import { AgentPane } from './AgentPane';
import { ownDraftOf, selectBrowse, selectDraft, useDraftStore } from './draftStore';
import { useHarnessStore } from './harnessStore';

const snap = (agentId: string): AgentSnapshot => {
  const view = foldAgentEvent(emptyAgentView('e'), { epoch: 'e', seq: 1, event: { type: 'status', state: 'idle' } });
  return { ...view, agentId, cwd: '/repo', harness: 'claude', link: 'attached', linkDetail: null };
};
const box = (c: HTMLElement): HTMLTextAreaElement => c.querySelector('textarea')!;

beforeEach(() => {
  for (const fn of Object.values(api.agent)) fn.mockReset();
  api.agent.snapshot.mockImplementation(async (r: { agentId: string }) => snap(r.agentId));
  api.agent.attach.mockResolvedValue(undefined);
  api.agent.send.mockResolvedValue(undefined);
  resetAgentStoreForTest();
  useDraftStore.setState({ byKey: {}, browseByKey: {} });
  useHarnessStore.setState({ byProject: {}, listFailed: {} });
});
afterEach(cleanup);

const mount = (projectId: string, agentId: string) =>
  render(<AgentPane projectId={projectId} agentId={agentId} active />);

describe('composer draft store', () => {
  it('survives an unmount and a remount of the pane (a tab switch that unmounts)', async () => {
    const a = mount('p1', 'a1');
    await flush();
    fireEvent.change(box(a.container), { target: { value: 'half-written prompt' } });
    expect(useDraftStore.getState().byKey['p1 a1']).toBe('half-written prompt');
    a.unmount();
    resetAgentStoreForTest();
    const b = mount('p1', 'a1');
    await flush();
    expect(box(b.container).value).toBe('half-written prompt');
  });

  it('keeps tabs and projects apart (the same agent id under two projects is two composers)', async () => {
    const a = mount('p1', 'a1');
    const b = mount('p2', 'a1');
    const c = mount('p1', 'a2');
    await flush();
    fireEvent.change(box(a.container), { target: { value: 'one' } });
    expect(box(b.container).value).toBe('');
    expect(box(c.container).value).toBe('');
    fireEvent.change(box(b.container), { target: { value: 'two' } });
    expect(useDraftStore.getState().byKey).toEqual({ 'p1 a1': 'one', 'p2 a1': 'two' });
  });

  it('is cleared when the message is sent', async () => {
    const a = mount('p1', 'a1');
    await flush();
    fireEvent.change(box(a.container), { target: { value: 'go' } });
    await flush();
    fireEvent.keyDown(box(a.container), { key: 'Enter' });
    await waitFor(() => expect(api.agent.send).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' }, 'go'));
    expect(useDraftStore.getState().byKey['p1 a1']).toBeUndefined();
    expect(box(a.container).value).toBe('');
  });

  it('a hand-off writes to a tab that is not mounted, and the composer shows it on mount', async () => {
    useDraftStore.getState().append('p1', 'a9', 'selected terminal output');
    useDraftStore.getState().append('p1', 'a9', 'second');
    expect(selectDraft('p1', 'a9')(useDraftStore.getState())).toBe('selected terminal output\n\nsecond');
    const a = mount('p1', 'a9');
    await flush();
    expect(box(a.container).value).toBe('selected terminal output\n\nsecond');
  });

  it('is cleared when the tab is closed and when the project is removed, and only then', () => {
    const tab = (agentId: string) => ({ agentId, title: 't', harness: 'claude' as const, sessionId: null });
    useHarnessStore.getState().addTab('p1', tab('a1'), true);
    useHarnessStore.getState().addTab('p1', tab('a2'), false);
    useHarnessStore.getState().addTab('p2', tab('a1'), true);
    for (const [p, a] of [['p1', 'a1'], ['p1', 'a2'], ['p2', 'a1']] as const) useDraftStore.getState().set(p, a, `${p}${a}`);
    // A disconnect keeps unsent text (the registry restores the same tabs).
    useHarnessStore.getState().clearForDisconnect('p1');
    expect(Object.keys(useDraftStore.getState().byKey)).toHaveLength(3);
    useHarnessStore.getState().restore('p1', [{ agentId: 'a1', harness: 'claude', root: '/r', title: null, startedAt: 1, sessionId: null }]);
    useHarnessStore.getState().removeTab('p1', 'a1');
    expect(useDraftStore.getState().byKey).toEqual({ 'p1 a2': 'p1a2', 'p2 a1': 'p2a1' });
    useHarnessStore.getState().evict('p1');
    expect(useDraftStore.getState().byKey).toEqual({ 'p2 a1': 'p2a1' });
  });

  it('move() carries a draft to another tab id, joining any text already there; no-op without a draft', () => {
    const s = useDraftStore.getState();
    s.move('p', 'nothing', 'b');
    expect(useDraftStore.getState().byKey).toEqual({});
    s.set('p', 'a', 'from a');
    s.set('p', 'b', 'on b');
    s.move('p', 'a', 'b');
    expect(useDraftStore.getState().byKey).toEqual({ 'p b': 'on b\n\nfrom a' });
    s.move('p', 'b', 'b');
    expect(useDraftStore.getState().byKey).toEqual({ 'p b': 'on b\n\nfrom a' });
  });

  it('an empty write removes the entry; an empty append changes nothing', () => {
    const s = useDraftStore.getState();
    s.set('p', 'a', 'x');
    s.set('p', 'a', '');
    s.append('p', 'a', '');
    expect(useDraftStore.getState().byKey).toEqual({});
  });
});

describe('the set-aside draft (recall position) beside a draft', () => {
  const recalled = { index: 0, saved: 'my draft', shown: 'sent before' };
  const browsing = (): void => {
    const s = useDraftStore.getState();
    s.setBrowse('p', 'a', recalled);
    s.set('p', 'a', 'sent before');
  };

  it('is kept while the box holds the recalled message unedited, and ends on any other text', () => {
    browsing();
    expect(selectBrowse('p', 'a')(useDraftStore.getState())).toEqual(recalled);
    expect(ownDraftOf('p', 'a')).toBe('my draft');
    useDraftStore.getState().set('p', 'a', 'sent before!');
    expect(useDraftStore.getState().browseByKey).toEqual({});
    expect(ownDraftOf('p', 'a')).toBe('sent before!');
  });

  it("a send's clear, a tab close and the project's removal end it", () => {
    browsing();
    useDraftStore.getState().set('p', 'a', '');
    expect(useDraftStore.getState().browseByKey).toEqual({});
    browsing();
    useDraftStore.getState().clear('p', 'a');
    expect(useDraftStore.getState().browseByKey).toEqual({});
    browsing();
    useDraftStore.getState().clearProject('p');
    expect(useDraftStore.getState()).toMatchObject({ byKey: {}, browseByKey: {} });
  });

  it("a hand-off appended over an unedited recall goes after the user's own draft", () => {
    browsing();
    useDraftStore.getState().append('p', 'a', 'handed off');
    expect(useDraftStore.getState().byKey).toEqual({ 'p a': 'my draft\n\nhanded off' });
    expect(useDraftStore.getState().browseByKey).toEqual({});
  });

  it('follows a moved draft onto a tab with none of its own, and ends where the texts are joined', () => {
    browsing();
    useDraftStore.getState().move('p', 'a', 'b');
    expect(selectBrowse('p', 'b')(useDraftStore.getState())).toEqual(recalled);
    useDraftStore.getState().set('p', 'c', 'own');
    useDraftStore.getState().move('p', 'b', 'c');
    expect(useDraftStore.getState().browseByKey).toEqual({});
  });
});
