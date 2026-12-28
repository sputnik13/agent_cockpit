// @vitest-environment jsdom
/**
 * agy's composer in the pane (docs/design/agent-pane-controls.md wave A2, AT-A2-4): Send now on a queued message,
 * image attach and the `@` file list, each shown only where the agy session reports the capability, so a host older
 * than wave A2 (none of them reported) shows none. Generic pane plumbing fed by the adapter's events.
 */
import { describe, expect, it } from 'vitest';
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { LOCAL, agentApi as api, mountAgentPane, setupAgentPaneTest } from '../testing/agentPaneHarness';

import type { AgentEvent, HarnessCapabilities } from '@shared/agent/types';
import { PNG_1PX, pngImage } from '@shared/agent/fixtures/images';

import { useDraftStore } from './draftStore';

const ref = { projectId: LOCAL, agentId: 'ag' };

const flush = async (): Promise<void> => {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
};

/** What an agy adapter of wave A1 reported (no steer, images or mentions), plus `caps`. */
const agySession = (caps: Partial<HarnessCapabilities>): AgentEvent => ({
  type: 'session',
  sessionId: '3f2a9c4e-5b6d-4e7f-8a9b-0c1d2e3f4a5b',
  harness: 'agy',
  model: 'Gemini Neon',
  capabilities: { commands: 'slash', steer: false, usage: { tokens: true, contextWindow: true, costUsd: false, rateLimits: false }, ...caps } as HarnessCapabilities,
  setup: { model: 'Gemini Neon', permissionMode: 'Ask', settingSources: [], mcp: [], notLoaded: [], unsupported: [] },
});
const IDLE: AgentEvent = { type: 'status', state: 'idle' };
const RUNNING: AgentEvent[] = [
  { type: 'turn', phase: 'started', turnId: 't1' },
  { type: 'status', state: 'running' },
];
const A2 = { steer: true, images: true, fileMentions: true };

const mount = (events: AgentEvent[]) => mountAgentPane(events, { harness: 'agy', flush });

const box = (r: ReturnType<typeof render>): HTMLTextAreaElement => r.getByRole('textbox') as HTMLTextAreaElement;
const attachButton = (r: ReturnType<typeof render>) => r.container.querySelector('[data-agent-attach-image]');
const pngFile = (): File => new File([Uint8Array.from(atob(PNG_1PX), (c) => c.charCodeAt(0))], 'pasted.png', { type: 'image/png' });
const type = (el: HTMLTextAreaElement, value: string): void => {
  fireEvent.change(el, { target: { value } });
  el.setSelectionRange(value.length, value.length);
  fireEvent.keyUp(el, { key: value.at(-1) ?? '' });
};

setupAgentPaneTest({ reset: () => useDraftStore.setState({ byKey: {} }) });

describe("agy's Send now", () => {
  it('a queued message during a running turn offers Send now, which asks main to add it to the turn', async () => {
    const r = await mount([agySession(A2), ...RUNNING, { type: 'queue', items: [{ id: 'q1', text: 'and this' }] }]);
    const now = r.getByRole('button', { name: 'Send queued message 1 now' });
    fireEvent.click(now);
    await flush();
    expect(api.agent.sendQueuedNow).toHaveBeenCalledWith(ref, 'q1');
  });

  it('an agy session of an older host (no steer) offers no Send now', async () => {
    const r = await mount([agySession({}), ...RUNNING, { type: 'queue', items: [{ id: 'q1', text: 'and this' }] }]);
    expect(r.queryByRole('button', { name: 'Send queued message 1 now' })).toBeNull();
  });
});

describe("agy's images", () => {
  it('announced: the attach button picks through main and the images go with the message', async () => {
    api.agent.pickImages.mockResolvedValue({ images: [pngImage('a.png')], refused: [] });
    const r = await mount([agySession(A2), IDLE]);
    fireEvent.click(attachButton(r)!);
    await flush();
    fireEvent.change(box(r), { target: { value: 'what is this?' } });
    fireEvent.click(r.getByRole('button', { name: 'Send' }));
    await flush();
    expect(api.agent.send).toHaveBeenCalledWith(ref, 'what is this?', [pngImage('a.png')]);
  });

  it('not announced: no attach, and a pasted image is refused with why', async () => {
    const r = await mount([agySession({ ...A2, images: false }), IDLE]);
    expect(attachButton(r)).toBeNull();
    fireEvent.paste(box(r), { clipboardData: { files: [pngFile()], types: ['Files'], getData: () => '' } });
    await flush();
    expect(r.getByRole('alert')).toHaveTextContent('Antigravity cannot take images with the model in use');
    expect(r.container.querySelectorAll('[data-agent-attached-image]')).toHaveLength(0);
  });
});

describe("agy's @ file list", () => {
  it('lists the files the session finds for the word after @, and Enter puts the path into the message', async () => {
    api.agent.searchFiles.mockResolvedValue({ files: [{ path: 'src/app.ts', dir: false }], truncated: false });
    const r = await mount([agySession(A2), IDLE]);
    const el = box(r);
    type(el, 'read @src/ap');
    await waitFor(() => expect(r.container.querySelector('[data-agent-mentions]')).not.toBeNull());
    expect(api.agent.searchFiles).toHaveBeenLastCalledWith(ref, 'src/ap');
    fireEvent.keyDown(el, { key: 'Enter' });
    expect(el.value).toBe('read @src/app.ts ');
  });

  it('an agy session of an older host (no fileMentions) gets no list and no search', async () => {
    const r = await mount([agySession({ steer: true }), IDLE]);
    type(box(r), 'read @src/ap');
    // Past the search's debounce.
    await act(async () => new Promise((resolve) => setTimeout(resolve, 250)));
    expect(api.agent.searchFiles).not.toHaveBeenCalled();
    expect(r.container.querySelector('[data-agent-mentions]')).toBeNull();
  });
});
