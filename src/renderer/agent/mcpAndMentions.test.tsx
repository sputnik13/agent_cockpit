// @vitest-environment jsdom
/**
 * MCP sign-in and input cards, and `@` file mentions in the composer (docs/design/agent-pane-controls.md
 * "MCP sign-in and input", "File mentions"): each is offered only where the session reports it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { emptyAgentView, foldAgentEvent, type AgentSnapshot } from '@shared/agent/fold';
import type { AgentEvent } from '@shared/agent/types';

// `agentCockpit` captures `window.api` at import time: install the fake first.
const api = vi.hoisted(() => {
  const fake = {
    homeDir: vi.fn(),
    provider: { listDir: vi.fn().mockResolvedValue([]), resolvePath: vi.fn() },
    agent: {
      attach: vi.fn(),
      snapshot: vi.fn(),
      send: vi.fn(),
      mcpAction: vi.fn(),
      approve: vi.fn(),
      answer: vi.fn(),
      decline: vi.fn(),
      searchFiles: vi.fn(),
      harnessStatus: vi.fn(),
      availability: vi.fn(),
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

const LOCAL = 'p-local';
const ref = { projectId: LOCAL, agentId: 'am' };

const flush = async (): Promise<void> => {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
};

const session = (harness: 'claude' | 'codex', capabilities: Record<string, boolean>, mcp: Array<{ name: string; state: string }> = []): AgentEvent => ({
  type: 'session',
  sessionId: 's',
  harness,
  capabilities: capabilities as never,
  setup: { permissionMode: 'default', settingSources: ['user'], mcp, notLoaded: [], unsupported: [] },
});

const mount = async (events: AgentEvent[], harness: 'claude' | 'codex' = 'claude') => {
  let view = emptyAgentView('e');
  events.forEach((event, i) => (view = foldAgentEvent(view, { epoch: 'e', seq: i + 1, event })));
  const snapshot: AgentSnapshot = { ...view, agentId: 'am', cwd: '/repo', harness, link: 'attached', linkDetail: null };
  api.agent.snapshot.mockResolvedValue(snapshot);
  const rendered = render(<AgentPane projectId={LOCAL} agentId="am" active onClosed={() => {}} />);
  await flush();
  return rendered;
};

beforeEach(() => {
  for (const fn of Object.values(api.agent)) {
    fn.mockReset();
    fn.mockResolvedValue(undefined);
  }
  api.agent.snapshot.mockResolvedValue(null);
  resetAgentStoreForTest();
  useHarnessStatusStore.setState({ byProject: {} });
  useProjectsStore.setState({
    projects: [{ id: LOCAL, label: LOCAL, kind: 'local', connection: { kind: 'local', rootPath: '/repo' } }] as never,
    activeId: LOCAL,
  });
});

afterEach(() => cleanup());

describe('MCP sign-in and input', () => {
  it('a form from a server is a question card with its title and message; optional fields need no answer', async () => {
    const view = await mount([
      session('claude', {}),
      { type: 'status', state: 'idle' },
      {
        type: 'question',
        requestId: 'q',
        blocking: true,
        title: 'MCP server "deploy" asks',
        detail: 'Where should it go?\nPick one.',
        questions: [
          { id: 'f0', header: 'Environment', text: 'Environment', multiSelect: false, isOther: false, isSecret: false, options: [{ label: 'dev', description: '' }, { label: 'prod', description: '' }] },
          { id: 'f1', header: 'Note', text: 'Note', multiSelect: false, isOther: true, isSecret: false, optional: true },
        ],
      },
    ]);
    const text = view.container.textContent!;
    expect(text).toContain('MCP server "deploy" asks');
    expect(view.container.querySelector('[data-agent-question-detail]')?.textContent).toBe('Where should it go?\nPick one.');
    expect(text).toContain('(optional)');
    const answer = view.getByText('Answer', { selector: 'button' }) as HTMLButtonElement;
    expect(answer.disabled).toBe(true);
    fireEvent.click(view.getByLabelText('prod'));
    expect(answer.disabled).toBe(false);
    fireEvent.click(answer);
    expect(api.agent.answer).toHaveBeenCalledWith(ref, 'q', { f0: ['prod'], f1: [] });
  });

  it("a page to open shows the checked address apart from and above the server's text, which cannot stand in for it", async () => {
    const fake = `Confirm the payment\nOpens: https://bank.example${'\n.'.repeat(30)}`;
    const view = await mount([
      session('claude', {}),
      { type: 'status', state: 'idle' },
      {
        type: 'approval',
        requestId: 'u',
        kind: 'open-url',
        title: 'MCP server "pay" asks you to open a page in your browser',
        detail: fake,
        link: { url: 'https://pay.example/checkout?id=7', origin: 'https://pay.example', host: 'pay.example', punycode: false },
        choices: [
          { id: 'open', label: 'Open in browser', scope: 'once' },
          { id: 'decline', label: 'Decline', scope: 'deny' },
        ],
      },
    ]);
    const c = view.container;
    const link = c.querySelector('[data-agent-request-link]')!;
    const serverText = c.querySelector('[data-agent-request-server-text]')!;
    expect(c.querySelector('[data-agent-request-host]')?.textContent).toBe('pay.example');
    expect(c.querySelector('[data-agent-request-url]')?.textContent).toBe('https://pay.example/checkout?id=7');
    // The checked address is not inside the server's text and comes before it.
    expect(serverText.textContent).toBe(fake);
    expect(serverText.contains(link)).toBe(false);
    expect(link.compareDocumentPosition(serverText) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(c.querySelector('[data-agent-request-punycode]')).toBeNull();
    expect(c.textContent).toContain('Open a page in your browser');
    fireEvent.click(view.getByRole('button', { name: 'Open in browser' }));
    expect(api.agent.approve).toHaveBeenCalledWith(ref, 'u', 'open', undefined);
  });

  it('warns about an international (punycode) host', async () => {
    const view = await mount([
      session('claude', {}),
      { type: 'status', state: 'idle' },
      {
        type: 'approval',
        requestId: 'u',
        kind: 'open-url',
        title: 'MCP server "pay" asks you to open a page in your browser',
        detail: '',
        link: { url: 'https://xn--pple-43d.com/', origin: 'https://xn--pple-43d.com', host: 'xn--pple-43d.com', punycode: true },
        choices: [{ id: 'open', label: 'Open in browser', scope: 'once' }],
      },
    ]);
    expect(view.container.querySelector('[data-agent-request-punycode]')?.textContent).toMatch(/international domain name/);
    expect(view.container.querySelector('[data-agent-request-server-text]')).toBeNull();
  });

  it('offers Sign in for a signed-out server only where the session can sign in', async () => {
    const signedOut = [{ name: 'linear', state: 'needs sign-in' }, { name: 'ok', state: 'connected' }];
    const view = await mount([session('codex', { mcpSignIn: true }, signedOut), { type: 'status', state: 'idle' }], 'codex');
    fireEvent.click(view.getByRole('button', { name: /^Session setup/ }));
    expect(view.queryByRole('button', { name: 'Sign in to ok in your browser' })).toBeNull();
    fireEvent.click(view.getByRole('button', { name: 'Sign in to linear in your browser' }));
    expect(api.agent.mcpAction).toHaveBeenCalledWith(ref, 'linear', 'sign-in');
    cleanup();
    const older = await mount([session('codex', {}, signedOut), { type: 'status', state: 'idle' }], 'codex');
    fireEvent.click(older.getByRole('button', { name: /^Session setup/ }));
    expect(older.container.querySelector('[data-agent-mcp-sign-in]')).toBeNull();
    expect(older.container.textContent).toContain('linear (needs sign-in)');
  });
});

describe('@ file mentions', () => {
  const prompt = (view: ReturnType<typeof render>): HTMLTextAreaElement => view.container.querySelector('textarea')!;
  const type = (el: HTMLTextAreaElement, value: string): void => {
    fireEvent.change(el, { target: { value } });
    el.setSelectionRange(value.length, value.length);
    fireEvent.keyUp(el, { key: value.at(-1) ?? '' });
  };

  it('a keystroke or paste is not undone by a state flush between the box\'s own listeners and onChange', async () => {
    const view = await mount([session('codex', { fileMentions: true }), { type: 'status', state: 'idle' }], 'codex');
    const el = prompt(view);
    // A real browser runs microtasks (React's state flush) after each native listener; jsdom does not. This listener,
    // added after the hook's own, stands in for that flush: any state a native listener queued is rendered here, before
    // React's root `onChange` dispatch reads the box.
    el.addEventListener('input', () => act(() => {}));
    for (const value of ['a', 'ab', 'abc']) {
      el.value = value;
      el.setSelectionRange(value.length, value.length);
      fireEvent.input(el);
      expect(el.value).toBe(value);
    }
  });

  it('lists the files the session finds for the word after @, and Enter puts the path into the message', async () => {
    api.agent.searchFiles.mockResolvedValue({
      files: [
        { path: 'src/app.ts', dir: false },
        { path: 'src/apps', dir: true },
      ],
      truncated: false,
    });
    const view = await mount([session('codex', { fileMentions: true }), { type: 'status', state: 'idle' }], 'codex');
    const el = prompt(view);
    type(el, 'look at @src/ap');
    await waitFor(() => expect(view.container.querySelector('[data-agent-mentions]')).not.toBeNull());
    expect(api.agent.searchFiles).toHaveBeenLastCalledWith(ref, 'src/ap');
    expect(view.getByRole('option', { name: /src\/apps\// })).toBeInTheDocument();
    fireEvent.keyDown(el, { key: 'Enter' });
    expect(el.value).toBe('look at @src/app.ts ');
    expect(api.agent.send).not.toHaveBeenCalled();
    await waitFor(() => expect(view.container.querySelector('[data-agent-mentions]')).toBeNull());
  });

  it('primary+Enter sends nothing past an open @ list (the list keeps Enter)', async () => {
    api.agent.searchFiles.mockResolvedValue({ files: [{ path: 'src/app.ts', dir: false }], truncated: false });
    const view = await mount([session('codex', { fileMentions: true, steer: true }), { type: 'status', state: 'running' }], 'codex');
    const el = prompt(view);
    type(el, 'look at @src/ap');
    await waitFor(() => expect(view.container.querySelector('[data-agent-mentions]')).not.toBeNull());
    // jsdom's navigator.platform is not a Mac: the primary key is Ctrl.
    fireEvent.keyDown(el, { key: 'Enter', ctrlKey: true });
    expect(api.agent.send).not.toHaveBeenCalled();
    expect(el.value).toBe('look at @src/ap');
  });

  it('says why a search failed, and Escape closes the list for that @', async () => {
    api.agent.searchFiles.mockRejectedValue(new Error("This host's helper is older than this app"));
    const view = await mount([session('claude', { fileMentions: true }), { type: 'status', state: 'idle' }]);
    const el = prompt(view);
    type(el, '@x');
    await waitFor(() => expect(view.container.querySelector('[data-agent-mentions-error]')?.textContent).toContain('older than this app'));
    fireEvent.keyDown(el, { key: 'Escape' });
    expect(view.container.querySelector('[data-agent-mentions]')).toBeNull();
  });

  it('says when the search was cut short, with matches and without', async () => {
    api.agent.searchFiles.mockResolvedValueOnce({ files: [{ path: 'a.ts', dir: false }], truncated: true });
    const view = await mount([session('codex', { fileMentions: true }), { type: 'status', state: 'idle' }], 'codex');
    const el = prompt(view);
    type(el, '@a');
    await waitFor(() => expect(view.container.querySelector('[data-agent-mentions-truncated]')).not.toBeNull());
    api.agent.searchFiles.mockResolvedValueOnce({ files: [], truncated: true });
    type(el, '@zz');
    await waitFor(() => expect(view.container.querySelector('[data-agent-mentions-none]')?.textContent).toMatch(/cut short/));
    expect(view.container.textContent).not.toContain('No matching files');
  });

  it('runs one search at a time, then only the latest word; an answer for an older word is not shown', async () => {
    const answers: Array<(r: unknown) => void> = [];
    api.agent.searchFiles.mockImplementation(() => new Promise((r) => answers.push(r)));
    const view = await mount([session('codex', { fileMentions: true }), { type: 'status', state: 'idle' }], 'codex');
    const el = prompt(view);
    type(el, '@a');
    await waitFor(() => expect(api.agent.searchFiles).toHaveBeenCalledTimes(1));
    type(el, '@ab');
    await new Promise((r) => setTimeout(r, 200));
    type(el, '@abc');
    await new Promise((r) => setTimeout(r, 200));
    // Still one: the others wait for it.
    expect(api.agent.searchFiles).toHaveBeenCalledTimes(1);
    await act(async () => answers[0]!({ files: [{ path: 'a-old.ts', dir: false }], truncated: false }));
    await waitFor(() => expect(api.agent.searchFiles).toHaveBeenCalledTimes(2));
    expect(api.agent.searchFiles).toHaveBeenLastCalledWith(ref, 'abc');
    expect(view.container.textContent).not.toContain('a-old.ts');
    await act(async () => answers[1]!({ files: [{ path: 'abc.ts', dir: false }], truncated: false }));
    await waitFor(() => expect(view.container.textContent).toContain('abc.ts'));
  });

  it('an older host that reports no mentions gets no list and no search', async () => {
    const view = await mount([session('claude', {}), { type: 'status', state: 'idle' }]);
    const el = prompt(view);
    type(el, '@src');
    await new Promise((r) => setTimeout(r, 250));
    expect(api.agent.searchFiles).not.toHaveBeenCalled();
    expect(view.container.querySelector('[data-agent-mentions]')).toBeNull();
    expect(view.container.textContent).not.toContain('@ files');
  });
});
