// @vitest-environment jsdom
/** The typed `!command`: asked in the pane, run only by the confirm's Run (docs/design/agent-pane-controls.md "Shell escape"). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { emptyAgentView, foldAgentEvent, type AgentSnapshot } from '@shared/agent/fold';
import type { AgentEvent, HarnessCapabilities, HarnessId } from '@shared/agent/types';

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
import { applyAgentPush, resetAgentStoreForTest } from './agentStore';
import { AgentPane } from './AgentPane';
import { useDraftStore } from './draftStore';
import { useHarnessStatusStore } from './harnessStatusStore';
import { parseShellCommand } from './shellCommand';
import { ShellConfirm } from './ShellConfirm';
import { PNG_1PX } from '@shared/agent/fixtures/images';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const LOCAL = 'p-local';
const REMOTE = 'p-remote';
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

const CODEX = { shell: { excludeFromContext: false } };
const PI = { shell: { excludeFromContext: true } };

async function mount(
  harness: HarnessId,
  caps: Partial<HarnessCapabilities>,
  state: 'idle' | 'running' = 'idle',
  projectId = LOCAL,
  extra: AgentEvent[] = [],
) {
  let view = emptyAgentView('e');
  [session(harness, caps), ...extra, { type: 'status', state } as AgentEvent].forEach((event, i) => (view = foldAgentEvent(view, { epoch: 'e', seq: i + 1, event })));
  const snap: AgentSnapshot = { ...view, agentId: 'ag', cwd: '/repo', harness, link: 'attached', linkDetail: null };
  api.agent.snapshot.mockResolvedValue(snap);
  const r = render(<AgentPane projectId={projectId} agentId="ag" active />);
  await flush();
  // The mount-time focus of the message box (a frame later) is settled before anything is typed.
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
    projects: [
      { id: LOCAL, label: LOCAL, kind: 'local', connection: { kind: 'local', rootPath: '/repo' } },
      { id: REMOTE, label: REMOTE, kind: 'remote', connection: { kind: 'remote', host: 'devbox', remotePath: '/repo' } },
    ] as never,
    activeId: LOCAL,
  });
});

afterEach(() => cleanup());

describe('a typed !command', () => {
  it('Enter asks first and runs nothing; the confirm shows the command, where and that it runs without a sandbox', async () => {
    const r = await mount('codex', CODEX);
    await type(r, '!git status');
    expect(api.agent.shell).not.toHaveBeenCalled();
    expect(api.agent.send).not.toHaveBeenCalled();
    const ask = r.getByRole('alertdialog');
    expect(ask).toHaveTextContent('Run this command on this computer?');
    expect(ask.querySelector('[data-agent-shell-command]')).toHaveTextContent('git status');
    expect(ask).toHaveTextContent('/repo');
    expect(ask).toHaveTextContent(/without a sandbox, with full access/);
    expect(ask).toHaveTextContent(/The model reads the command and its output with your next message/);
    // Cancel is the default.
    expect(r.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    // Pressing Enter again in the message box does not run it either.
    fireEvent.keyDown(box(r), { key: 'Enter' });
    await flush();
    expect(api.agent.shell).not.toHaveBeenCalled();
    expect(box(r).value).toBe('!git status');
  });

  it('Run runs exactly the confirmed command with the confirm, and clears the message box', async () => {
    const r = await mount('codex', CODEX);
    await type(r, '!  git status ');
    fireEvent.click(r.getByRole('button', { name: 'Run command' }));
    await flush();
    expect(api.agent.shell).toHaveBeenCalledTimes(1);
    expect(api.agent.shell).toHaveBeenCalledWith(ref, 'git status', { confirmed: true });
    expect(api.agent.send).not.toHaveBeenCalled();
    expect(box(r).value).toBe('');
    expect(r.queryByRole('alertdialog')).toBeNull();
    expect(box(r)).toHaveFocus();
  });

  it('Cancel and Escape withdraw the confirm and keep the text; an edit withdraws it too', async () => {
    const r = await mount('codex', CODEX);
    await type(r, '!ls');
    fireEvent.click(r.getByRole('button', { name: 'Cancel' }));
    expect(r.queryByRole('alertdialog')).toBeNull();
    expect(box(r).value).toBe('!ls');
    await type(r, '!ls');
    fireEvent.keyDown(r.getByRole('alertdialog'), { key: 'Escape' });
    expect(r.queryByRole('alertdialog')).toBeNull();
    expect(box(r)).toHaveFocus();
    await type(r, '!ls');
    fireEvent.keyDown(box(r), { key: 'Escape' });
    expect(r.queryByRole('alertdialog')).toBeNull();
    await type(r, '!ls');
    fireEvent.change(box(r), { target: { value: '!rm -rf x' } });
    expect(r.queryByRole('alertdialog')).toBeNull();
    expect(api.agent.shell).not.toHaveBeenCalled();
  });

  it('!! keeps the output out where the harness can (Pi), on the named remote host', async () => {
    const r = await mount('pi', PI, 'idle', REMOTE);
    await type(r, '!!ls');
    expect(r.getByRole('alertdialog')).toHaveTextContent('Run this command on devbox?');
    expect(r.getByRole('alertdialog')).toHaveTextContent(/kept out of the conversation/);
    fireEvent.click(r.getByRole('button', { name: 'Run command' }));
    await flush();
    expect(api.agent.shell).toHaveBeenCalledWith({ projectId: REMOTE, agentId: 'ag' }, 'ls', { excludeFromContext: true, confirmed: true });
  });

  it('a turn that starts while the confirm is open disables Run until it ended', async () => {
    const r = await mount('codex', CODEX);
    await type(r, '!ls');
    act(() => applyAgentPush({ ...ref, epoch: 'e', seq: 3, event: { type: 'status', state: 'running' } }));
    expect(r.getByRole('button', { name: 'Run command' })).toBeDisabled();
    expect(r.getByRole('alertdialog')).toHaveTextContent('Codex is working: run it when the turn has ended.');
    fireEvent.click(r.getByRole('button', { name: 'Run command' }));
    await flush();
    expect(api.agent.shell).not.toHaveBeenCalled();
    act(() => applyAgentPush({ ...ref, epoch: 'e', seq: 4, event: { type: 'status', state: 'idle' } }));
    expect(r.getByRole('button', { name: 'Run command' })).toBeEnabled();
  });

  it('a refused run puts the text back and shows why', async () => {
    api.agent.shell.mockRejectedValue(new Error('A turn is running: run the command when it has ended'));
    const r = await mount('codex', CODEX);
    await type(r, '!ls');
    fireEvent.click(r.getByRole('button', { name: 'Run command' }));
    await flush();
    expect(r.getByRole('alert')).toHaveTextContent('A turn is running');
    expect(box(r).value).toBe('!ls');
  });

  it('is refused before any confirm: a harness refusal, !! where it cannot, a busy session', async () => {
    const ro = await mount('pi', { shell: { excludeFromContext: true, refusal: 'This session has read-only tools, and a shell command would run with full access' } });
    await type(ro, '!ls');
    expect(ro.getByRole('alert')).toHaveTextContent('read-only tools');
    expect(ro.queryByRole('alertdialog')).toBeNull();
    expect(box(ro).value).toBe('!ls');
    ro.unmount();

    const codex = await mount('codex', CODEX);
    await type(codex, '!!ls');
    expect(codex.getByRole('alert')).toHaveTextContent("Codex keeps a shell command's output in the conversation");
    await type(codex, '!');
    expect(codex.getByRole('alert')).toHaveTextContent('Type a command after !');
    codex.unmount();

    const busy = await mount('codex', CODEX, 'running');
    await type(busy, '!ls');
    expect(busy.getByRole('alert')).toHaveTextContent('Codex is working: run the command when the current turn has ended.');
    expect(busy.queryByRole('alertdialog')).toBeNull();
    expect(api.agent.shell).not.toHaveBeenCalled();
    expect(api.agent.send).not.toHaveBeenCalled();
  });

  it('is refused before any confirm with two lines, or with images attached', async () => {
    const r = await mount('codex', { ...CODEX, images: true });
    await type(r, '!ls\nrm -rf x');
    expect(r.getByRole('alert')).toHaveTextContent('A shell command is one line');
    expect(r.queryByRole('alertdialog')).toBeNull();
    const png = new File([Uint8Array.from(atob(PNG_1PX), (c) => c.charCodeAt(0))], 'a.png', { type: 'image/png' });
    fireEvent.paste(box(r), { clipboardData: { files: [png], types: ['Files'], getData: () => '' } });
    await flush();
    expect(r.container.querySelectorAll('[data-agent-attached-image]')).toHaveLength(1);
    await type(r, '!ls');
    expect(r.getByRole('alert')).toHaveTextContent('Images go with a message, not a shell command');
    expect(r.queryByRole('alertdialog')).toBeNull();
    expect(box(r).value).toBe('!ls');
    expect(api.agent.shell).not.toHaveBeenCalled();
    expect(api.agent.send).not.toHaveBeenCalled();
  });

  it('a session that stops being live withdraws the confirm; it does not come back with the session', async () => {
    const r = await mount('codex', CODEX);
    await type(r, '!ls');
    expect(r.getByRole('alertdialog')).toBeInTheDocument();
    act(() => applyAgentPush({ ...ref, epoch: 'e', seq: 3, event: { type: 'status', state: 'ended' } }));
    expect(r.queryByRole('alertdialog')).toBeNull();
    act(() => applyAgentPush({ ...ref, epoch: 'e', seq: 4, event: { type: 'status', state: 'idle' } }));
    await flush();
    expect(r.queryByRole('alertdialog')).toBeNull();
    expect(r.container.querySelector('[data-agent-shell-run]')).toBeNull();
    expect(api.agent.shell).not.toHaveBeenCalled();
  });

  it('the confirm draws runs of spaces and tabs, gives the length, and says when more is below', async () => {
    const r = await mount('codex', CODEX);
    await type(r, '!echo a     ; rm -rf x\tb');
    const ask = r.getByRole('alertdialog');
    const runs = [...ask.querySelectorAll('[data-agent-shell-whitespace]')];
    // The marks are hidden from a screen reader, which reads visually hidden text instead.
    const said = (e: Element) => [e.querySelector('[aria-hidden="true"]')!.textContent, e.querySelector('.sr-only')!.textContent!.trim()];
    expect(runs.map(said)).toEqual([
      ['·····', '5 spaces'],
      ['→', '1 tab'],
    ]);
    expect(ask.querySelector('[data-agent-shell-command]')).toHaveTextContent('echo a····· 5 spaces ; rm -rf x→ 1 tab b');
    expect(ask.querySelector('[data-agent-shell-length]')).toHaveTextContent('23 characters, one line');
    expect(ask.querySelector('[data-agent-shell-more]')).toBeNull();
    fireEvent.click(r.getByRole('button', { name: 'Cancel' }));

    // A box that scrolls says so.
    const tall = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(500);
    try {
      await type(r, '!' + 'x'.repeat(3000));
      expect(r.getByRole('alertdialog').querySelector('[data-agent-shell-more]')).toHaveTextContent('More of the command is below');
    } finally {
      tall.mockRestore();
    }
  });

  it('a space other than U+0020 is refused before any confirm, and the confirm would draw one all the same', async () => {
    const r = await mount('codex', CODEX);
    await type(r, '!rm\u00a0-rf x');
    expect(r.getByRole('alert')).toHaveTextContent('a space character other than a plain space');
    expect(r.queryByRole('alertdialog')).toBeNull();
    r.unmount();
    const c = render(<ShellConfirm command={'a\u00a0b\u3000\u2003c\t\td'} excludeFromContext={false} name="Codex" host={null} dir="/repo" busy={false} onRun={() => {}} onCancel={() => {}} />);
    const runs = [...c.container.querySelectorAll('[data-agent-shell-whitespace]')].map((e) => [
      e.querySelector('[aria-hidden="true"]')!.textContent,
      e.querySelector('.sr-only')!.textContent!.trim(),
    ]);
    expect(runs).toEqual([
      ['⍽', '1 unusual space'],
      ['⍽⍽', '2 unusual spaces'],
      ['→→', '2 tabs'],
    ]);
  });

  it('opens the row of a command the user ran, and leaves a model command closed', async () => {
    const item = (id: string, shell: boolean): AgentEvent => ({
      type: 'item',
      item: { id, kind: 'command', title: shell ? '! ls' : 'ls', status: 'completed', input: 'ls', output: `out-${id}`, ...(shell ? { meta: { shell: true } } : {}) },
    });
    const r = await mount('codex', CODEX, 'idle', LOCAL, [item('mine', true), item('model', false)]);
    const row = (id: string) => r.container.querySelector(`[data-agent-item="${id}"] [aria-expanded]`)!;
    expect(row('mine')).toHaveAttribute('aria-expanded', 'true');
    expect(row('model')).toHaveAttribute('aria-expanded', 'false');
  });

  it('is plain text where the session runs no shell command (Claude, an older host)', async () => {
    const claude = await mount('claude', {});
    await type(claude, '!ls');
    expect(api.agent.send).toHaveBeenCalledWith(ref, '!ls');
    expect(claude.queryByRole('alertdialog')).toBeNull();
    claude.unmount();
    api.agent.send.mockClear();
    const old = await mount('codex', {});
    await type(old, '!ls');
    expect(api.agent.send).toHaveBeenCalledWith(ref, '!ls');
    expect(api.agent.shell).not.toHaveBeenCalled();
  });

  it('the key line names ! only where a command can run', async () => {
    const r = await mount('codex', CODEX);
    expect(r.container.querySelector('[data-agent-send-hint]')).toHaveTextContent('! shell command');
    r.unmount();
    const ro = await mount('pi', { shell: { excludeFromContext: true, refusal: 'read-only' } });
    expect(ro.container.querySelector('[data-agent-send-hint]')).not.toHaveTextContent('shell command');
  });
});

describe('parseShellCommand', () => {
  it('is null for a message, and for any text where the session runs no shell command', () => {
    expect(parseShellCommand('hello', CODEX, 'Codex', false)).toBeNull();
    expect(parseShellCommand('!ls', {}, 'Claude', false)).toBeNull();
    expect(parseShellCommand('!ls', null, 'Claude', false)).toBeNull();
  });

  it('asks for a command the session can run', () => {
    expect(parseShellCommand('!ls', CODEX, 'Codex', false)).toEqual({ kind: 'ask', command: 'ls', excludeFromContext: false });
    expect(parseShellCommand('!!ls', PI, 'Pi', false)).toEqual({ kind: 'ask', command: 'ls', excludeFromContext: true });
  });

  it('refuses a line break, a control character, an invisible one', () => {
    for (const text of ['!ls\nrm x', '!echo \u001b[2J', '!rm​ -rf x']) {
      expect(parseShellCommand(text, CODEX, 'Codex', false)).toMatchObject({ kind: 'refused' });
    }
  });
});

describe('the one way a shell command runs from the renderer', () => {
  /**
   * A source scan, not a proof: it finds every reference to a `shell` member in the renderer's code (comments removed)
   * by dot, optional-chain or bracket access and by destructuring, allows only the capability and row-meta reads, and
   * requires the one call in `AgentPane.tsx`. A name built at runtime (`Reflect.get(api, 'sh' + 'ell')`) or an alias
   * of the whole `agent` object passed elsewhere and called there by such a name would not be seen; the confirm in
   * main (`confirmed: true`) and its own tests cover the IPC side.
   */
  it("agent.shell is reached from exactly one place, the confirm's Run in AgentPane", () => {
    const root = join(__dirname, '..');
    const READS = [/capabilities\.shell\b/g, /caps\?\.shell\b/g, /meta\?\.\['shell'\]/g];
    const REFS = /(?:\??\.\s*shell\b)|\[\s*['"`]shell['"`]\s*\]|\{[^{}]*\bshell\b[^{}]*\}\s*=/g;
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) {
          let code = readFileSync(path, 'utf8')
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/(^|[^:])\/\/.*$/gm, '$1');
          for (const r of READS) code = code.replace(r, '');
          for (const m of code.matchAll(REFS)) hits.push(`${path.slice(root.length + 1)}: ${m[0].replace(/\s+/g, ' ')}`);
        }
      }
    };
    walk(root);
    expect(hits).toEqual(['agent/AgentPane.tsx: .shell']);
  });
});
