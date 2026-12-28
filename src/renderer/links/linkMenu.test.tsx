// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ResolvedPath } from '@shared/providers/types';

// `agentCockpit` captures `window.api` at import time, so install the fake bridge before the modules under test.
const api = vi.hoisted(() => {
  const provider = { resolvePath: vi.fn() };
  (globalThis as unknown as { window: { api: unknown } }).window.api = { provider };
  return { provider };
});

import { RenderedMarkdown } from '../content/markdown';
import { useContentSelection } from '../content';
import { useToastStore } from '../ui/Toast';
import type { LinkContext } from './openLinkTarget';
import { COPY_LINK_ADDRESS_LABEL, COPY_LINK_PATH_LABEL, linkMenuItems } from './LinkMenu';
import { localProject, seedProjects } from '../testing/locationFixtures';

const PID = 'p1';

function resolveTo(r: Partial<ResolvedPath>): void {
  api.provider.resolvePath.mockResolvedValue({
    exists: true,
    isDir: false,
    insideProject: false,
    relPath: null,
    absPath: '/abs/x',
    ...r,
  });
}

function installClipboard(): ReturnType<typeof vi.fn> {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  return writeText;
}

async function renderDoc(source: string, ctx?: LinkContext): Promise<HTMLElement> {
  const { container } = render(<RenderedMarkdown source={source} {...(ctx ? { linkContext: ctx } : {})} />);
  await waitFor(() => expect(container.querySelector('a')).not.toBeNull());
  return container;
}

/** Right-click `el`; true when the event's default (the platform's own context menu) was prevented. */
function rightClick(el: Element): boolean {
  let prevented = false;
  act(() => {
    prevented = !fireEvent.contextMenu(el, { clientX: 20, clientY: 30 });
  });
  return prevented;
}

async function choose(label: string): Promise<void> {
  const item = await screen.findByRole('menuitem', { name: label });
  act(() => {
    fireEvent.click(item);
  });
}

const toasts = (): string[] => useToastStore.getState().toasts.map((t) => t.message);

beforeEach(() => {
  useContentSelection.getState().resetAll();
  seedProjects([localProject(PID, '/repo')], PID);
  api.provider.resolvePath.mockReset();
  useToastStore.setState({ toasts: [] });
  vi.spyOn(window, 'open').mockReturnValue(null);
  vi.mocked(window.open).mockClear();
});

afterEach(() => {
  cleanup();
});

describe('a right-click on a link in rendered Markdown', () => {
  it('offers Copy path, which copies the absolute path the click resolves, and suppresses the default menu', async () => {
    const writeText = installClipboard();
    resolveTo({ insideProject: true, relPath: 'docs/guide.md', absPath: '/repo/docs/guide.md' });
    const container = await renderDoc('[guide](guide.md)', { projectId: PID, base: 'docs' });
    expect(rightClick(container.querySelector('a')!)).toBe(true);
    expect(api.provider.resolvePath).toHaveBeenCalledWith('guide.md', { base: 'docs' }, PID);
    expect(screen.queryByRole('menuitem', { name: COPY_LINK_ADDRESS_LABEL })).toBeNull();
    await choose(COPY_LINK_PATH_LABEL);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('/repo/docs/guide.md'));
    await waitFor(() => expect(toasts()).toContain('Copied path'));
    // Nothing was opened by the copy.
    expect(useContentSelection.getState().selectionFor(PID)).toBeNull();
  });

  it("copies the remote host's path for a remote project, as text", async () => {
    const writeText = installClipboard();
    resolveTo({ insideProject: true, relPath: 'src/a.ts', absPath: '/srv/remote-repo/src/a.ts' });
    const container = await renderDoc('[a](src/a.ts)', { projectId: PID });
    rightClick(container.querySelector('a')!);
    await choose(COPY_LINK_PATH_LABEL);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('/srv/remote-repo/src/a.ts'));
  });

  it('an untrusted (agent) link is cleaned as the click cleans it before it is resolved', async () => {
    const writeText = installClipboard();
    resolveTo({ absPath: '/home/me/notes/plan.md' });
    const container = await renderDoc('[plan](plan.md#L3)', { projectId: PID, base: '/home/me/notes', confine: true });
    rightClick(container.querySelector('a')!);
    await choose(COPY_LINK_PATH_LABEL);
    expect(api.provider.resolvePath).toHaveBeenCalledWith('plan.md', { base: '/home/me/notes' }, PID);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('/home/me/notes/plan.md'));
  });

  it('says so when the path cannot be resolved, and copies nothing', async () => {
    const writeText = installClipboard();
    api.provider.resolvePath.mockRejectedValue(new Error('session gone'));
    const container = await renderDoc('[a](a.ts)', { projectId: PID });
    rightClick(container.querySelector('a')!);
    await choose(COPY_LINK_PATH_LABEL);
    await waitFor(() => expect(toasts()).toContain('Could not copy the path'));
    expect(writeText).not.toHaveBeenCalled();
  });

  it('a web link offers Copy link address (its address as written), and resolves nothing', async () => {
    const writeText = installClipboard();
    const container = await renderDoc('[site](https://example.com/page?q=1)', { projectId: PID });
    expect(rightClick(container.querySelector('a')!)).toBe(true);
    expect(screen.queryByRole('menuitem', { name: COPY_LINK_PATH_LABEL })).toBeNull();
    await choose(COPY_LINK_ADDRESS_LABEL);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('https://example.com/page?q=1'));
    expect(api.provider.resolvePath).not.toHaveBeenCalled();
    expect(window.open).not.toHaveBeenCalled();
  });

  it('an agent link with a scheme the click refuses offers Copy link address, never Copy path', () => {
    // The Markdown sanitizer drops such an href before it renders, so the rule is held on the anchor directly.
    const anchor = document.createElement('a');
    anchor.setAttribute('href', 'vscode://file/a.ts');
    anchor.setAttribute('data-localpath', 'true');
    expect(linkMenuItems(anchor, { projectId: PID, confine: true })?.map((i) => i.label)).toEqual([
      COPY_LINK_ADDRESS_LABEL,
    ]);
    expect(api.provider.resolvePath).not.toHaveBeenCalled();
    // Trusted (in-project) text keeps the path: a click resolves it as one.
    resolveTo({ absPath: '/repo/x' });
    expect(linkMenuItems(anchor, { projectId: PID })?.map((i) => i.label)).toEqual([COPY_LINK_PATH_LABEL]);
  });

  it('a fragment, or a local link where clicks do nothing (no link context), opens no menu and is left alone', async () => {
    let container = await renderDoc('[top](#top)\n\n## Top', { projectId: PID });
    expect(rightClick(container.querySelector('a')!)).toBe(false);
    expect(screen.queryByRole('menu')).toBeNull();
    cleanup();
    container = await renderDoc('[a](a.ts)');
    expect(rightClick(container.querySelector('a')!)).toBe(false);
    expect(screen.queryByRole('menu')).toBeNull();
    // Text that is not a link is not this menu's either.
    cleanup();
    container = await renderDoc('plain words and [a](a.ts)', { projectId: PID });
    expect(rightClick(container.querySelector('p')!)).toBe(false);
    expect(api.provider.resolvePath).not.toHaveBeenCalled();
  });

  it('a left click still opens the file as before', async () => {
    resolveTo({ insideProject: true, relPath: 'a.ts', absPath: '/repo/a.ts' });
    const container = await renderDoc('[a](a.ts)', { projectId: PID });
    act(() => {
      fireEvent.click(container.querySelector('a')!);
    });
    await waitFor(() =>
      expect(useContentSelection.getState().selectionFor(PID)).toEqual({ path: 'a.ts', worktreePath: '', kind: 'file' }),
    );
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('closing the menu puts the keyboard back on the link', async () => {
    resolveTo({ absPath: '/repo/a.ts' });
    const container = await renderDoc('[a](a.ts)', { projectId: PID });
    const link = container.querySelector('a')!;
    rightClick(link);
    const menu = await screen.findByRole('menu');
    act(() => {
      fireEvent.keyDown(menu, { key: 'Escape' });
    });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(document.activeElement).toBe(link);
  });

  it('a right-click does not bubble to an enclosing context menu', async () => {
    resolveTo({ absPath: '/repo/a.ts' });
    const outer = vi.fn();
    const { container } = render(
      <div onContextMenu={outer}>
        <RenderedMarkdown source="[a](a.ts)" linkContext={{ projectId: PID }} />
      </div>,
    );
    await waitFor(() => expect(container.querySelector('a')).not.toBeNull());
    rightClick(container.querySelector('a')!);
    expect(outer).not.toHaveBeenCalled();
    expect(await screen.findByRole('menuitem', { name: COPY_LINK_PATH_LABEL })).toBeInTheDocument();
  });
});
