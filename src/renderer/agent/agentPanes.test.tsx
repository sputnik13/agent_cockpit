// @vitest-environment jsdom
// The harness installs the fake `window.api` that `providerClient` captures at import: it comes first.
import { LOCAL, agentApi as api, flush, setupAgentPaneTest } from '../testing/agentPaneHarness';
import { tabLabelsOf, useTerminalTabLabelsStore } from '../workspace/terminalTabLabelsStore';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { emptyAgentView, foldAgentEvent, type AgentSnapshot } from '@shared/agent/fold';
import { AGENT_TEXT_LIMIT, type AgentEvent, type AgentPushEvent } from '@shared/agent/types';
import { CODEX_PRESETS, PERMISSION_LABELS, codexPermissionChoice, type CodexPermissions } from '@shared/agent/permissions';

import {
  agentSlotKey,
  applyAgentPush,
  clearAgentProject,
  openAgentSlot,
  useAgentStore,
} from './agentStore';
import { AgentPane } from './AgentPane';
import { useAgentWindowsStore } from './agentWindowsStore';
import { DANGER_DESCRIPTION } from './SessionPickers';
import { useDraftStore } from './draftStore';
import { useHarnessStatusStore } from './harnessStatusStore';
import { locationKey } from '@shared/hostProject/keys';
import { useHostsStore } from '../hosts/hostsStore';

const OTHER = 'p-other-local';
const REMOTE = 'p-remote';
const project = (id: string, kind: 'local' | 'remote'): unknown => ({
  id,
  label: id,
  kind,
  connection: kind === 'local' ? { kind, rootPath: '/repo' } : { kind, host: 'h', remotePath: '/r' },
});

const snapshotOf = (
  agentId: string,
  events: AgentEvent[] = [{ type: 'status', state: 'idle' }],
  over: Partial<AgentSnapshot> = {},
): AgentSnapshot => {
  let view = emptyAgentView('e');
  events.forEach((event, i) => (view = foldAgentEvent(view, { epoch: 'e', seq: i + 1, event })));
  return { ...view, agentId, cwd: '/repo', harness: 'claude', link: 'attached', linkDetail: null, ...over };
};

const message = (text: string, id = text): AgentEvent => ({
  type: 'item',
  item: { id, kind: 'message', title: '', status: 'completed', output: text },
});

const closed = vi.fn();
setupAgentPaneTest({
  projects: [project(LOCAL, 'local'), project(OTHER, 'local'), project(REMOTE, 'remote')],
  activeId: LOCAL,
  snapshot: null,
  reset: () => closed.mockReset(),
  after: () => vi.useRealTimers(),
});
function renderAgent(projectId: string, agentId: string) {
  return render(<AgentPane projectId={projectId} agentId={agentId} active onClosed={closed} />);
}

describe('composer focus for a new session (UT12)', () => {
  const deferredSnapshot = (): ((s: AgentSnapshot) => void) => {
    let resolve!: (s: AgentSnapshot) => void;
    api.agent.snapshot.mockReturnValue(new Promise<AgentSnapshot>((r) => (resolve = r)));
    return resolve;
  };

  it('focuses the composer when it appears after the pane mounted, if nothing else holds focus', async () => {
    const resolve = deferredSnapshot();
    renderAgent(LOCAL, 'a-focus');
    await flush();
    // The mount-time focus request passes while there is no composer (a new session attaches later).
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    expect(document.querySelector('textarea')).toBeNull(); // not attached yet: no composer
    expect(document.activeElement).toBe(document.body);
    resolve(snapshotOf('a-focus'));
    await flush();
    const box = await waitFor(() => {
      const t = document.querySelector('textarea');
      expect(t).not.toBeNull();
      return t as HTMLTextAreaElement;
    });
    await waitFor(() => expect(document.activeElement).toBe(box));
  });

  it('does not take focus from another panel the user moved to meanwhile', async () => {
    const resolve = deferredSnapshot();
    const other = document.createElement('input');
    document.body.appendChild(other);
    renderAgent(LOCAL, 'a-focus2');
    await flush();
    // Let the mount-time focus request pass (no composer yet), as it does in the app, then move on.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    other.focus();
    resolve(snapshotOf('a-focus2'));
    await flush();
    await waitFor(() => expect(document.querySelector('textarea')).not.toBeNull());
    try {
      expect(document.activeElement).toBe(other);
    } finally {
      other.remove();
    }
  });
});

describe('a pane that becomes active while a strip tab is being renamed (in-split agent on the mux)', () => {
  it('leaves the rename input focused, and takes focus when no rename is in progress', async () => {
    api.agent.snapshot.mockResolvedValue(snapshotOf('a-split'));
    const view = render(<AgentPane projectId={LOCAL} agentId="a-split" active={false} onClosed={closed} />);
    const box = await waitFor(() => {
      const t = document.querySelector('textarea');
      expect(t).not.toBeNull();
      return t as HTMLTextAreaElement;
    });
    // The double-click's first click selected the tab; the topology makes the agent's pane active only after the
    // second click opened the rename input.
    const strip = document.createElement('div');
    strip.setAttribute('data-strip-scroller', '');
    const rename = document.createElement('input');
    strip.appendChild(rename);
    document.body.appendChild(strip);
    try {
      rename.focus();
      view.rerender(<AgentPane projectId={LOCAL} agentId="a-split" active onClosed={closed} />);
      await flush();
      expect(document.activeElement).toBe(rename);
      // Without a rename in progress, becoming active still focuses the composer.
      view.rerender(<AgentPane projectId={LOCAL} agentId="a-split" active={false} onClosed={closed} />);
      rename.blur();
      view.rerender(<AgentPane projectId={LOCAL} agentId="a-split" active onClosed={closed} />);
      await flush();
      expect(document.activeElement).toBe(box);
    } finally {
      strip.remove();
    }
  });
});

describe('the keyboard in the All projects area (docs/design/ui-global-area.md, decision 6)', () => {
  const area = (): HTMLButtonElement => {
    const aside = document.createElement('aside');
    aside.setAttribute('data-global-area', '');
    const row = document.createElement('button');
    aside.appendChild(row);
    document.body.appendChild(aside);
    return row;
  };
  afterEach(() => document.querySelectorAll('[data-global-area]').forEach((el) => el.remove()));

  it('a pane that mounts as the shown tab (a project switch) leaves the keyboard in the area', async () => {
    api.agent.snapshot.mockResolvedValue(snapshotOf('a-area-mount'));
    const row = area();
    row.focus();
    renderAgent(LOCAL, 'a-area-mount');
    await waitFor(() => expect(document.querySelector('textarea')).not.toBeNull());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    expect(document.activeElement).toBe(row);
  });

  it('a pane whose composer is already there when it mounts leaves the keyboard in the area', async () => {
    api.agent.snapshot.mockResolvedValue(snapshotOf('a-area-warm'));
    // The slot is loaded by an earlier mount (the project was on screen before), so the composer renders at once.
    const first = renderAgent(LOCAL, 'a-area-warm');
    await waitFor(() => expect(document.querySelector('textarea')).not.toBeNull());
    first.unmount();
    const row = area();
    row.focus();
    renderAgent(LOCAL, 'a-area-warm');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    expect(document.activeElement).toBe(row);
  });

  it('a pane that becomes active leaves the keyboard in the area', async () => {
    api.agent.snapshot.mockResolvedValue(snapshotOf('a-area-active'));
    const view = render(<AgentPane projectId={LOCAL} agentId="a-area-active" active={false} onClosed={closed} />);
    await waitFor(() => expect(document.querySelector('textarea')).not.toBeNull());
    const row = area();
    row.focus();
    view.rerender(<AgentPane projectId={LOCAL} agentId="a-area-active" active onClosed={closed} />);
    await flush();
    expect(document.activeElement).toBe(row);
  });
});

describe('agent output rendering', () => {
  it('renders assistant Markdown but never live markup from agent output', async () => {
    api.agent.snapshot.mockResolvedValue(
      snapshotOf('agent-7', [
        message('**bold** and `code`\n\n- one\n- two\n\n<img src=x onerror=alert(1)> [link](http://x)'),
      ]),
    );
    const { container } = renderAgent(LOCAL, 'agent-7');
    await waitFor(() => expect(container.querySelector('[data-agent-pane] strong')).not.toBeNull());
    const pane = container.querySelector('[data-agent-pane]')!;
    expect(pane.querySelector('strong')?.textContent).toBe('bold');
    expect(pane.querySelectorAll('li')).toHaveLength(2);
    expect(pane.querySelector('img')).toBeNull();
    expect(pane.querySelector('[data-agent-item]')!.innerHTML).not.toContain('onerror=');
    const link = pane.querySelector('a');
    expect(link?.getAttribute('rel')).toContain('noopener');
  });

  it('shows assistant text in the pane font (Preferences font and size), not the document default', async () => {
    api.agent.snapshot.mockResolvedValue(snapshotOf('agent-7', [message('plain **text**')]));
    const { container } = renderAgent(LOCAL, 'agent-7');
    await waitFor(() => expect(container.querySelector('[data-agent-pane] .agent-cockpit-markdown')).not.toBeNull());
    const root = container.querySelector('[data-agent-pane] .agent-cockpit-markdown') as HTMLElement;
    expect(root.style.fontFamily).toBe('');
    expect(root.style.fontSize).toBe('');
    expect(root.closest('.agent-font')).not.toBeNull();
  });

  it('keeps user text, tool output and errors as plain text', async () => {
    api.agent.snapshot.mockResolvedValue(snapshotOf('agent-7', [
        { type: 'item', item: { id: 'r1', kind: 'reasoning', title: '', status: 'completed', output: '**not bold**' } },
      ]));
    const { container } = renderAgent(LOCAL, 'agent-7');
    await flush();
    const pane = container.querySelector('[data-agent-pane]')!;
    expect(pane.querySelector('strong')).toBeNull();
    expect(pane.textContent).toContain('**not bold**');
  });
});

describe('local-file links in assistant messages', () => {
  // A host where `resolvePath` behaves like the providers: lexical join against the base (else the root),
  // existence from `files`, `insideProject` relative to the project root '/repo'.
  const files = new Set(['/repo/src/a.ts', '/repo/docs/x.md', '/wt/b.ts', '/home/me/.ssh/id_rsa', '/home/me/notes/plan.md']);
  const norm = (p: string): string => {
    const out: string[] = [];
    for (const part of p.split('/')) {
      if (part === '' || part === '.') continue;
      if (part === '..') out.pop();
      else out.push(part);
    }
    return `/${out.join('/')}`;
  };
  beforeEach(async () => {
    const { useContentSelection } = await import('../content/selectionStore');
    const { useWorktreeStore } = await import('../worktree/worktreeStore');
    useContentSelection.getState().resetAll();
    useWorktreeStore.setState({ byLocation: {} });
    vi.spyOn(window, 'open').mockReturnValue(null);
    api.provider.resolvePath.mockReset();
    api.provider.resolvePath.mockImplementation(async (input: string, opts?: { base?: string }) => {
      const raw = input.replace(/^file:\/\//i, '');
      const absPath = norm(raw.startsWith('/') ? raw : `${opts?.base ?? '/repo'}/${raw}`);
      const insideProject = absPath === '/repo' || absPath.startsWith('/repo/');
      return {
        exists: files.has(absPath),
        isDir: false,
        insideProject,
        relPath: insideProject ? absPath.slice('/repo/'.length) || '.' : null,
        absPath,
      };
    });
  });

  const clickLink = async (markdown: string, name: string, cwd = '/repo') => {
    api.agent.snapshot.mockResolvedValue(snapshotOf('agent-l', [message(markdown)], { cwd }));
    const view = renderAgent(LOCAL, 'agent-l');
    await waitFor(() => expect(view.getByRole('link', { name })).toBeInTheDocument());
    fireEvent.click(view.getByRole('link', { name }));
    await flush();
    return view;
  };
  const selection = async () => {
    const { useContentSelection } = await import('../content/selectionStore');
    return useContentSelection.getState().selectionFor(LOCAL);
  };

  it('opens an absolute path with a :line suffix in the Content viewer, as a plain file open, and shows the panel', async () => {
    const { useWorkspaceControlsStore } = await import('../workspace/workspaceControlsStore');
    const revealContent = vi.fn(() => 'revealed' as const);
    useWorkspaceControlsStore.setState({ available: true, revealContent });
    try {
      await clickLink('See [a.ts](/repo/src/a.ts:42).', 'a.ts');
      expect(api.provider.resolvePath).toHaveBeenCalledWith('/repo/src/a.ts', { base: '/repo' }, LOCAL);
      expect(await selection()).toEqual({ path: 'src/a.ts', worktreePath: '', kind: 'file' });
      expect(revealContent).toHaveBeenCalledWith(LOCAL);
    } finally {
      useWorkspaceControlsStore.setState({ available: false, revealContent: () => 'unavailable' });
    }
  });

  it('a right-click on a link offers Copy path: the path the click would open, against the session directory, opening nothing', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    api.agent.snapshot.mockResolvedValue(snapshotOf('agent-l', [message('See [x](docs/x.md#L12).')], { cwd: '/repo' }));
    const view = renderAgent(LOCAL, 'agent-l');
    const link = await view.findByRole('link', { name: 'x' });
    // Opening the pane gives its composer focus on the next animation frame.
    await waitFor(() => expect(view.getByRole('textbox', { name: /Message to/ })).toHaveFocus());
    // The platform's own context menu is suppressed.
    expect(fireEvent.contextMenu(link, { clientX: 20, clientY: 30 })).toBe(false);
    expect(api.provider.resolvePath).toHaveBeenCalledWith('docs/x.md', { base: '/repo' }, LOCAL);
    const copy = await screen.findByRole('menuitem', { name: 'Copy path' });
    await act(async () => fireEvent.click(copy));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('/repo/docs/x.md'));
    expect(await selection()).toBeNull();
    expect(view.container.querySelector('[data-agent-link-notice]')).toBeNull();
  });

  it('resolves a relative path with a #L suffix against the session directory', async () => {
    await clickLink('See [x](docs/x.md#L12).', 'x');
    expect(api.provider.resolvePath).toHaveBeenCalledWith('docs/x.md', { base: '/repo' }, LOCAL);
    expect(await selection()).toEqual({ path: 'docs/x.md', worktreePath: '', kind: 'file' });
  });

  it('opens a file in a listed worktree outside the root relative to that worktree', async () => {
    const { useWorktreeStore } = await import('../worktree/worktreeStore');
    const rec = (path: string) => ({ path, branch: 'b', head: 'h', locked: false, prunable: false, detached: false });
    useWorktreeStore.setState({
      byLocation: { [locationKey('local', '/repo')]: { worktrees: [rec('/repo'), rec('/wt')], activeWorktree: '/repo', loading: false } },
    });
    await clickLink('[b](file:///wt/b.ts)', 'b');
    expect(await selection()).toEqual({ path: 'b.ts', worktreePath: '/wt', kind: 'file' });
  });

  it('opens an existing file outside the project as an external file, absolute or by climbing out, with no notice', async () => {
    // `../home/me/.ssh/id_rsa` from the session directory /repo is /home/me/.ssh/id_rsa: it climbs out of the project.
    const view = await clickLink('[key](/home/me/.ssh/id_rsa) and [up](../home/me/.ssh/id_rsa)', 'key');
    expect(await selection()).toEqual({ path: '/home/me/.ssh/id_rsa', worktreePath: '', kind: 'external-file' });
    expect(view.container.querySelector('[data-agent-link-notice]')).toBeNull();
    const { useContentSelection } = await import('../content/selectionStore');
    useContentSelection.getState().resetAll();
    expect(await selection()).toBeNull();
    fireEvent.click(view.getByRole('link', { name: 'up' }));
    await flush();
    expect(api.provider.resolvePath).toHaveBeenLastCalledWith('../home/me/.ssh/id_rsa', { base: '/repo' }, LOCAL);
    expect(await selection()).toEqual({ path: '/home/me/.ssh/id_rsa', worktreePath: '', kind: 'external-file' });
  });

  it('words each outcome that opens nothing (a scheme the markdown renderer leaves inert never reaches the click)', async () => {
    const { linkNotice } = await import('./Transcript');
    expect(linkNotice({ kind: 'refused', target: 'irc://example.com/room', reason: 'scheme' })).toBe(
      'Not opened: irc://example.com/room is not a web or file link',
    );
    expect(linkNotice({ kind: 'missing', target: 'a.md' })).toBe('Not found: a.md');
    expect(linkNotice({ kind: 'unavailable' })).toBe('Not opened: the project is not connected');
    expect(linkNotice({ kind: 'revealed-dir' })).toBeNull();
  });

  it("opens a file in the session's own directory outside the project, and says Not found for a missing one beside it", async () => {
    const view = await clickLink('[plan](plan.md#L3) and [key](../.ssh/gone)', 'plan', '/home/me/notes');
    expect(api.provider.resolvePath).toHaveBeenLastCalledWith('plan.md', { base: '/home/me/notes' }, LOCAL);
    expect(await selection()).toEqual({ path: '/home/me/notes/plan.md', worktreePath: '', kind: 'external-file' });
    expect(view.container.querySelector('[data-agent-link-notice]')).toBeNull();
    fireEvent.click(view.getByRole('link', { name: 'key' }));
    await flush();
    expect(view.container.querySelector('[data-agent-link-notice]')?.textContent).toContain('Not found');
  });

  it('opens an http link externally as before, without resolving a path', async () => {
    await clickLink('[site](https://example.com/a)', 'site');
    expect(window.open).toHaveBeenCalledWith('https://example.com/a', '_blank', 'noopener,noreferrer');
    expect(api.provider.resolvePath).not.toHaveBeenCalled();
    expect(await selection()).toBeNull();
  });

  it('says a missing file was not found, and opens nothing', async () => {
    const view = await clickLink('[gone](src/missing.ts)', 'gone');
    expect(await selection()).toBeNull();
    expect(view.container.querySelector('[data-agent-link-notice]')?.textContent).toContain('Not found: src/missing.ts');
  });
});

describe('agent event isolation', () => {
  const push = (over: Partial<AgentPushEvent>): AgentPushEvent => ({
    projectId: LOCAL,
    agentId: 'a2',
    epoch: 'e',
    seq: 1,
    event: message('hello'),
    ...over,
  });
  const texts = (projectId: string, agentId: string): string[] =>
    (useAgentStore.getState().bySlot[agentSlotKey(projectId, agentId)]?.view.entries ?? []).flatMap((e) =>
      e.type === 'item' ? [e.item.output ?? ''] : [],
    );

  it('applies an event only to the session of the project and agent id it names', async () => {
    openAgentSlot(LOCAL, 'a2');
    openAgentSlot(LOCAL, 'a3');
    openAgentSlot(OTHER, 'a2'); // the same agent id under another project is another tab
    await flush();
    api.emitAgent(push({ event: message('for local a2') }));
    api.emitAgent(push({ projectId: OTHER, event: message('for other a2') }));
    api.emitAgent(push({ agentId: 'a3', event: message('for local a3') }));
    // Misaddressed: a session no tab holds.
    api.emitAgent(push({ agentId: 'nobody', event: message('nobody') }));
    expect(texts(LOCAL, 'a2')).toEqual(['for local a2']);
    expect(texts(OTHER, 'a2')).toEqual(['for other a2']);
    expect(texts(LOCAL, 'a3')).toEqual(['for local a3']);
    expect(Object.keys(useAgentStore.getState().bySlot).length).toBe(3);
    expect(api.agent.attach).toHaveBeenCalledWith({ projectId: LOCAL, agentId: 'a2' });
  });

  it('merges the snapshot with events that arrived while it was loading, without duplicates', async () => {
    let deliver: (s: AgentSnapshot) => void = () => {};
    api.agent.snapshot.mockImplementation(() => new Promise((resolve) => (deliver = resolve)));
    openAgentSlot(LOCAL, 'a2');
    api.emitAgent(push({ seq: 2, event: message('second') }));
    api.emitAgent(push({ seq: 3, event: message('third') }));
    await flush(); // attached; the snapshot is now in flight
    deliver(snapshotOf('a2', [message('first'), message('second')]));
    await flush();
    applyAgentPush(push({ seq: 3, event: message('third') }));
    expect(texts(LOCAL, 'a2')).toEqual(['first', 'second', 'third']);
  });

  it('clears only the disconnected project', async () => {
    openAgentSlot(LOCAL, 'a2');
    openAgentSlot(OTHER, 'b2');
    await flush();
    clearAgentProject(LOCAL);
    expect(Object.keys(useAgentStore.getState().bySlot)).toEqual([agentSlotKey(OTHER, 'b2')]);
  });
});

describe('agent view', () => {
  const ref = { projectId: LOCAL, agentId: 'a2' };
  const mount = async (events: AgentEvent[], over: Partial<AgentSnapshot> = {}) => {
    api.agent.snapshot.mockResolvedValue(snapshotOf('a2', events, over));
    const view = renderAgent(LOCAL, 'a2');
    await flush();
    return view;
  };
  const session: AgentEvent = {
    type: 'session',
    sessionId: 's',
    harness: 'claude',
    capabilities: { denyWithMessage: true } as never,
    setup: {
      permissionMode: 'default',
      settingSources: ['user'],
      mcp: [{ name: 'gmail', state: 'needs sign-in' }],
      notLoaded: ['project config not loaded (untrusted)'],
      unsupported: ['plan mode'],
    },
  };

  it('shows the session directory and its branch in the header (UT16, U9)', async () => {
    const { useWorktreeStore } = await import('../worktree/worktreeStore');
    const rec = (path: string, branch: string) => ({ path, branch, head: 'h', locked: false, prunable: false, detached: false });
    useWorktreeStore.setState({ byLocation: { [locationKey('local', '/repo')]: { worktrees: [rec('/repo', 'feat/header')], activeWorktree: '/repo', loading: false } } });
    try {
      await mount([session]);
      const branch = document.querySelector('[data-agent-branch]');
      expect(branch?.textContent).toContain('feat/header');
      expect(document.querySelector('header')?.textContent).toContain('repo');
    } finally {
      useWorktreeStore.setState({ byLocation: {} });
    }
  });

  it('shows the whole approval detail and sends the clicked choice, with feedback only on a denial', async () => {
    const detail = `${'x'.repeat(AGENT_TEXT_LIMIT + 5000)}TAIL-MARKER`;
    const view = await mount([
      session,
      {
        type: 'approval',
        requestId: 'r',
        kind: 'tool',
        title: 'Write',
        detail,
        choices: [
          { id: 'once', label: 'Allow once', scope: 'once' },
          { id: 'deny', label: 'Deny', scope: 'deny' },
        ],
      },
    ]);
    expect(view.container.querySelector('[data-agent-permission] pre')?.textContent).toBe(detail);
    expect(api.agent.approve).not.toHaveBeenCalled();
    // The reason field is asked for, not always there.
    expect(view.container.querySelector('[data-agent-deny-reason]')).toBeNull();
    fireEvent.click(view.getByRole('button', { name: 'Deny and say why…' }));
    expect(view.queryByRole('button', { name: 'Deny and say why…' })).toBeNull();
    fireEvent.change(view.getByLabelText('Your reason, sent to Claude with the denial'), { target: { value: 'no, use rg' } });
    fireEvent.click(view.getByText('Allow once'));
    expect(api.agent.approve).toHaveBeenLastCalledWith(ref, 'r', 'once', undefined);
    fireEvent.click(view.getByText('Deny'));
    expect(api.agent.approve).toHaveBeenLastCalledWith(ref, 'r', 'deny', 'no, use rg');
  });

  it('lets the transcript, the request cards and the composer use the whole pane width, with no maximum', async () => {
    const view = await mount([
      session,
      message('one'),
      { type: 'approval', requestId: 'r', kind: 'tool', title: 't', detail: 'd', choices: [{ id: 'once', label: 'Allow once', scope: 'once' }] },
    ]);
    // Each spans the pane and none carries a maximum width or centring (a 760px cap was removed on request).
    const full = (el: Element | null | undefined): boolean =>
      !!el &&
      el.className.split(/\s+/).includes('w-full') &&
      !/(^|\s)(mx-auto|max-w-)/.test(el.className);
    const log = view.getByRole('region', { name: 'Conversation' });
    expect(full(log.querySelector('[data-agent-reading]'))).toBe(true);
    expect(full(view.container.querySelector('[data-agent-request="r"]')?.closest('fieldset'))).toBe(true);
    expect(full(view.container.querySelector('[data-agent-composer]')?.parentElement?.parentElement)).toBe(true);
  });

  it('names what an approval is for, on which host and in which directory', async () => {
    const command: AgentEvent = {
      type: 'approval',
      requestId: 'r',
      kind: 'command',
      title: 'Claude wants to use Bash',
      detail: 'npm test',
      choices: [{ id: 'once', label: 'Allow once', scope: 'once' }],
    };
    const view = await mount([session, command]);
    const card = view.container.querySelector('[data-agent-permission]')!;
    expect(card.textContent).toContain('Approval needed');
    expect(card.querySelector('[data-agent-request-where]')?.textContent).toBe('Run a command on this computer in /repo');
    // Only a harness that takes a reason offers to give one.
    expect(within(card as HTMLElement).queryByRole('button', { name: 'Deny and say why…' })).toBeNull();
    cleanup();
    api.agent.snapshot.mockResolvedValue(
      snapshotOf('a3', [session, { ...command, kind: 'file-change' } as AgentEvent], { cwd: '/srv/app' }),
    );
    const remote = renderAgent(REMOTE, 'a3');
    await flush();
    expect(remote.container.querySelector('[data-agent-request-where]')?.textContent).toBe('Change files on h in /srv/app');
    cleanup();
    // A request that reports its own directory (a Codex command) is named there, not in the session's.
    api.agent.snapshot.mockResolvedValue(
      snapshotOf('a3', [session, { ...command, cwd: '/srv/app/web' } as AgentEvent], { cwd: '/srv/app' }),
    );
    const own = renderAgent(REMOTE, 'a3');
    await flush();
    expect(own.container.querySelector('[data-agent-request-where]')?.textContent).toBe('Run a command on h in /srv/app/web');
  });

  it('keeps an answered card in place, disabled, so no other allow button moves under the pointer', async () => {
    const approval = (requestId: string): AgentEvent => ({
      type: 'approval',
      requestId,
      kind: 'tool',
      title: requestId,
      detail: 'd',
      choices: [{ id: 'once', label: `Allow ${requestId}`, scope: 'once' }],
    });
    const view = await mount([approval('r1'), approval('r2')]);
    const titles = () =>
      [...view.container.querySelectorAll('[data-agent-permission] [data-agent-request-title]')].map((c) => c.textContent);
    const push = (seq: number, event: AgentEvent) =>
      act(() => applyAgentPush({ ...ref, epoch: 'e', seq, event }));
    push(3, { type: 'resolved', requestId: 'r1', outcome: 'answered', choiceId: 'once' });
    expect(titles()).toEqual(['r1', 'r2']);
    expect(view.container.querySelectorAll('[data-agent-answered]')).toHaveLength(1);
    expect((view.getByText('Allow r1').closest('fieldset') as HTMLFieldSetElement).disabled).toBe(true);
    push(4, { type: 'resolved', requestId: 'r2', outcome: 'answered', choiceId: 'once' });
    expect(titles()).toEqual([]);
  });

  it('shows writable roots and network access in the setup panel', async () => {
    const setup = { ...(session as Extract<AgentEvent, { type: 'session' }>).setup, writableRoots: ['/repo', '/Users'], network: true };
    const view = await mount([{ ...(session as Extract<AgentEvent, { type: 'session' }>), setup }]);
    fireEvent.click(view.getByRole('button', { name: /^Session setup/ }));
    const field = (label: string) => view.getByText(label, { selector: 'dt' }).nextElementSibling?.textContent;
    expect(field('Writes')).toBe('/repo, /Users');
    expect(field('Network')).toBe('on');
  });

  it('flags a setup that did not load on the header, and opens and closes the setup panel from it', async () => {
    const view = await mount([session, { type: 'status', state: 'idle' }]);
    // Closed: the warning stays visible on the header, with words, not only colour.
    expect(view.container.querySelector('[data-agent-setup]')).toBeNull();
    const toggle = view.getByRole('button', { name: 'Session setup: 1 not loaded' });
    expect(toggle.textContent).toContain('1 not loaded');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    const panel = view.container.querySelector('[data-agent-setup]')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.getAttribute('aria-controls')).toBe(panel.id);
    expect(panel.textContent).toContain('Did not load');
    expect(panel.textContent).toContain('project config not loaded (untrusted)');
    expect(panel.textContent).toContain('plan mode');
    fireEvent.keyDown(panel, { key: 'Escape' });
    expect(view.container.querySelector('[data-agent-setup]')).toBeNull();
    expect(document.activeElement).toBe(toggle);
  });

  it('offers no setup control before the harness reports its setup', async () => {
    const view = await mount([{ type: 'status', state: 'idle' }]);
    expect(view.queryByRole('button', { name: /^Session setup/ })).toBeNull();
  });

  it('shows a restored window’s saved launch profile and host before the harness reports its setup', async () => {
    const previousHosts = useHostsStore.getState().hosts;
    useHostsStore.setState({
      hosts: [{
        hostId: 'h-finance', kind: 'remote', name: 'Finance host', named: true, shortCode: 'fin', hue: 1,
        address: 'user@finance:22', addressFields: { user: 'user', host: 'finance', port: 22 },
        target: null, identityFile: null, state: 'disconnected', detail: null, since: null, projectIds: [], uses: null,
      }],
    });
    useAgentWindowsStore.getState().set(LOCAL, new Set([ref.agentId]), undefined, {
      [ref.agentId]: { hostId: 'h-finance', directory: '/repo', harness: 'claude', title: 'Fixture', launchProfile: 'FINANCE' },
    });
    try {
      const view = await mount([{ type: 'status', state: 'idle' }], { link: 'not-running' });
      const toggle = view.getByRole('button', { name: 'Session setup' });
      fireEvent.click(toggle);
      const panel = view.getByRole('region', { name: 'Session setup' });
      const profile = within(panel).getByText('Launch profile', { selector: 'dt' }).nextElementSibling;
      expect(profile).toHaveTextContent('FINANCE on Finance host');
      expect(panel).toHaveTextContent('Harness setup details appear after the agent connects.');
      fireEvent.keyDown(panel, { key: 'Escape' });
      expect(toggle).toHaveFocus();
      expect(view.queryByRole('region', { name: 'Session setup' })).toBeNull();
    } finally {
      act(() => {
        useAgentWindowsStore.getState().evict(LOCAL);
        useHostsStore.setState({ hosts: previousHosts });
      });
    }
  });

  it('restarts a host that is not running in the same tab; main starts the new host', async () => {
    const view = await mount([session], { link: 'not-running' });
    expect(view.queryByRole('textbox')).toBeNull();
    api.agent.attach.mockClear();
    await act(async () => {
      fireEvent.click(view.getByText('Restart'));
    });
    await flush();
    expect(api.agent.restart).toHaveBeenCalledWith(ref);
    // The tab reads the restarted session afresh.
    expect(api.agent.attach).toHaveBeenLastCalledWith(ref);
  });

  it('a session main is starting again shows Restoring, offers no Restart and no Close, then settles (both ways)', async () => {
    const view = await mount([session], { link: 'connecting', linkDetail: 'it is being started again', restoring: true });
    expect(view.container.textContent).toContain('Restoring…');
    expect(view.getByText('Restoring')).toBeInTheDocument();
    expect(view.queryByText('Restart')).toBeNull();
    expect(view.queryByText(/^Close tab/)).toBeNull();
    expect(view.queryByRole('textbox')).toBeNull();
    // Its start failed: main pushes a reload and the tab is not running with the reason, with Restart.
    api.agent.snapshot.mockResolvedValue(snapshotOf('a2', [session], { link: 'not-running', linkDetail: 'it could not be started again: x' }));
    await act(async () => api.emitAgent({ projectId: LOCAL, agentId: 'a2', reload: true }));
    await flush();
    expect(view.container.textContent).not.toContain('Restoring');
    expect(view.container.textContent).toContain('could not be started again: x');
    expect(view.getByText('Restart')).toBeInTheDocument();
  });

  it('a restoring session that comes up is the session (no restart offered on the way)', async () => {
    const view = await mount([session], { link: 'connecting', linkDetail: 'it is being started again', restoring: true });
    api.agent.snapshot.mockResolvedValue(snapshotOf('a2', [session, { type: 'status', state: 'idle' }], { link: 'attached' }));
    await act(async () => api.emitAgent({ projectId: LOCAL, agentId: 'a2', reload: true }));
    await flush();
    expect(view.container.textContent).not.toContain('Restoring');
    expect(view.queryByText('Restart')).toBeNull();
    expect(view.getByRole('textbox')).toBeInTheDocument();
  });

  it('stays on the session and says why when the restart fails', async () => {
    api.agent.restart.mockRejectedValue(new Error('not a directory: /repo'));
    const view = await mount([session], { link: 'not-running' });
    await act(async () => {
      fireEvent.click(view.getByText('Restart'));
    });
    await flush();
    expect(view.container.textContent).toContain('not a directory: /repo');
    expect(view.getByText('Restart')).toBeInTheDocument();
  });

  it('asks for approval, not an error, when main refuses a restart for consent; Approve records and retries', async () => {
    api.agent.restart.mockRejectedValueOnce(new Error('agent-consent-required: Claude is not approved to run in /repo'));
    api.agent.consentRecord.mockResolvedValue('/repo');
    const view = await mount([session], { link: 'not-running' });
    await act(async () => {
      fireEvent.click(view.getByText('Restart'));
    });
    await flush();
    expect(view.container.querySelector('[data-restart-consent]')).not.toBeNull();
    expect(view.container.querySelector('[data-consent-disclosure]')).not.toBeNull();
    expect(view.container.textContent).toContain('/repo');
    expect(view.container.textContent).not.toContain('agent-consent-required');
    expect(api.agent.consentRecord).not.toHaveBeenCalled();
    api.agent.restart.mockClear().mockResolvedValue(undefined);
    await act(async () => {
      fireEvent.click(view.getByText('Approve and restart'));
    });
    await flush();
    expect(api.agent.consentRecord).toHaveBeenCalledWith('claude', '/repo', ref.projectId);
    expect(api.agent.restart).toHaveBeenCalledWith(ref);
    expect(view.container.querySelector('[data-restart-consent]')).toBeNull();
  });

  it('Cancel on the restart approval closes it without recording', async () => {
    api.agent.restart.mockRejectedValue(new Error('agent-consent-required: x'));
    const view = await mount([session], { link: 'not-running' });
    await act(async () => {
      fireEvent.click(view.getByText('Restart'));
    });
    await flush();
    fireEvent.click(view.getByText('Cancel'));
    expect(view.container.querySelector('[data-restart-consent]')).toBeNull();
    expect(api.agent.consentRecord).not.toHaveBeenCalled();
  });

  it('closes an ended session through close, and only then removes the tab', async () => {
    let finish: () => void = () => {};
    api.agent.close.mockImplementation(() => new Promise<void>((r) => (finish = r)));
    const view = await mount([session, { type: 'status', state: 'ended' }]);
    fireEvent.click(view.getByText('Close tab'));
    expect(api.agent.close).toHaveBeenCalledWith(ref);
    expect(closed).not.toHaveBeenCalled();
    await act(async () => finish());
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('closes a tab whose host may be alive only after a confirmation', async () => {
    const view = await mount([session], { link: 'connecting', linkDetail: 'the session host refused this app' });
    expect(view.container.textContent).toContain('refused this app');
    fireEvent.click(view.getByText('Close tab…'));
    expect(api.agent.close).not.toHaveBeenCalled();
    fireEvent.click(view.getByText('Keep'));
    expect(view.queryByText('End session and close tab')).toBeNull();
    fireEvent.click(view.getByText('Close tab…'));
    await act(async () => {
      fireEvent.click(view.getByText('End session and close tab'));
    });
    expect(api.agent.close).toHaveBeenCalledWith(ref);
  });

  it('offers retry and a confirmed close for a session that is not attached', async () => {
    api.agent.snapshot.mockResolvedValue(null);
    const view = renderAgent(LOCAL, 'a2');
    await flush();
    expect(view.queryByText('Close tab')).toBeNull();
    expect(view.getByText('Close tab…')).toBeInTheDocument();
    api.agent.snapshot.mockResolvedValue(snapshotOf('a2', [{ type: 'status', state: 'idle' }]));
    await act(async () => {
      fireEvent.click(view.getByText('Retry'));
    });
    await flush();
    expect(api.agent.attach).toHaveBeenCalledTimes(2);
    expect(view.getByRole('textbox')).toBeInTheDocument();
  });

  it('leaves a session of another profile alone: no prompt, Restart or Close', async () => {
    const view = await mount([], { link: 'other-profile', harness: null });
    expect(view.container.textContent).toContain('owned by another profile');
    expect(view.queryByRole('textbox')).toBeNull();
    expect(view.container.querySelector('[data-agent-pane] button')).toBeNull();
  });

  it('offers only pending requests and Restart when idle against another host version', async () => {
    const view = await mount([session, { type: 'status', state: 'idle' }], { link: 'upgrade' });
    expect(view.queryByRole('textbox')).toBeNull();
    expect(view.getByText('Restart')).toBeInTheDocument();
    expect(view.queryByRole('button', { name: 'Stop session' })).toBeNull();
  });

  it('shows what the host answered to the command of this view', async () => {
    api.agent.send.mockRejectedValue(new Error('the queue is full'));
    const view = await mount([session]);
    const box = view.getByRole('textbox');
    fireEvent.change(box, { target: { value: 'hi' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await flush();
    expect(view.container.textContent).toContain('the queue is full');
  });

  it('offers only Decline for an unsupported request', async () => {
    const view = await mount([
      { type: 'approval', requestId: 'u', kind: 'unsupported', title: 'Unsupported', detail: 'm', choices: [] },
    ]);
    fireEvent.click(view.getByText('Decline'));
    expect(api.agent.decline).toHaveBeenCalledWith(ref, 'u');
    expect(api.agent.approve).not.toHaveBeenCalled();
  });

  it('answers a question card: multi select, Other and a masked secret', async () => {
    const view = await mount([
      {
        type: 'question',
        requestId: 'q',
        blocking: false,
        questions: [
          { id: 'a', header: '', text: 'Pick', multiSelect: true, isOther: true, isSecret: false, options: [{ label: 'one', description: 'first' }] },
          { id: 'b', header: '', text: 'Key', multiSelect: false, isOther: true, isSecret: true },
        ],
      },
    ]);
    expect(view.container.textContent).toContain('continues without an answer');
    const answer = view.getByText('Answer', { selector: 'button' }) as HTMLButtonElement;
    expect(answer.disabled).toBe(true);
    fireEvent.click(view.getByRole('checkbox'));
    fireEvent.change(view.getByLabelText('Other answer: Pick'), { target: { value: 'two' } });
    const secret = view.getByLabelText('Key') as HTMLInputElement;
    expect(secret.type).toBe('password');
    fireEvent.change(secret, { target: { value: 's3' } });
    fireEvent.click(answer);
    expect(api.agent.answer).toHaveBeenCalledWith(ref, 'q', { a: ['one', 'two'], b: ['s3'] });
  });

  it('shows setup, usage, nested items and the resource note, and interrupts a running turn', async () => {
    const view = await mount([
      session,
      // A step of an item that is not a subagent stays inside that item's row (a subagent's steps do not:
      // see subagentsArea.test.tsx).
      { type: 'item', item: { id: 'p', kind: 'tool', title: 'Agent: wait', status: 'running' } },
      { type: 'item', item: { id: 'c', parentId: 'p', kind: 'command', title: 'ls', status: 'completed' } },
      { type: 'usage', input: 3, output: 4, cachedInput: 5 },
      { type: 'status', state: 'running' },
    ]);
    const text = view.container.textContent!;
    expect(text).toContain('in 3 · cached 5 · out 4');
    expect(view.container.querySelector('[data-agent-usage]')?.getAttribute('title')).toBe('in 3 · cached 5 · out 4');
    expect(view.container.querySelector('header')?.textContent).toContain('not resource-limited');
    fireEvent.click(view.getByRole('button', { name: /^Session setup/ }));
    const setup = view.container.querySelector('[data-agent-setup]')!.textContent;
    expect(setup).toContain('project config not loaded (untrusted)');
    expect(setup).toContain('gmail (needs sign-in)');
    expect(setup).toContain('not resource-limited');
    expect(view.container.querySelector('[data-agent-children] [data-agent-item="c"]')).not.toBeNull();
    fireEvent.click(view.getByText('Interrupt'));
    expect(api.agent.interrupt).toHaveBeenCalledWith(ref);
  });

  /** Open a session picker's menu (Radix opens on pointerdown). */
  const openPicker = (trigger: Element): HTMLElement => {
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    return screen.getByRole('menu');
  };
  /** The choices a picker's menu offers, by their names (labels only, not the second line). */
  const choicesOf = (trigger: Element): string[] => {
    const menu = openPicker(trigger);
    const names = within(menu)
      .getAllByRole('menuitemcheckbox')
      .map((i) => document.getElementById(i.getAttribute('aria-labelledby')!)!.textContent ?? '');
    fireEvent.keyDown(menu, { key: 'Escape' });
    return names;
  };
  /** Pick a choice from a picker's menu. */
  const pickChoice = (trigger: Element, label: string): void => {
    const menu = openPicker(trigger);
    fireEvent.click(within(menu).getByRole('menuitemcheckbox', { name: label }));
  };
  /** The choice a picker's menu has checked. */
  const checkedOf = (trigger: Element): string | null => {
    const menu = openPicker(trigger);
    const on = within(menu)
      .getAllByRole('menuitemcheckbox')
      .find((i) => i.getAttribute('aria-checked') === 'true');
    const name = on ? (document.getElementById(on.getAttribute('aria-labelledby')!)!.textContent ?? '') : null;
    fireEvent.keyDown(menu, { key: 'Escape' });
    return name;
  };

  it('shows the model in use and asks for another when one is picked', async () => {
    api.agent.setModel.mockResolvedValue(undefined);
    const view = await mount([
      session,
      { type: 'models', models: [{ id: 'a', label: 'Model A' }, { id: 'b', label: 'Model B' }], current: 'a' },
      { type: 'status', state: 'idle' },
    ]);
    const trigger = view.container.querySelector('[data-agent-model]')!;
    expect(trigger).toHaveAccessibleName('Model: Model A');
    expect(checkedOf(trigger)).toBe('Model A');
    expect(choicesOf(trigger)).toEqual(['Model A', 'Model B']);
    pickChoice(trigger, 'Model B');
    expect(api.agent.setModel).toHaveBeenCalledWith(ref, 'b');
  });

  it('picking the model already in use sends nothing', async () => {
    api.agent.setModel.mockResolvedValue(undefined);
    const view = await mount([
      session,
      { type: 'models', models: [{ id: 'a', label: 'Model A' }, { id: 'b', label: 'Model B' }], current: 'a' },
      { type: 'status', state: 'idle' },
    ]);
    pickChoice(view.container.querySelector('[data-agent-model]')!, 'Model A');
    expect(api.agent.setModel).not.toHaveBeenCalled();
  });

  it('renders a view from an older host that has no model fields', async () => {
    const old = snapshotOf('a2', [session, { type: 'status', state: 'idle' }]) as Partial<AgentSnapshot>;
    delete old.models;
    delete old.currentModel;
    api.agent.snapshot.mockResolvedValue(old as AgentSnapshot);
    const view = renderAgent(LOCAL, 'a2');
    await flush();
    expect(view.container.querySelector('[data-agent-pane]')).not.toBeNull();
    expect(view.container.querySelector('[data-agent-model]')).toBeNull();
  });

  it('changes a setting the harness offers, from a control by the model picker', async () => {
    api.agent.setSetting.mockResolvedValue(undefined);
    const view = await mount([
      session,
      {
        type: 'settings',
        settings: [
          {
            id: 'effort',
            label: 'Effort',
            current: 'high',
            choices: [
              { id: 'low', label: 'low' },
              { id: 'medium', label: 'medium' },
              { id: 'high', label: 'high (applied: medium)' },
            ],
          },
        ],
      },
      { type: 'status', state: 'idle' },
    ]);
    // The level in use is preselected and named, with what the harness applied; there is no "Default" row.
    const trigger = view.container.querySelector('[data-agent-setting="effort"]')!;
    expect(trigger).toHaveAccessibleName('Effort: high (applied: medium)');
    expect(checkedOf(trigger)).toBe('high (applied: medium)');
    expect(choicesOf(trigger)).toEqual(['low', 'medium', 'high (applied: medium)']);
    // Re-picking the level in force sends nothing; another level is sent.
    pickChoice(trigger, 'high (applied: medium)');
    expect(api.agent.setSetting).not.toHaveBeenCalled();
    pickChoice(trigger, 'low');
    expect(api.agent.setSetting).toHaveBeenCalledWith(ref, 'effort', 'low');
  });

  it('names a level in use that the model does not list, with no choice checked', async () => {
    const view = await mount([
      session,
      { type: 'settings', settings: [{ id: 'effort', label: 'Effort', current: 'medium', choices: [{ id: 'low', label: 'low' }, { id: 'high', label: 'high' }] }] },
      { type: 'status', state: 'idle' },
    ]);
    const trigger = view.container.querySelector('[data-agent-setting="effort"]')!;
    expect(trigger).toHaveAccessibleName('Effort: medium');
    expect(checkedOf(trigger)).toBeNull();
  });

  const permissionSetting = (current: string) => ({
    type: 'settings' as const,
    settings: [
      {
        id: 'permissionMode',
        label: 'Permissions',
        current,
        choices: [
          { id: 'default', label: 'Ask' },
          { id: 'auto', label: 'Auto', tone: 'changed' as const },
          { id: 'bypassPermissions', label: 'Bypass permissions', description: 'Nothing asks', tone: 'danger' as const },
        ],
      },
    ],
  });

  it('changes the permission mode of the session at once when it is not dangerous', async () => {
    api.agent.setSetting.mockResolvedValue(undefined);
    const view = await mount([session, permissionSetting('default'), { type: 'status', state: 'idle' }]);
    const trigger = view.container.querySelector('[data-agent-setting="permissionMode"]')!;
    expect(view.container.querySelector('[data-agent-setting-tone]')).toBeNull();
    pickChoice(trigger, 'Auto');
    expect(api.agent.setSetting).toHaveBeenCalledWith(ref, 'permissionMode', 'auto');
  });

  it('a picker is a menu that describes each choice, says it is for this session only, and sets a dangerous one apart', async () => {
    const view = await mount([
      session,
      {
        type: 'settings',
        settings: [
          ...permissionSetting('default').settings,
          { id: 'effort', label: 'Effort', current: 'high', note: 'Applies from the next message', choices: [{ id: 'high', label: 'high' }] },
        ],
      },
      { type: 'status', state: 'idle' },
    ]);
    const permissions = view.container.querySelector('[data-agent-setting="permissionMode"]')!;
    expect(permissions.tagName).toBe('BUTTON');
    expect(permissions).toHaveAttribute('aria-haspopup', 'menu');
    let menu = openPicker(permissions);
    expect(menu).toHaveAccessibleName('Permissions for this session');
    const children = [...menu.children];
    const bypass = within(menu).getByRole('menuitemcheckbox', { name: 'Bypass permissions' });
    // After a separator, last among the choices, in the danger tone, with its description as its second line.
    expect(children[children.indexOf(bypass) - 1]).toHaveAttribute('role', 'separator');
    expect(bypass.className).toContain('text-removed');
    // The warning is in its words too, not only in its colour and place.
    expect(bypass).toHaveAccessibleDescription(`${DANGER_DESCRIPTION} Nothing asks`);
    expect(within(menu).getByRole('menuitemcheckbox', { name: 'Auto' })).not.toHaveAccessibleDescription(/Unsafe/);
    expect(menu.querySelector('[data-menu-note]:last-of-type')?.textContent).toBe(
      "Applies to this session only. Claude's own settings are not changed. New sessions start with the default in Preferences.",
    );
    fireEvent.keyDown(menu, { key: 'Escape' });
    // A setting without a Preferences default says only that it is for this session; its own note comes first.
    menu = openPicker(view.container.querySelector('[data-agent-setting="effort"]')!);
    expect([...menu.querySelectorAll('[data-menu-note]')].map((n) => n.textContent)).toEqual([
      'Applies from the next message.',
      "Applies to this session only. Claude's own settings are not changed.",
    ]);
  });

  it('a dangerous permission mode is applied by selecting it: the selection is the confirm, with no extra step', async () => {
    api.agent.setSetting.mockResolvedValue(undefined);
    const view = await mount([session, permissionSetting('default'), { type: 'status', state: 'idle' }]);
    const trigger = () => view.container.querySelector('[data-agent-setting="permissionMode"]')!;
    pickChoice(trigger(), 'Bypass permissions');
    // Sent at once, marked as the user's own pick (main refuses a dangerous value without it).
    expect(api.agent.setSetting).toHaveBeenCalledWith(ref, 'permissionMode', 'bypassPermissions', true);
    expect(view.queryByRole('alertdialog')).toBeNull();
    expect(view.container.querySelector('[data-agent-setting-confirm]')).toBeNull();
    // A safe choice carries no mark.
    pickChoice(trigger(), 'Auto');
    expect(api.agent.setSetting).toHaveBeenLastCalledWith(ref, 'permissionMode', 'auto');
  });

  it('a picker opens from the keyboard on its first, safe choice, and Escape gives focus back to it', async () => {
    const view = await mount([session, permissionSetting('bypassPermissions'), { type: 'status', state: 'idle' }]);
    const trigger = view.container.querySelector<HTMLElement>('[data-agent-setting="permissionMode"]')!;
    for (const key of ['Enter', 'ArrowDown']) {
      trigger.focus();
      fireEvent.keyDown(trigger, { key });
      const menu = screen.getByRole('menu');
      await waitFor(() => expect(document.activeElement).toBe(within(menu).getByRole('menuitemcheckbox', { name: 'Ask' })));
      // Never the dangerous choice, even when it is the one in force.
      expect(document.activeElement?.className).not.toContain('text-removed');
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
      expect(document.activeElement).toBe(trigger);
    }
  });

  it('picking the permission mode already in force sends nothing, dangerous or not', async () => {
    api.agent.setSetting.mockResolvedValue(undefined);
    let view = await mount([session, permissionSetting('default'), { type: 'status', state: 'idle' }]);
    pickChoice(view.container.querySelector('[data-agent-setting="permissionMode"]')!, 'Ask');
    view.unmount();
    view = await mount([session, permissionSetting('bypassPermissions'), { type: 'status', state: 'idle' }]);
    pickChoice(view.container.querySelector('[data-agent-setting="permissionMode"]')!, 'Bypass permissions');
    expect(api.agent.setSetting).not.toHaveBeenCalled();
  });

  it('marks a dangerous or changed mode with a word and a glyph, and the header shows what the harness reports', async () => {
    const bypassSession: AgentEvent = {
      ...(session as Extract<AgentEvent, { type: 'session' }>),
      setup: { ...(session as Extract<AgentEvent, { type: 'session' }>).setup, permissionMode: 'bypassPermissions' },
    };
    const view = await mount([bypassSession, permissionSetting('bypassPermissions'), { type: 'status', state: 'idle' }]);
    expect(view.container.querySelector('[data-agent-setting-tone="danger"]')?.textContent).toContain('unsafe');
    const badge = view.container.querySelector('[data-agent-permission]')!;
    expect(badge.getAttribute('data-agent-permission')).toBe('danger');
    expect(badge.textContent).toContain('Bypass permissions');
    fireEvent.click(view.getByRole('button', { name: /^Session setup/ }));
    expect(view.container.querySelector('[data-agent-setup]')!.textContent).toContain('Bypass permissions (bypassPermissions)');
  });

  describe('a Pi session (PT24)', () => {
    const piSession = (permissionMode: string): AgentEvent => ({
      type: 'session',
      sessionId: '0b6f4d2e-1a3c-4e5f-8a9b-0c1d2e3f4a5b',
      harness: 'pi',
      model: 'fake-model',
      capabilities: {
        approvals: false,
        interrupt: true,
        approveForSession: false,
        denyWithMessage: false,
        questions: true,
        steer: false,
        fork: false,
        resume: true,
        listSessions: false,
        readHistory: true,
        thinking: 'text',
        subagents: 'none',
        usage: { tokens: false, contextWindow: false, costUsd: false, rateLimits: false },
        commands: 'slash',
        mcpControl: false,
      },
      setup: { permissionMode, settingSources: [], mcp: [], notLoaded: [], unsupported: ['approvals (Pi does not ask before a tool)'] },
    });
    // As PiAdapter publishes it.
    const toolSetting = (current: string): AgentEvent => ({
      type: 'settings',
      settings: [
        {
          id: 'toolAccess',
          label: 'Tools',
          current,
          note: 'Restarts Pi on this session; only while it is idle',
          choices: [
            { id: 'tools-configured', label: PERMISSION_LABELS['tools-configured']!, description: '', tone: 'danger' },
            { id: 'tools-read-only', label: PERMISSION_LABELS['tools-read-only']!, description: '' },
          ],
        },
      ],
    });
    const piSnapshot = { harness: 'pi' as const };

    it('shows the full level as unsafe, offers the two levels with their own labels, and applies a pick with no confirm row', async () => {
      api.agent.setSetting.mockResolvedValue(undefined);
      const view = await mount([piSession('tools-configured'), toolSetting('tools-configured'), { type: 'status', state: 'idle' }], piSnapshot);
      expect(view.container.querySelector('[data-agent-setting-tone="danger"]')?.textContent).toContain('unsafe');
      const badge = view.container.querySelector('[data-agent-permission]')!;
      expect(badge.getAttribute('data-agent-permission')).toBe('danger');
      expect(badge.textContent).toContain("Pi's configured tools");
      const trigger = () => view.container.querySelector('[data-agent-setting="toolAccess"]')!;
      const labels = choicesOf(trigger());
      expect(labels.some((l) => l.includes("Pi's configured tools"))).toBe(true);
      expect(labels.some((l) => l.includes('Read-only tools'))).toBe(true);
      expect(labels).toHaveLength(2);
      pickChoice(trigger(), PERMISSION_LABELS['tools-read-only']!);
      expect(api.agent.setSetting).toHaveBeenLastCalledWith(ref, 'toolAccess', 'tools-read-only');
      // Pi restarts on the read-only level and reports it.
      act(() => applyAgentPush({ ...ref, epoch: 'e', seq: 4, event: toolSetting('tools-read-only') }));
      pickChoice(trigger(), PERMISSION_LABELS['tools-configured']!);
      expect(api.agent.setSetting).toHaveBeenLastCalledWith(ref, 'toolAccess', 'tools-configured', true);
      expect(view.container.querySelector('[data-agent-setting-confirm]')).toBeNull();
      expect(view.queryByRole('alertdialog')).toBeNull();
    });

    it('picking the level already in force sends nothing (a resent level would restart Pi)', async () => {
      api.agent.setSetting.mockResolvedValue(undefined);
      let view = await mount([piSession('tools-configured'), toolSetting('tools-configured'), { type: 'status', state: 'idle' }], piSnapshot);
      pickChoice(view.container.querySelector('[data-agent-setting="toolAccess"]')!, PERMISSION_LABELS['tools-configured']!);
      view.unmount();
      view = await mount([piSession('tools-read-only'), toolSetting('tools-read-only'), { type: 'status', state: 'idle' }], piSnapshot);
      pickChoice(view.container.querySelector('[data-agent-setting="toolAccess"]')!, PERMISSION_LABELS['tools-read-only']!);
      expect(api.agent.setSetting).not.toHaveBeenCalled();
    });

    it('a read-only session is not unsafe, and the setup panel says Pi does not ask', async () => {
      const view = await mount([piSession('tools-read-only'), toolSetting('tools-read-only'), { type: 'status', state: 'idle' }], piSnapshot);
      expect(view.container.querySelector('[data-agent-setting-tone="danger"]')).toBeNull();
      expect(view.container.querySelector('[data-agent-permission]')?.getAttribute('data-agent-permission')).not.toBe('danger');
      fireEvent.click(view.getByRole('button', { name: /^Session setup/ }));
      expect(view.container.querySelector('[data-agent-setup]')!.textContent).toContain('Read-only tools (Pi does not ask before a tool)');
    });

    it('with no pi section: the context meter but no cost and no limits, even when the config names them for other harnesses (D6)', async () => {
      api.agent.harnessStatus.mockResolvedValue({
        config: { claude: { colors: true, separator: ' | ', lines: [['context-used', 'cost', 'five-hour-limit']] } },
        notices: [],
      });
      const view = await mount(
        [
          piSession('tools-configured'),
          { type: 'status', state: 'idle' },
          { type: 'usage', input: 1, output: 1, cachedInput: 0, contextUsed: 10, contextWindow: 100, costUsd: 1.5 },
        ],
        piSnapshot,
      );
      expect(view.container.querySelector('[data-agent-usage-context]')).not.toBeNull();
      expect(view.container.querySelector('[data-agent-usage]')?.getAttribute('title')).toBe('in 1 · cached 0 · out 1 · context 10 / 100');
      expect(view.container.querySelector('[data-agent-usage-cost]')).toBeNull();
      expect(view.container.textContent).not.toContain('$1.50');
      expect(view.container.querySelector('[data-agent-limits]')).toBeNull();
    });

    it('renders a stopped-by-watch session and a refused start in words', async () => {
      const watched = await mount(
        [
          piSession('tools-read-only'),
          { type: 'error', message: 'Pi was started with read-only tools, but the tool `bash` was enabled, most likely by an extension. The session was stopped.' },
          { type: 'status', state: 'ended', detail: 'stopped: a read-only session gained a tool' },
        ],
        piSnapshot,
      );
      expect(watched.container.textContent).toContain('the tool `bash` was enabled, most likely by an extension. The session was stopped.');
      expect(watched.container.textContent).toContain('stopped: a read-only session gained a tool');
      watched.unmount();
      const refused = 'Pi 1.9.9 on this host is older than this app supports. It needs 1.10.0 or newer. Update Pi on the host, then start again.';
      const view = await mount([{ type: 'status', state: 'idle' }], { ...piSnapshot, link: 'not-running', linkDetail: refused });
      expect(view.container.textContent).toContain(refused);
    });
  });

  describe('Codex permissions: one picker of Codex presets', () => {
    const codexSession = (permissionMode: string, sandbox: string, reviewer?: string): AgentEvent => ({
      type: 'session',
      sessionId: 's',
      harness: 'codex',
      capabilities: { denyWithMessage: false } as never,
      setup: {
        permissionMode,
        sandbox,
        ...(reviewer ? { reviewer } : {}),
        settingSources: ['user'],
        mcp: [],
        notLoaded: [],
        unsupported: [],
      },
    });
    // As the adapter offers it: Codex's presets, plus the session's own values when they match none.
    const codexSettings = (current: CodexPermissions, presets: readonly CodexPermissions[] = CODEX_PRESETS): AgentEvent => {
      const choices = presets.map((p) => codexPermissionChoice(p));
      const mine = codexPermissionChoice(current);
      return {
        type: 'settings',
        settings: [
          {
            id: 'permissions',
            label: 'Permissions',
            current: mine.id,
            note: 'Applies from the next message',
            choices: choices.some((c) => c.id === mine.id) ? choices : [...choices, mine],
          },
        ],
      };
    };
    const ASK = { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'user' } as const;
    const picker = (view: Awaited<ReturnType<typeof mount>>) => view.container.querySelector('[data-agent-setting="permissions"]');

    it("is one picker with Codex's own preset names; selecting any preset applies it, the selection being the confirm", async () => {
      api.agent.setSetting.mockResolvedValue(undefined);
      const view = await mount([codexSession('on-request', 'workspaceWrite', 'user'), codexSettings(ASK), { type: 'status', state: 'idle' }]);
      expect(view.container.querySelectorAll('[data-agent-setting]').length).toBe(1);
      // The dangerous presets are set apart at the end of the menu.
      expect(choicesOf(picker(view)!)).toEqual(['Ask for approval', 'Read Only', 'Auto-review', 'Full Access']);
      expect(view.container.querySelector('[data-agent-permission]')).toBeNull();
      pickChoice(picker(view)!, 'Read Only');
      expect(api.agent.setSetting).toHaveBeenLastCalledWith(ref, 'permissions', 'read-only');
      for (const [id, label] of [
        ['auto-review', 'Auto-review'],
        ['full-access', 'Full Access'],
      ] as const) {
        api.agent.setSetting.mockClear();
        pickChoice(picker(view)!, label);
        // No confirm row: sent at once, marked as the user's own pick.
        expect(api.agent.setSetting).toHaveBeenCalledTimes(1);
        expect(api.agent.setSetting).toHaveBeenLastCalledWith(ref, 'permissions', id, true);
        expect(view.queryByRole('alertdialog')).toBeNull();
      }
    });

    it('marks an applied Auto-review as unsafe in the bar and the header, and the setup panel names all three values', async () => {
      const view = await mount([
        codexSession('on-request', 'workspaceWrite', 'auto_review'),
        codexSettings({ ...ASK, approvalsReviewer: 'auto_review' }),
        { type: 'status', state: 'idle' },
      ]);
      expect(view.container.querySelector('[data-agent-setting-tone="danger"]')?.textContent).toContain('unsafe');
      const badge = view.container.querySelector('[data-agent-permission]')!;
      expect(badge.getAttribute('data-agent-permission')).toBe('danger');
      expect(badge.textContent).toContain('Auto-review');
      fireEvent.click(view.getByRole('button', { name: /^Session setup/ }));
      expect(view.container.querySelector('[data-agent-setup]')!.textContent).toContain(
        'Auto-review (approvals on-request, sandbox workspace-write, reviewer auto_review)',
      );
    });

    it('values that match no preset show as Custom with their own values, never as a preset', async () => {
      const view = await mount([
        codexSession('untrusted', 'readOnly', 'user'),
        codexSettings({ approvalPolicy: 'untrusted', sandbox: 'read-only', approvalsReviewer: 'user' }),
        { type: 'status', state: 'idle' },
      ]);
      expect(checkedOf(picker(view)!)).toBe('Custom (untrusted, read-only, user)');
      expect(picker(view)!).toHaveAccessibleName('Permissions: Custom (untrusted, read-only, user)');
      const badge = view.container.querySelector('[data-agent-permission]')!;
      expect(badge.getAttribute('data-agent-permission')).toBe('changed');
      expect(badge.textContent).toContain('Custom (untrusted, read-only, user)');
    });

    it('a custom value with a dangerous part is unsafe in the header', async () => {
      const view = await mount([codexSession('never', 'workspaceWrite', 'user'), { type: 'status', state: 'idle' }]);
      const badge = view.container.querySelector('[data-agent-permission]')!;
      expect(badge.getAttribute('data-agent-permission')).toBe('danger');
      expect(badge.textContent).toContain('Custom (never, workspace-write, user)');
    });

    it('a codex without Auto-review is offered the other presets; an older view without a reviewer means the user', async () => {
      const view = await mount([
        codexSession('on-request', 'workspaceWrite'),
        codexSettings(ASK, CODEX_PRESETS.filter((p) => p.approvalsReviewer === 'user')),
        { type: 'status', state: 'idle' },
      ]);
      expect(choicesOf(picker(view)!)).toEqual(['Ask for approval', 'Read Only', 'Full Access']);
      expect(view.container.querySelector('[data-agent-permission]')).toBeNull();
    });

    it('a view with no settings (an older host) shows no picker and no badge', async () => {
      const view = await mount([codexSession('on-request', 'workspaceWrite'), { type: 'status', state: 'idle' }]);
      expect(view.container.querySelector('[data-agent-setting]')).toBeNull();
      expect(view.container.querySelector('[data-agent-permission]')).toBeNull();
    });
  });

  it('shows no permission control or badge for an older host that reports none', async () => {
    const view = await mount([session, { type: 'status', state: 'idle' }]);
    expect(view.container.querySelector('[data-agent-setting="permissionMode"]')).toBeNull();
    expect(view.container.querySelector('[data-agent-permission]')).toBeNull();
  });

  it('offers MCP server actions in the setup panel only when the harness can do them', async () => {
    api.agent.mcpAction.mockResolvedValue(undefined);
    const withControl: AgentEvent = {
      ...(session as Extract<AgentEvent, { type: 'session' }>),
      capabilities: { denyWithMessage: true, mcpControl: true } as never,
      setup: { ...(session as Extract<AgentEvent, { type: 'session' }>).setup, mcp: [{ name: 'gmail', state: 'connected' }, { name: 'old', state: 'disabled' }] },
    };
    const view = await mount([withControl, { type: 'status', state: 'idle' }]);
    fireEvent.click(view.getByRole('button', { name: /^Session setup/ }));
    fireEvent.click(view.getByRole('button', { name: 'Reconnect gmail' }));
    expect(api.agent.mcpAction).toHaveBeenCalledWith(ref, 'gmail', 'reconnect');
    fireEvent.click(view.getByRole('button', { name: 'Disable gmail' }));
    expect(api.agent.mcpAction).toHaveBeenCalledWith(ref, 'gmail', 'disable');
    fireEvent.click(view.getByRole('button', { name: 'Enable old' }));
    expect(api.agent.mcpAction).toHaveBeenCalledWith(ref, 'old', 'enable');
    cleanup();
    const without = await mount([session, { type: 'status', state: 'idle' }]);
    fireEvent.click(without.getByRole('button', { name: /^Session setup/ }));
    expect(without.queryByRole('button', { name: /^Reconnect/ })).toBeNull();
  });

  it('offers no model control when the harness lists none', async () => {
    const view = await mount([session, { type: 'status', state: 'idle' }]);
    expect(view.container.querySelector('[data-agent-model]')).toBeNull();
  });

  const tool = (id: string, over: Partial<Extract<AgentEvent, { type: 'item' }>['item']> = {}): AgentEvent => ({
    type: 'item',
    item: { id, kind: 'command', title: `run ${id}`, status: 'completed', output: `output of ${id}`, ...over },
  });
  const row = (view: ReturnType<typeof renderAgent>, id: string) =>
    view.container.querySelector(`[data-agent-item="${id}"]`)!;

  it('shows a tool call as a collapsed row that expands to its input and output', async () => {
    const view = await mount([tool('t1', { input: 'ls -la' }), message('done')]);
    const toggle = row(view, 't1').querySelector('button')!;
    const detail = row(view, 't1').querySelector<HTMLElement>('[data-agent-detail]')!;
    expect(toggle.textContent).toContain('run t1');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-controls')).toBe(detail.id);
    expect(detail.hidden).toBe(true);
    // Collapsed text is still the whole text, and still plain text.
    expect(detail.textContent).toContain('output of t1');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(detail.hidden).toBe(false);
    expect([...detail.querySelectorAll('pre')].map((p) => p.textContent)).toEqual(['ls -la', 'output of t1']);
  });

  it('states a failed, declined or interrupted step in words, with a non-zero exit code', async () => {
    const view = await mount([
      tool('f', { status: 'failed', meta: { exitCode: 2 } }),
      message('between'),
      tool('d', { status: 'declined' }),
      message('and'),
      tool('i', { status: 'interrupted', output: undefined }),
    ]);
    expect(row(view, 'f').textContent).toContain('exit 2');
    expect(row(view, 'f').textContent).toContain('failed');
    expect(row(view, 'd').textContent).toContain('declined');
    expect(row(view, 'i').textContent).toContain('interrupted');
    // Nothing to expand: no toggle.
    expect(row(view, 'i').querySelector('button')).toBeNull();
  });

  it('folds a run of steps under one summary row; a running run shows only its latest step until opened', async () => {
    const view = await mount([
      tool('a'),
      tool('b', { kind: 'file-change', title: 'edit', paths: ['x.ts', 'y.ts'] }),
      { type: 'item', item: { id: 'r', kind: 'reasoning', title: '', status: 'completed', output: 'hmm' } },
      tool('c', { status: 'failed' }),
      message('summary'),
      tool('d'),
      tool('e'),
      tool('f', { status: 'running' }),
    ]);
    const [finished, running] = [...view.container.querySelectorAll<HTMLElement>('[data-agent-group-toggle]')];
    expect(finished!.textContent).toContain('4 steps');
    expect(finished!.textContent).toContain('2 commands, 1 file change');
    expect(finished!.textContent).toContain('1 failed');
    expect(finished!.getAttribute('aria-expanded')).toBe('false');
    expect(row(view, 'a').closest<HTMLElement>('[hidden]')).not.toBeNull();
    fireEvent.click(finished!);
    expect(finished!.getAttribute('aria-expanded')).toBe('true');
    expect(row(view, 'a').closest('[hidden]')).toBeNull();
    // The running run is folded too: only its latest step shows until the user opens it.
    expect(running!.getAttribute('aria-expanded')).toBe('false');
    expect(row(view, 'f').closest('[hidden]')).toBeNull();
    expect(view.container.querySelector('[data-agent-item="d"]')).toBeNull();
    expect(view.container.querySelector('[data-agent-item="e"]')).toBeNull();
    fireEvent.click(running!);
    expect(running!.getAttribute('aria-expanded')).toBe('true');
    expect(row(view, 'd').closest('[hidden]')).toBeNull();
    expect(row(view, 'f').closest('[hidden]')).toBeNull();
    fireEvent.click(running!);
    expect(view.container.querySelector('[data-agent-item="d"]')).toBeNull();
    // A short run is never folded.
    expect(view.container.querySelectorAll('[data-agent-group-toggle]')).toHaveLength(2);
  });

  it('shows user turns and assistant messages in order, the user text unrendered', async () => {
    const view = await mount([{ type: 'user', text: 'please **do** it' }, message('**ok**')]);
    const user = view.container.querySelector('[data-agent-user]')!;
    expect(user.textContent).toContain('please **do** it');
    expect(user.querySelector('strong')).toBeNull();
    expect(view.container.querySelector('[data-agent-kind="message"] strong')?.textContent).toBe('ok');
    expect(user.compareDocumentPosition(view.container.querySelector('[data-agent-kind="message"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows an empty-state hint for a live session with no history', async () => {
    const view = await mount([session, { type: 'status', state: 'idle' }]);
    expect(view.container.querySelector('[data-agent-empty]')?.textContent).toContain('Ask Claude to work in this directory');
    expect(view.container.querySelector('[data-agent-state]')?.textContent).toBe('Ready');
  });

  it("draws the plan limits the host's harness config names in the control bar, once, for this session's harness", async () => {
    api.agent.harnessStatus.mockResolvedValue({
      config: {
        claude: {
          colors: true,
          separator: ' | ',
          lines: [['project-name', 'git-branch', 'model', 'five-hour-limit'], ['context-used', 'cost', 'weekly-limit']],
        },
        codex: { colors: true, separator: ' | ', lines: [['cost']] },
      },
      notices: [],
    });
    const view = await mount([
      session,
      { type: 'status', state: 'idle' },
      { type: 'models', models: [{ id: 'opus', label: 'Opus 4' }], current: 'opus' },
      { type: 'limits', fiveHour: { used: 82.4 }, sevenDay: { used: 3 } },
      { type: 'usage', input: 1, output: 1, cachedInput: 0, contextUsed: 10, contextWindow: 100, costUsd: 1.5 },
    ]);
    expect(api.agent.harnessStatus).toHaveBeenCalledWith(LOCAL);
    // No separate row: the limits sit in the control bar next to the usage meter.
    expect(view.container.querySelector('[data-agent-statusrow]')).toBeNull();
    const limits = view.container.querySelector('[data-agent-limits]')!;
    expect(limits.parentElement).toBe(view.container.querySelector('[data-agent-usage]')!.parentElement);
    expect(limits.closest('[data-agent-composer]')).not.toBeNull();
    expect([...limits.querySelectorAll('[data-agent-limit]')].map((e) => e.textContent)).toEqual(['5h 17% left', '7d 97% left']);
    expect(limits.querySelector('[data-agent-limit="five-hour-limit"]')!.className).toContain('text-warn');
    const button = view.getByRole('button', { name: /^Usage limits:/ });
    expect(button.getAttribute('aria-label')).toBe('Usage limits: Five-hour limit: 17% left (running low); Weekly limit: 97% left');
    // Items the pane already shows (model, context, cost, directory, branch) are not drawn a second time.
    const composer = view.container.querySelector('[data-agent-composer]')!;
    expect(composer.textContent).not.toContain('Opus 4 |');
    expect(composer.querySelectorAll('[data-agent-usage]')).toHaveLength(1);
    const usageText = composer.querySelector('[data-agent-usage]')!.textContent ?? '';
    expect(usageText).toContain('$1.50');
    expect((composer.textContent ?? '').replace(usageText, '')).not.toContain('$1.50');
    expect(composer.textContent).not.toContain('⎇');
    // The bar follows the config: a changed file shows when the window is focused again.
    api.agent.harnessStatus.mockResolvedValue({ config: { claude: { colors: true, separator: ' | ', lines: [['weekly-limit']] } }, notices: [] });
    act(() => void window.dispatchEvent(new Event('focus')));
    await flush();
    expect([...view.container.querySelectorAll('[data-agent-limit]')].map((e) => e.getAttribute('data-agent-limit'))).toEqual(['weekly-limit']);
    // The context meter and cost follow the config too: a file naming neither draws no usage meter.
    expect(view.container.querySelector('[data-agent-usage]')).toBeNull();
  });

  it('draws the context meter and the cost only when the config for this harness names them', async () => {
    const events: AgentEvent[] = [
      session,
      { type: 'status', state: 'idle' },
      { type: 'usage', input: 1, output: 1, cachedInput: 0, contextUsed: 10, contextWindow: 100, costUsd: 1.5 },
    ];
    const withLines = async (lines: string[][]) => {
      useHarnessStatusStore.setState({ byProject: {} });
      api.agent.harnessStatus.mockResolvedValue({ config: { claude: { colors: true, separator: ' | ', lines } }, notices: [] });
      return mount(events);
    };
    const usage = (c: HTMLElement) => c.querySelector('[data-agent-usage]');
    const costOnly = await withLines([['model', 'cost']]);
    expect(usage(costOnly.container)?.querySelector('[data-agent-usage-context]')).toBeNull();
    expect(usage(costOnly.container)?.querySelector('[data-agent-usage-cost]')?.textContent).toBe('$1.50');
    expect(usage(costOnly.container)?.getAttribute('title')).toBe('cost ~$1.50');
    expect(usage(costOnly.container)?.textContent).not.toContain('context');
    costOnly.unmount();
    const contextOnly = await withLines([['context-used']]);
    expect(usage(contextOnly.container)?.querySelector('[data-agent-usage-context]')).not.toBeNull();
    expect(usage(contextOnly.container)?.querySelector('[data-agent-usage-cost]')).toBeNull();
    expect(usage(contextOnly.container)?.textContent).toContain('10%');
    expect(usage(contextOnly.container)?.textContent).not.toContain('$');
    contextOnly.unmount();
    const both = await withLines([['context-used', 'cost']]);
    expect(usage(both.container)?.textContent).toContain('10%');
    expect(usage(both.container)?.querySelector('[data-agent-usage-cost]')?.textContent).toBe('· $1.50');
    both.unmount();
    const neither = await withLines([['five-hour-limit', 'model']]);
    expect(usage(neither.container)).toBeNull();
    neither.unmount();
    // Cost named but the harness reports none, and no context named: nothing to draw.
    useHarnessStatusStore.setState({ byProject: {} });
    api.agent.harnessStatus.mockResolvedValue({ config: { claude: { colors: true, separator: ' | ', lines: [['cost']] } }, notices: [] });
    const noCost = await mount([session, { type: 'status', state: 'idle' }, { type: 'usage', input: 1, output: 1, cachedInput: 0 }]);
    expect(usage(noCost.container)).toBeNull();
  });

  it('opens the limit details from the keyboard, with the reset time, and closes them with Escape', async () => {
    const resetsAt = new Date(2026, 11, 20, 17, 0).getTime() / 1000;
    api.agent.harnessStatus.mockResolvedValue({ config: { claude: { colors: true, separator: ' | ', lines: [['weekly-limit']] } }, notices: [] });
    const view = await mount([session, { type: 'status', state: 'idle' }, { type: 'limits', sevenDay: { used: 96, resetsAt } }]);
    const button = view.getByRole('button', { name: /^Usage limits:/ });
    expect(button.getAttribute('aria-label')).toBe('Usage limits: Weekly limit: 4% left, resets 12/20 17:00 (almost used up)');
    expect(view.container.querySelector('[data-agent-limit-reset]')?.textContent).toBe(' · resets 12/20 17:00');
    expect(view.container.querySelector('[data-agent-limits-alert="danger"]')).not.toBeNull();
    expect(button.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    const details = view.getByRole('group', { name: 'Usage limits' });
    expect(details.textContent).toBe('Weekly limit: 4% left, resets 12/20 17:00 (almost used up)');
    fireEvent.keyDown(button, { key: 'Escape' });
    expect(view.queryByRole('group', { name: 'Usage limits' })).toBeNull();
  });

  it('draws no tone colours when the config turns colours off, but still marks a low window with a glyph and words', async () => {
    api.agent.harnessStatus.mockResolvedValue({ config: { claude: { colors: false, separator: ' | ', lines: [['five-hour-limit']] } }, notices: [] });
    const view = await mount([session, { type: 'status', state: 'idle' }, { type: 'limits', fiveHour: { used: 90 } }]);
    expect(view.container.querySelector('[data-agent-limit="five-hour-limit"]')!.className).not.toContain('text-warn');
    expect(view.container.querySelector('[data-agent-limits-alert="warn"]')).not.toBeNull();
    expect(view.getByRole('button', { name: /^Usage limits:/ }).getAttribute('aria-label')).toContain('running low');
  });

  it('leaves the bar as it was without a config, for another harness, or when the host reports no limits (old host)', async () => {
    const bar = (c: HTMLElement): string[] =>
      [...c.querySelector('[data-agent-composer]')!.querySelectorAll('[data-agent-model], [data-agent-usage], [data-agent-limits]')].map(
        (e) => [...e.attributes].map((a) => a.name).find((n) => n.startsWith('data-agent-'))!,
      );
    const events: AgentEvent[] = [
      session,
      { type: 'status', state: 'idle' },
      { type: 'models', models: [{ id: 'opus', label: 'Opus 4' }], current: 'opus' },
      { type: 'usage', input: 1, output: 1, cachedInput: 0, contextUsed: 10, contextWindow: 100 },
      { type: 'limits', fiveHour: { used: 12 } },
    ];
    api.agent.harnessStatus.mockResolvedValue({ config: null, notices: [] });
    const none = await mount(events);
    expect(bar(none.container)).toEqual(['data-agent-model', 'data-agent-usage']);
    // The key hint is its own line under the message box, outside the bar.
    const hint = none.container.querySelector('[data-agent-send-hint]')!;
    expect(none.container.querySelector('[data-agent-composer]')!.contains(hint)).toBe(false);
    expect(hint.textContent).toBe('Enter send · Shift+Enter new line · / commands');
    // Without a config the context meter and cost show as they always have.
    expect(none.container.querySelector('[data-agent-usage-context]')).not.toBeNull();
    none.unmount();
    api.agent.harnessStatus.mockResolvedValue({ config: { codex: { colors: true, separator: ' | ', lines: [['five-hour-limit']] } }, notices: [] });
    useHarnessStatusStore.setState({ byProject: {} });
    const other = await mount(events);
    expect(other.container.querySelector('[data-agent-limits]')).toBeNull();
    // A config for another harness only: this one's bar keeps its context meter.
    expect(bar(other.container)).toEqual(['data-agent-model', 'data-agent-usage']);
    other.unmount();
    api.agent.harnessStatus.mockResolvedValue({ config: { claude: { colors: true, separator: ' | ', lines: [['five-hour-limit']] } }, notices: [] });
    useHarnessStatusStore.setState({ byProject: {} });
    const old = await mount(events.filter((e) => e.type !== 'limits'));
    expect(old.container.querySelector('[data-agent-limits]')).toBeNull();
  });

  it('narrows the limits before the controls: the reset, then the quota, give way as the pane narrows', async () => {
    api.agent.harnessStatus.mockResolvedValue({ config: { claude: { colors: true, separator: ' | ', lines: [['five-hour-limit']] } }, notices: [] });
    const view = await mount([session, { type: 'status', state: 'idle' }, { type: 'limits', fiveHour: { used: 50, resetsAt: 1 } }]);
    const limits = view.container.querySelector('[data-agent-limits]')!;
    expect(limits.className).toContain('shrink-0');
    expect(limits.querySelector('[data-agent-limit]')!.className).toContain('@max-[48em]:hidden');
    expect(limits.querySelector('[data-agent-limit-reset]')!.className).toContain('@max-[88em]:hidden');
    // They give way by the message box's own width, not the pane's.
    expect(view.container.querySelector('[data-agent-composer]')!.parentElement!.parentElement!.className).toContain('@container');
  });

  it('/rename names the tab and the session, and is never sent as a message', async () => {
    const view = await mount([session, { type: 'status', state: 'idle' }]);
    fireEvent.change(view.getByRole('textbox'), { target: { value: '/rename  fix login ' } });
    fireEvent.click(view.getByRole('button', { name: 'Send' }));
    await flush();
    expect(api.agent.send).not.toHaveBeenCalled();
    expect(api.agent.rename).toHaveBeenCalledWith(ref, 'fix login');
    expect(tabLabelsOf(useTerminalTabLabelsStore.getState(), LOCAL)['agent:a2']).toBe('fix login');
  });

  it('/rename without a name asks for one and changes nothing; a refusing session leaves the tab renamed and says so', async () => {
    const view = await mount([session, { type: 'status', state: 'idle' }]);
    fireEvent.change(view.getByRole('textbox'), { target: { value: '/rename' } });
    fireEvent.click(view.getByRole('button', { name: 'Send' }));
    await flush();
    expect(view.getByText('Give the session a name: /rename <name>')).toBeTruthy();
    expect(api.agent.rename).not.toHaveBeenCalled();
    api.agent.rename.mockRejectedValue(new Error('Could not rename the session: boom'));
    fireEvent.change(view.getByRole('textbox'), { target: { value: '/rename later' } });
    fireEvent.click(view.getByRole('button', { name: 'Send' }));
    await flush();
    expect(view.getByText(/The tab is renamed, but the session could not be/)).toBeTruthy();
    expect(tabLabelsOf(useTerminalTabLabelsStore.getState(), LOCAL)['agent:a2']).toBe('later');
  });

  it('/rename takes the same cleaned title as a strip rename, for the tab and the session; an over-long name renames neither', async () => {
    const view = await mount([session, { type: 'status', state: 'idle' }]);
    fireEvent.change(view.getByRole('textbox'), {
      target: { value: `/rename fix${String.fromCharCode(0x0a)}login${String.fromCharCode(0x200b)}now` },
    });
    fireEvent.click(view.getByRole('button', { name: 'Send' }));
    await flush();
    expect(api.agent.rename).toHaveBeenCalledWith(ref, 'fix login now');
    expect(tabLabelsOf(useTerminalTabLabelsStore.getState(), LOCAL)['agent:a2']).toBe('fix login now');
    api.agent.rename.mockClear();
    fireEvent.change(view.getByRole('textbox'), { target: { value: `/rename ${'x'.repeat(201)}` } });
    fireEvent.click(view.getByRole('button', { name: 'Send' }));
    await flush();
    expect(view.getByText('A session name is at most 200 characters')).toBeTruthy();
    expect(api.agent.rename).not.toHaveBeenCalled();
    expect(tabLabelsOf(useTerminalTabLabelsStore.getState(), LOCAL)['agent:a2']).toBe('fix login now');
  });

  it('sends from the send button only when there is text, and offers Interrupt only while busy', async () => {
    const view = await mount([session, { type: 'status', state: 'idle' }]);
    const sendButton = view.getByRole('button', { name: 'Send' }) as HTMLButtonElement;
    expect(sendButton.disabled).toBe(true);
    expect(view.queryByRole('button', { name: 'Interrupt' })).toBeNull();
    fireEvent.change(view.getByRole('textbox'), { target: { value: 'go' } });
    expect(sendButton.disabled).toBe(false);
    fireEvent.click(sendButton);
    expect(api.agent.send).toHaveBeenCalledWith(ref, 'go');
    expect((view.getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
    act(() => applyAgentPush({ ...ref, epoch: 'e', seq: 10, event: { type: 'status', state: 'running' } }));
    expect(view.container.querySelector('[data-agent-state]')?.textContent).toBe('Working');
    expect(view.container.querySelector('[data-agent-working]')).not.toBeNull();
    fireEvent.click(view.getByRole('button', { name: 'Interrupt' }));
    expect(api.agent.interrupt).toHaveBeenCalledWith(ref);
  });

  it('follows content that grows at the end, but not a row the reader expands', async () => {
    const callbacks: Array<() => void> = [];
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(cb: () => void) {
        callbacks.push(cb);
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver;
    try {
      const view = await mount([tool('t1'), message('one')]);
      const log = view.getByRole('region', { name: 'Conversation' });
      let height = 1000;
      Object.defineProperty(log, 'scrollHeight', { get: () => height, configurable: true });
      Object.defineProperty(log, 'clientHeight', { value: 200, configurable: true });
      log.scrollTop = 800;
      fireEvent.scroll(log);
      const resized = () => act(() => callbacks.forEach((cb) => cb()));
      // Streaming or late Markdown layout: the reader at the end stays there.
      height = 1200;
      resized();
      expect(log.scrollTop).toBe(1200);
      // The reader opens a row: it stays where it is, and the way back is offered.
      fireEvent.click(row(view, 't1').querySelector('button')!);
      height = 1500;
      resized();
      expect(log.scrollTop).toBe(1200);
      expect(view.getByRole('button', { name: /^Jump to latest/ })).toBeInTheDocument();
    } finally {
      globalThis.ResizeObserver = original;
    }
  });

  it('keeps following the end when the viewport shrinks because something below it grew', async () => {
    const observed: Array<{ target: Element; cb: () => void }> = [];
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private readonly cb: () => void) {}
      observe(target: Element): void {
        observed.push({ target, cb: this.cb });
      }
      unobserve(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver;
    try {
      const view = await mount([message('one')]);
      const log = view.getByRole('region', { name: 'Conversation' });
      Object.defineProperty(log, 'scrollHeight', { value: 1000, configurable: true });
      let client = 200;
      Object.defineProperty(log, 'clientHeight', { get: () => client, configurable: true });
      log.scrollTop = 800;
      fireEvent.scroll(log);
      // A pending approval card appears under the transcript: the viewport gets shorter, the content is unchanged.
      client = 120;
      act(() => observed.filter((o) => o.target === log).forEach((o) => o.cb()));
      expect(log.scrollTop).toBe(1000);
    } finally {
      globalThis.ResizeObserver = original;
    }
  });

  it('offers a jump to the latest message once the reader scrolls up, and follows the end again after it', async () => {
    const view = await mount([message('one')]);
    const log = view.getByRole('region', { name: 'Conversation' });
    Object.defineProperty(log, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(log, 'clientHeight', { value: 200, configurable: true });
    expect(view.queryByRole('button', { name: /^Jump to latest/ })).toBeNull();
    log.scrollTop = 100;
    fireEvent.scroll(log);
    // Away from the end, the way back is there before anything new arrives.
    expect(view.getByRole('button', { name: /^Jump to latest/ })).toHaveAccessibleName('Jump to latest');
    // Scrolled up: a new event does not move the reader, and the pill counts it.
    act(() => applyAgentPush({ ...ref, epoch: 'e', seq: 10, event: message('two') }));
    expect(log.scrollTop).toBe(100);
    expect(view.getByRole('button', { name: /^Jump to latest/ })).toHaveAccessibleName('Jump to latest · 1 new');
    // A message that grows in place is not new.
    act(() => applyAgentPush({ ...ref, epoch: 'e', seq: 11, event: message('two, longer', 'two') }));
    act(() => applyAgentPush({ ...ref, epoch: 'e', seq: 12, event: { type: 'user', text: 'and then?' } as AgentEvent }));
    expect(view.getByRole('button', { name: /^Jump to latest/ })).toHaveAccessibleName('Jump to latest · 2 new');
    fireEvent.click(view.getByRole('button', { name: /^Jump to latest/ }));
    expect(log.scrollTop).toBe(1000);
    expect(view.queryByRole('button', { name: /^Jump to latest/ })).toBeNull();
    // Leaving the end again starts the count afresh.
    log.scrollTop = 100;
    fireEvent.scroll(log);
    expect(view.getByRole('button', { name: /^Jump to latest/ })).toHaveAccessibleName('Jump to latest');
  });

  it('counts only main-thread output on the pill, not a subagent working in the background', async () => {
    const view = await mount([message('one'), tool('sub', { kind: 'subagent', status: 'running', title: 'Explore' })]);
    const log = view.getByRole('region', { name: 'Conversation' });
    Object.defineProperty(log, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(log, 'clientHeight', { value: 200, configurable: true });
    log.scrollTop = 100;
    fireEvent.scroll(log);
    act(() => applyAgentPush({ ...ref, epoch: 'e', seq: 10, event: tool('inner', { parentId: 'sub' }) }));
    expect(view.getByRole('button', { name: /^Jump to latest/ })).toHaveAccessibleName('Jump to latest');
  });

  // The browser's scroll anchoring moves the position itself when rows above the anchor grow (Markdown and diagrams
  // render after a project switch remounts the rows); that scroll event read as the reader leaving the end. jsdom has no
  // layout or anchoring, so only the switch is pinned here; the effect is checked in the real app by
  // scripts/screenshots/verify-agent-scroll.mjs.
  it('turns scroll anchoring off while following the end, and back on for a reader who scrolled up', async () => {
    const view = await mount([message('one')]);
    const log = view.getByRole('region', { name: 'Conversation' });
    const anchoringOff = (): boolean => log.className.split(/\s+/).includes('[overflow-anchor:none]');
    Object.defineProperty(log, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(log, 'clientHeight', { value: 200, configurable: true });
    expect(anchoringOff()).toBe(true);
    log.scrollTop = 100;
    fireEvent.scroll(log);
    expect(anchoringOff()).toBe(false);
    fireEvent.click(view.getByRole('button', { name: /^Jump to latest/ }));
    expect(anchoringOff()).toBe(true);
  });
});

describe('slash command completion', () => {
  const list = [
    { name: 'propose', description: 'Draft a proposal', argumentHint: '<topic>' },
    { name: 'review', description: 'Review', argumentHint: '' },
  ];

  it('lists, completes with the keyboard, and sends the completed command', async () => {
    api.agent.snapshot.mockResolvedValue(snapshotOf('agent-7', [{ type: 'commands', commands: list }]));
    api.agent.send.mockResolvedValue(undefined);
    const view = renderAgent(LOCAL, 'agent-7');
    await flush();
    const prompt = view.getByLabelText('Message to Claude') as HTMLTextAreaElement;

    fireEvent.change(prompt, { target: { value: '/' } });
    // The session's two, and the pane's own /restart between them.
    expect(view.getAllByRole('option')).toHaveLength(3);
    fireEvent.keyDown(prompt, { key: 'ArrowDown' });
    fireEvent.keyDown(prompt, { key: 'ArrowDown' });
    fireEvent.keyDown(prompt, { key: 'Tab' });
    expect(prompt.value).toBe('/review ');
    expect(view.queryByRole('listbox')).toBeNull();

    fireEvent.change(prompt, { target: { value: '/pro' } });
    fireEvent.keyDown(prompt, { key: 'Enter' });
    expect(prompt.value).toBe('/propose ');
    expect(api.agent.send).not.toHaveBeenCalled();

    fireEvent.change(prompt, { target: { value: '/review' } });
    fireEvent.keyDown(prompt, { key: 'Enter' });
    expect(api.agent.send).toHaveBeenCalledWith(expect.anything(), '/review');
  });

  it('takes a pushed list without adding a transcript entry', async () => {
    openAgentSlot(LOCAL, 'agent-7');
    await flush();
    applyAgentPush({ projectId: LOCAL, agentId: 'agent-7', epoch: 'e', seq: 1, event: { type: 'commands', commands: list } });
    const slice = useAgentStore.getState().bySlot[agentSlotKey(LOCAL, 'agent-7')]!;
    expect(slice.view.commands).toEqual(list);
    expect(slice.view.entries).toEqual([]);
  });
});

describe('queued messages', () => {
  const ref = { projectId: LOCAL, agentId: 'aq' };
  const items = [
    { id: 'q1', text: 'first message\nwith a second line' },
    { id: 'q2', text: 'second <b>not markup</b>' },
  ];
  const running: AgentEvent[] = [{ type: 'status', state: 'running' }];
  const mount = async (events: AgentEvent[], over: Partial<AgentSnapshot> = {}) => {
    api.agent.snapshot.mockResolvedValue(snapshotOf('aq', events, over));
    const view = renderAgent(LOCAL, 'aq');
    await flush();
    return view;
  };
  const region = (view: ReturnType<typeof renderAgent>) => view.queryByRole('region', { name: /^Queued/ });
  const push = (seq: number, event: AgentEvent): void => act(() => applyAgentPush({ ...ref, epoch: 'e', seq, event }));
  const draft = (view: ReturnType<typeof renderAgent>): string =>
    (view.getByRole('textbox', { name: /Message to/ }) as HTMLTextAreaElement).value;
  beforeEach(() => useDraftStore.setState({ byKey: {} }));

  it('lists the queue in order, one plain-text line each with the full text on hover', async () => {
    const view = await mount([...running, { type: 'queue', items }]);
    const list = region(view)!;
    expect(within(list).getByRole('heading').textContent).toBe('Queued (2)');
    const rows = list.querySelectorAll('[data-agent-queued]');
    expect([...rows].map((r) => r.getAttribute('data-agent-queued'))).toEqual(['q1', 'q2']);
    const first = rows[0]!.querySelector('[title]')!;
    expect(first.textContent).toBe('first message with a second line');
    expect(first.getAttribute('title')).toBe(items[0]!.text);
    expect(list.querySelector('b')).toBeNull();
    expect(rows[1]!.textContent).toContain('<b>not markup</b>');
    expect(within(list).getByRole('button', { name: 'Edit queued message 2' })).toBeInTheDocument();
    expect(within(list).getByRole('button', { name: 'Cancel queued message 1' })).toBeInTheDocument();
  });

  it('renders nothing for an empty queue, nor for a view from a session that does not report one', async () => {
    const view = await mount([...running, { type: 'queue', items }, { type: 'queue', items: [] }]);
    expect(region(view)).toBeNull();
    cleanup();
    const old = snapshotOf('aq', running) as Partial<AgentSnapshot>;
    delete old.queue;
    api.agent.snapshot.mockResolvedValue(old as AgentSnapshot);
    api.agent.send.mockResolvedValue('Message queued until the current turn ends');
    const oldView = renderAgent(LOCAL, 'aq');
    await flush();
    expect(region(oldView)).toBeNull();
    // Without a list, the send's own note still says what happened.
    fireEvent.change(oldView.getByRole('textbox'), { target: { value: 'more' } });
    fireEvent.keyDown(oldView.getByRole('textbox'), { key: 'Enter' });
    await flush();
    expect(oldView.container.textContent).toContain('Message queued until the current turn ends');
  });

  it('shows the list, not the send note, once the session reports the queue', async () => {
    api.agent.send.mockResolvedValue('Message queued until the current turn ends');
    const view = await mount(running);
    fireEvent.change(view.getByRole('textbox'), { target: { value: 'later' } });
    fireEvent.keyDown(view.getByRole('textbox'), { key: 'Enter' });
    await flush();
    push(10, { type: 'queue', items: [{ id: 'q1', text: 'later' }] });
    expect(region(view)).not.toBeNull();
    expect(view.container.textContent).not.toContain('Message queued until');
  });

  it('cancels one message; it leaves the list when the session republishes the queue', async () => {
    api.agent.cancelQueued.mockResolvedValue(items[0]!.text);
    const view = await mount([...running, { type: 'queue', items }]);
    fireEvent.click(view.getByRole('button', { name: 'Cancel queued message 1' }));
    expect(api.agent.cancelQueued).toHaveBeenCalledWith(ref, 'q1');
    await flush();
    expect(draft(view)).toBe('');
    push(10, { type: 'queue', items: [items[1]!] });
    const rows = region(view)!.querySelectorAll('[data-agent-queued]');
    expect([...rows].map((r) => r.getAttribute('data-agent-queued'))).toEqual(['q2']);
    expect(within(region(view)!).getByRole('heading').textContent).toBe('Queued (1)');
  });

  it('Send now asks the session to add that message to the running turn, and shows a refusal', async () => {
    api.agent.sendQueuedNow.mockResolvedValue(undefined);
    const steerable: AgentEvent = { type: 'session', sessionId: 's', harness: 'claude', capabilities: { steer: true } as never, setup: { permissionMode: 'default', settingSources: [], mcp: [], notLoaded: [], unsupported: [] } };
    const view = await mount([steerable, ...running, { type: 'queue', items }]);
    api.agent.sendQueuedNow.mockResolvedValue(undefined);
    fireEvent.click(view.getByRole('button', { name: 'Send queued message 2 now' }));
    expect(api.agent.sendQueuedNow).toHaveBeenCalledWith(ref, 'q2');
    await flush();
    expect(view.queryByRole('alert')).toBeNull();
    api.agent.sendQueuedNow.mockRejectedValue(new Error("Error invoking remote method 'agent:queue-send-now': Error: That message was already sent"));
    fireEvent.click(view.getByRole('button', { name: 'Send queued message 1 now' }));
    await flush();
    expect(view.getByRole('alert').textContent).toBe('That message was already sent');
  });

  describe('keys in the message box', () => {
    // jsdom's navigator.platform is not a Mac: the primary key is Ctrl.
    const steerable: AgentEvent = { type: 'session', sessionId: 's', harness: 'claude', capabilities: { steer: true } as never, setup: { permissionMode: 'default', settingSources: [], mcp: [], notLoaded: [], unsupported: [] } };
    const box = (view: ReturnType<typeof renderAgent>) => view.getByRole('textbox', { name: /Message to/ });
    beforeEach(() => {
      api.agent.sendAllQueuedNow.mockResolvedValue({ sent: 2 });
    });
    const deferred = <T,>() => {
      let resolve!: (v: T) => void;
      let reject!: (e: unknown) => void;
      const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
      return { promise, resolve, reject };
    };

    it('Enter in an empty box sends every queued message now, once, and never a message of its own', async () => {
      const view = await mount([steerable, ...running, { type: 'queue', items }]);
      fireEvent.keyDown(box(view), { key: 'Enter' });
      await flush();
      expect(api.agent.sendAllQueuedNow).toHaveBeenCalledTimes(1);
      expect(api.agent.sendAllQueuedNow).toHaveBeenCalledWith(ref);
      expect(api.agent.send).not.toHaveBeenCalled();
      expect(api.agent.sendQueuedNow).not.toHaveBeenCalled();
    });

    it('Ctrl+Enter in an empty box does the same', async () => {
      const view = await mount([steerable, ...running, { type: 'queue', items }]);
      fireEvent.keyDown(box(view), { key: 'Enter', ctrlKey: true });
      await flush();
      expect(api.agent.sendAllQueuedNow).toHaveBeenCalledTimes(1);
      expect(api.agent.send).not.toHaveBeenCalled();
    });

    it('says how many went when the session sent only some (a command is queued among them)', async () => {
      api.agent.sendAllQueuedNow.mockResolvedValue({ sent: 1 });
      const view = await mount([steerable, ...running, { type: 'queue', items }]);
      fireEvent.keyDown(box(view), { key: 'Enter' });
      await flush();
      expect(view.container.textContent).toContain('Sent 1 queued message now; the rest wait for this turn to end');
      // The list follows the session's queue, not the answer.
      expect(region(view)!.querySelectorAll('[data-agent-queued]')).toHaveLength(2);
    });

    it('says nothing more when every queued message went', async () => {
      const view = await mount([steerable, ...running, { type: 'queue', items }]);
      fireEvent.keyDown(box(view), { key: 'Enter' });
      await flush();
      expect(view.container.textContent).not.toContain('queued message now');
    });

    it('a second Enter while the first is in flight sends nothing more, and the rows are busy meanwhile', async () => {
      const answer = deferred<{ sent: number }>();
      api.agent.sendAllQueuedNow.mockReturnValue(answer.promise);
      const view = await mount([steerable, ...running, { type: 'queue', items }]);
      fireEvent.keyDown(box(view), { key: 'Enter' });
      fireEvent.keyDown(box(view), { key: 'Enter', ctrlKey: true });
      fireEvent.keyDown(box(view), { key: 'Enter' });
      expect(api.agent.sendAllQueuedNow).toHaveBeenCalledTimes(1);
      expect(view.getByRole('button', { name: 'Send queued message 1 now' })).toBeDisabled();
      fireEvent.click(view.getByRole('button', { name: 'Send queued message 2 now' }));
      expect(api.agent.sendQueuedNow).not.toHaveBeenCalled();
      await act(async () => answer.resolve({ sent: 2 }));
      expect(view.getByRole('button', { name: 'Send queued message 1 now' })).not.toBeDisabled();
    });

    it('is ignored while a row of the queue is busy (its Edit in flight)', async () => {
      api.agent.cancelQueued.mockReturnValue(new Promise(() => {}));
      const view = await mount([steerable, ...running, { type: 'queue', items }]);
      fireEvent.click(view.getByRole('button', { name: 'Edit queued message 1' }));
      fireEvent.keyDown(box(view), { key: 'Enter' });
      await flush();
      expect(api.agent.sendAllQueuedNow).not.toHaveBeenCalled();
    });

    it('is ignored while a take-back is in flight, also once that message left the list', async () => {
      api.agent.cancelQueued.mockReturnValue(new Promise(() => {}));
      const view = await mount([steerable, ...running, { type: 'queue', items }]);
      fireEvent.click(view.getByRole('button', { name: 'Cancel queued message 1' }));
      push(10, { type: 'queue', items: [items[1]!] });
      fireEvent.keyDown(box(view), { key: 'Enter' });
      await flush();
      expect(api.agent.sendAllQueuedNow).not.toHaveBeenCalled();
    });

    it('a refusal is shown and the messages stay queued', async () => {
      const view = await mount([steerable, ...running, { type: 'queue', items }]);
      // Set after the mount: a rejected value made early is reported as unhandled while the mount awaits.
      api.agent.sendAllQueuedNow.mockRejectedValue(
        new Error("Error invoking remote method 'agent:queue-send-all-now': Error: This harness cannot take a message into a running turn; it is sent when the turn ends"),
      );
      fireEvent.keyDown(box(view), { key: 'Enter' });
      await flush();
      expect(view.getByRole('alert').textContent).toBe('This harness cannot take a message into a running turn; it is sent when the turn ends');
      expect(region(view)!.querySelectorAll('[data-agent-queued]')).toHaveLength(2);
      expect(draft(view)).toBe('');
    });

    it.each([
      ['the session cannot steer', [...running, { type: 'queue', items }]],
      ['no turn runs', [steerable, { type: 'status', state: 'idle' }, { type: 'queue', items }]],
      ['nothing is queued', [steerable, ...running]],
    ] as [string, AgentEvent[]][])('Enter in an empty box does nothing when %s', async (_n, events) => {
      const view = await mount(events);
      fireEvent.keyDown(box(view), { key: 'Enter' });
      fireEvent.keyDown(box(view), { key: 'Enter', ctrlKey: true });
      await flush();
      expect(api.agent.sendAllQueuedNow).not.toHaveBeenCalled();
      expect(api.agent.send).not.toHaveBeenCalled();
    });

    it.each([
      ['Shift+Enter', { shiftKey: true }],
      ['Alt+Enter', { altKey: true }],
      ['Meta+Enter (not the primary key here)', { metaKey: true }],
      ['Enter during IME composition', { isComposing: true }],
    ] as const)('%s sends nothing', async (_n, over) => {
      const view = await mount([steerable, ...running, { type: 'queue', items }]);
      fireEvent.keyDown(box(view), { key: 'Enter', ...over });
      fireEvent.change(box(view), { target: { value: 'typed' } });
      fireEvent.keyDown(box(view), { key: 'Enter', ...over });
      await flush();
      expect(api.agent.sendAllQueuedNow).not.toHaveBeenCalled();
      expect(api.agent.send).not.toHaveBeenCalled();
    });

    it('plain Enter with text queues it as before', async () => {
      api.agent.send.mockResolvedValue('Message queued until the current turn ends');
      const view = await mount([steerable, ...running, { type: 'queue', items }]);
      fireEvent.change(box(view), { target: { value: 'later' } });
      fireEvent.keyDown(box(view), { key: 'Enter' });
      await flush();
      expect(api.agent.send).toHaveBeenCalledWith(ref, 'later');
      expect(api.agent.sendAllQueuedNow).not.toHaveBeenCalled();
    });

    it('Ctrl+Enter with text queues it last, then sends every queued message now, once', async () => {
      const queued = deferred<string | undefined>();
      api.agent.send.mockReturnValue(queued.promise);
      const view = await mount([steerable, ...running, { type: 'queue', items }]);
      fireEvent.change(box(view), { target: { value: 'right now' } });
      fireEvent.keyDown(box(view), { key: 'Enter', ctrlKey: true });
      expect(api.agent.send).toHaveBeenCalledWith(ref, 'right now');
      expect(draft(view)).toBe('');
      expect(api.agent.sendAllQueuedNow).not.toHaveBeenCalled();
      api.agent.sendAllQueuedNow.mockResolvedValue({ sent: 3 });
      await act(async () => queued.resolve('Message queued until the current turn ends'));
      await flush();
      expect(api.agent.sendAllQueuedNow).toHaveBeenCalledTimes(1);
      expect(api.agent.send).toHaveBeenCalledTimes(1);
      // All three went (the two queued and the one typed): no note.
      expect(view.container.textContent).not.toContain('queued message');
    });

    it.each([
      ['being changed (an Edit in flight)', 'Edit queued message 1', 'cancelQueued', 'Message queued. A queued message is being changed, so nothing was sent now: use Send now.'],
      ['being sent (a Send now in flight)', 'Send queued message 1 now', 'sendQueuedNow', 'Message queued. Queued messages are being sent now, so this one waits: use Send now.'],
    ] as const)('Ctrl+Enter with text while a queued message is %s queues it and says why nothing went now', async (_n, button, op, text) => {
      api.agent.send.mockResolvedValue('Message queued until the current turn ends');
      const view = await mount([steerable, ...running, { type: 'queue', items }]);
      api.agent[op].mockReturnValue(new Promise(() => {}));
      fireEvent.click(view.getByRole('button', { name: button }));
      fireEvent.change(box(view), { target: { value: 'typed' } });
      fireEvent.keyDown(box(view), { key: 'Enter', ctrlKey: true });
      await flush();
      expect(api.agent.send).toHaveBeenCalledWith(ref, 'typed');
      expect(api.agent.sendAllQueuedNow).not.toHaveBeenCalled();
      expect(view.container.textContent).toContain(text);
    });

    it('counts what waits when the call is made, not at the keypress (the queue went at the turn end meanwhile)', async () => {
      const queued = deferred<string | undefined>();
      api.agent.send.mockReturnValue(queued.promise);
      api.agent.sendAllQueuedNow.mockResolvedValue({ sent: 1 });
      const view = await mount([steerable, ...running, { type: 'queue', items }]);
      fireEvent.change(box(view), { target: { value: 'typed' } });
      fireEvent.keyDown(box(view), { key: 'Enter', ctrlKey: true });
      // The two queued ones went as the next turn; only the typed one waits now.
      push(10, { type: 'queue', items: [{ id: 'q3', text: 'typed' }] });
      await act(async () => queued.resolve('Message queued until the current turn ends'));
      await flush();
      expect(api.agent.sendAllQueuedNow).toHaveBeenCalledTimes(1);
      expect(view.container.textContent).not.toContain('the rest wait');
    });

    it('a later send-all clears the earlier note', async () => {
      api.agent.sendAllQueuedNow.mockResolvedValueOnce({ sent: 1 }).mockResolvedValueOnce({ sent: 1 });
      const view = await mount([steerable, ...running, { type: 'queue', items }]);
      fireEvent.keyDown(box(view), { key: 'Enter' });
      await flush();
      expect(view.container.textContent).toContain('Sent 1 queued message now');
      push(10, { type: 'queue', items: [items[1]!] });
      fireEvent.keyDown(box(view), { key: 'Enter' });
      await flush();
      expect(view.container.textContent).not.toContain('Sent 1 queued message now');
    });

    it('Ctrl+Enter with text counts it among what waits when some stay queued', async () => {
      api.agent.send.mockResolvedValue('Message queued until the current turn ends');
      api.agent.sendAllQueuedNow.mockResolvedValue({ sent: 2 });
      const view = await mount([steerable, ...running, { type: 'queue', items }]);
      fireEvent.change(box(view), { target: { value: 'after a command' } });
      fireEvent.keyDown(box(view), { key: 'Enter', ctrlKey: true });
      await flush();
      expect(view.container.textContent).toContain('Sent 2 queued messages now; the rest wait for this turn to end');
    });

    it('Ctrl+Enter with text sends nothing more when the message was not queued (the turn had ended)', async () => {
      api.agent.send.mockResolvedValue(undefined);
      const view = await mount([steerable, ...running]);
      fireEvent.change(box(view), { target: { value: 'right now' } });
      fireEvent.keyDown(box(view), { key: 'Enter', ctrlKey: true });
      await flush();
      expect(api.agent.send).toHaveBeenCalledTimes(1);
      expect(api.agent.sendAllQueuedNow).not.toHaveBeenCalled();
    });

    it('Ctrl+Enter with text that is refused puts the text back and shows why', async () => {
      api.agent.send.mockRejectedValue(new Error('Message not queued: 20 are already waiting'));
      const view = await mount([steerable, ...running]);
      fireEvent.change(box(view), { target: { value: 'right now' } });
      fireEvent.keyDown(box(view), { key: 'Enter', ctrlKey: true });
      await flush();
      expect(draft(view)).toBe('right now');
      expect(view.getByRole('alert').textContent).toBe('Message not queued: 20 are already waiting');
      expect(api.agent.sendAllQueuedNow).not.toHaveBeenCalled();
    });

    it('Ctrl+Enter with text is a plain send where nothing can be steered', async () => {
      api.agent.send.mockResolvedValue('Message queued until the current turn ends');
      const view = await mount([...running, { type: 'queue', items }]);
      fireEvent.change(box(view), { target: { value: 'later' } });
      fireEvent.keyDown(box(view), { key: 'Enter', ctrlKey: true });
      await flush();
      expect(api.agent.send).toHaveBeenCalledWith(ref, 'later');
      expect(api.agent.sendAllQueuedNow).not.toHaveBeenCalled();
    });

    it('Ctrl+Enter with text sends nothing now when no turn runs, even if the session queued it', async () => {
      api.agent.send.mockResolvedValue('Message queued until the rewind ends');
      const view = await mount([steerable, { type: 'status', state: 'idle' }]);
      fireEvent.change(box(view), { target: { value: 'next' } });
      fireEvent.keyDown(box(view), { key: 'Enter', ctrlKey: true });
      await flush();
      expect(api.agent.send).toHaveBeenCalledWith(ref, 'next');
      expect(api.agent.sendAllQueuedNow).not.toHaveBeenCalled();
    });

    it('Ctrl+Enter never steers a typed Codex /review (a turn of its own)', async () => {
      api.agent.send.mockResolvedValue('Message queued until the current turn ends');
      const reviewing: AgentEvent = { ...steerable, harness: 'codex', capabilities: { steer: true, review: true } as never } as AgentEvent;
      const view = await mount([reviewing, ...running], { harness: 'codex' });
      fireEvent.change(box(view), { target: { value: '/review' } });
      fireEvent.keyDown(box(view), { key: 'Enter', ctrlKey: true });
      await flush();
      expect(api.agent.send).toHaveBeenCalledWith(ref, '/review');
      expect(api.agent.sendAllQueuedNow).not.toHaveBeenCalled();
    });

    it('Ctrl+Enter never sends past an open command list', async () => {
      const view = await mount([steerable, ...running, { type: 'commands', commands: [{ name: 'compact', description: '', argumentHint: '' }] as never }]);
      fireEvent.change(box(view), { target: { value: '/co' } });
      expect(view.getByRole('listbox')).toBeInTheDocument();
      fireEvent.keyDown(box(view), { key: 'Enter', ctrlKey: true });
      await flush();
      expect(api.agent.send).not.toHaveBeenCalled();
      expect(api.agent.sendAllQueuedNow).not.toHaveBeenCalled();
      expect(draft(view)).toBe('/co');
    });

    it('Up in an empty box takes the newest queued message back for editing', async () => {
      api.agent.cancelQueued.mockResolvedValue('second, in full');
      const view = await mount([...running, { type: 'queue', items }]);
      fireEvent.keyDown(box(view), { key: 'ArrowUp' });
      expect(api.agent.cancelQueued).toHaveBeenCalledWith(ref, 'q2');
      await flush();
      expect(draft(view)).toBe('second, in full');
      // The box has text now: Up is the caret's again.
      fireEvent.keyDown(box(view), { key: 'ArrowUp' });
      expect(api.agent.cancelQueued).toHaveBeenCalledTimes(1);
    });

    it('a second Up while the take-back is in flight takes nothing more', async () => {
      api.agent.cancelQueued.mockReturnValue(new Promise(() => {}));
      const view = await mount([...running, { type: 'queue', items }]);
      expect(fireEvent.keyDown(box(view), { key: 'ArrowUp' })).toBe(false);
      // Busy: Up is left to the box (not taken, not prevented).
      expect(fireEvent.keyDown(box(view), { key: 'ArrowUp' })).toBe(true);
      expect(api.agent.cancelQueued).toHaveBeenCalledTimes(1);
    });

    it('a refused Up shows why and leaves the message queued', async () => {
      api.agent.cancelQueued.mockRejectedValue(new Error("Error invoking remote method 'agent:queue-cancel': Error: That message was already sent"));
      const view = await mount([...running, { type: 'queue', items }]);
      fireEvent.keyDown(box(view), { key: 'ArrowUp' });
      await flush();
      expect(view.getByRole('alert').textContent).toBe('That message was already sent');
      expect(draft(view)).toBe('');
    });

    it.each([
      ['with text in the box', {}, 'typed'],
      ['with a modifier', { ctrlKey: true }, ''],
      ['with Shift', { shiftKey: true }, ''],
      ['with Alt', { altKey: true }, ''],
      ['during IME composition', { isComposing: true }, ''],
    ] as const)('Up takes nothing back %s', async (_n, over, text) => {
      const view = await mount([...running, { type: 'queue', items }]);
      if (text) fireEvent.change(box(view), { target: { value: text } });
      fireEvent.keyDown(box(view), { key: 'ArrowUp', ...over });
      await flush();
      expect(api.agent.cancelQueued).not.toHaveBeenCalled();
    });

    it('Up takes nothing back with nothing queued, nor from a session that does not report its queue', async () => {
      const view = await mount(running);
      fireEvent.keyDown(box(view), { key: 'ArrowUp' });
      cleanup();
      const old = snapshotOf('aq', running) as Partial<AgentSnapshot>;
      delete old.queue;
      api.agent.snapshot.mockResolvedValue(old as AgentSnapshot);
      const oldView = renderAgent(LOCAL, 'aq');
      await flush();
      fireEvent.keyDown(box(oldView), { key: 'ArrowUp' });
      await flush();
      expect(api.agent.cancelQueued).not.toHaveBeenCalled();
    });

    it('names the keys: the queue line, the newest Edit, and the hint line while a turn runs', async () => {
      const view = await mount([steerable, ...running, { type: 'queue', items }]);
      const line = view.container.querySelector('[data-agent-queue-keys]')!.textContent!;
      expect(line).toContain('Enter in an empty message box sends all 2 now, up to a command (Ctrl+Enter with text: after it).');
      expect(line).toContain('↑ in an empty message box edits the newest.');
      expect(view.getByRole('button', { name: 'Edit queued message 2' }).getAttribute('aria-keyshortcuts')).toBe('ArrowUp');
      expect(view.getByRole('button', { name: 'Edit queued message 1' }).hasAttribute('aria-keyshortcuts')).toBe(false);
      expect(view.container.querySelector('[data-agent-send-hint]')!.textContent).toContain('Ctrl+Enter send now');
      expect(view.getByRole('button', { name: 'Send' }).getAttribute('aria-keyshortcuts')).toBe('Control+Enter');
    });

    it('names no send-now key where the session cannot steer', async () => {
      const view = await mount([...running, { type: 'queue', items }]);
      expect(view.container.querySelector('[data-agent-queue-keys]')!.textContent).not.toContain('sends all');
      expect(view.container.querySelector('[data-agent-send-hint]')!.textContent).not.toContain('send now');
      expect(view.getByRole('button', { name: 'Send' }).hasAttribute('aria-keyshortcuts')).toBe(false);
    });

    it('names no send-now key in the hint line, nor Enter on the queue line, while no turn runs', async () => {
      const view = await mount([steerable, { type: 'status', state: 'idle' }, { type: 'queue', items }]);
      expect(view.container.querySelector('[data-agent-send-hint]')!.textContent).not.toContain('send now');
      const line = view.container.querySelector('[data-agent-queue-keys]')!.textContent!;
      expect(line).not.toContain('sends all');
      expect(line).toContain('↑ in an empty message box edits the newest.');
    });
  });

  it('shows no Send now when the harness cannot steer a running turn', async () => {
    const view = await mount([...running, { type: 'queue', items }]);
    expect(view.queryByRole('button', { name: /now$/ })).toBeNull();
  });

  it('Edit takes the full text back into an empty message box', async () => {
    api.agent.cancelQueued.mockResolvedValue('the full text the list clipped');
    const view = await mount([...running, { type: 'queue', items }]);
    fireEvent.click(view.getByRole('button', { name: 'Edit queued message 2' }));
    expect(api.agent.cancelQueued).toHaveBeenCalledWith(ref, 'q2');
    await flush();
    expect(draft(view)).toBe('the full text the list clipped');
    expect(document.activeElement).toBe(view.getByRole('textbox', { name: /Message to/ }));
  });

  it('Edit adds the text after a draft that is not empty, never over it', async () => {
    api.agent.cancelQueued.mockResolvedValue('queued one');
    const view = await mount([...running, { type: 'queue', items }]);
    fireEvent.change(view.getByRole('textbox'), { target: { value: 'typed meanwhile' } });
    fireEvent.click(view.getByRole('button', { name: 'Edit queued message 1' }));
    await flush();
    expect(draft(view)).toBe('typed meanwhile\n\nqueued one');
  });

  it('shows the refusal of a message that was already sent, and leaves the draft alone', async () => {
    api.agent.cancelQueued.mockRejectedValue(
      new Error("Error invoking remote method 'agent:queue-cancel': Error: That message was already sent"),
    );
    const view = await mount([...running, { type: 'queue', items }]);
    fireEvent.click(view.getByRole('button', { name: 'Edit queued message 1' }));
    await flush();
    expect(view.getByRole('alert').textContent).toBe('That message was already sent');
    expect(draft(view)).toBe('');
  });

  it('says plainly when the session does not know the command', async () => {
    api.agent.cancelQueued.mockRejectedValue(new Error("Error invoking remote method 'agent:queue-cancel': Error: invalid command"));
    const view = await mount([...running, { type: 'queue', items }]);
    fireEvent.click(view.getByRole('button', { name: 'Cancel queued message 2' }));
    await flush();
    expect(view.getByRole('alert').textContent).toContain('cannot change its queued messages');
  });

  it('shows a queue it holds while the session is not attached, without actions', async () => {
    const view = await mount([...running, { type: 'queue', items }], { link: 'connecting', linkDetail: 'helper unreachable' });
    const list = region(view)!;
    expect(list).not.toBeNull();
    for (const b of within(list).getAllByRole('button')) expect((b as HTMLButtonElement).disabled).toBe(true);
  });
});
