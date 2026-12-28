// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const api = vi.hoisted(() => {
  const tree: Record<string, string[]> = { '/': ['srv', 'home'], '/srv': ['stack', 'other', 'shared'], '/srv/stack': ['scene_manager', 'node_modules'] };
  const fake = {
    folders: {
      list: vi.fn(async (req: { hostId: string; path: string; prefix?: string }): Promise<unknown> => ({
        ok: true,
        folders: (tree[req.path] ?? []).map((name) => ({ name, link: name === 'shared' })),
        truncated: null,
      })),
    },
  };
  (globalThis as unknown as { window: Record<string, unknown> }).window.api = fake;
  return fake;
});

import { DirectoryTree } from './DirectoryTree';

afterEach(cleanup);

describe('DirectoryTree', () => {
  it('opens the branch holding the value, lists each folder by host and absolute path, and hides node_modules', async () => {
    render(<DirectoryTree hostId="host-2" value="/srv/stack" onChange={() => {}} />);
    await screen.findByText('scene_manager');
    expect(screen.queryByText('node_modules')).toBeNull();
    // The host-addressed listing, with no typed name (so no dot folder is asked for).
    expect(api.folders.list).toHaveBeenCalledWith({ hostId: 'host-2', path: '/' });
    expect(api.folders.list).toHaveBeenCalledWith({ hostId: 'host-2', path: '/srv/stack' });
    expect(screen.getByText('stack').closest('[role=treeitem]')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('home').closest('[role=treeitem]')).toHaveAttribute('aria-expanded', 'false');
  });

  it('picks the clicked folder by its absolute path', async () => {
    const onChange = vi.fn();
    render(<DirectoryTree hostId="local" value="/srv/stack" onChange={onChange} />);
    fireEvent.click(await screen.findByText('scene_manager'));
    expect(onChange).toHaveBeenCalledWith('/srv/stack/scene_manager');
    fireEvent.click(screen.getByText('other'));
    expect(onChange).toHaveBeenCalledWith('/srv/other');
  });

  it('marks a link to a folder in words', async () => {
    render(<DirectoryTree hostId="local" value="/srv" onChange={() => {}} />);
    const shared = (await screen.findByText('shared')).closest('[role=treeitem]') as HTMLElement;
    expect(shared.querySelector('[data-directory-link]')).toHaveTextContent('(link)');
    expect(screen.getByText('other').closest('[role=treeitem]')!.querySelector('[data-directory-link]')).toBeNull();
  });

  it("says main's reason when a folder cannot be listed, and a plain one when the call fails", async () => {
    api.folders.list.mockResolvedValueOnce({ ok: false, reason: 'unreadable', message: 'That folder cannot be read on build-box.' });
    const first = render(<DirectoryTree hostId="host-2" value="/" onChange={() => {}} />);
    await waitFor(() => expect(screen.getByText('That folder cannot be read on build-box.')).toBeInTheDocument());
    first.unmount();
    api.folders.list.mockRejectedValueOnce(new Error('ipc closed'));
    render(<DirectoryTree hostId="host-2" value="/" onChange={() => {}} />);
    await waitFor(() => expect(screen.getByText('This folder cannot be listed.')).toBeInTheDocument());
  });

  it('says when a listing was cut short, by the cap or by the time limit', async () => {
    api.folders.list.mockResolvedValueOnce({ ok: true, folders: [{ name: 'a', link: false }], truncated: 'entries' });
    const first = render(<DirectoryTree hostId="local" value="/" onChange={() => {}} />);
    await waitFor(() => expect(document.querySelector('[data-directory-note]')).toHaveTextContent('More folders are here than are listed'));
    expect(screen.getByText('a')).toBeInTheDocument();
    first.unmount();
    api.folders.list.mockResolvedValueOnce({ ok: true, folders: [], truncated: 'time' });
    render(<DirectoryTree hostId="local" value="/" onChange={() => {}} />);
    await waitFor(() => expect(document.querySelector('[data-directory-note]')).toHaveTextContent('answered slowly'));
  });
});
