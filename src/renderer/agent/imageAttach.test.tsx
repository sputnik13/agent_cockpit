// @vitest-environment jsdom
/**
 * Images in a prompt, the pane's side (docs/design/agent-pane-controls.md "Images in a prompt"; inventory ranks 6
 * and 24): attach only where the session says it takes images, picked through main or pasted/dropped as bytes, sent
 * with the message, shown in the transcript as main's thumbnail or a placeholder. An older host (no `images`
 * capability) shows no attach and a paste of an image attaches nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { emptyAgentView, foldAgentEvent, type AgentSnapshot } from '@shared/agent/fold';
import type { AgentEvent, HarnessCapabilities } from '@shared/agent/types';
import { PNG_1PX, pngImage } from '@shared/agent/fixtures/images';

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
      sendAllQueuedNow: vi.fn(),
      cancelQueued: vi.fn(),
      takeBackQueued: vi.fn(),
      pickImages: vi.fn(),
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
import { useDraftStore } from './draftStore';
import { useHarnessStatusStore } from './harnessStatusStore';

const LOCAL = 'p-local';
const ref = { projectId: LOCAL, agentId: 'ag' };
const flush = async (): Promise<void> => {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
};
const session = (caps: Partial<HarnessCapabilities>): AgentEvent => ({
  type: 'session',
  sessionId: 's1',
  harness: 'claude',
  model: 'm',
  capabilities: caps as HarnessCapabilities,
  setup: { model: 'm', permissionMode: 'default', settingSources: [], mcp: [], notLoaded: [], unsupported: [] },
});
const IDLE: AgentEvent = { type: 'status', state: 'idle' };
const THUMB = 'data:image/png;base64,' + PNG_1PX;

async function mount(events: AgentEvent[]) {
  let view = emptyAgentView('e');
  events.forEach((event, i) => (view = foldAgentEvent(view, { epoch: 'e', seq: i + 1, event })));
  const snap: AgentSnapshot = { ...view, agentId: 'ag', cwd: '/repo', harness: 'claude', link: 'attached', linkDetail: null };
  api.agent.snapshot.mockResolvedValue(snap);
  const r = render(<AgentPane projectId={LOCAL} agentId="ag" active />);
  await flush();
  return r;
}
const box = (r: ReturnType<typeof render>) => r.getByRole('textbox') as HTMLTextAreaElement;
const attachButton = (r: ReturnType<typeof render>) => r.container.querySelector('[data-agent-attach-image]');
const chips = (r: ReturnType<typeof render>) => r.container.querySelectorAll('[data-agent-attached-image]');
const pngFile = (name = 'pasted.png'): File => new File([Uint8Array.from(atob(PNG_1PX), (c) => c.charCodeAt(0))], name, { type: 'image/png' });
const paste = (r: ReturnType<typeof render>, files: File[]) => fireEvent.paste(box(r), { clipboardData: { files, types: ['Files'], getData: () => '' } });

beforeEach(() => {
  for (const fn of Object.values(api.agent)) {
    fn.mockReset();
    fn.mockResolvedValue(undefined);
  }
  resetAgentStoreForTest();
  useHarnessStatusStore.setState({ byProject: {} });
  useDraftStore.setState({ byKey: {} });
  useProjectsStore.setState({ projects: [{ id: LOCAL, label: LOCAL, kind: 'local', connection: { kind: 'local', rootPath: '/repo' } }] as never, activeId: LOCAL });
});
afterEach(() => cleanup());

describe('attaching images', () => {
  it('an older host (no `images` capability) offers no attach, and a pasted image attaches nothing', async () => {
    const r = await mount([session({}), IDLE]);
    expect(attachButton(r)).toBeNull();
    paste(r, [pngFile()]);
    await flush();
    expect(chips(r)).toHaveLength(0);
  });

  it('a model without images says so on a paste and attaches nothing', async () => {
    const r = await mount([session({ images: false }), IDLE]);
    expect(attachButton(r)).toBeNull();
    paste(r, [pngFile()]);
    await flush();
    expect(chips(r)).toHaveLength(0);
    expect(r.getByRole('alert')).toHaveTextContent('Claude cannot take images with the model in use');
  });

  it('picks through main, shows the images, and sends them with the message', async () => {
    api.agent.pickImages.mockResolvedValue({ images: [pngImage('a.png'), pngImage('b.png')], refused: ['"notes.txt" is not a PNG, JPEG, GIF or WebP image'] });
    const r = await mount([session({ images: true }), IDLE]);
    fireEvent.click(attachButton(r)!);
    await flush();
    expect(api.agent.pickImages).toHaveBeenCalledWith();
    expect(chips(r)).toHaveLength(2);
    expect(r.getByRole('alert')).toHaveTextContent('"notes.txt" is not a PNG');
    fireEvent.click(r.getByRole('button', { name: /^Remove image b\.png/ }));
    expect(chips(r)).toHaveLength(1);
    fireEvent.change(box(r), { target: { value: 'what is this?' } });
    fireEvent.click(r.getByRole('button', { name: 'Send' }));
    await flush();
    expect(api.agent.send).toHaveBeenCalledWith(ref, 'what is this?', [pngImage('a.png')]);
    expect(chips(r)).toHaveLength(0);
  });

  it('attaches a pasted image from its bytes (no path), and a failed send gives the images back', async () => {
    const r = await mount([session({ images: true }), IDLE]);
    paste(r, [pngFile()]);
    await flush();
    expect(chips(r)).toHaveLength(1);
    api.agent.send.mockRejectedValueOnce(new Error('the session is gone'));
    fireEvent.change(box(r), { target: { value: 'look' } });
    fireEvent.click(r.getByRole('button', { name: 'Send' }));
    await flush();
    expect(api.agent.send).toHaveBeenCalledWith(ref, 'look', [{ mimeType: 'image/png', data: PNG_1PX, name: 'pasted.png' }]);
    expect(chips(r)).toHaveLength(1);
    expect(box(r).value).toBe('look');
  });

  it('a dropped image attaches from its bytes; a dropped file that is not an image is refused', async () => {
    const r = await mount([session({ images: true }), IDLE]);
    // Dropped on the message box; the card around it takes the drop.
    const drop = (files: File[]) => fireEvent.drop(box(r), { dataTransfer: { files, types: ['Files'] } });
    drop([new File(['secret'], 'id_rsa', { type: 'text/plain' })]);
    await flush();
    expect(chips(r)).toHaveLength(0);
    expect(r.getByRole('alert')).toHaveTextContent('Only PNG, JPEG, GIF or WebP images can be attached');
    drop([new File(['not really'], 'fake.png', { type: 'image/png' })]);
    await flush();
    expect(chips(r)).toHaveLength(0);
    expect(r.getByRole('alert')).toHaveTextContent('"fake.png" is not a PNG, JPEG, GIF or WebP image');
    drop([pngFile('dropped.png')]);
    await flush();
    expect(chips(r)).toHaveLength(1);
  });

  it('a paste that also carries text pastes the text and attaches nothing', async () => {
    const r = await mount([session({ images: true }), IDLE]);
    const ev = new Event('paste', { bubbles: true, cancelable: true });
    Object.assign(ev, { clipboardData: { files: [pngFile()], types: ['Files', 'text/plain'], getData: (t: string) => (t === 'text/plain' ? 'a cell' : '') } });
    box(r).dispatchEvent(ev);
    await flush();
    expect(ev.defaultPrevented).toBe(false);
    expect(chips(r)).toHaveLength(0);
    // Files alone are taken (and the browser's own paste of them is stopped).
    const files = new Event('paste', { bubbles: true, cancelable: true });
    Object.assign(files, { clipboardData: { files: [pngFile()], types: ['Files'], getData: () => '' } });
    box(r).dispatchEvent(files);
    await flush();
    expect(files.defaultPrevented).toBe(true);
    expect(chips(r)).toHaveLength(1);
  });

  it('a session without images leaves every paste to the browser', async () => {
    const r = await mount([session({ images: false }), IDLE]);
    const ev = new Event('paste', { bubbles: true, cancelable: true });
    Object.assign(ev, { clipboardData: { files: [pngFile()], types: ['Files', 'text/plain'], getData: (t: string) => (t === 'text/plain' ? 'text' : '') } });
    box(r).dispatchEvent(ev);
    await flush();
    expect(ev.defaultPrevented).toBe(false);
    expect(r.queryByRole('alert')).toBeNull();
  });

  it('refuses images with a command the pane runs itself, keeping both', async () => {
    api.agent.pickImages.mockResolvedValue({ images: [pngImage()], refused: [] });
    const r = await mount([session({ images: true }), IDLE]);
    fireEvent.click(attachButton(r)!);
    await flush();
    fireEvent.change(box(r), { target: { value: '/rename shots' } });
    fireEvent.click(r.getByRole('button', { name: 'Send' }));
    await flush();
    expect(r.getByRole('alert')).toHaveTextContent('Images go with a message, not a command');
    expect(api.agent.rename).not.toHaveBeenCalled();
    expect(chips(r)).toHaveLength(1);
    expect(box(r).value).toBe('/rename shots');
  });

  it('refuses images with a Codex /review, which takes no input', async () => {
    api.agent.pickImages.mockResolvedValue({ images: [pngImage()], refused: [] });
    const r = await mount([session({ images: true, review: true }), IDLE]);
    fireEvent.click(attachButton(r)!);
    await flush();
    fireEvent.change(box(r), { target: { value: '/review' } });
    fireEvent.click(r.getByRole('button', { name: 'Send' }));
    await flush();
    expect(r.getByRole('alert')).toHaveTextContent('Images go with a message, not a command');
    expect(api.agent.send).not.toHaveBeenCalled();
    expect(chips(r)).toHaveLength(1);
  });
});

describe('sent images in the transcript and the queue', () => {
  it("shows main's thumbnail for a sent image and a placeholder for a replayed one", async () => {
    const r = await mount([
      session({ images: true }),
      { type: 'user', text: 'first', images: [{ mimeType: 'image/png', bytes: 70, name: 'a.png', thumbnail: THUMB }] },
      { type: 'user', text: 'second', images: [{ mimeType: 'image/jpeg' }, { thumbnail: 'data:text/html;base64,PGI+' } as never] },
      IDLE,
    ]);
    const shown = [...r.container.querySelectorAll('[data-agent-sent-image]')].map((e) => e.getAttribute('data-agent-sent-image'));
    expect(shown).toEqual(['thumbnail', 'placeholder', 'placeholder']);
    expect(r.getByRole('img', { name: /Image: a\.png/ })).toHaveAttribute('src', THUMB);
    expect(r.container.innerHTML).not.toContain('text/html');
  });

  it('Enter in a box holding only images sends no queued message now', async () => {
    api.agent.pickImages.mockResolvedValue({ images: [pngImage()], refused: [] });
    const r = await mount([session({ images: true, steer: true }), { type: 'status', state: 'running' }, { type: 'queue', items: [{ id: 'q1', text: 'waiting' }] } as AgentEvent]);
    fireEvent.click(attachButton(r)!);
    await flush();
    expect(chips(r)).toHaveLength(1);
    fireEvent.keyDown(box(r), { key: 'Enter' });
    await flush();
    expect(api.agent.sendAllQueuedNow).not.toHaveBeenCalled();
    expect(chips(r)).toHaveLength(1);
  });

  it('primary+Enter with text and images queues both, then sends the queue now; a refused send gives them back', async () => {
    api.agent.pickImages.mockResolvedValue({ images: [pngImage()], refused: [] });
    api.agent.send.mockResolvedValue('Message queued until the current turn ends');
    api.agent.sendAllQueuedNow.mockResolvedValue({ sent: 1 });
    const r = await mount([session({ images: true, steer: true }), { type: 'status', state: 'running' }]);
    fireEvent.click(attachButton(r)!);
    await flush();
    fireEvent.change(box(r), { target: { value: 'see this' } });
    // jsdom's navigator.platform is not a Mac: the primary key is Ctrl.
    fireEvent.keyDown(box(r), { key: 'Enter', ctrlKey: true });
    await flush();
    expect(api.agent.send).toHaveBeenCalledWith(ref, 'see this', [pngImage()]);
    expect(api.agent.sendAllQueuedNow).toHaveBeenCalledTimes(1);
    expect(chips(r)).toHaveLength(0);

    api.agent.sendAllQueuedNow.mockClear();
    api.agent.send.mockRejectedValue(new Error('Message not queued: 20 are already waiting'));
    fireEvent.click(attachButton(r)!);
    await flush();
    fireEvent.change(box(r), { target: { value: 'again' } });
    fireEvent.keyDown(box(r), { key: 'Enter', ctrlKey: true });
    await flush();
    expect(chips(r)).toHaveLength(1);
    expect(box(r).value).toBe('again');
    expect(api.agent.sendAllQueuedNow).not.toHaveBeenCalled();
  });

  it('a queued message shows how many images it carries, and Edit gives them back with its text', async () => {
    api.agent.takeBackQueued.mockResolvedValue({ text: 'the full text', images: [pngImage('q.png')] });
    const r = await mount([session({ images: true, steer: true }), { type: 'status', state: 'running' }, { type: 'queue', items: [{ id: 'q1', text: 'the full', images: 1 }] } as AgentEvent]);
    expect(r.container.querySelector('[data-agent-queued-images]')).toHaveAttribute('title', 'With an image');
    fireEvent.click(r.getByRole('button', { name: /^Edit/ }));
    await flush();
    expect(api.agent.takeBackQueued).toHaveBeenCalledWith(ref, 'q1');
    expect(api.agent.cancelQueued).not.toHaveBeenCalled();
    expect(chips(r)).toHaveLength(1);
    expect(box(r).value).toBe('the full text');
  });
});
